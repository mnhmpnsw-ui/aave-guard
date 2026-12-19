#!/usr/bin/env node
// liq-dwell.mjs — READ-ONLY. How long did a position sit LIQUIDATABLE before somebody liquidated it?
// That one number separates a closed market (dwell 0-1 blocks: bots own it) from an open one (minutes to hours: room for a
// slow, cheap, patient liquidator). Works for any Aave v3 pool or fork that exposes getUserAccountData (Spark, small chains).
//
//   node liq-dwell.mjs --rpc URL --pool 0xPool --from N --to M [--block-time 2] [--max-events 150] [--max-back 20000] [--out dwell.csv]
//   node liq-dwell.mjs --selftest
//
// For each LiquidationCall at block N: read health factor at block N-1 (state after block N-1). If HF >= 1 there, dwell = 0
// ("became liquidatable inside block N", e.g. an oracle update bundled with the liquidation). Otherwise step back
// exponentially until HF >= 1, then binary-search the first block F with HF < 1. dwell = N - F blocks.
// ASSUMPTION (stated): HF stays below 1 from F up to N-1 (no oscillation). Needs an ARCHIVE node for old blocks;
// events whose history cannot be read are counted as unread and excluded, never guessed.
import { writeFileSync } from 'node:fs';
import http from 'node:http';

const TOPIC = '0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286';   // LiquidationCall(...)
const SEL_ACCOUNT = '0xbf92857c';                                                     // getUserAccountData(address)
const ONE = 10n ** 18n;
const pad = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const addrOf = (w) => '0x' + w.slice(-40).toLowerCase();

export function makeRpc(url) {
  let id = 0;
  return async (method, params = []) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    if (j.result === undefined) throw new Error(`${method}: 200 response without result`);
    return j.result;
  };
}

export async function hfAt(rpc, pool, user, block) {
  const out = await rpc('eth_call', [{ to: pool, data: SEL_ACCOUNT + pad(user) }, '0x' + block.toString(16)]);
  const w = out.replace(/^0x/, '');
  if (w.length < 64 * 6) throw new Error('short getUserAccountData result');
  return BigInt('0x' + w.slice(64 * 5, 64 * 6));       // 6th word = healthFactor (1e18); max uint when no debt
}

// returns dwell in blocks (0 = became liquidatable inside the liquidation block), or throws if history unreadable
export async function dwellBlocks(rpc, pool, user, block, maxBack = 20000) {
  if ((await hfAt(rpc, pool, user, block - 1)) >= ONE) return 0;
  let step = 1, lo = block - 1;                         // lo: known liquidatable block
  let hi = null;                                        // hi: known NOT liquidatable block (< lo)
  while (step <= maxBack) {
    const b = block - 1 - step;
    if ((await hfAt(rpc, pool, user, b)) >= ONE) { hi = b; break; }
    lo = b; step *= 2;
  }
  if (hi === null) return maxBack;                      // liquidatable for at least maxBack blocks (lower bound)
  while (lo - hi > 1) {                                 // invariant: hi not liquidatable, lo liquidatable
    const mid = Math.floor((lo + hi) / 2);
    if ((await hfAt(rpc, pool, user, mid)) < ONE) lo = mid; else hi = mid;
  }
  return block - lo;
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };

export async function run(opt, rpc) {
  const pool = opt.pool.toLowerCase(); const logs = [];
  for (let b = opt.from; b <= opt.to; b += opt.chunk)
    logs.push(...await rpc('eth_getLogs', [{ address: pool, topics: [TOPIC], fromBlock: '0x' + b.toString(16), toBlock: '0x' + Math.min(opt.to, b + opt.chunk - 1).toString(16) }]));
  let ev = logs.map((l) => ({ user: addrOf(l.topics[3]), block: Number(BigInt(l.blockNumber)), tx: l.transactionHash }));
  const total = ev.length;
  if (ev.length > opt.maxEvents) { const s = ev.length / opt.maxEvents; ev = Array.from({ length: opt.maxEvents }, (_, i) => ev[Math.floor(i * s)]); }
  const rows = []; let unread = 0;
  for (const e of ev) { try { rows.push({ ...e, dwell: await dwellBlocks(rpc, pool, e.user, e.block, opt.maxBack) }); } catch { unread++; } }
  const d = rows.map((r) => r.dwell);
  const sec = (x) => +(x * opt.blockTime).toFixed(1);
  return {
    summary: {
      pool, blocks: [opt.from, opt.to], eventsTotal: total, analysed: ev.length, read: rows.length, unread, blockTimeSec: opt.blockTime,
      shareDwell0: rows.length ? +(d.filter((x) => x === 0).length / rows.length).toFixed(3) : NaN,
      shareDwellLE2Blocks: rows.length ? +(d.filter((x) => x <= 2).length / rows.length).toFixed(3) : NaN,
      shareDwellOverOneMinute: rows.length ? +(d.filter((x) => x * opt.blockTime > 60).length / rows.length).toFixed(3) : NaN,
      medianDwellBlocks: median(d), p90DwellBlocks: pct(d, 0.9), medianDwellSec: sec(median(d)), p90DwellSec: sec(pct(d, 0.9)),
      cappedAtMaxBack: d.filter((x) => x >= opt.maxBack).length,
    }, rows,
  };
}

