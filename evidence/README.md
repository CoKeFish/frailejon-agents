# Evidence index

Raw outputs from runs against Stellar **testnet** on 2026-12-11 (log times are UTC). Nothing here was
edited after capture, except that the local checkout path was replaced with `<repo>` (and a temp dir with `<tmp>`) before publishing. Every `tx` hash opens on `https://stellar.expert/explorer/testnet/tx/<hash>`.

Contract instances, in order (all in `caatinga.artifacts.json` → `history[]`):

| Instance | WASM | How it got there |
|---|---|---|
| `CCUXZJR6…F7PM` | v1 `1d1d5b3f` → v2 `765cf21f` | first `ctg deploy` (02), in-place `ctg upgrade` (05) |
| `CAMEKFKI…RQ7L` | v2 | `ctg deploy --upgrade` while serving (06) |
| `CDJSB3SJ…I4PI` (current) | v2 → v1 → v2 | `ctg deploy --upgrade` (10, deployed the stale v2 WASM: friction #14), in-place to v1, then in-place to v2 while serving (11) |

| File | What it shows |
|---|---|
| `01-estimate.txt` | `ctg estimate deploy` before and after the first upload (friction #4) |
| `02-deploy.txt` | First `ctg deploy`: constructor args from `deployArgs`, `postDeploy set_operator` with an identity alias, bindings generated |
| `03-smoke-v1.txt` | `ctg smoke` on v1 |
| `04-keeper-ttl.txt` | Keeper extending instance and code TTL ([tx](https://stellar.expert/explorer/testnet/tx/7dbaed5e7c0cafabf193be4d4b3281da686a9c9780d6b53f3bd124b1f6d4fdca)) |
| `05-*` | **First in-place upgrade** v1→v2 while the agent paid 16 calls. API rebuilt its client without restarting; keeper followed the new WASM and extended its TTL ([tx](https://stellar.expert/explorer/testnet/tx/0332a4e38cf4f52e8d8dea9f507f5dfbdfa20fcc29ff6bdbcd5b577661487799)); two `no-settle` escrows expired with 100 % refund. Line 18 of the API log is the upgrade-window failure that led to the fix shown in `11-*` (friction #8). `05-ctg-upgrade.txt` starts with the `buildFeatures` failure (friction #7). |
| `06-*` | **Redeploy** (`ctg deploy --upgrade`, new contract ID) while serving. Escrows opened on the old instance were settled there; the new instance had no bond, so calls were parked until `06-bond-new-instance.txt` ([tx](https://stellar.expert/explorer/testnet/tx/b3af969d13d249eac0b9c20e5188f4d2267c871ed7cb791d75db0afefc83954d)). The MCP log shows the burst of `tools/list_changed` that was then fixed (see 08). `06-receipt-from-history.json` is a receipt for a payment made in an earlier session whose log was not kept ([payment tx](https://stellar.expert/explorer/testnet/tx/f8fc6d133f26b083e9917a23463edb0ad1cec722929841c184d3d9e45367c550)); 13 is a fully traceable version. |
| `07-fault-injection.log` | `npm run faults`: 9 scenarios (RPC down, RPC hung, API killed after charging, concurrent duplicate payment, replay, forged payment, duplicate on-chain open, bond gate, half-written artifacts), all passing, full tx hashes. Re-run after the duplicate-payment fix: scenario 4 also checks that nothing is left in `settle_unknown` |
| `08-mcp-tools-rebuild.log` | One `tools/list_changed` per artifacts change after the debounce fix (temp copy of the artifacts) |
| `09-smoke-v2.txt` | `ctg smoke` with `expect: equals 2` passing on v2, and failing (`got: 2`) when the config expects v1 |
| `10-*` | Bond withdrawn from a superseded instance with `ctg invoke … withdraw_bond` (admin), new instance deployed, its bond funded ([tx](https://stellar.expert/explorer/testnet/tx/8084a7c1c3e0fb69e416d169d4f8e6dfe99bc3725f76683b7881026b788bcd4a)), set to v1 in place |
| `11-*` | **In-place upgrade v1→v2 with the code at `90129f0`** (upgrade-window fix included), while API, keeper, an MCP client and the agent (with SLA faults) ran. API: `in-place-upgrade … (no restart, client rebuilt)`, `version() = 2`, one call caught in the upgrade window retried as `TX_OUTCOME_UNKNOWN` and settled 5 s later. MCP: 12 → 13 tools, `sla_escrow__receipt` appears, `version 1 → 2`. Keeper: watches the new WASM, expires 3 abandoned escrows ([1](https://stellar.expert/explorer/testnet/tx/3314f3bcaa34aeda63f951cdc8ed5d1e1349562d251977b13ff69e4bf0d865aa), [2](https://stellar.expert/explorer/testnet/tx/7383e1302796c18a59a873d1611ecdbf9e502441ce5faa47635a0307e21c5e06), [3](https://stellar.expert/explorer/testnet/tx/b7377514f64a470c4865bace9f9926fc4245b258ba1663c846edc0a62e4f9458)). Agent log has every payment tx in full. |
| `12-ctg-status-inspect-doctor.txt` | `ctg status`, `ctg inspect sla_escrow` (5 history entries, local WASM matches artifact), `ctg doctor` (the `✗` under "advisory" is friction #11) |
| `13-receipt-across-two-redeploys.json` | `GET /v1/receipts/44a27bcf…` for the last payment of `05-agent-during-upgrade.log`: escrow found and `Settled` on `CCUXZJR6…`, two instances back, through artifact history |
| `14-verify-receipt-without-provider.txt` | `npm run verify` with the API stopped: the payment from `05-agent-during-upgrade.log` is checked from the chain alone (x402 settlement tx SUCCESS, payer = escrow payer, response hash matches, found two instances back through `history[]`); the same check with one hex digit changed fails (exit 1) |
| `13-health.json` | `GET /health` after all runs: contract from artifacts, `version 2`, on-chain WASM = artifact (`drift: false`), bond, outbox counts, attention counters |
