// Durable outbox (node:sqlite, built into Node 22). Each paid call is one row; the x402
// settlement transaction hash is UNIQUE, so a replayed or duplicated payment can never create a
// second escrow, even across restarts or concurrent requests.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type JobState =
  | "awaiting_payment" // response produced, x402 settlement not confirmed yet
  | "unpaid" // x402 did not settle (payment rejected, or its tx failed / never landed): nothing to guarantee
  | "settle_unknown" // the facilitator's answer was not final (pending / timeout): resolved on-chain by the worker
  | "pending_open" // paid: escrow must be opened on-chain
  | "opened" // escrow open on-chain: must be settled
  | "settled"
  | "expired"
  | "blocked"; // needs a human (e.g. bond exhausted); retried slowly

export interface Job {
  job_id: string;
  payment_tx: string | null;
  payer: string | null;
  amount: string | null;
  request_hash: string;
  response_hash: string;
  refund_bps: number;
  sla_reason: string;
  deadline: number;
  state: JobState;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  open_tx: string | null;
  settle_tx: string | null;
  expire_tx: string | null;
  contract_id: string | null;
  wasm_hash: string | null;
  demo_fault: string | null;
  created_at: number;
  updated_at: number;
}

export class Outbox {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        payment_tx TEXT UNIQUE,
        payer TEXT,
        amount TEXT,
        request_hash TEXT NOT NULL,
        response_hash TEXT NOT NULL,
        refund_bps INTEGER NOT NULL,
        sla_reason TEXT NOT NULL,
        deadline INTEGER NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        open_tx TEXT, settle_tx TEXT, expire_tx TEXT,
        contract_id TEXT, wasm_hash TEXT,
        demo_fault TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state, next_attempt_at);
      CREATE TABLE IF NOT EXISTS keeper_runs (
        run_key TEXT PRIMARY KEY,
        detail TEXT,
        created_at INTEGER NOT NULL
      );
    `);
  }

  createPendingResponse(j: {
    job_id: string;
    request_hash: string;
    response_hash: string;
    refund_bps: number;
    sla_reason: string;
    deadline: number;
    demo_fault?: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO jobs (job_id, request_hash, response_hash, refund_bps, sla_reason, deadline, state, demo_fault, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'awaiting_payment', ?, ?, ?)`,
      )
      .run(j.job_id, j.request_hash, j.response_hash, j.refund_bps, j.sla_reason, j.deadline, j.demo_fault ?? null, now, now);
  }

  /**
   * Binds the x402 settlement to the job. Returns false when that payment tx is already bound
   * to another job (duplicate/replayed payment): the UNIQUE constraint is the idempotency key.
   */
  markPaid(jobId: string, paymentTx: string, payer: string, amount: string): boolean {
    try {
      const r = this.db
        .prepare(
          `UPDATE jobs SET payment_tx = ?, payer = ?, amount = ?, state = 'pending_open', updated_at = ?
           WHERE job_id = ? AND state = 'awaiting_payment'`,
        )
        .run(paymentTx, payer, amount, Date.now(), jobId);
      return r.changes === 1;
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) return false;
      throw err;
    }
  }

  /**
   * The facilitator did not confirm the settlement (settlement_pending, timeout). The payment
   * may still land, so this is NOT terminal: the worker looks the tx up on-chain.
   * Returns false if that tx is already bound to another job.
   */
  markSettleUnknown(jobId: string, paymentTx: string | null, payer: string | null, amount: string, reason: string): boolean {
    try {
      const r = this.db
        .prepare(
          `UPDATE jobs SET payment_tx = ?, payer = ?, amount = ?, state = 'settle_unknown', last_error = ?, updated_at = ?
           WHERE job_id = ? AND state = 'awaiting_payment'`,
        )
        .run(paymentTx, payer, amount, reason.slice(0, 500), Date.now(), jobId);
      return r.changes === 1;
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) return false;
      throw err;
    }
  }

  /** Rows that need a human: paid-but-unbound, unresolved settlements, blocked. Shown in /health. */
  attention(olderThanMs = 120_000): { awaitingPayment: number; settleUnknown: number; blocked: number } {
    const cutoff = Date.now() - olderThanMs;
    const n = (sql: string, ...a: (string | number)[]) => (this.db.prepare(sql).get(...a) as { n: number }).n;
    return {
      awaitingPayment: n(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'awaiting_payment' AND created_at < ?`, cutoff),
      settleUnknown: n(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'settle_unknown'`),
      blocked: n(`SELECT COUNT(*) AS n FROM jobs WHERE state = 'blocked'`),
    };
  }

  markUnpaid(jobId: string, reason: string): void {
    this.db
      .prepare(`UPDATE jobs SET state = 'unpaid', last_error = ?, updated_at = ? WHERE job_id = ? AND state = 'awaiting_payment'`)
      .run(reason, Date.now(), jobId);
  }

  due(states: JobState[], limit = 10): Job[] {
    const marks = states.map(() => "?").join(",");
    return this.db
      .prepare(`SELECT * FROM jobs WHERE state IN (${marks}) AND next_attempt_at <= ? ORDER BY created_at LIMIT ?`)
      .all(...states, Date.now(), limit) as unknown as Job[];
  }

  transition(jobId: string, from: JobState, to: JobState, fields: Partial<Job> = {}): boolean {
    const sets = Object.keys(fields).map((k) => `${k} = ?`);
    const r = this.db
      .prepare(
        `UPDATE jobs SET state = ?, attempts = 0, next_attempt_at = 0, last_error = NULL${sets.length ? ", " + sets.join(", ") : ""}, updated_at = ?
         WHERE job_id = ? AND state = ?`,
      )
      .run(to, ...(Object.values(fields) as (string | number | null)[]), Date.now(), jobId, from);
    return r.changes === 1;
  }

  backoff(jobId: string, error: string, delayMs: number): void {
    this.db
      .prepare(`UPDATE jobs SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE job_id = ?`)
      .run(Date.now() + delayMs, error.slice(0, 500), Date.now(), jobId);
  }

  byId(idOrTx: string): Job | undefined {
    return this.db.prepare(`SELECT * FROM jobs WHERE job_id = ? OR payment_tx = ?`).get(idOrTx, idOrTx) as unknown as Job | undefined;
  }

  counts(): Record<string, number> {
    const rows = this.db.prepare(`SELECT state, COUNT(*) AS n FROM jobs GROUP BY state`).all() as { state: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.state, r.n]));
  }

  /** Records a keeper action once per key. Returns false if it already ran. */
  claimRun(runKey: string, detail: string): boolean {
    try {
      this.db.prepare(`INSERT INTO keeper_runs (run_key, detail, created_at) VALUES (?, ?, ?)`).run(runKey, detail, Date.now());
      return true;
    } catch (err) {
      if (String((err as Error).message).includes("UNIQUE")) return false;
      throw err;
    }
  }

  releaseRun(runKey: string): void {
    this.db.prepare(`DELETE FROM keeper_runs WHERE run_key = ?`).run(runKey);
  }
}
