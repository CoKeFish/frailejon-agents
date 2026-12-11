// Outbox worker: moves paid calls on-chain (open → settle) one at a time.
// - One operator account, one in-flight transaction: no sequence-number races.
// - Before re-submitting after an unknown outcome it reads the escrow on-chain (reconcile),
//   so a submit that timed out but landed is never sent twice; the contract is idempotent too.
// - Retryable errors back off exponentially (capped); contract errors are classified.
import { onChainWasmHash, settlementStatus, type EscrowGateway, type SettlementStatus } from "../lib/escrow.js";
import { Status } from "../contracts/generated/sla_escrow/index.js";
import type { Job, Outbox } from "../lib/db.js";
import { hexToBytes32 } from "../lib/hash.js";
import { classify, ESCROW_ERRORS } from "../lib/retry.js";
import { config } from "../lib/config.js";

type Log = (msg: string) => void;

const MAX_BACKOFF_MS = 60_000;
const backoffMs = (attempts: number) => Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** attempts) * (0.5 + Math.random() / 2);

/** A settlement the facilitator never confirmed is given up after this long (its tx has expired by then). */
const SETTLE_UNKNOWN_GIVE_UP_MS = 10 * 60_000;

export interface WorkerDeps {
  /** Reads the WASM hash live on-chain; injectable so tests never touch the network. */
  probeWasm?: (contractId: string) => Promise<string>;
  /** Looks an x402 settlement tx up on-chain. */
  lookupSettlement?: (hash: string) => Promise<SettlementStatus>;
}

