// OutboxWorker against a fake escrow gateway: no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Outbox } from "../src/lib/db.js";
import { OutboxWorker } from "../src/worker/outbox.js";
import { Status } from "../src/contracts/generated/sla_escrow/index.js";
import type { EscrowGateway } from "../src/lib/escrow.js";

const CUR = { contractId: "CNEW", wasmHash: "h2" };
const TX = "c".repeat(64);

function fake(over: Partial<Record<"get" | "open" | "settle", (...a: unknown[]) => Promise<unknown>>> = {}) {
  const calls: { method: string; args: unknown }[] = [];
  const gw = {
    current: () => CUR,
    get: async (...a: unknown[]) => (calls.push({ method: "get", args: a }), over.get ? over.get(...a) : null),
    findAcrossHistory: async (...a: unknown[]) => {
      calls.push({ method: "get", args: a });
      const e = over.get ? await over.get(...a) : null;
      return e ? { contractId: CUR.contractId, escrow: e } : null;
    },
    open: async (a: unknown) => (calls.push({ method: "open", args: a }), over.open ? over.open(a) : { applied: true, transactionHash: "otx", contractId: CUR.contractId }),
    settle: async (a: unknown) => (calls.push({ method: "settle", args: a }), over.settle ? over.settle(a) : { applied: true, transactionHash: "stx", contractId: (a as { contractId?: string }).contractId ?? CUR.contractId }),
  };
  return { gw: gw as unknown as EscrowGateway, calls };
}

function paidJob(o: Outbox, extra: { refund_bps?: number } = {}) {
  o.createPendingResponse({ job_id: "j1", request_hash: "1".repeat(64), response_hash: "2".repeat(64), refund_bps: extra.refund_bps ?? 2500, sla_reason: "slow", deadline: Math.floor(Date.now() / 1000) + 600 });
  o.markPaid("j1", TX, "GPAYER", "100000");
}
const quiet = () => {};
const sameWasm = async () => CUR.wasmHash;

test("worker: paid call → open → settle with the SLA refund", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  const { gw, calls } = fake();
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm }).tick();
  assert.deepEqual(calls.map((c) => c.method), ["open", "settle"]);
  assert.equal((calls[1].args as { refundBps: number }).refundBps, 2500);
  const j = o.byId("j1")!;
  assert.equal(j.state, "settled");
  assert.equal(j.contract_id, "CNEW");
});

test("worker: after an unknown outcome it reconciles on-chain instead of resubmitting", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  o.backoff("j1", "TX_PENDING", 0); // previous submit timed out
  const { gw, calls } = fake({ get: async () => ({ status: Status.Settled }) });
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm }).tick();
  assert.deepEqual(calls.map((c) => c.method), ["get"], "no second open or settle");
  assert.equal(o.byId("j1")!.state, "settled");
});

test("worker: settles on the instance that holds the escrow, even after a redeploy", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  o.transition("j1", "pending_open", "opened", { contract_id: "COLD", open_tx: "otx" });
  const { gw, calls } = fake();
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm }).tick();
  assert.equal((calls.at(-1)!.args as { contractId: string }).contractId, "COLD");
  assert.equal(o.byId("j1")!.state, "settled");
});

test("worker: RPC outage backs off and keeps the job; it drains when RPC returns", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  let down = true;
  const { gw } = fake({
    open: async () => {
      if (down) throw new Error("fetch failed", { cause: new Error("ECONNREFUSED") });
      return { applied: true, transactionHash: "otx", contractId: CUR.contractId };
    },
  });
  const w = new OutboxWorker(o, gw, quiet, { probeWasm: async () => { throw new Error("rpc down"); } });
  await w.tick();
  let j = o.byId("j1")!;
  assert.equal(j.state, "pending_open");
  assert.equal(j.attempts, 1);
  assert.ok(j.next_attempt_at > Date.now());
  down = false;
  o.db.prepare("UPDATE jobs SET next_attempt_at = 0").run();
  await w.tick();
  j = o.byId("j1")!;
  assert.equal(j.state, "settled");
});

test("worker: exhausted bond parks the job as blocked, then resumes", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  let bond = 0;
  const { gw } = fake({
    open: async () => {
      if (bond === 0) throw new Error("HostError: Error(Contract, #2)");
      return { applied: true, transactionHash: "otx", contractId: CUR.contractId };
    },
  });
  const w = new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm });
  await w.tick();
  assert.equal(o.byId("j1")!.state, "blocked");
  assert.match(o.byId("j1")!.last_error!, /InsufficientBond/);
  bond = 1;
  o.db.prepare("UPDATE jobs SET next_attempt_at = 0").run();
  await w.tick();
  assert.equal(o.byId("j1")!.state, "settled");
});

test("worker: during an upgrade window (on-chain WASM ≠ artifacts) it retries soon", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  const { gw } = fake({ open: async () => { throw new Error("Cannot read properties of undefined (reading 'type')"); } });
  await new OutboxWorker(o, gw, quiet, { probeWasm: async () => "h3" }).tick();
  const j = o.byId("j1")!;
  assert.equal(j.state, "pending_open", "not parked as blocked");
  assert.match(j.last_error!, /UPGRADE_IN_PROGRESS/);
  assert.ok(j.next_attempt_at - Date.now() <= 3_100);
});

