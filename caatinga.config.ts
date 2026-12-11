import { defineConfig } from "@caatinga/core";
// The payment token is Circle's testnet USDC Stellar Asset Contract. It is not deployed by
// Caatinga, so it is not in caatinga.artifacts.json; we take it from the x402 package so the
// escrow and the x402 paywall can never disagree on the asset.
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";

// `SLA_ESCROW_V2=1 npx ctg upgrade sla_escrow ...` builds the v2 WASM (adds the `receipt`
// view and a ReceiptIssued event; storage layout unchanged).
const v2 = process.env.SLA_ESCROW_V2 === "1";

export default defineConfig({
  project: "frailejon-agents",
  defaultNetwork: "testnet",
  contracts: {
    sla_escrow: {
      path: "./contracts/sla_escrow",
      wasm: "./contracts/sla_escrow/target/wasm32v1-none/release/sla_escrow.wasm",
      // buildFeatures takes raw `stellar contract build` flags, not feature names (friction log #7).
      ...(v2 ? { buildFeatures: ["--features", "v2"] } : {}),
      // `dependsOn`, `kind` and `args` are optional in docs/config.md, but the `defineConfig`
      // type requires them (friction log #6), so they are spelled out.
      dependsOn: [],
      deployArgs: {
        admin: "${source.address}",
        token: USDC_TESTNET_ADDRESS,
      },
    },
  },
  networks: {
    testnet: {
      rpcUrl: "https://soroban-testnet.stellar.org",
      networkPassphrase: "Test SDF Network ; September 2015",
    },
  },
  frontend: {
    framework: "vite-react",
    bindingsOutput: "./src/contracts/generated",
  },
  // After a full `ctg deploy`, hand day-to-day operation to the service account.
  // The admin (deployer) keeps only upgrade and bond-withdrawal rights.
  postDeploy: [
    {
      contract: "sla_escrow",
      method: "set_operator",
      args: { operator: "frailejon-operator" },
      kind: "invoke",
    },
  ],
  postDeployRead: [
    { contract: "sla_escrow", method: "version", kind: "read", args: {}, expect: { matcher: "reachable" } },
  ],
  smoke: {
    reads: [
      // The deployed contract must report the version this config builds (2 with SLA_ESCROW_V2=1).
      { contract: "sla_escrow", method: "version", args: {}, expect: { matcher: "equals", value: v2 ? 2 : 1 } },
      { contract: "sla_escrow", method: "stats", args: {}, expect: { matcher: "reachable" } },
    ],
  },
});
