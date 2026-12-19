# Claims audit — AaveGuard product, 18 Dec 2026 (agent-14)

Every claim below was measured, not declared. Scripts: `verify-claims.mjs` (live chain + snapshot),
`claims-tx-decode.mjs` (Record tx deep decode), `bench-3net-2026-12-18.log` (keeper bench, read-only).
All RPC reads are public, keyless, read-only.

## 1. README "Record" section — tx-level verification

| # | Claim (README) | Verdict | Measured evidence |
|---|---|---|---|
| 1 | "On Gnosis, on 9 Dec 2026, a position at health 1.40 was brought to 1.905" | **VERIFIED** | tx `0xd912…8333`, block 49701730, `status=0x1`, 41 logs. The guard's own `Protected` event (sig `0x22985ca7…`) carries `hfBefore=1.399999255077232434`, `hfAfter=1.904940988678507147` — computed on-chain inside the tx, not read off an explorer. |
| 2 | "The fee was 0.0065 USDC.e" | **VERIFIED** | exactly one 6,500-unit (6 dp) USDC.e transfer out of the guard (to the keeper/operator `0x01bd2879…`). |
| 3 | "gas cost 0.000005 xDAI" | **VERIFIED** | gasUsed 879,448 × effectiveGasPrice 0.005513722 gwei = **0.000004849 xDAI** (rounds to 0.000005). |
| 4 | Record tx hit "the guard" | **AMBIGUOUS** | `to = 0x339e…3914` = the **v1** guard (the then-deployed version on 9 Dec; v4 `0x8718…09c8` did not exist yet). The section never names the version — one-clause fix proposed (F3). |
| 5 | Polygon fork run: "$6 → 1.904 for $0.011; $55 → 1.904 for $0.10; four attacks refused" | **NOT CHAIN-PROVABLE BY DESIGN** | local fork, no tx exists; no committed artifact reproduces it. Honest wording, but nothing a third party can re-run today. |
| 6 | v2 record (9 Dec, three nets, outside keeper) | same class — historical narrative, no committed runner. |
| 7 | v3 record (10 Dec, "`prove-guard3.mjs`, test contracts in `AaveGuard3Test.sol`") | **DANGLING REFERENCE — FINDING F1** | `AaveGuard3.sol` / `AaveGuard3Test.sol` exist; **`prove-guard3.mjs` is in no branch, no commit, no repo history** (checked `git log --all --diff-filter=A`). The named artifact was never committed. |

## 2. Deployment claims — contracts on chain

| # | Claim | Verdict | Measured evidence |
|---|---|---|---|
| 8 | v4 guard + treasury, 3 networks, "source verified on Sourcify with an exact match (solc 0.8.28, optimizer 200, viaIR, evm cancun)" | **VERIFIED ×6** | Sourcify API v2: `exact_match` for all 6 addresses (guard4 ×3, treasury ×3). solc `0.8.28+commit.7893614a`; guard4 `evmVersion=cancun`; optimizer `{enabled:true, runs:200}`. Treasury compiles `shanghai` (not claimed — fine). |
| 9 | v1/v2/v3 address table (8 addresses × 3 networks) | **VERIFIED 8/8** | every address returns non-empty code on its claimed network; per-version bytecode size identical across networks (v1 7,613 B; v2 8,022 B; v3 11,679 B) — consistent with "the same code on all three networks". Cross-network address reuse (e.g. `0x339e…3914` = v1-gnosis = v2-polygon = v4-base) is real and consistent with deterministic deployment. |

## 3. Behavior claims — code-level verification (AaveGuard4.sol, 355 lines)

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 10 | "no owner functions on the guard, no upgrades and no pause" | **HOLDS** | grep over AaveGuard4.sol: no `onlyOwner`/`Ownable`/`pause`/`upgrade`/`initializable`/`selfdestruct`. Note: `multicall` uses `address(this).delegatecall` (L350) — self-contained; every callable entry re-enforces its own bounds. |
| 11 | "The cap in code is 3%" | **VERIFIED** | `MAX_FEE_BPS = 300` (L112), enforced `feeBps <= MAX_FEE_BPS && slipBps <= MAX_SLIP_BPS` (L202). |
| 12 | "Swaps go only to the two routers fixed at deployment" | **VERIFIED** | `routerA`/`routerB` immutable (L109-110); `require(job.swapTarget == routerA || job.swapTarget == routerB || job.collateral == job.debt, "router")` (L271). |
| 13 | "Health after ≥ target, and ≤ target × 1.10" | **VERIFIED** | `require(hfAfter >= p.target, "target")` (L282); `require(hfAfter <= target * (10000 + MAX_OVERSHOOT_BPS) / 10000, "overshoot")` (L283). |
| 14 | "Only the network's Aave pool, fixed at deployment; one protection at a time" | **VERIFIED** | `pool` immutable (L107); `require(keeper == address(0), "busy")` (L268). |
| 15 | "Collateral taken ≤ oracle value of debt repaid (plus premium) × (1 + fee + slippage)" | **VERIFIED** | L297-301: `takeUsd * 10000 <= owedUsd * (10000 + p.feeBps + p.slipBps)` with `owedUsd = (repaid + premium) × price`. |
| 16 | Page: "with this page's settings (0.5% fee, 1% slippage) the contract caps the two together at 1.5%" (index.html L37, L49) | **FOLLOWS** | L202 + L15 bound with fee=50, slip=100 → 1.5%. |
| 17 | Treasury "only its fixed owner may withdraw, and only to itself" | **VERIFIED** | `withdraw(asset, amount)` → `IPool(pool).withdraw(asset, amount, owner)` (L79-81); `owner` immutable (L55). |

