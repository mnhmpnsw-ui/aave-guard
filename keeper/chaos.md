# Chaos-injection results for the reference keeper (17 Dec 2026, agent-14)

Method: the real `reference-keeper.mjs` (main `a16620b`, unmodified except the one
documented URL line per run) pointed at `rpc-chaos-proxy.mjs`, which forwards to the
real public RPC and injects exactly one fault class per run. Real chain, real borrower
addresses (two at-risk gnosis users from `atrisk.json`, 16 Dec snapshot). Dry-run
throughout — no `--send`, nothing broadcast.

```
node rpc-chaos-proxy.mjs <port> <upstream-url> <mode>      # modes: pass | http500 | empty200 | err429[=N] | diverge | slow=<sec>
node reference-keeper.mjs hunt --net gnosis --once --watchlist wl.json --band 2 --min-debt-usd 0
node reference-keeper.mjs watch --net gnosis --once --blocks 5000
```

## Results on main a16620b (before the resilience fixes)

| # | Injected fault | Mode | Measured behavior |
|---|---|---|---|
| S1 | rpc2 (money-path 2nd provider) returns HTTP 500 | `http500` | both users refused at `accountDataX`: "accountData unverified: rpc2 failed — skipping" — **fail-closed, proven** |
| S2 | rpc2 answers but its HF word is corrupted (same-length bit flip) | `diverge` | both users refused: "RPC DIVERGENCE … — skipping" — **a lying provider is caught, proven** |
| S3 | primary returns HTTP 200 with no result and no error | `empty200` | hunt: GUR canary reads SHORT:0 → whole cycle refused, fail-visible. watch: "Cannot convert undefined to a BigInt", then **"no live policies"** — a broken provider read as a quiet chain (**bug W1, fixed**) |
| S4 | primary rate-limits once (HTTP 429, then passes) | `err429=1` | hunt: canary refused the whole cycle on the first transient 429 (no retry on the canary — strict by design, costs one poll). watch: `policiesFromLogs` died on the head `eth_blockNumber` — **no retry/fallback there** — while the same cycle's later reads recovered (**bug W2, fixed**) |
| S5 | primary answers 25 s late per call | `slow=25` | watch cycle took **112 s** (5 sequential delayed reads) vs ~3–8 s control; nothing bounds any call, so a never-answering provider hangs the single-threaded loop forever, and cmdWatch/cmdHunt walk chains sequentially — one hung chain stalls every chain (**bug P2, fixed**) |

## After the fixes (this branch)

- S3 watch: cycle now ends with a loud refusal — "watch: policy discovery FAILED (…) — cycle refused loudly, never blind-green".
- S4 watch: measured on this branch — head read took the 429, retried after 400 ms (proxy passed), scan completed normally.
- S5: measured on this branch with a 40 s-per-call provider — every call aborted at the 30 s bound and the cycle still completed (163 s wall, ending in the healthy line) via retries and rpc2 fallback; on main the same provider stalls every read for its full 40 s and a never-answering one hangs forever.
- S1/S2 re-run on this branch: money path still refuses unverified reads (dead rpc2 → "unverified — skipping"), no regression.

## Also observed (no code change)

- The hunt canary treats any single transient error as a degraded API and refuses the cycle; with a 15 s poll this costs one cycle, which is the intended fail-visible trade. Noted, not softened.
- `huntOnce` re-seeds `zeroOkRateStreak` from `flags.poolApiDegraded` which no CLI path sets, so the streak resets each invocation; harmless, recorded here for the next audit round.
