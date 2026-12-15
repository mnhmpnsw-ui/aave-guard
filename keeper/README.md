# reference-keeper — an open AaveGuard4 keeper

A complete, zero-dependency (Node 22+) reference implementation of [KEEPER.md](../KEEPER.md): watch
borrowers who opted in, and when one falls under their trigger, repay part of their debt with a flash
loan before liquidation — earning half the fee.

**Safety by default: it is a dry-run tool out of the box.** Nothing is ever broadcast without `--send`
plus a funded key in an environment variable (`--key env:NAME` — never on the command line, never
printed, never logged).

## Commands

```bash
node reference-keeper.mjs selftest            # crypto vectors + live chain reads (read-only)
node reference-keeper.mjs status --net polygon
node reference-keeper.mjs watch --net all --once        # one dry-run pass over all networks
node reference-keeper.mjs watch --net polygon --poll 20 # loop
node reference-keeper.mjs watch --net all --once --watchlist wl.json  # + candidate addresses from a feed
node reference-keeper.mjs hunt --net all --once             # liquidation-executor, dry-run (issue #6)
node reference-keeper.mjs hunt --net gnosis --scan-blocks 50000 --from-liq  # discover + size, no send
node reference-keeper.mjs bench --net all                   # measured skew/throughput/gas-race (read-only)
# real money path (only after your own review + testing):
node reference-keeper.mjs watch --net polygon --send --key env:KEEPER_KEY
node reference-keeper.mjs hunt  --net polygon --send --key env:LIQ_KEY --i-understand-direct-liq
```

## How it works (KEEPER.md, step by step)

1. **Find policies** — Nostr kind-30078 sign-ups (tagged `aave-guard4`) plus on-chain `PolicySet` logs
   (default window: last 30,000 blocks; widen with `--blocks N` or pin `--fromBlock N` to the guard's
   deployment block). Relay events are advisory only: every sign-up is verified on chain with an
   `eth_call` of the guard's `multicall([setPolicyBySig…, permitCollateral…])` before it is trusted.
   `--watchlist file.json` (`{"chain": [addr,…]}` or `[{"chain":"…","address":"…",…}]`) adds candidate
   addresses from an external feed (e.g. a near-liquidation feed): the feed only discovers — every
   address is still verified on chain before the keeper acts on it. Log-scan chunks retry once and
   then fall back to the second provider, so a flaky endpoint cannot silently shrink coverage.
2. **Watch health** — the guard's `health(pool, user)` view. The money path (health, policy,
   `getUserAccountData`) is answered by TWO independent providers at the SAME pinned block; a
   divergence aborts the action instead of guessing (`--rpc2 net=url` to override the built-in
   second provider; public endpoints rate-limit). No cross-check, no action — by design.
