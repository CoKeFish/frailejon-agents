// Demo agent: pays the API with x402 in a loop and checks every receipt on-chain.
// It signs with ITS OWN identity (frailejon-agent), with a per-payment spend cap.
// Usage: npm run agent [-- <calls> <intervalMs>]      e.g. npm run agent -- 20 4000
//        FAULTS=slow,stale,ok npm run agent            cycles demo faults (API needs DEMO_FAULTS=1)
import { x402Client, x402HTTPClient, wrapFetchWithPayment } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { config, explorerTx } from "../src/lib/config.js";
import { loadKeypair } from "../src/lib/keys.js";
import { sha256Hex } from "../src/lib/hash.js";
import { ArtifactStore } from "../src/lib/artifacts.js";
import { EscrowGateway } from "../src/lib/escrow.js";
import { verifyReceipt } from "../src/lib/verify.js";

const calls = Number(process.argv[2] ?? "10");
const intervalMs = Number(process.argv[3] ?? "5000");
const faults = (process.env.FAULTS ?? "ok").split(",");
const CAP = process.env.SPEND_CAP ?? "$0.02";

const agent = loadKeypair("agent");
const signer = createEd25519Signer(agent.secret(), config.caip2 as `${string}:${string}`);
const client = x402Client.fromConfig({
  schemes: [{ network: "stellar:*", client: new ExactStellarScheme(signer, { url: config.network.rpcUrl }) }],
  spendControls: { maxAmountPerPayment: CAP },
});
const http = new x402HTTPClient(client);
const pay = wrapFetchWithPayment(fetch, client);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t = () => new Date().toISOString().slice(11, 19);

console.log(`${t()} agent ${agent.publicKey()} · cap ${CAP} · ${calls} calls every ${intervalMs}ms`);
const pending: { n: number; tx: string; sha: string }[] = [];
// Receipts are checked on-chain by the agent itself (contract IDs from the Caatinga artifacts),
// never through the provider's API.
const artifacts = new ArtifactStore(config.artifactsDir, config.network.name, () => {});
await artifacts.start(); // hot reload: follows upgrades and redeploys like the services do
const chain = new EscrowGateway(artifacts);

for (let n = 1; n <= calls; n++) {
  const fault = faults[(n - 1) % faults.length];
  try {
    const res = await pay(`${config.apiUrl}/v1/fx?base=USD&quote=COP`, {
      headers: fault && fault !== "ok" ? { "x-demo-fault": fault } : {},
    });
    const text = await res.text();
    if (!res.ok) {
      console.log(`${t()} #${n} HTTP ${res.status} (not charged unless settled): ${text.slice(0, 120)}`);
    } else {
      const body = JSON.parse(text);
      const settle = http.getPaymentSettleResponse((h) => res.headers.get(h));
      const sha = sha256Hex(text);
      console.log(
        `${t()} #${n} USD/COP ${body.rate} sla=${body.sla.reason} refund=${body.sla.refundBps / 100}% paid tx ${settle.transaction}`,
      );
      pending.push({ n, tx: settle.transaction, sha });
    }
  } catch (err) {
    console.log(`${t()} #${n} call failed: ${(err as Error).message.slice(0, 140)} — not retried blindly`);
  }
  // Verify older receipts as they settle on-chain.
  for (const p of [...pending]) {
    try {
      const r = await verifyReceipt(chain, p.tx, p.sha, agent.publicKey());
      if (r.escrow?.status === "Settled" || r.escrow?.status === "Expired") {
        console.log(
          `${t()}    ↳ receipt #${p.n} verified on-chain by the agent (not the provider): ${r.escrow.status} on ${r.escrow.contractId.slice(0, 8)}… refund ${r.escrow.refundBps / 100}% payment=${r.payment} payerMatches=${r.payerMatches} responseMatches=${r.responseMatches} → ${r.ok ? "OK" : "MISMATCH"}`,
        );
        pending.splice(pending.indexOf(p), 1);
      }
    } catch {
      /* API restarting or RPC down: check again next round */
    }
  }
  if (n < calls) await sleep(intervalMs);
}
artifacts.stop();
console.log(`${t()} done; ${pending.length} receipts still settling (check later: npm run verify -- <tx> <sha256>). Last payment: ${pending.at(-1) ? explorerTx(pending.at(-1)!.tx) : "-"}`);
