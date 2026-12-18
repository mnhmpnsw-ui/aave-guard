#!/usr/bin/env node
// tools/fee-race-scan.mjs  (read-only)
// Extends tools/winner-concentration.mjs (aave-guard PR #50, must be merged first: this file imports it).
// Question it answers for ANY permissionless "call this function, get a fee" job (liquidation reserve, keeper tip,
// harvest call fee, stale-order cancel fee, ...):
//   1. who wins it (top-3 share, same kill rule: > 50% => contested => dead)
//   2. is the fee larger than the winner's own gas (net per tx, in native units and optionally USD)
//   3. what is the positive net per 30 days, and what is left if the top-3 keep their share (labelled ESTIMATE)
// It calls only: eth_blockNumber, eth_getLogs, eth_getTransactionByHash, eth_getTransactionReceipt.
// No keys, no signing, no sends. Prices are NEVER fetched or assumed: the caller passes them, or gets native units only.
// Event signatures and addresses are NEVER built in: take them from the protocol's verified source / explorer ABI.
//
// usage:
//   node tools/fee-race-scan.mjs --rpc <url> --address <0x..> (--sig "Event(type,...)" | --topic0 <0x..>) \
//        --fee-word <I> [--fee-decimals 18] [--fee-in-native 1] [--native-usd P] [--fee-usd P] \
//        [--by tx-from|topic:N] [--from N] [--to N|latest] [--days N --blocks-per-day N] \
//        [--chunk 2000] [--max-tx 1500] [--kill-top3 0.5] [--min-events 20] [--min-monthly-usd X]
//   fee units: fee_native = word/10^decimals * fee-in-native   (fee-in-native = 1 when the fee token IS the gas token;
//   otherwise the caller supplies how many native tokens one fee token is worth). --fee-usd and --native-usd are optional.
//   node tools/fee-race-scan.mjs --selftest
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { analyse, topicOf } from './winner-concentration.mjs';

