# Threat model (AaveGuard v4)

Sources: code reads of `AaveGuard4.sol`, the page and the keeper, plus public documentation. Status values: **accepted** (known, documented), **open**, **page-only** (mitigated in the page, not in the contract), **unverified**. No independent audit exists.

## What is protected, from whom

Borrowers' deposits and debt on Aave v3 (Gnosis, Polygon, Base) against: a dishonest or buggy keeper, other users of the contract, network observers, a compromised page, and market conditions.

## Trust assumptions

- Aave's pool and price oracle behave correctly.
- The two swap routers fixed at deployment (ParaSwap, KyberSwap) are honest. The swap calldata comes from the keeper.
- The borrower's wallet shows what is signed. The contract has no owner functions, no upgrade and no pause.
- Nostr relays are only a mailbox: a signature is checked on chain, a relay can drop or delay a sign-up but not forge one.
- GitHub hosts the page; RPC providers see the addresses that are read.

## Threats

| # | Threat | What stops it | Status |
|---|---|---|---|
| T1 | A keeper takes more collateral than needed | Collateral taken is capped at the oracle value of the debt repaid times (1 + fee + slippage); health must end at or above the target and at most 10% above it | accepted: the borrower's worst total cost is fee plus slippage (1.5% at the page's settings) |
| T2 | An old signed policy overrides a newer choice | The page sends `setPolicy` and `bumpNonce` together; the off button voids unused signatures | open in the contract (a direct `setPolicy` does not void them in v4); page-only |
| T3 | The page asks permits for assets the user did not mean as collateral | The oracle cap and the target apply to any asset the keeper picks | open: the page requests permits for every aToken with a balance and the contract does not check the collateral flag |
| T4 | The slot holder blocks other keepers | Others may act once health is below the halfway line to 1 | open: exclusivity lasts between the trigger and that line; a 1-wei bid can hold an hour |
| T5 | A sandwich or thin market makes the swap fail or cost more | The take cap and the target check; the call reverts instead of overpaying | accepted: protection can fail when price impact is above about 1.5% at the page's settings |
| T6 | Oracle failure or manipulation | None beyond Aave's own | accepted dependency |
| T7 | Re-entrancy or a stuck "busy" state | One protection at a time; callbacks only from the pool; state reset on every path | code read only by several reviewers |
| T8 | A position that can reach its target only by repaying everything | The call reverts, nothing moves | accepted: that borrower stays exposed |
| T9 | The only keeper is offline | A reference keeper is published for others | open: one keeper on a phone |
| T10 | Privacy: the policy, the permits and the address are public on Nostr | Stated on the page | accepted |
| T11 | The served page differs from the reviewed one | A content security policy limits scripts and connections; no third-party scripts | unverified: whether Pages serves `main` or `gh-pages`; the CI job writes data to `gh-pages` |
| T12 | Referral and fee split surprise the user | Shown on the page | accepted: the referrer is fixed for good once set |
| T13 | Tools run in CI with write access to the page branch | Only reviewed scripts from `main` | open: do not persist credentials in the first checkout |
| T14 | The at-risk table misleads | Data age is shown | open: eMode accounts are excluded as a whole, only borrowers of the last 14 days are scanned, and a failed chain can keep old rows under a fresh timestamp |
| T15 | Aave changes its liquidation logic | None | open: re-review on every Aave upgrade (flash-loan and liquidation changes were proposed for v3.7 and v3.8) |
| T16 | Legal and regulatory: a service that takes fees from users in several jurisdictions, described as "protection" | Disclaimers: unaudited, not financial advice | unverified: no legal review has been done; the owner decides |

## Not covered

Wallet security, Aave governance, bridges, tokens that misbehave, and anything outside the three networks.
