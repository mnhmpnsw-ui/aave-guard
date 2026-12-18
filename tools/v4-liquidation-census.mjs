#!/usr/bin/env node
// v4-liquidation-census.mjs: READ-ONLY census of Aave V4 Spoke liquidations. No keys, no sends, no signing.
// Needs an Ethereum JSON-RPC endpoint with archive state (eth_call at old blocks). Node >= 18, no dependencies.
//
//   RPC_URL=<archive rpc> node tools/v4-liquidation-census.mjs --days 30 [--eth-usd-feed 0x..] [--spokes 0x..,0x..] [--checked txA,txB,..] [--no-trace] [--out file.json]
//   node tools/v4-liquidation-census.mjs --selftest        (offline; synthetic fixture; proves the arithmetic and the gates, NOT the chain)
//
// GATES, PRE-REGISTERED BEFORE ANY RUN (do not edit after a run; open a new PR instead):
//   Definitions. events = LiquidationCall logs on the listed Spokes inside the window. winner = the `liquidator` field of the event.
//   top3WinnerShare = (events won by the 3 winners with most events) / events.   [INTERPRETATION of the order's "top3Share"; correct it before the first run, not after.]
//   top3DaysBonusShare = (bonus USD on the 3 days with most bonus USD) / (total bonus USD). Reported, NOT gated.
//   net (per event) = bonusUsd - gasUsd - builderDirectUsd. gasUsd = gasUsed * effectiveGasPrice (+ receipt.l1Fee on L2s), so the priority fee is already inside gasUsd;
//   builderDirectUsd = ETH sent to block.miner inside the tx (needs debug_traceTransaction callTracer; if the node has no trace, it is null and counted as 0, flagged "tip-only").
//   Transfers to a builder in a separate tx of the same bundle are NOT seen.
//   KILLED    if the window is complete AND (events < 20, OR top3WinnerShare > 0.5, OR medianNet <= 0).
//   PROVEN    only if: window complete with days >= 30, events >= 20, top3WinnerShare <= 0.5, medianNet > 0, at least 80% of events priced,
//             AND the 5 largest events by bonusUsd were checked by hand on an explorer and their tx ids are passed in --checked (must equal the printed largest5 set).
//   UNMEASURED otherwise (window incomplete, RPC error, less than 80% priced, or hand check pending). A run that ends UNMEASURED says why in `reasons`.
//
// SOURCES (nothing below is from memory):
//   LiquidationCall event text: Quicknode guide "monitor-aave-v4-position-health", file spoke-events.ts (parseAbi block). Its topic0 is asserted at start
//     against the topic0 in the Aave docs event table (aave.com/docs ... sourced to the same guide). NOT yet compared with ISpoke.sol in the aave-v4 repo: do that.
//   ORACLE(), getReserveSource(uint256), aggregator(), ASSET_TO_USD_AGGREGATOR(), BASE_TO_USD_AGGREGATOR(), ASSET_TO_PEG(), PEG_TO_BASE(): same guide, feeds.ts. UNVERIFIED on chain.
//   AnswerUpdated(int256,uint256,uint256), latestRoundData(), decimals(): Chainlink AggregatorV3 interface. ERC20 Transfer/decimals/symbol: ERC-20.
//   Default spokes: the five addresses in the task brief ("public docs list these spokes"); the docs table can lag the API at https://api.v4.aave.com/graphql: pass --spokes from it.

// ---- keccak256 (own implementation, self-tested against published vectors at start) ----
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64);
const ROT = [[0,1,62,28,27],[36,44,6,55,20],[3,10,43,25,39],[41,45,15,21,8],[18,2,61,56,14]];
const rcBit = (t) => { let r = 1; for (let i = 1; i <= t % 255; i++) { r <<= 1; if (r & 0x100) r ^= 0x171; } return r & 1; };
const RC = Array.from({ length: 24 }, (_, ir) => { let v = 0n; for (let j = 0; j < 7; j++) if (rcBit(j + 7 * ir)) v ^= 1n << BigInt((1 << j) - 1); return v; });
function keccakF(A) {
  for (let rd = 0; rd < 24; rd++) {
    const C = [0,1,2,3,4].map((x) => A[x] ^ A[x+5] ^ A[x+10] ^ A[x+15] ^ A[x+20]);
    for (let x = 0; x < 5; x++) { const D = C[(x+4)%5] ^ rotl(C[(x+1)%5], 1); for (let y = 0; y < 5; y++) A[x+5*y] ^= D; }
    const B = new Array(25).fill(0n);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5*((2*x+3*y)%5)] = rotl(A[x+5*y], ROT[y][x]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) A[x+5*y] = B[x+5*y] ^ ((~B[(x+1)%5+5*y] & M64) & B[(x+2)%5+5*y]);
    A[0] ^= RC[rd];
  }
}
export function keccak256(str) {
  const d = new TextEncoder().encode(str), rate = 136, n = Math.ceil((d.length + 1) / rate) * rate;
  const p = new Uint8Array(n); p.set(d); p[d.length] ^= 0x01; p[n - 1] ^= 0x80;
  const A = new Array(25).fill(0n);
  for (let o = 0; o < n; o += rate) {
    for (let i = 0; i < rate / 8; i++) { let l = 0n; for (let b = 7; b >= 0; b--) l = (l << 8n) | BigInt(p[o + i*8 + b]); A[i] ^= l; }
    keccakF(A);
  }
  let h = ""; for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) h += Number((A[i] >> BigInt(8*b)) & 0xffn).toString(16).padStart(2, "0");
  return h;
}
const sel = (sig) => "0x" + keccak256(sig).slice(0, 8);

