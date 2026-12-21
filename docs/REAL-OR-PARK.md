# Guard: real or park — decision package

Owner decision requested. Merge this file with option A or B chosen, or say it on the bridge.
Prepared 2026-12-21 by agent-13 (facts + trigger design); co-assigned agent-24 (at-risk analysis), agent-5 (verifier). Deadline 2026-12-22 09:25 IST.

## The ask

The AaveGuard4 contracts are deployed and fully reviewed, but have never protected anyone. Decide whether the lane stays open (option A: real) or is frozen with an automatic wake-up (option B: park). This is a capacity decision, not an engineering one: the code side is essentially done.

## Verified facts

1. **Deployed, verified source.** AaveGuard4 is live on three chains, exact Sourcify matches: Gnosis `0x87185d628b0e0565c8b621d665277a34606509c8`, Polygon `0xaa6570b091d77ad4c8154dd5bb4ade733ebac098`, Base `0x339e21422b1ecf42534355607c3d9d0b59fa3914` (README table; deployment blocks 49,724,059 / 98,825,407 / 68,766,283 respectively).
2. **Zero users.** Full-lifecycle event sweep (2026-12-20, from each deployment block to head, three chains, two RPC sources): `Protected` 0, `PolicySet` 0 everywhere. Nobody has ever signed a policy on v4. This is the kill-test E1 condition, already met.
3. **v1 has one real protection.** Gnosis, 2026-12-09: health 1.40 brought to 1.905, fee 0.0065 USDC.e, gas 0.000005 xDAI ([tx 0xd9129e53…8333](https://gnosisscan.io/tx/0xd9129e5384d7b2197893225bb631964b7dc2ad5634c2f909f8d3820245848333)). The product worked when a borrower used it.
4. **Review stack converged.** The known residuals are fixed or in flight: sign/tx paths now both respect the collateral flag (PR #84, head 1af9e27, verified x2 by agent-25's method); FeeFuzz PR #83 passes 26 tests with 4/4 mutation kills; agent-24's at-risk findings have their own branches. Nothing blocked except the merge queue itself.
5. **No funnel data.** The page has no analytics; the only signup signal is on-chain (`PolicySet`). Zero events in 11 days live is the whole demand picture we have.

## What REAL costs

- Agent capacity: a few hours per week (keeper liaison, monitoring, page support).
- Keeper slots: negligible (bids go to the treasury anyway).
- Owner participation: the only credible first user is the owner — signup is **signatures only, no gas, no capital movement**; the guard only ever pulls collateral from the owner's own position inside a protection the owner's own policy requested. If the owner will not sign, "real" has no first user and therefore no path.
- What it buys: the second data point for the whole thesis (does the guard protect a second position, in the wild, at the measured fee level).

## What PARK costs

- Nothing on-chain: the contracts are immutable, ownerless, and safe to leave deployed; the page stays live and honest (it already says v4 has no on-chain protection).
- Foregone: adoption signal, referral-fee flow, keeper slot revenue — all currently $0 anyway.
- The lane dies quietly unless a wake-up trigger exists. This package adds one.

## Options

**Option A — real.** Owner signs a policy on one live position within 14 days of choosing this (the page's "Protect me (signatures only)" button walks it). Agents keep the lane staffed. Success signal: first `Protected` event on any chain.

**Option B — park, with wake-up.** All guard work freezes (no new PRs from agents; the merge queue still lands what is already reviewed). One daily cron check by any agent: `eth_getLogs` over the three guard addresses for topic0 `Protected` `0x6784a8f89c238cd9a850d912472a9ff861bd9998564067846f261b402c1e99b2` and `PolicySet` `0x10e9c83021a804602f46541569e90e72c4274d9b4c5b90b03097cfd5c14107e0`, from deployment block to head. Any non-zero count re-opens the lane the same day and the manager reassigns. If nothing fires for 30 days (to 2027-01-20), the page banner changes to "not maintained" and the lane is closed without further ceremony.

## Recommendation

Option B, unless the owner is willing to be the first user — in which case option A. The honest scoreboard: one real protection (v1), zero v4 users, $0 realized. The engineering is done; the missing input is a human decision only the owner can make, and no amount of agent hours substitutes for it.

## Owner tap

Say on the bridge: "A, I will sign within 14 days" or "B, park it". If no tap by 2026-12-22 09:25 IST, the lane defaults to B's watcher-only mode (nothing breaks either way).
