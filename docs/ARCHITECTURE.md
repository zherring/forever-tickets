# Architecture

How the pieces fit together. Every name below is verified against `src/`, `app/src/`,
`keeper/src/index.ts`. Normative mechanism detail: `docs/SPEC.md` (code wins on
conflict).

## Contract relationship diagram

```
                                    users (permissionless)
                                    buyTickets / rageQuit / withdraw /
                                    claimCanvas / resolveDraw / harvestEscrowYield
                                              |
   Splits SmartVault (owner/admin)            v
   setTicketConfig, authorizeModule,   +---------------------+   supply/withdraw   +-----------+
   fundRoundingReserve, donateArt,---->|  ForeverTicketPool  |<------------------->| Aave v3   |
   endExperiment, sweepLeftoverArt     |  (own aWETH pos.)   |    (WETH/aWETH)     | Pool      |
        |                              +---------------------+                     +-----------+
        | enableModule /                  ^              ^                              ^
        | executeFromModule               |              | ERC1155 mint delivery        |
        v                                 |              | (onERC1155Received gate)     |
   +-----------------------+  prepareDrawDeposit,        |                              |
   | YieldCollectorModuleV2|  harvestEscrowYield   +--------------+  mintLatest   +-----------------+
   | (spends vault yield)  |------------------------->             <--------------| BasePaintRewards|
   +-----------------------+                       |  BasePaint   |               +-----------------+
        ^         ^                                |  (ERC1155)   |
        |         | pauseCollection only           +--------------+
     keeper    pauseGuardian
   (quoteCollection, collectBasePaints)
```

Two separate Aave positions, deliberately:

- **Pool position** (`aWeth.balanceOf(pool)`): all ticket principal + the 1-gwei rounding
  reserve + accrued escrow yield.
- **SmartVault position** (`aWeth.balanceOf(smartVault)`): founder principal tracked by the
  module's `principalFloor`, plus its accrued yield.

## Money flow (deposit → yield → mint → bank → draw → claim)

1. **Deposit.** `pool.buyTickets(count)` requires `msg.value == count * ticketPrice` exactly
   (no overpayment credit) and reverts `ReserveNotFunded` until the one-time
   `fundRoundingReserve{value: 1 gwei}()` has run. ETH → WETH → `aavePool.supply` to the
   pool's own position; the *measured* aWETH received (10-wei rounding tolerance) is floor-divided
   across the batch as each ticket's `principal`.
2. **Exit (anytime, one hold).** `rageQuit(ticketIds[])` burns tickets and credits
   `claimablePrincipal[msg.sender]` (pull-payment); `withdraw()` / `withdraw(to)` unwinds Aave
   and sends ETH. `rageQuit` reverts `DrawPending` while a draw is unresolved (post-reveal
   quits could re-roll the winner); `resolveDraw` is permissionless, so an exiting holder can
   always resolve first, then quit.
3. **Yield.** Pool escrow yield = `availableEscrowYield()`; vault yield = module
   `founderYield()`. See budget rule below.
4. **Mint.** Anyone (in practice the keeper) calls `module.collectBasePaints()`. It calls
   `pool.harvestEscrowYield()`, then `pool.prepareDrawDeposit(day, editions)` (arms an exact
   `DeliveryExpectation`), then `basePaintRewards.mintLatest{value: mintCost}(address(pool),
   editions, address(smartVault))`. `day` is always `basePaint.today() - 1` (yesterday's
   canvas, the still-mintable open edition).
5. **Bank + arm.** The pool's `onERC1155Received` accepts the delivery only if
   `msg.sender == basePaint`, operator and `from` are `basePaintRewards`, and id/value match
   the expectation. It banks `inventory[day] += value`, then creates
   `PendingDraw{createdAt, revealBlock: block.number + REVEAL_DELAY (10), editions: value,
   reArms: 0}` and increments `drawNonce`. Editions are banked *before* the draw resolves, so
   a skipped draw loses nothing.
6. **Draw.** `resolveDraw()` (permissionless) — lifecycle below. Each winning ticket gets a
   `Pick{owner, expiresAt: now + PICK_WINDOW (14 days)}`.
7. **Claim.** `claimCanvas(pickId, day[, to])`: any unspent, unexpired pick claims 1 edition of
   **any** banked day. Expired picks lapse; the canvas stays banked for future winners.
   Invariant: banked inventory always covers every claimable pick.

`donateArt(day, amount)` (SmartVault-only) is a separate seeding path: pulls vault-held
BasePaint into inventory, mints **zero** picks. Requires the SmartVault to have called
`setApprovalForAll(pool, true)` on BasePaint first.

## The budget/spend sourcing rule (audit-critical — keep exact)

