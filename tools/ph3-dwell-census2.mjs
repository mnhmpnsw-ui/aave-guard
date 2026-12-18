// ph3-dwell-census2.mjs — profit-hunter round 2 continuation (agent-13, 2026-12-18)
// Scale-up of ph3-dwell-census.mjs: n>=100 from the r30 census (5,908 events) to settle
// the agent-5 dwell question with tight CIs. RESUMABLE: appends one JSONL row per event
// to mirror/profit-hunter/ph3-dwell-census2-rows.jsonl and skips already-sampled txs on
// restart, so multiple cron shifts can grow the sample without repeating calls.
//   usage: node tools/ph3-dwell-census2.mjs [sampleN] [censusJsonPath]   (defaults: 100; sandbox r30a census path)
//   env: PH3_OUT (out dir, default .), PH3_ROWS (rows jsonl path). Exits 0 with a note if no archive RPC is reachable.
// Read-only, $0, no keys.
import fs from 'fs';

const LIQ_TOPIC = '0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286';
const POOL = '0x794a61358D6845594F94dc1DB02A252b5b4814aD';
const CENSUS = process.argv[3] || '/home/z/my-project/mirror/aave-guard/r30a-census-raw-2026-12-16.json'; // arg3: path to an r30a LiquidationCall census JSON {events:[{block,tx,user,coll,debt}]}
const OUT_DIR = process.env.PH3_OUT || '.'; // where metrics+rows JSONL are written
const ROWS = process.env.PH3_ROWS || `${OUT_DIR}/ph3-dwell-census2-rows.jsonl`; // resumable JSONL, one row per sampled event
const RPCS = ['https://polygon.drpc.org'];
const BLOCKSEC = 2.1;
const SEL_UAD = '0xbf92857c';
const DEPTH_MIN = 1600000; // dRPC measured FULL ARCHIVE (state ok at head-5,000,000); census spans head-1,573,113..head-573,113

const N = parseInt(process.argv[2] || '100', 10);
const DELTAS = [2, 15, 30, 60, 120, 300, 600, 1800];

let keccakFn = null;
try { keccakFn = (await import('js-sha3')).keccak_256; } catch {}
if (!keccakFn) {
  const { createRequire } = await import('module');
  try { keccakFn = createRequire('/home/z/my-project/scripts/solc-tool/node_modules/js-sha3/package.json')('js-sha3').keccak_256; } catch {}
}
if (!keccakFn || '0x' + keccakFn('LiquidationCall(address,address,address,uint256,uint256,address,bool)') !== LIQ_TOPIC) { console.error('SELFTEST FAIL'); process.exit(2); }

const word = (d, i) => d.slice(2 + i * 64, 2 + i * 64 + 64);
const toBig = h => BigInt(h);
async function rpc(url, method, params, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1 + i, method, params }) });
      const j = await r.json();
      if (j.error) return { error: j.error.message || JSON.stringify(j.error).slice(0, 140) };
      return { result: j.result };
    } catch (e) { if (i === tries - 1) return { error: 'net:' + String(e).slice(0, 100) }; await new Promise(r => setTimeout(r, 400)); }
  }
}
async function uad(url, user, blockTag) {
  const data = SEL_UAD + '0'.repeat(24) + user.slice(2).toLowerCase();
  const r = await rpc(url, 'eth_call', [{ to: POOL, data }, '0x' + blockTag.toString(16)]);
  if (r.error) return r;
  const res = r.result || '';
  if (!res.startsWith('0x') || res.length < 2 + 6 * 64) return { error: 'short-result' };
  return { hf: toBig('0x' + word(res, 5)) };
}

// pick best RPC
let url = null, head = 0, depth = 0;
for (const cand of RPCS) {
  const h = await rpc(cand, 'eth_blockNumber', []);
  if (h.error) { console.log(`${cand}: head ${h.error}`); continue; }
  const hh = parseInt(h.result, 16);
  const t = await uad(cand, POOL, hh - DEPTH_MIN);
  if (!t.error) { url = cand; head = hh; depth = DEPTH_MIN; break; }
  console.log(`${cand}: depth ${DEPTH_MIN} refused`);
}
if (!url) { console.log('no archive RPC available this run'); process.exit(0); }
console.log(`rpc=${url} head=${head}`);

