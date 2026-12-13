# AaveGuard: integration proposal for position platforms

Last updated: 13 Dec 2026

## Summary

AaveGuard repays part of an Aave v3 borrower's debt before liquidation, for at most 0.5% of what it repays, instead of the 5–10% liquidation bonus the borrower would otherwise lose. It is live on Gnosis, Polygon and Base. Signing up takes one wallet signature and no gas.

We propose that platforms where borrowers already watch their positions show a "protect this position" option next to the health factor. The platform earns half of every fee by running a keeper. No contract change, custody or new token is needed.

The gap is largest on Polygon and Gnosis, which DeFi Saver's Aave v3 automation does not cover, and among small positions it will not take (under $500 of debt on L2s). On 13 Dec 2026 the same on-chain measurement was run on the three candidate networks — Arbitrum, Optimism and Avalanche: 2,906 borrowers hold $45.3M of debt in the protection band there (measured, not estimated; details below).

## The problem in numbers

Ordinary borrowers on Polygon and Base lose about $2.5M a month to liquidation bonuses, measured on chain over the 30 days to 9 Dec 2026. On Polygon alone, liquidators collected about $31K a day in bonuses (10 Dec 2026).

On 10 Dec 2026, 1,009 ordinary borrowers held $18.0M of debt at a health factor between 1.0 and 1.3 (at least $200 of debt; bots and contracts excluded):

| Network | Health factor | Borrowers | Debt |
| --- | --- | --- | --- |
| Polygon | 1.0–1.1 | 69 | $0.98M |
| Polygon | 1.1–1.3 | 539 | $11.17M |
| Base | 1.0–1.1 | 19 | $0.18M |
| Base | 1.1–1.3 | 382 | $5.71M |

The same day, no position on Polygon, Base or Gnosis sat below 1.0 for long: liquidation bots took every one at once. The only way to save a borrower the bonus is to act before 1.0, which needs the borrower's advance permission.

### The same band, measured on chain on 13 Dec 2026 — including the candidate networks

To decide whether to deploy beyond Gnosis/Polygon/Base, the band was measured on every Aave v3 network on 13 Dec 2026 by scanning every Borrow, Repay and LiquidationCall event of the trailing 14 days on each Pool, then reading `getUserAccountData` for every wallet that touched debt (on-chain only, no subgraph; method and raw data linked below):

| Network | Debt events (14d) | Active borrowers | With debt today | HF 1.0–1.3 band | Band debt |
| --- | --- | --- | --- | --- | --- |
| Arbitrum | 26,185 | 8,645 | 4,829 | 1,334 (27.6%) | $34.04M |
| Avalanche | 4,928 | 1,506 | 1,079 | 337 (31.2%) | $9.57M |
| Optimism | 5,233 | 2,718 | 710 | 235 (33.1%) | $1.66M |
| Polygon (live, re-measure) | 10,018 | 2,878 | 1,653 | 725 (43.9%) | $12.10M |
| Base (live, re-measure) | 43,834 | 8,934 | 4,524 | 1,133 (25.0%) | $51.09M |
| Gnosis (live, re-measure) | 0 | 0 | 0 | 0 | dormant |

