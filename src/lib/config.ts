// Runtime configuration. Contract IDs are NOT here on purpose: they always come from
// caatinga.artifacts.json (see artifacts.ts). Network name/RPC/passphrase come from the same
// caatinga.config.ts networks the CLI uses, with an optional RPC override for fault injection.
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveNetwork } from "@caatinga/core";
import { Networks } from "@stellar/stellar-sdk";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? fallback : v.trim();
}

// Network comes from caatinga.config.ts through Caatinga's own loader, so the service and
// the CLI can never point at different RPCs or passphrases.
const caatingaConfig = await loadConfig({ cwd: ROOT });
const resolved = resolveNetwork(caatingaConfig, env("NETWORK", caatingaConfig.defaultNetwork ?? "testnet"));
// Compared by passphrase (isMainnetNetwork is exported by @caatinga/core but not in docs/public-api.md).
if (resolved.config.networkPassphrase === Networks.PUBLIC) {
  throw new Error("This service is testnet-only; refusing to start on mainnet.");
}

export const config = {
  network: {
    name: resolved.name,
    rpcUrl: env("RPC_URL", resolved.config.rpcUrl),
    networkPassphrase: resolved.config.networkPassphrase,
  },
  caip2: `stellar:${resolved.name}`,
  /** Per-request timeout for every Soroban RPC call (the SDK default is no limit). */
  rpcTimeoutMs: Number(env("RPC_TIMEOUT_MS", "15000")),
  artifactsDir: env("ARTIFACTS_DIR", ROOT),
  dbPath: env("DB_PATH", path.join(ROOT, "data", "frailejon.db")),
  apiPort: Number(env("API_PORT", "4021")),
  apiUrl: env("API_URL", "http://localhost:4021"),
  facilitatorUrl: env("FACILITATOR_URL", "https://www.x402.org/facilitator"),
  price: env("PRICE", "$0.01"),
  identities: {
    operator: env("OPERATOR_IDENTITY", "frailejon-operator"),
    provider: env("PROVIDER_IDENTITY", "frailejon-provider"),
    keeper: env("KEEPER_IDENTITY", "frailejon-keeper"),
    agent: env("AGENT_IDENTITY", "frailejon-agent"),
  },
  sla: {
    maxLatencyMs: Number(env("SLA_MAX_LATENCY_MS", "1500")),
    escrowWindowSeconds: Number(env("ESCROW_WINDOW_SECONDS", "600")),
  },
  demoFaults: env("DEMO_FAULTS", "0") === "1",
  stellarCli: env("STELLAR_CLI", "stellar"),
  keeper: {
    intervalMs: Number(env("KEEPER_INTERVAL_MS", "15000")),
    ttlThresholdLedgers: Number(env("TTL_THRESHOLD_LEDGERS", String(14 * 17_280))),
    ttlExtendToLedgers: Number(env("TTL_EXTEND_TO_LEDGERS", String(30 * 17_280))),
    minXlm: Number(env("MIN_XLM_BALANCE", "50")),
  },
};

export const explorerTx = (hash: string) => `https://stellar.expert/explorer/${config.network.name}/tx/${hash}`;
