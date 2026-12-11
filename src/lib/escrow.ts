// Typed access to the sla_escrow contract through @caatinga/client.
// The contract ID is never passed in: the client resolves it from the live ArtifactStore
// snapshot, and the client is rebuilt whenever the artifacts change (upgrade or redeploy).
// Signing: a server-side CaatingaWalletAdapter. Caatinga deliberately does not do backend
// signing (docs/scope.md), so this adapter is application code; see docs/key-management.md.
import { createCaatingaClient } from "@caatinga/client";
import type { CaatingaWalletAdapter } from "@caatinga/client";
import { createHash } from "node:crypto";
import { Keypair, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import * as SlaEscrow from "../contracts/generated/sla_escrow/index.js";
import type { ArtifactStore } from "./artifacts.js";
import { config } from "./config.js";
import { classify, withRetry, ESCROW_ERRORS, type RetryOptions } from "./retry.js";

export const CONTRACT = "sla_escrow";

/**
 * The default Caatinga binding adapter builds `new binding.Client({ contractId, publicKey, rpcUrl,
 * networkPassphrase })` with no `allowHttp`, so an http:// RPC (local quickstart, our fault proxy)
 * is refused by the SDK. We pass the generated binding through unchanged except for that flag.
 * Friction log #9.
 */
const Binding = {
  ...SlaEscrow,
  Client: class extends SlaEscrow.Client {
    constructor(o: ConstructorParameters<typeof SlaEscrow.Client>[0]) {
      super({ ...o, allowHttp: o.allowHttp ?? String(o.rpcUrl).startsWith("http://") });
    }
  },
};
export type Escrow = SlaEscrow.Escrow;

export function keypairWallet(kp: Keypair, networkPassphrase: string): CaatingaWalletAdapter {
  return {
    async getPublicKey() {
      return kp.publicKey();
    },
    async signTransaction({ xdr, networkPassphrase: np }) {
      const tx = TransactionBuilder.fromXDR(xdr, np);
      tx.sign(kp);
      return tx.toXDR();
    },
    async getNetworkPassphrase() {
      return networkPassphrase;
    },
  };
}

type Client = ReturnType<typeof createCaatingaClient>;

export class EscrowGateway {
  private client!: Client;
  private builtFor = "";

  constructor(
    private readonly store: ArtifactStore,
    private readonly signer?: Keypair,
    private readonly retry: RetryOptions = {},
  ) {}

  /** Rebuilds the Caatinga client when the artifacts snapshot changed. */
  private get c(): Client {
    const a = this.store.contract(CONTRACT);
    const key = `${a.contractId}:${a.wasmHash}`;
    if (key !== this.builtFor) {
      this.client = createCaatingaClient({
        network: config.network,
        artifacts: this.store.snapshot(),
        wallet: this.signer ? keypairWallet(this.signer, config.network.networkPassphrase) : undefined,
        walletTimeout: 10_000,
        readSourceAccount: this.signer?.publicKey(),
        contracts: { [CONTRACT]: { binding: Binding } },
      });
      this.builtFor = key;
    }
    return this.client;
  }

  current() {
    const a = this.store.contract(CONTRACT);
    return { contractId: a.contractId, wasmHash: a.wasmHash };
  }

  async version(): Promise<number> {
    return withRetry(() => this.c.contract(CONTRACT).read<number>("version"), this.retry);
  }

  async stats(): Promise<SlaEscrow.Stats> {
    return withRetry(() => this.c.contract(CONTRACT).read<SlaEscrow.Stats>("stats"), this.retry);
  }

  /**
   * Client for a specific instance. Only IDs present in the artifacts (current or `history[]`)
   * are accepted: an escrow opened before a redeploy is settled on the instance that holds it.
   */
  private clientFor(contractId?: string): Client {
    const cur = this.store.contract(CONTRACT).contractId;
    if (!contractId || contractId === cur) return this.c;
    if (!this.store.contractIdsWithHistory(CONTRACT).includes(contractId)) {
      throw Object.assign(new Error(`${contractId} is not in caatinga.artifacts.json history for ${CONTRACT}`), {
        code: "CAATINGA_CONTRACT_ID_NOT_FOUND",
      });
    }
    return createCaatingaClient({
      network: config.network,
      artifacts: this.store.snapshot(),
      wallet: this.signer ? keypairWallet(this.signer, config.network.networkPassphrase) : undefined,
      walletTimeout: 10_000,
      readSourceAccount: this.signer?.publicKey(),
      contracts: { [CONTRACT]: { binding: Binding, contractId } },
    });
  }

  async get(requestId: Buffer, contractId?: string): Promise<Escrow | null> {
    return withRetry(
      () => this.clientFor(contractId).contract(CONTRACT).read<Escrow | null>("get", { request_id: requestId }),
      this.retry,
    );
  }

  /** Looks the receipt up in the current contract, then in prior contract IDs from artifact history. */
  async findAcrossHistory(requestId: Buffer): Promise<{ contractId: string; escrow: Escrow } | null> {
    for (const contractId of this.store.contractIdsWithHistory(CONTRACT)) {
      const client = createCaatingaClient({
        network: config.network,
        artifacts: this.store.snapshot(),
        contracts: { [CONTRACT]: { binding: Binding, contractId } },
      });
      try {
        const escrow = await withRetry(
          () => client.contract(CONTRACT).read<Escrow | null>("get", { request_id: requestId }),
          this.retry,
        );
        if (escrow) return { contractId, escrow };
      } catch (err) {
        if (classify(err).kind === "retryable") throw err;
        // prior instance unreachable or archived: keep looking
      }
    }
    return null;
  }

  async open(args: {
    requestId: Buffer;
    payer: string;
    amount: bigint;
    requestHash: Buffer;
    deadline: bigint;
  }) {
    return this.invoke("open", undefined, {
      request_id: args.requestId,
      payer: args.payer,
      amount: args.amount,
      request_hash: args.requestHash,
      deadline: args.deadline,
    });
  }

  async settle(args: { requestId: Buffer; responseHash: Buffer; refundBps: number; contractId?: string }) {
    return this.invoke("settle", args.contractId, {
      request_id: args.requestId,
      response_hash: args.responseHash,
      refund_bps: args.refundBps,
    });
  }

  async expire(requestId: Buffer, contractId?: string) {
    return this.invoke("expire", contractId, { request_id: requestId });
  }

  /**
   * Single submission attempt (no blind resubmits: the caller reconciles with `get()` first,
   * because a timed-out submit may still land). Returns the boolean the contract returned.
   */
  private async invoke(method: string, contractId: string | undefined, args: Record<string, unknown>) {
    if (!this.signer) throw new Error("EscrowGateway has no signer");
    const res = await this.clientFor(contractId).contract(CONTRACT).invoke<unknown>(method, args);
    if (res.status !== "confirmed") {
      throw Object.assign(new Error(`${method} not confirmed (status ${res.status})`), {
        code: res.status === "pending" ? "TX_PENDING" : "TX_FAILED",
        transactionHash: res.transactionHash,
      });
    }
    return { applied: unwrapBool(res.result), transactionHash: res.transactionHash, contractId: res.contractId };
  }
}

function unwrapBool(result: unknown): boolean {
  const r = result as { isErr?: () => boolean; unwrap?: () => unknown; unwrapErr?: () => { message?: string } };
  if (r && typeof r.isErr === "function") {
    if (r.isErr()) {
      const name = r.unwrapErr?.()?.message ?? "?";
      const code = Object.entries(ESCROW_ERRORS).find(([, n]) => n === name)?.[0] ?? "?";
      throw new Error(`Error(Contract, #${code}) ${name}`);
    }
    return Boolean(r.unwrap?.());
  }
  return Boolean(result);
}

/** sha256 of the WASM currently installed on-chain for a contract (detects artifact drift). */
export async function onChainWasmHash(contractId: string, rpcUrl = config.network.rpcUrl): Promise<string> {
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  const wasm = await server.getContractWasmByContractId(contractId);
  return createHash("sha256").update(wasm).digest("hex");
}