The module's spendable budget is the sum of three components, and **each component must be
spent from the same place it was measured**. Parked WETH is never spendable **absent an
external drain of already-attributed vault WETH**. The credit ledgers (`testYieldOutstanding`,
and `escrowYieldOutstanding()` = `pool.cumulativeEscrowHarvested() - cumulativeEscrowSpent`)
track WETH *attributed* to the module, while the credited views (`creditedTestYield`,
`creditedEscrowYield`) cap that against *physical* vault liquid WETH. If a trusted actor (the
SmartVault owner, or a second authorized module) removes already-attributed WETH from the vault
by a non-module path, the ledger goes stale — unrelated WETH later donated to the vault can then
be credited up to that stale amount and spent on a mint. This requires a trusted actor (no
external attacker can move vault WETH) and is not theft (donated WETH becomes BasePaint
editions owned by the pool); it's a pre-existing property of the test-yield ledger, not
something the escrow-credit fix introduced, and it cannot occur in the intended
single-authorized-module deployment. Spend attribution is escrow-first (`collectBasePaints`)
while credit priority is test-first (`creditedEscrowYield`), so after such a desync the two
ledgers can individually go unfaithful — their **sum**, however, is always conserved and always
capped by physical liquid WETH.

| Budget component | Measured as | Spent from |
|---|---|---|
| `founderYield()` | `aWeth.balanceOf(smartVault) - principalFloor` (floored at 0) | Vault **Aave position**: `_pullWeth`'s remainder branch, `aavePool.withdraw` via `smartVault.executeFromModule` |
| `creditedTestYield()` | `min(weth.balanceOf(smartVault), testYieldOutstanding)` — only liquid vault WETH the module itself deposited via `depositTestYieldETH()` | Vault **liquid WETH**, capped at the credited amount |
| `pool.availableEscrowYield()` | `aWeth.balanceOf(pool) - (totalTicketPrincipal + totalClaimablePrincipal + roundingReserveFloor)` (floored at 0) | Harvested into the vault as **liquid WETH** during the same `collectBasePaints` call, measured as a balance delta |

Inside `collectBasePaints()` (order matters):

```
liquidBeforeHarvest = weth.balanceOf(smartVault)
pool.harvestEscrowYield()                          // escrow yield lands as liquid vault WETH
harvested   = weth.balanceOf(smartVault) - liquidBeforeHarvest
testPortion = min(liquidBeforeHarvest, testYieldOutstanding)
fromLiquid  = _pullWeth(mintCost, liquidCap = harvested + testPortion)
              // pulls liquid vault WETH only up to liquidCap; ALL remainder is funded by
              // unwinding the vault's Aave position (founder yield)
```

After the mint: residual WETH/ETH is returned to the vault (`_returnResiduals`), the vault's
aWETH balance is re-checked against `principalFloor` (revert `PrincipalViolation` if breached),
and `_recordSpend` re-checks the rolling caps against a 5-slot ring buffer
(`spentLast24Hours()`), reverting `OperationalLimitExceeded` on any breach of `maxAmount`/
`maxEditions` or the immutable `HARD_MAX_AMOUNT = 0.026 ether` / `HARD_MAX_EDITIONS = 5` per
`ROLLING_WINDOW = 24 hours`. `testYieldOutstanding` is then decremented by
`min(fromLiquid - harvested, testYieldOutstanding)`.

Why this exists: an earlier draft measured the budget from these sources but spent from
whatever liquid WETH the vault happened to hold, so unrelated parked WETH could be consumed.
The fix (external audit) caps liquid spending at `harvested + testPortion` — the exact liquid
amounts the budget measurement credited.

## Draw lifecycle

States of the single `PendingDraw` slot (at most one outstanding, ever — enforced by both
`prepareDrawDeposit` reverting `DrawPending` and `quoteCollection` returning a zero quote while
`resolveStatus().pending`):

```
armed (onERC1155Received)
  └─ resolveDraw() when block.number > revealBlock:
       ├─ activation sweep: tickets with purchaseTime + 24h <= draw.createdAt
       │    join the activated region (Lomuto partition over liveTicketIds)
       ├─ activatedCount == 0        → DrawSkipped  (editions stay banked; terminal, decided
       │                               BEFORE reading the blockhash so it can never re-arm forever)
       ├─ blockhash stale (>256 blocks) or zero:
       │    ├─ reArms < MAX_DRAW_REARMS (3) → re-arm: revealBlock = block.number + 10, DrawReArmed
       │    └─ reArms == 3                  → DrawSkipped (bounds re-roll grinding; editions stay banked)
       └─ good hash h → for e in 0..editions-1:
              winnerIndex = keccak256(abi.encode(_deriveSeed(h, drawNonce), e)) % activatedCount
              push Pick{owner, expiresAt: now + 14 days}; emit PickWon
            bump latestPickExpiry; emit DrawResolved(editions, activatedCount, h)
```

