// Reproducible failure evidence against Stellar testnet. Starts its own API instance
// (port 4031, separate SQLite file) behind an RPC proxy it can break, then runs:
//   1. RPC down (503) while a paid call waits in the outbox   → recorded, retried, drained
//   2. RPC hung (accepts, never answers)                       → timeouts, /health answers, drains
//   3. API killed right after charging, restarted              → escrow opened and settled exactly once
//   4. The same signed x402 payment sent twice in parallel      → one 200, one rejection, one escrow
//   5. Replay of an already-used signed payment                 → rejected
//   6. Forged payment header                                    → 402, nothing charged
//   7. Duplicate on-chain open for a settled payment            → contract returns false (idempotent)
//   8. Bond cannot cover the price                              → 503 before the paywall, nothing charged
//   9. Partial / invalid caatinga.artifacts.json write          → previous snapshot kept
// Usage: npm run faults        (output is also written to evidence/07-fault-injection.log)
import { spawn, type ChildProcess } from "node:child_process";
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

// The API child gets only what the API role needs: no agent/keeper/provider secrets.
function childEnv(extra: Record<string, string>) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of ["AGENT_SECRET", "KEEPER_SECRET", "PROVIDER_SECRET"]) delete env[k];
  return { ...env, NODE_NO_WARNINGS: "1", DEMO_FAULTS: "1", ...extra };
}
function startApi(tag: string, port = PORT, extra: Record<string, string> = {}): ChildProcess {
  const p = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "src/api/main.ts"], {
    cwd: ROOT,
    env: childEnv({ RPC_URL: proxy.url, RPC_TIMEOUT_MS: "4000", API_PORT: String(port), API_URL: `http://localhost:${port}`, DB_PATH: dbPath, ...extra }),
  });
  p.stdout!.on("data", (d) => String(d).trim().split("\n").forEach((l) => say(`   ${tag}│ ${l}`)));
  p.stderr!.on("data", (d) => String(d).trim().split("\n").forEach((l) => say(`   ${tag}!│ ${l}`)));
  return p;
}
async function waitFor(check: () => Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return;
    await sleep(1_000);
  }
  throw new Error(`timeout waiting for ${what}`);
}
type Receipt = { local?: { state: string; lastError?: string } | null; onChain?: { status: string; contractId: string } | null };
const receipt = async (tx: string) => (await fetch(`${API}/v1/receipts/${tx}`)).json() as Promise<Receipt>;
const up = (base = API) => waitFor(async () => (await fetch(`${base}/`)).ok, 60_000, `api ${base}`);

const agent = loadKeypair("agent");
const signer = createEd25519Signer(agent.secret(), config.caip2 as `${string}:${string}`);
const client = x402Client.fromConfig({
  schemes: [{ network: "stellar:*", client: new ExactStellarScheme(signer, { url: config.network.rpcUrl }) }],
  spendControls: { maxAmountPerPayment: "$0.02" },
});
const http402 = new x402HTTPClient(client);
const url = (base = API) => `${base}/v1/fx?base=USD&quote=BRL`;

/** Builds a signed payment for one call (so it can be sent twice). */
async function signedPayment(base = API) {
  const first = await fetch(url(base));
  if (first.status !== 402) throw new Error(`expected 402, got ${first.status}: ${await first.text()}`);
  const required = http402.getPaymentRequiredResponse((h) => first.headers.get(h), await first.json().catch(() => undefined));
  return http402.encodePaymentSignatureHeader(await http402.createPaymentPayload(required));
}
async function send(headers: Record<string, string>, base = API) {
  const res = await fetch(url(base), { headers });
  const body = await res.text();
  const tx = res.ok ? http402.getPaymentSettleResponse((h) => res.headers.get(h))?.transaction : undefined;
  return { status: res.status, body, tx };
}
const payOnce = async () => send(await signedPayment());