const READ_ONLY = new Set(['eth_blockNumber', 'eth_getLogs', 'eth_getTransactionByHash', 'eth_getTransactionReceipt']);
export async function rpc(url, method, params) {
  if (!READ_ONLY.has(method)) throw new Error('refused: ' + method);
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!res.ok) throw new Error('http ' + res.status);
  const j = await res.json();
  if (j.error) throw new Error(String(j.error.message || JSON.stringify(j.error)));
  return j.result;
}
async function logsChunked(url, filter, from, to, chunk) {
  const out = []; let size = chunk, a = from;
  while (a <= to) {
    const b = Math.min(to, a + size - 1);
    try { out.push(...(await rpc(url, 'eth_getLogs', [{ ...filter, fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]))); a = b + 1; if (size < chunk) size = Math.min(chunk, size * 2); }
    catch (e) { if (size <= 50) throw e; size = Math.max(50, Math.floor(size / 2)); }
  }
  return out;
}
const median = (arr) => { const s = [...arr].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
const addrFromTopic = (t) => ('0x' + String(t).slice(-40)).toLowerCase();

// pure: txs = [{winner, block, feeNative, gasNative}], one row per transaction (batched events already summed)
export function economics(txs, { days, sampleFactor = 1, killTop3 = 0.5, minEvents = 20, minMonthlyUsd = 0, nativeUsd } = {}) {
  const conc = analyse(txs.map((t) => ({ winner: t.winner, block: t.block, value: t.feeNative - t.gasNative })), { killTop3, minEvents });
  const nets = txs.map((t) => t.feeNative - t.gasNative);
  const positive = nets.filter((n) => n > 0);
  const posSum = positive.reduce((s, n) => s + n, 0);
  const perMonth = (days > 0 ? 30 / days : 0) * sampleFactor;
  const monthlyPosNative = posSum * perMonth;
  const monthlyUncontestedEstimateNative = monthlyPosNative * (1 - conc.top3Share); // ESTIMATE, not a measurement
  const usd = (x) => (nativeUsd ? x * nativeUsd : undefined);
  let verdict = conc.verdict;
  if (verdict === 'ALIVE_NOT_CONCENTRATED') {
    if (median(nets) <= 0) verdict = 'DEAD_FEE_BELOW_GAS';
    else if (minMonthlyUsd > 0 && nativeUsd && usd(monthlyUncontestedEstimateNative) < minMonthlyUsd) verdict = 'DEAD_TOO_SMALL';
  }
  return {
    txs: txs.length, distinctWinners: conc.distinctWinners, top1Share: conc.top1Share, top3Share: conc.top3Share, top10: conc.top10,
    netPositiveShare: txs.length ? positive.length / txs.length : 0, medianNetNative: median(nets), medianFeeNative: median(txs.map((t) => t.feeNative)), medianGasNative: median(txs.map((t) => t.gasNative)),
    monthlyPositiveNetNative: monthlyPosNative, monthlyUncontestedEstimateNative,
    medianNetUsd: usd(median(nets)), monthlyPositiveNetUsd: usd(monthlyPosNative), monthlyUncontestedEstimateUsd: usd(monthlyUncontestedEstimateNative),
    note: 'monthlyUncontestedEstimate = positive net x (1 - top3 share): my estimate, not a measurement. Gas = gasUsed x effectiveGasPrice of the winner tx (L1 data fee on L2 chains is NOT included unless the RPC receipt exposes it in effectiveGasPrice).',
    killTop3, minEvents, verdict,
  };
}

export async function collect(o) {
  const topic0 = o.topic0 || topicOf(o.sig);
  const head = parseInt(await rpc(o.rpc, 'eth_blockNumber', []), 16);
  const to = o.to === undefined || o.to === 'latest' ? head : Number(o.to);
  const bpd = Number(o.blocksPerDay || 7200), days = o.from !== undefined ? Math.max(1e-9, (to - Number(o.from) + 1) / bpd) : Number(o.days || 7);
  const from = o.from !== undefined ? Number(o.from) : Math.max(0, to - Math.round(days * bpd));
  const logs = await logsChunked(o.rpc, { address: o.address, topics: [topic0] }, from, to, Number(o.chunk || 2000));
  if (o.feeWord === undefined) throw new Error('need --fee-word');
  const dec = Number(o.feeDecimals ?? 18), toNative = Number(o.feeInNative ?? 1), w = Number(o.feeWord);
  const by = o.by || 'tx-from';
  const groups = new Map();
  for (const l of logs) {
    const word = l.data.slice(2 + 64 * w, 2 + 64 * (w + 1));
    const fee = (Number(BigInt('0x' + (word || '0'))) / 10 ** dec) * toNative;
    const g = groups.get(l.transactionHash) || { block: parseInt(l.blockNumber, 16), fee: 0, topicWinner: by.startsWith('topic:') ? addrFromTopic(l.topics[Number(by.split(':')[1])]) : undefined };
    g.fee += fee; groups.set(l.transactionHash, g);
  }
  const hashes = [...groups.keys()], cap = Number(o.maxTx || 1500);
  const sample = hashes.length > cap ? hashes.filter((_, i) => i % Math.ceil(hashes.length / cap) === 0) : hashes;
  const sampleFactor = sample.length ? hashes.length / sample.length : 1;
  const txs = []; const queue = [...sample];
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const h = queue.pop(); const g = groups.get(h);
      const rc = await rpc(o.rpc, 'eth_getTransactionReceipt', [h]);
      if (!rc) continue;
      const gasNative = (Number(BigInt(rc.gasUsed)) * Number(BigInt(rc.effectiveGasPrice || '0x0'))) / 1e18;
      let winner = g.topicWinner;
      if (!winner) winner = String((await rpc(o.rpc, 'eth_getTransactionByHash', [h])) ?.from).toLowerCase();
      txs.push({ winner, block: g.block, feeNative: g.fee, gasNative });
    }
  }));
  const nativeUsd = o.nativeUsd !== undefined ? Number(o.nativeUsd) : undefined;
  return { range: { from, to, head, days }, topic0, logsFound: logs.length, txsFound: hashes.length, txsAnalysed: txs.length, sampled: sample.length !== hashes.length, ...economics(txs, { days, sampleFactor, killTop3: Number(o.killTop3 || 0.5), minEvents: Number(o.minEvents || 20), minMonthlyUsd: Number(o.minMonthlyUsd || 0), nativeUsd }) };
}

