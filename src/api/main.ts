// Paid FX-rate API for AI agents with an on-chain SLA guarantee.
//   GET /v1/fx?base=USD&quote=COP   x402-paid (USDC, Stellar testnet)
//   GET /v1/receipts/:id            free: verify a paid call against the escrow contract
//   GET /health                     contract resolved from artifacts, on-chain drift, outbox
// Flow per paid call: x402 verifies → handler answers and measures the SLA → x402 settles →
// onAfterSettle binds the settlement tx to the job (UNIQUE) → the outbox worker opens and
// settles the escrow on-chain with the refund the SLA decided.
import { randomUUID } from "node:crypto";
import express, { type Request, type Response } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import { config, explorerTx } from "../lib/config.js";
import { ArtifactStore } from "../lib/artifacts.js";
import { EscrowGateway, onChainWasmHash, CONTRACT } from "../lib/escrow.js";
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

x402.onAfterSettle(async (ctx) => {
  if (ctx.phase !== "after-handler") return;
  const jobId = jobIdOf(ctx);
  if (!jobId) return;
  const tx = ctx.result.transaction;
  const bound = outbox.markPaid(jobId, tx, ctx.result.payer ?? "", String(ctx.result.amount ?? ctx.requirements.amount));
  log(
    bound
      ? `[x402] paid ${ctx.requirements.amount} by ${ctx.result.payer?.slice(0, 6)}… tx ${tx.slice(0, 10)} → job ${jobId.slice(0, 8)} queued`
      : `[x402] settlement ${tx.slice(0, 10)} already bound to a job: duplicate ignored (idempotent)`,
  );
  void worker.tick();
});
x402.onSettleFailure(async (ctx) => {
  const jobId = jobIdOf(ctx);
  if (jobId) outbox.markUnpaid(jobId, `settle failed: ${ctx.error.message}`);
  log(`[x402] settlement failed (${ctx.error.message.slice(0, 80)}): nothing charged, no escrow`);
});
x402.onVerifiedPaymentCanceled(async (ctx) => {
  const jobId = jobIdOf(ctx);
  if (jobId) outbox.markUnpaid(jobId, `payment canceled: ${ctx.reason}`);
});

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
    return res.status(503).json({ ok: false, error: (err as Error).message, contract: cur, artifacts: store.info() });
  }
  res.json({
    ok: true,
    network: config.network.name,
    contract: { name: CONTRACT, ...cur, version, onChainWasmHash: onChain, drift: onChain !== cur.wasmHash },
    escrow: stats,
    artifacts: store.info(),
    outbox: outbox.counts(),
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
      error: (err as Error).message,
      retryable: true,
    });
  }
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
  log(`[api] ${CONTRACT} resolved from ${store.file}: ${c.contractId} wasm ${c.wasmHash.slice(0, 12)}…`);
  log(`[api] payTo ${payTo} · operator ${operator.publicKey()} · price ${config.price}`);
});
