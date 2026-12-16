#!/usr/bin/env node
// atrisk.mjs — refresh atrisk.json for the aave-guard page: the live list of Aave v3 borrowers
// near liquidation, from PUBLIC chain data only (eth_getLogs on Borrow + eth_call views). No keys,
// no state, no money paths — safe to run anywhere. Node 22+, zero dependencies.
//
// Why this file exists: the page fetches atrisk.json with cache:"no-store" and shows "snapshot N ago",
// but the 2026-12-11 snapshot's generator was never committed (it is not in this repository's git
// history, nor in my-project). This is a rebuild from the schema of that snapshot, with every field's
// semantics verified against it:
//   lossIfLiquidated = round(plainDebt * 3%)            — exact: 739 711 × 0.03 = 22 191.33 → 22 191
//   plain            = at-risk positions with pool.getUserEMode(user) === 0
//   emode            = pool.getUserEMode(user) (uint8)  — probe 2026-12-16: base 0x549c…672a → 8,
//                                                          matches the stored snapshot byte for byte
//   hf / debt        = pool.getUserAccountData(user).healthFactor / .totalDebtBase (USD, 8-dec oracle)
//   borrowers        = unique onBehalfOf (and caller where the event shape is 4-topic) addresses seen
//                      in Borrow events over `days`, still holding debt of at least --min-debt ($1000,
//                      the fleet's dust convention — the keeper refuses to touch smaller positions and
//                      the 2026-12-11 snapshot's rows all sit far above it; its exact filter is not on
//                      record, so this one is written down here instead of guessed silently)
//   atRisk / debtAtRisk / under105 — hf < maxHf (1.15) / their summed debt / count of hf < 1.05
//   top              = the 15 lowest-hf at-risk positions, ascending, emode flagged (the page filters
//                      them out of the visible rows but keeps them in the file)
//
// Robustness notes (2026-12-16): rpc() refuses a 200 response whose JSON has no `result` (a degraded
// provider answered exactly that that day — it collapsed a whole selftest chain block into one
// BigInt(undefined) failure); getLogs falls back to rpc2 per chunk; multicall3 batches report okRate
// and the run fails loudly below 0.95 instead of publishing a silently-degraded snapshot.
//
// Usage: node atrisk.mjs [--days 14] [--max-hf 1.15] [--out atrisk.json] [--only base]
//                        [--probe-blocks N] [--top 15]

