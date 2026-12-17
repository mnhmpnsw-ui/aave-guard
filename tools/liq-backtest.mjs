#!/usr/bin/env node
// liq-backtest.mjs — READ-ONLY. Answers one question with numbers: "on this Aave v3 pool, what did the WINNER of each
// liquidation really keep after gas and priority fee, and who wins?" No keys, no signing, no sending: only eth_getLogs,
// eth_getTransactionByHash, eth_getTransactionReceipt, eth_getBlockByNumber and eth_call.
//
//   node liq-backtest.mjs --rpc URL --pool 0xPool --from N --to M [--native 0xWrappedNative] [--swap-bps 30]
//                         [--pfee 0.10] [--min-usd 1000] [--max-events 300] [--chunk 2000] [--out events.csv]
//   node liq-backtest.mjs --selftest        (offline: mock RPC, checks parsing and arithmetic)
//
// Per event (LiquidationCall topic 0xe413a321...5286):
//   collUsd  = liquidatedCollateral * oracle(coll, block)      debtUsd = debtToCover * oracle(debt, block)
//   bonusUsd = collUsd - debtUsd         netBonus = bonusUsd * (1 - pfee)   (pfee = protocol fee share of the bonus, ~10%; an
//                                         APPROXIMATION: whether the event amount includes the fee differs by pool version)
//   gasUsd   = gasUsed * effectiveGasPrice * nativeUsd          prioUsd = gasUsed * (effectiveGasPrice - baseFee) * nativeUsd
//   swapUsd  = collUsd * swap-bps/1e4   (assumed cost of selling the collateral; a parameter, not a measurement)
//   winnerNet = netBonus - swapUsd - gasUsd           prioShare = prioUsd / netBonus
// Oracle prices need an ARCHIVE-capable node for old blocks; events whose prices cannot be read are counted as unpriced
// and left out of the USD statistics (never guessed).
import { writeFileSync } from 'node:fs';
import http from 'node:http';

const TOPIC = '0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286';
const SEL = { providerOf: '0x0542975c', oracleOf: '0xfca513a8', price: '0xb3596f07', decimals: '0x313ce567' };
const big = (h) => BigInt(h || '0x0');
const num = (h) => Number(big(h));
const pad = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const addrOf = (w) => '0x' + w.slice(-40).toLowerCase();

export function makeRpc(url, fetchImpl = fetch) {
  let id = 0;
  return async (method, params = []) => {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    if (j.result === undefined) throw new Error(`${method}: 200 response without result`);
    return j.result;
  };
}

export function decodeLiq(log) {
  const d = log.data.replace(/^0x/, '');
  const w = (i) => d.slice(i * 64, i * 64 + 64);
  return {
    coll: addrOf(log.topics[1]), debt: addrOf(log.topics[2]), user: addrOf(log.topics[3]),
    cover: BigInt('0x' + w(0)), seized: BigInt('0x' + w(1)), liquidator: addrOf(w(2)),
    block: num(log.blockNumber), tx: log.transactionHash,
  };
}

// pure arithmetic, unit-tested in selftest
export function economics(e, o) {
  const collUsd = Number(e.seized) / 10 ** o.decColl * Number(o.pxColl) / 1e8;
  const debtUsd = Number(e.cover) / 10 ** o.decDebt * Number(o.pxDebt) / 1e8;
  const bonusUsd = collUsd - debtUsd;
  const netBonus = bonusUsd * (1 - o.pfee);
  const nativeUsd = Number(o.pxNative) / 1e8;
  const gasUsd = Number(o.gasUsed * o.effGasPrice) / 1e18 * nativeUsd;
  const prioUsd = Number(o.gasUsed * (o.effGasPrice > o.baseFee ? o.effGasPrice - o.baseFee : 0n)) / 1e18 * nativeUsd;
  const swapUsd = collUsd * o.swapBps / 1e4;
  const winnerNet = netBonus - swapUsd - gasUsd;
  return { collUsd, debtUsd, bonusUsd, netBonus, gasUsd, prioUsd, swapUsd, winnerNet, prioShare: netBonus > 0 ? prioUsd / netBonus : NaN };
}

const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };
const pct = (a, p) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };

