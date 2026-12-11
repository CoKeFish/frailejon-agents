// SLA policy: decides the refund for a call that was delivered and paid.
// Calls that fail outright (HTTP >= 400) are never charged by x402, so they need no refund;
// the escrow covers calls that were charged but delivered a degraded result.

export interface SlaInput {
  latencyMs: number;
  maxLatencyMs: number;
  stale: boolean; // upstream failed, answer served from cache
}

export interface SlaVerdict {
  refundBps: number;
  reason: "ok" | "slow" | "stale" | "slow+stale";
}

export const REFUND_SLOW_BPS = 2_500; // 25 % back when latency exceeds the SLA
export const REFUND_STALE_BPS = 5_000; // 50 % back when the data is not fresh

export function evaluateSla(i: SlaInput): SlaVerdict {
  const slow = i.latencyMs > i.maxLatencyMs;
  if (slow && i.stale) return { refundBps: Math.min(10_000, REFUND_SLOW_BPS + REFUND_STALE_BPS), reason: "slow+stale" };
  if (i.stale) return { refundBps: REFUND_STALE_BPS, reason: "stale" };
  if (slow) return { refundBps: REFUND_SLOW_BPS, reason: "slow" };
  return { refundBps: 0, reason: "ok" };
}
