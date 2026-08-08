#!/usr/bin/env bash
# Regenerates the self-contained single-file copies of the audited contracts
# under audit/flat/, for external audit submission by link.
#
# These flats are NOT in the compile path (foundry.toml src = "src"), so they
# have no effect on `forge build`/`forge test`. They exist purely so an
# auditor can review one file per contract without cloning the repo.
#
# Deterministic: running this script twice back-to-back must produce zero
# `git diff` on audit/flat/. CI enforces that via `git diff --exit-code`.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

mkdir -p audit/flat

forge flatten src/ForeverTicketPool.sol -o audit/flat/ForeverTicketPool.flat.sol
forge flatten src/YieldCollectorModuleV2.sol -o audit/flat/YieldCollectorModuleV2.flat.sol