export async function run(opt, rpc) {
  const pool = opt.pool.toLowerCase();
  const provider = addrOf(await rpc('eth_call', [{ to: pool, data: SEL.providerOf }, 'latest']));
  const oracle = addrOf(await rpc('eth_call', [{ to: provider, data: SEL.oracleOf }, 'latest']));
  const logs = [];
  for (let b = opt.from; b <= opt.to; b += opt.chunk) {
    const to = Math.min(opt.to, b + opt.chunk - 1);
    logs.push(...await rpc('eth_getLogs', [{ address: pool, topics: [TOPIC], fromBlock: '0x' + b.toString(16), toBlock: '0x' + to.toString(16) }]));
  }
  let events = logs.map(decodeLiq);
  const total = events.length;
  if (events.length > opt.maxEvents) { const step = events.length / opt.maxEvents; events = Array.from({ length: opt.maxEvents }, (_, i) => events[Math.floor(i * step)]); }
  const decCache = new Map();
  const decimals = async (t) => { if (!decCache.has(t)) decCache.set(t, num(await rpc('eth_call', [{ to: t, data: SEL.decimals }, 'latest']))); return decCache.get(t); };
  const px = async (t, blk) => big(await rpc('eth_call', [{ to: oracle, data: SEL.price + pad(t) }, '0x' + blk.toString(16)]));
  const rows = []; let unpriced = 0;
  for (const e of events) {
    try {
      const [tx, rc, blk] = await Promise.all([rpc('eth_getTransactionByHash', [e.tx]), rpc('eth_getTransactionReceipt', [e.tx]), rpc('eth_getBlockByNumber', ['0x' + e.block.toString(16), false])]);
      const pb = e.block - 1;
      const [pxColl, pxDebt, pxNative, decColl, decDebt] = await Promise.all([px(e.coll, pb), px(e.debt, pb), px(opt.native, pb), decimals(e.coll), decimals(e.debt)]);
      if (pxColl === 0n || pxDebt === 0n || pxNative === 0n) throw new Error('zero price');
      const m = economics(e, { decColl, decDebt, pxColl, pxDebt, pxNative, pfee: opt.pfee, swapBps: opt.swapBps, gasUsed: big(rc.gasUsed), effGasPrice: big(rc.effectiveGasPrice), baseFee: big(blk.baseFeePerGas) });
      rows.push({ ...e, ...m, txIndex: num(tx.transactionIndex), prioGwei: Number(big(rc.effectiveGasPrice) - big(blk.baseFeePerGas)) / 1e9 });
    } catch (err) { unpriced++; }
  }
  const big$ = rows.filter((r) => r.debtUsd >= opt.minUsd);
  const byLiq = new Map(); for (const r of rows) byLiq.set(r.liquidator, (byLiq.get(r.liquidator) || 0) + 1);
  const top = [...byLiq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const summary = {
    pool, blocks: [opt.from, opt.to], eventsTotal: total, eventsAnalysed: events.length, priced: rows.length, unpriced,
    assumptions: { pfee: opt.pfee, swapBps: opt.swapBps, minUsd: opt.minUsd },
    all: stats(rows), overMinUsd: stats(big$),
    winnersTop5: top.map(([a, n]) => ({ liquidator: a, events: n, share: +(n / Math.max(1, rows.length)).toFixed(3) })),
    distinctWinners: byLiq.size,
  };
  return { summary, rows };
}
function stats(r) {
  const n = r.length;
  return {
    n, medianDebtUsd: +median(r.map((x) => x.debtUsd)).toFixed(2), medianNetBonusUsd: +median(r.map((x) => x.netBonus)).toFixed(2),
    medianGasUsd: +median(r.map((x) => x.gasUsd)).toFixed(4), medianPrioShareOfNetBonus: +median(r.map((x) => x.prioShare)).toFixed(3),
    p90PrioShare: +pct(r.map((x) => x.prioShare), 0.9).toFixed(3), medianWinnerNetUsd: +median(r.map((x) => x.winnerNet)).toFixed(2),
    shareWinnerNetBelow1Usd: n ? +(r.filter((x) => x.winnerNet < 1).length / n).toFixed(3) : NaN,
    sumPositiveWinnerNetUsd: +r.filter((x) => x.winnerNet > 0).reduce((s, x) => s + x.winnerNet, 0).toFixed(2),
    medianPrioGwei: +median(r.map((x) => x.prioGwei)).toFixed(2),
  };
}

function parseArgs(argv) {
  const f = {}; for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) { const k = argv[i].slice(2); f[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true; }
  return f;
}

// ── offline selftest: mock RPC with hand-computable numbers ──
async function selftest() {
  const A = (n) => '0x' + n.toString(16).padStart(40, '0');
  const COLL = A(0xc0), DEBT = A(0xd0), NATIVE = A(0xe0), POOL = A(0xaa), PROV = A(0xbb), ORC = A(0xcc);
  const w = (v) => BigInt(v).toString(16).padStart(64, '0');
  // event: cover 1000 debt (6 dec) = $1000; seized 1.05 coll token (18 dec) at $1000 = $1050 -> bonus $50, net $45 at pfee 0.1
  const log = { address: POOL, topics: [TOPIC, '0x' + pad(COLL), '0x' + pad(DEBT), '0x' + pad(A(0x11))], data: '0x' + w(1000n * 10n ** 6n) + w(1050000000000000000n) + pad(A(0x99)) + w(0), blockNumber: '0x64', transactionHash: '0x' + 'ab'.repeat(32) };
  const px = { [COLL]: 1000n * 10n ** 8n, [DEBT]: 1n * 10n ** 8n, [NATIVE]: 5n * 10n ** 7n };   // coll $1000, debt $1, native $0.5
  const dec = { [COLL]: 18, [DEBT]: 6, [NATIVE]: 18 };
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const q = JSON.parse(b); let result;
      const p = q.params;
      if (q.method === 'eth_call') {
        const { to, data } = p[0];
        if (data === SEL.providerOf) result = '0x' + pad(PROV);
        else if (data === SEL.oracleOf) result = '0x' + pad(ORC);
        else if (data.startsWith(SEL.price)) result = '0x' + px['0x' + data.slice(34)].toString(16);
        else if (data === SEL.decimals) result = '0x' + dec[to].toString(16);
      } else if (q.method === 'eth_getLogs') result = [log];
      else if (q.method === 'eth_getTransactionByHash') result = { transactionIndex: '0x3' };
      else if (q.method === 'eth_getTransactionReceipt') result = { gasUsed: '0x' + (500000).toString(16), effectiveGasPrice: '0x' + (150n * 10n ** 9n).toString(16) };
      else if (q.method === 'eth_getBlockByNumber') result = { baseFeePerGas: '0x' + (50n * 10n ** 9n).toString(16) };
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(result === undefined ? { jsonrpc: '2.0', id: q.id, error: { message: 'unknown ' + q.method } } : { jsonrpc: '2.0', id: q.id, result }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const { summary, rows } = await run({ pool: POOL, from: 100, to: 100, chunk: 2000, native: NATIVE, pfee: 0.1, swapBps: 30, minUsd: 500, maxEvents: 10 }, makeRpc(url));
  srv.close();
  const r = rows[0]; const near = (a, b) => Math.abs(a - b) < 1e-6; const bad = [];
  // gas: 500000 * 150 gwei = 0.075 native = $0.0375 ; prio: 500000 * 100 gwei = 0.05 native = $0.025 ; swap: 1050 * 0.003 = 3.15
  if (rows.length !== 1 || summary.unpriced !== 0) bad.push('row count');
  if (!near(r.collUsd, 1050) || !near(r.debtUsd, 1000)) bad.push(`usd ${r.collUsd} ${r.debtUsd}`);
  if (!near(r.bonusUsd, 50) || !near(r.netBonus, 45)) bad.push('bonus');
  if (!near(r.gasUsd, 0.0375) || !near(r.prioUsd, 0.025)) bad.push(`gas ${r.gasUsd} ${r.prioUsd}`);
  if (!near(r.winnerNet, 45 - 3.15 - 0.0375)) bad.push(`net ${r.winnerNet}`);
  if (!near(r.prioShare, 0.025 / 45)) bad.push('prioShare');
  if (r.liquidator !== A(0x99) || r.user !== A(0x11) || r.txIndex !== 3) bad.push('decode');
  console.log(bad.length ? 'SELFTEST FAIL: ' + bad.join('; ') : 'SELFTEST PASS (parse + economics + summary)'); if (!bad.length) console.log(JSON.stringify(summary));
  process.exit(bad.length ? 1 : 0);
}

if (process.argv[1] && process.argv[1].endsWith('liq-backtest.mjs')) {
  const f = parseArgs(process.argv.slice(2));
  if (f.selftest) await selftest();
  else {
    for (const k of ['rpc', 'pool', 'from', 'to', 'native']) if (!f[k]) { console.error(`missing --${k} (see header)`); process.exit(2); }
    const opt = { pool: f.pool, from: +f.from, to: +f.to, native: f.native, swapBps: +(f['swap-bps'] ?? 30), pfee: +(f.pfee ?? 0.1), minUsd: +(f['min-usd'] ?? 1000), maxEvents: +(f['max-events'] ?? 300), chunk: +(f.chunk ?? 2000) };
    const { summary, rows } = await run(opt, makeRpc(f.rpc));
    console.log(JSON.stringify(summary, null, 1));
    if (f.out) writeFileSync(String(f.out), 'block,tx,liquidator,user,debtUsd,collUsd,netBonus,gasUsd,prioUsd,winnerNet,prioShare,prioGwei,txIndex\n' + rows.map((r) => [r.block, r.tx, r.liquidator, r.user, r.debtUsd, r.collUsd, r.netBonus, r.gasUsd, r.prioUsd, r.winnerNet, r.prioShare, r.prioGwei, r.txIndex].join(',')).join('\n') + '\n');
  }
}
