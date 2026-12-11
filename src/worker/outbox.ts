// Outbox worker: moves paid calls on-chain (open → settle) one at a time.
// - One operator account, one in-flight transaction: no sequence-number races.
// - Before re-submitting after an unknown outcome it reads the escrow on-chain (reconcile),
//   so a submit that timed out but landed is never sent twice; the contract is idempotent too.
// - Retryable errors back off exponentially (capped); contract errors are classified.
import { onChainWasmHash, type EscrowGateway } from "../lib/escrow.js";
import { Status } from "../contracts/generated/sla_escrow/index.js";
import type { Job, Outbox } from "../lib/db.js";
import { hexToBytes32 } from "../lib/hash.js";
import { classify, ESCROW_ERRORS } from "../lib/retry.js";
import { config } from "../lib/config.js";

type Log = (msg: string) => void;

const MAX_BACKOFF_MS = 60_000;
const backoffMs = (attempts: number) => Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** attempts) * (0.5 + Math.random() / 2);

export class OutboxWorker {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly outbox: Outbox,
    private readonly escrow: EscrowGateway,
    private readonly log: Log = console.log,
    /** Reads the WASM hash live on-chain; injectable so tests never touch the network. */
    private readonly probeWasm: (contractId: string) => Promise<string> = onChainWasmHash,
  ) {}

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
      for (const job of this.outbox.due(["pending_open", "opened", "blocked"], 5)) {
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
    const state = job.state;
    try {
      if (job.attempts > 0) {
        if (await this.reconcile(job)) return;
      }
      if (state === "pending_open") await this.open(job);
      else if (state === "opened") await this.settle(job);
    } catch (err) {
      await this.fail(job, err);
    }
  }

  /** Aligns the local row with the on-chain escrow. Returns true if the job is done for now. */
  private async reconcile(job: Job): Promise<boolean> {
    const onChain = await this.escrow.get(hexToBytes32(job.payment_tx!), job.contract_id ?? undefined);
    if (!onChain) return false;
    const cur = { contractId: job.contract_id ?? this.escrow.current().contractId, wasmHash: this.escrow.current().wasmHash };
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
    if (job.demo_fault !== "no-settle") await this.settle({ ...job, state: "opened", contract_id: r.contractId });
  }

  private async settle(job: Job): Promise<void> {
    if (job.demo_fault === "no-settle") return; // demo: operator "crashes"; the keeper must expire it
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
    if (c.kind === "retryable" || /TX_PENDING|not confirmed/.test(c.message)) {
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
