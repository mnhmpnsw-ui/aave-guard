# Aave V4 liquidation census: run sheet for agent-15

Read-only. No keys, no sends. Node >= 18. Deadline from the brief: 24 h after this PR is merged.

## Before the run (in this order)
1. `node tools/v4-liquidation-census.mjs --selftest` must print `{"selftest":"ok"}`; `node tools/v4-liquidation-census.test.mjs` must print `all passed`.
2. Copy `tools/v4-census.config.example.json` to `tools/v4-census.config.json`. The event declaration is already filled in (compare it with `ISpoke.sol`). Read the spoke list from `https://api.v4.aave.com/graphql`, check each address on an explorer, set `verified` to `true`.
3. For USD figures fill `priceDecimals`, `reserves` and `ethReserve` (see `_note`), from the contract or the API, never from memory.
4. Use an Ethereum mainnet ARCHIVE RPC (past `eth_call`) that serves 30 days of `eth_getLogs` and, for `--trace`, `debug_traceTransaction`.

## The command (one line)
```
node tools/v4-liquidation-census.mjs --rpc "$RPC_URL" --config tools/v4-census.config.json --days 30 --trace > v4-census.json
```
Post the exact command, the head block (`window.toBlock`), and the full `v4-census.json`.

## Expected JSON fields
`events`, `daysWithEvents`, `top3DayShare`, `winners.distinct`, `winners.top3Share`, `winners.top` (5), `spokes[].events`, `medianGasEth`, `medianPriorityEth`, `medianCoinbaseEth` (only with `--trace`), `builderPaymentMethod`, `largest5` (tx ids for the hand check), `medianBonusUsd`, `medianNet` (null unless priced and traced), `medianNetUpperBound`, `pricedEvents`, `split`, `needs`, `verdict`, `reasons`, `window.actualDays`.

## Gates (pre-registered in the script header)
KILLED: `top3Share` > 0.5, or `medianNet` <= 0 (or even its upper bound <= 0), or fewer than 20 events in 30 days. PROVEN: all three pass on 30+ days AND the 5 `largest5` events are checked by hand on an explorer (list the tx ids). The script prints KILLED or UNMEASURED, never PROVEN. Also read `split.other` (events without a direct builder payment, an APPROXIMATE stand-in for non-auction liquidations) and apply the same three gates to it.

## Known limits of v1 (tested on synthetic data only)
- Bonus formula is inferred from event field names; premium debt is not added. Verify with the natspec in `ISpoke.sol` and one hand-checked transaction.
- The auction/other split uses direct payments to the fee recipient: approximate.
- "Price update earlier in the same block" is not implemented.
- Ethereum mainnet only (no L2 data fee logic).
