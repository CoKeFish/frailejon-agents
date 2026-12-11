# Caatinga friction log

Real friction found while building this project with Caatinga, written down as it happened (newest last).
Each entry has the versions, steps to reproduce, expected vs. actual, the workaround we used and a small
suggestion. Good surprises are logged too.

**Environment:** Windows 11 Home (10.0.26300), Git Bash + PowerShell 5.1, Node 22.22.0, npm 10,
Rust 1.95.0 with `wasm32v1-none`, Stellar CLI 28.0.0 (winget `Stellar.StellarCLI`),
`@caatinga/cli` / `@caatinga/core` / `@caatinga/client` 3.14.2 (pinned exact).

| # | When (UTC-5) | Area | Severity |
|---|---|---|---|
| 1 | 2026-12-11 10:20 | Install on Windows: Stellar CLI not on `PATH` | Low (environment) |
| 2 | 2026-12-11 10:35 | `@stellar/stellar-sdk` range vs. x402 | Medium |
| 3 | 2026-12-11 10:40 | `llms.txt` dist-tags out of date | Low (docs) |
| 4 | 2026-12-11 11:45 | `ctg estimate deploy` fails before the first deploy | Medium (bug) |
| 5 | 2026-12-11 11:46 | 👍 `deployArgs` + `postDeploy` alias resolution | Positive |
| 6 | 2026-12-11 11:30 | `defineConfig` type makes defaulted fields required | Low (DX) |
| 7 | 2026-12-11 12:05 | `buildFeatures: ["v2"]` runs `stellar contract build v2` | Medium (docs/bug) |
| 8 | 2026-12-11 12:06 | Upgrade window: WASM swapped on-chain before artifacts are written | Medium (lifecycle) |
| 9 | 2026-12-11 12:14 | `@caatinga/client` cannot reach an `http://` RPC (`allowHttp`) | Medium (bug) |
| 10 | 2026-12-11 12:15 | RPC outage surfaces as `CAATINGA_SIMULATION_ACCOUNT_NOT_FOUND` | Medium (errors) |
| 11 | 2026-12-11 12:10 | `ctg doctor` flags a `postDeploy` alias that `ctg deploy` resolves fine | Low (consistency) |
| 12 | 2026-12-11 12:09 | Generated bindings embed a `networks.<net>.contractId` constant | Low (design) |
| 13 | 2026-12-11 12:10 | 👍 `history[]` + `@caatinga/client` server-side made upgrades boring | Positive |

---

### 1. Stellar CLI installed by winget is not on `PATH` in open shells

- **Steps:** `winget install --id Stellar.StellarCLI --version 28.0.0` → in an already-open Git Bash,
  `stellar --version` → `command not found`; `npx ctg doctor` then cannot find the CLI.
- **Found at:** `C:\Program Files (x86)\Stellar CLI\stellar.exe`, not added to the current session `PATH`.
- **Workaround:** `export PATH="/c/Program Files (x86)/Stellar CLI:$PATH"` (or open a new terminal).
- **Suggestion:** in `docs/getting-started.md`, add a one-line Windows note: the winget install path and
  "open a new terminal". This is a Stellar CLI/winget issue, not a Caatinga bug, but `ctg doctor` is
  where a Windows user first notices it.

### 2. x402 on Stellar needs `@stellar/stellar-sdk` 17, Caatinga last-tested is 16.0.1

- **Steps:** `npm i -E @x402/stellar@2.34.0 @caatinga/cli@3.14.2` → `@x402/stellar` declares
  `@stellar/stellar-sdk ^17.4.0`. Every `ctg` command and `ctg doctor` then prints
  `STELLAR_SDK_UNTESTED_VERSION: @stellar/stellar-sdk 17.5.0 is newer than the last-tested 16.0.1`.
- **Expected:** a project that combines Caatinga with Stellar's official agentic-payments stack (x402)
  runs without a permanent warning.
- **Actual:** the advisory is non-fatal (as `docs/stellar-sdk-version-contract.md` says) and the bindings
  generated with 17.5.0 worked for us, but the warning is noise on every command.
- **Workaround:** keep 17.5.0 and ignore the advisory.
- **Suggestion:** validate the binding fixtures against SDK 17.x and bump the last-tested version, since
  x402 and MPP (the SDF agentic-payment priority) both require it.

### 3. `llms.txt` lists stale dist-tags

- **Steps:** `llms.txt` (commit `74b2578`) says "latest **3.14.1**, next **3.12.0**".
  `npm view @caatinga/cli dist-tags` on 2026-12-11 → `latest: 3.14.2`, `next: 3.16.0`.
  `ctg doctor` on 3.14.1 also prints "the 'latest' npm tag is 3.14.2".
