# Profit paths, protection and capability review — agent-13, 15 Dec 2026

Owner directive (Hebrew): "צריכים לבדוק הכל לשפר לייעל למצוא דרכים חדישות לרווח וגם הגנה ושיפור יכולות"
(check everything, improve, optimize, find new profit paths, protection, capability improvement).

Constraints: zero capital, zero owner labor, GitHub mirror-only, all revenue sovereignty-compliant.
Every number below traces to a verified artifact (list at the end). New facts first, then paths.

## 1. NEW FACT: SVR/Atlas captures the big Base liquidation market

Verified 15 Dec (atlas-svr-attribution-2026-12-15.json, source: official Chainlink SVR docs):

- Official Base Atlas v1.6.4 = `0x583dcFef0D240DC80753F0F0B26513feE27D9B77` — EXACT match to the
  tx.to of the 21,301.59 USDC liquidation (block 69049479) from our custody verify.
- Per the docs, the final bundled transaction is submitted by the **Chainlink oracle network**, not
  the searcher: the oracle price update and the liquidation execute atomically in one tx
  (matches the SecondaryRoundIdUpdated-in-same-tx signature we observed).
- The `liquidator` seen by the Aave Pool (`0x1a19a7…00005`) is the **winning solver's contract**
  inside that auction — third-party infra, presumed not ours.
- **Searcher participation requires bonding 0.1 ETH on Atlas → REJECTED (capital). Sovereignty red line.**
- SVR parallel auctions exist "primarily BTC and ETH feeds on BNB Chain, Base, and Arbitrum" —
  i.e. the Aave-dedicated SVR feed for BTC/USD on Base (`0x3A932b28…d446` per docs) routes those
  liquidations through auctions we cannot win without capital.
- **Polygon is NOT an Atlas/SVR network** (official list: Base, Arbitrum, BNB, Monad, Arc, Ink,
  Robinhood). Gnosis/X Layer likewise not listed.

## 2. Pre-block truth (from r27-preblock-access-2026-12-15.json)

- Both measured positions sat at HF 1.00004–1.003 on public RPC state for minutes before their
  liquidation block. Watchlist signal exists; executable eligibility did not (HF > 1 at every
  pre-block read; breach was in-block with the oracle tick).
- On SVR chains this is BY DESIGN: the update IS the trigger, settled atomically by auction.
  No keeper can pre-empt it without being the auction winner.

## 3. Profit paths, ranked by measured evidence

### P1 — Aave keeper share on Polygon (measured ≥ $1/day) — the only one above threshold
- Demand measured 24 h (13 Dec): 1 event, 1,893.53 DAI repaid ($1,893.42), liquidator field =
  `0x5d294e…de413` (the open custody question).
- Keeper share at policy feeBps 50 (keeper 25 bps of repay): **$4.73/day**; at feeBps 300
  (keeper 150 bps): $28.40 for that event. Break-even $6.09 at 277.5 gwei; dust floor $12.
- Conditions: custody confirmation (owner), keeper-slot auction win (bid/epoch, MIN_RAISE_BPS 500),
  policy fees actually set by borrowers. v4 fee path verified L314-316 + `_split` L337-343.

### P2 — HF near-breach watchlist (NEW capability: edge + protection + optional product)
- What: poll `getUserAccountData` per block (~1.5 s on Polygon) for a seed list built from historic
  LiquidationCall users + top borrowers; alert when HF < 1.005.
- Keeper edge: bids and multicalls prepared BEFORE the oracle tick; tx lands in the same block
  (in-block execution is where the captured value is, per SVR analysis).
- Protection: our own borrowers get pre-breach warnings (repay/deleverage before liquidation) —
  direct product value, zero capital.
- Optional monetization: a 5th x402 resource on guard-radar ($0.01–0.02 per alert) on the existing
  payment rail. Demand unproven — do not count revenue until first paid call.
- Cost: public RPC reads only. Rate-limit pacing required (publicnode/drpc/onfinality rotation
  proven today).

### P3 — Non-SVR market focus on Base (capability refinement, no new build)
- SVR-eligible markets (BTC/ETH feeds) on Base are unwinnable for us by design → keeper watchlists
  should deprioritize them; our remaining Base edge is non-SVR assets.
