# Prior art: who already solves this, and what is different here

This project combines three pieces: an **x402 API whose calls are backed by an on-chain SLA escrow**
(with verifiable receipts), an **MCP server whose contract tools come from the Caatinga artifacts**, and a
**keeper that follows the contract lifecycle through the artifacts**. Each piece has neighbours. This page
lists them, with links, so the claims below can be checked. Research done on 2026-12-11; entries marked
*unverified* were seen only through a listing or a search summary.

## Stellar MPP (Machine Payments Protocol)

Stellar's own agent-payment stack ([`@stellar/mpp`](https://github.com/stellar/stellar-mpp-sdk), docs under
*Agentic payments → MPP*): **charge** (one SEP-41 transfer per request) and **session** (a one-way payment
channel contract, [`stellar-experimental/one-way-channel`](https://github.com/stellar-experimental/one-way-channel),
with off-chain cumulative commitments, a channel watcher and crash-safe close helpers). It solves *paying*
many times cheaply, and does it well: we do not compete with it. What it does not give the agent is a
**per-call, on-chain record of what was delivered**: an MPP receipt is a header issued by the server.
Here every paid call leaves the request and response hashes in a contract the agent can read and check
by itself (`npm run verify`), across contract upgrades and redeploys. The escrow/receipt layer sits after
the payment, so it could sit behind MPP as it sits behind x402 (not implemented).

## 1. Refunds and SLAs for paid API calls

| Project | Network | What it does | Difference |
|---|---|---|---|
| [x402r](https://www.producthunt.com/products/x402r-refund-protocol) (BackTrack) | Base / EVM | Escrow with a refund window and an arbiter | Refunds go through a dispute; nothing on Stellar |
| [x402Resolve](https://github.com/kamiyo-ai/x402resolve) / `@kamiyo-org/settlement` (KAMIYO) | Solana devnet | Partial refunds per violation type (timeout, 5xx, latency), decided by an oracle quorum | Closest design. Not on Stellar, no lifecycle/upgrade story |
| [x500](https://devpost.com/software/x500) | — | Automatic refund on failure or SLA miss | *Unverified* (page returned 403) |
| [IETF draft: x402 refund receipt](https://datatracker.ietf.org/doc/html/draft-hopley-x402-refund-receipt-02) | — | Receipt format only | No orchestration, no escrow |
| [Trustless Work](https://docs.trustlesswork.com/trustless-work/api-rest/introduction) | **Stellar**, production | Milestone escrow; refunds through a dispute | Not per call, not x402, no SLA measurement |
| [Accensa contracts](https://github.com/Open-source-contribution-1010/accensa-contracts) | **Stellar** testnet | `RefundVault`: merchant float that pays refunds for x402 payments, within a time window and a cap, optionally gated by an oracle policy; `ReceiptAnchor` stores Merkle roots of receipts | **Closest neighbour on Stellar.** Every refund needs the merchant's authorization; no per-call quality measurement; nobody but the merchant can trigger a refund |
| [x402-upto-stellar](https://github.com/codekaya/x402-upto-stellar) | **Stellar** testnet | x402 `upto` scheme: lock a cap, settle actual usage, refund the difference; `reclaim` is permissionless after the window | Refund = unused budget (metering), not service quality |
| [StellarSage](https://github.com/Romansage6/stellarsage) | **Stellar** testnet | 402 → USDC escrow → human answers; full refund if the worker quorum does not agree | Refund by consensus, admin-settled, "no permissionless timeout refund yet" |
| [Aetheris](https://github.com/olarh0170-netizen/aetheris-stellar-payments) | **Stellar** testnet | Payment channel with off-chain vouchers; payer refunds the remainder after expiry | Time-based remainder, no quality signal |
| [x402 issue #4122](https://github.com/x402-foundation/x402/issues/4122) / PR #4124 | Stellar (proposal) | `auth-capture` binding with a Soroban escrow (authorize, capture, void, refund, reclaim) | Open proposal; refunds decided by the server, not tied to an SLA |

**Refunds and escrows for x402 already exist on Stellar** (above; an earlier version of this page said
otherwise, which was wrong). What we did not find, on Stellar or elsewhere in this combination:

- a refund **per call, decided by measured service quality** (latency and freshness → 0 / 25 / 50 / 75 %);
- an escrow keyed by the x402 settlement tx that stores **request and response hashes**, so the agent can
  check that what it received is what was settled;
- a **permissionless `expire`** that refunds 100 % if the operator never settles (our keeper calls it);
- all of it **surviving contract upgrades and redeploys**, via Caatinga's artifact history.

Accensa is the closest design (merchant-funded vault, receipts anchored on-chain); the differences are who
can trigger a refund (merchant only there, a deadline anyone can enforce here) and what the receipt
proves (a Merkle root of receipts there, the hash of the exact response here).

**Honest limit:** x402 on Stellar requires `payTo` to be a `G…` account, so the payment reaches the
provider first and the escrow is funded from a **pre-posted bond**, not from the payment itself. The
guarantee is "the provider has collateral on-chain that pays the refund", not a trustless hold of the
payer's money. The operator is trusted for `payer` and `amount` in `open` (see `docs/key-management.md`).

## 2. Verifiable receipts

| Project | What it does | Difference |
|---|---|---|
| [Accensa `ReceiptAnchor`](https://github.com/Open-source-contribution-1010/accensa-contracts) | **Stellar**: Merkle roots of x402 receipts anchored on-chain | Batched; its README does not say whether a leaf includes the response hash |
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
| [stellar-x402-mcp/monorepo](https://github.com/stellar-x402-mcp/monorepo) | Stellar testnet | MCP + 402 micropayments (SAC transfers, claimable balances, state channel) | Fixed tool set; no artifacts, no refunds |
| [syronlabs/stellar-mcp](https://github.com/syronlabs/stellar-mcp) | Stellar | Classic + Soroban tools, including contract build/deploy/introspection | General-purpose; not driven by Caatinga artifacts |
| Vercel `x402-mcp`, Cloudflare `paidTool`, Coinbase `@x402/mcp` | Mostly EVM | Charge per tool call | Not Stellar contracts |
| SDF x402-MCP ([announcement](https://www.stellar.org/blog/foundation-news/x402-on-stellar)) | Stellar | "In active development" | Not released at the time of writing |

Here, the MCP server reads `caatinga.artifacts.json`, fetches the **on-chain contract spec** for each
contract, and registers one simulate-only tool per function (`sla_escrow__stats`, …). Because the tools
come from the spec that is live on-chain, v2-only functions such as `sla_escrow__receipt` exist as soon as
the v2 WASM does. When the artifacts change (in-place upgrade or redeploy) the tools are rebuilt and the
connected client gets `tools/list_changed`, with no restart (`evidence/11-mcp-during-upgrade.log`: one notification, 12 → 13 tools;
`evidence/08-mcp-tools-rebuild.log`).
Tools never sign: `upgrade` and the constructor are excluded and every call is a simulation. The paid
tool (`fx_quote`) pays the API through x402 with a spending cap.

## 4. TTL keepers

| Project | Network | What it does | Difference |
|---|---|---|---|
| [Vigil](https://boxkit-iiv2.vercel.app/docs/vigil) (Boxkit) | Stellar | TTL monitoring, extension, archived-state recovery | *Unverified* (marketing page only) |
| [Soroban Keeper Network](https://github.com/soroban-tooling/soroban-keeper-network) | Stellar testnet | Generic keeper tasks including TTL extension | Contracts configured by hand |
| [heranca-stellar](https://github.com/ThaisFReis/heranca-stellar) | Stellar (same event) | Keeper calls a contract `bump` on a schedule, IDs from artifacts | Contract-level bump; does not follow the new WASM code entry |
| [SDF guide: extending WASM TTL](https://developers.stellar.org/docs/build/guides/conventions/extending-wasm-ttl) | Stellar docs | The base technique we use (`extendFootprintTtl` on the code entry) | Technique, not a service |
| Chainlink Automation, Gelato, Keep3r | EVM | General keepers | Not Soroban |

Here, the keeper extends the **instance and the WASM code entry** of every contract listed in the
artifacts, using `extendFootprintTtl` (no contract function needed). After `ctg upgrade` it switches to the
new `wasmHash` (`evidence/05-keeper-during-upgrade.log`: it extended the v2 code entry 7 s after the
upgrade). It also reports drift between the on-chain WASM and the artifacts, expires abandoned escrows,
and alerts on low XLM or low bond. Each action has an idempotency key so restarts do not repeat it.

## 5. Other entries in this bounty

At the time of writing, the visible competing repositories (vigia-stellar, caatinga-sentinel, contractops,
zeemscript's price oracle, sertao-oracle-ai) are indexers, oracles or gateways. Several handle
`ctg upgrade` well (vigia also detects WASM drift; some keep their own version history). None of them uses
x402, MPP or MCP, and none that we could see settles or verifies against a superseded instance through the
artifacts' `history[]`.

## Summary

| Piece | Already solved elsewhere? | What is new here |
|---|---|---|
| Refunds for x402 calls | Yes, on Stellar too (Accensa, x402-upto, StellarSage) and elsewhere (x402r, x402Resolve) | Refund per call decided by measured latency/freshness, backed by a provider bond, with a permissionless 100 % expiry |
| Verifiable receipts | Batched on Stellar (Accensa), drafts and EVM signatures elsewhere | Per-call request and response hashes in the escrow, verifiable across redeploys |
| Contract MCP tools | Partly on Stellar (fixed contract IDs) | Tools generated from on-chain spec of artifact-listed contracts, rebuilt on upgrade |
| TTL keeper | Partly on Stellar | Driven by artifacts, follows the new code entry after an in-place upgrade |