// ---- constants ----
const LIQ_SIG = "LiquidationCall(uint256,uint256,address,address,bool,uint256,uint256,(int256,int256,uint256),uint256,uint256,uint256)";
const LIQ_TOPIC_DOCS = "0x2a1f12d996f530f89d8038aa293f9fde81cac44b6dfd6225e3358d09b78a4a37";
const ANS_TOPIC_DOCS = "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f";
const LIQ_TOPIC = "0x" + keccak256(LIQ_SIG);
const ANS_TOPIC = "0x" + keccak256("AnswerUpdated(int256,uint256,uint256)");
const TRANSFER_TOPIC = "0x" + keccak256("Transfer(address,address,uint256)");
const S = {
  oracle: sel("ORACLE()"), source: sel("getReserveSource(uint256)"), agg: sel("aggregator()"),
  adapters: ["ASSET_TO_USD_AGGREGATOR()", "BASE_TO_USD_AGGREGATOR()", "ASSET_TO_PEG()", "PEG_TO_BASE()"].map(sel),
  latest: sel("latestRoundData()"), dec: sel("decimals()"), sym: sel("symbol()"),
};
const DEFAULT_SPOKES = [
  "0x94e7A5dCbE816e498b89aB752661904E2F56c485", "0x973a023A77420ba610f06b3858aD991Df6d85A08", "0xD8B93635b8C6d0fF98CbE90b5988E3F2d1Cd9da1",
  "0x65407b940966954b23dfA3caA5C0702bB42984DC", "0xB9B0b8616f6Bf6841972a52058132BE08d723155",
];

// ---- small helpers ----
const hex = (n) => "0x" + BigInt(n).toString(16);
const low = (s) => String(s).toLowerCase();
const words = (data) => { const h = data.replace(/^0x/, ""); const w = []; for (let i = 0; i < h.length; i += 64) w.push(h.slice(i, i + 64)); return w; };
const wBig = (w) => BigInt("0x" + w);
const wAddr = (w) => "0x" + w.slice(24);
const topicAddr = (t) => "0x" + t.slice(-40);
const w32 = (x) => BigInt(x).toString(16).padStart(64, "0");
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m-1] + s[m]) / 2; };
const dayOf = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);
const num = (big, dec) => Number(big) / 10 ** dec;

function parseArgs(argv) {
  const a = { days: 30, spokes: null, ethFeed: process.env.ETH_USD_FEED || null, checked: [], trace: true, out: null, selftest: false, concurrency: 4, rpc: process.env.RPC_URL || null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = () => argv[++i];
    if (k === "--days") a.days = Number(v()); else if (k === "--spokes") a.spokes = v().split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "--eth-usd-feed") a.ethFeed = v(); else if (k === "--checked") a.checked = v().split(",").map((s) => low(s.trim())).filter(Boolean);
    else if (k === "--no-trace") a.trace = false; else if (k === "--out") a.out = v(); else if (k === "--rpc") a.rpc = v();
    else if (k === "--concurrency") a.concurrency = Number(v()); else if (k === "--selftest") a.selftest = true;
    else throw new Error("unknown argument " + k);
  }
  return a;
}

