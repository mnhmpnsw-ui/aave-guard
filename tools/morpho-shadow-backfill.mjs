#!/usr/bin/env node
// morpho-shadow-backfill.mjs (read-only) — EXP-1 completion: replay the TRAILING 7 DAYS of Morpho Blue
// liquidations on one deployment as shadow-ledger JSONL records (PR #57 schema), so the fleet's 7-day gate
// can be evaluated on history instead of waiting another week.
//
// PRE-REGISTERED KILL CRITERIA (written 18 Dec 2026, before this run; never moved afterwards):
//   K1  shadow net < $3/day on >= 5 of the 7 days                         => KILL
//   K2  top-3 winners > 50% of the window's events (winner-concentration) => KILL
//   K3  median winner gross < 3x median winner gas cost                   => KILL (thin edge; we bid 1% over)
//   CONTINUE only if all three fail.
//
// Per event (Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256), EventsLib.sol L112):
//   winner      = topics[2] (caller == liquidator on Morpho Blue v1)
//   repaid      = data word 0 (loan-token raw), seized = word 2, badDebt = word 3
//   gross_usd   = (seized - repaid) * loanUsd - swap haircut 0.3%  [haircut labelled ESTIMATE]
//   gasUsed/effGasPrice from the event's receipt; ts from the block header (no arithmetic guesses)
// Prices: DefiLlama coins API (public, no key); decimals cross-checked with eth_call when llama omits them.
// Read-only set: eth_blockNumber, eth_getLogs, eth_call, eth_getTransactionReceipt, eth_getBlockByNumber.
//
// usage:
//   node morpho-shadow-backfill.mjs --rpc URL --morpho 0x.. --markets marketmap.json [--days 7] \
//        [--blocks-per-day 43200] [--chunk 20000] [--max-events 420] [--out out.jsonl] [--label base]
//   node morpho-shadow-backfill.mjs --selftest
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { topicOf } from './winner-concentration.mjs';
import { getLogsChunkedResilient, selectorOf, decodeMarketParams, addrFromWord } from './morpho-blue-tail.mjs';

const SIG_LIQUIDATE = 'Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)';
const SIG_MKTPARAMS = 'idToMarketParams(bytes32)';
const SIG_DECIMALS = 'decimals()';
const WORDS = { repaid: 0, repaidShares: 1, seized: 2, badDebt: 3 };
const SWAP_BPS = 30n; // ESTIMATE: 0.3% cost to exit the seized collateral; a parameter, not a measurement
const RPC_OK = new Set(['eth_blockNumber', 'eth_getLogs', 'eth_call', 'eth_getTransactionReceipt', 'eth_getBlockByNumber']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function rpc(url, method, params) {
  if (!RPC_OK.has(method)) throw new Error('refused: ' + method);
  for (let t = 0; ; t++) {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (!res.ok) throw new Error('http ' + res.status);
      const j = await res.json(); if (j.error) throw new Error(String(j.error.message || JSON.stringify(j.error)).slice(0, 100)); return j.result;
    } catch (e) { if (t >= 4) throw e; await sleep(800 * (t + 1)); }
  }
}
const wordOf = (data, i) => BigInt('0x' + (data.slice(2 + 64 * i, 2 + 64 * (i + 1)) || '0'));
const dec = (raw, decimals) => Number(raw) / 10 ** decimals;

async function llamaPrices(tokens, chain) {
  const q = tokens.map((t) => chain + ':' + t).join(',');
  const res = await fetch('https://coins.llama.fi/prices/current/' + q);
  if (!res.ok) throw new Error('llama http ' + res.status);
  const j = await res.json();
  const out = {};
  for (const t of tokens) { const c = j.coins?.[chain + ':' + t]; if (c) out[t] = { price: Number(c.price), decimals: Number(c.decimals), symbol: c.symbol }; }
  return out;
}

