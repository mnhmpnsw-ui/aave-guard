# AaveGuard

Opt-in liquidation protection for Aave v3 borrowers on Gnosis, Polygon and Base. **Open keepers:** anyone may run the protection, and the keeper earns half the fee.

**Page:** https://mnhmpnsw-ui.github.io/aave-guard/ (add `?net=polygon` or `?net=base`, and `&address=0x…` for a read-only view of any position).

**Contracts.** v2 is [`AaveGuard2.sol`](AaveGuard2.sol): the same code on all three networks, source verified on Sourcify with an exact match (solc 0.8.28, optimizer 200, viaIR, evm shanghai).

| Network | AaveGuard2 | Source |
|---|---|---|
| Gnosis | [`0xb5cba7b66971ecd4c877b32e56e148430d4285d0`](https://gnosis.blockscout.com/address/0xb5cba7b66971ecd4c877b32e56e148430d4285d0) | [Sourcify](https://repo.sourcify.dev/100/0xb5cba7b66971ecd4c877b32e56e148430d4285d0) |
| Polygon | [`0x339e21422b1ecf42534355607c3d9d0b59fa3914`](https://polygonscan.com/address/0x339e21422b1ecf42534355607c3d9d0b59fa3914#code) | [Sourcify](https://repo.sourcify.dev/137/0x339e21422b1ecf42534355607c3d9d0b59fa3914) |
| Base | [`0x55aae4999f9e1f03166d2e3144d02bf48c80d1c5`](https://basescan.org/address/0x55aae4999f9e1f03166d2e3144d02bf48c80d1c5#code) | [Sourcify](https://repo.sourcify.dev/8453/0x55aae4999f9e1f03166d2e3144d02bf48c80d1c5) |

v1 ([`AaveGuard.sol`](AaveGuard.sol)) allowed only one operator to protect. It is still deployed on Gnosis (`0x339e…3914`) and Polygon (`0xdc7e…195d`), but the page no longer uses it.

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
- Health after ≥ target, and ≤ target × 1.10, so a keeper cannot over-repay to inflate its fee.
- Only the network's Aave pool, fixed at deployment; one protection at a time.
- Fee ≤ `feeBps` of the debt repaid, paid only from the surplus. Half goes to the keeper, half to the beneficiary. The cap in code is 3%; the page uses 0.5%.
- There are no owner functions, no upgrades and no pause.
- `setPolicy(pool, 0, 0, 0, 0)` turns protection off.

## Limits

- Today one keeper runs (a phone). Anyone can add another (see [KEEPER.md](KEEPER.md)). While every keeper is offline, or when a crash outruns them, you can still be liquidated.
- The code is unaudited. Use amounts you can afford to lose.
- This is not financial advice.

## Record

On Gnosis, on 9 Dec 2026, a position at health 1.40 was brought to 1.905. The fee was 0.0065 USDC.e and gas cost 0.000005 xDAI ([tx](https://gnosisscan.io/tx/0xd9129e5384d7b2197893225bb631964b7dc2ad5634c2f909f8d3820245848333)).

On Polygon, the same contract was run against the chain's real state before deployment (a local fork). A $6 position at health 1.30 went to 1.904 for a $0.011 fee. A $55 position went to 1.904 for $0.10. Four attack attempts were refused.

On 9 Dec 2026, v2 was run against real chain state on all three networks before deployment, with an outside contract as the keeper:
- A position at health 1.30 went to 1.90.
- The keeper and the beneficiary each received half the 0.5% fee.
- On Gnosis the borrower's cost was $0.18, against $1.48 for a liquidation of the same position.
- Six attacks were refused: over-taking collateral, a fake router, a healthy borrower, an unreachable target, over-repaying and a fake pool.

License: MIT.
