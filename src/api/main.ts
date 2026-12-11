// Paid FX-rate API for AI agents with an on-chain SLA guarantee.
//   GET /v1/fx?base=USD&quote=COP   x402-paid (USDC, Stellar testnet)
//   GET /v1/receipts/:id            free: verify a paid call against the escrow contract
//   GET /health                     contract resolved from artifacts, on-chain drift, outbox
// Flow per paid call: x402 verifies → handler answers and measures the SLA → x402 settles →
// onAfterSettle binds the settlement tx to the job (UNIQUE) → the outbox worker opens and
// settles the escrow on-chain with the refund the SLA decided.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Request, type Response } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { AfterSettleAbortError, HTTPFacilitatorClient } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { config, explorerTx } from "../lib/config.js";
import { ArtifactStore } from "../lib/artifacts.js";
import { EscrowGateway, onChainWasmHash, redact, CONTRACT } from "../lib/escrow.js";
import { Outbox } from "../lib/db.js";
import { OutboxWorker } from "../worker/outbox.js";
import { addressOf, loadKeypair } from "../lib/keys.js";
import { canonicalJson, hexToBytes32, requestHash, sha256Hex } from "../lib/hash.js";
import { evaluateSla } from "../lib/sla.js";
import { getRate } from "./fx.js";
import { Status } from "../contracts/generated/sla_escrow/index.js";

const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);

const store = new ArtifactStore(config.artifactsDir, config.network.name, log);
await store.start();
const operator = loadKeypair("operator");
const escrow = new EscrowGateway(store, operator, {
  onRetry: ({ attempt, delayMs, error }) => log(`[rpc] retry ${attempt} in ${delayMs}ms (${error.code ?? "transient"})`),
});
const outbox = new Outbox(config.dbPath);
const worker = new OutboxWorker(outbox, escrow, log);
const payTo = addressOf("provider");

store.on("change", async (c) => {
  log(
    `[artifacts] ${c.contract} ${c.kind}: ${c.before?.contractId.slice(0, 8) ?? "-"}…/${c.before?.wasmHash.slice(0, 8) ?? "-"} → ` +
      `${c.after.contractId.slice(0, 8)}…/${c.after.wasmHash.slice(0, 8)} (no restart, client rebuilt)`,
  );
  try {
    log(`[artifacts] ${c.contract} now reports version() = ${await escrow.version()}`);
  } catch (err) {
    log(`[artifacts] version() after change failed: ${(err as Error).message}`);
  }
});
store.on("invalid", (why) => log(`[artifacts] ignored invalid artifacts write: ${why}`));

// ---------- x402 ----------
const x402 = new x402ResourceServer(new HTTPFacilitatorClient({ url: config.facilitatorUrl })).register(
  config.caip2 as `${string}:${string}`,
  new ExactStellarScheme(),
);

type Transport = { responseHeaders?: Record<string, string> };
const jobIdOf = (ctx: { transportContext?: unknown }) =>
  (ctx.transportContext as Transport | undefined)?.responseHeaders?.["x-receipt-job"];

// x402 swallows errors thrown by afterSettle hooks, so a failed DB write would leave a charged
// call with no escrow and no trace. Such writes go to an append-only journal replayed at start-up.
const journalFile = path.join(path.dirname(config.dbPath), "settle-journal.ndjson");
type Settled = { jobId: string; tx: string; payer: string; amount: string; fp?: string };
function bindPayment(s: Settled): boolean {
  return outbox.markPaid(s.jobId, s.tx, s.payer, s.amount, s.fp ?? null);
}
/** Fingerprint of the signed payment: lets us recognise the same payment when no tx hash is known. */
const payloadFp = (ctx: { paymentPayload: unknown }) => sha256Hex(canonicalJson(ctx.paymentPayload));
function replayJournal() {
  if (!fs.existsSync(journalFile)) return;
  const lines = fs.readFileSync(journalFile, "utf8").split("\n").filter(Boolean);
  const left = lines.filter((l) => {
    try {
      bindPayment(JSON.parse(l) as Settled);
      return false;
    } catch {
      return true;
    }
  });
  fs.writeFileSync(journalFile, left.map((l) => l + "\n").join(""));
  log(`[x402] settle journal replayed: ${lines.length - left.length} bound, ${left.length} still pending`);
}
replayJournal();

