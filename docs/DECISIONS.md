# Decision record

Settled decisions. A fresh agent (or contributor) should treat everything here as decided —
re-opening one of these requires new facts (materially higher stakes, a new attack, a changed
dependency), not re-derivation. Format: what was decided, why, and where it lives in code.

## Provenance and audit status

- **Provenance.** This system evolved from a private Harberger-tax experiment (a single
  yield-funded collector pass with a takeover price game). That design is retired; its history
  lives in the private repo `basepaint-harberger-tax`. This public repo starts fresh — there is
  no v1 code here, and stray references to "v1" in `docs/SPEC.md` are
  historical context, not pointers to anything in this tree.
- **External audit, 2026-08-08.** Both contracts were externally audited:
  <https://gist.github.com/w1nt3r-eth/ec8c7ad46ad740d65e4a308219166065>. **All findings are
  remediated** in the current tree. Notable remediations wired into the code:
  - Budget/spend sourcing: `collectBasePaints` caps liquid-WETH spending at the credited-ledger
    amount, so parked vault WETH is never spendable absent an external drain of
    already-attributed vault WETH (see `docs/ARCHITECTURE.md`, "budget/spend sourcing rule" for
    the full caveat).
  - M7: `script/VerifyV2.s.sol` post-deploy readback verifier.
  - `rageQuit` frozen while a draw is pending (post-reveal winner re-rolling).
  - `buyTickets` reverts `ReserveNotFunded` until the rounding reserve exists.
  - `sweepLeftoverArt` reverts `DrawPending` while an unresolved draw's editions are banked.
- **Audit history — job #580, 2026-08-08.** Follow-up AI audit covering both contracts:
  <https://leftclaw.services/result/580.html>. 1 Medium, 5 Low, 9 Info. The Medium (M-01,
  escrow-yield stranding via permissionless `harvestEscrowYield`) had already surfaced as a minor
  nit in a prior internal review and was deprioritized at the time — recorded here honestly
  rather than presented as newly discovered. Fix is in progress (code, not this doc); commit
  TODO: `<fill in on merge>`. Of the five Lows, four (L-01 through L-04, addressed below) found
  the accepted-risk *decisions* still stand but the stated *reasoning* was quantitatively wrong;
  corrected in place below. None of the four is being reversed.
- **Pre-deposit gate.** Before any real principal is deposited: an independent human audit of
  the final commit. Code being "done" is not the gate; the human sign-off is.

## Design philosophy: simple bounded ceilings

The safety model is **small immutable ceilings, not defensive edge-case machinery**:
`MAX_TICKETS = 1000`, `MAX_TICKET_PRICE = 0.026 ether`, `HARD_MAX_AMOUNT = 0.026 ether`/24h,
`HARD_MAX_EDITIONS = 5`/24h, `MAX_DRAW_EDITIONS = 10` per delivery, `MAX_DRAW_REARMS = 3`. The
total value at risk is deliberately capped low enough that whole attack classes stop being
worth defending against in code. Proposals that add hardening for hypothetical production
scale (upgradeability, governance, oracle plumbing, chunked/resumable operations, attestation
frameworks) **will be declined** unless they address a concrete beta risk. Example already on
record: a resumable multi-transaction activation sweep was scoped and deliberately not built —
a full 1000-ticket sweep fits in one Base block.

## Accepted tradeoffs (capped beta)