The three candidates together carry 2,906 borrowers and $45.3M in the band — the same density of need as the live networks. This closes the open measurement item for the expansion decision ([issue #3](../../issues/3)): demand is measured, not assumed. Per-event economics are measured too (issue #3, from the one real `protect()` tx and live gas): one protection costs $0.0153 on Polygon, $0.0078 on Base and ~$0 on Gnosis, so a keeper breaks even at ~$6.12 / ~$3.11 / ~$0 of repaid debt — a $200 repay nets the keeper ~$0.50 on Polygon, about 30× its gas.

Honest limits of the 13 Dec scan: it counts every wallet that changed debt in the window — bots and contracts included, no $200 floor — and reads each position's health at one block. Positions that did not move for 14 days are excluded, so the band counts are lower bounds. As a cross-check, Polygon's re-measure (725 users, $12.10M in band) matches the 10 Dec table above (608 users, $12.15M) within method noise; Base's larger total is dominated by one ~$30M position at 1.05–1.10 that the 10 Dec table's filters treated differently. Raw per-network data: [docs/demand-hf-band-2026-12-13.json](docs/demand-hf-band-2026-12-13.json), produced by [scripts/measure-aave-demand.mjs](scripts/measure-aave-demand.mjs) (zero-dependency Node 22, on-chain reads only).

## How AaveGuard works

The borrower signs a policy once; when their health factor drops under their trigger, any keeper may repay part of their debt with a flash loan and bring them back to their target, in one transaction.

1. **Sign-up, no gas.** The borrower signs two kinds of message: an EIP-712 policy (trigger, target, fee, slippage, nonce, deadline) and an EIP-2612 permit for each collateral aToken. The signatures are published; nothing goes on chain yet.
2. **Watch.** Keepers read the health factor of every signed borrower.
3. **Protect.** Under the trigger, a keeper submits the policy, the permits and the protection in one `multicall`. The guard flash-borrows the debt asset, repays part of the debt, takes collateral worth at most the repaid amount plus fee and slippage, and sells it through a ParaSwap or KyberSwap route.
4. **Checks.** The transaction reverts unless the borrower ends at or above their target and at most 10% above it. A keeper cannot deleverage more than the borrower asked for.
5. **Fee.** The fee is the borrower's own setting (capped at 3% in code; the public page sets 0.5%), paid only out of the surplus. Half goes to the keeper that protected, half to the project treasury.
6. **Off.** One transaction voids every unused signature and turns protection off.

Keeper slots: between the trigger and a lower "open line" (halfway to 1.0), only the holder of the current hourly slot may protect; below the open line anyone may. Slots are sold by open auction on the contract. This gives a keeper a protected window instead of a gas race.

| Network | Guard contract | Treasury |
| --- | --- | --- |
| Gnosis | [0xaa65…c098](https://gnosisscan.io/address/0xaa6570b091d77ad4c8154dd5bb4ade733ebac098) | [0x10b0…027c](https://gnosisscan.io/address/0x10b040a3e7358c767ba36cd0aeb94af965e3027c) |
| Polygon | [0xb5cb…85d0](https://polygonscan.com/address/0xb5cba7b66971ecd4c877b32e56e148430d4285d0) | [0xc2fa…1dba](https://polygonscan.com/address/0xc2fa16a451bcb4b626e71054da823ff22b019dba) |
| Base | [0xd323…4acb](https://basescan.org/address/0xd323471d27b1f5acba47dbccd0aeabc3c3db4acb) | [0xdc7e…195d](https://basescan.org/address/0xdc7e5fc1bedef5ad03fda015eb162f27d305195d) |

Live example on Gnosis, 9 Dec 2026: a borrower at health 1.40 was brought to 1.905; the fee was 0.0065 USDC.e and gas about $0.000005 ([transaction](https://gnosisscan.io/tx/0xd9129e5384d7b2197893225bb631964b7dc2ad5634c2f909f8d3820245848333)).

## Comparison with existing protection tools

AaveGuard is the only option here that needs no transaction to sign up, works on Gnosis and has no minimum size; on Base and the other networks DeFi Saver covers, DeFi Saver is cheaper per repay.

| Option | Aave v3 networks | Minimum | Cost per protection | Sign-up |
| --- | --- | --- | --- | --- |
| Liquidation (no protection) | all | none | 5–10% bonus on the collateral seized | none |
| [DeFi Saver Automation](https://help.defisaver.com/protocols/aave-v3/compatibility-and-automations) | Ethereum, Arbitrum, Optimism, Base | $500 debt on L2s, $30,000 on Ethereum | 0.05% automation fee + 0.01–0.25% swap fee + gas charged to the position | on-chain transaction |
| [Instadapp Protection](https://guides.instadapp.io/features/protection-automation) | Polygon, Avalanche (page from 2022) | $1,000 collateral on Polygon | 0.3–0.4% + gas on Ethereum | on-chain transaction |
| AaveGuard | Gnosis, Polygon, Base | none | borrower's fee setting (0.5% on the public page, any value 0–3%) + route slippage; the keeper pays gas | signatures only, no gas |

The fee is a policy parameter, not a constant. A platform that integrates AaveGuard can offer its users a lower fee, down to zero, and keep the keeper half of whatever it sets.

Sources: DeFi Saver [fees](https://help.defisaver.com/automations/fees) and [requirements](https://help.defisaver.com/automations/requirements-for-using-automation) pages, read 10 Dec 2026.

## Integration options

A platform can integrate in three depths; the smallest is a single link and takes no code.

| Depth | What the platform builds | What the platform earns | What the borrower gets |
| --- | --- | --- | --- |
| 1. Link | A "Protect" link beside the health factor, to `mnhmpnsw-ui.github.io/aave-guard/?net=<network>&address=<wallet>` | Retention: a reason to come back before a crash | Sign-up in two clicks on the public page |
| 2. Embedded sign-up | The EIP-712 policy and aToken permit signatures inside its own interface, with its own fee setting (0–3%) | The keeper half of every fee, if it also runs a keeper (depth 3) | Sign-up without leaving the platform |
| 3. Keeper | Runs the open keeper ([KEEPER.md](KEEPER.md)) for its own users, and may buy hourly slots | Half of each fee paid by the borrowers it protects; slot holders act first between trigger and open line | Protection by a party they already know |

Platform types that fit:

- **Position dashboards and portfolio trackers** show the health factor already; depth 1 or 2.
- **Wallets with risk alerts** can turn an alert into a one-tap sign-up; depth 2.
- **Interfaces and communities around Aave on Polygon and Gnosis**, where DeFi Saver does not operate; depth 2 or 3.
- **Keeper and searcher teams** that want flow without a gas race; depth 3.

No custody changes hands at any depth. The guard has no owner functions, no upgrades and no pause, so an integration cannot be changed under the platform.

## Trust and risk

The contracts are verified and tested against attacks on forks of the live networks, but they have not had an external audit; a partner should treat that as the main open risk.

- **Verified source.** All three guards are exact matches on Sourcify ([Gnosis](https://sourcify.dev/#/lookup/0xaa6570b091d77ad4c8154dd5bb4ade733ebac098), [Polygon](https://sourcify.dev/#/lookup/0xb5cba7b66971ecd4c877b32e56e148430d4285d0), [Base](https://sourcify.dev/#/lookup/0xd323471d27b1f5acba47dbccd0aeabc3c3db4acb)).
- **Tested.** Fork tests against the real Aave markets and swap routes showed eight attacks the contract refused: policy fields changed after signing, a policy signed by another key, an expired signature, 5% more collateral than allowed, a router set to the collateral token, a keeper over-repaying to inflate its fee, a fake pool, and a sign-up without the permit. The same runs checked that a keeper outside the slot is refused, that a used signature cannot be replayed, that a voided one fails, and that treasury funds cannot be taken.
- **Bounded by the contract.** Collateral taken is capped by Aave's own oracle value of the debt repaid plus fee and slippage; the final health must land between the target and 10% above it, or the transaction reverts.
- **Permits are allowances.** A borrower's aToken permit lets the guard move collateral, only inside the bounds above. A bug in the guard is the risk this creates; there is no admin key that could use it.
- **Liveness.** Protection depends on at least one keeper running and on a swap route existing at the moment of the drop. Today one keeper runs; more keepers, including partners', make protection more reliable.
- **No audit.** No third party has audited the contracts. A partner may want to fund or require one before depth 2 or 3.

## Proposed pilot

We propose a 30-day pilot at depth 1 or 2, measured by one number: how many borrowers who see the option sign up.

1. The platform adds the "Protect" link or the embedded sign-up for Aave v3 positions on Polygon, Base or Gnosis.
2. We run the keeper for every signed position during the pilot; the platform may run its own from day one.
3. Both sides see the same public numbers: signed policies, protections, fees and the treasury balance, all readable on chain.
4. After 30 days the platform decides whether to go to depth 3 and keep the keeper half of the fees.

The platform risks no funds and signs nothing on its users' behalf. The project asks only that the option is shown with the audit status stated plainly.

To discuss a pilot, open an issue in this repository.
