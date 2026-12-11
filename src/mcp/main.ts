// MCP server (stdio) that gives an AI agent a paid, guaranteed tool plus a live view of the
// Caatinga-deployed contracts.
//   fx_quote        pays the API with x402 from the AGENT's own wallet (spend-capped)
//   verify_receipt  checks a paid call against the on-chain escrow (current + historical IDs)
//   service_status  contract resolved from artifacts, on-chain drift, bond, outbox
//   <contract>__<fn> simulate-only tools generated from the ON-CHAIN contract spec of every
//                   contract in caatinga.artifacts.json. When `ctg upgrade` changes the
//                   artifact's wasmHash, the tools are rebuilt and the client is notified
//                   (tools/list_changed) — e.g. v2's `receipt` appears without a restart.
// Static `ctg generate` bindings cannot change at runtime, so this dynamic surface reads the
// spec with the Stellar SDK; contract IDs still come only from the artifacts. Nothing in the
// dynamic tools is signed or submitted.
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { contract } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient, wrapFetchWithPayment } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { config, explorerTx } from "../lib/config.js";
import { ArtifactStore } from "../lib/artifacts.js";
import { loadKeypair } from "../lib/keys.js";
import { sha256Hex } from "../lib/hash.js";

const log = (m: string) => process.stderr.write(`[mcp] ${m}\n`); // stdout is the MCP channel
const store = new ArtifactStore(config.artifactsDir, config.network.name, log);
await store.start();

// Coalesce the list_changed notifications fired by each register/remove during a rebuild into one.
const server = new McpServer(
  { name: "frailejon-agents", version: "0.1.0" },
  { debouncedNotificationMethods: ["notifications/tools/list_changed"] },
);
const text = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, jsonSafe, 2) }] });
function jsonSafe(_k: string, v: unknown) {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
  if (v && typeof v === "object" && (v as { type?: string }).type === "Buffer" && Array.isArray((v as { data?: unknown }).data))
    return Buffer.from((v as { data: number[] }).data).toString("hex");
  return v;
}

// ---------- paid tool ----------
let payFetch: typeof fetch | undefined;
let httpClient: x402HTTPClient | undefined;
function payer() {
  if (!payFetch) {
    const agent = loadKeypair("agent");
    const client = x402Client.fromConfig({
      schemes: [
        {
          network: "stellar:*",
          client: new ExactStellarScheme(createEd25519Signer(agent.secret(), config.caip2 as `${string}:${string}`), {
            url: config.network.rpcUrl,
          }),
        },
      ],
      spendControls: { maxAmountPerPayment: process.env.SPEND_CAP ?? "$0.02" },
    });
    httpClient = new x402HTTPClient(client);
    payFetch = wrapFetchWithPayment(fetch, client);
  }
  return { payFetch: payFetch!, http: httpClient! };
}

server.registerTool(
  "fx_quote",
  {
    description:
      `Get a fresh FX rate (e.g. USD/COP). Costs ${config.price} USDC on Stellar testnet, paid with x402 from the agent wallet. ` +
      "The call is covered by an on-chain SLA escrow: if the answer is slow or stale, part of the price is refunded automatically. " +
      "Returns the payment tx; call verify_receipt with it after ~15s.",
    inputSchema: { base: z.string().length(3).default("USD"), quote: z.string().length(3).default("COP") },
  },
  async ({ base, quote }) => {
    const { payFetch, http } = payer();
    const res = await payFetch(`${config.apiUrl}/v1/fx?base=${base}&quote=${quote}`);
    const body = await res.text();
    if (!res.ok) {
      // Only say "not charged" when we know it: a 402 before settlement or our own charged:false.
      // A failed settlement may still land on-chain (settlement_pending): never invite a second payment.
      const notCharged = /"charged"\s*:\s*false/.test(body) || (res.status === 402 && !/settl/i.test(body));
      return text({
        ok: false,
        status: res.status,
        body: body.slice(0, 300),
        charged: notCharged ? false : "unknown",
        ...(notCharged ? {} : { advice: "Do not pay again yet: the settlement may still land. Check service_status or retry later." }),
      });
    }
    const settle = http.getPaymentSettleResponse((h) => res.headers.get(h));
    return text({
      ok: true,
      data: JSON.parse(body),
      paymentTx: settle.transaction,
      explorer: explorerTx(settle.transaction),
      responseSha256: sha256Hex(body),
    });
  },
);