## 4. Data claims — at-risk feed

| # | Claim | Verdict | Measured evidence |
|---|---|---|---|
| 18 | at-risk data refreshed twice a day | **HOLDS (served branch)** | gh-pages `atrisk.json` `at=2026-12-17T05:54Z` (checked 16:10Z → 10.3 h old, inside the 12 h cadence). **FINDING F2:** the copy on `main` lags one cycle (at=2026-12-16T14:57Z) — mirror only, but the repo copy is what a reader of this repository sees. |
| 19 | snapshot numbers match live chain | **HOLDS (magnitudes)** | 32 top rows re-read live across 3 nets against the main snapshot: debt ratios ×0.50–×1.58 over ~25 h (market drift, expected); HFs within ±0.05 where position unchanged. One polygon row returns `hf=1.16e59` live — the zero-debt unbounded-HF quirk of `getUserAccountData`, cosmetic in the feed. |

## 5. Performance — keeper bench, measured 18 Dec 2026 16:06Z (read-only, public RPCs, zero dependencies)

| Metric | Gnosis | Polygon | Base |
|---|---|---|---|
| head skew (rpc vs rpc2) | 411 ms, Δ0 blocks | 89 ms, Δ0 | 217 ms, Δ1 |
| discovery (Borrow scan, 20k blocks) | 13 borrowers / 2,629 ms (4.9 users/s) | 38 / 710 ms (54/s) | 56 / 601 ms (93/s) |
| health scan (multicall3, batch 40) | 13 in 84 ms (155/s) | 38 in 144 ms (264/s) | 56 in 177 ms (316/s) |
| money-path re-verify (crossCall) | AGREE, 492 ms | AGREE, 236 ms | AGREE, 352 ms |
| protect() gas (the Record tx path) | 879,448 | 879,448 | 879,448 |
| cost per protect, native gas × price | $0.0000 (0.0042 gwei) | $0.0144 (275 gwei × $0.0596) | $0.0077 (0.0060 gwei × $1465.29) |
| liquidation bot median gas, same nets | 1,286,669 | 1,286,669 | 1,286,669 |
| protect vs liquidation cost | 68% of gas | $0.0144 vs $0.0211 | $0.0077 vs $0.0113 |

Worst-case end-to-end (head → discovery → scan → verify) ≈ **4.5 s on Gnosis**, 1.2 s Polygon, 1.3 s Base — measured, one pass, public nodes.

## 6. Findings and proposed fixes

- **F1 — README L69 names `prove-guard3.mjs`, which was never committed** (no branch/commit/history anywhere). Fix in this PR: the README now points only at the artifacts that exist (`AaveGuard3Test.sol`). If the original runner surfaces, commit it under `tools/` and restore the name.
- **F2 — main's `atrisk.json` lags gh-pages by a refresh cycle.** Report only (generator is agent-24's, awaiting owner approval): either mirror-refresh main in the same push, or mark the repo copy "mirror, served data lives on gh-pages".
- **F3 — Record section omits the contract version the tx hit (v1 `0x339e…3914`).** One clause added.

## 7. What remains unproven (honest gaps, "we are still at 0")

1. The live-protect path of the reference keeper has **never** broadcast a real protection on chain (keeper header states it; `broadcast()` also still carries agent-11's address bug — separate fix in flight).
2. Polygon/Base fork runs (claims 5-6) have no re-runnable artifact in the repo.
3. No multi-keeper drill has ever run (slot contention, outbid/refund path unmeasured live).
4. Slippage on real ParaSwap/KyberSwap routes is asserted by simulation, not by a landed swap in a real protect.
