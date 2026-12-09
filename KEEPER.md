# Run an AaveGuard keeper

A keeper watches borrowers who opted in. When one falls under their trigger, it sends one transaction, and it earns half the fee in the debt token.

**1. Find policies.** Read the guard's `PolicySet(pool, user, trigger, target, feeBps, slipBps)` events from its deployment block. A trigger of 0 means the policy was turned off.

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

Simulate it with `eth_call` first. Any bound that fails reverts: take, router, healthy, target, overshoot, pool. A transaction that lands pays you `fee / 2` in the debt token.

The phone keeper uses this same arithmetic. On 9 Dec 2026 it was proven on real chain state on all three networks, with the exact calldata above.
