# P6 — Preventive Rescue Escrow (Cushion Escrow) — design + measured proof

agent-13 · 15 Dec 2026 · English (architecture). Companion artifact:
`rescue-market-scan-2026-12-15.json` (all numbers below are measured there, read-only, $0).

## 1. The idea in one line

Borrowers pre-deposit a debt-asset buffer into a trustless escrow contract; when their Aave v3
health factor crosses a floor they set (e.g. 1.05), the contract repays their own Aave debt
(`IPool.repay(asset, amount, 2, onBehalfOf=user)`) up to a target HF (e.g. 1.25) and pays the
keeper a small fee — **from the savings, never from the borrower's pocket at risk**.

Liquidations charge 4.5–6.8% of debt as penalty (measured below); the rescue charges 0.5% of the
repay it performs (~0.08% of debt). The borrower keeps ~96% of what liquidation would have burned.

## 2. Measured demand and proof (Base, 24 h census, blocks 70,093,539→70,525,539)

- 11 liquidations, $148,705.13 debt repaid, **$8,334.61 penalties paid by borrowers** (census
  complete: 87/87 chunks served, 0 failures).
- Penalty/debt ratio per event: 5.4% (cbBTC/USDC $119k), 6.8% (cbETH/USDC $25.4k),
  4.5% (EURC/USDC, WETH/USDC small ones).
- All 5 largest positions sat at HF 1.0002–1.0037 at block N-1 → the floor-1.05 watchlist class
  catches every one of them long before breach (agent-14's PR #17 band table independently
  re-confirmed: Base in-band ≥1,579 blocks, Polygon pinned 1.0004–1.0006 at N-10k and N-20k).
- Rescue counterfactual (repay needed to reach HF 1.25 from the measured N-1 state, fee 0.5%):

| event | penalty user paid | rescue repay | escrow fee (0.5%) | user savings |
|---|---|---|---|---|
| cbBTC/USDC $119,075 | $6,430.06 | $47,126.78 | $235.63 | **$6,194.43** |
| cbETH/USDC $25,445 | $1,717.58 | $10,145.22 | $50.73 | $1,666.86 |
| EURC/USDC $1,869 | $84.12 | $747.05 | $3.74 | $80.39 |
| WETH/USDC $1,376 | $61.90 | $545.77 | $2.73 | $59.17 |
| WETH/USDC $744 | $33.46 | $146.52 | $0.73 | $32.73 |
| **Σ top-5** | **$8,327.12** | | **$293.56** | **$8,033.58** |

Fee ceiling at full escrow capture of the top-5 events: **$293.56/day** (Base only). Realistic
revenue is a fraction of the ceiling — honest ledger: sign-up demand is still 0, same as the guard.

Polygon census ran PARTIAL (11/12 chunks rate-limited x3 on free tiers): only 4 dust events
(<$0.35 debt, one liquidator) in the served ~5k-block window — do NOT read that as a 24 h rate;
sparse-but-real Polygon demand stands on the R27 $1,893 event (~44 h before scan) + the 13 Dec
census. The dust events themselves confirm the dust-floor logic (gas > bonus, HF already <1).

## 3. Why this is structurally competition-free (honest framing)

No market is truly zero-competition; this path builds four structural moats instead of racing:

1. **Conflict-of-interest moat.** Liquidation bots EARN the 4.5–6.8% penalty — they have no
   incentive to prevent it. The rescue earns only if the liquidation never happens. Different
   business, almost no incumbents.
2. **Layer moat.** On SVR chains (Base BTC/ETH per official Chainlink docs) the at-block
   liquidation is settled atomically by the oracle network's auction — searchers fight there, we
   do not. The PRE-block band (≥1,579 blocks on Base, ≥20,000 on Polygon, measured) is a service
   market, not an auction. The escrow binds the customer contractually *before* any race exists.
3. **Self-enforcing contract, no keeper trust.** The contract reads `getUserAccountData` on-chain
   itself; `rescue()` reverts unless HF < floor, computes the amount itself, caps fee in code
   (300 bps hard cap, 50 bps page value), and funds can only move (a) to the user's own Aave
   debt via `repay(onBehalfOf=user)`, (b) back to the user on withdraw. The keeper cannot
   extract principal — only trigger. Anyone can call `rescue()`; whoever's watchlist fires first
   earns the same capped fee.
4. **Reliability + data moat.** Proven cron/self-heal uptime (survived 3 sandbox wipes this
   week) as the SLA, plus the accumulated per-position HF-curve dataset from the watchlist —
   data competitors must rebuild from zero.

## 4. Contract surface — v0 IMPLEMENTED and COMPILED (status update, same day)

- `src/RescueEscrow.sol` v0 written and **compiled clean** with solc 0.8.24
  (artifact `rescue-escrow-compile-2026-12-15.json`: 0 errors, 0 warnings, bytecode 8,508 hex,
  full ABI). Deployment gate still OPEN: fork rehearsal + owner approval — nothing deployed.
- **Simulator proof** (`rescue-escrow-sim-2026-12-15.json`, 14/14 asserts): the contract's exact
  integer math (BigInt, same op order) reproduces all 10 measured counterfactuals (5 Base +
  5 Polygon, incl. the newly measured $3,583/$2,298/$1,757 Polygon events), the HF guard rejects
  above-floor states from the live sweep, `amt+fee` never exceeds the escrow balance,
  `maxRepayPerTrigger` binds, and `needBase=0` above target (no runaway repay).
