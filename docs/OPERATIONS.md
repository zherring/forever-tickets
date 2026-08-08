# Operations runbook

Commands and env vars verified against `foundry.toml`, `.github/workflows/ci.yml`, the three
`package.json`s, `script/`, and `.env.example`.

## Prerequisites

| Requirement | Notes |
|---|---|
| Foundry **v1.5.1** | Pinned in `foundry.toml` header comment and CI's `FOUNDRY_VERSION`; keep in sync. |
| Node **>= 22** | `engines` in root `package.json`; CI uses Node 22. |
| Base mainnet RPC URL | The public `https://mainnet.base.org` rate-limits forks — use a private endpoint for sim/fork work. |

The Solidity build has **zero external dependencies** — no `lib/`, no submodules, no
`forge install`. `forge build` works on a fresh clone.

## Build and test

```sh
forge build
forge test --offline -vv                  # unit, fuzz, invariant, mock-integration; no network
FOUNDRY_PROFILE=ci forge test --offline   # heavier fuzz (2000 runs) / invariant (500x64) profile
```

```sh
npm ci                                    # root: installs app + keeper workspaces together
npm run dev                               # app dev server, http://localhost:5173
npm run build                             # app typecheck+build, then keeper typecheck
npm run keeper:once                       # keeper single pass, exits nonzero on failure
npm run keeper:start                      # keeper poll loop
BASE_RPC_URL=<rpc> npm run sim            # one-shot ~2 min Anvil-fork validation (sim/run.sh)
BASE_RPC_URL=<rpc> bash sim/dev.sh        # long-lived dev fork on :8546 for frontend work
```

**`npm ci --no-workspaces` gotcha:** `app/` and `keeper/` each carry their *own*
`package-lock.json`, separate from the root workspace lockfile. When installing inside one of
those directories directly (as CI does), you must pass `--no-workspaces` — otherwise npm climbs
to the root workspaces config and installs from the root lockfile instead. At the repo root,
plain `npm ci` is correct.

## CI (`.github/workflows/ci.yml`)

Three jobs, on every push and PR:

| Job | Steps | Fails when |
|---|---|---|
| `contracts` | `forge build` → `forge test -vvv` → `./script/flatten.sh` → `git diff --exit-code audit/flat` | Build/test failure, or `audit/flat/` doesn't match `src/` (the **flat-equality gate**) |
| `app` | `npm ci --no-workspaces` → `npm run build` in `app/` | Type error or build failure |
| `keeper` | `npm ci --no-workspaces` → `npm run build` (tsc typecheck) in `keeper/` | Type error |

**Whenever you change anything under `src/`, run `./script/flatten.sh` and commit the
`audit/flat/` diff** — the flats are deterministic single-file copies for audit-by-link, not in
the compile path, and CI hard-fails if they drift. If the contracts CI job fails on the
flat-equality step, that is the fix.

## Deploy (`script/DeployV2.s.sol`)

Both deploy contracts assert Base mainnet (`block.chainid == 8453`) and read inputs from env
vars. Drop `--broadcast` for a dry run. There is no `[etherscan]` block in `foundry.toml`;
Basescan verification is a separate `forge verify-contract` step with your own API key.
`src/MainnetAddresses.sol` hardcodes BasePaint/BasePaintRewards/WETH/Aave addresses — reverify
them against upstream sources immediately before any deployment (links in `README.md`).

```sh
export BASE_RPC_URL=https://your-base-rpc

# 1. Pool
SMART_VAULT=0x… \
  forge script script/DeployV2.s.sol:DeployPoolV2 --rpc-url $BASE_RPC_URL --broadcast

# 2. Module (POOL = the address step 1 just deployed)
SMART_VAULT=0x… POOL=0x… PAUSE_GUARDIAN=0x… \
  forge script script/DeployV2.s.sol:DeployModuleV2 --rpc-url $BASE_RPC_URL --broadcast
```

| Env var | Read by | Meaning |
|---|---|---|
| `SMART_VAULT` | `DeployPoolV2`, `DeployModuleV2` | Splits SmartVault address (must be a deployed contract) |
| `POOL` | `DeployModuleV2` | The `ForeverTicketPool` deployed in step 1 |
| `PAUSE_GUARDIAN` | `DeployModuleV2` | Immutable pause-only guardian address |

### Post-deploy configuration (SmartVault-side, in order)

The module deploys paused and the pool cannot sell tickets until the reserve is funded; nothing
is live until every step completes. Mirrors `docs/SPEC.md` §8.

1. `pool.authorizeModule(module)` — one-shot; reverts `ModuleAlreadyAuthorized` on a second call.
2. `pool.fundRoundingReserve{value: 1 gwei}()` — exactly 1 gwei, exactly once; `buyTickets`
   reverts `ReserveNotFunded` until this runs.
3. `smartVault.enableModule(module)`.
4. Fund vault principal: `module.depositPrincipalETH{value: …}()` or
   `depositPrincipalWETH(amount)` — sets/raises `principalFloor` by the measured aWETH received.
