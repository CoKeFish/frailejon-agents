// Verify a paid call without asking the provider.
// Usage: npm run verify -- <paymentTx> <response-file | sha256>
//   response-file: the exact body you received (its sha256 is computed); or pass the sha256 directly.
import fs from "node:fs";
import { config, explorerTx } from "../src/lib/config.js";
import { ArtifactStore } from "../src/lib/artifacts.js";
import { EscrowGateway } from "../src/lib/escrow.js";
import { sha256Hex } from "../src/lib/hash.js";
import { verifyReceipt } from "../src/lib/verify.js";

const [tx, arg] = process.argv.slice(2);
if (!tx || !arg) {
  console.error("usage: npm run verify -- <paymentTx> <response-file | sha256>");
  process.exit(2);
}
const sha = /^[0-9a-f]{64}$/i.test(arg) ? arg : sha256Hex(fs.readFileSync(arg, "utf8"));
const store = new ArtifactStore(config.artifactsDir, config.network.name, () => {});
await store.load();
const v = await verifyReceipt(new EscrowGateway(store), tx, sha);
console.log(JSON.stringify({ ...v, explorer: explorerTx(tx), checkedWithoutProvider: true }, null, 2));
process.exit(v.ok ? 0 : 1);
