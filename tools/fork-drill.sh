#!/bin/sh
# fork-drill.sh — one command, full proof: spawns a Polygon fork (anvil), runs the live
# rehearsal of AaveGuard4.protect() against the DEPLOYED guard, and cleans up.
#
#   tools/fork-drill.sh [fork-rpc-url]
#
# Needs: node 22+, anvil (foundry) on PATH, one public RPC. Nothing else.
# The fork uses the live head; every run re-measures against current market state.
# Output is the drill log (stdout); tee it into reports/ for a committed record.
set -u
RPC="${1:-https://polygon-bor-rpc.publicnode.com}"
ANVIL_BIN="${ANVIL_BIN:-anvil}"

"$ANVIL_BIN" --fork-url "$RPC" --chain-id 137 --fork-retry-backoff 1 > "${TMPDIR:-/tmp}/anvil-drill.log" 2>&1 &
ANVIL_PID=$!
trap 'kill "$ANVIL_PID" 2>/dev/null' EXIT

i=0
while [ "$i" -lt 60 ]; do
  if curl -s -m 2 -X POST http://127.0.0.1:8545 -H 'Content-Type: application/json' \
       -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' | grep -q '"result"'; then
    break
  fi
  i=$((i + 1)); sleep 1
done
if [ "$i" -ge 60 ]; then echo "fork-drill: anvil never came up (see ${TMPDIR:-/tmp}/anvil-drill.log)"; exit 1; fi

node "$(dirname "$0")/fork-drill.mjs"
RC=$?
exit "$RC"
