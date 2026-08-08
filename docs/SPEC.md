# The Lottery Pool (v2) — `ForeverTicketPool`

**Status:** normative description of the shipped `v2-lottery` branch contracts. Unlaunched:
nothing here is deployed to Base mainnet. v1 (`ForeverCollectorPass` / `YieldCollectorModule`,
tagged `v1.0.0`) predates this public repo and is not present in this tree — see
`docs/DECISIONS.md` (Provenance) for how it relates to v2. This document does the same job
for v2: it describes what `src/ForeverTicketPool.sol`, `src/YieldCollectorModuleV2.sol`,
`src/interfaces/PoolInterfaces.sol`, and `script/DeployV2.s.sol` actually do, not an earlier
design draft. Compressed, founder-operated; externally reviewed with findings remediated or
accepted (see `docs/DECISIONS.md`) — an independent human audit of the final commit is still
required before it accepts deposits.

## 1. Purpose and mechanism overview

v1's adversarial surface was mostly the Harberger price game: a takeover ask, a decay curve, a
top-up rule. v2 removes that game entirely and replaces it with a pool: flat-price,
non-transferable tickets buy a share of a shared art vault, and the vault's yield — not any
individual buyer's mint — pays for the art.

The mechanism, precisely:

- Every ticket buyer supplies WETH principal to Aave through the pool, exactly like v1's
  escrow, except there is no price curve and no takeover. Principal is never at risk of erosion;
  it returns in full on `rageQuit`, subject to Aave liquidity and protocol solvency (same caveat
  as v1) and to the brief in-flight-draw hold described in §4.
- `YieldCollectorModuleV2` collects BasePaint editions the same way v1's module does — spending
  only measured Aave yield, never principal — except the destination is always the pool's shared
  vault, never an individual holder. Every canvas the module delivers is banked as
  `inventory[day]`.
- **Draw cadence is yield-paced, not calendar-paced.** Every module collect that successfully
  banks `N` editions immediately arms exactly one draw for `N` picks — one pick per minted
  edition. There is no independent draw schedule; the mint rate *is* the draw rate, so the
  cadence is a legible, on-chain endowment-health meter: more yield means the pool draws more
  often, less yield means it draws less often. There is deliberately no other lever.
- **A win is a "pick": a 14-day, use-it-or-lose-it right to claim ANY currently banked canvas.**
  Picks are not tied to the specific edition whose mint triggered them. All live picks compete
  concurrently for the same shared vault inventory — "here's what's available, first come,
  first served" — rather than each pick being pre-assigned a specific day's art. A pick that
  goes unclaimed for 14 days simply expires; the canvas it could have claimed is not consumed
  and stays in the vault, compounding the pot for the next winner.
- **Guarantee by construction:** every mint adds exactly 1 canvas to inventory and exactly 1
  live pick; every claim consumes exactly 1 canvas and exactly 1 pick; every expiry consumes
  only a pick (inventory is untouched); every donation adds only inventory (no pick). The
  invariant `totalInventory >= livePickCount` (precisely: banked inventory covers every
  unspent, unexpired pick) holds after every one of those transitions — see §9. No winner can
  ever be picked and then find the vault empty.
- **Canvas donations are a founder-gated, pure-surplus-inventory path.** `donateArt(day,
  amount)` lets the SmartVault pull BasePaint editions it already holds into the vault to seed
  the pot faster than waiting months for yield — at roughly 0.026 ETH/edition retail, a
  meaningful cold-start lever at beta scale. Donations mint zero picks; they only ever grow the
  claimable inventory pool. Permissionless (non-founder-gated) donation was considered and
  rejected for beta: it would let anyone mint junk picks by donating cheap/undesirable editions
  the pool never chose to collect, diluting winners' odds against inventory nobody wanted.
- **If no ticket is eligible when a draw resolves, there is no winner.** The canvas(es) that
  triggered the draw are already banked (see §5); they just sit as ordinary surplus inventory
  until a future pick can claim them. There is no requeue machinery — a skipped draw is a
  terminal outcome for that draw, not a retry.

