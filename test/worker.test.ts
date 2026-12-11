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
  await new OutboxWorker(o, gw, quiet, sameWasm).tick();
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
  await new OutboxWorker(o, gw, quiet, sameWasm).tick();
  assert.deepEqual(calls.map((c) => c.method), ["get"], "no second open or settle");
  assert.equal(o.byId("j1")!.state, "settled");
});

test("worker: settles on the instance that holds the escrow, even after a redeploy", async () => {
  const o = new Outbox(":memory:");
  paidJob(o);
  o.transition("j1", "pending_open", "opened", { contract_id: "COLD", open_tx: "otx" });
  const { gw, calls } = fake();
  await new OutboxWorker(o, gw, quiet, sameWasm).tick();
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
  const w = new OutboxWorker(o, gw, quiet, async () => { throw new Error("rpc down"); });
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
  const w = new OutboxWorker(o, gw, quiet, sameWasm);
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
  await new OutboxWorker(o, gw, quiet, async () => "h3").tick();
  const j = o.byId("j1")!;
  assert.equal(j.state, "pending_open", "not parked as blocked");
  assert.match(j.last_error!, /UPGRADE_IN_PROGRESS/);
  assert.ok(j.next_attempt_at - Date.now() <= 3_100);
});
