# Caatinga friction log

Real friction found while building this project with Caatinga. Entries are numbered in the order we wrote
them down; the time is when the friction happened (so #6 happened before #5 but was logged later). Each
entry has the versions, steps to reproduce, expected vs. actual, the workaround we used and a small
suggestion. Where an upstream issue already exists we link it instead of duplicating it. Good surprises are
logged too. Code references were checked against the installed 3.14.2, the reference clone (`74b2578`) and
`main` (3.16.0) on 2026-12-11; none of the open items is fixed in 3.16.0.

**Environment:** Windows 11 Home (10.0.26300), Git Bash + PowerShell 5.1, Node 22.22.0, npm 10,
Rust 1.95.0 with `wasm32v1-none`, Stellar CLI 28.0.0 (winget `Stellar.StellarCLI`),
`@caatinga/cli` / `@caatinga/core` / `@caatinga/client` 3.14.2 (pinned exact), `@stellar/stellar-sdk` 17.5.0.

| # | When (UTC-5) | Area | Kind | Upstream |
|---|---|---|---|---|
| 1 | 12-11 10:20 | Stellar CLI not on `PATH` after winget install | Environment | — |
| 2 | 12-11 10:35 | `@stellar/stellar-sdk` 17 (needed by x402) vs. last-tested 16.0.1 | Compatibility | related [#384](https://github.com/Dione-b/caatinga/issues/384) |
| 3 | 12-11 10:40 | `llms.txt` dist-tags out of date | Docs | **fixed on `main`** |
| 4 | 12-11 11:45 | `ctg estimate deploy` cannot estimate a first deploy | Known | [#358](https://github.com/Dione-b/caatinga/issues/358) |
| 5 | 12-11 11:46 | 👍 `deployArgs` + `postDeploy` alias resolution | Positive | — |
| 6 | 12-11 11:30 | `defineConfig` type makes defaulted fields required | Bug (types) | not reported yet |
| 7 | 12-11 12:05 | `buildFeatures` documented two different ways | Docs conflict | not reported yet |
| 8 | 12-11 12:06 | In-place upgrade window + unwrapped `TypeError` from the client | Lifecycle / errors | not reported yet |
| 9 | 12-11 12:14 | `@caatinga/client` cannot reach an `http://` RPC | Bug | not reported yet |
| 10 | 12-11 12:15 | RPC outage reported as "source account does not exist" | Error message (root cause in stellar-sdk) | not reported yet |
| 11 | 12-11 12:10 | `ctg doctor` advisory on a `postDeploy` alias that deploy resolves | UX | not reported yet |
| 12 | 12-11 12:09 | Generated bindings export a contract ID constant | Design | not reported yet |
| 13 | 12-11 12:10 | 👍 `history[]` + `@caatinga/client` made upgrades boring | Positive | — |
| 14 | 12-11 12:47 | `ctg deploy --upgrade` deployed a stale WASM (deploy does not build) | Footgun | not reported yet |
| 15 | 12-11 11:40 | Backend-only project must declare `frontend.framework: "vite-react"` | DX | related #104 (closed) |
| 16 | 12-11 11:45 | `metadata.gitCommit` does not flag a dirty tree | Audit trail | not reported yet |
| 17 | 12-11 12:06 | Generated bindings are static across an in-place upgrade | Docs | not reported yet |
| 18 | 12-11 11:20 | External contracts (USDC SAC) have no place in config/artifacts | Known | [#386](https://github.com/Dione-b/caatinga/issues/386) |
| 19 | 12-11 12:00 | Instance/code TTL left to the application | Known | [#359](https://github.com/Dione-b/caatinga/issues/359) |
| 20 | 12-11 12:30 | `isMainnetNetwork` exported but not in `docs/public-api.md` | Docs | not reported yet |
| 21 | 12-11 12:46 | 👍 `ctg invoke` alias resolution and `smoke` `equals` | Positive | — |

---

### 1. Stellar CLI installed by winget is not on `PATH` in open shells

- **Steps:** `winget install --id Stellar.StellarCLI --version 28.0.0` → in an already-open Git Bash,
  `stellar --version` → `command not found`; `npx ctg doctor` then cannot find the CLI.
- **Found at:** `C:\Program Files (x86)\Stellar CLI\stellar.exe`, not added to the current session `PATH`.
- **Workaround:** `export PATH="/c/Program Files (x86)/Stellar CLI:$PATH"` (or open a new terminal).
- **Suggestion:** a one-line Windows note in `docs/getting-started.md` (winget path, "open a new terminal").
  This is a Stellar CLI/winget issue, not a Caatinga bug, but `ctg doctor` is where a Windows user first notices it.

### 2. x402 on Stellar needs `@stellar/stellar-sdk` 17, Caatinga last-tested is 16.0.1

- **Steps:** `npm i -E @x402/stellar@2.34.0 @caatinga/cli@3.14.2` → `@x402/stellar` declares
  `@stellar/stellar-sdk ^17.4.0`. Every `ctg` command then prints
  `STELLAR_SDK_UNTESTED_VERSION: @stellar/stellar-sdk 17.5.0 is newer than the last-tested 16.0.1`.
- **Actual:** the advisory is non-fatal (as `docs/stellar-sdk-version-contract.md` says) and the bindings
  generated with 17.5.0 worked, but the warning is noise on every command. `docs/client.md` (432-436) only
  describes SDK 16.
- **Suggestion:** validate the fixtures against 17.x, since x402 and MPP (SDF's agentic-payment stack) both
  require it. Related: [#384](https://github.com/Dione-b/caatinga/issues/384) (16.0.1 failing on current testnet).

### 3. `llms.txt` listed stale dist-tags — fixed upstream

- **Steps:** `llms.txt` at `74b2578` said "latest **3.14.1**, next **3.12.0**"; `npm view @caatinga/cli dist-tags`
  on 2026-12-11 → `latest: 3.14.2`, `next: 3.16.0`.
- **Status:** `main` no longer hardcodes the dist-tags in `llms.txt`. Kept here because our clone predates it.

### 4. `ctg estimate deploy` cannot estimate the first deploy — already reported as #358

- **Steps:** never-uploaded contract with `deployArgs` → `npx ctg build sla_escrow` →
  `npx ctg estimate deploy sla_escrow --network testnet --source deployer`.
- **Actual:** `⚠ Fee estimate unavailable … simulation did not produce a parseable transaction fee`
  (`evidence/01-estimate.txt`). After `ctg deploy` uploaded the WASM, the same command works (`522721 stroops`).
- **Note:** `docs/cli.md` (140-141) documents the estimate as advisory, so this is expected behaviour; the
  missing upload cost is [#358](https://github.com/Dione-b/caatinga/issues/358). Our data point: the
  estimate is unavailable exactly when it is most useful (before the first deploy).

### 5. 👍 `deployArgs` placeholders and `postDeploy` alias resolution just worked

- `deployArgs.admin: "${source.address}"` resolved to the deployer, and the `postDeploy` hook
  `set_operator { operator: "frailejon-operator" }` resolved the Stellar CLI alias to its `G…` address.
  One `ctg deploy` gave us a contract whose admin and operator are different identities, with no address
  copied by hand. `ctg deploy --upgrade` re-ran the hook on the new instance.

### 6. `defineConfig` requires fields that the schema defaults

- **Steps:** in `caatinga.config.ts`, omit `dependsOn` on a contract (docs: defaults to `[]`) or `kind` on a
  `postDeploy` hook, then `npx tsc --noEmit` with the config file included in `tsconfig.json`.
- **Cause:** `defineConfig(config: CaatingaConfig)` (`define-config.ts:3`) with
  `CaatingaConfig = z.infer<typeof CaatingaConfigSchema>` (`config.schema.ts:115`). `z.infer` is the zod
  *output* type, where every `.default()` field is required. The CLI accepts the file; only TypeScript complains.
- **Affected fields we hit or checked:** `dependsOn`, `postDeploy[].kind`, `postDeploy[].args`,
  `smoke.reads[].args`, `frontend.framework`. The official examples (`docs/config.md` 12-15 and 143-148,
  `packages/templates/react-vite-counter/caatinga.config.ts`) would fail the same way; it goes unnoticed
  because the template's `tsconfig.json` only includes `src`.
- **Workaround:** spell the defaulted fields out (see our `caatinga.config.ts`).
- **Suggestion:** type the parameter as `z.input<typeof CaatingaConfigSchema>`.

### 7. `buildFeatures` is documented two different ways

- **Steps:** `buildFeatures: ["v2"]` (reading `docs/config.md`: "Cargo features passed to `stellar contract build`"),
  then `SLA_ESCROW_V2=1 npx ctg upgrade sla_escrow --network testnet --source deployer`.
- **Actual:** `CAATINGA_BUILD_FAILED — Command failed: stellar contract build v2 — error: unexpected argument
  'v2' found` (`evidence/05-ctg-upgrade.txt`, first block), in the middle of a live upgrade.
- **Cause:** `build-contract.ts:27` spreads the array into argv (`["contract", "build", ...buildFeatures]`).
  `llms-full.txt` (245, 647) documents that correctly ("passed directly to `stellar contract build` as CLI
  args"); `docs/config.md:52` reads as feature names. The two docs disagree.
- **Workaround:** `buildFeatures: ["--features", "v2"]`.
- **Suggestion:** align `config.md:52` with `llms-full.txt` and add the example
  `["--no-default-features", "--features", "testnet"]`.

### 8. In-place upgrade window, and a `TypeError` that escapes the client unwrapped

- **What happens:** `upgrade-contract.ts` invokes `upgrade(...)` (121-161), then collects metadata (163),
  then writes the artifacts (170-195). For several seconds the chain runs the new WASM while
  `caatinga.artifacts.json` still names the old one. A service that follows the artifacts (as Caatinga asks)
  is briefly out of sync, and nothing tells it so.
- **What we saw, twice:** a `settle` simulated against v1 and executed after the swap failed on-chain.
  Most likely cause: its footprint was computed against the old code entry. The failure reached us as a bare
  `TypeError: Cannot read properties of undefined (reading 'type')`:
  - First run (`evidence/05-api-during-upgrade.log:18`, before our fix): the job was parked as fatal.
  - Second run (`evidence/11-api-during-upgrade.log`, 17:49:43): classified as an unknown outcome,
    reconciled and settled 5 s later.
- **Why a `TypeError`:** on a FAILED transaction stellar-sdk leaves `returnValue` undefined and its `result`
  getter throws. `normalizeSubmitResult` in `@caatinga/client` reads `.result` (dist `index.js` ~577) and the
  error is rethrown without a `CAATINGA_*` code (`caatinga-contract-client.ts` 283-290). `docs/client.md:443`
  says "Client failures use public CAATINGA_* codes". The transaction hash is also lost.
- **What we did:** treat it as `TX_OUTCOME_UNKNOWN` and reconcile with `get()` before retrying; when the
  on-chain WASM differs from the artifact we log `UPGRADE_IN_PROGRESS` and retry in 3 s (`src/worker/outbox.ts`).
- **Suggestions** (upgrade behaviour is frozen per `architecture-freeze.md:29`, so doc and inspection only):
  - Wrap that path as `CAATINGA_XDR_SUBMIT_FAILED` with the transaction hash.
  - Document the window in `tutorials/contract-upgrade.md`.
  - Let `ctg inspect` compare the **on-chain** WASM with the artifact. Today it compares local vs. artifact
    (`docs/cli.md` 160-166); we wrote `onChainWasmHash` ourselves for the same check.
  - Add a `recovery-scenarios.md` row for "CLI died after the invoke, before writing artifacts", where the
    drift becomes permanent.

### 9. `@caatinga/client` cannot talk to an `http://` RPC

- **Steps:** `createCaatingaClient({ network: { rpcUrl: "http://localhost:8099", ... }, ... })` with
  generated bindings, then `.read("stats")`.
- **Actual:** `Cannot connect to insecure Soroban RPC server if 'allowHttp' isn't set`.
- **Cause:** `default-binding-adapter.ts` (39-44) builds `new binding.Client({ contractId, publicKey, rpcUrl,
  networkPassphrase })` with no `allowHttp`. `CaatingaClientConfig` has no option for it, and
  `CaatingaContractRegistration` (`types.ts` 27-30) does not accept a custom adapter. That leaves wrapping
  the binding's `Client` class as the only way in. It also affects a local quickstart node, which Caatinga supports.
- **Workaround:** subclass the generated `Client` and add `allowHttp` (plus an RPC server with a timeout,
  see below) in `src/lib/escrow.ts`.
- **Suggestion:** pass `allowHttp: rpcUrl.startsWith("http://")` in the default adapter, or expose it on the
  network config. A `timeout` option would help too: the SDK default is no timeout, so a hung RPC hangs every call.

### 10. An RPC outage is reported as "source account does not exist"

- **Steps:** run the service through `scripts/rpc-proxy.ts` and switch it to `down` (HTTP 503).
- **Actual:** `CAATINGA_SIMULATION_ACCOUNT_NOT_FOUND: The wallet source account does not exist on the
  selected Stellar network` (`evidence/07-fault-injection.log`, scenario 1). The account exists; the RPC is down.
- **Root cause (not Caatinga's):** stellar-sdk 17.5.0 `rpc.Server.getAccountEntry` catches *any* error and
  rethrows `Account not found: G…`. Caatinga classifies that text exactly as documented (`docs/errors.md:88`).
- **Suggestions:** a note in `errors.md:88` ("can also mean the RPC is unreachable"), and an issue in
  js-stellar-sdk to keep the original `cause`. We classify the code as retryable, so the outbox drained
  once the RPC came back.

### 11. `ctg doctor` advisory on a `postDeploy` alias that `ctg deploy` resolves

- **Steps:** `postDeploy: [{ method: "set_operator", args: { operator: "frailejon-operator" } }]`
  (a Stellar CLI alias), `ctg deploy` (works, #5), then `ctg doctor --network testnet --source deployer`
  (`evidence/12-ctg-status-inspect-doctor.txt`).
- **Actual:** under `Post-deploy args (advisory):` it prints `✗ sla_escrow.set_operator arg "operator" =
  "frailejon-operator" — Use ${source.address} or a resolved G... address`. This is documented advisory
  behaviour (`config.md:160`, `cli.md:71`), so not a bug. What confuses:
  - The `✗` symbol on an advisory reads like a failed check in the first command a newcomer runs.
  - There is no placeholder for a **second** identity's address: `${source.address}` only covers the
    deployer, so the only warning-free option is pasting a `G…`.
- **Suggestion:** use `!` for advisories, or a placeholder such as `${identity:frailejon-operator}`.

### 12. Generated bindings export a contract ID constant

- `src/contracts/generated/sla_escrow/src/index.ts` exports `networks.testnet.contractId` (emitted by
  `stellar-sdk generate`, `docs/cli.md:208`). Code that imports it has effectively hardcoded a contract ID.
  If `ctg generate` fails after a deploy, the deploy still succeeds (`cli.md:112`) and the constant stays stale.
  Our service imports the bindings for types and the `Client` class, but never reads that constant: IDs
  always come from the artifacts.
- **Suggestion:** Caatinga already post-processes the package (`cli.md:219`); a header comment there pointing
  to `caatinga.artifacts.json` / `@caatinga/client` as the runtime source of truth would cost one line.

### 13. 👍 Upgrades were boring, which is the point

- `history[]` entries carry `contractId`, `wasmHash`, `supersededAt`, `reason` and `upgradeType`. That was
  all we needed to (a) settle escrows on the instance that opened them after a redeploy and (b) verify old
  receipts (`evidence/06-receipt-from-history.json`).
- `@caatinga/client` worked server-side with a ~20-line `CaatingaWalletAdapter` over a `Keypair`. The docs are
  explicit that backend signing is out of scope (`client.md:40`, `signing-strategy.md:58`), so the adapter is
  our code (`docs/key-management.md`). Question for the maintainer: is a server-side adapter a supported pattern?
- The stable `CAATINGA_*` codes cover most of our retry classifier (`src/lib/retry.ts`). We still match a few
  transport messages by text (timeouts, `ECONNRESET`).

### 14. `ctg deploy --upgrade` deployed a stale WASM

- **Steps:** last build was v2 (`SLA_ESCROW_V2=1 … ctg upgrade`). Then, intending a fresh v1 instance:
  `npx ctg deploy --upgrade --network testnet --source deployer` (no env var).
- **Actual:** the new instance reports `version() = 2` (`evidence/10-ctg-deploy-v1-instance.txt`). `ctg deploy`
  does not build; it deployed the v2 WASM left on disk. By design (the pipeline is `build → deploy`,
  `cli.md:246`), unlike `ctg upgrade`, which builds unless `--no-build` (`cli.md:121`).
- **Workaround:** `ctg build` first, or an in-place `ctg upgrade` (which builds) to the intended version.
- **Suggestion:** when the config's `buildFeatures` differ from those of the WASM on disk, or the WASM is older
  than the contract sources, have `deploy` warn. The asymmetry with `upgrade` is easy to miss.

### 15. A backend-only project must declare a React frontend

- `ctg generate` requires `frontend.bindingsOutput` (`binding-freshness.ts:16`), and `frontend.framework` only
  accepts `"vite-react"`. So this Node service declares `frontend: { framework: "vite-react", ... }`
  (`caatinga.config.ts`), and after every deploy the CLI suggests `npm run dev`
  (`evidence/06-ctg-redeploy.txt`). Related: #104 (closed) and 3.14.2's fix for `doctor`/`status`.
- **Suggestion:** a backend-only config example in the docs, or a `bindings.output` key outside `frontend`.

### 16. `metadata.gitCommit` does not flag a dirty working tree

- The first deploy recorded `gitCommit: a12b6c11` (our bootstrap commit), but the contract it deployed was
  only committed a minute later in `4b2d236`. `metadata.ts` (16-20) reads `HEAD` only.
- **Suggestion:** an optional `gitDirty: true` (allowed by `architecture-freeze.md:24`) or a warning. Without it,
  the audit trail can point to a commit that does not contain the deployed code.

### 17. Generated bindings are static across an in-place upgrade

- After `ctg upgrade` to v2 (which adds `receipt()`), a running service still uses the v1 binding it imported:
  it can call v1 methods on v2 (compatible ABI) but not `receipt()` until it restarts. `ctg upgrade` also only
  regenerates bindings with `--generate` (`cli.md` 127-129). Our MCP server avoids the problem by building its
  tools from the **on-chain** spec (`src/mcp/main.ts`).
- **Suggestion:** a note in `tutorials/contract-upgrade.md`: keep the ABI backward-compatible, or restart.

### 18. External contracts have no place in config or artifacts — #386

- The escrow takes Circle's testnet USDC SAC as a constructor arg. It is not deployed by Caatinga, so we import
  its address from `@x402/stellar` in `caatinga.config.ts`. Our use case: a payment service whose token must
  match the x402 asset exactly. Tracked in [#386](https://github.com/Dione-b/caatinga/issues/386).

### 19. Instance and code TTL are left to the application — #359

- Our keeper extends the instance and WASM code entries with `extendFootprintTtl`
  (`src/keeper/main.ts`, `evidence/04-keeper-ttl.txt`), and after `ctg upgrade` it switches to the new code
  entry. Data point for [#359](https://github.com/Dione-b/caatinga/issues/359): the code entry is the one
  that changes on every in-place upgrade, so a `ctg extend` should follow the artifact's `wasmHash`.

### 20. `isMainnetNetwork` is exported but not in the public API manifest

- `@caatinga/core` exports it (`packages/core/src/index.ts:62`), but `docs/public-api.md` lists it in no tier.
  We switched to comparing the network passphrase with `Networks.PUBLIC`. Suggestion: list it (Tier 2) or stop exporting it.

### 21. 👍 `ctg invoke` and `smoke` `equals`

- `ctg invoke sla_escrow.withdraw_bond --source deployer -- --to frailejon-provider --amount 10000000` resolved
  the alias and moved the bond out of a superseded instance with no script (`evidence/10-withdraw-bond-old-instance.txt`).
- `smoke.reads[].expect: { matcher: "equals", value: 2 }` turns `ctg smoke` into an upgrade check: against
  the v2 contract with a v1 config it fails with `expect failed — got: 2` (`evidence/09-smoke-v2.txt`).
