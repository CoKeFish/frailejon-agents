import { createHash } from "node:crypto";

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortDeep((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function hexToBytes32(hex: string): Buffer {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`expected 32-byte hex, got "${hex}"`);
  return Buffer.from(hex, "hex");
}

/** Hash of a request: method, path and sorted query. Payment headers are excluded. */
export function requestHash(method: string, path: string, query: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({ method: method.toUpperCase(), path, query }));
}