async function selftest() {
  const ok = []; const check = (n, c) => { ok.push(!!c); console.log((c ? 'PASS ' : 'FAIL ') + n); };
  const hx = (n) => '0x' + BigInt(n).toString(16);
  const word = (n) => BigInt(n).toString(16).padStart(64, '0');
  // pure economics
  const rows = (winners, fee, gas) => winners.map((w, i) => ({ winner: w, block: 100 + i * 5, feeNative: fee, gasNative: gas }));
  const many = Array.from({ length: 100 }, (_, i) => '0x' + (i % 50 + 16).toString(16).padStart(40, '0'));
  const A = '0x' + 'a'.repeat(40);
  let e = economics(rows(many, 0.003, 0.001), { days: 10 });
  check('open + fee>gas => ALIVE_NOT_CONCENTRATED', e.verdict === 'ALIVE_NOT_CONCENTRATED');
  check('median net = fee - gas', Math.abs(e.medianNetNative - 0.002) < 1e-12);
  check('monthly positive net = 100 tx x 0.002 x 30/10 = 0.6', Math.abs(e.monthlyPositiveNetNative - 0.6) < 1e-9);
  check('uncontested estimate = 0.6 x (1 - 0.06)', Math.abs(e.monthlyUncontestedEstimateNative - 0.6 * 0.94) < 1e-9);
  e = economics(rows(many, 0.0005, 0.001), { days: 10 });
  check('fee below gas => DEAD_FEE_BELOW_GAS', e.verdict === 'DEAD_FEE_BELOW_GAS' && e.netPositiveShare === 0);
  e = economics(rows([...Array(80).fill(A), ...many.slice(0, 20)], 0.003, 0.001), { days: 10 });
  check('profitable but top-3 > 50% => DEAD_CONTESTED', e.verdict === 'DEAD_CONTESTED');
  e = economics(rows(many.slice(0, 5), 0.003, 0.001), { days: 10 });
  check('< min-events => INSUFFICIENT_EVENTS', e.verdict === 'INSUFFICIENT_EVENTS');
  e = economics(rows(many, 0.003, 0.001), { days: 10, nativeUsd: 1000, minMonthlyUsd: 1000 });
  check('USD floor: 0.564 native x 1000 = 564 < 1000 => DEAD_TOO_SMALL', e.verdict === 'DEAD_TOO_SMALL' && Math.abs(e.monthlyUncontestedEstimateUsd - 564) < 1e-6);
  e = economics(rows(many, 0.003, 0.001), { days: 10, sampleFactor: 2 });
  check('sampleFactor scales the monthly sum', Math.abs(e.monthlyPositiveNetNative - 1.2) < 1e-9);
  // mock RPC
  const txOf = (i) => '0x' + i.toString(16).padStart(64, '0');
  const logs = []; const from = {}; const tx = (i, w, nEvents) => { for (let k = 0; k < nEvents; k++) logs.push({ blockNumber: hx(2000 + i * 4), transactionHash: txOf(i), topics: ['0xaa', '0x' + '0'.repeat(24) + w.slice(2)], data: '0x' + word(2n * 10n ** 15n) }); from[txOf(i)] = w; };
  for (let i = 0; i < 60; i++) tx(i, '0x' + (i % 30 + 16).toString(16).padStart(40, '0'), i === 0 ? 2 : 1); // tx 0 batches two events
  const seen = { methods: new Set(), logsRejected: 0 };
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    const q = JSON.parse(b); seen.methods.add(q.method); const reply = (result, error) => res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result, error }));
    if (q.method === 'eth_blockNumber') return reply(hx(2400));
    if (q.method === 'eth_getLogs') { const f = parseInt(q.params[0].fromBlock, 16), t = parseInt(q.params[0].toBlock, 16); if (t - f + 1 > 100) { seen.logsRejected++; return reply(undefined, { message: 'range too large' }); } return reply(logs.filter((l) => parseInt(l.blockNumber, 16) >= f && parseInt(l.blockNumber, 16) <= t)); }
    if (q.method === 'eth_getTransactionReceipt') return reply({ gasUsed: hx(100000), effectiveGasPrice: hx(10n ** 9n) }); // 1e-4 native per tx
    if (q.method === 'eth_getTransactionByHash') return reply({ from: from[q.params[0]] });
    return reply(undefined, { message: 'unexpected ' + q.method });
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const url = 'http://127.0.0.1:' + srv.address().port;
  const base = { rpc: url, address: '0x' + '1'.repeat(40), topic0: '0xaa', from: 2000, to: 2400, chunk: 1000, feeWord: 0, feeDecimals: 18, blocksPerDay: 7200 };
  const r = await collect(base);
  check('range error is halved and retried; 61 logs in 60 txs found', seen.logsRejected > 0 && r.logsFound === 61 && r.txsFound === 60);
  check('batched tx: two events summed into one tx fee (0.004), gas counted once (1e-4)', Math.abs(r.medianFeeNative - 0.002) < 1e-12 && r.txsAnalysed === 60);
  check('median gas = 1e-4 from gasUsed x effectiveGasPrice', Math.abs(r.medianGasNative - 1e-4) < 1e-15);
  check('30 distinct winners, top3 share = 0.1 => ALIVE', r.distinctWinners === 30 && r.verdict === 'ALIVE_NOT_CONCENTRATED' && Math.abs(r.top3Share - 0.1) < 1e-9);
  const r2 = await collect({ ...base, by: 'topic:1' });
  check('topic:N mode gives same winner count without tx lookups needed for winner', r2.distinctWinners === 30);
  const r3 = await collect({ ...base, maxTx: 20 });
  check('sampling: 60 txs capped near 20, monthly scaled back up', r3.sampled && r3.txsAnalysed <= 30 && Math.abs(r3.monthlyPositiveNetNative / r.monthlyPositiveNetNative - 1) < 0.2);
  check('only read methods were ever sent', [...seen.methods].every((m) => READ_ONLY.has(m)));
  let refused = false; try { await rpc(url, 'eth_sendRawTransaction', ['0x00']); } catch { refused = true; }
  check('write methods are refused client-side', refused);
  srv.close();
  const bad = ok.filter((x) => !x).length; console.log(bad ? `FAILED ${bad}/${ok.length}` : `ALL OK ${ok.length}/${ok.length}`); process.exit(bad ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2), o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase()); o[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
  if (o.selftest) await selftest();
  else if (!o.rpc || !o.address || !(o.sig || o.topic0)) { console.error('need --rpc --address, --sig or --topic0, and --fee-word (or --selftest)'); process.exit(2); }
  else console.log(JSON.stringify(await collect(o), null, 2));
}
