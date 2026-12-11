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