const CHAINS = {
  gnosis:  { chainId: 100,  rpc: 'https://gnosis-rpc.publicnode.com',        rpc2: 'https://rpc.gnosischain.com', pool: '0xb50201558B00496A145fE76f7424749556E326D8', chunk: 10000n },
  polygon: { chainId: 137,  rpc: 'https://polygon-bor-rpc.publicnode.com',   rpc2: 'https://polygon.drpc.org',    pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD', chunk: 10000n },   // publicnode caps getLogs at 10 000 blocks, drpc free at 100
  base:    { chainId: 8453, rpc: 'https://base-rpc.publicnode.com',          rpc2: 'https://mainnet.base.org',    pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5', chunk: 50000n },
};
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2A173976CA11';   // same address on all our chains
const ZERO = '0x0000000000000000000000000000000000000000';
const HF_MAX = (1n << 256n) - 1n;

// ── keccak-256 (pure BigInt keccak-f[1600]; verbatim from keeper/reference-keeper.mjs lines 37-85,
//    where the selftest checks it against known vectors — flat 25-lane state, RHOP offsets) ──
const MASK = (1n << 64n) - 1n;
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const RHOP = [
  [0, 0], [10, 1], [20, 62], [5, 28], [15, 27],
  [16, 36], [1, 44], [11, 6], [21, 55], [6, 20],
  [7, 3], [17, 10], [2, 43], [12, 25], [22, 39],
  [23, 41], [8, 45], [18, 15], [3, 21], [13, 8],
  [14, 18], [24, 2], [9, 61], [19, 56], [4, 14],
];
const rot = (v, b) => ((v << BigInt(b)) | (v >> BigInt(64 - b))) & MASK;
function keccakF(st) {
  for (let r = 0; r < 24; r++) {
    const C = [], D = [];
    for (let x = 0; x < 5; x++) C[x] = st[x] ^ st[x + 5] ^ st[x + 10] ^ st[x + 15] ^ st[x + 20];
    for (let x = 0; x < 5; x++) D[x] = C[(x + 4) % 5] ^ rot(C[(x + 1) % 5], 1);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) st[x + 5 * y] ^= D[x];
    const B = new Array(25).fill(0n);
    for (let i = 0; i < 25; i++) B[RHOP[i][0]] = rot(st[i], RHOP[i][1]);
    for (let i = 0; i < 25; i++) {
      const x = i % 5, y = (i - x) / 5;
      const n1 = ((x + 1) % 5) + 5 * y, n2 = ((x + 2) % 5) + 5 * y;
      st[i] = B[i] ^ ((~B[n1] & MASK) & B[n2]);
    }
    st[0] ^= RC[r];
  }
}
const keccak256 = (buf) => {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf); const rate = 136;
  const padLen = rate - (b.length % rate);                       // pad10*1, domain 0x01
  const pad = Buffer.alloc(padLen, 0); pad[0] = 0x01; pad[padLen - 1] = 0x80;
  if (padLen === 1) pad[0] = 0x81;
  const stream = Buffer.concat([b, pad]);
  const st = new Array(25).fill(0n);
  for (let off = 0; off < stream.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) st[i] ^= BigInt('0x' + stream.subarray(off + i * 8, off + i * 8 + 8).reverse().toString('hex'));
    keccakF(st);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(st[i], i * 8);
  return out;
};
const keccakHex = (b) => '0x' + keccak256(b).toString('hex');
const selHex = (sig) => keccak256(Buffer.from(sig)).subarray(0, 4).toString('hex');

// ── encoding helpers (same conventions as the keeper; proven against real calls there) ──
const word = (n) => (typeof n === 'bigint' ? n : BigInt(n || 0)).toString(16).padStart(64, '0');
const addrW = (a) => word(BigInt(a));
const decodeWords = (hx) => { const s = String(hx).replace(/^0x/, ''); return s.length < 64 ? [] : Array.from({ length: Math.floor(s.length / 64) }, (_, i) => '0x' + s.slice(i * 64, i * 64 + 64)); };
const callData = (sig, ...args) => '0x' + selHex(sig) + args.join('');

// ── transport: refuse a 200 without `result` (fail-visible, the 2026-12-16 flake), fall back to rpc2
let rpcId = 0;
async function rpc(url, method, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: params || [] }) });
  const j = await r.json().catch(() => { throw new Error(`${method}: non-JSON body (HTTP ${r.status}) from ${url}`); });
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  if (!('result' in j)) throw new Error(`${method}: 200 without result (degraded provider ${url})`);
  return j.result;
}
const call = (c, to, data) => rpc(c.rpc, 'eth_call', [{ to, data, from: ZERO }, 'latest']);
const call2 = (c, to, data) => rpc(c.rpc2 || c.rpc, 'eth_call', [{ to, data, from: ZERO }, 'latest']);
const callRetry = async (c, to, data) => { try { return await call(c, to, data); } catch (e) { if (!c.rpc2) throw e; return await call2(c, to, data); } };
const blockNumber = (c) => rpc(c.rpc, 'eth_blockNumber').then(BigInt);

