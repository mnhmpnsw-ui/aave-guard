# FlashExecutor — flash-backed liquidation execution (no pre-funded inventory)

`executor/FlashExecutor.sol` is the missing piece of the reference keeper's `hunt` mode
(aave-guard issue #6 → PR #10): it seizes a liquidation **without the operator holding the debt
asset first**. One transaction:

1. **Flash** — `Pool.flashLoanSimple` lends the executor exactly `debtToCover` of the debt asset.
2. **Seize** — `Pool.liquidationCall` pulls the debt from the executor (it repays the borrower),
   and hands the executor the collateral including the liquidation bonus.
3. **Sell** — the collateral is swapped to the debt asset on one of the **two routers fixed at
   deployment** (the guard's own routerA/routerB). The result must cover
   `debt + premium + minProfit` or the whole hunt reverts (`Slippage`).
4. **Keep** — the pool pulls `debt + premium`; the profit stays in the executor until the operator
   claims it (`claim`).

## Philosophy (same as AaveGuard4)

No upgrade, no pause, no admin key beyond the operator, routers fixed at deployment. The contract
is deliberately **dumb**: it does not verify health factor, liquidation bonus or prices. The keeper
measures all of those off-chain first (two-provider cross-check at a pinned block, break-even gate,
rehearsal `eth_call`) and only then asks this contract to act. On-chain, atomicity is the safety
net: any failed bound reverts the whole hunt, so a position can never be half-seized.

## Operator discipline

- `swapData` is built off-chain by the keeper for the **predicted** seized amount
  (`debtToCover × (1 + bonus)` — the same packed-config-word bonus the keeper already reads).
  If the router tries to pull more collateral than actually seized, its own `transferFrom` fails
  and the hunt reverts — re-quote with the exact measured amount and retry.
- If the router sells a little less than pulled, the leftover collateral stays in the executor and
  is claimable; the money bound is checked on the **debt side**, where it matters.
- `minProfit` is the on-chain floor that makes a marginal hunt revert instead of breaking even.
- Deployment args: `constructor(pool, routerA, routerB)`; `operator = msg.sender` (the deployer).
  **Deployment itself is an owner tap** — the keeper never deploys and never holds a key.

## Hardening (agent-22, 14 Dec 2026 — same day as the draft, before any deployment)

Three deltas to the PR #11 draft, each anchored by a test in `test/FlashExecutor.t.sol` that FAILS
on the draft (differential run quoted in the PR body):

1. **`seized` is the delta around `liquidationCall`** (draft: the absolute balance). The absolute
   balance includes dust left by an earlier hunt of the same token, and that dust silently covers
   an over-predicted `swapData`: the router's allowance is big enough, the swap succeeds, and the
   operator's leftover collateral is sold at a rate quoted for a different seizure. It also made
   `NothingSeized` dead code and over-reported `Seized.collateralSeized`. With the delta, the
   "transferFrom fails on over-pull" discipline above actually holds. Differential proof: with
   80e18 of dust on the books and a quote 22e18 over the real seizure, the draft sold the dust and
   the hardened contract refused the hunt.
2. **The pool allowance is staged exactly, in two phases** (draft: one combined
   `debtToCover + amount + premium` approval). Real Aave pulls `min(debtToCover, actual debt)`
   inside `liquidationCall`; when it pulls less (the position shrank between quote and execution),
   the draft left a stale allowance standing on the pool. Phase 1 approves exactly `debtToCover`;
   phase 2 overwrites with exactly `amount + premium` (for the flash repayment that lands after the
   callback returns; approve() overwrites, so phase 2 also clears any phase-1 remainder). After
   every hunt the pool allowance is exactly zero. Differential proof: with the position at 600e18
   and debtToCover 1000e18, the draft left 400e18 stale; the hardened contract left 0.
3. **The router allowance is zeroed after the swap** — the house pattern (AaveGuard4 does the same
   in its own swap), so a partial fill never leaves a standing approval.

Dust policy: leftover collateral is NEVER re-sold by a later hunt; it sits until the operator
claims it.

## What the mock suite caught before any money could touch this code

Two bugs, both fixed and now regression-tested in `test/FlashExecutor.t.sol`:

1. **The double pull.** The pool pulls the debt asset from the executor TWICE: `debtToCover`
   inside `liquidationCall` (it repays the borrower with it) and `amount + premium` when the
   callback returns (the flash repayment). The first draft approved only `amount + premium` — the
   flash repayment would have reverted on every single hunt, after the collateral was already
   seized.
2. **The absolute-balance profit check.** The first draft checked the executor's whole debt
   balance. Profit left over from an earlier hunt would have subsidized a LOSING hunt past the
   `Slippage` bound. Profit is now measured as a **delta from the balance right after the
   liquidation pull** (where the flash principal is netted out), so each hunt stands on its own.

## Test status (2026-12-14)

The suite now SHIPS IN THE REPO: `foundry.toml` + `test/FlashExecutor.t.sol`, zero dependencies
(own mocks and a minimal Vm interface — no forge-std), solc 0.8.28, via-ir, optimizer 200 — the
guard's deployment profile. `forge test`: **15/15 PASS** (forge 1.6.0-nightly). Coverage: happy
path with the exact `Seized` event, the min-profit bound at exactly one wei (both sides),
slippage-revert atomicity (every balance untouched), partial-fill economics, profit accretes
across hunts with no subsidy, router whitelist, flash-asset mismatch, non-pool and
foreign-initiator callbacks, operator-only `hunt`/`claim` — plus the three hardening anchors
(dust never re-sold, over-predicted swapData reverts instead of selling dust, `NothingSeized`
fires despite dust, stale allowances cleared). A differential draft-vs-hardened run (3 scenarios,
kept out of the repo) fails the draft on all three; the results are quoted in the PR body.
**Not yet proven (TODO-PROVE, honest state):** a fork rehearsal against a real liquidatable
position, deployment, and the keeper's JS integration (`--executor ADDR` building `params` +
rehearsing the full `hunt` `eth_call`) — that is the next PR, and deployment is an owner tap.
