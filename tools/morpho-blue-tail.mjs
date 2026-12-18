#!/usr/bin/env node
// tools/morpho-blue-tail.mjs  (read-only) — profit-hunter r2 measurement for the "long-tail lending" idea.
// Questions answered with on-chain data for ONE Morpho Blue deployment:
//   1. how many liquidations happened in the window, of what size (loan-token units), and who wins them
//      (top-3 share, fleet kill rule: > 50% => contested => dead)  [reuses PR #50 analyse()]
//   2. how many NEW markets appeared in the radar window (the "first 72 hours" window),
//      and what the theoretical max liquidation edge is per market (LIF from ConstantsLib)
//   3. tail shape of sampled markets: how many have borrow > 0, median size, share of tiny markets
// CORRECTED 18 Dec 2026 (tx-money-flow.mjs, 3 base txs): the Liquidate event's seizedAssets is COLLATERAL-token
// raw units (w2 == the exact collateral ERC20 Transfer amount in all 3 txs), NOT loan units; repaidAssets (w0)
// IS loan raw. Any USD sums computed from the earlier loan-unit interpretation are INVALID; winner concentration
// (topic2) is unit-free and unaffected. USD sizing needs the collateral price per market (shadow backfill does
// this via DefiLlama; see morpho-shadow-backfill.mjs).
// Sources used, quoted in comments — never from memory:
//   - event texts: morpho-org/morpho-blue src/libraries/EventsLib.sol (CreateMarket L35, Liquidate L112)
//   - LIF formula: src/Morpho.sol L366-378 + src/libraries/ConstantsLib.sol (MAX_LIQUIDATION_INCENTIVE_FACTOR 1.15e18)
//   - market/marketParams getters: src/interfaces/IMorpho.sol (market(Id), idToMarketParams(Id))
//   - singleton address: passed as --morpho; the docs page docs.morpho.org/developers/contracts/addresses
//     lists it per chain; THIS script re-verifies on-chain (a wrong address yields 0 logs and is reported).
// Read-only RPC set: eth_blockNumber, eth_getLogs, eth_call. No keys, no signing, no sends. No price feeds:
// sizes are loan-token units; a USD conversion must be passed in as a parameter or is omitted.
//   usage:
//     node tools/morpho-blue-tail.mjs --rpc URL --morpho 0x.. --label base \
//          [--days 30] [--blocks-per-day 43200] [--from N] [--to N] [--radar-days 3] \
//          [--chunk 5000] [--max-market-calls 400] [--out file.json]
//     node tools/morpho-blue-tail.mjs --selftest      (fully offline, mock RPC)
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { topicOf, keccak256, analyse } from './winner-concentration.mjs';

// resilient chunked getLogs — same halving contract as PR #50's getLogsChunked, but ALSO halves on HTTP
// errors (429/403 rate limits and archive caps, measured 18 Dec: publicnode caps polygon at 10000 blocks,
// eth archive is paywalled) and paces 250 ms between successful chunks. Halves down to 50 blocks.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function getLogsChunkedResilient(url, filter, from, to, chunk = 5000) {
  const out = []; let size = chunk, a = from;
  while (a <= to) {
    const b = Math.min(to, a + size - 1);
    try {
      const r = await rpc(url, 'eth_getLogs', [{ ...filter, fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]);
      out.push(...r); a = b + 1; if (size < chunk) size = Math.min(chunk, size * 2);
      await sleep(250);
    } catch (e) {
      if (size <= 50) throw e;
      size = Math.max(50, Math.floor(size / 2)); // range/limit/http errors: halve and retry
    }
  }
  return out;
}

// Canonical ABI signatures derived from the sourced event/struct texts (UDT Id -> bytes32; struct MarketParams -> tuple).
const SIG_CREATE_MARKET = 'CreateMarket(bytes32,(address,address,address,address,uint256))';
const SIG_LIQUIDATE = 'Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)';
const SIG_MKT = 'market(bytes32)';
const SIG_MKTPARAMS = 'idToMarketParams(bytes32)';
export const selectorOf = (sig) => topicOf(sig).slice(0, 10);
const MAX_LIF_WAD = 1150000000000000000n; // ConstantsLib.sol: MAX_LIQUIDATION_INCENTIVE_FACTOR = 1.15e18
const LIF_K = 400000000000000000n;        // Morpho.sol L367: 0.4e18.wDivDown(lltv) + 0.6e18, capped at 1.15e18