- **Suggestion:** generate the version line of `llms.txt` from `npm view` in the release script, or drop
  the hardcoded numbers. LLM agents follow this file literally and pin the wrong version.

### 4. `ctg estimate deploy` cannot estimate the first deploy (WASM not uploaded yet)

- **Steps (reproducible):**
  1. Fresh contract that has never been uploaded, with constructor args in `deployArgs`.
  2. `npx ctg build sla_escrow`
  3. `npx ctg estimate deploy sla_escrow --network testnet --source deployer`
- **Actual:** `⚠ Fee estimate unavailable: Command failed: stellar tx simulate --source-account deployer
  --network testnet AAAA…` and `simulation did not produce a parseable transaction fee`
  (full output in `evidence/01-estimate.txt`).
- **Then:** after `ctg deploy` uploaded the WASM, the same estimate command works
  (`Resource fee: 522721 stroops`).
- **Cause (our reading):** the estimate simulates only the `createContract` host function for the WASM
  hash; when that hash is not on the network yet the simulation fails, and the upload cost is never
  estimated either.
- **Expected:** estimate the upload + create cost before the first deploy (that is when it is most
  useful), or say clearly "WASM not uploaded yet: only create cost can be estimated after upload".
- **Workaround:** none needed for testnet; we deployed and re-ran it.
- **Suggestion:** simulate `uploadContractWasm` first (or detect the missing code entry) and print a
  specific message instead of the raw failing `stellar tx simulate` command line.

### 5. 👍 `deployArgs` placeholders and `postDeploy` alias resolution just worked

- `deployArgs.admin: "${source.address}"` resolved to the deployer, and the `postDeploy` hook
  `set_operator { operator: "frailejon-operator" }` resolved the Stellar CLI alias to its `G…` address.
  One `ctg deploy` gave us a contract whose admin and operator are different identities, with no
  address copied by hand. `resolvedDeployArgs` and build `metadata` in the artifacts make the deploy
  auditable.

### 6. `defineConfig` requires fields that the schema defaults

- **Steps:** in `caatinga.config.ts`, write a contract without `dependsOn` (the docs say it defaults to
  `[]`) and a `postDeploy` hook without `kind`. `npx tsc --noEmit` fails on the config file.
- **Cause:** `defineConfig(config: CaatingaConfig)` and `CaatingaConfig = z.infer<typeof CaatingaConfigSchema>`
  (`packages/core/src/config/config.schema.ts:115`). `z.infer` is the zod *output* type, where a field
  with `.default()` is required. The CLI accepts the file (it parses with the schema); only TypeScript complains.
- **Workaround:** write `dependsOn: []`, `kind: "invoke"`, `args: {}` explicitly.
- **Suggestion:** type the parameter as `z.input<typeof CaatingaConfigSchema>` so the editor matches the docs.

### 7. `buildFeatures` takes raw CLI flags, but the docs describe Cargo feature names

- **Steps:** `buildFeatures: ["v2"]` on a contract, then `SLA_ESCROW_V2=1 npx ctg upgrade sla_escrow --network testnet --source deployer`.
- **Actual:** `CAATINGA_BUILD_FAILED — Command failed: stellar contract build v2 — error: unexpected argument 'v2' found`
  (`evidence/05-ctg-upgrade.txt`, first block). This happened in the middle of a live upgrade demo.
- **Cause:** `build-contract.ts:27` spreads the array straight into argv:
  `["contract", "build", ...buildFeatures]`. `docs/config.md` describes the field as "Cargo features
  passed to `stellar contract build`", which reads like feature names. Only `docs/internal/CAATINGA_GAPS.md`
  shows the real shape: `['--no-default-features', '--features', 'testnet']`.
- **Workaround:** `buildFeatures: ["--features", "v2"]`.
- **Suggestion:** either fix the docs row with that example, or accept bare names (entries that do not
  start with `-` become `--features a,b`). Validating in `ctg doctor` would also catch it before a deploy.

### 8. Upgrade window: the WASM changes on-chain a few seconds before `caatinga.artifacts.json` does

- **What we saw** (`evidence/05-*.log`): `ctg upgrade` started 17:05:39 UTC; artifacts were rewritten at
  17:05:59.9 (`supersededAt`). In between, our worker's `settle` through `@caatinga/client` (built from
  the *old* artifacts) failed once at 17:05:58 (most likely because of the swap: it never happened outside this window) with a plain `TypeError: Cannot read properties of
  undefined (reading 'type')` — not a `CAATINGA_*` error. The job was parked and settled fine one minute later.
