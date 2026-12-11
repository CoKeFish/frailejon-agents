// The provider tops up the SLA guarantee bond in the escrow contract.
// Contract ID resolved from caatinga.artifacts.json; signed by the provider identity.
// Usage: npm run setup:bond [-- <usdc>]   (default 1 USDC)
import { createCaatingaClient } from "@caatinga/client";
import * as SlaEscrow from "../src/contracts/generated/sla_escrow/index.js";
import { config, explorerTx } from "../src/lib/config.js";
import { ArtifactStore } from "../src/lib/artifacts.js";
import { keypairWallet, CONTRACT } from "../src/lib/escrow.js";
import { loadKeypair } from "../src/lib/keys.js";

const usdc = Number(process.argv[2] ?? "1");
const store = new ArtifactStore(config.artifactsDir, config.network.name);
await store.load();
const provider = loadKeypair("provider");
const client = createCaatingaClient({
  network: config.network,
  artifacts: store.snapshot(),
  wallet: keypairWallet(provider, config.network.networkPassphrase),
  contracts: { [CONTRACT]: { binding: SlaEscrow } },
});
const amount = BigInt(Math.round(usdc * 1e7));
const res = await client.contract(CONTRACT).invoke("deposit_bond", { from: provider.publicKey(), amount });
console.log(`deposit_bond ${usdc} USDC → ${res.status} ${res.transactionHash ? explorerTx(res.transactionHash) : ""}`);
const stats = await client.contract(CONTRACT).read<SlaEscrow.Stats>("stats");
console.log(`bond ${Number(stats.bond) / 1e7} USDC · locked ${Number(stats.locked) / 1e7} · available ${Number(stats.available) / 1e7}`);