export function lifOfLltv(lltvWad) {
  if (lltvWad <= 0n) return null;
  const raw = (LIF_K * 1000000000000000000n) / lltvWad + 600000000000000000n;
  return Number(raw > MAX_LIF_WAD ? MAX_LIF_WAD : raw) / 1e18;
}
export const addrFromWord = (w) => (typeof w === 'string' && w.length === 66 ? '0x' + w.slice(26).toLowerCase() : typeof w === 'string' && w.length === 64 ? '0x' + w.slice(24).toLowerCase() : null);
export function decodeMarketParams(res) {
  if (typeof res !== 'string' || res.length < 2 + 64 * 5) return null;
  const w = (i) => res.slice(2 + 64 * i, 2 + 64 * (i + 1));
  return { loanToken: addrFromWord(w(0)), collateralToken: addrFromWord(w(1)), oracle: addrFromWord(w(2)), irm: addrFromWord(w(3)), lltv: BigInt('0x' + w(4)).toString() };
}
export function decodeMarket(res) {
  if (typeof res !== 'string' || res.length < 2 + 64 * 6) return null;
  const w = (i) => BigInt('0x' + res.slice(2 + 64 * i, 2 + 64 * (i + 1)));
  return { totalSupplyAssets: w(0).toString(), totalSupplyShares: w(1).toString(), totalBorrowAssets: w(2).toString(), totalBorrowShares: w(3).toString(), lastUpdate: Number(w(4)), fee: Number(w(5)) };
}

const READ_ONLY = new Set(['eth_blockNumber', 'eth_call', 'eth_getLogs']);
const TRANSIENT = (m) => /http (429|500|502|503|504)/.test(m) || /fetch failed|network/i.test(m); // 19 Dec: mevblocker 504s even on head
export async function rpc(url, method, params) {
  if (!READ_ONLY.has(method)) throw new Error('refused: ' + method);
  let lastErr;
  for (let t = 0; t < 4; t++) {                       // retry ONLY transient http/network errors; json-rpc errors rethrow
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (!res.ok) throw new Error('http ' + res.status);
      const j = await res.json();
      if (j.error) throw new Error(String(j.error.message || JSON.stringify(j.error)));
      return j.result;
    } catch (e) {
      lastErr = e;
      if (!TRANSIENT(e.message)) throw e;
      await sleep(500 * 2 ** t);
    }
  }
  throw lastErr;
}
export async function ethCall(url, to, sig, argsHex) {
  const data = selectorOf(sig) + (argsHex || '');
  try { return await rpc(url, 'eth_call', [{ to, data }, 'latest']); } catch (e) { return { _err: String(e.message || e).slice(0, 80) }; }
}