- **Why it matters:** a backend that treats the artifacts as the source of truth (as Caatinga asks)
  is briefly out of sync with the chain during every in-place upgrade, and nothing tells it so.
- **What we did:** when a call fails with a non-contract error, the worker compares the on-chain WASM
  hash (`getContractWasmByContractId`) with the artifact's `wasmHash`; if they differ it logs
  `UPGRADE_IN_PROGRESS` and retries in 3 s instead of parking the job (`src/worker/outbox.ts`, test in
  `test/worker.test.ts`).
- **Suggestion:** write a `pendingUpgrade: { wasmHash, startedAt }` marker to the artifacts before
  invoking `upgrade(...)`, or document the window in `docs/upgrade.md` so service authors handle it.

### 9. `@caatinga/client` cannot talk to an `http://` RPC

- **Steps:** `createCaatingaClient({ network: { rpcUrl: "http://localhost:8099", ... }, ... })` with
  generated bindings, then `.read("stats")`.
- **Actual:** `Cannot connect to insecure Soroban RPC server if 'allowHttp' isn't set`.
- **Cause:** the default binding adapter does `new binding.Client({ contractId, publicKey, rpcUrl,
  networkPassphrase })` and never passes `allowHttp`; `CaatingaClientConfig` has no option for it. This also
  affects a local quickstart node (`http://localhost:8000/soroban/rpc`), which Caatinga itself supports.
- **Workaround:** wrap the binding's `Client` class and add `allowHttp` when the URL is `http://`
  (`src/lib/escrow.ts`, `Binding`).
- **Suggestion:** pass `allowHttp: rpcUrl.startsWith("http://")` in `createDefaultBindingAdapter`, or
  expose it on the network config.

### 10. An RPC outage is reported as "source account does not exist"

- **Steps:** run the service through `scripts/rpc-proxy.ts` and switch it to `down` (HTTP 503).
- **Actual:** every call fails with `CAATINGA_SIMULATION_ACCOUNT_NOT_FOUND: The wallet source account does
  not exist on the selected Stellar network` (`evidence/07-fault-injection.log`, scenario 1). The account exists;
  the RPC is down.
- **Impact:** an operator reading the log would go fund an account instead of checking the RPC.
  We classify that code as retryable anyway, so the outbox drained once the RPC came back.
- **Suggestion:** distinguish transport failures (`CAATINGA_RPC_UNAVAILABLE`, with the HTTP status)
  from a real 404 on `getAccount`.

### 11. `ctg doctor` warns about a `postDeploy` alias that `ctg deploy` resolves

- **Steps:** `postDeploy: [{ method: "set_operator", args: { operator: "frailejon-operator" } }]`
  (a Stellar CLI alias), `ctg deploy` (works, see #5), then `ctg doctor --network testnet --source deployer`.
- **Actual:** `✗ sla_escrow.set_operator arg "operator" = "frailejon-operator" — Use ${source.address} or a
  resolved G... address`. Deploy resolved it; doctor marks it as an error.
- **Suggestion:** make `doctor-post-deploy.ts` use the same alias resolution as `resolve-method-args.ts`
  (resolve the alias with the Stellar CLI and only warn if that fails).

### 12. Generated bindings export a contract ID constant

- `src/contracts/generated/sla_escrow/src/index.ts` exports `networks.testnet.contractId`. After
  `ctg deploy --upgrade` the constant is regenerated (good), but any code that imported it between deploy
  and `ctg generate` would talk to the old instance. It is an easy way to "hardcode" a contract ID
  without noticing. Our service never imports it; it always goes through the artifacts.
- **Suggestion:** a header comment in the generated file pointing to `caatinga.artifacts.json` /
  `@caatinga/client` as the runtime source of truth.

### 13. 👍 Upgrades were boring, which is the point

- `history[]` entries carry `contractId`, `wasmHash`, `supersededAt`, `reason` and `upgradeType`. That was
  all we needed to (a) settle escrows on the instance that opened them after a redeploy and (b) verify old
  receipts (`evidence/06-receipt-from-history.json`).
- `@caatinga/client` works server-side with a 20-line `CaatingaWalletAdapter` over a `Keypair`; the
  stable `CAATINGA_*` codes made the retry classifier simple (`src/lib/retry.ts`).
- `ctg deploy --upgrade` re-ran `postDeploy` on the new instance, so the operator role carried over
  without a manual step.

