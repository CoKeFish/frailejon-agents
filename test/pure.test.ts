import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateSla } from "../src/lib/sla.js";
import { canonicalJson, hexToBytes32, requestHash } from "../src/lib/hash.js";
import { classify, withRetry } from "../src/lib/retry.js";

test("SLA: refund grows with the kind of degradation", () => {
  const max = 1500;
  assert.deepEqual(evaluateSla({ latencyMs: 200, maxLatencyMs: max, stale: false }), { refundBps: 0, reason: "ok" });
  assert.deepEqual(evaluateSla({ latencyMs: 2000, maxLatencyMs: max, stale: false }), { refundBps: 2500, reason: "slow" });
  assert.deepEqual(evaluateSla({ latencyMs: 200, maxLatencyMs: max, stale: true }), { refundBps: 5000, reason: "stale" });
  assert.deepEqual(evaluateSla({ latencyMs: 2000, maxLatencyMs: max, stale: true }), { refundBps: 7500, reason: "slow+stale" });
});

test("hash: canonical JSON is key-order independent, request hash ignores query order", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } }), '{"a":{"c":[3,{"e":0,"f":1}],"d":2},"b":1}');
  assert.equal(requestHash("get", "/v1/fx", { quote: "COP", base: "USD" }), requestHash("GET", "/v1/fx", { base: "USD", quote: "COP" }));
  assert.throws(() => hexToBytes32("abc"));
  assert.equal(hexToBytes32("ab".repeat(32)).length, 32);
});

test("retry: classify contract errors, Caatinga codes and transport symptoms", () => {
  assert.deepEqual(
    [classify(new Error("HostError: Error(Contract, #2)")).kind, classify(new Error("HostError: Error(Contract, #2)")).contractError],
    ["contract", 2],
  );
  assert.equal(classify(Object.assign(new Error("x"), { code: "CAATINGA_CONTRACT_ID_NOT_FOUND" })).kind, "fatal");
  assert.equal(classify(Object.assign(new Error("x"), { code: "CAATINGA_XDR_SUBMIT_FAILED" })).kind, "retryable");
  assert.equal(classify(new Error("fetch failed", { cause: new Error("ECONNREFUSED") })).kind, "retryable");
  assert.equal(classify(new Error("Request failed with status code 503")).kind, "retryable");
  assert.equal(classify(new Error("something unexpected")).kind, "fatal");
});

test("retry: retries only retryable errors, with bounded attempts", async () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);
  let n = 0;
  const v = await withRetry(async () => {
    if (++n < 3) throw new Error("ECONNRESET");
    return "ok";
  }, { sleep, baseMs: 100, maxMs: 1000 });
  assert.equal(v, "ok");
  assert.equal(n, 3);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps.every((ms) => ms >= 0 && ms <= 1000));

  let m = 0;
  await assert.rejects(withRetry(async () => { m++; throw new Error("Error(Contract, #3)"); }, { sleep }));
  assert.equal(m, 1, "contract errors are never retried");

  let k = 0;
  await assert.rejects(withRetry(async () => { k++; throw new Error("timeout"); }, { sleep, attempts: 4 }));
  assert.equal(k, 4, "gives up after the attempt budget");
});