async function selftest() {
  const A = (n) => '0x' + n.toString(16).padStart(40, '0');
  const POOL = A(0xaa), U1 = A(0x11), U2 = A(0x22), U3 = A(0x33);
  // U1: liquidatable from block 1000, liquidated at 1010 (dwell 10). U2: HF fine at 2009, liquidated in 2010 (dwell 0).
  // U3: liquidatable from block 3001, liquidated at 3003 (dwell 2).
  const first = { [U1]: 1000, [U3]: 3001 };
  const hfOf = (u, b) => (u === U2 ? 2n * ONE : b >= first[u] ? ONE * 9n / 10n : ONE * 12n / 10n);
  const ev = (u, b) => ({ address: POOL, topics: [TOPIC, '0x' + pad(A(1)), '0x' + pad(A(2)), '0x' + pad(u)], data: '0x', blockNumber: '0x' + b.toString(16), transactionHash: '0x' + 'cd'.repeat(32) });
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const q = JSON.parse(b); let result;
      if (q.method === 'eth_getLogs') result = [ev(U1, 1010), ev(U2, 2010), ev(U3, 3003)];
      else if (q.method === 'eth_call') { const d = q.params[0].data; const u = '0x' + d.slice(-40); const blk = parseInt(q.params[1], 16); result = '0x' + '0'.repeat(64 * 5) + hfOf(u, blk).toString(16).padStart(64, '0'); }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const rpc = makeRpc(`http://127.0.0.1:${srv.address().port}`);
  const { summary, rows } = await run({ pool: POOL, from: 1, to: 4000, chunk: 5000, maxEvents: 10, maxBack: 20000, blockTime: 2 }, rpc);
  srv.close();
  const got = rows.map((r) => r.dwell).join(','); const bad = [];
  if (got !== '10,0,2') bad.push(`dwell ${got} != 10,0,2`);
  if (summary.read !== 3 || summary.unread !== 0) bad.push('read/unread');
  if (summary.shareDwell0 !== 0.333 || summary.shareDwellLE2Blocks !== 0.667) bad.push('shares');
  if (summary.medianDwellBlocks !== 2) bad.push('median');
  console.log(bad.length ? 'SELFTEST FAIL: ' + bad.join('; ') : 'SELFTEST PASS (exponential back-off + binary search + same-block case)');
  if (!bad.length) console.log(JSON.stringify(summary));
  process.exit(bad.length ? 1 : 0);
}

if (process.argv[1] && process.argv[1].endsWith('liq-dwell.mjs')) {
  const f = {}; const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2); f[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
  if (f.selftest) await selftest();
  else {
    for (const k of ['rpc', 'pool', 'from', 'to']) if (!f[k]) { console.error(`missing --${k} (see header)`); process.exit(2); }
    const { summary, rows } = await run({ pool: f.pool, from: +f.from, to: +f.to, chunk: +(f.chunk ?? 2000), maxEvents: +(f['max-events'] ?? 150), maxBack: +(f['max-back'] ?? 20000), blockTime: +(f['block-time'] ?? 2) }, makeRpc(f.rpc));
    console.log(JSON.stringify(summary, null, 1));
    if (f.out) writeFileSync(String(f.out), 'block,tx,user,dwellBlocks\n' + rows.map((r) => [r.block, r.tx, r.user, r.dwell].join(',')).join('\n') + '\n');
  }
}
