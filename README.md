# Frailejón Agents: pay-per-call APIs with an on-chain SLA, deployed and upgraded with Caatinga

Submission by team **Frailejón** to the *Backend, Automation & Agents* bounty of Latam Caatinga Bounties
(GrantFox × NearX Labs × Stellar). **Testnet only, no real funds.**

**Project page:** https://frailejon-agents.vercel.app · **Demo video (2:30):** https://youtu.be/nwAty2PDRJM (mirror: https://frailejon-agents.vercel.app/demo.mp4)

An AI agent pays for an API call with **x402** (USDC on Stellar testnet). Every paid call is backed by a
Soroban **SLA escrow**: the provider keeps a bond on-chain, and if the answer was slow or stale the
escrow refunds part of the price to the agent. Each settlement stores the hashes of the request and the
response. **The agent verifies every receipt itself, without asking the provider:** it resolves the escrow
contract (current instance and every superseded one) from `caatinga.artifacts.json`, reads the escrow
on-chain, checks that the x402 settlement transaction succeeded and was paid by it, and compares the
on-chain response hash with the sha256 of the body it received (`npm run verify -- <tx> <file|sha256>`,
`evidence/14-verify-receipt-without-provider.txt`). A tampered response fails. Around the contract run three services
that take every contract ID from `caatinga.artifacts.json` and keep working while the contract is
upgraded:

- **API** (`src/api`): x402 paywall, SLA measurement, durable outbox that opens and settles escrows.
- **Keeper** (`src/keeper`): extends instance and WASM TTL for every contract in the artifacts, expires
  abandoned escrows (100 % refund), detects on-chain WASM drift, alerts on low XLM / low bond.
- **MCP server** (`src/mcp`): a paid `fx_quote` tool for agents, plus simulate-only tools generated from
  the contract's on-chain spec, rebuilt when the artifacts change.

```
 agent ──x402 pay──▶ API ──verify/settle──▶ x402 facilitator ──▶ USDC to provider
   │                  │ measures latency/freshness → refund 0/25/50/75 %
   │                  ▼
   │            SQLite outbox (UNIQUE payment tx) ──open/settle──▶ sla_escrow (Soroban)
   │                                                              ▲   bond, escrows, receipts
   └── GET /v1/receipts/:tx  (reads the escrow on-chain)          │
 keeper ── TTL extend · expire · drift ───────────────────────────┤
 MCP ── tools from on-chain spec ─────────────────────────────────┘
        all three read contract IDs from caatinga.artifacts.json and hot-reload it
```

Why it is not just another paywall, and who else does something similar: [`docs/prior-art.md`](docs/prior-art.md).

## Requirements → where they are met

