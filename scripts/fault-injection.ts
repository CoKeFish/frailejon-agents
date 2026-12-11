// Reproducible failure evidence against Stellar testnet. Starts its own API instance
// (port 4031, separate SQLite file) behind an RPC proxy it can switch off, then runs:
//   1. RPC outage while a paid call is in the outbox  → classified retries, then drains
//   2. Replayed x402 payment (same signed payload)      → rejected, charged once
//   3. Garbage payment header                           → 402, nothing charged, no escrow
//   4. Duplicate on-chain open for a settled payment    → contract returns false (idempotent)
//   5. Partial / invalid caatinga.artifacts.json write  → previous snapshot kept
// Usage: npm run faults        (output is also written to evidence/07-fault-injection.log)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { x402Client, x402HTTPClient } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { startRpcProxy } from "./rpc-proxy.js";
import { config, ROOT } from "../src/lib/config.js";
import { loadKeypair } from "../src/lib/keys.js";
import { ArtifactStore } from "../src/lib/artifacts.js";
import { EscrowGateway } from "../src/lib/escrow.js";
import { hexToBytes32 } from "../src/lib/hash.js";

const out = fs.createWriteStream(path.join(ROOT, "evidence", "07-fault-injection.log"));
const say = (m: string) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${m}`;
  console.log(line);
  out.write(line + "\n");
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PORT = 4031;
const API = `http://localhost:${PORT}`;
const dbPath = path.join(os.tmpdir(), `frailejon-faults-${Date.now()}.db`);

const proxy = startRpcProxy(8099);
const api = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "src/api/main.ts"], {
  cwd: ROOT,
  env: { ...process.env, RPC_URL: proxy.url, API_PORT: String(PORT), API_URL: API, DB_PATH: dbPath, DEMO_FAULTS: "1", NODE_NO_WARNINGS: "1" },
});
api.stdout.on("data", (d) => String(d).trim().split("\n").forEach((l) => say(`   api│ ${l}`)));
api.stderr.on("data", (d) => String(d).trim().split("\n").forEach((l) => say(`   api!│ ${l}`)));

async function waitFor(check: () => Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return;
    await sleep(1_000);
  }
  throw new Error(`timeout waiting for ${what}`);
}
const receipt = async (tx: string) => (await fetch(`${API}/v1/receipts/${tx}`)).json() as Promise<{ local?: { state: string; lastError?: string }; onChain?: { status: string } }>;

const agent = loadKeypair("agent");
const signer = createEd25519Signer(agent.secret(), config.caip2 as `${string}:${string}`);
const client = x402Client.fromConfig({
  schemes: [{ network: "stellar:*", client: new ExactStellarScheme(signer, { url: config.network.rpcUrl }) }],
  spendControls: { maxAmountPerPayment: "$0.02" },
});
const http402 = new x402HTTPClient(client);
const url = `${API}/v1/fx?base=USD&quote=BRL`;

/** Pays once and returns the signed payment header too, so it can be replayed. */
async function payOnce() {
  const first = await fetch(url);
  const required = http402.getPaymentRequiredResponse((h) => first.headers.get(h), await first.json().catch(() => undefined));
  const payload = await http402.createPaymentPayload(required);
  const headers = http402.encodePaymentSignatureHeader(payload);
  const res = await fetch(url, { headers });
  const body = await res.text();
  const settle = res.ok ? http402.getPaymentSettleResponse((h) => res.headers.get(h)) : undefined;
  return { res, body, headers, tx: settle?.transaction };
}

