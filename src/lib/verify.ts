// Receipt verification that does not trust the provider: reads the chain directly.
// Contract IDs come from caatinga.artifacts.json (current instance + history[]), the payment from
// the x402 settlement transaction itself. The provider's API is never asked.
import { EscrowGateway, settlementStatus } from "./escrow.js";
import { hexToBytes32 } from "./hash.js";
import { Status } from "../contracts/generated/sla_escrow/index.js";

export type Verdict = {
  paymentTx: string;
  payment: "SUCCESS" | "FAILED" | "NOT_FOUND";
  paidBy?: string;
  escrow?: { contractId: string; status: string; payer: string; refundBps: number; responseHash: string };
  payerMatches?: boolean;
  responseMatches?: boolean;
  ok: boolean;
};

export async function verifyReceipt(chain: EscrowGateway, paymentTx: string, responseSha256: string, me?: string): Promise<Verdict> {
  const pay = await settlementStatus(paymentTx);
  const found = await chain.findAcrossHistory(hexToBytes32(paymentTx));
  const v: Verdict = { paymentTx, payment: pay.status, paidBy: pay.payer, ok: false };
  if (found) {
    const e = found.escrow;
    const responseHash = Buffer.from(e.response_hash).toString("hex");
    v.escrow = { contractId: found.contractId, status: Status[e.status], payer: e.payer, refundBps: e.refund_bps, responseHash };
    v.payerMatches = e.payer === pay.payer && (!me || e.payer === me);
    // Expired escrows were never settled: they carry no response hash, and the payer got 100 % back.
    v.responseMatches = e.status === Status.Settled ? responseHash === responseSha256.toLowerCase() : undefined;
    v.ok = pay.status === "SUCCESS" && v.payerMatches && (e.status === Status.Expired || v.responseMatches === true);
  }
  return v;
}
