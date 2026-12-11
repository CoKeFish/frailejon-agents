// Upstream FX data with a last-good cache. A cached answer is marked `stale` so the SLA
// policy can refund part of the price.
const cache = new Map<string, { rates: Record<string, number>; fetchedAt: string }>();
const SOURCE = "https://open.er-api.com/v6/latest/";

export interface Rate {
  rate: number;
  source: string;
  fetchedAt: string;
  stale: boolean;
}

export async function getRate(base: string, quote: string, opts: { forceStale?: boolean; timeoutMs?: number } = {}): Promise<Rate> {
  if (!/^[A-Z]{3}$/.test(base) || !/^[A-Z]{3}$/.test(quote)) throw new Error("base and quote must be ISO 4217 codes");
  const cached = cache.get(base);
  if (!(opts.forceStale && cached)) {
    try {
      const r = await fetch(SOURCE + base, { signal: AbortSignal.timeout(opts.timeoutMs ?? 3_000) });
      if (!r.ok) throw new Error(`upstream HTTP ${r.status}`);
      const j = (await r.json()) as { result?: string; rates?: Record<string, number> };
      if (j.result !== "success" || !j.rates) throw new Error("upstream returned no rates");
      const entry = { rates: j.rates, fetchedAt: new Date().toISOString() };
      cache.set(base, entry);
      if (!opts.forceStale) return pick(entry, quote, false);
    } catch (err) {
      if (!cached) throw err;
    }
  }
  const entry = cache.get(base);
  if (!entry) throw new Error("no cached rate");
  return pick(entry, quote, true);
}

function pick(entry: { rates: Record<string, number>; fetchedAt: string }, quote: string, stale: boolean): Rate {
  const rate = entry.rates[quote];
  if (typeof rate !== "number") throw new Error(`unknown currency ${quote}`);
  return { rate, source: "open.er-api.com", fetchedAt: entry.fetchedAt, stale };
}
