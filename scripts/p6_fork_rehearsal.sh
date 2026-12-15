#!/usr/bin/env bash
# P6 fork-rehearsal orchestrator — agent-13, 15 Dec 2026. GATE: run ONLY after owner approval.
# Does NOT touch mainnet: anvil forks Base locally; every tx lands in a throwaway local chain.
# Usage: bash scripts/p6_fork_rehearsal.sh [--fork-block N] [--keep-anvil]
set -euo pipefail
ROOT=/home/z/my-project
BINDIR=$ROOT/scripts/.foundry-bin
FORK_RPC=${FORK_RPC:-https://base-rpc.publicnode.com}
FORK_BLOCK=${FORK_BLOCK:-0}   # 0 = fork at latest (no --fork-block-number passed)
BLOCK_ARG=""; [ "$FORK_BLOCK" != "0" ] && BLOCK_ARG="--fork-block-number $FORK_BLOCK"
mkdir -p "$BINDIR"

# 1) anvil binary (direct file download + extract — no pipe-to-shell). Foundry asset naming
# since ~v1.10: foundry_v<tag>_<os>_<arch>.tar.gz; resolved via the releases/latest redirect.
if [ ! -x "$BINDIR/anvil" ]; then
  TAG=$(curl -fsSI https://github.com/foundry-rs/foundry/releases/latest | grep -i '^location' | sed 's#.*/tag/##' | tr -d '\r\n')
  [ -n "$TAG" ] || { echo "cannot resolve foundry tag"; exit 1; }
  echo "foundry release: $TAG"
  curl -fL -o "$BINDIR/foundry.tar.gz" "https://github.com/foundry-rs/foundry/releases/download/$TAG/foundry_${TAG}_linux_amd64.tar.gz"
  tar xzf "$BINDIR/foundry.tar.gz" -C "$BINDIR" anvil
  chmod +x "$BINDIR/anvil"
fi
"$BINDIR/anvil" --version

# 2) start forked anvil
LOG=/tmp/p6-anvil.log
"$BINDIR/anvil" --fork-url "$FORK_RPC" $BLOCK_ARG --port 8545 --silent > "$LOG" 2>&1 &
ANVIL_PID=$!
trap '[ -n "${ANVIL_PID:-}" ] && kill $ANVIL_PID 2>/dev/null || true' EXIT
for i in $(seq 1 30); do
  curl -s -o /dev/null http://127.0.0.1:8545 && break; sleep 1
done
echo "anvil fork ready (pid $ANVIL_PID, rpc $FORK_RPC block $FORK_BLOCK)"

# 3) rehearsal driver (writes mirror/aave-guard/p6-fork-rehearsal-result.json)
node "$ROOT/scripts/p6_fork_rehearsal.mjs"
RC=$?

echo "driver exit=$RC (rehearsal result JSON written)"
[ "${1:-}" = "--keep-anvil" ] || kill $ANVIL_PID 2>/dev/null || true
exit $RC