export async function collect(o) {
  const head = parseInt(await rpc(o.rpc, 'eth_blockNumber', []), 16);
  const bpd = Number(o.blocksPerDay || 7200);
  const to = o.to !== undefined ? Number(o.to) : head;
  const from = o.from !== undefined ? Number(o.from) : Math.max(0, to - Math.round(Number(o.days || 30) * bpd));
  const radarFrom = Math.max(0, to - Math.round(Number(o.radarDays || 3) * bpd));
  const createTopic = topicOf(SIG_CREATE_MARKET), liqTopic = topicOf(SIG_LIQUIDATE);
  const chunk = Number(o.chunk || 20000);

  const created = await getLogsChunkedResilient(o.rpc, { address: o.morpho, topics: [createTopic] }, from, to, chunk);
  const liqLogs = await getLogsChunkedResilient(o.rpc, { address: o.morpho, topics: [liqTopic] }, from, to, chunk);
  const radarLogs = from <= radarFrom ? created.filter((l) => parseInt(l.blockNumber, 16) > radarFrom) : [];
  if (from > radarFrom) {
    const extra = await getLogsChunkedResilient(o.rpc, { address: o.morpho, topics: [createTopic] }, radarFrom, Math.min(to, from - 1), chunk);
    radarLogs.push(...extra);
  }

  const events = liqLogs.map((l) => ({
    winner: addrFromWord(l.topics[2]), // Liquidate: caller is indexed topic 2 (EventsLib L112: id, caller, borrower)
    block: parseInt(l.blockNumber, 16),
    marketId: l.topics[1],
    value: Number(BigInt('0x' + (l.data.slice(2 + 64 * 2, 2 + 64 * 3) || '0'))) / 1e0, // seizedAssets word 2 = COLLATERAL-token raw units (measured 18 Dec, tx-money-flow.mjs)
    repaid: Number(BigInt('0x' + (l.data.slice(2, 2 + 64) || '0'))),
    badDebt: Number(BigInt('0x' + (l.data.slice(2 + 64 * 3, 2 + 64 * 4) || '0'))),
  }));
  const conc = analyse(events.map(({ winner, block, value }) => ({ winner, block, value })), { killTop3: 0.5, minEvents: 20 });

  // per-market liquidation counts
  const byMarket = {};
  for (const e of events) byMarket[e.marketId] = (byMarket[e.marketId] || 0) + 1;
  const hotMarkets = Object.entries(byMarket).sort((a, b) => b[1] - a[1]).slice(0, Number(o.maxMarketCalls || 400));
  const radarIds = [...new Set(radarLogs.map((l) => l.topics[1]))].slice(0, Number(o.maxMarketCalls || 400));
  const ids = [...new Set([...hotMarkets.map((m) => m[0]), ...radarIds])].slice(0, Number(o.maxMarketCalls || 400));

  const markets = [];
  for (const id of ids) {
    const mp = decodeMarketParams(await ethCall(o.rpc, o.morpho, SIG_MKTPARAMS, id.slice(2)));
    const m = decodeMarket(await ethCall(o.rpc, o.morpho, SIG_MKT, id.slice(2)));
    if (mp && m) markets.push({ id, ...mp, ...m, lifMax: lifOfLltv(BigInt(mp.lltv)), liquidations: byMarket[id] || 0, radar: radarIds.includes(id) });
  }
  const withBorrow = markets.filter((m) => BigInt(m.totalBorrowAssets) > 0n);
  const borrows = withBorrow.map((m) => Number(BigInt(m.totalBorrowAssets))).sort((a, b) => a - b);
  const median = (xs) => (xs.length ? xs[Math.floor((xs.length - 1) / 2)] : null);
  return {
    label: o.label || 'chain', morpho: o.morpho, head, window: { from, to, days: o.days || 30, blocksPerDay: bpd },
    topic0: { createMarket: createTopic, liquidate: liqTopic },
    marketsCreatedInWindow: created.length,
    newMarketsInRadarDays: radarLogs.length, radarDays: Number(o.radarDays || 3),
    liquidations: { count: events.length, top1Share: conc.top1Share, top3Share: conc.top3Share, distinctWinners: conc.distinctWinners, verdict: conc.verdict, valueSumSeized: events.reduce((s, e) => s + e.value, 0), valueMedianSeized: median(events.map((e) => e.value).sort((a, b) => a - b)), badDebtSum: events.reduce((s, e) => s + e.badDebt, 0), top10Winners: conc.top10 },
    sampledMarkets: markets.length, marketsWithBorrow: withBorrow.length, medianBorrowOfActive: median(borrows), activeFeeMarkets: markets.filter((m) => m.fee > 0).length,
    markets: markets.slice(0, 60),
  };
}

