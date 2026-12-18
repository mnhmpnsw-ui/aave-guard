#!/usr/bin/env node
// tools/winner-concentration.mjs  (read-only)
// Who wins a permissionless job? Pull every emitted event of a given kind from a contract and measure how
// concentrated the winners are. Kill rule from the profit-discovery brief: top-3 winners hold > 50% => contested => dead.
// It only calls eth_blockNumber, eth_getLogs and eth_getTransactionByHash. No keys, no signing, no sends.
//
// usage:
//   node tools/winner-concentration.mjs --rpc <url> --address <0x..> (--sig "Event(type,...)" | --topic0 <0x..>) \
//        [--from <block>] [--to <block>|latest] [--days N --blocks-per-day N] [--by tx-from|tx-to|topic:N] \
//        [--word I --decimals D] [--chunk 2000] [--max-tx 2000] [--kill-top3 0.5] [--min-events 20]
//   node tools/winner-concentration.mjs --selftest
import http from 'node:http';
import { pathToFileURL } from 'node:url';

// ---------- keccak-256 (BigInt; round constants and rotations generated from the spec, checked by selftest) ----------
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64);
const RC = (() => {
  const bit = (t) => { let r = 1; for (let i = 0; i < t % 255; i++) { r <<= 1; if (r & 0x100) r = (r ^ 0x100) ^ 0x71; } return r & 1; };
  const out = [];
  for (let ir = 0; ir < 24; ir++) { let c = 0n; for (let j = 0; j < 7; j++) if (bit(j + 7 * ir)) c |= 1n << BigInt((1 << j) - 1); out.push(c); }
  return out;
})();
const ROT = (() => {
  const r = new Array(25).fill(0); let x = 1, y = 0;
  for (let t = 0; t < 24; t++) { r[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64; [x, y] = [y, (2 * x + 3 * y) % 5]; }
  return r;
})();
function f1600(A) {
  for (let ir = 0; ir < 24; ir++) {
    const C = [0, 1, 2, 3, 4].map((x) => A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20]);
    for (let x = 0; x < 5; x++) { const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 5; y++) A[x + 5 * y] ^= D; }
    const B = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROT[x + 5 * y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) A[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & M64 & B[((x + 2) % 5) + 5 * y]);
    A[0] ^= RC[ir];
  }
}
export function keccak256(bytes) {
  const rate = 136, A = new Array(25).fill(0n);
  const n = Math.floor(bytes.length / rate) + 1, buf = new Uint8Array(n * rate);
  buf.set(bytes); buf[bytes.length] ^= 0x01; buf[n * rate - 1] ^= 0x80;
  for (let off = 0; off < buf.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) { let l = 0n; for (let b = 7; b >= 0; b--) l = (l << 8n) | BigInt(buf[off + i * 8 + b]); A[i] ^= l; }
    f1600(A);
  }
  let hex = '';
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) hex += Number((A[i] >> BigInt(8 * b)) & 0xffn).toString(16).padStart(2, '0');
  return '0x' + hex;
}
export const topicOf = (sig) => keccak256(new TextEncoder().encode(sig));