- **Blockhash randomness (corrected 2026-08-08, audit 580 L-03).** Draws seed from a
  commit-to-future blockhash (`REVEAL_DELAY = 10`): `resolveDraw` reads
  `blockhash(draw.revealBlock)`, the block the sequencer itself produces. This defeats grinding
  by ordinary callers but not by Base's single sequencer, and the attack is cheaper and less
  bounded than previously stated here:
  - **Attack shape.** The sequencer does not need to withhold blocks or force re-arms — it can
    grind the *contents* of the one block it already produces at `revealBlock` (transaction
    inclusion/ordering), at near-zero marginal cost, until
    `keccak(_deriveSeed(h, nonce), e) % activatedCount` lands on a ticket it controls, then
    publish that block once. `MAX_DRAW_REARMS = 3` bounds *re-arm* grinding (forced staleness
    across multiple reveal blocks); it does **not** bound a single-block content grind, which
    needs zero re-arms.
  - **Biasable value.** Not "≤0.026 ETH/day system-wide." `claimCanvas` redeems a pick against
    *any* banked `inventory[day]`, not just the day the draw minted — and `donateArt` lets the
    founder-gated SmartVault bank premium canvases with zero picks minted against them. Realized
    value from winning a draw is therefore `(editions in that draw, ≤ MAX_DRAW_EDITIONS = 10) ×
    (max per-canvas value in the pool's cumulative inventory at claim time)`, which grows with
    donations and stranded/expired-pick inventory — it is not pinned to daily mint spend.
  - **Actor stays the same.** The attacker is still specifically the trusted Base sequencer
    grinding a block it produces; no ordinary caller can grind a block it doesn't produce.
    Accepted for the beta on that basis — a colluding sequencer is a much larger trust
    assumption than this contract, and cumulative inventory value stays small at beta scale.
    **If stakes or cumulative inventory value rise, the upgrade seam is
    `_deriveSeed(h, nonce)` in `ForeverTicketPool.sol`** — every piece of draw logic consumes
    its output, so a VRF/oracle seed is a change to that one internal function.
- **Open ticket supply / whale cornering (corrected 2026-08-08, audit 580 L-01).** Nothing stops
  one buyer holding most tickets and most draw odds, and at beta defaults this is cheap, not
  merely "bounded." `DEFAULT_MAX_TICKETS = 100` × `DEFAULT_TICKET_PRICE = 0.0026 ether` means one
  address can buy the *entire* cap for **0.26 ETH** (plus gas); further buys from anyone else
  revert `TicketCapExceeded`. That principal is fully refundable via `rageQuit` + `withdraw` at
  any time a draw isn't pending. Until the attacker exits, they win 100% of draws and every other
  address is locked out of the pool entirely — that lockout, not the 0.26 ETH outlay, is the
  actual cost being accepted. `MAX_TICKETS × MAX_TICKET_PRICE = 26 ETH` (theoretical max at the
  hard ceilings) is a bound on concurrently-live protocol *principal exposure*, not a statement
  about how expensive cornering the draw is — see the custody-ceiling correction below for a
  related distinction. Accepted for a capped beta with a known, trusted-enough ticket base; no
  per-address caps will be added. Odds remain proportional to ticket count within a price cohort
  (see the flat-price correction below for the cross-cohort caveat).
- **Custody ceiling is not `MAX_TICKETS × MAX_TICKET_PRICE` (corrected 2026-08-08, audit 580
  L-02).** `26 ETH` bounds concurrently-*live* ticket principal (`totalTicketPrincipal`) only —
  it is not a ceiling on custodied funds. `rageQuit` credits `claimablePrincipal` and moves
  principal from `totalTicketPrincipal` to `totalClaimablePrincipal` *without* calling
  `aavePool.withdraw`, and frees the vacated ticket slot immediately (`liveTicketIds` shrinks).
  Aave is only actually unwound inside `withdraw()`. So a repeated buy-to-cap →
  `rageQuit`-without-`withdraw` → buy-to-cap-again cycle grows
  `totalTicketPrincipal + totalClaimablePrincipal` — and the aWETH the pool must hold to stay
  solvent — past 26 ETH indefinitely; each cycle's un-withdrawn principal stacks on the last.
  This is not a fund-loss bug: every wei stays 1:1 refundable, and `_assertSolvent()`
  (`aWeth.balanceOf(this) >= totalTicketPrincipal + totalClaimablePrincipal`) re-checks after
  every mutator, so the contract cannot become under-collateralized by this path. The correction
  is narrative, not remedial: the true blast radius of any future solvency bug is the actual
  custodied total at the time, which is unbounded by the 26 ETH figure, not the figure itself.
- **No per-address caps: "odds ∝ principal" holds only within a single price cohort (corrected
  2026-08-08, audit 580 L-04).** The whale-cornering acceptance above leaned on "odds are
  proportional to refundable principal at a flat price," but the price isn't always flat across
  a holder's lifetime: `setTicketConfig` explicitly permits *raising* `ticketPrice` for a new
  cohort (only cuts are forbidden while tickets are live — see "No price cuts" below), and
  `resolveDraw`'s winner selection (`keccak(...) % activatedCount`) is uniform over ticket
  *count*, not principal. So 0.13 ETH buys 50 tickets at the default 0.0026 ETH price but only 5
  tickets after a raise to the 0.026 ETH ceiling — a 10× odds-per-ETH disparity between two
  cohorts holding identical refundable principal. The justification holds only *within* a single
  unchanged-price cohort; it does not generalize across a price raise. Still accepted for the
  beta — no per-address caps will be added — but the un-taken alternative (weight winner
  selection by ticket principal rather than ticket count, removing the cross-cohort disparity
  outright) is a known, deliberately-not-built option, not an oversight.
