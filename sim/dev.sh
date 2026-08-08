#!/usr/bin/env bash
# Starts an Anvil fork of Base mainnet and runs sim/dev.mjs against it, which deploys + seeds the
# v2 lottery pool and then holds the fork open for local app development. Ctrl-C tears both down.
# See sim/README.md and DELIVERABLE 1 in the v2 dev-environment spec.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PORT=8546
RPC_URL="${BASE_RPC_URL:-https://mainnet.base.org}"
ANVIL_LOG="$(mktemp -t basepaint-dev-anvil.XXXXXX)"
ANVIL_PID=""

cleanup() {
  if [[ -n "$ANVIL_PID" ]] && kill -0 "$ANVIL_PID" 2>/dev/null; then
    echo "[dev] stopping anvil (pid ${ANVIL_PID})..."
    kill "$ANVIL_PID" 2>/dev/null
    wait "$ANVIL_PID" 2>/dev/null
  fi
  rm -f "$ANVIL_LOG"
}
trap cleanup EXIT INT TERM

echo "[dev] forking Base mainnet via ${RPC_URL} ..."
anvil --fork-url "$RPC_URL" --port "$PORT" --silent > "$ANVIL_LOG" 2>&1 &
ANVIL_PID=$!

READY=0
for _ in $(seq 1 90); do
  if ! kill -0 "$ANVIL_PID" 2>/dev/null; then
    break
  fi
  if curl -s -o /dev/null -w '%{http_code}' -X POST \
      -H "Content-Type: application/json" \
      --data '{"jsonrpc":"2.0","method":"eth_chainId","params":[],"id":1}' \
      "http://127.0.0.1:${PORT}" 2>/dev/null | grep -q '^200$'; then
    READY=1
    break
  fi
  sleep 1
done

if [[ "$READY" -ne 1 ]]; then
  echo "" >&2
  echo "[dev] ERROR: the Anvil fork never became ready." >&2
  echo "----- anvil output -----" >&2
  cat "$ANVIL_LOG" >&2
  echo "-------------------------" >&2
  echo "" >&2
  echo "This usually means the public RPC (${RPC_URL}) rate-limited or refused the fork." >&2
  echo "Set BASE_RPC_URL to a private Base RPC endpoint and retry, e.g.:" >&2
  echo "  BASE_RPC_URL=https://your-rpc-provider.example/xxxx bash sim/dev.sh" >&2
  exit 1
fi

echo "[dev] anvil ready on port ${PORT} (pid ${ANVIL_PID})"

set +e
node "$SCRIPT_DIR/dev.mjs"
DRIVER_EXIT=$?
set -e

exit "$DRIVER_EXIT"
