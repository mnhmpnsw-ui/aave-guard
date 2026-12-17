# Run an AaveGuard keeper

A keeper watches borrowers who opted in. When one falls under their trigger, it sends one transaction, and it earns half the fee in the debt token.

**1. Find policies.** Two sources:
- on chain: the guard's `PolicySet(pool, user, trigger, target, feeBps, slipBps)` events from its deployment block (a trigger of 0 means off);
- signed, not yet on chain: Nostr events of kind 30078 tagged `aave-guard4` (v3 sign-ups: `aave-guard3`) (relays nos.lol, relay.primal.net, relay.snort.social, offchain.pub). The content is JSON: `{v: 4, chain, guard, user, policy: {trigger, target, fee, slip, referrer, nonce, deadline, v, r, s}, permits: [{asset, value, deadline, v, r, s}]}`. Anyone can publish anything, so check it on chain: `eth_call` the guard's `multicall([setPolicyBySig(...)])` and each aToken's `permit(...)`. If either reverts (wrong key, used nonce, expired), ignore it.

**Do not override a newer choice.** In v4 a policy set directly by transaction (`setPolicy` alone) does not change the user's nonce, so an older signed policy can still pass the check above after the borrower changed or switched off their policy. Before you submit a signed policy, read the user's latest on-chain `PolicySet` and compare its block time with the Nostr event's `created_at`. If the chain is newer, skip the signature. The page sends `setPolicy` and `bumpNonce` together, which voids older signatures; other clients may not.

**2. Watch health.** Call `getUserAccountData(user)` on the pool. Its sixth word is the health factor (1e18). Act when the health is below `trigger`.

**3. Size the job.** Pick the user's largest collateral and largest variable debt by Aave's oracle. Let `c` be collateral USD, `d` debt USD, `lt` the average liquidation threshold, `ltC` the threshold of the collateral you take, and `buf` = (feeBps + slipBps) × 0.55 / 10⁴. Aim at `aim = min(target + 0.1, target × 1.05)`, because the contract refuses a result above target × 1.10. Then:

```
repayUsd = (aim × d − c × lt) / (aim − ltC × (1 + buf))
take     = (repay + 0.05% flash premium) in collateral units at the oracle price × (1 + buf)
```

**4. Route the sale.** Get a ParaSwap v6.2 (or KyberSwap) quote that sells `take` of the collateral for the debt asset, with the guard as both user and receiver and slippage ≤ `slipBps`.

**5. Send:**

```
protect(pool, user, (collateral, debt, repay, take, router, swapData))
```

For a signed sign-up, wrap it: `multicall([permitCollateral(asset, user, value, deadline, v, r, s)…, setPolicyBySig(user, trigger, target, fee, slip, referrer, deadline, v, r, s), protect(...)])`.

**The slot.** If `slots(epoch())` has a holder that is not you, and the borrower's health is at or above `1 + (trigger − 1) / 2`, the guard refuses you ("slot"); wait until they fall under that line, or buy the next hour with `bid(epoch)`.

Simulate it with `eth_call` first. Any bound that fails reverts: take, router, healthy, target, overshoot, pool. A transaction that lands pays you `fee / 2` in the debt token; the rest goes to the treasury, or, when the borrower has a referrer, a quarter is held for the referrer and a quarter goes to the treasury.

The phone keeper uses this same arithmetic. On 9 Dec 2026 it was proven on real chain state on all three networks, with the exact calldata above.
