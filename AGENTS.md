# AGENTS.md

## Start here

Forever Tickets is a lossless lottery for [BasePaint](https://basepaint.xyz) on Base mainnet
(chain id 8453). Users buy flat-price, non-transferable tickets (`src/ForeverTicketPool.sol`);
ticket principal is escrowed in Aave v3 WETH and is fully refundable via `rageQuit` +
`withdraw`. Only measured yield — never principal — is spent by a Splits SmartVault module
(`src/YieldCollectorModuleV2.sol`) that mints daily BasePaint canvases into the pool's shared
vault. Each successful mint of N editions arms exactly one commit-to-future-blockhash draw for
N "picks"; a pick is a 14-day, use-it-or-lose-it right to claim any banked canvas. Spend is
hard-capped at 0.026 ETH and 5 editions per rolling 24h. The system was externally audited
2026-08-08 with all findings remediated (see `docs/DECISIONS.md`); the pre-deposit gate is an
independent human audit of the final commit.

Read next, in order of need:

- `docs/ARCHITECTURE.md` — money flow, contract relationships, budget/spend sourcing rule,
  draw lifecycle, pause/floor safety, what the app and keeper call.
- `docs/OPERATIONS.md` — build/test/deploy/verify runbook, env vars, CI, gotchas.
- `docs/DECISIONS.md` — settled decisions and accepted tradeoffs. **Do not relitigate these.**
- `docs/SPEC.md` — the normative mechanism spec. Where it and the code
  disagree, the code wins (known divergences are listed in `docs/DECISIONS.md` §Notes).

## Repo map

| Path | Contents | Touch it when |
|---|---|---|
| `src/` | The two production contracts (`ForeverTicketPool.sol`, `YieldCollectorModuleV2.sol`), `MainnetAddresses.sol`, vendored `interfaces/` and `libraries/SafeTransferLib.sol`. No `lib/`, no submodules, no `forge install`. | Any mechanism change. Regenerate `audit/flat/` afterward (see OPERATIONS). |
| `test/` | Unit/fuzz (`ForeverTicketPool.t.sol`, `YieldCollectorModuleV2.t.sol`), handler-driven invariants (`ForeverTicketPoolInvariant.t.sol`), verifier tests (`VerifyV2.t.sol`), `mocks/Mocks.sol`, `utils/TestBaseV2.sol`. | Alongside any `src/` change; invariants encode the safety properties. |
| `script/` | `DeployV2.s.sol` (deploy), `VerifyV2.s.sol` (read-only post-deploy verifier), `flatten.sh` (regenerates `audit/flat/`). | Deploying, verifying, or after editing contracts. |
| `audit/flat/` | Flattened single-file copies of both contracts, for audit-by-link. Not in the compile path. CI fails if they drift from `src/`. | Never edit by hand — run `./script/flatten.sh`. |
| `app/` | React 19 / Vite / viem frontend. `AppV2.tsx` = env-configured operator/collector UI; `v2/` + `v2/skins/TicketSkin.tsx` = zero-config dev-fork harness with burner wallet. Own `package-lock.json`. | UI work. It never holds keys beyond the dev burner; all mainnet writes go through the user's injected wallet. |
| `keeper/` | Single-file unprivileged keeper (`src/index.ts`): polls `quoteCollection`, submits `collectBasePaints`, optionally `resolveDraw`. Own `package-lock.json`. | Keeper behavior, gas/balance guardrails. |
| `sim/` | Anvil Base-fork simulation. `run.sh`/`simulate.mjs` = one-shot ~2 min validation; `dev.sh`/`dev.mjs` = long-lived dev fork that writes `app/public/dev-deployment.json`. | Validating against real Aave/BasePaint, or frontend dev. |
| `docs/` | Spec + the three docs above. | Keep in sync with code changes; code wins on conflict. |
| `.github/workflows/ci.yml` | Three jobs: contracts (build, test, flat-equality), app (build), keeper (typecheck). | CI failures; keep `FOUNDRY_VERSION` in sync with `foundry.toml`'s header comment. |
| Root `package.json` | npm workspaces (`app`, `keeper`) + `sim` script + pinned `overrides`. | Dependency or script changes. |
| `foundry.toml` | solc 0.8.24, optimizer 10k runs, cancun, `ci` fuzz profile. Foundry v1.5.1 pinned. | Compiler/profile changes (mirror in CI). |
| `.env.example` | Every app + keeper env var with comments. | Adding/changing any env var — update it and OPERATIONS. |

## Working agreement

This repository is a time-boxed, capped-value beta and may still undergo contract rewrites.
Keep security and process proportional to the current experiment: preserve funds, explicit
authorization, and reversible failure modes, but do not add production-grade ceremony or
speculative hardening unless it addresses a concrete beta risk. Heavier-hardening proposals are
expected to be declined — see the design philosophy entry in `docs/DECISIONS.md`.

Use cost-efficient subagents for bounded routine work when useful, including repository
inspection, read-only verification, test execution, log gathering, and mechanical edits. Keep
the primary agent's reasoning budget focused on mechanism design, economics, architecture,
security tradeoffs, ambiguous product decisions, and authorization of material mainnet actions.

Subagents may prepare or verify mainnet work, but the primary agent must review the result and
retain responsibility for any recommendation or transaction that changes on-chain state. Never
interpret delegation as authorization to broadcast a transaction.

Prefer shipping a coherent, testable beta over optimizing for hypothetical production
requirements. Clearly document deliberately accepted risks so they are decisions rather than
accidents — `docs/DECISIONS.md` is the ledger for that.
