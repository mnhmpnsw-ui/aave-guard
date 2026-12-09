# AaveGuard

Opt-in liquidation protection for Aave v3 borrowers on Gnosis and Polygon.

**Page:** https://mnhmpnsw-ui.github.io/aave-guard/ (one static file: `index.html`, no server, no tracking)

**Contracts** (the same code on both networks; source verified on Sourcify with solc 0.8.28, optimizer 200, viaIR, evm shanghai; also [`AaveGuard.sol`](AaveGuard.sol) in this repo):

| Network | Address | Source |
|---|---|---|
| Gnosis | [`0x339e21422b1ecf42534355607c3d9d0b59fa3914`](https://gnosis.blockscout.com/address/0x339e21422b1ecf42534355607c3d9d0b59fa3914) | [Sourcify](https://repo.sourcify.dev/100/0x339e21422b1ecf42534355607c3d9d0b59fa3914) |
| Polygon | [`0xdc7e5fc1bedef5ad03fda015eb162f27d305195d`](https://polygonscan.com/address/0xdc7e5fc1bedef5ad03fda015eb162f27d305195d#code) | [Sourcify](https://repo.sourcify.dev/137/0xdc7e5fc1bedef5ad03fda015eb162f27d305195d) |

The page has a network picker; `?net=polygon` opens it on Polygon.

## How it works

1. You choose a trigger and a target health factor, then sign two things:
   - an approval of your collateral aToken to the guard;
   - `setPolicy(pool, trigger, target, feeBps, slipBps)`.
2. When your health falls under the trigger, the keeper calls `protect()`. That one transaction does all of this:
   - flash-borrows your debt asset;
   - repays part of your debt;
   - takes back only the oracle-matching part of your collateral;
   - sells it through ParaSwap or KyberSwap and repays the flash loan.
3. You end at or above your target, or the transaction reverts.

## What the contract enforces

- Nothing happens to an address without a policy, or while its health is above its trigger.
- Collateral taken ≤ the oracle value of the debt repaid × (1 + fee + slippage).
- Swaps go only to the two routers fixed at deployment.
- Health after ≥ target.
- Fee ≤ `feeBps` of the debt repaid, paid only from the surplus. The cap in code is 3%; the page uses 0.5%.
- There are no owner functions, no upgrades and no pause.
- `setPolicy(pool, 0, 0, 0, 0)` turns protection off.

## Limits

- The keeper is a single phone. While it is offline, or when a crash outruns it, you can still be liquidated.
- The code is unaudited. Use amounts you can afford to lose.
- This is not financial advice.

## Record

On Gnosis, on 9 Dec 2026, a position at health 1.40 was brought to 1.905. The fee was 0.0065 USDC.e and gas cost 0.000005 xDAI ([tx](https://gnosisscan.io/tx/0xd9129e5384d7b2197893225bb631964b7dc2ad5634c2f909f8d3820245848333)).

On Polygon, the same contract was run against the chain's real state before deployment (a local fork). A $6 position at health 1.30 went to 1.904 for a $0.011 fee. A $55 position went to 1.904 for $0.10. Four attack attempts were refused.

License: MIT.