5. Optional pot seeding: SmartVault calls `setApprovalForAll(pool, true)` **directly on the
   BasePaint 1155 contract**, then `pool.donateArt(day, amount)`.
6. `module.setOperationalLimits(maxAmount, maxEditions)` — `<= 0.026 ether`, `<= 5`. Both
   default to 0, which blocks collection.
7. `module.unpauseCollection()` — last. Gated on floor set + covered, module enabled, no
   pending reactivation delay, experiment not ended.

## Post-deploy verification (`script/VerifyV2.s.sol`)

Read-only readback of the deployed system (audit finding M7). Run it **after** the full
post-deploy sequence above, not right after `DeployV2` alone — the limits/floor checks are only
meaningful once configuration has happened. Exit code signals pass/fail; every check logs
`[PASS]`/`[FAIL]` with actual vs expected.

```sh
SMART_VAULT=0x… POOL=0x… MODULE=0x… PAUSE_GUARDIAN=0x… \
  forge script script/VerifyV2.s.sol --rpc-url $BASE_RPC_URL
```

| Env var | Required | Meaning |
|---|---|---|
| `SMART_VAULT`, `POOL`, `PAUSE_GUARDIAN` | yes | Same names/values as the deploy env — a deploy `.env` is reusable as-is |
| `MODULE` | yes | Deployed `YieldCollectorModuleV2` (introduced by this script; `DeployV2` never reads it) |
| `EXPECT_PAUSED` | no (default `true`) | `true` for a fresh/rehearsal deployment; `false` when verifying after go-live unpause (step 7) |

What it checks: all pool↔module↔vault cross-links, every immutable against
`MainnetAddresses`, `isModuleEnabled(MODULE)`, `principalFloor` nonzero and covered by the
vault's aWETH, operational limits nonzero and within hard caps, pause state, pool config at
defaults and within ceilings, rounding reserve funded, no loose ETH on either contract.

**The manual check it cannot do:** `ISmartVault` exposes only `isModuleEnabled(address)` —
there is **no module enumeration** — so "nothing except the intended module is enabled" cannot
be verified as a set-equality check on-chain. Verify the vault's enabled-module set by hand:
check `isModuleEnabled(addr)` for every module address ever proposed/enabled on this vault
(from the vault's transaction history / the Splits app) and confirm only `MODULE` is enabled.

## Post-deploy app config

Set in the root `.env` / `.env.local` (Vite reads `VITE_*`):

| Var | Meaning |
|---|---|
| `VITE_BASE_RPC_URL` | RPC for the app; defaults to `https://mainnet.base.org` |
| `VITE_POOL_ADDRESS` | Deployed `ForeverTicketPool` |
| `VITE_MODULE_V2_ADDRESS` | Deployed `YieldCollectorModuleV2` (endowment panel) |
| `VITE_POOL_DEPLOY_BLOCK` | **Set to the pool's creation block after deploying.** The app builds its claimable-inventory and claim-history view by scanning `ArtBanked`/`ArtDonated`/`CanvasClaimed` logs from this block in 10,000-block chunks (`app/src/AppV2.tsx`). Unset it defaults to `0` = scan from Base genesis: never wrong, but tens of thousands of sequential `eth_getLogs` calls — the UI stalls and public RPCs rate-limit. A bounded "recent window" was deliberately rejected because old, still-claimable draws would fall out of the UI. |

A running `sim/dev.sh` fork overrides all of this (the app auto-detects
`app/public/dev-deployment.json` and boots the burner-wallet dev harness instead).

## Keeper env vars (`keeper/src/index.ts`, template in `.env.example`)

The keeper refuses to start if any required var is missing; it hard-asserts the RPC's chain id
is Base (8453) before its first tick.

| Var | Required | Default | Notes |
|---|---|---|---|
| `BASE_RPC_URL` | yes | — | Redacted from all logged errors (host kept, path/creds stripped) |
| `MODULE_ADDRESS` | yes | — | `YieldCollectorModuleV2`; zero address refused |
| `KEEPER_PRIVATE_KEY` | yes | — | `0x` + 64 hex; keep in the host secret manager, never in the repo |
| `POOL_ADDRESS` | no | unset | When set, enables permissionless `resolveDraw()` calls each tick |
| `KEEPER_POLL_MS` | no | `60000` | Must be 15000–3600000 |
| `KEEPER_MIN_BALANCE_ETH` | no | `0.0003` | Below: warn and skip the tick |
| `KEEPER_MAX_BALANCE_ETH` | no | `0.02` | Above: hard error — deliberately low-value EOA |
| `KEEPER_MAX_GAS_GWEI` | no | `10` | Fee ceiling (uses `maxFeePerGas` estimate, falls back to gas price); skips the tx and logs `keeper_gas_price_above_ceiling` when exceeded |

Run modes: `npm run keeper:once` (single pass, exit code 1 on failure — suitable for cron +
alerting) or `npm run keeper:start` (poll loop). Logs are single-line JSON. No
nonce-replacement automation by design.