Like v1, the pool records `reviewAt = block.timestamp + INITIAL_REVIEW_PERIOD` (90 days) at
deployment and exposes `endExperiment()` as the SmartVault's permanent shutdown path (§7).
"Forever" is aspirational naming, not a contractual promise, exactly as in v1.

## 2. Hard caps and mutable config

Two ceilings are immutable Solidity constants — no governance path raises them, ever:

| Constant | Value |
|---|---:|
| `MAX_TICKETS` | `1000` |
| `MAX_TICKET_PRICE` | `0.026 ether` |

Within those ceilings, the SmartVault can tune two mutable knobs via `setTicketConfig(price,
max)`:

- `price` must be nonzero and `<= MAX_TICKET_PRICE`.
- `max` must be nonzero, `<= MAX_TICKETS`, and `>=` the current live ticket count (you cannot
  configure a cap below tickets that already exist).

At construction the pool starts at the beta defaults, `DEFAULT_TICKET_PRICE = 0.0026 ether` and
`DEFAULT_MAX_TICKETS = 100` — i.e. beta launches at roughly a tenth of both hard ceilings
(0.0026 × 100 = 0.26 ETH of ticket-buyable capacity vs. the 26 ETH the hard caps would allow at
`1000 × 0.026`), leaving room to raise both later without a new deployment.

**Exact payment, deliberately.** `buyTickets(count)` requires `msg.value == count * ticketPrice`
exactly; anything else reverts `InvalidAmount`. There is no overpayment-credit path. v1's `buy`
accepts overpayment and books the difference as a pull credit against a descending, stale-quote
price curve — that mechanism doesn't exist in v2 (there is no price curve to be stale against),
and removing the overpayment path removes an entire class of front-run-skim griefing that only
existed because v1's price could move between quote and execution. In v2 the price is a flat,
SmartVault-set number; if it changes between a buyer's quote and their transaction, the buyer's
transaction simply reverts and they can requote, rather than silently overpaying into a credit.

## 3. Custody and accounting

All ticket principal is WETH supplied to Aave v3 on Base under the pool's own Aave position —
the same custody model as v1's pass, a separate Aave position from the founder's SmartVault
position.

- **Measured principal per ticket.** `buyTickets` supplies the *exact received* aWETH for the
  whole batch (`_supplyETH`, same measured-receipt helper v1 uses, tolerating Aave's documented
  up-to-10-wei receipt rounding), then divides it by `count` with floor division. Any
  floor-division remainder is not tracked as anyone's principal — it stays in the pool's aWETH
  balance and becomes part of `availableEscrowYield`, i.e. dust silently strengthens the yield
  buffer rather than being lost or double-counted.
