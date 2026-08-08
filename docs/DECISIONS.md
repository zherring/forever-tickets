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
  - Budget/spend sourcing: `collectBasePaints` caps liquid-WETH spending at
    `harvested + testPortion` so parked vault WETH is never consumed (see
    `docs/ARCHITECTURE.md`, "budget/spend sourcing rule").
  - M7: `script/VerifyV2.s.sol` post-deploy readback verifier.
  - `rageQuit` frozen while a draw is pending (post-reveal winner re-rolling).
  - `buyTickets` reverts `ReserveNotFunded` until the rounding reserve exists.
  - `sweepLeftoverArt` reverts `DrawPending` while an unresolved draw's editions are banked.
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

- **Blockhash randomness.** Draws seed from a commit-to-future blockhash
  (`REVEAL_DELAY = 10`). This defeats grinding by callers but not by Base's single sequencer,
  which could bias/withhold blocks to force re-arms. Accepted because the biasable prize is
  bounded under 0.026 ETH/day system-wide — far below any plausible cost of sequencer
  manipulation. `MAX_DRAW_REARMS = 3` additionally bounds re-roll grinding via forced
  staleness. **If stakes rise, the upgrade seam is `_deriveSeed(h, nonce)` in
  `ForeverTicketPool.sol`** — every piece of draw logic consumes its output, so a VRF/oracle
  seed is a change to that one internal function.
- **Open ticket supply / whale cornering.** Nothing stops one buyer holding most tickets and
  most draw odds. Accepted as economics, not a vulnerability: odds are proportional to
  refundable principal at a flat price, and exposure is bounded by
  `MAX_TICKETS × MAX_TICKET_PRICE = 26 ETH` (beta defaults: 100 × 0.0026 = 0.26 ETH). No
  per-address caps will be added.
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