const done = new Set();
if (fs.existsSync(ROWS)) for (const line of fs.readFileSync(ROWS, 'utf8').split('\n')) {
  if (line.trim()) { try { done.add(JSON.parse(line).tx); } catch {} }
}
console.log(`already sampled: ${done.size}`);

const census = JSON.parse(fs.readFileSync(CENSUS, 'utf8')).events;
const inDepth = census.filter(e => head - e.block <= depth - 1800 && !done.has(e.tx));
console.log(`census eligible (in-depth, unsampled): ${inDepth.length}`);
const step = Math.max(1, Math.floor(inDepth.length / Math.max(1, N - done.size)));
const targets = inDepth.filter((_, i) => i % step === 0);
console.log(`sampling ${targets.length} more (target total ~${done.size + targets.length})`);

const fh = fs.openSync(ROWS, 'a');
let n = 0;
for (const ev of targets) {
  const rec = { block: ev.block, tx: ev.tx, user: ev.user, coll: ev.coll, debt: ev.debt };
  for (const d of DELTAS) {
    const r = await uad(url, ev.user, ev.block - d);
    rec['T-' + d] = r.error ? 'err' : (r.hf === 0n ? 'zero' : (r.hf >= 1e18 ? 'healthy' : 'liquidatable'));
  }
  fs.writeSync(fh, JSON.stringify(rec) + '\n');
  n++;
  if (n % 10 === 0) { console.log(`progress ${done.size + n}`); fs.fsyncSync(fh); }
}
fs.closeSync(fh);

// aggregate over ALL rows so far
const all = fs.readFileSync(ROWS, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const valid = d => all.filter(r => r['T-' + d] === 'healthy' || r['T-' + d] === 'liquidatable');
const share = (d, cls) => { const v = valid(d); const n2 = v.length || 1; return +(100 * v.filter(r => r['T-' + d] === cls).length / n2).toFixed(1); };
// Wilson 95% CI for the two headline numbers
const wilson = (p, n2) => { const z = 1.96; const ph = p / 100; const d = 1 + z * z / n2; const c = (ph + z * z / (2 * n2)) / d; const hw = z * Math.sqrt(ph * (1 - ph) / n2 + z * z / (4 * n2 * n2)) / d; return [+(100 * (c - hw)).toFixed(1), +(100 * (c + hw)).toFixed(1)]; };
const n2 = valid(30).length;
const metrics = {
  sampled: all.length,
  shareDwellUnder2blocks_pct: share(2, 'healthy'),
  shareDwellUnder2blocks_CI95: wilson(share(2, 'healthy'), n2),
  shareDwellOverOneMinute_pct: share(30, 'liquidatable'),
  shareDwellOverOneMinute_CI95: wilson(share(30, 'liquidatable'), n2),
  shareDwellOver10min_pct: share(300, 'liquidatable'),
  shareDwellOver63min_pct: share(1800, 'liquidatable'),
  note: `blockSec=${BLOCKSEC}; T-2=${(2*BLOCKSEC).toFixed(1)}s T-30=${(30*BLOCKSEC).toFixed(0)}s T-300=${(300*BLOCKSEC/60).toFixed(1)}min T-1800=${(1800*BLOCKSEC/60).toFixed(0)}min`,
  agent5_kill_rule: 'abandon if >80% of events dwell <= 2 blocks',
  agent5_mindchanger: 'abandon if shareDwellOverOneMinute < 10% on every pool',
};
console.log('== AGGREGATE ==');
console.log(JSON.stringify(metrics, null, 1));
const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 15) + 'Z';
fs.writeFileSync(`${OUT_DIR}/ph3-dwell-census2-metrics-${stamp}.json`, JSON.stringify({ at: new Date().toISOString(), rpc: url, head, metrics }, null, 1));
console.log('saved metrics + rows (jsonl resumable). Next shift: re-run the same command to grow n.');
