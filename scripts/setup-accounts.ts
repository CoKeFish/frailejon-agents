// One-time testnet setup. Idempotent: safe to re-run.
// - Creates missing Stellar CLI identities (keys stay in the Stellar CLI keystore, never in the repo).
// - Adds a USDC trustline to the agent (payer) and the provider (payTo, bond owner).
// - Swaps a little testnet XLM for USDC on the built-in DEX (no captcha faucet needed).
// Usage: npm run setup:accounts [-- <agentUsdc> <providerUsdc>]
import { execFileSync } from "node:child_process";
import { Asset, BASE_FEE, Horizon, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { config, explorerTx } from "../src/lib/config.js";
import { loadKeypair, type Role } from "../src/lib/keys.js";

const HORIZON = "https://horizon-testnet.stellar.org";
const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const horizon = new Horizon.Server(HORIZON);
const [agentUsdc = "3", providerUsdc = "2"] = process.argv.slice(2);

function ensureIdentity(role: Role) {
  const alias = config.identities[role];
  try {
    execFileSync(config.stellarCli, ["keys", "address", alias], { stdio: "ignore" });
  } catch {
    console.log(`creating Stellar CLI identity ${alias}`);
    execFileSync(config.stellarCli, ["keys", "generate", alias, "--fund", "--network", config.network.name], { stdio: "inherit" });
  }
}

async function usdcBalance(pub: string): Promise<number | undefined> {
  const acc = await horizon.loadAccount(pub);
  const b = acc.balances.find((x) => "asset_code" in x && x.asset_code === "USDC" && x.asset_issuer === USDC.issuer);
  return b ? Number(b.balance) : undefined;
}

async function submit(kp: Keypair, ops: ReturnType<typeof Operation.changeTrust>[]) {
  const acc = await horizon.loadAccount(kp.publicKey());
  const tb = new TransactionBuilder(acc, { fee: BASE_FEE, networkPassphrase: config.network.networkPassphrase });
  ops.forEach((o) => tb.addOperation(o));
  const tx = tb.setTimeout(60).build();
  tx.sign(kp);
  const r = await horizon.submitTransaction(tx);
  return r.hash;
}

async function fund(role: Role, want: string) {
  const kp = loadKeypair(role);
  let bal = await usdcBalance(kp.publicKey());
  if (bal === undefined) {
    const h = await submit(kp, [Operation.changeTrust({ asset: USDC })]);
    console.log(`${role}: USDC trustline added ${explorerTx(h)}`);
    bal = 0;
  }
  if (bal >= Number(want)) {
    console.log(`${role}: already has ${bal} USDC`);
    return;
  }
  const paths = await horizon.strictReceivePaths([Asset.native()], USDC, want).call();
  if (!paths.records.length) throw new Error("No XLM→USDC path on testnet now; use https://faucet.circle.com");
  const best = paths.records[0];
  const h = await submit(kp, [
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: (Number(best.source_amount) * 1.05).toFixed(7),
      destination: kp.publicKey(),
      destAsset: USDC,
      destAmount: want,
      path: best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code, p.asset_issuer))),
    }) as unknown as ReturnType<typeof Operation.changeTrust>,
  ]);
  console.log(`${role}: swapped ~${best.source_amount} XLM → ${want} USDC ${explorerTx(h)}`);
}

for (const r of ["operator", "provider", "keeper", "agent"] as Role[]) ensureIdentity(r);
await fund("agent", agentUsdc);
await fund("provider", providerUsdc);
console.log("done. Next: npm run setup:bond");