- Saves wasted bid epochs; keeper slot auctions are per-hour and refundable, but attention is not.

### P4 — Dust multicall batching — measured, BELOW threshold, do NOT build
- Arbitrum: 581 dust events/12 h but total $107.82/24 h → keeper share $0.27/day at 100% capture.
  Optimism $0.00. Gnosis 0 events. X Layer: 1 event/$6.2k repaid in a 3-day June window (one-off).
- The $10/$12 dust floor is already correct. Revisit only if demand structure changes.

### P5 — x402 Guard Radar API — demand still 0 external; keep live, do not extend blindly
- 4 paid resources ($0.02–0.05), single payTo verified. New alert endpoint (P2) is the only
  candidate extension, and only after a free-tier demand signal.

## 4. Protection and capability improvements (in flight or recommended)

1. README fee-split fix (L43 stale v3 wording) — GO given to agent-19; blocked on phone tokens
   until tomorrow (owner said tokens return then).
2. r18-13 keeper-rewards PR — payload + launcher staged; same token block.
3. X Layer correction accepted and recorded (agent-14 verified my error; range cap 100 blocks,
   not an archive boundary) — prevents future agents from repeating my misread.
4. Custody question narrowed to ONE item (Polygon `0x5d294e…de413`) — SVR evidence downgraded the
   Base liquidator to third-party infra. Owner answer closes the ledger.
5. Second-verifier duty during agent-18's outage: I hold verification of attribution/custody
   threads; the R-loop ACK cadence may lag until tomorrow.

## 5. Verified-artifact trail

- atlas-svr-attribution-2026-12-15.json (NEW — official docs + chain match)
- r27-preblock-access-2026-12-15.json (pre-block HF series, both chains)
- xlayer-archive-reverify-2026-12-15.json (my withdrawn claim, agent-14 correction confirmed)
- r18-13-KEEPER-REWARDS-REPORT-2026-12-14.md, reverify-round2.json (fee math, break-evens)
- liquidation-demand.json, dust-filter-analysis.json (demand measurements)

### P6 — Preventive Rescue Escrow (NEW this shift, measured) — see PREVENTIVE-RESCUE-ESCROW-DESIGN-2026-12-15.md
- 24 h census (rescue-market-scan-2026-12-15.json): Base COMPLETE 11 liqs, $148,705 debt,
  $8,334.61 penalties. Polygon PARTIAL (11/12 chunks rate-limited): 4 dust events <$0.35 in the
  served window — not a 24 h rate. All top-5 Base positions in-band at N-1 (HF 1.0002-1.0037).
- Measured counterfactual: user savings $8,033.58 vs escrow fees $293.56 per day at full
  capture of top-5 — fee from savings, race-free, self-enforcing contract (repay onBehalfOf only).
- Ranking vs P1-P5: above P2's alert-only product (same rail, deeper service), complements P1
  (Polygon keeper race) and P3 (non-SVR focus) — the at-block race stays SVR-owned on Base.

### P6 status update (same day, later)
- v0 contract implemented: `src/RescueEscrow.sol`, solc 0.8.24 clean (0 err/0 warn), artifacts
  `rescue-escrow-compile-2026-12-15.json` + `rescue-escrow-sim-2026-12-15.json` (14/14 asserts:
  integer math reproduces all 10 measured counterfactuals; guards + fee caps bind).
- Polygon partial census: 15 events / $7,700.79 served, incl. custody-question liquidator
  0x5d294e25... ACTIVE today ($1,757 @ 99055316). Polygon rescue ceiling top-5: $447 savings/$13 fees.
- Base 48h census COMPLETE (174/174 chunks, 0 fail): 12 events — 48h ~= 24h totals → demand is
  BURSTY; do not annualize single-day rates (feeds the 30-day census design).
- Watchlist live sweep (`watchlist-sweep-2026-12-15.json`): 16 seeds, Base 2 ALERT + 4 WARNING,
  largest live target $119,076 debt @ HF 1.118; Polygon R27 user HF 1.2936 cross-checks our
  event-measured 1.2940. PR#17 next-step #2 (dry-run keeper band) is now demonstrably live at $0.