- **Sequencer/keeper liveness.** A stalled draw re-arms (or skips after 3 re-arms) rather than
  bricking; `resolveDraw` is permissionless so no holder depends on the keeper to exit.

## Declined: full keeper attestation suite

A production-grade keeper attestation/telemetry suite was considered and declined. The cheap
subset that **is** implemented (`keeper/src/index.ts`): startup chain-id assertion against Base,
a gas-fee ceiling (`KEEPER_MAX_GAS_GWEI`), and RPC-URL redaction in logged errors. Also
deliberate: hard balance ceiling on the keeper EOA (overfunded = refuse to run) and no
nonce-replacement automation.

## Mechanism decisions carried from the spec

Recorded in `docs/SPEC.md`; do not re-open:

- **No lottery-protocol import (e.g. PoolTogether v5).** PoolTogether v5 was evaluated and
  rejected because it provides no seam for day-specific mints — the design needs yield spent on
  *that day's* BasePaint canvas at daily cadence, which PT's prize-vault abstraction doesn't
  expose; a purpose-built pool was simpler than bending PT around it. The pool is a
  purpose-built ~750-line contract rather than an integration with an existing prize-savings
  protocol, and the zero-dependency build is a feature (vendored interfaces, `forge build` on a
  fresh clone with no `forge install`).
- **Exact payment only.** `buyTickets` requires `msg.value == count * ticketPrice`; no
  overpayment-credit path. Removes the front-run-skim class that only exists when a price can
  move between quote and execution; with a flat price, a changed price is a clean revert.
- **No price cuts while tickets are live** (`setTicketConfig`): cutting would sell newcomers
  the same odds for less principal. Raise freely; cut only between cohorts.
- **Uniform winner selection** via independent `keccak % activatedCount` per edition. A
  walk-forward-from-seed scheme was rejected: with 1000 tickets and up to 5 picks it can bias
  win probability by ~90× based on array position.
- **24-hour eligibility delay** (`ELIGIBILITY_DELAY`): a ticket must predate the draw's
  *creation* by a day, killing the buy-win-ragequit free-roll.
- **Donations are founder-gated** (`donateArt`, SmartVault-only). Permissionless donation was
  rejected: it would let anyone mint junk inventory that dilutes winners' pick value. Donations
  mint zero picks, ever.
- **Skipped draws are terminal.** No requeue machinery; the banked editions simply remain
  claimable surplus inventory.
- **Yield-paced cadence is the only pacing lever.** Mint rate = draw rate; there is
  deliberately no independent draw schedule.
- **Picks are claims on the shared vault, not on specific editions** — first-come-first-served
  against all banked inventory, 14 days, then expiry compounds the pot.

## Notes: known spec/code divergences (code wins)

`docs/SPEC.md` predates final remediations; where it disagrees with `src/`,
the code is normative:

- Spec §8 says the keeper resolves when `pending && (ready || expired) && (hasEligible ||
  expired)`. The keeper deliberately drops the `hasEligible` gate (`keeper/src/index.ts`,
  `maybeResolveDraw`): a no-eligible draw must still be resolved so it skips — otherwise the
  pending draw latches and, with `rageQuit` frozen, freezes every holder's principal.
- Spec §5 describes unbounded re-arming ("resolution can never permanently brick") and a
  three-field `PendingDraw`. Code adds `reArms` and `MAX_DRAW_REARMS = 3`: the fourth stale
  reveal resolves as `DrawSkipped`, with editions kept as inventory.
- The spec's v1 cross-references (`../README.md#documentation-precedence`,
  `06_PASS_MECHANISM.md`, `09_BASE_MAINNET_RUNBOOK.md`, tag `v1.0.0`, spec §8 step 6 "disable
  the v1 module") point at documents/code that do not exist in this repo — historical context
  only. Operationally, step 6 generalizes to: verify by hand that no *other* module is enabled
  on the SmartVault (see `docs/OPERATIONS.md`).
- Spec/README "unaudited" language predates the 2026-08-08 external audit above.