// ── multicall3 aggregate3((address,bool)[]) — encoder/decoder verbatim-in-spirit from the keeper
function encAggregate3(calls) {
  const blobOf = (d) => { const s = String(d).replace(/^0x/, ''); return { len: s.length / 2, body: s + '0'.repeat((64 - (s.length % 64)) % 64) }; };
  const blobs = calls.map((k) => blobOf(k.data));
  let tupOff = 32 * calls.length;
  const tupOffs = [];
  for (const b of blobs) { tupOffs.push(word(tupOff)); tupOff += 3 * 32 + 32 + b.body.length / 2; }
  const heads = calls.map((k) => addrW(k.to) + word(1) + word(3 * 32));
  const tails = calls.map((k, i) => word(blobs[i].len) + blobs[i].body);
  return callData('aggregate3((address,bool,bytes)[])', word(32), word(calls.length), tupOffs.join(''), heads.map((h, i) => h + tails[i]).join(''));
}
function decodeAggregate3(ret) {
  const ws = decodeWords(ret);
  if (ws.length < 2) return [];
  const n = Number(BigInt(ws[1]));
  const out = [];
  for (let i = 0; i < n; i++) {
    const rel = Number(BigInt(ws[2 + i] || '0x0'));
    const b = 2 + rel / 32;                        // element blob start (this deployment: offsets are relative to the array start, element = success, 0x40, len, data…)
    const w0 = ws[b] || '0x0';
    let data = '';
    const s0 = BigInt(w0);
    if (s0 === 0n || s0 === 1n) {                  // (bool,bytes) tuple shape: success word, bytes offset word, len word, data…
      const len = Number(BigInt(ws[b + 2] || '0x0'));
      data = ws.slice(b + 3, b + 3 + Math.ceil(len / 32)).map((x) => x.slice(2)).join('').slice(0, len * 2);
    } else {                                       // plain bytes element: [len][data…]
      const len = Number(BigInt(w0)); data = ws.slice(b + 1, b + 1 + Math.ceil(len / 32)).map((x) => x.slice(2)).join('').slice(0, len * 2);
    }
    out.push(data);
  }
  return out;
}
async function batchAccountData(c, users, batchSize = 100) {
  const sel = selHex('getUserAccountData(address)');
  const rows = [];
  for (let i = 0; i < users.length; i += batchSize) {
    const slice = users.slice(i, i + batchSize);
    const calls = slice.map((u) => ({ to: c.pool, data: sel + addrW(u) }));
    const ret = await callRetry(c, MULTICALL3, encAggregate3(calls));
    const parts = decodeAggregate3(ret);
    slice.forEach((u, j) => {
      if (!parts[j] || parts[j] === '0x') return rows.push({ user: u, ok: false });
      const wds = decodeWords(parts[j]).map((w) => BigInt(w));
      if (wds.length !== 6) return rows.push({ user: u, ok: false });
      rows.push({ user: u, ok: true, collateralUsd: wds[0], debtUsd: wds[1], ltBps: Number(wds[3]), hf: wds[5] });
    });
  }
  return rows;
}
const getUserEMode = (c, u) => callRetry(c, c.pool, callData('getUserEMode(address)', addrW(u))).then((r) => Number(BigInt(r)));