| Bounty rule / deliverable | Where | How to check |
|---|---|---|
| Deploy at least one Soroban contract with Caatinga | `caatinga.config.ts`, `contracts/sla_escrow`, `caatinga.artifacts.json` | `npm run status`, `npm run smoke`; `evidence/02-deploy.txt`, `evidence/03-smoke-v1.txt`, `evidence/09-smoke-v2.txt` |
| Resolve contract IDs from Caatinga artifacts, not hardcoded | `src/lib/artifacts.ts` (Caatinga `readArtifacts`, hot reload), `src/lib/escrow.ts` (`createCaatingaClient` from the artifacts) | `grep -rn "C[A-Z0-9]\{55\}" src scripts` finds IDs only in the generated bindings; the service imports them for types and the `Client` class but never reads their `networks` constant (friction #12) |
| Backend keeps working after a contract upgrade | In-place `ctg upgrade` (v1→v2, same ID) and `ctg deploy --upgrade` (new ID), both while the agent kept paying | `evidence/11-*` (in-place, code at `90129f0`, with the upgrade-window fix), `evidence/06-*` (redeploy, earlier code); `evidence/05-*` is the first in-place run, before the fix |
| Demonstrate the upgrade **while the service runs** | API, keeper, MCP client and agent loop running; no restart | `evidence/11-api-during-upgrade.log`: `in-place-upgrade … (no restart, client rebuilt)`, `version() = 2`, and the one call caught in the upgrade window retried and settled 5 s later; `evidence/11-mcp-during-upgrade.log`: 12 → 13 tools (`sla_escrow__receipt` appears), `version 1 → 2`; `evidence/06-api-during-redeploy.log`: `redeploy: CCUXZJR6… → CAMEKFKI…` |
| Error handling, retries, idempotency | `src/lib/retry.ts` (classify by `CAATINGA_*` code / contract error / transport), `src/lib/db.ts` (UNIQUE payment tx, guarded transitions), `src/worker/outbox.ts` (reconcile before resubmit, backoff, blocked state, upgrade window), contract `open`/`settle` return `false` on repeats | `npm run test`; `npm run faults` → `evidence/07-fault-injection.log` |
| Evidence of failure handling | 9 live scenarios: RPC down, RPC hung, API killed after charging, same payment sent twice concurrently, replay, forged payment, duplicate on-chain open, bond too small, half-written artifacts; plus operator never settles → keeper expires | `evidence/07-fault-injection.log` (`npm run faults`), `evidence/11-keeper-during-upgrade.log` (`EXPIRED, payer refunded 100%`) |
| Secure key handling, no committed secrets | `src/lib/keys.ts` (Stellar CLI keystore or injected env), `.env.example` (aliases only) | [`docs/key-management.md`](docs/key-management.md) |
| Runnable backend service + startup instructions | `npm run api`, `npm run keeper`, `npm run mcp` | [Quick start](#quick-start) below |
| Contract deployment config and artifacts | `caatinga.config.ts`, `caatinga.artifacts.json` (with `history[]` of both upgrades) | `npm run status` |
| Public GitHub repo | this repository | — |
| Demo video ≤ 3 min | https://youtu.be/nwAty2PDRJM (2:30, narrated walkthrough of the testnet evidence; mirror: https://frailejon-agents.vercel.app/demo.mp4) | project page: https://frailejon-agents.vercel.app |
| Receipts verifiable without the provider | `src/lib/verify.ts`, `scripts/verify-receipt.ts`, `scripts/agent-loop.ts` (the agent checks every receipt on-chain) | `evidence/14-verify-receipt-without-provider.txt`: a payment two instances back verified with the API down; a one-digit change in the response is rejected |
| Caatinga friction log | [`docs/friction-log.md`](docs/friction-log.md) (21 entries; 4 linked to open upstream issues, the rest checked against Caatinga's source) | — |

Every file in `evidence/` is indexed in [`evidence/README.md`](evidence/README.md).

## Quick start

Requirements: Node 22+, Rust with `wasm32v1-none`, Stellar CLI ≥ 23 (28 used). `ctg` comes from
`@caatinga/cli` 3.14.2, pinned in `package.json` (run it with `npx ctg`).

```bash
npm ci
rustup target add wasm32v1-none

# 1. identities (keys stay in the Stellar CLI keystore, never in this repo)
stellar keys generate deployer --fund --network testnet
npm run setup:accounts        # operator, provider, keeper, agent + USDC trustlines + test USDC (path payment from XLM)
npm run doctor                # "Post-deploy args (advisory): ✗ … frailejon-operator" is expected (friction #11)

# 2. your own contract instance — required: the committed instance's operator is our key, so your
#    operator could not open escrows on it. --upgrade keeps our history in the artifacts.
npm run build:contract
npx ctg deploy --upgrade --network testnet --source deployer   # runs postDeploy set_operator, writes artifacts, generates bindings
npm run smoke
npm run setup:bond -- 1       # provider deposits a 1 USDC bond

# 3. services (separate terminals)
npm run api                   # http://localhost:4021
npm run keeper                # status on http://localhost:4022/status
npm run agent -- 8 5000       # agent pays 8 calls, one every 5 s, and verifies receipts
```

To see refunds, start the API with `DEMO_FAULTS=1` (enables the `x-demo-fault` header; demo only) and run
the agent with `FAULTS=ok,slow,stale,no-settle,ok`: `slow` → 25 % back, `stale` → 50 %, `no-settle` → the
operator "forgets" to settle and the keeper expires the escrow after its 60 s deadline (100 % back).

Endpoints: `GET /` (info), `GET /health` (contract from artifacts, version, on-chain WASM, drift, bond,
outbox), `GET /v1/fx?base=USD&quote=COP` (paid, $0.01), `GET /v1/receipts/:paymentTx[?response_sha256=…]` (free).

MCP: `.mcp.json` registers the server for any MCP client in this folder; `npm run mcp:watch` connects as a
client and prints the tool list every time it changes.

## Upgrade demo (what the video shows)

```bash
# terminals running (contract at v1):
#   DEMO_FAULTS=1 npm run api · npm run keeper · npm run mcp:watch
#   FAULTS=ok,slow,stale,no-settle,ok npm run agent -- 16 5000
SLA_ESCROW_V2=1 npx ctg upgrade sla_escrow --network testnet --source deployer --generate   # in-place, same contract ID
SLA_ESCROW_V2=1 npx ctg smoke --network testnet --source deployer                          # asserts version() == 2

# redeploy (new contract ID, history kept). Build first: deploy does not build (friction #14).
SLA_ESCROW_V2=1 npm run build:contract && npx ctg deploy --upgrade --network testnet --source deployer
npm run setup:bond -- 1       # until the new instance has a bond, the API answers 503 charged:false (evidence/07 scenario 8)
```

What to look for:

1. The API logs `[artifacts] sla_escrow in-place-upgrade … (no restart, client rebuilt)` and
   `version() = 2`. The agent's loop never stops.
2. The keeper logs `now watching wasm 765cf21f…` and extends the TTL of the **new** code entry when it
   runs low (`evidence/05-keeper-during-upgrade.log`).
3. On redeploy, escrows opened on the old instance are still settled **on the old instance**, and
   `GET /v1/receipts/<old tx>` finds them through `history[]` (`evidence/06-receipt-from-history.json`).
4. MCP clients receive one `tools/list_changed`; `sla_escrow__receipt` (v2 only) appears.

During an in-place upgrade the WASM changes on-chain a few seconds before `ctg` rewrites the artifacts, and a
transaction simulated against v1 can fail when it executes on v2. The worker treats that as an unknown outcome,
reads the escrow on-chain and retries (`evidence/11-api-during-upgrade.log`, 17:49:43 → settled 17:49:48;
friction #8). The first run, before this fix, parked the job for a minute (`evidence/05-api-during-upgrade.log:18`).

## Failure handling

| Failure | Behaviour | Evidence |
|---|---|---|
| Soroban RPC down | Paid call recorded in the outbox (`pending_open`); on-chain steps back off (exponential, jitter, cap 60 s); `/health` 503; drains when RPC returns | `evidence/07` scenario 1, `test/worker.test.ts` |
| Soroban RPC hung (no answer) | Every RPC call has a timeout (15 s, 4 s in the test); `/health` still answers; the worker is not stuck | `evidence/07` scenario 2 |
| API killed after charging | The row is durable; on restart the worker reconciles (target instance recorded before sending) and finishes | `evidence/07` scenario 3, `test/worker.test.ts` |
| Same signed payment sent twice at once | One 200, one 402, one escrow. Depending on timing the facilitator either returns the same tx twice (the UNIQUE key catches the second and its response is withheld) or fails the second without a tx (that row is matched to the paid one by the payment's fingerprint and closed as not charged). Either way nothing is left needing attention | `evidence/07` scenario 4, `test/outbox.test.ts`, `test/worker.test.ts` |
| Replayed / forged payment | 402, nothing served, nothing charged | `evidence/07` scenarios 5 and 6 |
| Settlement not final (`settlement_pending`, facilitator timeout) | Not treated as unpaid: job → `settle_unknown`, the worker checks the tx on-chain; SUCCESS → escrow, FAILED / never landed → `unpaid`; the MCP tool says `charged: "unknown"` instead of inviting a second payment | `test/worker.test.ts` |
| Submit outcome unknown (timeout, failed tx, upgrade window) | Worker reads the escrow before resubmitting | `test/worker.test.ts`, `evidence/11-api-during-upgrade.log` |
| `settle` fails right after `open` | Handled from the row's real state (`opened`), so a fatal error parks it as `blocked` and shows in `/health` | `test/worker.test.ts` |
| Duplicate `open` / `settle` | Contract returns `false`, no second lock or refund | `evidence/07` scenario 7, `contracts/sla_escrow/src/test.rs` |
| Handler error (4xx/5xx) | x402 does not settle non-2xx responses; the outbox row is written only right before a 2xx | `src/api/main.ts` |
| Bond cannot cover a refund | 503 `charged:false` with `Retry-After` **before** the paywall; if it runs out mid-flight the job is `blocked` and drains after `setup:bond` | `evidence/07` scenario 8, `evidence/06-api-during-redeploy.log` |
| Operator never settles | Anyone can `expire` after the deadline; the keeper does it; 100 % refund | `evidence/11-keeper-during-upgrade.log`, contract test `expire_refunds_only_after_the_deadline` |
| Settlement recorded but DB write fails | Appended to a journal replayed at start-up; `/health` reports rows needing attention | code only (`src/api/main.ts`), no automated test |
| Artifacts half-written / invalid | Last good snapshot kept, error reported in `/health` | `evidence/07` scenario 9, `test/artifacts.test.ts` |

## Tests

```bash
npm run test            # 10 contract tests (v1) + 29 service tests
cargo test --manifest-path contracts/sla_escrow/Cargo.toml --features v2   # 11 contract tests (v2)
npm run faults          # 9 live fault scenarios against testnet (~3 min)
```

## Layout

```
contracts/sla_escrow/     Soroban contract (v1, v2 behind the `v2` cargo feature) + tests
caatinga.config.ts        Caatinga project: contract, network, postDeploy, smoke
caatinga.artifacts.json   Written by ctg: contract IDs, WASM hashes, history (source of truth)
src/lib/                  artifacts store, escrow gateway (@caatinga/client), outbox, retry, keys, SLA
src/api/  src/worker/     x402 API and outbox worker
src/keeper/  src/mcp/     lifecycle keeper and MCP server
scripts/                  setup, agent loop, fault injection, RPC proxy, MCP watcher
test/                     node:test service tests
evidence/                 raw outputs and logs from the runs on testnet
docs/                     friction log, key management, prior art
```

## Known limits

- x402 on Stellar pays a `G…` account, so the escrow is funded from the provider's bond, not from the
  payment itself; the operator is trusted for `payer` and `amount` in `open` (blast radius in
  `docs/key-management.md`).
- The SLA is measured by the provider's own server. A third-party measurement (or the agent's) would
  make refunds harder to game; out of scope here.
- One operator account, one in-flight transaction: simple and race-free, but not high-throughput.
- A settlement that never got a transaction hash (facilitator timeout before answering) cannot be checked
  on-chain; it stays in `settle_unknown` and is reported in `/health` for an operator.
- The running service uses the bindings it started with. After an in-place upgrade that adds methods it
  keeps working (the v2 ABI is a superset), but needs a restart to call the new ones; the MCP server
  reads the spec on-chain and does not (friction #17).