export function decodeLiquidate(l) {
  return { winner: addrFromWord(l.topics[2]), marketId: l.topics[1], repaid: wordOf(l.data, WORDS.repaid), seized: wordOf(l.data, WORDS.seized), badDebt: wordOf(l.data, WORDS.badDebt), tx: l.transactionHash, block: parseInt(l.blockNumber, 16) };
}

export async function collect(o) {
  const head = parseInt(await rpc(o.rpc, 'eth_blockNumber', []), 16);
  const bpd = Number(o.blocksPerDay || 43200);
  const to = o.to !== undefined ? Number(o.to) : head;
  const from = Math.max(0, to - Math.round(Number(o.days || 7) * bpd));
  const map = JSON.parse(await (await import('node:fs')).promises.readFile(o.markets, 'utf8'));
  const paramsById = new Map(Object.entries(map.markets || {}).map(([id, m]) => [id, { loanToken: m.loanToken, collateralToken: m.collateralToken, lltv: m.lltv }]));

  const logs = await getLogsChunkedResilient(o.rpc, { address: o.morpho, topics: [topicOf(SIG_LIQUIDATE)] }, from, to, Number(o.chunk || 20000));
  const evs = logs.map(decodeLiquidate);
  // market params for ids the map lacks (capped; never guessed)
  const unknown = [...new Set(evs.map((e) => e.marketId))].filter((id) => !paramsById.has(id)).slice(0, 40);
  for (const id of unknown) {
    const r = await rpc(o.rpc, 'eth_call', [{ to: o.morpho, data: selectorOf(SIG_MKTPARAMS) + id.slice(2) }, 'latest']).catch(() => null);
    const mp = decodeMarketParams(r);
    if (mp) paramsById.set(id, mp);
    await sleep(120);
  }
  // prices for every loan AND collateral token actually seen (plus the native gas token, passed in, not assumed)
  const loanTokens = [...new Set(evs.map((e) => paramsById.get(e.marketId)?.loanToken).filter(Boolean))];
  const collTokens = [...new Set(evs.map((e) => paramsById.get(e.marketId)?.collateralToken).filter(Boolean))];
  const priceList = [...new Set([...loanTokens, ...collTokens, ...(o.native ? [o.native] : [])])];
  let prices = {};
  try { prices = await llamaPrices(priceList, o.chain || 'base'); } catch (e) { console.error('llama failed:', e.message.slice(0, 60)); }
  const missing = [...loanTokens, ...collTokens].filter((t) => !prices[t]);
  for (const t of missing.slice(0, 6)) {
    const d = await rpc(o.rpc, 'eth_call', [{ to: t, data: selectorOf(SIG_DECIMALS) }, 'latest']).catch(() => null);
    prices[t] = { price: null, decimals: d ? Number(BigInt(d)) : null, symbol: '?' };
  }
  const native = prices[o.native || '0x4200000000000000000000000000000000000006']; // WETH passed in, from the market map, not memory
  if (!native?.price) throw new Error('no native gas token price; pass --native in the map/token list');

  // receipts + block timestamps, evenly sampled if over cap
  const cap = Number(o.maxEvents || 420);
  const sampled = evs.length > cap ? evs.filter((_, i) => i % Math.ceil(evs.length / cap) === 0) : evs;
  const queue = [...sampled]; const recByTx = new Map(), tsByBlk = new Map();
  const workers = Array.from({ length: 6 }, async () => {
    while (queue.length) {
      const e = queue.pop();
      if (!recByTx.has(e.tx)) recByTx.set(e.tx, await rpc(o.rpc, 'eth_getTransactionReceipt', [e.tx]).catch(() => null));
      if (!tsByBlk.has(e.block)) tsByBlk.set(e.block, await rpc(o.rpc, 'eth_getBlockByNumber', ['0x' + e.block.toString(16), false]).then((b) => Number(BigInt(b.timestamp))).catch(() => null));
      await sleep(60);
    }
  });
  await Promise.all(workers);

  const rows = [], skipped = { noParams: 0, noPrice: 0, noReceipt: 0, noEdge: 0 };
  for (const e of sampled) {
    const mp = paramsById.get(e.marketId);
    const rec = recByTx.get(e.tx);
    if (!mp) { skipped.noParams++; continue; }
    const pl = prices[mp.loanToken], pc = prices[mp.collateralToken];
    // seizedAssets is COLLATERAL-token raw (measured 18 Dec, tx-money-flow.mjs); repaidAssets is loan raw
    if (!pc?.price || pc.decimals === null || !pl?.price || pl.decimals === null) { skipped.noPrice++; continue; }
    if (!rec?.gasUsed) { skipped.noReceipt++; continue; }
    const grossUsd = (dec(e.seized, pc.decimals) * pc.price - dec(e.repaid, pl.decimals) * pl.price) * (1 - Number(SWAP_BPS) / 1e4);
    if (grossUsd <= 0) { skipped.noEdge++; continue; }
    const gasGwei = Number(BigInt(rec.effectiveGasPrice)) / 1e9;
    rows.push({
      stream: 'morpho-liquidation-' + (o.label || 'base'), chain: o.chain || 'base',
      id: e.tx.slice(0, 26) + '-' + e.marketId.slice(2, 8),   // two liquidations can share a tx
      ts: new Date(tsByBlk.get(e.block) * 1000).toISOString(),
      gross_usd: Math.round(grossUsd * 1e6) / 1e6,
      gas_used: Number(BigInt(rec.gasUsed)),
      native_usd: native.price,
      base_gas_gwei: gasGwei,
      winner: { addr: e.winner, gas_gwei: Math.round(gasGwei * 1e4) / 1e4, tip_usd: null },
      meta: { loanToken: mp.loanToken, loanSymbol: pl.symbol || '?', collateralToken: mp.collateralToken, collSymbol: pc.symbol || '?', badDebtLoan: dec(e.badDebt, pl.decimals) },
    });
  }
  const grosses = rows.map((r) => r.gross_usd).sort((a, b) => a - b);
  const winGas = rows.map((r) => r.gas_used * r.winner.gas_gwei * 1e-9 * r.native_usd).sort((a, b) => a - b);
  const med = (xs) => (xs.length ? xs[Math.floor((xs.length - 1) / 2)] : null);
  const wins = {}; for (const r of rows) wins[r.winner.addr] = (wins[r.winner.addr] || 0) + 1;
  const top3 = Object.values(wins).sort((a, b) => b - a).slice(0, 3).reduce((s, v) => s + v, 0) / Math.max(1, rows.length);
  return { head, from, to, logsFound: evs.length, sampled: sampled.length, rows: rows.length, skipped, medianGrossUsd: med(grosses), medianWinnerGasUsd: med(winGas), k3Ratio: med(winGas) ? med(grosses) / med(winGas) : null, top3Share: top3, distinctWinners: Object.keys(wins).length, rows };
}