test("worker: settlement_pending that lands on-chain is NOT lost: escrow opened", async () => {
  const o = new Outbox(":memory:");
  o.createPendingResponse({ job_id: "j1", request_hash: "1".repeat(64), response_hash: "2".repeat(64), refund_bps: 0, sla_reason: "ok", deadline: Math.floor(Date.now() / 1000) + 600 });
  assert.equal(o.markSettleUnknown("j1", TX, null, "100000", "settlement_pending"), true);
  const { gw, calls } = fake();
  const w = new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm, lookupSettlement: async () => ({ status: "SUCCESS", payer: "GPAYER" }) });
  await w.tick();
  assert.equal(o.byId("j1")!.state, "pending_open");
  assert.equal(o.byId("j1")!.payer, "GPAYER", "payer recovered from the on-chain transfer");
  await w.tick();
  assert.equal(o.byId("j1")!.state, "settled");
  assert.ok(calls.some((c) => c.method === "open"));
});

test("worker: settlement that failed on-chain ends unpaid, no escrow", async () => {
  const o = new Outbox(":memory:");
  o.createPendingResponse({ job_id: "j1", request_hash: "1".repeat(64), response_hash: "2".repeat(64), refund_bps: 0, sla_reason: "ok", deadline: 0 });
  o.markSettleUnknown("j1", TX, null, "100000", "settlement_pending");
  const { gw, calls } = fake();
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm, lookupSettlement: async () => ({ status: "FAILED" }) }).tick();
  assert.equal(o.byId("j1")!.state, "unpaid");
  assert.equal(calls.length, 0);
});

test("worker: settlement with no tx hash stays visible for an operator, never guessed", async () => {
  const o = new Outbox(":memory:");
  o.createPendingResponse({ job_id: "j1", request_hash: "1".repeat(64), response_hash: "2".repeat(64), refund_bps: 0, sla_reason: "ok", deadline: 0 });
  o.markSettleUnknown("j1", null, null, "100000", "FacilitatorTimeoutError");
  const { gw } = fake();
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm, lookupSettlement: async () => { throw new Error("must not be called"); } }).tick();
  assert.equal(o.byId("j1")!.state, "settle_unknown");
  assert.equal(o.attention().settleUnknown, 1);
});

test("worker: after a restart, a pending_open row with a recorded target is reconciled, not re-opened", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  // open() was sent to COLD and landed, then the process died before recording it; meanwhile a
  // redeploy made CNEW current.
  o.db.prepare("UPDATE jobs SET contract_id = 'COLD'").run();
  const { gw, calls } = fake({ get: async (_id: unknown, cid: unknown) => (cid === "COLD" ? { status: Status.Open } : null) });
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm }).tick();
  assert.ok(!calls.some((c) => c.method === "open"), "no second escrow on the new instance");
  assert.equal(o.byId("j1")!.state, "opened");
  assert.equal(o.byId("j1")!.contract_id, "COLD");
});

test("worker: unreadable result (tx failed on-chain) is retried after reconcile, not parked", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  const { gw } = fake({ open: async () => { throw Object.assign(new Error("open: outcome unknown"), { code: "TX_OUTCOME_UNKNOWN" }); } });
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm }).tick();
  const j = o.byId("j1")!;
  assert.equal(j.state, "pending_open");
  assert.equal(j.attempts, 1);
});

test("worker: demo no-settle jobs do not starve the queue", async () => {
  const o = new Outbox(":memory:");
  for (let i = 0; i < 6; i++) {
    o.createPendingResponse({ job_id: `ns${i}`, request_hash: "1".repeat(64), response_hash: "2".repeat(64), refund_bps: 0, sla_reason: "ok", deadline: Math.floor(Date.now() / 1000) + 600, demo_fault: "no-settle" });
    o.markPaid(`ns${i}`, String(i).repeat(64), "GPAYER", "1");
  }
  o.createPendingResponse({ job_id: "normal", request_hash: "1".repeat(64), response_hash: "2".repeat(64), refund_bps: 0, sla_reason: "ok", deadline: Math.floor(Date.now() / 1000) + 600 });
  o.markPaid("normal", "f".repeat(64), "GPAYER", "1");
  const { gw } = fake();
  const w = new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm });
  for (let i = 0; i < 4; i++) await w.tick();
  assert.equal(o.byId("normal")!.state, "settled");
});

test("worker: a duplicate submission of a payment that already paid another job ends unpaid, not in attention", async () => {
  const o = new Outbox(":memory:");
  // job A was served and paid by the signed payment with fingerprint FP
  o.createPendingResponse({ job_id: "jA", request_hash: "1".repeat(64), response_hash: "2".repeat(64), refund_bps: 0, sla_reason: "ok", deadline: 0 });
  o.markPaid("jA", TX, "GPAYER", "100000", "fp1");
  // job B: same signed payment sent concurrently; the facilitator failed without a tx hash
  o.createPendingResponse({ job_id: "jB", request_hash: "3".repeat(64), response_hash: "4".repeat(64), refund_bps: 0, sla_reason: "ok", deadline: 0 });
  o.markSettleUnknown("jB", null, null, "100000", "Error", "fp1");
  o.transition("jA", "pending_open", "settled", {}); // A is done; only B is due
  const { gw } = fake();
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm, lookupSettlement: async () => { throw new Error("must not be called"); } }).tick();
  assert.equal(o.byId("jB")!.state, "unpaid");
  assert.equal(o.attention(-1_000).settleUnknown, 0);
});

test("worker: if the settle right after open fails, the failure is handled from the row's real state (opened)", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  const { gw } = fake({ settle: async () => { throw Object.assign(new Error("Error(Contract, #5)"), {}); } });
  await new OutboxWorker(o, gw, quiet, { probeWasm: sameWasm }).tick();
  const j = o.byId("j1")!;
  assert.equal(j.open_tx, "otx", "escrow was opened");
  assert.equal(j.state, "blocked", "the fatal settle error is recorded, not lost on a pending_open → blocked no-op");
  assert.equal(o.attention(-1_000).blocked, 1);
});
