import { test } from "node:test";
import assert from "node:assert/strict";
import { Outbox } from "../src/lib/db.js";

const TX = "a".repeat(64);
function newJob(o: Outbox, id: string) {
  o.createPendingResponse({ job_id: id, request_hash: "1".repeat(64), response_hash: "2".repeat(64), refund_bps: 0, sla_reason: "ok", deadline: 0 });
}

test("outbox: one payment tx binds to exactly one job (replay / duplicate)", () => {
  const o = new Outbox(":memory:");
  newJob(o, "j1");
  newJob(o, "j2");
  assert.equal(o.markPaid("j1", TX, "GPAYER", "100000"), true);
  assert.equal(o.markPaid("j2", TX, "GPAYER", "100000"), false, "same settlement tx cannot pay a second job");
  assert.equal(o.markPaid("j1", "b".repeat(64), "GPAYER", "100000"), false, "a job is paid once");
  assert.equal(o.byId(TX)?.job_id, "j1");
  assert.deepEqual(o.counts(), { awaiting_payment: 1, pending_open: 1 });
});

test("outbox: transitions are guarded by the expected current state", () => {
  const o = new Outbox(":memory:");
  newJob(o, "j1");
  o.markPaid("j1", TX, "GPAYER", "1");
  assert.equal(o.transition("j1", "opened", "settled"), false, "cannot skip open");
  assert.equal(o.transition("j1", "pending_open", "opened", { open_tx: "t1" }), true);
  assert.equal(o.transition("j1", "pending_open", "opened"), false, "second worker loses the race");
  assert.equal(o.byId("j1")?.open_tx, "t1");
});

test("outbox: backoff schedules the job out of the due window", () => {
  const o = new Outbox(":memory:");
  newJob(o, "j1");
  o.markPaid("j1", TX, "GPAYER", "1");
  assert.equal(o.due(["pending_open"]).length, 1);
  o.backoff("j1", "RPC down", 60_000);
  assert.equal(o.due(["pending_open"]).length, 0);
  assert.equal(o.byId("j1")?.attempts, 1);
});

test("outbox: unpaid responses never enter the on-chain queue", () => {
  const o = new Outbox(":memory:");
  newJob(o, "j1");
  o.markUnpaid("j1", "settle failed");
  assert.equal(o.due(["pending_open", "opened", "blocked"]).length, 0);
});

test("keeper runs are claimed once per key", () => {
  const o = new Outbox(":memory:");
  assert.equal(o.claimRun("ttl:C1:h1:100", "x"), true);
  assert.equal(o.claimRun("ttl:C1:h1:100", "x"), false);
  o.releaseRun("ttl:C1:h1:100");
  assert.equal(o.claimRun("ttl:C1:h1:100", "x"), true, "a failed run is released and can be retried");
});

test("outbox: a non-final settlement keeps its tx (UNIQUE) and is not terminal", () => {
  const o = new Outbox(":memory:");
  newJob(o, "j1");
  newJob(o, "j2");
  assert.equal(o.markSettleUnknown("j1", TX, null, "1", "settlement_pending"), true);
  assert.equal(o.markPaid("j2", TX, "GPAYER", "1"), false, "the same tx cannot bind another job");
  assert.equal(o.due(["settle_unknown"]).length, 1);
  assert.deepEqual(o.attention(-1_000), { awaitingPayment: 1, settleUnknown: 1, blocked: 0 });
});