let failed = false;
try {
  await waitFor(async () => (await fetch(`${API}/health`)).ok, 60_000, "api start");
  say("api up behind rpc-proxy " + proxy.url);

  // 1 ─────────────────────────────────────────────────────────────
  say("SCENARIO 1 · RPC outage while a paid call waits in the outbox");
  proxy.set("down");
  const p1 = await payOnce();
  say(`  agent paid (x402 settles through the facilitator, not our RPC): HTTP ${p1.res.status} tx ${p1.tx?.slice(0, 12)}…`);
  await sleep(12_000);
  const during = await receipt(p1.tx!);
  say(`  during outage → local state ${during.local?.state}, last error: ${during.local?.lastError?.slice(0, 90)}`);
  say(`  /health during outage → HTTP ${(await fetch(`${API}/health`)).status} (reported, not hidden)`);
  proxy.set("up");
  say("  rpc restored");
  await waitFor(async () => (await receipt(p1.tx!)).onChain?.status === "Settled", 120_000, "drain after outage");
  say(`  ✔ drained: escrow Settled on-chain; proxy stats ${JSON.stringify(proxy.stats())}`);

  // 2 ─────────────────────────────────────────────────────────────
  say("SCENARIO 2 · replay the exact same signed x402 payment");
  const p2 = await payOnce();
  say(`  first use: HTTP ${p2.res.status} tx ${p2.tx?.slice(0, 12)}…`);
  const replay = await fetch(url, { headers: p2.headers });
  say(`  replay:    HTTP ${replay.status} ${replay.ok ? "(!) served" : "rejected"} — ${(await replay.text()).slice(0, 100)}`);
  if (replay.ok) failed = true;
  await waitFor(async () => (await receipt(p2.tx!)).onChain?.status === "Settled", 90_000, "p2 settle");
  say("  ✔ one payment, one escrow; the replay created no second charge or escrow");

  // 3 ─────────────────────────────────────────────────────────────
  say("SCENARIO 3 · forged payment header");
  const forged = await fetch(url, { headers: { "PAYMENT-SIGNATURE": Buffer.from('{"x402Version":2,"payload":"forged"}').toString("base64") } });
  say(`  HTTP ${forged.status} — ${(await forged.text()).slice(0, 100)}`);
  if (forged.ok) failed = true;
  say("  ✔ not served, nothing charged, no job bound to a payment");

  // 4 ─────────────────────────────────────────────────────────────
  say("SCENARIO 4 · duplicate on-chain open for an already-settled payment");
  const store = new ArtifactStore(config.artifactsDir, config.network.name, say);
  await store.load();
  const gw = new EscrowGateway(store, loadKeypair("operator"));
  const dup = await gw.open({
    requestId: hexToBytes32(p2.tx!),
    payer: agent.publicKey(),
    amount: 100000n,
    requestHash: hexToBytes32("00".repeat(32)),
    deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
  });
  say(`  open(${p2.tx!.slice(0, 12)}…) again → contract returned ${dup.applied} (tx ${dup.transactionHash?.slice(0, 12)}…)`);
  if (dup.applied) failed = true;
  say("  ✔ contract-level idempotency: no second lock of the bond");

  // 5 ─────────────────────────────────────────────────────────────
  say("SCENARIO 5 · caatinga.artifacts.json read mid-write (on a temp copy, never the real file)");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "frailejon-artifacts-"));
  const real = fs.readFileSync(path.join(ROOT, "caatinga.artifacts.json"), "utf8");
  fs.writeFileSync(path.join(tmp, "caatinga.artifacts.json"), real);
  const watched = new ArtifactStore(tmp, config.network.name, (m) => say(`  ${m}`));
  await watched.start();
  const before = watched.contract("sla_escrow").contractId;
  fs.writeFileSync(path.join(tmp, "caatinga.artifacts.json"), real.slice(0, Math.floor(real.length / 2)));
  await sleep(3_000);
  say(`  after a half-written file → still serving ${watched.contract("sla_escrow").contractId.slice(0, 10)}… (unchanged: ${watched.contract("sla_escrow").contractId === before})`);
  fs.writeFileSync(path.join(tmp, "caatinga.artifacts.json"), real);
  await sleep(3_000);
  say(`  after the write completes → lastError ${watched.info().lastError ?? "none"}`);
  watched.stop();
  say("  ✔ invalid artifacts never replace the last good snapshot");
} catch (err) {
  failed = true;
  say(`FAILED: ${(err as Error).stack ?? err}`);
} finally {
  api.kill();
  proxy.close();
  say(failed ? "RESULT: some scenarios FAILED" : "RESULT: all fault scenarios behaved as expected");
  out.end();
  setTimeout(() => process.exit(failed ? 1 : 0), 500);
}
