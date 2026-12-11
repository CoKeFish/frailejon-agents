# Prior art: who already solves this, and what is different here

This project combines three pieces: an **x402 API whose calls are backed by an on-chain SLA escrow**
(with verifiable receipts), an **MCP server whose contract tools come from the Caatinga artifacts**, and a
**keeper that follows the contract lifecycle through the artifacts**. Each piece has neighbours. This page
lists them, with links, so the claims below can be checked. Research done on 2026-12-11; entries marked
*unverified* were seen only through a listing or a search summary.

## 1. Refunds and SLAs for paid API calls

| Project | Network | What it does | Difference |
|---|---|---|---|
| [x402r](https://www.producthunt.com/products/x402r-refund-protocol) (BackTrack) | Base / EVM | Escrow with a refund window and an arbiter | Refunds go through a dispute; nothing on Stellar |
| [x402Resolve](https://github.com/kamiyo-ai/x402resolve) / `@kamiyo-org/settlement` (KAMIYO) | Solana devnet | Partial refunds per violation type (timeout, 5xx, latency), decided by an oracle quorum | Closest design. Not on Stellar, no lifecycle/upgrade story |
| [x500](https://devpost.com/software/x500) | — | Automatic refund on failure or SLA miss | *Unverified* (page returned 403) |
| [IETF draft: x402 refund receipt](https://datatracker.ietf.org/doc/html/draft-hopley-x402-refund-receipt-02) | — | Receipt format only | No orchestration, no escrow |
| [Trustless Work](https://docs.trustlesswork.com/trustless-work/api-rest/introduction) | **Stellar**, production | Milestone escrow; refunds through a dispute | Not per call, not x402, no SLA measurement |

**On Stellar we found no x402 scheme with an escrow or SLA refund** (searched developers.stellar.org,
skills.stellar.org and `stellar/x402-stellar`). Here, every paid call opens an escrow keyed by the x402
settlement transaction, locks part of the provider's bond, and is settled with a refund the server
computes from measured latency and data freshness (0 / 25 / 50 / 75 %). If the operator never settles,
anyone can `expire` it after the deadline and the payer gets 100 % back; our keeper does this.

**Honest limit:** x402 on Stellar requires `payTo` to be a `G…` account, so the payment reaches the
provider first and the escrow is funded from a **pre-posted bond**, not from the payment itself. The
guarantee is "the provider has collateral on-chain that pays the refund", not a trustless hold of the
payer's money. The operator is trusted for `payer` and `amount` in `open` (see `docs/key-management.md`).

## 2. Verifiable receipts

| Project | What it does | Difference |
|---|---|---|
| [x402 "Offer & Receipt" extension](https://docs.x402.org/extensions/offer-receipt.md) | Server signs a receipt on each 200 (JWS, Ed25519 allowed) | No request or response hash, nothing anchored on-chain |
| [Cedulon draft](https://datatracker.ietf.org/doc/html/draft-dogru-cedulon-01) | SHA-256 of delivered bytes as evidence | Draft, no Stellar implementation |
| [Vauban STARK receipts draft](https://datatracker.ietf.org/doc/html/draft-vauban-x402-stark-receipts-00) | Receipts anchored on Starknet | Different chain, ZK-heavy |

Here, the escrow stores `request_hash` (method, path, sorted query) and `response_hash` (SHA-256 of the
canonical JSON body the client received, also sent as `x-response-sha256`). `GET /v1/receipts/:tx?response_sha256=…`
answers `responseMatches: true|false`, and v2 of the contract adds `receipt(request_id)` plus a
`ReceiptIssued` event. Receipts stay verifiable after a redeploy because lookups walk the artifact `history[]`.

## 3. MCP servers for Stellar contracts

| Project | Network | What it does | Difference |
|---|---|---|---|
| [rail402 / rail402-mcp](https://github.com/tolgayayci/rail402) | Stellar testnet | Facilitator, catalogue and paying MCP, `upto` scheme settled by a Soroban contract | Payment infrastructure; no contract tools from artifacts |
| [stellar-mcp-cli](https://unpkg.com/stellar-mcp-cli@0.0.18/templates/mcp_server_template/README.md) | Stellar | Generates one MCP server per contract | Fixed `CONTRACT_ID`; regenerate on every change |
| [StellarMCP](https://claudemarket.ai/mcp/siriuslattice/stellarmcp) (siriuslattice) | Stellar | 17 Horizon/SEP-41 tools; x402 on REST endpoints | Not contract-spec driven |
| [Stellar-mcp](https://glama.ai/mcp/servers/JulioMCruz/Stellar-mcp) (JulioMCruz) | Stellar | Simulate, invoke, events, deploy | *Not verified in depth*; no artifacts |
| [stellar-mcp-x402](https://socket.dev/npm/package/stellar-mcp-x402) | Stellar | Horizon data paid with x402 | Data API, not contract tools |
| Vercel `x402-mcp`, Cloudflare `paidTool`, Coinbase `@x402/mcp` | Mostly EVM | Charge per tool call | Not Stellar contracts |
| SDF x402-MCP ([announcement](https://www.stellar.org/blog/foundation-news/x402-on-stellar)) | Stellar | "In active development" | Not released at the time of writing |

Here, the MCP server reads `caatinga.artifacts.json`, fetches the **on-chain contract spec** for each
contract, and registers one simulate-only tool per function (`sla_escrow__stats`, …). Because the tools
come from the spec that is live on-chain, v2-only functions such as `sla_escrow__receipt` exist as soon as
the v2 WASM does. When the artifacts change (in-place upgrade or redeploy) the tools are rebuilt and the
connected client gets `tools/list_changed`, with no restart (`evidence/06-mcp-during-redeploy.log`,
`evidence/08-mcp-tools-rebuild.log`).
Tools never sign: `upgrade` and the constructor are excluded and every call is a simulation. The paid
tool (`fx_quote`) pays the API through x402 with a spending cap.

## 4. TTL keepers

| Project | Network | What it does | Difference |
|---|---|---|---|
| [Vigil](https://boxkit-iiv2.vercel.app/docs/vigil) (Boxkit) | Stellar | TTL monitoring, extension, archived-state recovery | *Unverified* (marketing page only) |
| [Soroban Keeper Network](https://github.com/soroban-tooling/soroban-keeper-network) | Stellar testnet | Generic keeper tasks including TTL extension | Contracts configured by hand |
| [heranca-stellar](https://github.com/ThaisFReis/heranca-stellar) | Stellar (same event) | Keeper calls a contract `bump` on a schedule, IDs from artifacts | Contract-level bump; does not follow the new WASM code entry |
| Chainlink Automation, Gelato, Keep3r | EVM | General keepers | Not Soroban |

Here, the keeper extends the **instance and the WASM code entry** of every contract listed in the
artifacts, using `extendFootprintTtl` (no contract function needed). After `ctg upgrade` it switches to the
new `wasmHash` (`evidence/05-keeper-during-upgrade.log`: it extended the v2 code entry 7 s after the
upgrade). It also reports drift between the on-chain WASM and the artifacts, expires abandoned escrows,
and alerts on low XLM or low bond. Each action has an idempotency key so restarts do not repeat it.

## 5. Other entries in this bounty

At the time of writing, the visible competing repositories (vigia-stellar, caatinga-sentinel, contractops,
zeemscript's price oracle, sertao-oracle-ai) are indexers, oracles or gateways. Several handle
`ctg upgrade` well (vigia also detects WASM drift). None of them uses x402, MPP or MCP, and none uses the
artifacts' `history[]` to keep serving data from a superseded instance.

## Summary

| Piece | Already solved elsewhere? | What is new here |
|---|---|---|
| SLA escrow for x402 calls | Other chains only (x402r, x402Resolve) | First on Stellar/Soroban that we found; refund decided by measured latency/freshness; permissionless expiry |
| Verifiable receipts | Drafts and EVM signatures | Request and response hashes anchored in the escrow, verifiable across redeploys |
| Contract MCP tools | Partly on Stellar (fixed contract IDs) | Tools generated from on-chain spec of artifact-listed contracts, rebuilt on upgrade |
| TTL keeper | Partly on Stellar | Driven by artifacts, follows the new code entry after an in-place upgrade |
