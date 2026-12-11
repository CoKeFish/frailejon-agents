// Key loading. Order: explicit env secret (injected at runtime, e.g. `doppler run --`) →
// Stellar CLI keystore (`stellar keys show <alias>`), the same place Caatinga's `--source`
// identities live. Secrets are never written to disk by this service and never logged.
import { execFileSync } from "node:child_process";
import { Keypair } from "@stellar/stellar-sdk";
import { config } from "./config.js";

export type Role = keyof typeof config.identities;

const ENV_SECRET: Record<Role, string> = {
  operator: "OPERATOR_SECRET",
  provider: "PROVIDER_SECRET",
  keeper: "KEEPER_SECRET",
  agent: "AGENT_SECRET",
};

const cache = new Map<Role, Keypair>();

export function loadKeypair(role: Role): Keypair {
  const hit = cache.get(role);
  if (hit) return hit;
  const fromEnv = process.env[ENV_SECRET[role]]?.trim();
  let secret = fromEnv;
  if (!secret) {
    const alias = config.identities[role];
    try {
      secret = execFileSync(config.stellarCli, ["keys", "show", alias], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      throw new Error(
        `No key for role "${role}": set ${ENV_SECRET[role]} at runtime or create the Stellar CLI ` +
          `identity "${alias}" (stellar keys generate ${alias} --fund --network testnet).`,
      );
    }
  }
  let kp: Keypair;
  try {
    kp = Keypair.fromSecret(secret);
  } catch {
    throw new Error(`Invalid secret for role "${role}" (value not shown).`);
  }
  cache.set(role, kp);
  return kp;
}

/** Public address of an identity without loading its secret. */
export function addressOf(role: Role): string {
  const alias = config.identities[role];
  return execFileSync(config.stellarCli, ["keys", "address", alias], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}