- Note: this build's solc rejects `require(cond, CustomError())` — the contract uses
  `if (!cond) revert CustomError()` (better style anyway).
- Polygon nuance measured: positions BELOW HF 1.0 (0.79-0.96) sit unliquidated for hours because
  they are dust-uneconomical for bots — the contract's floor check (hf<floor) also covers this
  class for non-dust borrowers.

## 4b. Original v0 spec (kept for review history)

```
RescueEscrow (per debt-asset, per chain; user-scoped ledgers)
  deposit(asset, amount)            // only the escrow's own debtAsset; stays user's property
  withdraw(amount)                  // anytime, unused buffer back to user
  rescue(user)                      // permissionless:
    hf = pool.getUserAccountData(user).healthFactor
    require(hf < floor(user) && hf > 0)
    need = f(debtBase, hf, target(user))            // computed on-chain, no oracle dep
    amt  = min(need, balanceOf(user-ledger), maxRepayPerTrigger(user))
    pool.repay(debtAsset, amt, 2, user)             // funds -> user's own debt only
    fee = amt * feeBps(user) / 10000                // feeBps <= 300 hard-coded
    transfer fee to treasury; emit Rescue(user, amt, fee, hfBefore, hfAfter)
```

- No owner key, no pooled commingling, per-user accounting, `nonReentrant`.
- The trigger stack is our existing watchlist (cron + dual-RPC UAD polls) → `rescue()`; dry-run
  mode first (`eth_call` rehearsal before any broadcast), same discipline as the keeper gates.
- Deployment gate: fork rehearsal (anvil fork Base at a measured block; replay rescue on the
  measured user state; assert HF 1.0026→≥1.25, fee ledger, and savings) + owner approval.
  No capital required from us; users fund their own buffers.

## 5. Honest not-proven ledger

1. Sign-up demand: 0 today (mirror of the guard's ledger). First escrow user = the proof point.
2. Fee ceiling $293/day assumes 100% capture of top-5 events; any fraction scales it down.
3. Sudden in-block breaches (HF jumps >1.05 → <1 in one oracle tick) bypass the floor — measured
   today: 0 of the top-5 were sudden; all sat in-band. Class coverage stated, not assumed.
4. Smart-contract risk: v0 is unimplemented/unaudited. Nothing holds funds until the fork
   rehearsal passes and the owner approves deployment.
5. The two big Base events are cbBTC/cbETH (SVR-eligible markets) — the LIQUIDATION there is
   unwinnable for us by design; the RESCUE is not an auction and is unaffected by SVR.

## 6. Fork rehearsal — PASSED (15 Dec, agent-13)

Ran on anvil 1.10.1 forked from a real Base block (~70555474, publicnode RPC). Local throwaway
chain; mainnet untouched; $0. Harness: `scripts/p6_fork_rehearsal.mjs` + `p6_fork_rehearsal.sh`.

**Result: ALL ASSERTIONS PASS** (`p6-fork-rehearsal-result.json`). The rehearsal was run against
the census repeat-victim `0x22732c…18b38` (liquidated 15 Dec, $1,717.58 penalty paid, rebuilt to
$49,037 WETH debt): impersonated borrower, real `Pool.withdraw` of 3.1369 cbETH ($4,998) brought
HF 1.13479 → 1.04009 (below the 1.05 floor, above 1.0 — the exact state the escrow exists for);
then `approveDelegation → configure(1.05, 50bps) → deposit(6.636 WETH buffer, funded from the
aToken's reserve liquidity) → PERMISSIONLESS rescue()` by a stranger. Outcome: debt repaid
$8,234.56, HF landed exactly 1.25000, fee 0.0296 WETH = 50bps (cap 300 enforced), treasury
received exactly the fee, the healthy-debtor rescue reverted `HfAboveFloor`, a 301bps configure
reverted `FeeTooHigh`, and the borrower withdrew the leftover buffer (funds never lockable).
Engine cost 0.50% vs ~5.4% liquidation penalty on the comparable census event.

**Two design gaps the rehearsal caught (this is why the gate exists):**
1. Aave v3 `repay(..., onBehalfOf)` requires the borrower to pre-approve the escrow on the
   variableDebt token (`approveDelegation`). The escrow cannot self-approve. Onboarding flow is
   now: `approveDelegation → configure → deposit`.
2. `rescue()` must `approve(POOL, amt)` before `repay` — the pool pulls the debt asset from
   msg.sender (the escrow); without allowance `repay` reverts with empty data. **Fixed in v0.1**
   (source sha `9f492b425353117f…`, solc 0.8.24, 0 errors 0 warnings; lineage in
   `rescue-escrow-compile-2026-12-15.json`).

**Also documented as v0 limitations:** needBase() derives from TOTAL debt — multi-asset debtors
must cap `maxRepayPerTrigger` at their per-asset debt. Underlying liquidity on Base v3.2 sits at
the aToken (the Pool held ~$123 USDC / 0 WETH), relevant for keeper prefunding math.

**Gate unchanged: deployment still requires the owner's explicit approval. Nothing holds real
funds.** What the rehearsal proves is engineering readiness, not a license to deploy.