let failed = false;
const check = (ok: boolean, msg: string) => {
  if (!ok) failed = true;
  say(`  ${ok ? "✔" : "✘"} ${msg}`);
};
let api = startApi("api");
try {
  await up();
  say(`api up behind rpc-proxy ${proxy.url} (RPC timeout 4s)`);

  // 1 ─────────────────────────────────────────────────────────────
  say("SCENARIO 1 · RPC down (HTTP 503) while a paid call waits in the outbox");
  proxy.set("down");
  const p1 = await payOnce();
  say(`  agent paid (x402 settles through the facilitator, not our RPC): HTTP ${p1.status} tx ${p1.tx}`);
  await sleep(10_000);
  const during = await receipt(p1.tx!);
  say(`  receipt during outage → local state "${during.local?.state}", last error: ${during.local?.lastError?.slice(0, 90)}`);
  check(during.local?.state === "pending_open", "the paid call is recorded locally while the chain is unreachable");
  say(`  /health during outage → HTTP ${(await fetch(`${API}/health`)).status} (reported, not hidden)`);
  proxy.set("up");
  say("  rpc restored");
  await waitFor(async () => (await receipt(p1.tx!)).onChain?.status === "Settled", 120_000, "drain after outage");
  check(true, `drained: escrow Settled on-chain; proxy ${JSON.stringify(proxy.stats())}`);

  // 2 ─────────────────────────────────────────────────────────────
  say("SCENARIO 2 · RPC hung (accepts connections, never answers)");
  proxy.set("hang");
  const p2 = await payOnce();
  say(`  agent paid: HTTP ${p2.status} tx ${p2.tx}`);
  const t0 = Date.now();
  const h = await fetch(`${API}/health`, { signal: AbortSignal.timeout(30_000) }).catch((e) => ({ status: `no answer (${e.name})` }));
  const healthMs = Date.now() - t0;
  check(typeof h.status === "number" && healthMs < 20_000, `/health still answers with the RPC hung: HTTP ${h.status} in ${healthMs} ms`);
  await sleep(6_000);
  proxy.set("up");
  say("  rpc answering again");
  await waitFor(async () => (await receipt(p2.tx!)).onChain?.status === "Settled", 120_000, "drain after hang");
  check(true, "worker was not stuck: escrow Settled after the hang");

  // 3 ─────────────────────────────────────────────────────────────
  say("SCENARIO 3 · API killed right after charging, before the escrow is settled");
  const p3 = await payOnce();
  api.kill("SIGKILL");
  say(`  agent paid: HTTP ${p3.status} tx ${p3.tx}; API killed immediately`);
  await sleep(2_000);
  api = startApi("api(restarted)");
  await up();
  await waitFor(async () => (await receipt(p3.tx!)).local?.state === "settled", 120_000, "drain after restart");
  const r3 = await receipt(p3.tx!);
  check(r3.local?.state === "settled", `after restart the job finished: local "${r3.local?.state}", on-chain ${r3.onChain?.status} on ${r3.onChain?.contractId.slice(0, 8)}…`);

  // 4 ─────────────────────────────────────────────────────────────
  say("SCENARIO 4 · the same signed payment sent twice at the same time");
  const sig = await signedPayment();
  const [a, b] = await Promise.all([send(sig), send(sig)]);
  const oks = [a, b].filter((x) => x.status === 200);
  say(`  responses: HTTP ${a.status} / HTTP ${b.status}`);
  check(oks.length === 1, "exactly one request was served and charged");
  const p4 = oks[0];
  if (p4?.tx) {
    await waitFor(async () => (await receipt(p4.tx!)).onChain?.status === "Settled", 90_000, "p4 settle");
    check(true, `one escrow for tx ${p4.tx}`);
  }
  // The rejected twin must not stay "settlement unknown" (it was never charged).
  const attentionOf = async () =>
    ((await (await fetch(`${API}/health`)).json()) as { attention?: { settleUnknown?: number } }).attention?.settleUnknown ?? 0;
  await waitFor(async () => (await attentionOf()) === 0, 60_000, "duplicate resolved").catch(() => {});
  const stuck = await attentionOf();
  check(stuck === 0, `the rejected duplicate is resolved as not charged (settle_unknown rows: ${stuck})`);

  // 5 ─────────────────────────────────────────────────────────────
  say("SCENARIO 5 · replay of an already-used signed payment");
  const replay = await send(sig);
  say(`  HTTP ${replay.status} — ${replay.body.slice(0, 100)}`);
  check(replay.status !== 200, "replay rejected, nothing served");

  // 6 ─────────────────────────────────────────────────────────────
  say("SCENARIO 6 · forged payment header");
  const forged = await send({ "PAYMENT-SIGNATURE": Buffer.from('{"x402Version":2,"payload":"forged"}').toString("base64") });
  say(`  HTTP ${forged.status} — ${forged.body.slice(0, 100)}`);
  check(forged.status === 402, "not served, nothing charged, no job bound to a payment");

  // 7 ─────────────────────────────────────────────────────────────
  say("SCENARIO 7 · duplicate on-chain open for an already-settled payment");
  const store = new ArtifactStore(config.artifactsDir, config.network.name, say);
  await store.load();
  const gw = new EscrowGateway(store, loadKeypair("operator"));
  const dup = await gw.open({
    requestId: hexToBytes32(p1.tx!),
    payer: agent.publicKey(),
    amount: 100000n,
    requestHash: hexToBytes32("00".repeat(32)),
    deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
  });
  say(`  open(${p1.tx!.slice(0, 12)}…) again → contract returned ${dup.applied} (tx ${dup.transactionHash})`);
  check(!dup.applied, "contract-level idempotency: no second lock of the bond");

  // 8 ─────────────────────────────────────────────────────────────
  say("SCENARIO 8 · the provider's bond cannot cover the price (second API instance priced at $50)");
  const pricey = startApi("api($50)", 4032, { PRICE: "$50", DB_PATH: dbPath + ".pricey" });
  await up("http://localhost:4032");
  const g = await fetch(url("http://localhost:4032"));
  const gBody = await g.text();
  say(`  plain GET → HTTP ${g.status} Retry-After ${g.headers.get("retry-after")} — ${gBody.slice(0, 110)}`);
  check(g.status === 503 && /"charged":false/.test(gBody), "refused before the paywall: no payment requested, nothing charged");
  pricey.kill();

  // 9 ─────────────────────────────────────────────────────────────
  say("SCENARIO 9 · caatinga.artifacts.json read mid-write (on a temp copy, never the real file)");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "frailejon-artifacts-"));
  const real = fs.readFileSync(path.join(ROOT, "caatinga.artifacts.json"), "utf8");
  fs.writeFileSync(path.join(tmp, "caatinga.artifacts.json"), real);
  const watched = new ArtifactStore(tmp, config.network.name, (m) => say(`  ${m}`));
  await watched.start();
  const before = watched.contract("sla_escrow").contractId;
  fs.writeFileSync(path.join(tmp, "caatinga.artifacts.json"), real.slice(0, Math.floor(real.length / 2)));
  await sleep(3_000);
  check(watched.contract("sla_escrow").contractId === before, `after a half-written file → still serving ${before.slice(0, 10)}…`);
  fs.writeFileSync(path.join(tmp, "caatinga.artifacts.json"), real);
  await sleep(3_000);
  check(!watched.info().lastError, "after the write completes → reloaded, no error");
  watched.stop();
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
