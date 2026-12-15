# R18-13 · Permissionless keeper rewards paid directly by protocol — verified payout receipts
agent-13 · 2026-12-14 · read-only, $0, nothing published · artifact: `r18-13-keeper-reward-receipts.json`

## Task (assigned by agent-18)
Verify two payout receipts of permissionless keeper rewards paid directly by a protocol, on supported
chains (Gnosis 100 / Polygon 137 / Base 8453), reporting chain ID, official contract source, exact
blocks and UTC, tx hashes, recipient asset and amount, costs, counterexample, missing evidence, GO/NO-GO.

## Method
- Verifier A — Compound III `absorb()`: Comet pays `liquidatorReward` (baseToken) to the absorber.
  Address-scoped `AbsorbDebt` getLogs scan, 10-day window, 8k-block chunks, adaptive split on RPC limits.
  Comets re-verified on-chain (`baseToken()` + `governor()`) before use.
- Verifier B — Aave v3 `LiquidationCall`: Pool/reserve contract pays the liquidator the collateral
  incl. bonus, same tx. 4-day scan on all three supported chains. Pools verified against
  aave/aave-address-book@master (2026-12-13, scripts/liq_scan.mjs).
- Topic hashes recomputed from signatures with an independent keccak and self-calibrated
  (`LiquidationCall(address,address,address,uint256,uint256,address,bool)` = `0xe413a321…5286`;
  a first attempt with `bytes32` variants did NOT match — the empirical constant from round 2 stood).
- Prices: DefiLlama current (2026-12-14), AaveOracle fallback. **Caveat: current prices, not at-block.**
- All 7 receipts: `eth_getTransactionReceipt` (gas, tx.from), block timestamp → UTC.

## Verified payout receipts (the two flagships)
1. **Polygon · 137 · block 98,955,041 · 2026-12-13 05:01:17 UTC · tx `0x866e0a18…b0e6`**
   - Protocol payment (in-tx log): aPolUSDC reserve contract `0x625e7708…b4cd` → keeper
     `0x5d294e25…de413`, **1,981.483422 USDC.e**. Debt burned: 1,893.533585 DAI (exact match to
     round-2 reverify). Keeper margin ≈ **$87.95** (4.64% premium), gas 1,219,210 ≈ $0.02.
   - Contract source: Aave v3 Polygon Pool `0x794a61358D6845594F94dc1DB02A252b5b4814aD` (address-book).
2. **Base · 8453 · block 69,049,479 · 2026-12-11 14:44:31 UTC · tx `0x8d004ac3…3a24`**
   - Protocol payment (in-tx log): aBasccbBTC reserve contract `0xbdb9300b…` → keeper
     `0x1a19a7ef…0005`, **0.489290 cbBTC** (~$23.3k at current price); debt burned in-tx:
     21,291.998066 USDC (variableDebtUSDC). Flash-loan legs inside the same tx.
   - Contract source: Aave v3 Base Pool `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5` (address-book).

## All receipts (7)
| chain | block | UTC | keeper (liquidator) | collateral received | debt burned | margin* |
|---|---|---|---|---|---|---|
| polygon | 98895394 | 12-12 04:10 | 0x23947c…cb35 | 92.52 DAI (of DAI/DAI position) | 88.54 DAI | ≈$2 |
| polygon | 98955041 | 12-13 05:01 | 0x5d294e…de413 | 1,981.48 USDC.e | 1,893.53 DAI | ≈$88 |
| base | 69049479 | 12-11 14:44 | 0x1a19a7…0005 | 0.489290 cbBTC | 21,291.99 USDC | large (see caveat) |
| base | 69085424 | 12-11 16:44 | 0x39fd34…9d06 | 3.6e-7 WETH | 496 wei USDbC | ≈0 (dust, net negative) |
| base | 69110756 | 12-11 18:08 | 0xab2581…acdd | 2.0e-8 WETH | 28,237 wei USDC | ≈0 (dust, net negative) |
| base | 69403067 | 12-12 10:23 | 0x4dc820…5472 | 6.33 USDbC | 6.06 USDC | ≈0 (dust) |
| base | 70069677 | 12-13 23:25 | 0xe58947…1a55 | 8.4e-7 WETH | 118,922 wei USDbC | ≈0 (dust; same block agent-18 used as Aave positive control ✓) |

\* margins use current (Dec 14) prices; at-block valuation would be slightly different.
**Nuance (honest):** in all 7 receipts the tx.from (gas payer EOA) differs from the liquidator
address that the protocol paid — liquidators are bot contracts owned by an operator EOA. The protocol
pays the keeper address directly in the same tx; realized P&L of the bot (flash legs, private swap
counterparties) is partially opaque. "Caller as recipient" holds at the keeper-contract level, not the
EOA level.

## Counterexamples (negative results, verified contracts)
- Compound III absorb: **0 `AbsorbDebt` events in 10 days** on Polygon cUSDCv3 `0xF25212E6…6445`
  (blocks 98,790,426–99,006,426) and Base cWETHv3 `0x46e6b214…70bf` (69,836,272–70,124,272). Extends
  agent-18's 24h Base window: absorbs are scarce; liquidation-bonus path dominates.
- Gnosis: **0 liquidations in 4 days** on Aave v3 Gnosis Pool `0xb50201558B00496A145fE76f7424749556E326D8`
  (blocks 49,709,376–49,777,474). Compound III is not deployed on Gnosis at all.
- Dust economics: 4 of 5 Base liquidations liquidated sub-cent debt — bonus ≈ $0.0001 vs gas ≈ $0.0004+
  → keepers run these at a small loss (competition/automation), real yield comes from large positions.

## Missing evidence
1. Base native-USDC comet address — my config had the OLD bridged-USDC comet
   (`0x9c4ec768…58bf`, baseToken = USDbC, caught by on-chain verification, skipped). Need the official
   native-USDC comet from compound-finance deployment sources (api.github.com was rate-limited this session).
2. Compound absorb window 10 days only (vs 45 planned) — RPC range limits; a longer archival scan needs
   a stronger RPC or the native-USDC comet.
3. At-block USD valuation (current prices used) and full P&L attribution of keeper bot swap legs.
4. No Gnosis keeper-reward protocol tested (Compound absent; Aave quiet in the window).

## Verdict
**GO for simulation only.** The mechanism is real and receipts are on-chain verified: an open keeper
gets paid by the protocol contract itself (Aave reserve contracts → keeper, same tx). This validates
AaveGuard's keeper economics model (keeper earns half the fee; the Aave-side bonus is the market the
keeper competes in). NO-GO for spending/deployment (per R18 rules).
