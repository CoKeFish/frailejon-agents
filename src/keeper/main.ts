// Lifecycle keeper. Every KEEPER_INTERVAL_MS, for every contract in caatinga.artifacts.json:
//   1. TTL: reads the live-until ledger of the contract instance and of its WASM code entry,
//      and extends both when they fall under TTL_THRESHOLD_LEDGERS. After `ctg upgrade` the
//      artifact's wasmHash changes, so the keeper starts watching the NEW code entry by itself.
//   2. Drift: compares the WASM installed on-chain with the artifact's wasmHash.
// Plus, for sla_escrow:
//   3. Expires escrows the operator did not settle before their deadline (payer gets 100 % back).
//   4. Balance alerts for the operator and keeper accounts.
// Every action is idempotent: a run key per (action, target, window) in SQLite, and the contract
// itself returns false for an already-closed escrow.
// Status: GET http://localhost:4022/status
import http from "node:http";
import {
  BASE_FEE,
  Contract,
  Horizon,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { config, explorerTx } from "../lib/config.js";
import { ArtifactStore } from "../lib/artifacts.js";
import { EscrowGateway, onChainWasmHash, CONTRACT, rpcServer, redact } from "../lib/escrow.js";
import { Outbox } from "../lib/db.js";
import { loadKeypair, addressOf } from "../lib/keys.js";
import { hexToBytes32 } from "../lib/hash.js";
import { classify } from "../lib/retry.js";

const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const keeper = loadKeypair("keeper");
const store = new ArtifactStore(config.artifactsDir, config.network.name, log);
await store.start();
const escrow = new EscrowGateway(store, keeper);
const outbox = new Outbox(config.dbPath);
const server = rpcServer(); // per-request timeout: a hung RPC cannot stall the keeper
const horizon = new Horizon.Server("https://horizon-testnet.stellar.org");
const watched = { operator: addressOf("operator"), keeper: keeper.publicKey() };

const status: Record<string, unknown> = { startedAt: new Date().toISOString(), contracts: {}, alerts: [] as string[] };

store.on("change", (c) =>
  log(`[keeper] artifacts ${c.kind} for ${c.contract}: now watching wasm ${c.after.wasmHash.slice(0, 12)}… on ${c.after.contractId.slice(0, 8)}…`),
);

function instanceKey(contractId: string) {
  return new Contract(contractId).getFootprint();
}
function codeKey(wasmHash: string) {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: hexToBytes32(wasmHash) }));
}

async function sendSoroban(tx: ReturnType<TransactionBuilder["build"]>) {
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(keeper);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`send failed: ${JSON.stringify(sent.errorResult ?? sent.status)}`);
  for (let i = 0; i < 30; i++) {
    const r = await server.getTransaction(sent.hash);
    if (r.status === "SUCCESS") return sent.hash;
    if (r.status === "FAILED") throw new Error(`tx ${sent.hash} failed`);
    await new Promise((res) => setTimeout(res, 1_000));
  }
  throw new Error(`tx ${sent.hash} pending after 30s`);
}

async function ttlPass(name: string, contractId: string, wasmHash: string) {
  const keys = [instanceKey(contractId), codeKey(wasmHash)];
  const res = await server.getLedgerEntries(...keys);
  const latest = res.latestLedger;
  const view = res.entries.map((e) => ({
    kind: (e.key as unknown as { type: string }).type === "contractCode" ? "code" : "instance",
    liveUntil: e.liveUntilLedgerSeq ?? 0,
    remaining: (e.liveUntilLedgerSeq ?? 0) - latest,
  }));
  const low = view.filter((v) => v.remaining < config.keeper.ttlThresholdLedgers);
  const entry = { contractId, wasmHash, latestLedger: latest, ttl: view, lastExtendTx: undefined as string | undefined };
  if (low.length) {
    // One extension per (contract, wasm, live-until) — a restarted keeper won't double-extend.
    const runKey = `ttl:${contractId}:${wasmHash}:${low.map((l) => `${l.kind}@${l.liveUntil}`).join(",")}`;
    if (outbox.claimRun(runKey, "extend")) {
      try {
        const account = await server.getAccount(keeper.publicKey());
        const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: config.network.networkPassphrase })
          .setSorobanData(new SorobanDataBuilder().setReadOnly(keys).build())
          .addOperation(Operation.extendFootprintTtl({ extendTo: config.keeper.ttlExtendToLedgers }))
          .setTimeout(60)
          .build();
        const hash = await sendSoroban(tx);
        entry.lastExtendTx = hash;
        log(`[keeper] ${name}: extended ${low.map((l) => `${l.kind} (${l.remaining} ledgers left)`).join(" + ")} to ${config.keeper.ttlExtendToLedgers} ledgers ${explorerTx(hash)}`);
      } catch (err) {
        outbox.releaseRun(runKey); // let the next pass retry
        throw err;
      }
    }
  }
  return entry;
}