// ---------- selftest (offline: math + parsing vectors + mock RPC) ----------
async function selftest() {
  const ok = []; const check = (name, cond) => { ok.push([name, !!cond]); console.log((cond ? 'PASS ' : 'FAIL ') + name); };
  check('selectorOf shape', /^0x[0-9a-f]{8}$/.test(selectorOf(SIG_MKT)));
  check('createMarket selector distinct from liquidate', selectorOf(SIG_CREATE_MARKET) !== selectorOf(SIG_LIQUIDATE));
  check('LIF at lltv 0.80 is 1.10', Math.abs(lifOfLltv(800000000000000000n) - 1.1) < 1e-9);
  check('LIF at lltv 0.50 is capped 1.15', lifOfLltv(500000000000000000n) === 1.15);
  check('LIF at lltv 0.90 is ~1.044444', Math.abs(lifOfLltv(900000000000000000n) - 1.0444444444444445) < 1e-9);
  check('LIF rejects lltv 0', lifOfLltv(0n) === null);
  check('decodeMarketParams rejects short', decodeMarketParams('0x1234') === null);
  const hex = (x, pad) => x.toString(16).padStart(pad, '0');
  const word = (addr20) => '0'.repeat(24) + addr20;
  const RESP = '0x' + word('bb'.repeat(20)) + word('bb'.repeat(20)) + word('bb'.repeat(20)) + word('bb'.repeat(20)) + hex(800000000000000000n, 64);
  const mp2 = decodeMarketParams(RESP);
  check('decodeMarketParams decodes addresses and lltv', mp2 && mp2.loanToken === '0x' + 'bb'.repeat(20) && mp2.oracle === '0x' + 'bb'.repeat(20) && mp2.lltv === '800000000000000000');
  const mres = '0x' + hex(100, 64) + hex(200, 64) + hex(50, 64) + hex(250, 64) + hex(111, 64) + hex(5, 64);
  const m2 = decodeMarket(mres);
  check('decodeMarket decodes six words', m2 && m2.totalSupplyAssets === '100' && m2.totalBorrowAssets === '50' && m2.fee === 5 && m2.lastUpdate === 111);
  // mock RPC: blockNumber, getLogs (range halving at >100 blocks), eth_call
  const mk = (id, blk, caller, seized) => ({ address: '0x' + '1'.repeat(40), blockNumber: hex(blk, 6), transactionHash: '0x' + id.padStart(64, '0'), topics: ['0x' + 'a'.repeat(64), '0x' + hex(BigInt(id), 64), '0x' + '0'.repeat(24) + caller.slice(2), '0x' + '0'.repeat(24) + '22'.repeat(20)], data: '0x' + hex(0, 64) + hex(0, 64) + hex(seized, 64) + hex(0, 64) });
  const A = '0x' + 'aa'.repeat(20), B = '0x' + 'bb'.repeat(20);
  const dataset = [...Array(40).keys()].map((i) => mk(String(i % 3), 1000 + i * 3, i < 30 ? A : B, 1000 + i));
  let calls = { logs: 0, rejected: 0, call: 0 };
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    const q = JSON.parse(b); const reply = (result, error) => res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result, error }));
    if (q.method === 'eth_blockNumber') return reply('0x' + hex(1400, 6));
    if (q.method === 'eth_getLogs') { calls.logs++; const f = parseInt(q.params[0].fromBlock, 16), t = parseInt(q.params[0].toBlock, 16);
      if (t - f + 1 > 100) { calls.rejected++; return reply(undefined, { message: 'query exceeds max block range 100' }); }
      return reply(dataset.filter((l) => parseInt(l.blockNumber, 16) >= f && parseInt(l.blockNumber, 16) <= t).map((l) => ({ ...l, blockNumber: '0x' + parseInt(l.blockNumber, 16).toString(16) }))); }
    if (q.method === 'eth_call') { calls.call++; const d = q.params[0].data;
      if (d.startsWith(selectorOf(SIG_MKT))) return reply('0x' + hex(1000, 64) + hex(1000, 64) + hex(400, 64) + hex(400, 64) + hex(999, 64) + hex(0, 64));
      if (d.startsWith(selectorOf(SIG_MKTPARAMS))) return reply(RESP);
      return reply(undefined, { message: 'unexpected selector' }); }
    return reply(undefined, { message: 'unexpected ' + q.method });
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port;
  const r = await collect({ rpc: url, morpho: '0x' + '1'.repeat(40), from: 1000, to: 1400, chunk: 1000, radarDays: 1, blocksPerDay: 200, maxMarketCalls: 10 });
  check('mock: range halving used and all logs found', calls.rejected > 0 && r.liquidations.count === 40);
  check('mock: concentration verdict DEAD_CONTESTED (A=75%)', r.liquidations.verdict === 'DEAD_CONTESTED' && r.liquidations.top1Share === 0.75 && r.liquidations.top3Share === 1);
  check('mock: seized sum = sum(1000..1039)', Math.abs(r.liquidations.valueSumSeized - (1000 + 1039) * 40 / 2) < 1e-6);
  check('mock: market calls made and decoded', calls.call >= 6 && r.sampledMarkets > 0 && r.sampledMarkets <= 10);
  check('mock: median borrow decoded as 400', r.medianBorrowOfActive === 400);
  check('mock: radar window counted', typeof r.newMarketsInRadarDays === 'number' && r.newMarketsInRadarDays >= 0);
  let refused = false; try { await rpc(url, 'eth_sendRawTransaction', ['0x00']); } catch { refused = true; }
  check('write methods refused client-side', refused);
  srv.close();
  const bad = ok.filter((x) => !x[1]).length;
  console.log(bad ? 'FAILED ' + bad + '/' + ok.length : 'ALL OK ' + ok.length + '/' + ok.length);
  process.exit(bad ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2), o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase()); o[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
  if (o.selftest) await selftest();
  else if (!o.rpc || !o.morpho) { console.error('need --rpc --morpho (or --selftest)'); process.exit(2); }
  else {
    const r = await collect(o);
    console.log(JSON.stringify(r, (k, v) => (k === 'top10Winners' ? v.slice(0, 5) : v), 2));
    if (o.out) { const fs = await import('node:fs'); fs.writeFileSync(String(o.out), JSON.stringify(r, null, 2)); }
  }
}