server.registerTool(
  "verify_receipt",
  {
    description: "Verify a paid call on-chain: escrow status (Open/Settled/Expired), refund, and whether the response hash matches.",
    inputSchema: { paymentTx: z.string().regex(/^[0-9a-f]{64}$/i), responseSha256: z.string().optional() },
  },
  async ({ paymentTx, responseSha256 }) => {
    const q = responseSha256 ? `?response_sha256=${responseSha256}` : "";
    const r = await fetch(`${config.apiUrl}/v1/receipts/${paymentTx}${q}`);
    return text(await r.json());
  },
);

server.registerTool(
  "service_status",
  { description: "Service health: contract ID and wasmHash resolved from Caatinga artifacts, on-chain version and drift, bond, outbox." },
  async () => text(await (await fetch(`${config.apiUrl}/health`)).json()),
);

// ---------- dynamic contract tools ----------
const dynamic = new Map<string, RegisteredTool>();
type SpecFn = ReturnType<contract.Spec["funcs"]>[number];

function zodFor(t: { type?: string } & Record<string, unknown>): z.ZodTypeAny | undefined {
  // SDK 17 XDR values carry a `type` discriminator.
  switch ((t as { type: string }).type) {
    case "scSpecTypeBytesN":
    case "scSpecTypeBytes":
      return z.string().regex(/^[0-9a-f]*$/i).describe("hex");
    case "scSpecTypeAddress":
      return z.string().describe("G… or C… address");
    case "scSpecTypeI128":
    case "scSpecTypeU128":
    case "scSpecTypeI64":
    case "scSpecTypeU64":
      return z.string().regex(/^-?\d+$/).describe("integer as string");
    case "scSpecTypeU32":
    case "scSpecTypeI32":
      return z.number().int();
    case "scSpecTypeBool":
      return z.boolean();
    case "scSpecTypeString":
    case "scSpecTypeSymbol":
      return z.string();
    default:
      return undefined;
  }
}
function toNative(t: { type: string }, v: unknown): unknown {
  if (t.type === "scSpecTypeBytesN" || t.type === "scSpecTypeBytes") return Buffer.from(String(v), "hex");
  if (/I128|U128|I64|U64/.test(t.type)) return BigInt(String(v));
  return v;
}

async function rebuildContractTools(reason: string) {
  const next = new Map<string, { fn: SpecFn; client: contract.Client; contractName: string }>();
  for (const name of store.contractNames()) {
    const a = store.contract(name);
    const client = await contract.Client.from({
      contractId: a.contractId,
      networkPassphrase: config.network.networkPassphrase,
      rpcUrl: config.network.rpcUrl,
      allowHttp: config.network.rpcUrl.startsWith("http://"),
    });
    for (const fn of client.spec.funcs()) {
      const fname = fn.name.toString();
      if (fname === "__constructor" || fname === "upgrade") continue;
      next.set(`${name}__${fname}`, { fn, client, contractName: name });
    }
  }
  for (const [tool, reg] of dynamic) {
    if (!next.has(tool)) {
      reg.remove();
      dynamic.delete(tool);
    }
  }
  const added: string[] = [];
  for (const [tool, { fn, client, contractName }] of next) {
    if (dynamic.has(tool)) dynamic.get(tool)!.remove();
    const inputs = fn.inputs.map((i) => ({ name: i.name.toString(), type: i.type as unknown as { type: string } }));
    const shape: Record<string, z.ZodTypeAny> = {};
    let supported = true;
    for (const i of inputs) {
      const zt = zodFor(i.type);
      if (!zt) supported = false;
      else shape[i.name] = zt;
    }
    if (!supported) continue;
    const doc = fn.doc.toString().trim();
    const reg = server.registerTool(
      tool,
      {
        description: `[simulate-only, nothing is signed] ${contractName}.${fn.name.toString()} on ${store.contract(contractName).contractId} (wasm ${store.contract(contractName).wasmHash.slice(0, 8)}). ${doc}`,
        inputSchema: shape,
      },
      async (args: Record<string, unknown>) => {
        const native = Object.fromEntries(inputs.map((i) => [i.name, toNative(i.type, args[i.name])]));
        const method = (client as unknown as Record<string, (a?: unknown) => Promise<{ result: unknown }>>)[fn.name.toString()];
        const tx = inputs.length ? await method(native) : await method();
        return text({ contract: contractName, method: fn.name.toString(), result: tx.result });
      },
    );
    dynamic.set(tool, reg);
    added.push(tool);
  }
  server.sendToolListChanged();
  log(`contract tools rebuilt (${reason}): ${added.join(", ")}`);
}

await rebuildContractTools("startup");
store.on("change", (c) => void rebuildContractTools(`${c.contract} ${c.kind} → wasm ${c.after.wasmHash.slice(0, 8)}`).catch((e) => log(`rebuild failed: ${e.message}`)));

await server.connect(new StdioServerTransport());
log(`ready; contracts from ${store.displayFile}`);