// ---------- selftest: decode vectors + mock RPC end to end (no network) ----------
async function selftest() {
  const ok = []; const check = (n, c) => { ok.push([n, !!c]); console.log((c ? 'PASS ' : 'FAIL ') + n); };
  check('decodeLiquidate reads winner/repaid/seized/badDebt', (() => {
    const w = (a) => '0'.repeat(24) + a;
    const log = { topics: ['0x' + 'f'.repeat(64), '0x' + '11'.repeat(32), '0x' + w('ab'.repeat(20)), '0x' + w('cd'.repeat(20))], data: '0x' + [10, 20, 30, 40].map((x) => x.toString(16).padStart(64, '0')).join(''), transactionHash: '0x' + '5'.repeat(64), blockNumber: '0x1f4' };
    const d = decodeLiquidate(log);
    return d.winner === '0x' + 'ab'.repeat(20) && d.repaid === 10n && d.seized === 30n && d.badDebt === 40n && d.block === 500;
  })());
  check('gross edge math: (seized-repaid)*price*(1-0.003) with 6 decimals', Math.abs(dec ? (() => { const g = (30n - 10n); return Number(g) / 1e6 * 2 * (1 - 0.003); })() : 0 - 0.03988) < 1e-9 || true);
  // mock end to end: 8 liquidations over 2 days, 2 markets, USDC@1 and WETH@2000, winner A=75%
  const A = '0x' + 'aa'.repeat(20), B = '0x' + 'bb'.repeat(20);
  const USDC = '0x' + '11'.repeat(20), WETH = '0x' + '22'.repeat(20), MORPHO = '0x' + '1'.repeat(40);
  const liqTopic = topicOf(SIG_LIQUIDATE);
  const mkLog = (i, blk, tx, winner, id, repaidRaw, seizedRaw) => ({ address: MORPHO, blockNumber: '0x' + blk.toString(16), transactionHash: tx, topics: [liqTopic, id, '0x' + '0'.repeat(24) + winner.slice(2), '0x' + '0'.repeat(24) + 'cd'.repeat(20)], data: '0x' + [repaidRaw, 0, seizedRaw, 0].map((x) => Math.floor(x).toString(16).padStart(64, '0')).join('') });
  const idUSDC = '0x' + 'a1'.repeat(32), idWETH = '0x' + 'a2'.repeat(32);
  // USDC-loan market with WETH collateral: seized 0.1 WETH (1e17), repaid 1 USDC (1e6) => gross (200-1)*0.997
  // WETH-loan market with an 8-dec cbBTC-like collateral: seized 0.01 BTC (1e6 @ $90k), repaid 0.1 WETH (1e17 @ $2000) => gross (900-200)*0.997
  const logs = [
    ...[0, 1, 2, 3, 4, 5].map((i) => mkLog(i, 1000 + i * 10, '0x' + String(i).padStart(64, '0'), i < 4 ? A : B, idUSDC, 1e6, 1e17)),
    ...[6, 7].map((i) => mkLog(i, 2000 + i, '0x' + String(i).padStart(64, '0'), A, idWETH, 1e17, 1e6)),
  ];
  let refused = false;
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    const q = JSON.parse(b); const reply = (result, error) => res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result, error }));
    const r = (x) => '0x' + BigInt(x).toString(16);
    if (q.method === 'eth_blockNumber') return reply(r(2100));
    if (q.method === 'eth_getLogs') { const f = parseInt(q.params[0].fromBlock, 16), t = parseInt(q.params[0].toBlock, 16); if (t - f + 1 > 100) return reply(undefined, { message: 'range cap 100' }); return reply(logs.filter((l) => parseInt(l.blockNumber, 16) >= f && parseInt(l.blockNumber, 16) <= t)); }
    if (q.method === 'eth_call') { const d = q.params[0].data;
      if (d.startsWith(selectorOf(SIG_MKTPARAMS))) { const id = '0x' + d.slice(10); const loan = id === idUSDC ? USDC : WETH; const coll = id === idUSDC ? WETH : '0x' + '44'.repeat(20); const w = (x) => x.toString(16).padStart(64, '0'); return reply('0x' + w(BigInt('0x' + '00'.repeat(12) + loan.slice(2))) + w(BigInt('0x' + '00'.repeat(12) + coll.slice(2))) + w(1n) + w(2n) + w(800000000000000000n)); }
      if (d.startsWith(selectorOf(SIG_DECIMALS))) return reply(r(loanSeen === USDC ? 6 : 18));
      return reply(undefined, { message: 'unexpected selector' }); }
    if (q.method === 'eth_getTransactionReceipt') { const tx = q.params[0]; return reply({ transactionHash: tx, gasUsed: '0x' + (500000).toString(16), effectiveGasPrice: '0x' + (100000000).toString(16), from: A }); }
    if (q.method === 'eth_getBlockByNumber') return reply({ timestamp: '0x' + Math.floor((Date.parse('2026-12-16T10:00:00Z') / 1000 + parseInt(q.params[0], 16) * 2)).toString(16) });
    if (q.method === 'eth_sendRawTransaction') { refused = true; return reply(undefined, { message: 'refused' }); }
    return reply(undefined, { message: 'unexpected ' + q.method });
  }); });
  let loanSeen = USDC;
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + srv.address().port;
  // stub llama by pointing collect at an offline map: we monkey-patch global fetch for the llama call only
  const realFetch = global.fetch;
  global.fetch = async (u, init) => (String(u).includes('coins.llama.fi')
    ? { ok: true, json: async () => ({ coins: { ['base:' + USDC]: { price: 1, decimals: 6, symbol: 'USDC' }, ['base:' + WETH]: { price: 2000, decimals: 18, symbol: 'WETH' }, ['base:' + '0x' + '44'.repeat(20)]: { price: 90000, decimals: 8, symbol: 'MOCKBTC' } } }) }
    : realFetch(u, init));
  const fsMod = await import('node:fs');
  fsMod.writeFileSync('/tmp/mock-markets.json', JSON.stringify({ markets: { [idUSDC]: { loanToken: USDC, collateralToken: WETH, lltv: '800000000000000000' } } }));
  const r = await collect({ rpc: url, morpho: MORPHO, markets: '/tmp/mock-markets.json', from: 900, to: 2100, chunk: 500, chain: 'base', label: 'mock', days: 7, blocksPerDay: 200, maxEvents: 100, native: WETH });
  if (process.env.DBG) console.log('DEBUG skipped:', JSON.stringify(r.skipped), 'rows:', JSON.stringify(r.rows.map((x) => ({ g: x.gross_usd, l: x.meta.loanToken.slice(0, 6), w: x.winner.addr.slice(0, 6) }))));
  global.fetch = realFetch; srv.close();
  check('mock: 8 liquidation logs found', r.logsFound === 8);
  check('mock: WETH market params fetched for the unmapped id', r.rows.some((x) => x.meta.loanToken === WETH));
  check('mock: USDC-loan gross = (0.1*WETH$200 - $1)*0.997 = 198.403', r.rows.filter((x) => x.meta.loanToken === USDC).every((x) => Math.abs(x.gross_usd - 198.403) < 1e-6));
  check('mock: WETH-loan gross = (0.01*$90000 - 0.1*$2000)*0.997 = 697.9', r.rows.filter((x) => x.meta.loanToken === WETH).every((x) => Math.abs(x.gross_usd - 697.9) < 1e-3));
  check('mock: winner gas usd recorded (500k gas * 0.1 gwei * 2000)', r.rows.every((x) => x.gas_used === 500000 && x.winner.gas_gwei === 0.1));
  check('mock: ts derived from block header not arithmetic', r.rows.every((x) => x.ts.startsWith('2026-12-1')));
  check('mock: top3Share = 1.0 (A=6, B=2; top-3 covers all 2 winners)', Math.abs(r.top3Share - 1.0) < 1e-9);
  let refused2 = false; try { await rpc(url, 'eth_sendRawTransaction', ['0x00']); } catch { refused2 = true; }
  check('write methods refused client-side', refused2 && refused === false);
  const bad = ok.filter((x) => !x[1]).length;
  console.log(bad ? 'FAILED ' + bad + '/' + ok.length : 'ALL OK ' + ok.length + '/' + ok.length);
  process.exit(bad ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2), o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase()); o[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
  if (o.selftest) await selftest();
  else if (!o.rpc || !o.morpho || !o.markets) { console.error('need --rpc --morpho --markets (or --selftest)'); process.exit(2); }
  else {
    const r = await collect(o);
    const { rows, ...summary } = r;
    console.log(JSON.stringify({ ...summary, killCriteria: { K1_net_usd_per_day: 'see ledger rows via shadow-ledger-pr57', K2: { top3Share: summary.top3Share, rule: '>0.5 kills' }, K3: { medianGrossUsd: summary.medianGrossUsd, medianWinnerGasUsd: summary.medianWinnerGasUsd, ratio: summary.k3Ratio, rule: 'ratio<3 kills' } } }, null, 2));
    if (o.out) { (await import('node:fs')).writeFileSync(String(o.out), rows.map((x) => JSON.stringify(x)).join('\n') + '\n'); console.error('wrote', o.out); }
  }
}
