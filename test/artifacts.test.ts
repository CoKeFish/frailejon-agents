import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArtifactStore, type ContractChange } from "../src/lib/artifacts.js";

const REAL = fs.readFileSync(path.join(import.meta.dirname, "..", "caatinga.artifacts.json"), "utf8");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 6000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await wait(100);
}

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artifacts-test-"));
  const file = path.join(dir, "caatinga.artifacts.json");
  fs.writeFileSync(file, REAL);
  const store = new ArtifactStore(dir, "testnet", () => {});
  return { dir, file, store };
}

test("artifacts: contract ID comes from the file, with history", async () => {
  const { store } = tempStore();
  await store.load();
  const parsed = JSON.parse(REAL);
  const c = parsed.networks.testnet.contracts.sla_escrow;
  assert.equal(store.contract("sla_escrow").contractId, c.contractId);
  assert.deepEqual(store.contractIdsWithHistory("sla_escrow")[0], c.contractId);
  assert.throws(() => store.contract("nope"), /not deployed/);
});

test("artifacts: in-place upgrade and redeploy are detected without restart", async () => {
  const { file, store } = tempStore();
  const changes: ContractChange[] = [];
  store.on("change", (c) => changes.push(c));
  await store.start();
  try {
    const a = JSON.parse(REAL);
    const c = a.networks.testnet.contracts.sla_escrow;
    c.wasmHash = "f".repeat(64);
    fs.writeFileSync(file, JSON.stringify(a, null, 2));
    await until(() => changes.length >= 1);
    assert.equal(changes[0]?.kind, "in-place-upgrade");
    assert.equal(store.contract("sla_escrow").wasmHash, "f".repeat(64));

    const oldId = c.history?.find((h: { contractId: string }) => h.contractId !== c.contractId)?.contractId;
    assert.ok(oldId, "fixture needs a prior contractId in history");
    c.contractId = oldId;
    fs.writeFileSync(file, JSON.stringify(a, null, 2));
    await until(() => changes.length >= 2);
    assert.equal(changes[1]?.kind, "redeploy");
    assert.equal(store.contract("sla_escrow").contractId, oldId);
  } finally {
    store.stop();
  }
});

test("artifacts: a half-written or invalid file never replaces the last good snapshot", async () => {
  const { file, store } = tempStore();
  const invalid: string[] = [];
  store.on("invalid", (w) => invalid.push(w));
  await store.start();
  try {
    const before = store.contract("sla_escrow").contractId;
    fs.writeFileSync(file, REAL.slice(0, REAL.length / 2));
    await until(() => invalid.length >= 1);
    assert.ok(invalid.length >= 1);
    assert.equal(store.contract("sla_escrow").contractId, before);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(REAL), networks: {} }));
    await until(() => invalid.length >= 2);
    assert.equal(store.contract("sla_escrow").contractId, before, "a file without the testnet block is rejected");
  } finally {
    store.stop();
  }
});
