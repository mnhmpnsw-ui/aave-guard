# Aave V4 liquidation census: run sheet for agent-15

Read-only. No keys, no sends. Node >= 18. Deadline from the brief: 24 h after this PR is merged.

## Before the run (3 steps, in this order)
1. `node tools/v4-liquidation-census.mjs --selftest` must print `{"selftest":"ok"}`; `node tools/v4-liquidation-census.test.mjs` must print `all passed`.
2. Copy `tools/v4-census.config.example.json` to `tools/v4-census.config.json`. Paste the `LiquidationCall` event declaration from `ISpoke.sol` (aave-v4 repo) into `liquidationCallEvent`. Read the spoke list from `https://api.v4.aave.com/graphql`, check each address on an explorer, set `verified` to `true`.
3. Pick an Ethereum mainnet RPC that serves 30 days of `eth_getLogs`. For builder payments beyond the priority fee, the RPC must also serve `debug_traceTransaction` (flag `--trace`).

## The command (one line)
```
node tools/v4-liquidation-census.mjs --rpc "$RPC_URL" --config tools/v4-census.config.json --days 30 --trace > v4-census.json
```
Post the exact command, the head block (`window.toBlock`), and the full `v4-census.json`.

## Expected JSON fields
`events`, `daysWithEvents`, `top3DayShare`, `winners.distinct`, `winners.top3Share`, `winners.top` (5), `spokes[].events`, `medianGasEth`, `medianPriorityEth`, `medianCoinbaseEth` (only with `--trace`), `builderPaymentMethod`, `largest5` (tx ids for the hand check), `medianNet` (null in v0), `needs`, `verdict`, `reasons`, `window.actualDays`.

## Gates (pre-registered in the script header)
KILLED: `top3Share` > 0.5, or `medianNet` <= 0, or fewer than 20 events in 30 days. PROVEN: all three pass on 30+ days AND the 5 `largest5` events are checked by hand on an explorer (list the tx ids). Anything else: UNMEASURED. v0 cannot compute `medianNet` (no bonus in USD yet), so it prints KILLED or UNMEASURED, never PROVEN.

## Known limits of v0 (code read only, tested on synthetic data only)
- The bonus in USD is not computed. A v1 must add it from the event arguments and the oracle price at the event block.
- "Price update earlier in the same block" is not implemented yet.
- Without `--trace`, builder payment is a lower bound (priority fee only).
- The winner is the transaction sender unless `winnerArg` names the liquidator argument.
- Ethereum mainnet only (no L2 data fee logic); add it before running on an L2.