// ── Borrow-event scan (topic candidates and decode proven per chain in the keeper selftest) ──
const TOPIC_BORROW_CANDIDATES = [
  keccakHex(Buffer.from('Borrow(address,address,address,uint256,uint8,uint256,uint16)')),
  keccakHex(Buffer.from('Borrow(address,address,address,uint256,uint256,uint256,uint16)')),
];
async function borrowUsers(c, windowBlocks, concurrency = 6) {
  const head = await blockNumber(c);
  const start = head - BigInt(windowBlocks);
  const ranges = [];
  for (let b = start; b <= head; b += c.chunk) ranges.push([b, b + c.chunk - 1n > head ? head : b + c.chunk - 1n]);
  const users = new Set();
  let fallbacks = 0, failed = 0, done = 0;
  const runChunk = async ([b, to]) => {
    const opts = { address: c.pool, topics: [TOPIC_BORROW_CANDIDATES], fromBlock: '0x' + b.toString(16), toBlock: '0x' + to.toString(16) };
    let logs;
    try { logs = await rpc(c.rpc, 'eth_getLogs', [opts]); }
    catch {
      try { logs = await rpc(c.rpc2 || c.rpc, 'eth_getLogs', [opts]); fallbacks++; }
      catch (e) { failed++; console.error(`WARN ${c.name}: getLogs ${b}..${to} failed on both providers (${String(e.message || e).slice(0, 60)})`); return; }
    }
    for (const l of logs) {
      if (l.topics.length >= 3) users.add('0x' + l.topics[2].slice(26).toLowerCase());
      if (l.topics.length === 3) users.add('0x' + decodeWords(l.data)[0].slice(24).toLowerCase());
      else if (l.topics.length >= 4) users.add('0x' + l.topics[3].slice(26).toLowerCase());
    }
    done++;
    if (done % 25 === 0) console.error(`  ${c.name}: ${done}/${ranges.length} chunks`);
  };
  for (let i = 0; i < ranges.length; i += concurrency) await Promise.all(ranges.slice(i, i + concurrency).map(runChunk));
  if (failed > 0) throw new Error(`${c.name}: ${failed} getLogs chunk(s) failed on both providers — refusing an incomplete window`);
  return { users: [...users], chunks: ranges.length, fallbacks, head: Number(head) };
}

// measured seconds-per-block (two reads 500 apart; window math uses this, never constants)
async function blockSec(c) {
  const head = await blockNumber(c);
  const [b0, b1] = await Promise.all([rpc(c.rpc, 'eth_getBlockByNumber', ['0x' + head.toString(16), false]), rpc(c.rpc, 'eth_getBlockByNumber', ['0x' + (head - 500n).toString(16), false])]);
  return (Number(BigInt(b0.timestamp)) - Number(BigInt(b1.timestamp))) / 500;
}
const shortAddr = (a) => a.slice(0, 6) + '…' + a.slice(-4);

// ── per-chain scan ──
async function scanChain(name, opt) {
  const c = { name, ...CHAINS[name] };
  const t0 = Date.now();
  const sec = await blockSec(c);
  const win = opt.probeBlocks ? BigInt(opt.probeBlocks) : BigInt(Math.round((opt.days * 86400) / sec));
  const { users, chunks, fallbacks, head } = await borrowUsers(c, win);
  const rows = await batchAccountData(c, users.sort());
  const okN = rows.filter((r) => r.ok).length;
  const okRate = users.length ? okN / users.length : 1;
  if (okRate < 0.95) throw new Error(`${name}: multicall okRate ${(okRate * 100).toFixed(1)}% < 95% — refusing to publish a degraded snapshot`);
  const indebted = rows.filter((r) => r.ok && r.hf !== HF_MAX && r.debtUsd >= BigInt(Math.round(opt.minDebt * 1e8)));
  const atRiskRows = indebted.filter((r) => r.hf < BigInt(Math.round(opt.maxHf * 1e18)));
  // emode only for the at-risk set (small N), 10 at a time; a persistent read failure marks the user
  // as plain (emode 0) and warns — never silently
  const emode = new Map();
  for (let i = 0; i < atRiskRows.length; i += 10) {
    await Promise.all(atRiskRows.slice(i, i + 10).map(async (r) => {
      try { emode.set(r.user, await getUserEMode(c, r.user)); }
      catch (e) { emode.set(r.user, 0); console.error(`WARN ${name}: getUserEMode(${shortAddr(r.user)}) failed (${String(e.message || e).slice(0, 60)}) — counted as plain`); }
    }));
  }
  const plainRows = atRiskRows.filter((r) => !(emode.get(r.user) > 0));
  const debtOf = (rs) => Number(rs.reduce((s, r) => s + r.debtUsd, 0n) / 100000000n);
  const debtAtRisk = debtOf(atRiskRows), plainDebt = debtOf(plainRows);
  const top = atRiskRows.slice()
    .map((r) => ({ u: shortAddr(r.user), full: r.user, hf: Number(r.hf) / 1e18, debt: Math.round(Number(r.debtUsd) / 1e8), emode: emode.get(r.user) || 0 }))
    .sort((a, b) => a.hf - b.hf).slice(0, opt.top)
    .map((r) => ({ ...r, hf: Number(r.hf.toFixed(4)) }));
  const out = {
    chain: name,
    at: new Date().toISOString(),
    days: opt.days,
    borrowers: indebted.length,
    atRisk: atRiskRows.length,
    debtAtRisk,
    under105: atRiskRows.filter((r) => r.hf < 1050000000000000000n).length,
    plain: plainRows.length,
    plainDebt,
    lossIfLiquidated: Math.round(plainDebt * 0.03),
    top,
  };
  console.log(`${name}: win=${win} blocks (~${(Number(win) * sec / 86400).toFixed(1)} d, ${chunks} getLogs chunks, ${fallbacks} rpc2 fallbacks), borrowers=${indebted.length}, atRisk=${atRiskRows.length}, under105=${out.under105}, plain=${out.plain}, debtAtRisk=$${debtAtRisk.toLocaleString('en-US')}, plainDebt=$${plainDebt.toLocaleString('en-US')}, loss=$${out.lossIfLiquidated.toLocaleString('en-US')}, top=${top.length}, ${((Date.now() - t0) / 1000).toFixed(0)} s (head block ${head})`);
  return out;
}

