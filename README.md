# BasePaint Forever Ticket Pool

An unaudited, compressed, founder-operated Base mainnet experiment: a flat-price, non-transferable,
capped-supply ticket pool that farms Aave WETH yield and spends it permissionlessly collecting
BasePaint. Every mint draws one 14-day, use-it-or-lose-it "pick" redeemable against any banked
canvas in a shared vault, so exposure to the BasePaint collection is pooled and yield-paced rather
than held behind a single Harberger-taxed pass.

## Provenance

This project was developed from an earlier private experiment using a Harberger-tax collector-pass
design, which was retired in favor of the current flat-price lottery-pool mechanism. The current
design was [externally reviewed](https://gist.github.com/w1nt3r-eth/ec8c7ad46ad740d65e4a308219166065),
and all findings were remediated or explicitly accepted as tradeoffs. Two tradeoffs are accepted for
this capped beta: blockhash randomness, and open ticket supply — both bounded by hard caps (0.026 ETH
/ 24h collection cap, 5 editions/day).

## Documentation

[`docs/12_LOTTERY_POOL_SPEC.md`](docs/12_LOTTERY_POOL_SPEC.md) is the normative spec for
`ForeverTicketPool` / `YieldCollectorModuleV2`: flat-price, non-transferable, capped-supply tickets
pool Aave-farmed principal, and pooled yield mints BasePaints into a shared vault where every mint
draws one 14-day, use-it-or-lose-it "pick" redeemable against any banked canvas.

Implementation must not silently override this document. Mainnet addresses must be reverified
immediately before deployment against [BasePaint's AI reference](https://basepaint.xyz/ai.txt),
[BasePaint source](https://github.com/BasePaint/basepaint-contracts), the
[official Aave address book](https://github.com/bgd-labs/aave-address-book/blob/main/src/AaveV3Base.sol),
and [Splits SmartVault source](https://github.com/0xSplits/splits-contracts-monorepo/tree/main/packages/smart-vaults).

## Verified Base integrations

| Contract | Address |
|---|---|
| BasePaint | [`0xBa5e…Ac83`](https://basescan.org/address/0xBa5e05cb26b78eDa3A2f8e3b3814726305dcAc83) |
| BasePaintRewards | [`0xaff1…8161`](https://basescan.org/address/0xaff1A9E200000061fC3283455d8B0C7e3e728161) |
| WETH | [`0x4200…0006`](https://basescan.org/address/0x4200000000000000000000000000000000000006) |
| Aave v3 Pool | [`0xA238…d1c5`](https://basescan.org/address/0xA238Dd80C259a72e81d7e4664a9801593F98d1c5) |
| Aave v3 aWETH | [`0xD4a0…8bb7`](https://basescan.org/address/0xD4a0e0b9149BCee3C920d2E00b5dE09138fd8bb7) |

The pool is unaudited and unlaunched; there is no deployed mainnet instance yet.

## Workspace

```text
src/        Solidity contracts and live interfaces
test/       unit, fuzz, invariant, mock-integration, and opt-in Base fork tests
script/     Foundry deployment
app/        React/Vite operator and collector interface
keeper/     unprivileged quote-and-collect process
docs/       normative specification
```

## Running it

### Prerequisites

| Requirement | Why | Install |
|---|---|---|
| [Foundry](https://book.getfoundry.sh/getting-started/installation) (`forge`, `anvil`) | contracts, tests, deploys, local fork | `curl -L https://foundry.paradigm.xyz \| bash && foundryup` |
| Node `>=22` | app, keeper, economics, sim drivers | `nvm install 22` |
| A Base mainnet RPC URL | fork tests, local dev fork, deploys, keeper | any provider; the public `https://mainnet.base.org` rate-limits forks |

The Solidity build has **no external dependencies** — no `lib/`, no submodules, no `forge install`.
`src/interfaces/` and `test/utils/TestBase.sol` are vendored in-repo, so `forge build` works on a
fresh clone.

```sh
git clone <this repo> && cd forever-tickets
npm ci          # installs the app and keeper workspaces
cp .env.example .env
```

### Onchain: build and test

```sh
forge build
forge test --offline -vv                 # unit, fuzz, invariant, mock-integration — no network
FOUNDRY_PROFILE=ci forge test --offline  # heavier fuzz/invariant runs
```

Live Base fork tests are opt-in and **skip** (never falsely pass) when `BASE_RPC_URL` is unset:

```sh
BASE_RPC_URL=https://your-base-rpc forge test --match-path test/BaseMainnetFork.t.sol -vv
```

### Frontend: local dev fork (the path that needs no addresses or wallet)

`sim/dev.sh` forks Base mainnet into Anvil on port `8546`, deploys and seeds the v2 lottery pool
against real Aave/WETH/BasePaint, writes `app/public/dev-deployment.json`, and holds the fork open.
The app detects that file and boots the v2 dev harness with an **auto-funded burner wallet** — no
MetaMask, no `VITE_*` configuration.

```sh
# terminal 1 — fork + deploy + seed, stays up until Ctrl-C
BASE_RPC_URL=https://your-base-rpc bash sim/dev.sh

# terminal 2 — Vite dev server, http://localhost:5173
npm run dev
```

If the fork never becomes ready, the public RPC rate-limited it — use a private endpoint. If port
5173 is already taken, Vite picks the next free port and prints it — check the output.

### Frontend: against a deployed system

```sh
npm run dev      # http://localhost:5173
npm run build    # typecheck + Vite build to app/dist
npm run preview --workspace app
```

Configuration is read from a root `.env` / `.env.local` (Vite `VITE_*` prefix); a running dev fork
overrides it.

| Variable | Used by | Notes |
|---|---|---|
| `VITE_BASE_RPC_URL` | app | defaults to `https://mainnet.base.org` |
| `VITE_POOL_ADDRESS` | app | `ForeverTicketPool` |
| `VITE_MODULE_V2_ADDRESS` | app | `YieldCollectorModuleV2`, endowment panel |
| `VITE_POOL_DEPLOY_BLOCK` | app | block the pool was deployed at; bounds claim/inventory event scans, defaults to `0` |

### Keeper

Unprivileged quote-and-collect process. Requires `BASE_RPC_URL`, `MODULE_ADDRESS`, and a funded
`KEEPER_PRIVATE_KEY` (`0x` + 64 hex); it refuses to start otherwise.

```sh
npm run keeper:once     # single pass, exits
npm run keeper:start    # poll loop
```

| Variable | Required | Default |
|---|---|---|
| `BASE_RPC_URL` | yes | — |
| `MODULE_ADDRESS` | yes | — (`YieldCollectorModuleV2`; may not be the zero address) |
| `KEEPER_PRIVATE_KEY` | yes | — |
| `POOL_ADDRESS` | no | unset; when set, enables permissionless `resolveDraw()` calls |
| `KEEPER_POLL_MS` | no | `60000` (must be 15000–3600000) |
| `KEEPER_MIN_BALANCE_ETH` | no | `0.0003` |
| `KEEPER_MAX_BALANCE_ETH` | no | `0.02` |

### Economics and the compressed-time simulation

```sh
npm run economics            # main model run
npm run economics:verify     # verification against recorded fixtures
npm run economics:test
npm run economics:sensitivity
BASE_RPC_URL=https://your-base-rpc npm run sim   # ~2 min Anvil-fork v2 lottery simulation
```

`npm run sim` is the one-shot validation run that tears its fork down; `bash sim/dev.sh` is the
long-lived fork for frontend work. See [`sim/README.md`](sim/README.md).

### Deploying

Every script asserts Base mainnet (chain id `8453`) and reads its inputs from the environment. Drop
`--broadcast` for a dry run. There is no `[etherscan]` block in `foundry.toml`, so Basescan
verification is a separate `forge verify-contract` step with your own API key.

```sh
export BASE_RPC_URL=https://your-base-rpc

SMART_VAULT=0x… \
  forge script script/DeployV2.s.sol:DeployPoolV2 --rpc-url $BASE_RPC_URL --broadcast
SMART_VAULT=0x… POOL=0x… PAUSE_GUARDIAN=0x… \
  forge script script/DeployV2.s.sol:DeployModuleV2 --rpc-url $BASE_RPC_URL --broadcast
```

The pool is unaudited and unlaunched. A mainnet deployment proceeds by staged, small-value
authorization, never by treating a fork as the launch. No custody configuration can proceed without
owner-scoped Splits credentials, RPC/deployer credentials, an approved exact principal, hosting
destinations, and a funded keeper address. See
[`docs/12_LOTTERY_POOL_SPEC.md`](docs/12_LOTTERY_POOL_SPEC.md) for the normative mechanism — the
commands above are the mechanics, not the authorization gates.
