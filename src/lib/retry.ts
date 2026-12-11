// Error classification and retries for Soroban calls made through @caatinga/client.
// Classification uses the stable CAATINGA_* codes first (docs/errors.md), then transport
// symptoms. Contract errors (Error(Contract, #n)) are never retried blindly.

export type ErrorClass = "retryable" | "contract" | "fatal";

export interface Classified {
  kind: ErrorClass;
  code?: string;
  contractError?: number;
  message: string;
}

const RETRYABLE_CODES = new Set([
  "CAATINGA_XDR_SUBMIT_FAILED",
  "CAATINGA_XDR_PREPARE_FAILED", // documented code for RPC failures while preparing (docs/errors.md)
  // Also what an unreachable RPC looks like: stellar-sdk's getAccountEntry turns ANY error into
  // "Account not found", which Caatinga then classifies (friction log #10). Funding lag too.
  "CAATINGA_SIMULATION_ACCOUNT_NOT_FOUND",
  "CAATINGA_WALLET_TIMEOUT",
  // Application codes (src/lib/escrow.ts): the outcome is unknown, reconcile before resubmitting.
  "TX_PENDING",
  "TX_OUTCOME_UNKNOWN",
]);
const FATAL_CODES = new Set([
  "CAATINGA_CONTRACT_ID_NOT_FOUND",
  "CAATINGA_CONTRACT_ARTIFACT_NOT_FOUND",
  "CAATINGA_NETWORK_ARTIFACTS_MISSING",
  "CAATINGA_BINDING_METHOD_NOT_FOUND",
  "CAATINGA_WALLET_NETWORK_MISMATCH",
  "CAATINGA_MULTI_AUTH_REQUIRED",
  "CAATINGA_XDR_SIGN_FAILED",
  "CAATINGA_SIMULATION_ENTRY_ARCHIVED", // needs a restore; the keeper's TTL pass exists to prevent it
  "TX_FAILED",
  // Application codes (not Caatinga's): src/lib/artifacts.ts, src/lib/escrow.ts
  "APP_CONTRACT_NOT_DEPLOYED",
  "APP_CONTRACT_NOT_IN_HISTORY",
]);
const TRANSIENT =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|network|timeout|timed out|TRY_AGAIN_LATER|\b(?:429|502|503|504)\b|txBadSeq|sequence/i;

export function classify(err: unknown): Classified {
  const e = err as { code?: string; message?: string; cause?: unknown };
  const message = [e?.message, (e?.cause as Error | undefined)?.message].filter(Boolean).join(" | ") || String(err);
  const contract = /Error\(Contract, #(\d+)\)/.exec(message);
  if (contract) return { kind: "contract", code: e?.code, contractError: Number(contract[1]), message };
  if (e?.code && FATAL_CODES.has(e.code)) return { kind: "fatal", code: e.code, message };
  if (e?.code && RETRYABLE_CODES.has(e.code)) return { kind: "retryable", code: e.code, message };
  if (TRANSIENT.test(message)) return { kind: "retryable", code: e?.code, message };
  return { kind: "fatal", code: e?.code, message };
}

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
  onRetry?: (info: { attempt: number; delayMs: number; error: Classified }) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** Exponential backoff with full jitter. Only `retryable` errors are retried. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 5;
  const base = opts.baseMs ?? 500;
  const max = opts.maxMs ?? 8_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const c = classify(err);
      if (c.kind !== "retryable" || attempt >= attempts) throw err;
      const delayMs = Math.round(Math.random() * Math.min(max, base * 2 ** (attempt - 1)));
      opts.onRetry?.({ attempt, delayMs, error: c });
      await sleep(delayMs);
    }
  }
}

/** Contract error numbers of sla_escrow (contracts/sla_escrow/src/lib.rs). */
export const ESCROW_ERRORS: Record<number, string> = {
  1: "InvalidAmount",
  2: "InsufficientBond",
  3: "NotFound",
  4: "NotExpired",
  5: "InvalidRefund",
  6: "InvalidDeadline",
};