x402.onAfterSettle(async (ctx) => {
  if (ctx.phase !== "after-handler") return;
  const jobId = jobIdOf(ctx);
  if (!jobId) return;
  const s: Settled = {
    jobId,
    tx: ctx.result.transaction,
    payer: ctx.result.payer ?? "",
    amount: String(ctx.result.amount ?? ctx.requirements.amount),
    fp: payloadFp(ctx),
  };
  let bound: boolean;
  try {
    bound = bindPayment(s);
  } catch (err) {
    fs.mkdirSync(path.dirname(journalFile), { recursive: true });
    fs.appendFileSync(journalFile, JSON.stringify(s) + "\n");
    log(`[x402] could not record settlement ${s.tx} (${(err as Error).message}): journaled, replayed at start-up`);
    return;
  }
  if (!bound) {
    // The facilitator returned a settlement that already paid for another response (the same
    // signed payment sent twice concurrently). One payment buys one response: withhold this one.
    outbox.markUnpaid(jobId, `duplicate settlement ${s.tx}: response withheld`);
    log(`[x402] settlement ${s.tx} already paid for another response: this duplicate is withheld (one payment, one response, one escrow)`);
    throw new AfterSettleAbortError("duplicate_settlement", "This payment was already used for another response.");
  }
  log(`[x402] paid ${ctx.requirements.amount} by ${s.payer.slice(0, 6)}… tx ${s.tx} → job ${jobId.slice(0, 8)} queued`);
  void worker.tick();
});

// A failed settle is only final when the facilitator says so without a transaction. With a tx hash
// (settlement_pending) or with no answer at all (timeout) the payment may still land: x402 docs say
// such an outcome is non-terminal, so the job goes to settle_unknown and the worker asks the chain.
x402.onSettleFailure(async (ctx) => {
  const jobId = jobIdOf(ctx);
  const tx = ctx.result?.transaction || null;
  const reason = ctx.result?.errorReason ?? ctx.error.name;
  if (jobId && (tx || !ctx.result)) {
    outbox.markSettleUnknown(jobId, tx, ctx.result?.payer ?? null, String(ctx.requirements.amount), `${reason}: ${ctx.error.message}`, payloadFp(ctx));
    void worker.tick();
    log(`[x402] settlement outcome not final (${reason}${tx ? `, tx ${tx}` : ", no tx"}): job ${jobId.slice(0, 8)} → settle_unknown, resolved on-chain`);
    return;
  }
  if (jobId) outbox.markUnpaid(jobId, `settle rejected: ${reason}`);
  log(`[x402] settlement rejected (${reason}): agent not charged, no escrow`);
});
// Handler errors (4xx/5xx) never reach the outbox: the pending row is written only right before a
// 2xx response, and x402 does not settle non-2xx responses, so there is nothing to cancel.

// ---------- HTTP ----------
const app = express();
app.disable("x-powered-by");

app.get("/", (_req, res) => {
  res.json({
    service: "frailejon-agents: SLA-backed paid API for AI agents",
    paid: { route: "GET /v1/fx?base=USD&quote=COP", price: config.price, network: config.caip2, payTo },
    sla: { maxLatencyMs: config.sla.maxLatencyMs, refunds: { slow: "25%", stale: "50%", unsettled: "100% (keeper expires)" } },
    free: ["GET /v1/receipts/:paymentTxOrJobId", "GET /health"],
  });
});

let driftCache: { at: number; value: string } | undefined;
app.get("/health", async (_req, res) => {
  const attention = outbox.attention();
  const cur = escrow.current();
  let onChain: string | undefined;
  let version: number | undefined;
  let stats: unknown;
  try {
    if (!driftCache || Date.now() - driftCache.at > 10_000 || !driftCache.value) {
      driftCache = { at: Date.now(), value: await onChainWasmHash(cur.contractId) };
    }
    onChain = driftCache.value;
    version = await escrow.version();
    const s = await escrow.stats();
    stats = { bond: s.bond.toString(), locked: s.locked.toString(), available: s.available.toString(), operator: s.operator };
  } catch (err) {
    return res.status(503).json({ ok: false, error: redact((err as Error).message), contract: cur, artifacts: store.info(), attention });
  }
  res.json({
    ok: true,
    network: config.network.name,
    contract: { name: CONTRACT, ...cur, version, onChainWasmHash: onChain, drift: onChain !== cur.wasmHash },
    escrow: stats,
    artifacts: store.info(),
    outbox: outbox.counts(),
    // Non-zero means a paid call is waiting on a human or on the chain.
    attention,
    degraded: attention.awaitingPayment + attention.settleUnknown + attention.blocked > 0,
  });
});