- **Rounding reserve.** `fundRoundingReserve()` is a one-time, SmartVault-only, exactly-1-gwei
  top-up (mirrors v1's rehearsal fee-funded reserve) that absorbs Aave's own sub-wei receipt
  rounding so `isSolvent()` never flaps on dust that predates any ticket ever being sold. It can
  only be funded once (`AlreadyFunded` on a second call) and is excluded from
  `availableEscrowYield` via the `reserved` calculation below. The reserve is **mandatory before
  the pool can go live**: `buyTickets` reverts `ReserveNotFunded` while `roundingReserveFloor == 0`,
  so no refundable principal is ever escrowed without the buffer that keeps a later withdrawal from
  rounding below the solvency line. (Without this guard a permissionless `harvestEscrowYield` could
  pin the balance to exactly the liability sum, and a 1-wei Aave withdrawal rounding would then lock
  a refund — an adversarial-review finding, now closed.)
- **Solvency invariant.** `isSolvent()` requires `aWeth.balanceOf(pool) >=
  totalTicketPrincipal + totalClaimablePrincipal`, and `_assertSolvent()` is checked after every
  state-mutating function (`buyTickets`, `rageQuit`, `withdraw`, `fundRoundingReserve`,
  `donateArt`, `sweepLeftoverArt`, `harvestEscrowYield`). The invariant suite (§9, invariant #1)
  additionally holds the stricter bound that also folds in `roundingReserveFloor`.
- **Yield.** `availableEscrowYield()` returns
  `aWeth.balanceOf(pool) - (totalTicketPrincipal + totalClaimablePrincipal + roundingReserveFloor)`,
  floored at zero — the same "excess above every measured liability" shape as v1's escrow yield.
  `harvestEscrowYield()` is permissionless and sends exactly that measured excess to the
  SmartVault as WETH; anyone may call it, same as v1.
- **Pull payments.** `rageQuit(ticketIds[])` burns the caller's tickets and credits
  `claimablePrincipal[msg.sender]` rather than pushing ETH — the same pull-payment pattern v1
  uses for its escrow refunds. `withdraw()` / `withdraw(address to)` then pull that credit out of
  Aave and unwrap it to ETH. There is no `claimableETH` mapping in v2 at all: because ticket
  purchases require exact payment with no overpayment path, the pool never accrues an ETH
  liability from ticket sales the way v1's overpayment-credit and fee-refund paths do.

## 4. The ticket partition and the activation algorithm

Every ticket has an id, an owner, a `purchaseTime`, and a fixed `principal`. Live tickets live
in a single dynamic array, `liveTicketIds`, and `ticketSlot[id]` stores `slot + 1` (0 meaning
"not live") so any ticket's array position can be found in O(1).

**Two-region structure.** The array is a partition: `liveTicketIds[0 .. activatedCount)` is the
*activated* region (eligible to win the currently outstanding draw), and
`liveTicketIds[activatedCount .. length)` is the *pending* region (not yet checked, or checked
and found ineligible, for that draw). New tickets from `buyTickets` are always appended past the
current `activatedCount`, i.e. into the pending region.

**Two-step removal (`_removeTicket`, used by `rageQuit`).** Removing an activated ticket cannot
be a plain swap-and-pop against the array tail, because the tail might be in the pending region —
that would smuggle a not-yet-checked ticket into the activated region without ever checking it.
Instead removal is two steps:

1. If the victim's slot is inside the activated region, swap it with the current activated
   *tail* (`activatedCount - 1`) and shrink `activatedCount` by one. This moves the victim to
   what is now the first slot of the pending region without disturbing any other activated
   ticket's position.
2. Swap-and-pop the victim (now sitting in the pending region, whether it started there or was
   just moved there) against the array's true tail, as usual.

Both regions stay contiguous throughout, and `ticketSlot` is kept exactly in sync at every swap.

**Activation sweep (`_activateEligibleTickets`, a single Lomuto-style partition pass).** At
`resolveDraw()` time, the pool walks only the pending region `[activatedCount, length)` once,
and for every ticket whose `purchaseTime + ELIGIBILITY_DELAY (24h) <= draw.createdAt`, swaps it
to the front of the pending region (i.e., just past the current activated boundary) and advances
the boundary. This is exactly the classic single-pass partition step, so it is O(pending region
size) with no re-scanning. Because there is always at most one `PendingDraw` outstanding (§5),
draws resolve strictly in creation order, so the eligibility cutoff (`draw.createdAt`) only ever
increases between resolutions — activation is monotone: a ticket, once activated, stays
activated across future draws (short of being rage-quit) rather than needing to be re-checked.

**Why the 24-hour eligibility delay exists.** Without it, a buyer could watch inventory land,
buy tickets, wait for the draw to resolve in the same or next block, and rage-quit immediately
after — a zero-cost, zero-duration free-roll on every draw. Requiring a ticket to predate the
*draw's creation* (not the reveal, not "now") by a full day means the buy decision has to be
made before anyone can know a draw is about to be created from that specific collect.

**The entrant set is frozen while a draw is in flight.** The winner is read from live array state
(`liveTicketIds[winnerIndex]`, and `activatedCount` is the modulus), and `rageQuit` both shrinks
`activatedCount` and permutes the array. Since the reveal blockhash is world-readable the moment
`revealBlock` is mined, a holder who could rage-quit after that point would be able to re-roll the
winner at zero principal cost by self-quitting until the modulo lands on a ticket they keep. So
`rageQuit` reverts `DrawPending` whenever `pendingDraw.editions != 0` (an adversarial-review
finding, now closed). This is the one qualification on "rage-quit anytime": while a draw awaits
resolution the exit is briefly held, but `resolveDraw` is permissionless, so an exiting holder can
always resolve the draw themselves and then quit in the next transaction — normally a ~10-block
(≈20s) wait, and never dependent on the founder or keeper.

**Winner selection is exactly uniform over eligible tickets.** For each of the draw's `editions`
picks, the pool computes
`winnerIndex = uint256(keccak256(abi.encode(_deriveSeed(h, nonce), e))) % activatedCount` and
looks up `liveTicketIds[winnerIndex]` — i.e. a fresh independent draw against the *fixed*
activated region for every edition in the same draw (a ticket can in principle win more than one
pick out of the same multi-edition draw). An earlier design considered walking forward through
`liveTicketIds` from a single seeded starting index instead; it was rejected because with
`MAX_TICKETS = 1000` and up to `HARD_MAX_EDITIONS = 5` picks per draw, a walk-forward scheme
could bias some tickets' win probability by close to two orders of magnitude (~90×) depending on
their position relative to the seed, versus `% activatedCount`, which is exactly uniform (modulo
the same negligible modulo bias any `keccak256 % n` selection has) regardless of position.

A full `MAX_TICKETS`-sized (1000-ticket) activation sweep comfortably fits inside a single Base
block in the worst case. A resumable, multi-transaction chunked sweep was scoped as a fallback
if review demanded it, but was deliberately not built — the plan explicitly calls it out as "do
not build initially."

## 5. Draw lifecycle

At most one `PendingDraw` is ever outstanding. `prepareDrawDeposit(day, amount)` (module-only)
reverts `DrawPending` if one already exists, and the module itself refuses to quote a new
collection while `pool.resolveStatus().pending` is true — so a new draw can never be armed on
top of an unresolved one.

**Arming.** When the pool's `onERC1155Received` gate accepts an authenticated mint delivery from
BasePaintRewards (the same gating v1 uses: sender is BasePaint, operator and `from` are
BasePaintRewards, id/value match the pending `DeliveryExpectation`), it immediately: increments
`inventory[day]` and `totalInventory` by the delivered amount, and creates
`PendingDraw{ createdAt: now, revealBlock: block.number + REVEAL_DELAY (10 blocks), editions:
value }`. The canvas is banked *before* any draw resolves — this is why a skipped draw (below)
still leaves real inventory behind rather than losing it.

**Resolution (`resolveDraw()`, permissionless).**

1. Reverts `NoPendingDraw` if none exists, `DrawNotReady` if `block.number <= revealBlock`.
2. Reads `h = blockhash(revealBlock)`. If `block.number > revealBlock + 256` (the hash has aged
   out of the EVM's 256-block window) **or** `h == 0`, the draw **re-arms** rather than
   reverting or failing: `revealBlock` is bumped to `block.number + REVEAL_DELAY`, a
   `DrawReArmed` event fires, and the function returns. Nothing about the draw is lost or
   requires manual intervention — resolution can never permanently brick.
3. Otherwise, runs the activation sweep (§4) against `draw.createdAt`.
4. If `activatedCount == 0` after activation (no ticket was ever eligible), the pool clears
   `PendingDraw`, emits `DrawSkipped(editions)`, and returns. No picks are created; the already-
   banked canvases remain ordinary surplus inventory, claimable by some future pick.
5. Otherwise, for each of the draw's editions, the pool draws a winner (§4), pushes a
   `Pick{owner, expiresAt: now + PICK_WINDOW}`, increments `livePickCount`, and emits `PickWon`.
   `latestPickExpiry` is bumped forward if this draw's expiry is the new latest one seen — this
   is the sweep gate described in §7. `DrawResolved` fires with the edition count, the eligible
   ticket count, and the seed hash used.

`resolveStatus()` is a pure keeper-facing view exposing `(pending, ready, expired, hasEligible)`
without mutating anything, so a keeper can decide whether calling `resolveDraw()` right now would
do useful work before spending gas on it.

## 6. Randomness honesty

Base is a single-sequencer L2 today. Every blockhash `resolveDraw()` ever reads — including the
`revealBlock` hash this draw seeds from — is produced by that sequencer. `resolveDraw()` commits
to a *future* block before anyone (including the resolver) can see its hash, and once that
block's hash is read, the seed for every pick in the draw is fixed; the caller of `resolveDraw()`
has no ability to grind outcomes by choosing when to call it, because nothing about the call
itself influences `h`.

That defeats grinding by an ordinary caller. It does **not** defeat the sequencer. The sequencer
controls which blockhash actually gets produced at `revealBlock`, and it can bias or simply
withhold block production — including declining to include any `resolveDraw()` transaction until
the reveal hash ages out of the 256-block window — to force a re-arm on a draw whose outcome it
doesn't like, and it can do this repeatedly. Our code treats that exactly like ordinary reveal
staleness (§5, step 2): a silent, automatic re-arm, not a detected attack. There is no on-chain
signal that distinguishes "the sequencer stalled to bias this draw" from "nobody happened to call
`resolveDraw()` in time."

The reason this is an acceptable trust assumption for this deployment, not a gap we're hiding,
is that the prize at stake is tiny. `YieldCollectorModuleV2`'s hard ceilings cap collection at
`HARD_MAX_EDITIONS = 5` editions and `HARD_MAX_AMOUNT = 0.026 ETH` of mint spend per rolling
24-hour window — so the entire economic value that could possibly be biased by manipulating a
single draw is bounded well under 0.026 ETH of BasePaint editions per day, system-wide. That is
far below any plausible cost to a sequencer operator of deliberately manipulating block
production or censoring transactions to bias the outcome of a small art giveaway.

`_deriveSeed(h, nonce)` exists specifically as the single seam this trust assumption routes
through. It is presently `keccak256(abi.encode(h, nonce))` — a plain re-hash of the committed
blockhash — but every other piece of draw-resolution logic (the activation sweep, the pick
struct, the winner-index computation, the re-arm path) is written against `_deriveSeed`'s output,
not against `h` directly, so a future upgrade to VRF or an oracle-derived seed is a change to
this one internal function and nothing else.

## 7. `YieldCollectorModuleV2` — what changed from v1

`YieldCollectorModule` (v1) is already deployed and immutable, so v2 is a new file rather than an
upgrade; the review path is a literal `diff src/YieldCollectorModule.sol
src/YieldCollectorModuleV2.sol`. The intended diffs are exactly these five:

1. **Constructor target: `pool` instead of `pass`.** `authorizeModule`'s cross-check now
   verifies `candidate.pool() == address(this)` (the pool checks this on itself) and the
   module's own constructor verifies `IForeverTicketPool(pool_).smartVault() == smartVault_`.
2. **Collection quote gate: `liveTicketCount() == 0` instead of `holder == 0`, plus a new
   `pool.resolveStatus().pending` gate.** v1 refuses to quote while the pass is unowned; v2
   refuses to quote while there are zero live tickets (nobody to win a draw), and additionally
   refuses to quote while a draw is already pending resolution — keeping the "at most one
   `PendingDraw`" invariant true from the module side as well as the pool side.
3. **`prepareCollectionDelivery` → `prepareDrawDeposit`, mint recipient repointed to the pool.**
   Same shape (arm an exact `(day, amount)` expectation immediately before minting), different
   name and a different `address(pool)` as `basePaintRewards.mintLatest`'s recipient instead of
   `address(pass)`.
4. **`attemptCurrentOwnerDelivery` and its `delivered` flag are deleted.** v1 tries a best-effort
   direct airdrop to the current pass owner before falling back to pass-attached backlog; v2 has
   no individual "current owner" concept to deliver to — every mint always banks straight into
   the shared vault, so that whole code path (and its try/catch, and the flag that records
   whether it succeeded) simply doesn't exist in v2.
5. **`experimentEnded` source: `pool.experimentEnded()` instead of `pass.experimentEnded()`.**

Everything else is byte-identical: `principalFloor` accounting, the hard ceilings
(`HARD_MAX_AMOUNT = 0.026 ETH`, `HARD_MAX_EDITIONS = 5` per rolling 24h), the pause guardian's
unilateral pause-only power, `_pullWeth`, `_recordSpend`'s rolling-window bookkeeping, and
residual WETH/ETH return. `quoteCollection()` / `collectBasePaints()`'s signatures are unchanged,
so the keeper's existing collect path is reusable simply by repointing `MODULE_ADDRESS` at the
v2 module.

## 8. Ops runbook

Deployment order (mirrors v1's staged pattern — pause first, unpause last):

1. **Deploy the pool.** `DeployV2.s.sol`'s `DeployPoolV2` (env: `SMART_VAULT`). Constructs
   `ForeverTicketPool` at the beta defaults (`ticketPrice = 0.0026 ETH`, `maxTickets = 100`);
   `smartVault` etc. are cross-checked to be non-zero, deployed contracts, and the Aave
   aWETH/pool pairing is verified against `MainnetAddresses`.
2. **Deploy the module.** `DeployModuleV2` (env: `SMART_VAULT`, `POOL`, `PAUSE_GUARDIAN`).
   Constructs `YieldCollectorModuleV2` pointed at that pool; the constructor itself reverts
   `PoolMismatch` if the pool's `smartVault()` doesn't match.
3. **`pool.authorizeModule(moduleV2)`**, SmartVault-only, one-shot (`ModuleAlreadyAuthorized`
   on a second call). Cross-checks `module.pool() == pool` and `module.smartVault() ==
   smartVault` before consuming the authorization slot — same one-shot cross-check pattern as
   v1.
4. **`pool.fundRoundingReserve{value: 1 gwei}()`**, SmartVault-only, exactly once (§3).
5. **`smartVault.enableModule(moduleV2)`.**
6. **Pause (and, once confidence is established, disable) the v1 module.** Both v1's
   `YieldCollectorModule` and v2's `YieldCollectorModuleV2` read the same SmartVault's
   `founderYield()` off the same `principalFloor`-tracked Aave position. Running both enabled
   and unpaused simultaneously means both modules are racing to spend the same measured excess
   yield — that's not a safety violation on either module individually (each independently
   respects its own floor and rolling caps), but it is not the intended operating mode. Only one
   module should be actively collecting at a time.
7. **Optional: seed the pot with `pool.donateArt(day, amount)`.** SmartVault-only. Before this
   call can succeed, **the SmartVault must call `setApprovalForAll(pool, true)` directly on the
   BasePaint 1155 contract** (a call the SmartVault makes on BasePaint itself, not something
   proposed through either module) — `donateArt` pulls via
   `basePaint.safeTransferFrom(smartVault, pool, day, amount, "")`, which reverts without that
   approval. Donated inventory mints zero picks (§1).
8. **`module.setOperationalLimits(maxAmount, maxEditions)`**, bounded to the hard ceilings
   (`<= 0.026 ETH`, `<= 5`).
9. **`module.unpauseCollection()`.** Gated on `!pool.experimentEnded()`, any pending
   reactivation delay from a prior floor cut, the module being enabled at the SmartVault, and
   the floor being currently covered.

**Keeper.** `POOL_ADDRESS` is an optional env var (`keeper/src/index.ts`); when unset, keeper
behavior is byte-for-byte what it is today against v1. When set, after the existing v1-style
collect branch runs, the keeper additionally reads `pool.resolveStatus()` and, if `pending &&
(ready || expired) && (hasEligible || expired)`, simulates and sends `resolveDraw()` — at most
one resolve call per tick.

**Sweep-after-shutdown rules.** `endExperiment()` (SmartVault-only) is permanent: it stops new
ticket sales and blocks new `prepareDrawDeposit` calls, but deliberately leaves `rageQuit`,
`withdraw`, `resolveDraw`, and `claimCanvas` open — a draw that was already in flight when
shutdown happened still resolves normally, and any pick it produces still gets its full 14-day
window, exactly like a pick won before shutdown. Because of that, `sweepLeftoverArt(dayIds[])`
(SmartVault-only) has two gates. First, it reverts `DrawPending` while any `pendingDraw` is still
unresolved — that draw's editions are already banked into inventory but its picks have not been
minted, so sweeping would strip the art those winners are entitled to (an adversarial-review
finding, now closed). Second, once no draw is pending, it gates on
`block.timestamp > max(endedAt + PICK_WINDOW, latestPickExpiry)`, where `latestPickExpiry` is
the expiry of the single latest-issued pick across every draw ever resolved (including ones
resolved after shutdown). Sweeping earlier than either gate could sweep away a canvas a still-live
or not-yet-minted pick is entitled to claim.

## 9. Cadence table

Editions minted per year is approximately:

```
editions/year ≈ (pool ticket principal + founder floor principal) × APY / 0.0026
```

(0.0026 ETH stands in for BasePaint's approximate per-edition open-mint price.) This is the same
shape as v1's yield-to-editions relationship (from v1's now-retired mechanism doc — see
`docs/DECISIONS.md`), extended to add the pool's own ticket principal as a second source of
yield-generating capital alongside the founder SmartVault's floor. The rows below hold the
founder floor at `10 ETH` — the same staged founder input v1's mainnet runbook used (also
retired — see `docs/DECISIONS.md`) — purely as an illustrative anchor, not a v2 commitment:

| Pool ticket principal | 1% APY | 2% APY | 4% APY |
|---:|---:|---:|---:|
| 0.26 ETH (beta default: 100 × 0.0026) | ~39 editions/yr | ~79 editions/yr | ~158 editions/yr |
| 2.6 ETH (100 × 0.026, or 1000 × 0.0026) | ~48 editions/yr | ~97 editions/yr | ~194 editions/yr |
| 26 ETH (1000 × 0.026, hard-cap ceiling) | ~138 editions/yr | ~277 editions/yr | ~554 editions/yr |

(Each row assumes a fixed 10 ETH founder floor is added to the pool principal before applying
APY; e.g. the 2.6 ETH row is `(2.6 + 10) × APY / 0.0026`.)

**The founder seed dominates at beta scale.** At the beta-default 0.26 ETH of pool principal,
the founder's assumed 10 ETH floor is ~97% of the total yield-generating capital — ticket sales
barely move the cadence needle until the pool approaches or exceeds the founder floor's own
size. This is expected and fine for a cold start, but it means **donations (§1, §8) are the
practical lever for making the vault feel alive in the first weeks**, rather than waiting for
either yield or ticket sales alone to compound.

All rows above stay well under the module's `HARD_MAX_EDITIONS = 5`/day ceiling (1825/yr) and
`HARD_MAX_AMOUNT = 0.026 ETH`/day spend ceiling; at these principal sizes the yield-paced cadence
is the binding constraint, not the module's own safety caps.

## 10. Invariants

These are the eight invariants asserted by `test/ForeverTicketPoolInvariant.t.sol`'s handler-driven
fuzz suite (wired against the real `ForeverTicketPool` and real `YieldCollectorModuleV2`, not a
stand-in harness):

1. **Solvency.** `isSolvent()` holds, and more strictly,
   `aWeth.balanceOf(pool) >= totalTicketPrincipal + totalClaimablePrincipal + roundingReserveFloor`.
2. **Ticket cap.** `liveTicketCount() <= maxTickets <= MAX_TICKETS` at all times.
3. **Principal sum.** The sum of every live ticket's recorded `principal`, recomputed from
   scratch by walking `liveTicketIds`, exactly equals `totalTicketPrincipal`.
4. **Partition consistency.** `activatedCount <= liveTicketCount()`, and for every live ticket,
   `ticketSlot[id] == (its index in liveTicketIds) + 1` — the slot round-trip never drifts.
5. **Inventory conservation.** For every day the handler has ever observed being banked,
   `totalInventory == Σ inventory[day] == BasePaint's actual 1155 balance held by the pool` for
   those days.
6. **Pick guarantee.** `totalInventory` is always `>=` the count of picks that are neither spent
   nor expired — i.e. the vault can always, in principle, cover every pick that could still be
   claimed.
7. **Spent picks are monotone.** The on-chain count of `pickSpent[i] == true` exactly equals the
   handler's independently tracked count of successful claims — a spent pick can never be
   claimed a second time, and nothing ever un-spends one.
8. **Module bounds and founder floor.** `spentLast24Hours()`'s amount and edition counts never
   exceed `HARD_MAX_AMOUNT` / `HARD_MAX_EDITIONS`, and the SmartVault's aWETH balance never dips
   below the module's `principalFloor`.