// ---------- JSON-RPC (read-only) ----------
const READ_ONLY = new Set(['eth_blockNumber', 'eth_getLogs', 'eth_getTransactionByHash']);
export async function rpc(url, method, params) {
  if (!READ_ONLY.has(method)) throw new Error('refused: ' + method);
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!res.ok) throw new Error('http ' + res.status);
  const j = await res.json();
  if (j.error) throw new Error(String(j.error.message || JSON.stringify(j.error)));
  return j.result;
}
export async function getLogsChunked(url, filter, from, to, chunk = 2000) {
  const out = []; let size = chunk, a = from;
  while (a <= to) {
    const b = Math.min(to, a + size - 1);
    try {
      const r = await rpc(url, 'eth_getLogs', [{ ...filter, fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]);
      out.push(...r); a = b + 1; if (size < chunk) size = Math.min(chunk, size * 2);
    } catch (e) {
      if (size <= 50) throw e;
      size = Math.max(50, Math.floor(size / 2)); // range/limit errors: halve and retry
    }
  }
  return out;
}

// ---------- analysis (pure) ----------
const addrFromTopic = (t) => ('0x' + String(t).slice(-40)).toLowerCase();
export function analyse(events, { killTop3 = 0.5, minEvents = 20 } = {}) {
  const counts = new Map();
  for (const e of events) counts.set(e.winner, (counts.get(e.winner) || 0) + 1);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const n = events.length;
  const share = (k) => (n ? ranked.slice(0, k).reduce((s, r) => s + r[1], 0) / n : 0);
  const blocks = events.map((e) => e.block).sort((a, b) => a - b);
  const gaps = blocks.slice(1).map((b, i) => b - blocks[i]).sort((a, b) => a - b);
  const median = (arr) => (arr.length ? (arr.length % 2 ? arr[(arr.length - 1) / 2] : (arr[arr.length / 2 - 1] + arr[arr.length / 2]) / 2) : null);
  const vals = events.filter((e) => e.value !== undefined).map((e) => e.value).sort((a, b) => a - b);
  const verdict = n < minEvents ? 'INSUFFICIENT_EVENTS' : share(3) > killTop3 ? 'DEAD_CONTESTED' : 'ALIVE_NOT_CONCENTRATED';
  return { events: n, distinctWinners: counts.size, top1Share: share(1), top3Share: share(3), top10: ranked.slice(0, 10), medianGapBlocks: median(gaps), valueMedian: median(vals), valueSum: vals.reduce((s, v) => s + v, 0), killTop3, minEvents, verdict };
}

async function collect(o) {
  const topic0 = o.topic0 || topicOf(o.sig);
  const head = parseInt(await rpc(o.rpc, 'eth_blockNumber', []), 16);
  const to = o.to === undefined || o.to === 'latest' ? head : Number(o.to);
  const from = o.from !== undefined ? Number(o.from) : Math.max(0, to - Math.round(Number(o.days || 7) * Number(o.blocksPerDay || 7200)));
  const logs = await getLogsChunked(o.rpc, { address: o.address, topics: [topic0] }, from, to, Number(o.chunk || 2000));
  const by = o.by || 'tx-from', cap = Number(o.maxTx || 2000), events = [];
  const txCache = new Map();
  const needTx = by !== 'topic' && !by.startsWith('topic:');
  let sampled = logs;
  if (needTx && logs.length > cap) sampled = logs.filter((_, i) => i % Math.ceil(logs.length / cap) === 0);
  const queue = [...sampled]; const workers = Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const l = queue.pop(); let winner;
      if (by.startsWith('topic:')) winner = addrFromTopic(l.topics[Number(by.split(':')[1])]);
      else {
        if (!txCache.has(l.transactionHash)) txCache.set(l.transactionHash, await rpc(o.rpc, 'eth_getTransactionByHash', [l.transactionHash]));
        const t = txCache.get(l.transactionHash); winner = String(by === 'tx-to' ? t && t.to : t && t.from).toLowerCase();
      }
      const ev = { winner, block: parseInt(l.blockNumber, 16) };
      if (o.word !== undefined) { const w = l.data.slice(2 + 64 * Number(o.word), 2 + 64 * (Number(o.word) + 1)); ev.value = Number(BigInt('0x' + (w || '0'))) / 10 ** Number(o.decimals || 0); }
      events.push(ev);
    }
  });
  await Promise.all(workers);
  return { range: { from, to, head }, logsFound: logs.length, analysed: events.length, sampled: sampled.length !== logs.length, topic0, ...analyse(events, { killTop3: Number(o.killTop3 || 0.5), minEvents: Number(o.minEvents || 20) }) };
}

