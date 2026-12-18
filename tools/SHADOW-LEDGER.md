# Shadow ledger: how a collector feeds it

One collector per stream (needs RPC; not in this PR). Each writes one JSON object per line, one line per **opportunity seen** that day, **including the ones somebody else took**:

```
{"stream":"keeper-tips","chain":"gnosis","id":"<txhash or position id>","ts":"2026-12-16T10:00:00Z",
 "gross_usd":0.42,"gas_used":210000,"native_usd":1.0,"base_gas_gwei":2.0,
 "winner":{"addr":"0x…","gas_gwei":2.4,"tip_usd":0}}
```

- `gross_usd`: what the opportunity paid, valued at that block. `gas_used`: what OUR transaction would have used (from `eth_estimateGas` or `eth_call` at block N-1, not the winner's).
- `winner`: omit it when nobody took the opportunity. Otherwise the winner's effective gas price and any direct payment to the block builder.
- `stream` is `[a-z0-9_-]`; `chain`+`id` must be unique per stream.

Run, once a day, for yesterday:

```
node tools/shadow-ledger.mjs --day 2026-12-16 --in opps.jsonl --out ledger.csv
node tools/shadow-ledger.mjs --gate ledger.csv
```

Rules built in: we pay 1% more gas than the observed winner; a contested opportunity is counted as won with probability 0.5 (an assumption; a lost race still costs gas); an opportunity that loses money at that price is not bid on; a stream passes only after 7 consecutive calendar days that are positive, have at least 5 opportunities, and where three addresses win at most half of the contested ones. Passing means the owner is asked through agent-16. Nothing runs by itself.
