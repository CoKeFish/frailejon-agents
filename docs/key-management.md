# Key management

No secret is committed to this repository, and none is needed in a file to run it. This page lists every
key the system uses, what it can do, where it lives and what to do if one leaks.

Caatinga's scope matters here: `ctg` only signs **deploy-time** transactions, with a Stellar CLI identity
passed as `--source <alias>`. Caatinga does not sign for a running backend. Signing at runtime is the
application's job, so this project defines its own roles and loads their keys as described below.

## Roles (least privilege)

| Role | Default alias | Signs | Can do on-chain | Cannot do |
|---|---|---|---|---|
| **Admin / deployer** | `deployer` | `ctg deploy`, `ctg upgrade` (Caatinga `--source`) | `upgrade(new_wasm_hash)`, `set_operator`, `withdraw_bond` | Is never loaded by the running service |
| **Operator** | `frailejon-operator` | `open`, `settle` (outbox worker in the API) | Lock bond into an escrow, settle with a refund ≤ 100 % (see blast radius below) | `withdraw_bond`, upgrade, change roles |
| **Provider** | `frailejon-provider` | `deposit_bond` (one-off script) | Fund the bond; receives x402 payments (`payTo`) | Nothing else: the API only needs its **public** address |
| **Keeper** | `frailejon-keeper` | `extendFootprintTtl`, `expire` | Extend TTL (anyone may); expire an escrow after its deadline (anyone may) | Touch funds except refunding the payer of an expired escrow |
| **Agent** (demo client) | `frailejon-agent` | x402 payment authorizations | Pay at most the configured cap per call (`spendControls`) | Anything on the provider side |

**What a leaked operator key can do, honestly:** the contract cannot check an x402 payment by itself,
so `open` trusts the operator for `payer` and `amount`. An attacker with the operator key can open
escrows that name their own address as payer and settle them with a 100 % refund, draining the
**available** bond (not the locked part, and nothing beyond the bond). That is the blast radius, and the
reason the bond is kept small (1 test USDC here) and topped up by the provider as needed; the worker
parks calls as `blocked` when it runs out instead of failing them. The operator cannot call
`withdraw_bond`, `upgrade` or `set_operator`; those require the admin, whose key is used from a
developer machine only, through Caatinga. A per-escrow amount cap and an operator rate limit in the
contract would shrink this further (not in v2).

## Where keys live

1. **Development (default): Stellar CLI keystore.** The same place Caatinga's `--source` identities live.
   Create them once:

   ```bash
   stellar keys generate deployer --fund --network testnet
   npm run setup:accounts   # creates the other identities, USDC trustlines and test USDC
   ```

   At start-up, `src/lib/keys.ts` runs `stellar keys show <alias>` for each role it needs and keeps the
   `Keypair` in memory. Nothing is written to disk by the service. For the provider the API calls
   `stellar keys address` only, so it never holds that secret.

2. **Deployed: injected environment, never a file.** Set `OPERATOR_SECRET`, `KEEPER_SECRET` (and
   `AGENT_SECRET` for the demo agent) at runtime from a secret manager. With Doppler:

   ```bash
   doppler run --config prd -- npm run api
   doppler run --config prd -- npm run keeper
   ```

   Each process gets only the secret of its role: the API process never receives the keeper's key and
   the reverse. When an env secret is present it wins over the keystore.

## Rules the code enforces

- Secrets are never logged. Errors say which role is missing and which alias to create, never the value
  (`Invalid secret for role "operator" (value not shown)`).
- `.env` is git-ignored; `.env.example` contains aliases and placeholders only.
- Contract IDs are never placed in `.env` either: they are read from `caatinga.artifacts.json`
  (that file has no secrets, only public IDs and hashes, and is committed on purpose).
- `NETWORK=mainnet` is refused at start-up (`src/lib/config.ts`). This is a testnet project.
- The agent's x402 client has a hard per-payment cap (`$0.02`), so a bad price on the server cannot drain it.

## Rotation

- **Operator:** `stellar keys generate frailejon-operator-2 --fund --network testnet`, then the admin calls
  `set_operator` with the new address (one `ctg`-driven invoke, or add it to `postDeploy`), then restart the
  API with `OPERATOR_IDENTITY=frailejon-operator-2`. Escrows already open can be settled by the new operator.
- **Keeper:** no on-chain role is bound to it (TTL extension and `expire` are permissionless); replace the
  key and restart the keeper.
- **Provider:** deploy-time `payTo` only; point `PROVIDER_IDENTITY` at the new identity and top up the bond from it.
- **Admin:** a new admin requires a contract upgrade that adds an admin-transfer function. This is a
  known limitation of this version (v2 has none).

## If a key leaks

1. Rotate it as above (operator: `set_operator` first; that revokes the old key on-chain immediately).
2. Admin leak: `withdraw_bond` the available bond to a safe address before doing anything else.
3. Check the escrow history (`GET /v1/receipts/:tx`, `stats()`) for settlements the worker did not make.
4. Revoke the secret in the secret manager so no new process can start with it.