3. **Size the job (and refuse unprofitable ones)** — the KEEPER.md formula, verbatim
   (`aim = min(target+0.1, target×1.05)`, `buf` = (fee+slip)×0.55/10⁴, flash premium 0.05%),
   collateral/debt picked from the user's Aave configuration (largest collateral with a liquidation
   threshold, largest variable debt, oracle prices). Supply-only reserves (ltv=0) are skipped as
   collateral. The fee is surfaced CAPPED at the surplus (`fee = min(repaid × feeBps, bal − owe)`
   in `executeOperation`). Then the break-even gate prices the keeper's own gas live:
   `eth_gasPrice × 879,448 gasUsed (the one real protect(), issue #3) × the gas token's
   Aave-oracle USD price`; a job is skipped unless the keeper half covers `margin × that cost`
   (`--min-margin R`, default 1.5). This is also the dust filter: a 24 h LiquidationCall scan
   (agent-13, issue #3) found 100% of observed liquidations below $5 with a $0.148 median debt —
   every one of them fails this gate by construction, not by a magic threshold. If the gas token
   cannot be priced, the target is skipped (fail-closed). Measured gas tokens: Gnosis pays XDAI
   (WXDAI `0xe91D…a97d`, oracle $1.00), Polygon's `0x0d500B…` is now **WPOL** after the in-place
   MATIC→POL migration (oracle $0.062 on 13 Dec 2026), Base pays ETH (WETH `0x4200…0006`,
   oracle $1,484.77).
4. **Route the sale** — ParaSwap (now the Velora API, api.velora.xyz): quote via `GET /prices?network=…`
   and build via `POST /transactions/{chainId}?ignoreChecks=true` (the balance check is meaningless in a
   flashloan flow — the collateral arrives during execution). The built router must equal one of the
   guard's two fixed routers (`routerA`/`routerB`), otherwise the plan is skipped.
5. **Simulate, then send** — the full `multicall([permitCollateral…, setPolicyBySig, protect])` is
   `eth_call`-simulated first; a revert is reported, never sent. With `--send`, the transaction is
   signed (EIP-1559, secp256k1 ECDSA + RLP implemented in-file) and broadcast.

## hunt — liquidation-executor mode (issue #6)

`hunt` implements issue #6's measured verdict ("be the winner, not the toll booth"): the keeper can
DISCOVER, SIZE and — only behind explicit operator gates — SEIZE liquidations directly on the Aave v3
Pool. Dry-run by default, like everything else here.

1. **Discover** — `Borrow` events over `--scan-blocks` (the topic is proven per chain in the selftest,
   never assumed), plus the operator `--watchlist`, plus `--from-liq` (users already liquidated in the
   window — they re-borrow).
2. **Batch health scan** — one `multicall3.aggregate3` `eth_call` per `--batch` users (default 40);
   measured 115–290 users/s per chain.
3. **Seize band** — `hf < band` (`--band`, default 1.05) AND debt > `--min-debt-usd` (default $25).
4. **Re-verify on the money path** — every flagged user is re-read cross-checked on BOTH providers at
   a pinned block; stale or recovered candidates are refused (proven live: 3 flagged polygon
   candidates had all recovered and were refused — fail-closed works).
5. **Seize plan** — close factor 0.5, operator cap `--max-seize-usd`, bonus read from the pool's own
   packed config word (polygon WBTC +8.5%, gnosis +10%, base +5%).
6. **Break-even gate** — gross profit must cover `margin × live gas cost` (our measured 879,448-gas
   path).
7. **Rehearse** — `eth_call` of the exact `liquidationCall` (`--sim-from ADDR` rehearses with a funded
   address for a true state check).
8. **Send** — direct `Pool.liquidationCall` ONLY with `--send --key env:VAR --i-understand-direct-liq`.
   The Pool pulls the debt tokens, so the operator approves the Pool for the debt asset first. The
   guard contract is NOT used for hunting (it only flashes for policy-holders); a flash-backed
   executor contract is the planned next step, not a hidden assumption.

`bench` (read-only) measures rpc↔rpc2 head skew, discovery and scan throughput, cross-call latency
and the gas-race cost at 1×/2× bid. Measured 14 Dec 2026, live: head skew 0 blocks on all three
networks; scan 290 (gnosis) / 195 (polygon) / 115 (base) users/s; cross-check AGREE in 472/196/343 ms;
our liquidation tx costs ≈$0 (gnosis) / $0.0148 (polygon) / $0.0078 (base); full discover→scan→
verify→plan cycle < 4 s. Hunt dry-runs found a calm market: gnosis 2,577 candidates → 0 in band;
polygon 85 → 3 flagged → all 3 refused by the re-read (recovered).

## Pool-API guard: canary + D2 word-consistency (2026-12-15)

Every cycle now proves the Pool's `getUserAccountData` API is alive and SANE before acting on it:

1. **GUR canary** — one zero-cost `getUserAccountData(address(0))` probe per cycle. A revert means the
   pool API is degraded (measured to be endpoint allowance, not chain state) → the cycle is refused
   loudly (fail-visible) instead of scanning blind-green. Measured canary semantics (all 3 chains):
   `address(0)` holds real aToken dust with **debt=0 → the pool correctly answers HF = 2²⁵⁶−1** — so
   the invariant is "call succeeds AND debt=0 ⇒ HF_MAX", never "all zeros".
2. **okRate** — each multicall3 batch reports `okRate = ok/total`; two consecutive 0-rates on a
   non-empty cohort raise `poolApiDegraded` in the log (agent-13's gate).
3. **D2 word-consistency** — for every row with `coll>0 && debt>0`, HF is fully determined by the same
   response's healthy words: `expected = coll·(lt/1e4)/debt`. If `|hf − expected|/expected > 1%` the
   answer is internally inconsistent → flagged `poolApiPhantom` and skipped, fail-closed. The same
   check runs on the MONEY PATH even after the dual-provider AGREE (agreement cannot rule out a
   correlated error). Measured on 15 Dec (10 rows × 3 chains): dev ≤ 0.012% everywhere — the guard is
   defense-in-depth, not a revenue item.
4. **NO_DEBT / NO_COLL branches** — `debt=0 ⇒ HF_MAX` is the CORRECT answer (never phantom);
   `coll=0` has nothing to guard or take.

**Erratum on record:** an earlier report of a "phantom HF≈0 epidemic" was our own decoder bug —
research scripts read word 4 (LTV, bps: 8100/8000/7300…) as if it were HF; word 5 is healthy
everywhere measured. The keeper itself always decoded word 5 correctly. The D2 guard was retained
because the consistency identity it checks is how Aave itself computes HF (measured dev ≤ 0.012%).
Artifacts: `uad6-verify-2026-12-15.json`, `erratum-phantom-2026-12-15.json`.

## Two decode fixes on the money path (2026-12-16, measured)

A compositional HF reader (balances + `Pool.getConfiguration` + AaveOracle prices — no GUR) built to
cross-validate `getUserAccountData` reproduced GUR **exactly** on the 4 live income targets (dev
≤ 0.000002%, 3 chains) — and in doing so exposed two latent sizing bugs, both fixed:

1. **v3 bitmap layout was SWAPPED.** `getUserConfiguration` in Aave **v3** packs **debt at bit 2i,
   collateral at bit 2i+1** — the opposite of the v2 shape the code decoded. Derived from measured
   bitmaps against measured balances on live users in all 3 chains (0 mismatches, 0 spurious bits):
   base victim bits{1,12,13} = coll(WETH i0)@1, coll+debt(USDC i6)@13+12; polygon 0x756dd bits{7,9,15,40};
   gnosis 0xa0813 bits{1,3,5,6,14,15}. The old decode mis-flagged reserves → on polygon-style positions
   `largestPositions` could find **no usable collateral/debt pair at all** (both the protect sizing and
   the seize plan use it). The balances were never wrong — only the bitmap.
2. **The reserve-words scan for lt/lb is fragile across pool versions and blocks.** On base the
   back-to-front scan over `getReserveData` words flipped to a different word between two blocks and
   returned lt≈2460 for WETH (real lt 8400). The money path now reads `Pool.getConfiguration(asset)`
   directly (ltv bits 0-15, lt 16-31, lb 32-47) and keeps the old scan only as an independent
   cross-check: a disagreement between the two refuses to size (fail-closed).

Artifacts: `hf-compositional-2026-12-16.json` (v3 run, the raw bitmap evidence),
`hf-compositional-2026-12-16-v4.json` (exact match). Selftest gained a bitmap-layout fixture and a
`cfgDecode` fixture; `selftest --net base` exit=0 (16 Dec).

## Test status (2026-12-13, live chains)

Tested live (read-only): keccak-256 and selector vectors; secp256k1 G-multiple vectors (k=1,2,3
against the published curve points); ECDSA sign → signer recovered the way geth does (EIP-2 low-s
enforced); guard/pool/treasury/router getters on Gnosis, Polygon and Base; reserves list;
`getReserveData` aToken word (the same trick the guard uses); packed liquidation-threshold decode
(Polygon WETH: ltv 8000 / lt 8300 / lb 10500); oracle prices (incl. each network's gas token);
`getUserAccountData` ↔ `guard.health` cross-check; slot/epoch/policy reads; sign-up `eth_call`
verification (fake signatures refused by the chain); relay scan; ParaSwap/Velora quote +
transaction build with a synthetic job (the built router matched the guard's `routerA`); the
second provider (`rpc2`) on all three networks; measured block times (gnosis 5.10 s/block → a
30,000-block window ≈ 42.5 h of history, polygon 1.50 s ≈ 12.5 h, base 0.20 s ≈ 1.7 h — the
window is displayed in honest measured hours, never assumed).

2026-12-14 update: multicall3 `aggregate3` live batch on all three networks, the `Borrow` event
topic proven per chain, the liquidation bonus read from the pool's packed config word per chain,
and the `hunt`/`bench` dry-run measurements above — selftest 0 FAIL.

Fixed on 13 Dec 2026 before release (caught by the selftest): the EC `addE` formula was wrong
(replaced with the complete add-2007-bl form, verified against curve vectors), `powMod` lacked the
`m = Pp` default (broke `affine`), ParaSwap's rebrand to the Velora API (new endpoints), and the
broadcast path now re-estimates gas on the node and refuses to send if the estimate reverts.

Fixed on 13 Dec 2026 after the second agent-13 audit round (all verified live on the three
networks): (1) the break-even gate (step 3) — the ECONOMICS line used to only print the
numbers; (2) measured block times replace any assumed constants; (3) dual-provider cross-checks
on the money path; (4) the aToken is no longer taken from `getReserveData` word index 8 on trust.
Each candidate (index 8 on the six deployed pools, index 7 on legacy v3.0–3.2 releases where the
`id` field shifted the layout) must prove itself on chain: `UNDERLYING_ASSET_ADDRESS()` must
return the exact reserve asset (binds candidate → reserve), with `PERMIT_TYPEHASH()` (0x30adf81f…)
as fallback for legacy tokens that lack the first call. No candidate passes → the keeper fails
closed and refuses to act. The selftest proves the discriminator live on all three networks — it
binds the resolved aToken to its reserve and rejects a non-aToken contract (the guard itself).

Also measured and corrected: Polygon's gas token at the old WMATIC address
`0x0d500B…` now reports symbol `WPOL` ($0.062) — the MATIC→POL migration happened in place, so
the address is unchanged but the asset is not; and Gnosis's aave-address-book `WETH_UNDERLYING`
(`0x6A023C…`) is bridged WETH ($1,481), NOT the gas token — XDAI gas is priced via WXDAI
(`0xe91D…a97d`, $1.00).

**Not yet tested** (needs a real signed position — marked TODO-PROVE in the code): a full `protect()`
simulation end to end, and the broadcast path with a funded key. Run `selftest` yourself before
trusting anything.

## Notes and limits

- RPCs and relays are public and configurable in `CHAINS`/`RELAYS` at the top of the file. Two of
  the five relays (relay.snort.social, relay.damus.io) were unreachable from one sandbox network;
  the scanner treats unreachable relays as absent, and the on-chain log scan is the authoritative
  source anyway.
- The keeper earns half the fee; the keeper slot auction (KEEPER.md "The slot") is respected: in the
  upper half of the band only the current hour's holder may protect. Break-even repay sizes per
  network were measured on 13 Dec 2026 in aave-guard issue #3 (~$6 on Polygon, ~$3 on Base, ~$0 on
  Gnosis at the 0.5% page fee) — protect smaller positions only with a higher borrower-signed fee
  (the contract caps feeBps at 300).
- The code is unaudited and is a reference implementation, not a production service. Review it
  before running it with a key. This is not financial advice.
