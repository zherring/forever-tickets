# v2 lottery pool — Anvil fork simulation

This is a compressed-time, real-chain simulation that runs the actual compiled
`ForeverTicketPool` / `YieldCollectorModuleV2` contracts against a **local Anvil fork of Base
mainnet** — real Aave v3, real WETH, real BasePaint, real BasePaintRewards — rather than the
mocks the unit/invariant suite (`forge test`) uses. It exists to validate assumptions the mock
suite only encodes in Solidity: real Aave aWETH receipt rounding, the real BasePaintRewards mint
flow's operator/from shape, and the pool's reveal/re-arm randomness against blocks that are
genuinely mined on a local chain (no cheatcodes for the seed itself).

## Running it

```
BASE_RPC_URL=<your Base RPC> npm run sim
```

`BASE_RPC_URL` defaults to the public `https://mainnet.base.org`, which may rate-limit or refuse
the fork under load — if `npm run sim` fails to start, set it to a private RPC endpoint and retry.
Expected runtime is **roughly 1.5–2 minutes** once the fork is up (dominated by ~60 mined
transactions' receipt polling, not chain work). `sim/run.sh` starts `anvil` on port 8546, waits for
it to become responsive, runs `sim/simulate.mjs`, and always tears the fork down on exit.

## The MockSmartVault substitution

The sim deploys `test/mocks/Mocks.sol`'s `MockSmartVault` as the "vault" instead of the real
Splits SmartVault. This is deliberate: the real SmartVault gates `enableModule`/`ownerCall` behind
its own owner-permissioning, which is Splits infrastructure this repo doesn't own or need to
re-verify here. The sim's job is validating pool ↔ module ↔ Aave ↔ BasePaint interaction
correctness against real contracts, not the SmartVault's own access control — so it substitutes a
permissive mock for that one piece and impersonates it (`anvil_impersonateAccount`) to drive the
SmartVault-only calls the runbook requires.

## Real-day painting

Real BasePaint mints require the target day's canvas to have at least one real painted stroke.
Because this sim advances the fork's clock into days nobody has actually painted, it impersonates
a real mainnet BasePaint Brush holder to paint one seed stroke on each synthetic day before
collecting it — see the `advanceOneDay()` comment in `simulate.mjs` for the full reasoning.