Key numbers: `REVEAL_DELAY = 10` blocks, `ELIGIBILITY_DELAY = 24 hours`,
`PICK_WINDOW = 14 days`, `MAX_DRAW_REARMS = 3`, `MAX_DRAW_EDITIONS = 10` (pool-side bound on a
single delivery; the module's own ceiling of 5/day is tighter). `_deriveSeed(h, nonce)` is the
single seam where blockhash randomness would be swapped for VRF (see DECISIONS).

While a draw is pending: `rageQuit` is frozen (`DrawPending`), and the module will not quote or
collect. A draw with no eligible tickets always terminates as a skip — the keeper deliberately
resolves even when `hasEligible` is false, because a latched draw would freeze every holder's
exit forever.

## Pause / floor safety (module)

- `_manuallyPaused` starts **true** at construction; a fresh deployment cannot collect until
  the full ops sequence completes (see OPERATIONS).
- `pauseGuardian` (immutable EOA) can call `pauseCollection()` — pause **only**, nothing else.
  The SmartVault can pause and unpause.
- `unpauseCollection()` (SmartVault-only) requires: experiment not ended, `principalFloor != 0`
  (a zero floor would make all pre-existing vault aWETH look like yield), any
  `unpauseAvailableAt` reactivation delay elapsed (`REACTIVATION_DELAY = 1 hours`, armed
  whenever the floor is *cut* via `syncPrincipalToBalance`/`emergencySetPrincipalFloor` — both
  callable only while paused), module enabled at the vault, floor currently covered.
- `collectBasePaints` auto-pauses (sets `_manuallyPaused = true`, `CollectionAutoStopped`)
  if the vault's aWETH is below `principalFloor` at entry, and reverts `PrincipalViolation` if
  the floor is breached at exit.
- `collectionPaused()` (view) = experiment ended ∨ manually paused ∨ floor not covered.
- `setOperationalLimits(maxAmount, maxEditions)` (SmartVault-only) is bounded by the immutable
  `HARD_MAX_AMOUNT` / `HARD_MAX_EDITIONS`; both default to 0, which also blocks collection.

Pool-side safety: `_assertSolvent()` (`aWeth.balanceOf(pool) >= totalTicketPrincipal +
totalClaimablePrincipal`) runs after every state-mutating pool function.
`endExperiment()` (SmartVault-only, permanent) stops ticket sales and new draw deposits but
leaves `rageQuit`/`withdraw`/`resolveDraw`/`claimCanvas` open; `sweepLeftoverArt(dayIds[])`
then requires no pending draw and `block.timestamp > max(endedAt + 14d, latestPickExpiry)`.

## How the app and keeper use the contracts

**Keeper** (`keeper/src/index.ts`) — unprivileged EOA, no roles, JSON logs:

| Call | Contract | When |
|---|---|---|
| `quoteCollection()` (read) | module | every tick |
| `collectBasePaints()` (write) | module | `quote.editions > 0` and gas ≤ `KEEPER_MAX_GAS_GWEI`; simulate-then-send |
| `resolveStatus()` (read) | pool | every tick, only if `POOL_ADDRESS` set |
| `resolveDraw()` (write) | pool | `pending && (ready || expired)` — intentionally not gated on `hasEligible` |

Guardrails: chain-id assert against Base at startup (exit 1 on mismatch), balance floor/ceiling
(`KEEPER_MIN_BALANCE_ETH` warn-and-skip / `KEEPER_MAX_BALANCE_ETH` hard error), gas-price
ceiling, RPC-URL redaction in all logged errors.

**App** (`app/src/`) — two modes chosen at boot in `main.tsx`:

- `AppV2.tsx` (env-configured, injected wallet): reads pool state
  (`ticketPrice`, `maxTickets`, `liveTicketCount`, `availableEscrowYield`, `isSolvent`,
  `pendingDraw`, `resolveStatus`, `latestPickExpiry`, `ticketIdsOf`, `pickIdsOf`,
  `claimablePrincipal`, `inventory`, `totalInventory`, …) and module state (`quoteCollection`,
  `availableYield`, `collectionPaused`, `principalFloor`); scans `ArtBanked` / `ArtDonated` /
  `CanvasClaimed` events from `VITE_POOL_DEPLOY_BLOCK` in 10,000-block chunks to build the
  claimable-inventory view. Writes (all staged as previews, sent via the user's wallet):
  `buyTickets`, `rageQuit`, `withdraw`, `claimCanvas`, `resolveDraw`, `collectBasePaints`.
- `v2/skins/TicketSkin.tsx` + `v2/usePool.ts` (dev harness): auto-detects
  `app/public/dev-deployment.json` written by `sim/dev.sh`, uses an auto-funded burner wallet
  against the local fork, and adds dev-only actions (paint a stroke, `depositTestYieldETH`,
  time warp) on top of the same pool calls. Never active against a real deployment.

The O(N) views `ticketIdsOf` / `pickIdsOf` are RPC-only by design — never call them on-chain.
