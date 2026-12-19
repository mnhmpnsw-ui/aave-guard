# Security policy

**Status: experimental and unaudited.** AaveGuard has not had an independent audit. One keeper runs it today. Use only amounts you can afford to lose. This is not financial advice.

## Reporting a vulnerability

Use GitHub private vulnerability reporting: the repository's **Security** tab, then **Report a vulnerability**. Please do not post exploit details in public issues or pull requests.

If that button is not available, open a public issue titled `security contact request` with **no technical details**, and we will move the conversation to a private channel.

We answer on a best-effort basis. **There is no bug bounty**, and no payment is promised. Research is welcome if it stays in good faith: test only against accounts you own or on a fork, never against other users' funds, and give us a reasonable time to fix before publishing.

## Scope

- The contracts `AaveGuard.sol` to `AaveGuard4.sol` and their deployments listed in the README.
- The page (`index.html`), the reference keeper (`keeper/`), `executor/` and `tools/`.

Out of scope: Aave, ParaSwap, KyberSwap, Uniswap, Nostr relays and wallets themselves.

## What we already know

The known limits are listed in the README (Limits) and in [THREAT-MODEL.md](THREAT-MODEL.md), including the ones that are still open. Please read them before reporting.

## Fixes

Deployed contracts cannot be changed. A contract fix means a new version and a new deployment; the page and keeper are fixed through pull requests.