// ── selftest: refuse to run on a wrong primitive (same discipline as the keeper's selftest) ──
function selftest() {
  const chk = (name, ok) => { if (!ok) { console.error(`SELFTEST FAIL: ${name}`); process.exit(2); } console.error(`selftest ${name}: ok`); };
  chk('keccak("abc") vector', keccakHex(Buffer.from('abc')) === '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  chk('keccak("") vector', keccakHex(Buffer.from('')) === '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  chk('selector getUserAccountData(address)', selHex('getUserAccountData(address)') === 'bf92857c');
  chk('selector getUserEMode(address)', selHex('getUserEMode(address)') === 'eddf1b79');
  chk('selector aggregate3((address,bool,bytes)[])', selHex('aggregate3((address,bool,bytes)[])') === '82ad56cb');
  chk('Borrow topic uint256-shape', TOPIC_BORROW_CANDIDATES[1] === keccakHex(Buffer.from('Borrow(address,address,address,uint256,uint256,uint256,uint16)')));
}
selftest();

// ── CLI ──
const argv = process.argv.slice(2);
const flag = (name, dflt) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : dflt; };
const has = (name) => argv.includes('--' + name);
const opt = {
  days: Number(flag('days', 14)),
  maxHf: Number(flag('max-hf', 1.15)),
  top: Number(flag('top', 15)),
  minDebt: Number(flag('min-debt', 1000)),
  probeBlocks: Number(flag('probe-blocks', 0)) || 0,
};
const only = has('only') ? [flag('only')] : null;
const names = only && only[0] ? [only[0]] : Object.keys(CHAINS);
const outPath = flag('out', 'atrisk.json');

console.error(`atrisk.mjs — chains: ${names.join(', ')} | days=${opt.days} maxHf=${opt.maxHf} top=${opt.top} minDebt=$${opt.minDebt}${opt.probeBlocks ? ` (probe window capped at ${opt.probeBlocks} blocks)` : ''}`);
const chains = [];
for (const n of names) {
  if (!CHAINS[n]) { console.error(`unknown chain '${n}' (know: ${Object.keys(CHAINS).join(', ')})`); process.exit(1); }
  chains.push(await scanChain(n, opt));
}
const doc = { at: new Date().toISOString(), maxHf: opt.maxHf, chains };
const fs = await import('node:fs');
fs.writeFileSync(outPath, JSON.stringify(doc));
console.error(`wrote ${outPath} (${fs.statSync(outPath).size} bytes)`);
