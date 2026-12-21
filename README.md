# AaveGuard

Opt-in liquidation protection for Aave v3 borrowers on Gnosis, Polygon and Base. **Sign up with wallet signatures only:** no transaction, no gas. **Open keepers:** anyone may run the protection, and the keeper earns half the fee. **Referrals:** whoever brings a borrower earns a quarter of that borrower's fees, for good (open the page with `?ref=0x…your address`).

**Page:** https://mnhmpnsw-ui.github.io/aave-guard/ (add `?net=polygon` or `?net=base`, and `&address=0x…` for a read-only view of any position).

**Contracts.** v4 is [`AaveGuard4.sol`](AaveGuard4.sol): v3 plus a referral share, the same code on all three networks, source verified on Sourcify with an exact match (solc 0.8.28, optimizer 200, viaIR, evm cancun). It uses the v3 treasury ([`AaveGuard3.sol`](AaveGuard3.sol) has its source).

| Network | AaveGuard4 | SovTreasury |
|---|---|---|
| Gnosis | [`0x87185d628b0e0565c8b621d665277a34606509c8`](https://repo.sourcify.dev/100/0x87185d628b0e0565c8b621d665277a34606509c8) | [`0x10b040a3e7358c767ba36cd0aeb94af965e3027c`](https://repo.sourcify.dev/100/0x10b040a3e7358c767ba36cd0aeb94af965e3027c) |
| Polygon | [`0xaa6570b091d77ad4c8154dd5bb4ade733ebac098`](https://repo.sourcify.dev/137/0xaa6570b091d77ad4c8154dd5bb4ade733ebac098) | [`0xc2fa16a451bcb4b626e71054da823ff22b019dba`](https://repo.sourcify.dev/137/0xc2fa16a451bcb4b626e71054da823ff22b019dba) |
| Base | [`0x339e21422b1ecf42534355607c3d9d0b59fa3914`](https://repo.sourcify.dev/8453/0x339e21422b1ecf42534355607c3d9d0b59fa3914) | [`0xdc7e5fc1bedef5ad03fda015eb162f27d305195d`](https://repo.sourcify.dev/8453/0xdc7e5fc1bedef5ad03fda015eb162f27d305195d) |

**Referral share (v4).** The borrower's signed policy (EIP-712, domain "AaveGuard" version "4") names a referrer. The contract keeps the first one for good, never the borrower themselves, and a keeper cannot change it without breaking the signature. Of each fee: half to the keeper, a quarter held for the referrer (`referralOwed(referrer, token)`, taken with `claimReferral(token, to)`), the rest to the treasury; with no referrer the treasury takes half. Sign-ups are published on Nostr with tag `aave-guard4`.

Older versions stay deployed and keep working for anyone already signed up there; the page uses v4.
- v3 ([`AaveGuard3.sol`](AaveGuard3.sol), signed sign-up, keeper slots, treasury): Gnosis `0xaa65…c098`, Polygon `0xb5cb…85d0`, Base `0xd323…4acb`.
- v2 ([`AaveGuard2.sol`](AaveGuard2.sol), open keepers, sign-up by transaction): Gnosis `0xb5cb…85d0`, Polygon `0x339e…3914`, Base `0x55aa…c1d5`.
- v1 ([`AaveGuard.sol`](AaveGuard.sol), one operator): Gnosis `0x339e…3914`, Polygon `0xdc7e…195d`.

## How it works

1. You choose a trigger and a target health factor, then sign, in your wallet, with no transaction:
   - your policy (EIP-712 `Policy(user, trigger, target, feeBps, slipBps, referrer, nonce, deadline)` for this guard on this network);
   - a permit (EIP-2612) for each collateral aToken, to the guard, up to twice your balance.

   The page checks both against the chain, then publishes them on Nostr (kind 30078, tag `aave-guard4`, d `aave-guard4:<chainId>:<you>`). Prefer transactions? `setPolicy` and `approve` still work.
2. When your health falls under the trigger, a keeper calls `multicall([permitCollateral…, setPolicyBySig, protect])`, or just `protect()` once your policy is on chain. That one transaction does all of this:
   - flash-borrows your debt asset;
   - repays part of your debt;
   - takes back only the oracle-matching part of your collateral;
   - sells it through ParaSwap or KyberSwap and repays the flash loan.
3. You end at or above your target, or the transaction reverts.

## What the contract enforces

- Nothing happens to an address without a policy, or while its health is above its trigger.
- Collateral taken ≤ the oracle value of the debt repaid (plus Aave's flash-loan premium) × (1 + fee + slippage). With the page's settings (fee 0.25%, slippage 1%) the borrower's cost is at most that premium plus 1.25%.
- Swaps go only to the two routers fixed at deployment.
- Health after ≥ target, and ≤ target × 1.10, so a keeper cannot over-repay to inflate its fee.
- Only the network's Aave pool, fixed at deployment; one protection at a time.
- Fee ≤ `feeBps` of the debt repaid, paid only from the surplus. Half goes to the keeper. With a referrer, a quarter is held for the referrer and the rest goes to the treasury; with no referrer the treasury takes half. The cap in code is 3%; the page uses 0.25% (0.5% until 21 Dec 2026).
- A policy signature works only for this guard on this network, and only until its deadline. Changing any field breaks it. It stops working once it is used or voided: `bumpNonce()` or the page's off button void every unused one. A policy set directly by transaction with `setPolicy` alone does not void them (the page's “with transactions instead” button sends `setPolicy` and `bumpNonce` together).
- The keeper slot: anyone may `bid(epoch)` for an hour (epoch = unix time / 3600). While a borrower is in the upper half of the band under their trigger, only that hour's holder may protect them; below the halfway line between 1 and the trigger, anyone may. A new bid beats the last by at least 5%; an outbid keeper pulls its coins back with `refund()`; after the hour, `claim(epoch)` sends the winning bid to the treasury.
- The treasury: anyone may call `sweep(asset)` to supply its balance to Aave for the treasury; only its fixed owner may withdraw, and only to itself.
- There are no owner functions on the guard, no upgrades and no pause.
- Off: `multicall([setPolicy(pool, 0, 0, 0, 0, address(0)), bumpNonce()])` turns the policy off and voids every signed sign-up not yet used (the page's off button).

## Limits

- Today one keeper runs (a phone). Anyone can add another (see [KEEPER.md](KEEPER.md)). While every keeper is offline, or when a crash outruns them, you can still be liquidated.
- If a position can reach its target only by repaying its whole debt, the protection reverts (no funds move) and the borrower stays exposed: after a full repayment Aave reports an unbounded health factor, which fails the 10% overshoot bound.
- The code is unaudited. Use amounts you can afford to lose.
- This is not financial advice.

## Record

On Gnosis, on 9 Dec 2026, a position at health 1.40 was brought to 1.905 (the then-deployed v1 guard, `0x339e…3914`). The fee was 0.0065 USDC.e and gas cost 0.000005 xDAI ([tx](https://gnosisscan.io/tx/0xd9129e5384d7b2197893225bb631964b7dc2ad5634c2f909f8d3820245848333)).

On Polygon, the same contract was run against the chain's real state before deployment (a local fork). A $6 position at health 1.30 went to 1.904 for a $0.011 fee. A $55 position went to 1.904 for $0.10. Four attack attempts were refused.

On 9 Dec 2026, v2 was run against real chain state on all three networks before deployment, with an outside contract as the keeper:
- A position at health 1.30 went to 1.90.
- The keeper and the beneficiary each received half the 0.5% fee.
- On Gnosis the borrower's cost was $0.18, against $1.48 for a liquidation of the same position.
- Six attacks were refused: over-taking collateral, a fake router, a healthy borrower, an unreachable target, over-repaying and a fake pool.

On 10 Dec 2026, v3 was run against real chain state on all three networks before deployment (test contracts in `AaveGuard3Test.sol`), with a borrower that only signed and never sent a transaction:
- A keeper holding the hour's slot took health 1.30 → 1.906 (Gnosis), 1.905 (Polygon), 1.904 (Base). A keeper without the slot was refused inside the band; on Base at health 1.20, below the open line, it protected.
- Keeper and treasury each received half the 0.5% fee; the treasury put its half into Aave in the same run.
- On Gnosis the borrower's cost was $0.18, against $1.48 for a liquidation of the same position.
- Refused: policy fields changed after signing, a policy signed by another key, an expired signature, the same signatures twice, no permit, over-taking collateral, a fake router, over-repaying, a fake pool, claiming a slot before its hour ended, a stranger withdrawing the treasury.
- The page's own code, run with a wallet holding the test key, produced the Nostr sign-up that drove the same protection.

## Proof of use (v4)

The page's Proof card counts every `PolicySet` and `Protected` event of the three v4 contracts, from each deployment block to the latest block. `proof.json` is a saved full scan; the page reads the blocks after it live from public nodes. Anyone can redo the scan with `node guard-proof.mjs --check` (Node 20+, public nodes only, read-only).

As of 21 Dec 2026: 0 policies and 0 protections on v4, on all three networks. The one real protection so far is the v1 run above.

License: MIT.