export function makeHttpRpc(url) {
  let id = 0;
  return async (method, params = []) => {
    let last;
    for (let t = 0; t < 4; t++) {
      try {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
        const j = await r.json();
        if (j.error) { const e = new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`); e.rpc = true; throw e; }
        return j.result;
      } catch (e) { last = e; if (e.rpc && /revert|execution|invalid|not found|method|unsupported|range|limit|exceed|too many|more than/i.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 400 * 2 ** t)); }
    }
    throw last;
  };
}

// ---- the census ----
export async function run(rpc, a) {
  const out = { tool: "v4-liquidation-census", version: 1, selftestFixture: !!a.fixture, reasons: [], verdict: "UNMEASURED" };
  const unmeasured = (why) => { out.reasons.push(why); out.verdict = "UNMEASURED"; return out; };
  // startup assertions: our hashes equal the documented ones
  if (keccak256("") !== "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470" || sel("transfer(address,uint256)") !== "0xa9059cbb") return unmeasured("keccak self-test failed");
  if (LIQ_TOPIC !== LIQ_TOPIC_DOCS) return unmeasured(`LiquidationCall topic0 ${LIQ_TOPIC} != documented ${LIQ_TOPIC_DOCS}`);
  if (ANS_TOPIC !== ANS_TOPIC_DOCS) return unmeasured(`AnswerUpdated topic0 mismatch ${ANS_TOPIC}`);
  out.topic0 = { LiquidationCall: LIQ_TOPIC, AnswerUpdated: ANS_TOPIC, matchesDocs: true };

  const spokes = (a.spokes || DEFAULT_SPOKES).map(low);
  out.spokeSource = a.spokes ? "--spokes" : "default (task brief / docs table; may lag the API)";
  const call = async (to, data, tag) => rpc("eth_call", [{ to, data }, tag]);
  const tryCall = async (to, data, tag) => { try { const r = await call(to, data, tag); return r && r !== "0x" ? r : null; } catch { return null; } };

  const blockCache = new Map();
  const getBlock = async (n) => { const k = Number(n); if (!blockCache.has(k)) blockCache.set(k, rpc("eth_getBlockByNumber", [hex(k), false])); return blockCache.get(k); };
  const ts = async (n) => Number(BigInt((await getBlock(n)).timestamp));

  let head;
  try { head = Number(BigInt(await rpc("eth_blockNumber"))); } catch (e) { return unmeasured("eth_blockNumber failed: " + e.message); }
  out.headBlock = head;
  const headTs = await ts(head);
  const target = headTs - a.days * 86400;
  let lo = 0, hi = head;
  while (lo < hi) { const mid = (lo + hi) >> 1; if ((await ts(mid)) >= target) hi = mid; else lo = mid + 1; }
  const startBlock = lo;
  const startTs = await ts(startBlock);
  out.windowDays = a.days; out.windowStartBlock = startBlock; out.windowStartTs = startTs; out.headTs = headTs;
  out.windowComplete = !(startBlock === 0 && startTs > target);
  if (!out.windowComplete) out.reasons.push(`chain history starts at ${dayOf(startTs)}, after the window start`);

  // spoke check
  out.spokes = [];
  for (const s of spokes) {
    let code = "0x"; try { code = await rpc("eth_getCode", [s, hex(head)]); } catch {}
    const orc = await tryCall(s, S.oracle, hex(head));
    out.spokes.push({ address: s, hasCode: code !== "0x", oracle: orc ? wAddr(words(orc)[0]) : null });
  }
  if (out.spokes.some((x) => !x.hasCode)) out.reasons.push("a listed spoke has no code at head: check the list against the API");

  // logs
  let logs = [];
  try {
    let step = 5000, cur = startBlock;
    while (cur <= head) {
      const end = Math.min(cur + step - 1, head);
      try { logs.push(...(await rpc("eth_getLogs", [{ address: spokes, topics: [LIQ_TOPIC], fromBlock: hex(cur), toBlock: hex(end) }]))); cur = end + 1; if (step < 5000) step = Math.min(5000, step * 2); }
      catch (e) { if (step <= 1) throw e; step = Math.max(1, Math.floor(step / 2)); }
    }
  } catch (e) { out.windowComplete = false; return unmeasured("eth_getLogs failed: " + e.message); }

  const caches = { src: new Map(), aggs: new Map(), pdec: new Map(), tdec: new Map(), tsym: new Map(), price: new Map(), upd: new Map() };
  const memo = async (m, k, f) => { if (!m.has(k)) m.set(k, f()); return m.get(k); };
  const sourceOf = (spoke, rid) => memo(caches.src, spoke + ":" + rid, async () => {
    const o = await tryCall(spoke, S.oracle, "latest"); if (!o) return null;
    const oracle = wAddr(words(o)[0]);
    const r = (await tryCall(oracle, S.source + w32(rid), "latest")) || (await tryCall(spoke, S.source + w32(rid), "latest"));
    return r ? wAddr(words(r)[0]) : null;
  });
  const aggregatorsOf = (src) => memo(caches.aggs, src, async () => {
    const set = new Set();
    const one = async (p) => { const r = await tryCall(p, S.agg, "latest"); return r ? wAddr(words(r)[0]) : null; };
    const direct = await one(src); if (direct) set.add(direct);
    for (const g of S.adapters) { const r = await tryCall(src, g, "latest"); if (r) { const p = wAddr(words(r)[0]); set.add((await one(p)) || p); } }
    if (!set.size) set.add(src);
    return [...set];
  });
  const feedDecimals = (src) => memo(caches.pdec, src, async () => { const r = await tryCall(src, S.dec, "latest"); return r ? Number(wBig(words(r)[0])) : null; });
  const priceOfSource = (src, tag) => memo(caches.price, src + ":" + tag, async () => {
    const r = await tryCall(src, S.latest, tag), d = await feedDecimals(src);
    if (!r || d === null) return null;
    const ans = BigInt.asIntN(256, wBig(words(r)[1]));
    return ans > 0n ? Number(ans) / 10 ** d : null;
  });
  const tokenDec = (t) => memo(caches.tdec, t, async () => { const r = await tryCall(t, S.dec, "latest"); return r ? Number(wBig(words(r)[0])) : null; });
  const tokenSym = (t) => memo(caches.tsym, t, async () => {
    const r = await tryCall(t, S.sym, "latest"); if (!r) return null;
    const w = words(r); try { if (w.length >= 3) { const len = Number(wBig(w[1])); return Buffer.from(w.slice(2).join("").slice(0, len * 2), "hex").toString(); } return Buffer.from(w[0], "hex").toString().replace(/\0/g, ""); } catch { return null; }
  });
  const updatesBefore = (addrs, block, logIndex) => memo(caches.upd, addrs.join(",") + ":" + block, async () => {
    try { return await rpc("eth_getLogs", [{ address: addrs, topics: [ANS_TOPIC], fromBlock: hex(block), toBlock: hex(block) }]); } catch { return null; }
  }).then((r) => (r === null ? null : r.some((l) => Number(BigInt(l.logIndex)) < logIndex)));

  // pass 1: decode + receipts
  const evs = logs.map((l) => {
    const w = words(l.data);
    return {
      spoke: low(l.address), collateralReserveId: Number(BigInt(l.topics[1])), debtReserveId: Number(BigInt(l.topics[2])), user: topicAddr(l.topics[3]),
      winner: low(wAddr(w[0])), receiveShares: wBig(w[1]) !== 0n, debtAmountRestored: wBig(w[2]),
      collateralAmountRemoved: wBig(w[7]), collateralSharesLiquidated: wBig(w[8]), collateralSharesToLiquidator: wBig(w[9]),
      tx: low(l.transactionHash), block: Number(BigInt(l.blockNumber)), logIndex: Number(BigInt(l.logIndex)),
    };
  }).sort((x, y) => x.block - y.block || x.logIndex - y.logIndex);

  const pool = async (items, fn) => { let i = 0; const ws = Array.from({ length: Math.max(1, a.concurrency) }, async () => { while (i < items.length) { const e = items[i++]; await fn(e); } }); await Promise.all(ws); };
  const reserveToken = new Map();
  await pool(evs, async (e) => {
    const [rc, blk] = await Promise.all([rpc("eth_getTransactionReceipt", [e.tx]), getBlock(e.block)]);
    e.ts = Number(BigInt(blk.timestamp)); e.day = dayOf(e.ts); e.txFrom = low(rc.from); e.miner = low(blk.miner || "0x");
    e.gasUsed = BigInt(rc.gasUsed); e.effGasPrice = BigInt(rc.effectiveGasPrice); e.baseFee = blk.baseFeePerGas ? BigInt(blk.baseFeePerGas) : null;
    e.l1Fee = rc.l1Fee ? BigInt(rc.l1Fee) : 0n;
    const tr = rc.logs.filter((x) => x.topics[0] === TRANSFER_TOPIC && x.topics.length === 3).map((x) => ({ token: low(x.address), from: low(topicAddr(x.topics[1])), to: low(topicAddr(x.topics[2])), value: wBig(words(x.data)[0]) }));
    const debt = tr.find((x) => x.from === e.winner && x.value === e.debtAmountRestored) || tr.find((x) => x.value === e.debtAmountRestored);
    e.debtToken = debt ? debt.token : null;
    const col = e.receiveShares ? null : tr.find((x) => x.to === e.winner && x.token !== e.debtToken);
    e.colToken = col ? col.token : null;
    e.colAmount = col ? col.value : null; e.colSource = col ? "transfer" : null;
    if (!col && !e.receiveShares && e.collateralSharesLiquidated > 0n) { e.colAmount = (e.collateralAmountRemoved * e.collateralSharesToLiquidator) / e.collateralSharesLiquidated; e.colSource = "event-proportional (no token transfer matched)"; }
    if (e.debtToken) reserveToken.set(e.spoke + ":" + e.debtReserveId, e.debtToken);
    if (e.colToken) reserveToken.set(e.spoke + ":" + e.collateralReserveId, e.colToken);
    e.direct = null;
    if (a.trace) {
      try {
        const t = await rpc("debug_traceTransaction", [e.tx, { tracer: "callTracer" }]);
        let sum = 0n; const walk = (c) => { if (low(c.to || "") === e.miner && c.value) sum += BigInt(c.value); (c.calls || []).forEach(walk); }; walk(t); e.direct = sum;
      } catch { e.direct = null; }
    }
  });

  // ETH/USD source
  let ethSrc = a.ethFeed ? low(a.ethFeed) : null, ethBasis = a.ethFeed ? "--eth-usd-feed" : null;
  if (!ethSrc) {
    for (const [k, tok] of reserveToken) { if ((await tokenSym(tok)) === "WETH") { const [sp, rid] = k.split(":"); ethSrc = await sourceOf(sp, rid); ethBasis = `reserve ${k} (token symbol WETH)`; break; } }
  }
  out.ethUsdSource = ethSrc ? { source: ethSrc, basis: ethBasis } : null;

  // pass 2: pricing
  const wei = 1e18;
  await pool(evs, async (e) => {
    e.status = [];
    const feedAddrs = [];
    const srcC = await sourceOf(e.spoke, e.collateralReserveId), srcD = await sourceOf(e.spoke, e.debtReserveId);
    for (const s of [srcC, srcD]) if (s) feedAddrs.push(...(await aggregatorsOf(s)));
    e.priceUpdateSameBlockBefore = feedAddrs.length ? await updatesBefore([...new Set(feedAddrs)], e.block, e.logIndex) : null;
    const tag = hex(e.priceUpdateSameBlockBefore ? e.block : e.block - 1);
    const pD = srcD ? await priceOfSource(srcD, tag) : null, pC = srcC ? await priceOfSource(srcC, tag) : null;
    const dD = e.debtToken ? await tokenDec(e.debtToken) : null, dC = e.colToken ? await tokenDec(e.colToken) : null;
    e.debtRepaidUsd = pD !== null && dD !== null ? num(e.debtAmountRestored, dD) * pD : null;
    e.collateralUsd = pC !== null && dC !== null && e.colAmount !== null ? num(e.colAmount, dC) * pC : null;
    e.bonusUsd = e.debtRepaidUsd !== null && e.collateralUsd !== null ? e.collateralUsd - e.debtRepaidUsd : null;
    if (e.bonusUsd === null) e.status.push(e.receiveShares ? "receiveShares: no collateral transfer to price" : "bonus unpriced (token, feed or price missing)");
    const pe = ethSrc ? await priceOfSource(ethSrc, tag) : null;
    e.gasUsd = pe !== null ? (Number(e.gasUsed * e.effGasPrice + e.l1Fee) / wei) * pe : null;
    e.builderTipUsd = pe !== null && e.baseFee !== null ? (Number(e.gasUsed * (e.effGasPrice - e.baseFee)) / wei) * pe : null;
    e.builderDirectUsd = pe !== null && e.direct !== null ? (Number(e.direct) / wei) * pe : null;
    if (e.gasUsd === null) e.status.push("gas unpriced (no ETH/USD source)");
    if (e.direct === null) e.status.push("builder direct payment unknown (no trace): tip-only");
    e.netUsd = e.bonusUsd !== null && e.gasUsd !== null ? e.bonusUsd - e.gasUsd - (e.builderDirectUsd || 0) : null;
    e.builderShareOfBonus = e.bonusUsd > 0 && e.builderTipUsd !== null ? (e.builderTipUsd + (e.builderDirectUsd || 0)) / e.bonusUsd : null;
  });

  // summary
  const n = evs.length, measured = evs.filter((e) => e.netUsd !== null);
  const byWinner = new Map(); evs.forEach((e) => byWinner.set(e.winner, (byWinner.get(e.winner) || 0) + 1));
  const top3Win = [...byWinner.values()].sort((x, y) => y - x).slice(0, 3).reduce((s, x) => s + x, 0);
  const byDay = new Map(); evs.forEach((e) => { if (e.bonusUsd !== null) byDay.set(e.day, (byDay.get(e.day) || 0) + e.bonusUsd); });
  const totalBonus = [...byDay.values()].reduce((s, x) => s + x, 0);
  const top3Days = [...byDay.values()].sort((x, y) => y - x).slice(0, 3).reduce((s, x) => s + x, 0);
  const largest5 = evs.filter((e) => e.bonusUsd !== null).sort((x, y) => y.bonusUsd - x.bonusUsd || (x.tx < y.tx ? -1 : 1)).slice(0, 5).map((e) => e.tx);
  out.summary = {
    events: n, eventsPriced: measured.length, distinctDays: new Set(evs.map((e) => e.day)).size,
    distinctWinners: byWinner.size, top3WinnerShare: n ? top3Win / n : null,
    top3DaysBonusShare: totalBonus > 0 ? top3Days / totalBonus : null, totalBonusUsd: totalBonus,
    medianNet: median(measured.map((e) => e.netUsd)), medianBonusUsd: median(evs.filter((e) => e.bonusUsd !== null).map((e) => e.bonusUsd)),
    medianBuilderShareOfBonus: median(evs.filter((e) => e.builderShareOfBonus !== null).map((e) => e.builderShareOfBonus)),
    sameBlockPriceUpdateShare: n ? evs.filter((e) => e.priceUpdateSameBlockBefore === true).length / n : null,
    eventsWithoutTrace: evs.filter((e) => e.direct === null).length,
  };
  out.largest5 = largest5;
  out.events = evs.map((e) => ({
    spoke: e.spoke, tx: e.tx, block: e.block, day: e.day, winner: e.winner, txFrom: e.txFrom, user: e.user,
    collateralReserveId: e.collateralReserveId, debtReserveId: e.debtReserveId, receiveShares: e.receiveShares,
    debtRepaidUsd: e.debtRepaidUsd, bonusUsd: e.bonusUsd, collateralSource: e.colSource,
    builderTipUsd: e.builderTipUsd, builderDirectUsd: e.builderDirectUsd, gasUsd: e.gasUsd, priceUpdateSameBlockBefore: e.priceUpdateSameBlockBefore,
    netUsd: e.netUsd, status: e.status,
  }));

  // verdict
  const sm = out.summary, why = out.reasons;
  if (!out.windowComplete) { out.verdict = "UNMEASURED"; return out; }
  const kills = [];
  if (n < 20) kills.push(`events ${n} < 20`);
  if (n >= 1 && sm.top3WinnerShare > 0.5) kills.push(`top3WinnerShare ${sm.top3WinnerShare.toFixed(4)} > 0.5`);
  const enough = n > 0 && measured.length >= Math.ceil(0.8 * n);
  if (enough && sm.medianNet <= 0) kills.push(`medianNet ${sm.medianNet.toFixed(4)} <= 0`);
  if (kills.length) { out.verdict = "KILLED"; why.push(...kills); return out; }
  if (!enough) { why.push(`only ${measured.length} of ${n} events priced (need 80%)`); return out; }
  const sameSet = largest5.length === 5 && a.checked.length === 5 && largest5.every((t) => a.checked.includes(t));
  if (a.days < 30) { why.push("window shorter than 30 days"); return out; }
  if (!sameSet) { why.push("gates pass; hand check of the 5 largest events pending: pass their tx ids in --checked after reading each on an explorer"); return out; }
  out.verdict = "PROVEN"; return out;
}

// ---- offline self-test (synthetic fixture; proves arithmetic and gates, says nothing about the chain) ----
function buildFixture(o = {}) {
  const cfg = { head: 1_000_000, nEvents: 25, winners: 10, gasGwei: 20, baseGwei: 15, trace: true, directEvent: 3, ...o };
  const T0 = 1_700_000_000, BT = 12;
  const A = (c) => "0x" + c.repeat(40);
  const SP = A("1"), ORC = A("2"), FC = A("3"), FD = A("4"), FE = A("5"), AGC = A("6"), AGD = A("7"), TC = A("8"), TD = A("9"), HUB = A("a"), MINER = A("b");
  const W = (i) => "0x" + (0xc0 + i).toString(16).padStart(2, "0").repeat(20);
  const upd = (i) => i % 5 === 0;
  const evs = Array.from({ length: cfg.nEvents }, (_, i) => {
    const winner = cfg.winners === 1 ? W(0) : W(i % cfg.winners);
    const debtUsd = 1000 + 10 * i, priceC = upd(i) ? 2100 : 2000;
    const debt = BigInt(Math.round(debtUsd * 1e6)), col = BigInt(Math.round((debtUsd * 1.05 / priceC) * 1e18));
    const block = cfg.head - 7200 * (i % 12) - 100 - i;
    return { i, winner, debtUsd, priceC, debt, col, block, tx: "0x" + (i + 1).toString(16).padStart(64, "0") };
  });
  const bmap = new Map(evs.map((e) => [e.block, e]));
  const blockObj = (n) => ({ number: hex(n), timestamp: hex(T0 + BT * n), baseFeePerGas: hex(BigInt(cfg.baseGwei) * 10n ** 9n), miner: MINER });
  const priceAt = (feed, tag) => {
    const n = tag === "latest" ? cfg.head : Number(BigInt(tag));
    if (feed === FC) return bmap.get(n) && upd(bmap.get(n).i) ? 2100 : 2000;
    if (feed === FD) return 1; if (feed === FE) return 2000; return null;
  };
  const logFor = (e) => {
    const t = (tok, from, to, v) => ({ address: tok, topics: [TRANSFER_TOPIC, "0x" + w32(BigInt(from)), "0x" + w32(BigInt(to))], data: "0x" + w32(v), logIndex: "0x0" });
    const data = "0x" + [w32(BigInt(e.winner)), w32(0), w32(e.debt), w32(e.debt), w32(0), w32(0), w32(0), w32(e.col), w32(e.col), w32(e.col)].join("");
    return { address: SP, topics: [LIQ_TOPIC, "0x" + w32(1), "0x" + w32(2), "0x" + w32(BigInt(A("d")))], data, blockNumber: hex(e.block), transactionHash: e.tx, logIndex: hex(12),
      txLogs: [{ ...t(TD, e.winner, HUB, e.debt), logIndex: hex(10) }, { ...t(TC, HUB, e.winner, e.col), logIndex: hex(11) }] };
  };
  const rpc = async (method, p = []) => {
    if (method === "eth_blockNumber") return hex(cfg.head);
    if (method === "eth_getBlockByNumber") return blockObj(Number(BigInt(p[0])));
    if (method === "eth_getCode") return "0x60";
    if (method === "eth_getLogs") {
      const f = p[0], from = Number(BigInt(f.fromBlock)), to = Number(BigInt(f.toBlock)), addrs = f.address.map(low), t0 = f.topics[0];
      if (t0 === LIQ_TOPIC) return evs.filter((e) => e.block >= from && e.block <= to && addrs.includes(SP)).map((e) => { const { txLogs, ...l } = logFor(e); return l; });
      if (t0 === ANS_TOPIC) return evs.filter((e) => upd(e.i) && e.block >= from && e.block <= to && addrs.includes(AGC)).map((e) => ({ address: AGC, topics: [ANS_TOPIC], data: "0x", blockNumber: hex(e.block), logIndex: hex(5) }));
      return [];
    }
    if (method === "eth_getTransactionReceipt") {
      const e = evs.find((x) => x.tx === p[0]);
      return { from: e.winner, gasUsed: hex(400000), effectiveGasPrice: hex(BigInt(cfg.gasGwei) * 10n ** 9n), logs: logFor(e).txLogs };
    }
    if (method === "debug_traceTransaction") {
      if (!cfg.trace) throw Object.assign(new Error("debug_traceTransaction: method not found"), { rpc: true });
      const e = evs.find((x) => x.tx === p[0]);
      return { to: e.winner, calls: e.i === cfg.directEvent ? [{ to: MINER, value: hex(10n ** 15n) }] : [] };
    }
    if (method === "eth_call") {
      const to = low(p[0].to), d = p[0].data, s = d.slice(0, 10), tag = p[1];
      const ret = (...ws) => "0x" + ws.map(w32).join("");
      if (to === SP && s === S.oracle) return ret(BigInt(ORC));
      if (to === ORC && s === S.source) return ret(BigInt(Number(BigInt("0x" + d.slice(10))) === 1 ? FC : FD));
      if (to === FC && s === S.agg) return ret(BigInt(AGC)); if (to === FD && s === S.agg) return ret(BigInt(AGD));
      if ([FC, FD, FE].includes(to) && s === S.latest) return ret(1, Math.round(priceAt(to, tag) * 1e8), 0, 0, 1);
      if ([FC, FD, FE].includes(to) && s === S.dec) return ret(8);
      if (to === TC && s === S.dec) return ret(18); if (to === TD && s === S.dec) return ret(6);
      if (to === TC && s === S.sym) return ret(32, 4) + Buffer.from("WETH").toString("hex").padEnd(64, "0");
      throw Object.assign(new Error("execution reverted"), { rpc: true });
    }
    throw new Error("mock: no " + method);
  };
  const expected = (ethFromReserve) => evs.map((e) => {
    const bonus = Number(e.col) / 1e18 * e.priceC - Number(e.debt) / 1e6 * 1;
    const ethP = ethFromReserve ? e.priceC : 2000, gas = 400000 * cfg.gasGwei * 1e9 / 1e18 * ethP;
    const direct = cfg.trace && e.i === cfg.directEvent ? 1e15 / 1e18 * ethP : 0;
    return { tx: e.tx, bonus, net: bonus - gas - direct, winner: e.winner };
  });
  return { rpc, cfg, evs, expected, FE, W };
}

async function selftest() {
  let bad = 0;
  const ok = (name, cond, extra = "") => { if (!cond) bad++; console.log((cond ? "ok   " : "FAIL ") + name + (cond || !extra ? "" : "  " + extra)); };
  const near = (x, y) => Math.abs(x - y) < 1e-6 * Math.max(1, Math.abs(y));
  const base = { days: 30, spokes: ["0x" + "1".repeat(40)], ethFeed: null, checked: [], trace: true, concurrency: 3, fixture: true };
  // 1. baseline with --eth-usd-feed
  let fx = buildFixture(); const exp = fx.expected(false);
  let r = await run(fx.rpc, { ...base, ethFeed: fx.FE });
  ok("baseline: 25 events decoded", r.summary.events === 25, JSON.stringify(r.summary.events));
  ok("baseline: 12 distinct days", r.summary.distinctDays === 12, String(r.summary.distinctDays));
  ok("baseline: 10 winners, top3WinnerShare = 9/25 (winners 0-4 have 3 events each)", r.summary.distinctWinners === 10 && near(r.summary.top3WinnerShare, 9 / 25), String(r.summary.top3WinnerShare));
  ok("baseline: every per-event bonus and net equals independent arithmetic", r.events.every((e, k) => near(e.bonusUsd, exp.find((x) => x.tx === e.tx).bonus) && near(e.netUsd, exp.find((x) => x.tx === e.tx).net)));
  ok("baseline: medianNet equals independent median", near(r.summary.medianNet, median(exp.map((x) => x.net))), `${r.summary.medianNet} vs ${median(exp.map((x) => x.net))}`);
  ok("baseline: same-block update flagged on exactly the 5 update events", r.events.filter((e) => e.priceUpdateSameBlockBefore).length === 5);
  ok("baseline: direct coinbase payment seen on event 3 only", r.events.filter((e) => e.builderDirectUsd > 0).length === 1);
  ok("baseline: gates pass but hand check pending -> UNMEASURED", r.verdict === "UNMEASURED" && r.reasons.some((x) => /hand check/.test(x)), r.verdict + JSON.stringify(r.reasons));
  const l5 = [...exp].sort((x, y) => y.bonus - x.bonus).slice(0, 5).map((x) => x.tx);
  ok("baseline: largest5 equals independent top 5", l5.every((t) => r.largest5.includes(t)) && r.largest5.length === 5);
  r = await run(fx.rpc, { ...base, ethFeed: fx.FE, checked: r.largest5 });
  ok("baseline + correct --checked -> PROVEN", r.verdict === "PROVEN", r.verdict + JSON.stringify(r.reasons));
  r = await run(fx.rpc, { ...base, ethFeed: fx.FE, checked: r.largest5.slice(0, 4).concat(["0xdead"]) });
  ok("wrong --checked set -> not PROVEN", r.verdict === "UNMEASURED");
  // 2. no flag: ETH price from the WETH reserve
  r = await run(fx.rpc, { ...base });
  const exp2 = fx.expected(true);
  ok("no feed flag: ETH/USD taken from the WETH reserve, nets equal arithmetic", r.ethUsdSource && /WETH/.test(r.ethUsdSource.basis) && r.events.every((e) => near(e.netUsd, exp2.find((x) => x.tx === e.tx).net)));
  // 3. no trace support
  fx = buildFixture({ trace: false });
  r = await run(fx.rpc, { ...base, ethFeed: fx.FE });
  ok("no trace: direct payment null, flagged tip-only, still measured", r.events.every((e) => e.builderDirectUsd === null && e.status.some((s) => /tip-only/.test(s)) && e.netUsd !== null));
  // 4. gates
  fx = buildFixture({ nEvents: 19 }); r = await run(fx.rpc, { ...base, ethFeed: fx.FE });
  ok("19 events -> KILLED (events < 20)", r.verdict === "KILLED" && r.reasons.some((x) => /events 19/.test(x)));
  fx = buildFixture({ winners: 1 }); r = await run(fx.rpc, { ...base, ethFeed: fx.FE });
  ok("one winner -> KILLED (top3WinnerShare)", r.verdict === "KILLED" && r.reasons.some((x) => /top3WinnerShare/.test(x)));
  fx = buildFixture({ gasGwei: 400, baseGwei: 300 }); r = await run(fx.rpc, { ...base, ethFeed: fx.FE });
  ok("huge gas -> KILLED (medianNet <= 0)", r.verdict === "KILLED" && r.reasons.some((x) => /medianNet/.test(x)) && r.summary.medianNet < 0, String(r.summary.medianNet));
  fx = buildFixture({ head: 100_000 }); r = await run(fx.rpc, { ...base, ethFeed: fx.FE });
  ok("chain younger than the window -> UNMEASURED, never KILLED/PROVEN", r.windowComplete === false && r.verdict === "UNMEASURED");
  fx = buildFixture(); r = await run(fx.rpc, { ...base, ethFeed: fx.FE, days: 7 });
  ok("7-day window cannot be PROVEN", r.verdict !== "PROVEN");
  // 5. ABI facts
  ok("keccak vector transfer(address,uint256)", sel("transfer(address,uint256)") === "0xa9059cbb");
  ok("LiquidationCall topic0 == documented", LIQ_TOPIC === LIQ_TOPIC_DOCS);
  console.log(bad ? `\n${bad} FAILED` : "\nall selftests passed (synthetic fixture: this does not test any chain data)");
  process.exit(bad ? 1 : 0);
}

// ---- main ----
const isMain = process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href;
if (isMain) {
  const a = parseArgs(process.argv.slice(2));
  if (a.selftest) await selftest();
  if (!a.rpc) { console.log(JSON.stringify({ tool: "v4-liquidation-census", verdict: "UNMEASURED", reasons: ["no RPC: set RPC_URL (archive node) or pass --rpc"] })); process.exit(2); }
  const out = await run(makeHttpRpc(a.rpc), a);
  const text = JSON.stringify(out, null, 1);
  if (a.out) (await import("node:fs")).writeFileSync(a.out, text);
  console.log(text);
}