export class OutboxWorker {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly outbox: Outbox,
    private readonly escrow: EscrowGateway,
    private readonly log: Log = console.log,
    deps: WorkerDeps = {},
  ) {
    this.probeWasm = deps.probeWasm ?? onChainWasmHash;
    this.lookupSettlement = deps.lookupSettlement ?? settlementStatus;
  }
  private readonly probeWasm: (contractId: string) => Promise<string>;
  private readonly lookupSettlement: (hash: string) => Promise<SettlementStatus>;

  start(intervalMs = 1_000): void {
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const job of this.outbox.due(["settle_unknown", "pending_open", "opened", "blocked"], 5)) {
        await this.process(job);
      }
    } finally {
      this.running = false;
    }
  }

  async process(job: Job): Promise<void> {
    if (job.state === "blocked") {
      // A blocked job is retried from the step it was on.
      const resume = job.open_tx ? "opened" : "pending_open";
      this.outbox.db.prepare(`UPDATE jobs SET state = ? WHERE job_id = ? AND state = 'blocked'`).run(resume, job.job_id);
      job = { ...job, state: resume, attempts: Math.max(1, job.attempts) };
    }
    if (job.state === "settle_unknown") {
      try {
        await this.resolveSettlement(job);
      } catch (err) {
        this.outbox.backoff(job.job_id, `settlement lookup failed: ${(err as Error).message}`, 15_000);
      }
      return;
    }
    const state = job.state;
    let current = job; // the row as last read: fail() must see the state the DB actually has
    try {
      // Reconcile whenever a previous submission may have landed: after a failed attempt, or
      // after a restart that left a pending_open row whose target instance was already recorded.
      if (job.attempts > 0 || (state === "pending_open" && job.contract_id)) {
        if (await this.reconcile(job)) return;
      }
      if (state === "pending_open") {
        await this.open(job);
        // Settle right away, from the row as it now is in the DB (state "opened", target instance).
        const fresh = this.outbox.byId(job.job_id);
        if (fresh?.state === "opened" && fresh.demo_fault !== "no-settle") {
          current = fresh;
          await this.settle(fresh);
        }
      } else if (state === "opened") await this.settle(job);
    } catch (err) {
      await this.fail(this.outbox.byId(current.job_id) ?? current, err);
    }
  }

  /** settlement_pending / facilitator timeout: decide from the chain whether the agent was charged. */
  private async resolveSettlement(job: Job): Promise<void> {
    const age = Date.now() - job.created_at;
    if (!job.payment_tx) {
      // No tx hash (the facilitator failed without one). If the same signed payment already paid for
      // another response, this was a duplicate submission: nothing was charged for this one.
      const sibling = job.payload_fp ? this.outbox.paidSibling(job.payload_fp, job.job_id) : undefined;
      if (sibling) {
        this.outbox.transition(job.job_id, "settle_unknown", "unpaid", { last_error: `duplicate of job ${sibling}: same signed payment` });
        this.log(`[outbox] job ${job.job_id.slice(0, 8)} was a duplicate submission of the payment that paid job ${sibling.slice(0, 8)}: not charged`);
        return;
      }
      // Otherwise we cannot look it up on-chain; re-check for a sibling for a while, then leave it to an operator.
      const wait = age < SETTLE_UNKNOWN_GIVE_UP_MS ? 15_000 : 5 * 60_000;
      this.outbox.backoff(job.job_id, "settlement outcome unknown and no tx hash: needs an operator (see /health)", wait);
      return;
    }
    const s = await this.lookupSettlement(job.payment_tx);
    if (s.status === "SUCCESS") {
      const payer = job.payer || s.payer;
      if (!payer) {
        this.outbox.backoff(job.job_id, "settlement landed but payer unknown: needs an operator", 5 * 60_000);
        return;
      }
      this.outbox.transition(job.job_id, "settle_unknown", "pending_open", { payer });
      this.log(`[outbox] ${short(job)} settlement confirmed on-chain after a non-final facilitator answer: escrow queued`);
      return;
    }
    if (s.status === "FAILED" || age > SETTLE_UNKNOWN_GIVE_UP_MS) {
      this.outbox.transition(job.job_id, "settle_unknown", "unpaid", {
        last_error: s.status === "FAILED" ? "settlement tx failed on-chain: agent not charged" : "settlement tx never landed: agent not charged",
      });
      this.log(`[outbox] ${short(job)} settlement ${s.status === "FAILED" ? "failed on-chain" : "never landed"}: not charged, no escrow`);
      return;
    }
    this.outbox.backoff(job.job_id, "settlement not on-chain yet", 10_000);
  }

  /** Aligns the local row with the on-chain escrow. Returns true if the job is done for now. */
  private async reconcile(job: Job): Promise<boolean> {
    const found = job.contract_id
      ? { contractId: job.contract_id, escrow: await this.escrow.get(hexToBytes32(job.payment_tx!), job.contract_id) }
      : await this.escrow.findAcrossHistory(hexToBytes32(job.payment_tx!));
    const onChain = found?.escrow;
    if (!found || !onChain) return false;
    const cur = { contractId: found.contractId, wasmHash: this.escrow.current().wasmHash };
    if (onChain.status === Status.Settled) {
      this.outbox.transition(job.job_id, job.state, "settled", { contract_id: cur.contractId, wasm_hash: cur.wasmHash });
      this.log(`[outbox] ${short(job)} reconciled: already settled on-chain`);
      return true;
    }
    if (onChain.status === Status.Expired) {
      this.outbox.transition(job.job_id, job.state, "expired");
      this.log(`[outbox] ${short(job)} reconciled: expired on-chain (payer refunded)`);
      return true;
    }
    if (job.state !== "opened") {
      this.outbox.transition(job.job_id, job.state, "opened", { contract_id: cur.contractId, wasm_hash: cur.wasmHash });
      this.log(`[outbox] ${short(job)} reconciled: escrow already open on-chain`);
      return true;
    }
    return false;
  }

  private async open(job: Job): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    // If we could not open before the deadline (e.g. a long RPC outage), the payer still paid:
    // open with a fresh window instead of dropping the guarantee.
    const deadline = job.deadline > now + 30 ? job.deadline : now + config.sla.escrowWindowSeconds;
    // Record the target instance BEFORE sending: if the outcome is lost (crash, timeout) and a
    // redeploy happens meanwhile, reconcile still looks on the instance the tx was sent to.
    const target = this.escrow.current().contractId;
    if (job.contract_id !== target) {
      this.outbox.db.prepare(`UPDATE jobs SET contract_id = ? WHERE job_id = ? AND state = 'pending_open'`).run(target, job.job_id);
    }
    const r = await this.escrow.open({
      requestId: hexToBytes32(job.payment_tx!),
      payer: job.payer!,
      amount: BigInt(job.amount!),
      requestHash: hexToBytes32(job.request_hash),
      deadline: BigInt(deadline),
    });
    this.outbox.transition(job.job_id, "pending_open", "opened", {
      open_tx: r.transactionHash ?? null,
      deadline,
      contract_id: r.contractId,
      wasm_hash: this.escrow.current().wasmHash,
    });
    this.log(`[outbox] ${short(job)} escrow ${r.applied ? "opened" : "was already open"} on ${r.contractId.slice(0, 6)}… tx ${r.transactionHash?.slice(0, 10)}`);
  }

  private async settle(job: Job): Promise<void> {
    if (job.demo_fault === "no-settle") {
      // Demo: the operator "crashes" and never settles; the keeper must expire it. Park the row
      // until after the deadline so it does not take a worker slot on every tick.
      const wait = Math.max(5_000, (job.deadline + 30) * 1000 - Date.now());
      this.outbox.backoff(job.job_id, "demo no-settle: left for the keeper to expire", wait);
      return;
    }
    const r = await this.escrow.settle({
      requestId: hexToBytes32(job.payment_tx!),
      responseHash: hexToBytes32(job.response_hash),
      refundBps: job.refund_bps,
      contractId: job.contract_id ?? undefined, // the instance that holds the escrow
    });
    this.outbox.transition(job.job_id, "opened", "settled", {
      settle_tx: r.transactionHash ?? null,
      contract_id: r.contractId,
      wasm_hash: this.escrow.current().wasmHash,
    });
    this.log(
      `[outbox] ${short(job)} settled (${job.sla_reason}, refund ${job.refund_bps / 100}%)${r.applied ? "" : " — already closed"} tx ${r.transactionHash?.slice(0, 10)}`,
    );
  }

  private async fail(job: Job, err: unknown): Promise<void> {
    const c = classify(err);
    // Upgrade window: `ctg upgrade` swaps the WASM on-chain a few seconds before it rewrites
    // caatinga.artifacts.json. If the on-chain WASM differs from the artifact, the failure is
    // most likely the upgrade itself: retry soon instead of parking the job.
    if (c.kind !== "contract") {
      const cur = this.escrow.current();
      const live = await this.probeWasm(cur.contractId).catch(() => undefined);
      if (live && live !== cur.wasmHash) {
        this.outbox.backoff(job.job_id, `UPGRADE_IN_PROGRESS: on-chain wasm ${live.slice(0, 8)} ≠ artifacts ${cur.wasmHash.slice(0, 8)}`, 3_000);
        this.log(`[outbox] ${short(job)} contract upgrade in progress (on-chain wasm ${live.slice(0, 8)} ≠ artifacts ${cur.wasmHash.slice(0, 8)}): retry in 3s`);
        return;
      }
    }
    if (c.kind === "contract" && c.contractError === 2) {
      this.outbox.transition(job.job_id, job.state, "blocked", {});
      this.outbox.backoff(job.job_id, "InsufficientBond: provider must top up the bond (npm run setup:bond)", 30_000);
      this.log(`[outbox] ${short(job)} BLOCKED: bond exhausted, will retry every 30s`);
      return;
    }
    if (c.kind === "contract" && c.contractError === 6) {
      this.outbox.backoff(job.job_id, "InvalidDeadline, reopening with a fresh window", 0);
      return;
    }
    if (c.kind === "retryable") {
      const delay = backoffMs(job.attempts);
      this.outbox.backoff(job.job_id, `${c.code ?? "transient"}: ${c.message}`, delay);
      this.log(`[outbox] ${short(job)} ${job.state} retry #${job.attempts + 1} in ${Math.round(delay / 1000)}s (${c.code ?? "transient"}: ${c.message.slice(0, 90)})`);
      return;
    }
    const name = c.contractError ? ESCROW_ERRORS[c.contractError] : c.code;
    this.outbox.transition(job.job_id, job.state, "blocked", {});
    this.outbox.backoff(job.job_id, `${name ?? "fatal"}: ${c.message}`, 60_000);
    this.log(`[outbox] ${short(job)} BLOCKED (${name ?? "fatal"}): ${c.message.slice(0, 120)}`);
  }
}

const short = (j: Job) => `job ${j.job_id.slice(0, 8)} pay ${j.payment_tx?.slice(0, 8)}`;