app.get("/v1/receipts/:id", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const job = outbox.byId(id);
  const paymentTx = job?.payment_tx ?? (/^[0-9a-f]{64}$/i.test(id) ? id.toLowerCase() : undefined);
  if (!paymentTx) return res.status(404).json({ error: "unknown receipt (no payment bound yet?)", job: job ?? null });
  try {
    const found = await escrow.findAcrossHistory(hexToBytes32(paymentTx));
    const e = found?.escrow;
    const expected = typeof req.query.response_sha256 === "string" ? req.query.response_sha256.toLowerCase() : undefined;
    const onChainResponse = e ? Buffer.from(e.response_hash).toString("hex") : undefined;
    res.json({
      paymentTx,
      payment: explorerTx(paymentTx),
      local: job ? { state: job.state, sla: job.sla_reason, refundBps: job.refund_bps, lastError: job.last_error } : null,
      onChain: e
        ? {
            contractId: found!.contractId,
            status: Status[e.status],
            payer: e.payer,
            amount: e.amount.toString(),
            refundBps: e.refund_bps,
            requestHash: Buffer.from(e.request_hash).toString("hex"),
            responseHash: onChainResponse,
            deadline: Number(e.deadline),
          }
        : null,
      // Expired escrows were never settled, so they carry no response hash to compare.
      responseMatches: expected && onChainResponse && e?.status === Status.Settled ? expected === onChainResponse : undefined,
    });
  } catch (err) {
    // RPC down: the on-chain half is unknown, but the local outbox still tells the caller
    // that the payment was recorded and the escrow is queued.
    res.status(503).json({
      paymentTx,
      local: job ? { state: job.state, sla: job.sla_reason, refundBps: job.refund_bps, lastError: job.last_error } : null,
      onChain: null,
      error: redact((err as Error).message),
      retryable: true,
    });
  }
});

// Bond gate, before the paywall: if the provider's available bond cannot cover a full refund of
// this call, refuse it (503, nothing charged) instead of selling a guarantee that is not funded.
const priceUnits = BigInt(Math.round(Number(config.price.replace(/[^0-9.]/g, "")) * 10_000_000)); // USDC has 7 decimals
let bondCache: { at: number; available: bigint } | undefined;
app.get("/v1/fx", async (_req, res, next) => {
  try {
    if (!bondCache || Date.now() - bondCache.at > 5_000) {
      bondCache = { at: Date.now(), available: (await escrow.stats()).available };
    }
  } catch {
    // RPC unreachable: use the last known value; with none, let the call through (the outbox
    // parks it as blocked if the bond really is empty).
  }
  if (bondCache && bondCache.available < priceUnits) {
    res.setHeader("Retry-After", "30");
    return res.status(503).json({ error: "provider bond exhausted: the SLA guarantee is not funded", charged: false, retryable: true });
  }
  next();
});

// Paid route. The handler runs after x402 verified the payment and before it settles.
app.use(
  paymentMiddleware(
    {
      "GET /v1/fx": {
        accepts: { scheme: "exact", price: config.price, network: config.caip2 as `${string}:${string}`, payTo },
        description: "Fresh FX rate with an on-chain SLA guarantee (refund on slow or stale data)",
        mimeType: "application/json",
      },
    },
    x402,
  ),
);

app.get("/v1/fx", async (req: Request, res: Response) => {
  const started = Date.now();
  const base = String(req.query.base ?? "USD").toUpperCase();
  const quote = String(req.query.quote ?? "COP").toUpperCase();
  const fault = config.demoFaults ? String(req.header("x-demo-fault") ?? "") : "";
  let rate;
  try {
    rate = await getRate(base, quote, { forceStale: fault === "stale" });
  } catch (err) {
    // 5xx: x402 does not settle, the agent is not charged.
    return res.status(503).json({ error: `upstream unavailable and no cached rate: ${(err as Error).message}`, charged: false });
  }
  if (fault === "slow") await new Promise((r) => setTimeout(r, config.sla.maxLatencyMs + 300));
  const latencyMs = Date.now() - started;
  const verdict = evaluateSla({ latencyMs, maxLatencyMs: config.sla.maxLatencyMs, stale: rate.stale });
  const jobId = randomUUID();
  const body = { pair: `${base}/${quote}`, ...rate, latencyMs, sla: verdict, receiptJob: jobId };
  const bodyText = canonicalJson(body);
  outbox.createPendingResponse({
    job_id: jobId,
    request_hash: requestHash("GET", "/v1/fx", { base, quote }),
    response_hash: sha256Hex(bodyText),
    refund_bps: verdict.refundBps,
    sla_reason: verdict.reason,
    deadline: Math.floor(Date.now() / 1000) + (fault === "no-settle" ? 60 : config.sla.escrowWindowSeconds),
    demo_fault: fault || null,
  });
  res.setHeader("x-receipt-job", jobId);
  res.setHeader("x-response-sha256", sha256Hex(bodyText));
  res.type("application/json").send(bodyText);
});

worker.start();
app.listen(config.apiPort, () => {
  const c = escrow.current();
  log(`[api] listening on ${config.apiUrl} (network ${config.network.name}, rpc ${config.network.rpcUrl})`);
  log(`[api] ${CONTRACT} resolved from ${store.displayFile}: ${c.contractId} wasm ${c.wasmHash.slice(0, 12)}…`);
  log(`[api] payTo ${payTo} · operator ${operator.publicKey()} · price ${config.price}`);
});