async function expirePass() {
  const now = Math.floor(Date.now() / 1000);
  const overdue = outbox.db
    .prepare(`SELECT * FROM jobs WHERE state = 'opened' AND deadline < ? ORDER BY deadline LIMIT 10`)
    .all(now - 5) as unknown as { job_id: string; payment_tx: string; deadline: number; contract_id: string | null }[];
  for (const job of overdue) {
    const runKey = `expire:${job.payment_tx}`;
    if (!outbox.claimRun(runKey, "expire")) continue;
    try {
      const r = await escrow.expire(hexToBytes32(job.payment_tx), job.contract_id ?? undefined);
      outbox.transition(job.job_id, "opened", "expired", { expire_tx: r.transactionHash ?? null });
      log(
        `[keeper] escrow ${job.payment_tx.slice(0, 8)} was not settled by its deadline → ${r.applied ? "EXPIRED, payer refunded 100%" : "already closed"} ${r.transactionHash ? explorerTx(r.transactionHash) : ""}`,
      );
    } catch (err) {
      const c = classify(err);
      if (c.kind === "contract" && c.contractError === 4) log(`[keeper] ${job.payment_tx.slice(0, 8)} not expired yet on ledger time`);
      else log(`[keeper] expire ${job.payment_tx.slice(0, 8)} failed (${c.code ?? c.kind}): ${c.message.slice(0, 100)}`);
      outbox.releaseRun(runKey);
    }
  }
}

async function balancePass() {
  const alerts: string[] = [];
  for (const [role, pub] of Object.entries(watched)) {
    const acc = await horizon.loadAccount(pub);
    const xlm = Number(acc.balances.find((b) => b.asset_type === "native")?.balance ?? 0);
    if (xlm < config.keeper.minXlm) alerts.push(`${role} ${pub.slice(0, 6)}… has ${xlm} XLM (< ${config.keeper.minXlm})`);
  }
  try {
    const s = await escrow.stats();
    if (s.available < 1_000_000n) alerts.push(`escrow bond available ${Number(s.available) / 1e7} USDC is low: run npm run setup:bond`);
  } catch {
    /* reported by the contract pass */
  }
  for (const a of alerts) log(`[keeper] ALERT ${a}`);
  return alerts;
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  const contracts: Record<string, unknown> = {};
  try {
    for (const name of store.contractNames()) {
      const a = store.contract(name);
      try {
        const entry = await ttlPass(name, a.contractId, a.wasmHash);
        const live = await onChainWasmHash(a.contractId);
        const drift = live !== a.wasmHash;
        if (drift) log(`[keeper] DRIFT ${name}: on-chain wasm ${live.slice(0, 12)}… ≠ artifacts ${a.wasmHash.slice(0, 12)}… (upgrade in progress or artifacts not committed)`);
        contracts[name] = { ...entry, onChainWasmHash: live, drift };
      } catch (err) {
        const c = classify(err);
        contracts[name] = { error: `${c.code ?? c.kind}: ${redact(c.message).slice(0, 160)}` };
        log(`[keeper] ${name} pass failed (${c.kind}), will retry next tick: ${c.message.slice(0, 100)}`);
      }
    }
    await expirePass().catch((e) => log(`[keeper] expire pass failed: ${(e as Error).message}`));
    status.alerts = await balancePass().catch((e) => [`balance check failed: ${(e as Error).message}`]);
    status.contracts = contracts;
    status.lastRun = new Date().toISOString();
    status.artifacts = store.info();
  } finally {
    running = false;
  }
}

http
  .createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url?.startsWith("/status") ? status : { routes: ["/status"] }, null, 2));
  })
  .listen(4022, () => log(`[keeper] status on http://localhost:4022/status · keeper ${keeper.publicKey()} · every ${config.keeper.intervalMs / 1000}s`));

await tick();
setInterval(() => void tick(), config.keeper.intervalMs);
log(`[keeper] watching ${store.contractNames().join(", ")} from ${store.displayFile} (${CONTRACT} escrow expiry enabled)`);