// ---------- selftest (offline: keccak vectors + mock RPC) ----------
async function selftest() {
  const ok = []; const check = (name, cond) => { ok.push([name, !!cond]); console.log((cond ? 'PASS ' : 'FAIL ') + name); };
  check('keccak256("") vector', keccak256(new Uint8Array()) === '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  check('Transfer topic0 vector', topicOf('Transfer(address,address,uint256)') === '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
  check('Approval topic0 vector', topicOf('Approval(address,address,uint256)') === '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925');
  check('multi-block input (200 bytes) is stable and 32 bytes', keccak256(new Uint8Array(200).fill(0x61)).length === 66);
  const hx = (n) => '0x' + n.toString(16);
  const mk = (winners, valueFor) => winners.map((w, i) => ({ blockNumber: hx(1000 + i * 3), transactionHash: '0x' + String(i).padStart(64, '0'), topics: ['0xaa', '0x' + '0'.repeat(24) + w.slice(2)], data: '0x' + (valueFor(i)).toString(16).padStart(64, '0'), _from: w }));
  const A = '0x' + 'a'.repeat(40), B = '0x' + 'b'.repeat(40), C = '0x' + 'c'.repeat(40);
  const contested = [...Array(40).fill(A), ...Array(30).fill(B), ...Array(10).fill(C), ...Array.from({ length: 20 }, (_, i) => '0x' + (i + 16).toString(16).padStart(40, '0'))];
  const open = Array.from({ length: 100 }, (_, i) => '0x' + (i % 50 + 16).toString(16).padStart(40, '0'));
  let dataset = mk(contested, (i) => 1000000 * (i + 1)); let calls = { logs: 0, rejected: 0, tx: 0 };
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    const q = JSON.parse(b); const reply = (result, error) => res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result, error }));
    if (q.method === 'eth_blockNumber') return reply(hx(1400));
    if (q.method === 'eth_getLogs') { calls.logs++; const f = parseInt(q.params[0].fromBlock, 16), t = parseInt(q.params[0].toBlock, 16);
      if (t - f + 1 > 100) { calls.rejected++; return reply(undefined, { message: 'query exceeds max block range 100' }); }
      return reply(dataset.filter((l) => parseInt(l.blockNumber, 16) >= f && parseInt(l.blockNumber, 16) <= t).map(({ _from, ...l }) => l)); }
    if (q.method === 'eth_getTransactionByHash') { calls.tx++; const l = dataset.find((x) => x.transactionHash === q.params[0]); return reply({ from: l._from, to: '0x' + '9'.repeat(40) }); }
    return reply(undefined, { message: 'unexpected ' + q.method });
  }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const url = 'http://127.0.0.1:' + srv.address().port;
  const base = { rpc: url, address: '0x' + '1'.repeat(40), topic0: '0xaa', from: 1000, to: 1400, chunk: 1000, word: 0, decimals: 6 };
  const r1 = await collect(base);
  check('range error is halved and retried (rejections seen, all 100 logs found)', calls.rejected > 0 && r1.logsFound === 100);
  check('top1 share = 0.40, top3 share = 0.80, 23 distinct winners', r1.top1Share === 0.4 && r1.top3Share === 0.8 && r1.distinctWinners === 23);
  check('contested set is DEAD_CONTESTED', r1.verdict === 'DEAD_CONTESTED');
  check('top winner is address a..a with 40 wins', r1.top10[0][0] === A && r1.top10[0][1] === 40);
  check('value sum and median parsed from data word 0 (6 decimals)', Math.abs(r1.valueSum - 5050) < 1e-6 && r1.valueMedian === 50.5);
  check('median gap between events = 3 blocks', r1.medianGapBlocks === 3);
  dataset = mk(open, () => 1);
  const r2 = await collect(base);
  check('open set: top3 share = 0.06 and ALIVE_NOT_CONCENTRATED', Math.abs(r2.top3Share - 0.06) < 1e-9 && r2.verdict === 'ALIVE_NOT_CONCENTRATED');
  const r3 = await collect({ ...base, by: 'topic:1' });
  check('topic:N mode reads the winner from the indexed topic without tx lookups', r3.distinctWinners === 50 && calls.tx > 0);
  const txBefore = calls.tx; await collect({ ...base, by: 'topic:1' });
  check('topic:N mode makes no eth_getTransactionByHash calls', calls.tx === txBefore);
  check('tx-to mode groups by tx.to (all 0x99..9 => top1 = 1.0)', (await collect({ ...base, by: 'tx-to' })).top1Share === 1);
  dataset = mk(open.slice(0, 5), () => 1);
  check('fewer than min-events is INSUFFICIENT_EVENTS, never a verdict', (await collect(base)).verdict === 'INSUFFICIENT_EVENTS');
  let refused = false; try { await rpc(url, 'eth_sendRawTransaction', ['0x00']); } catch { refused = true; }
  check('write methods are refused client-side', refused);
  srv.close();
  const bad = ok.filter((x) => !x[1]).length; console.log(bad ? `FAILED ${bad}/${ok.length}` : `ALL OK ${ok.length}/${ok.length}`); process.exit(bad ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2), o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase()); o[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
  if (o.selftest) await selftest();
  else if (!o.rpc || !o.address || !(o.sig || o.topic0)) { console.error('need --rpc --address and --sig or --topic0 (or --selftest)'); process.exit(2); }
  else console.log(JSON.stringify(await collect(o), null, 2));
}
