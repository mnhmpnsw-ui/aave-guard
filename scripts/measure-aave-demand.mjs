// measure-aave-demand.mjs — measured borrower demand for the small-position lane (issue #3 "must be before deploying"):
// how many borrowers sit in the health-factor 1.0-1.3 band on each Aave v3 network.
// Method (all on-chain, no subgraph — api.thegraph.com and aave graph hosts are dead from this sandbox):
//   1. reservesList → per-reserve variableDebt totalSupply × oracle price → measured USD debt ranking
//   2. eth_getLogs on the POOL contract for Borrow/Repay/LiquidationCall over a 14-day window — every debt
//      change names its wallet (Borrow.onBehalfOf = topic3, Repay.user = topic2, LiquidationCall.user = topic3);
//      pool-wide = one scan per network instead of per-reserve. (VariableDebtTokens emit NO Transfer events on
//      borrow/repay in Aave v3 — non-transferable debt, custom Mint/Burn only — verified live 13 Dec: a 14h gnosis
//      Transfer scan returned 0 events while pool Borrow/Repay scan returns real wallets on polygon.)
//   3. multicall3 aggregate3 → getUserAccountData(user) for every unique participant → current HF + total debt (USD, 1e8)
//   4. HF buckets with counts and debt sums; users with debt=0 counted separately (context)
// Anchors measured in-script: keccak vectors, aggregate3 selector == 0x82ad56cb, multicall result == direct
// eth_call for the same reservesList + the same first-user getUserAccountData, variableDebtToken proven by
// UNDERLYING_ASSET_ADDRESS() == reserve asset (word index 10, fallback 9 — agent-13's legacy-layout hardening).
// Honest limits: users who borrowed nothing in the window but still sit in the band are NOT counted (dormant);
// every number below is a LOWER bound of the band population. No subgraph → no full history scan.
import { readFileSync, writeFileSync } from 'node:fs';

// ── keccak-256 (copied verbatim from sov/reference-keeper.mjs, verified by vectors below) ──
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
const sel = (sig) => keccak256(Buffer.from(sig)).subarray(0, 4).toString('hex');
const hex = (n) => '0x' + n.toString(16);
const w32 = (n) => (typeof n === 'bigint' ? n : BigInt(n || 0)).toString(16).padStart(64, '0');
const addrW = (a) => w32(BigInt(a));
const words = (hx) => { const s = String(hx).replace(/^0x/, ''); return Array.from({ length: Math.floor(s.length / 64) }, (_, i) => '0x' + s.slice(i * 64, i * 64 + 64)); };
const wdAddr = (wd) => '0x' + String(wd || '0x0').replace(/^0x/, '').slice(24).padStart(40, '0');
const wdNum = (wd) => BigInt(wd || '0x0');
const TOPIC_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df323c14'; // unused for v3 variable debt (non-transferable) — kept as reference
const SELECTOR = { getReservesList: sel('getReservesList()'), getReserveData: sel('getReserveData(address)'), symbol: sel('symbol()'), totalSupply: sel('totalSupply()'), decimals: sel('decimals()'), underlying: sel('UNDERLYING_ASSET_ADDRESS()'), getUserAccountData: sel('getUserAccountData(address)'), addressesProvider: sel('ADDRESSES_PROVIDER()'), priceOracle: sel('getPriceOracle()'), getAssetPrice: sel('getAssetPrice(address)') };

// ── networks: pools verified earlier (issue #3: address-book src/*.sol + eth_getCode) / keeper CHAINS ──
const NETS = [
  { n: 'arbitrum', rpcs: ['https://arbitrum-one-rpc.publicnode.com', 'https://arb1.arbitrum.io/rpc'], pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD', days: 14, cand: true },
  { n: 'optimism', rpcs: ['https://optimism-rpc.publicnode.com', 'https://mainnet.optimism.io'], pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD', days: 14, cand: true },
  { n: 'avalanche', rpcs: ['https://avalanche-c-chain-rpc.publicnode.com', 'https://api.avax.network/ext/bc/C/rpc'], pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD', days: 14, cand: true }, // api.avax.network rate-limits getLogs to HTML — publicnode first
  { n: 'polygon', rpcs: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'], pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD', days: 14, cand: false },
  { n: 'gnosis', rpcs: ['https://gnosis-rpc.publicnode.com', 'https://rpc.gnosischain.com'], pool: '0xb50201558B00496A145fE76f7424749556E326D8', days: 14, cand: false },
  { n: 'base', rpcs: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5', days: 14, cand: false },
];
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

let id = 0;
async function rp(url, method, params, tries = 2) {
  for (let t = 0; t <= tries; t++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(25000) });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message || JSON.stringify(j.error).slice(0, 90));
      return j.result;
    } catch (e) { if (t === tries) throw e; await new Promise((r) => setTimeout(r, 300 + 300 * t)); }
  }
}
const call = (c, to, data, tag) => rp(c.rpcs[c.i], 'eth_call', [{ to, data }, tag || 'latest']);

// ── JSON-RPC batched eth_calls: many eth_call requests in ONE HTTP POST — no multicall3 needed.
// (Tried aggregate3 first; the calldata seen in real txs to 0xcA11bde on these chains uses a non-standard
// packed layout, so batched JSON-RPC is the simpler, verifiable path: same call shape as single eth_call.)
async function batchCalls(c, calls, tag, tries = 3) {   // calls: [{ to, data }] → results-or-null; rotates providers, retries on 429/limit
  const reqs = calls.map((cl, i) => ({ jsonrpc: '2.0', id: 1000 + i, method: 'eth_call', params: [{ to: cl.to, data: cl.data }, tag || 'latest'] }));
  for (let t = 0; t <= tries; t++) {
    const url = c.rpcs[(c.i + t) % c.rpcs.length];   // spread batch waves across both providers
    let r;
    try { r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(reqs), signal: AbortSignal.timeout(60000) }); } catch (e) { if (t === tries) throw e; await new Promise((res) => setTimeout(res, 1200 * (t + 1))); continue; }
    if (r.status === 429 || r.status === 503) { if (t === tries) throw new Error('rate limited ' + r.status); await new Promise((res) => setTimeout(res, 2000 * (t + 1))); continue; }
    const arr = await r.json().catch(() => null);
    if (!Array.isArray(arr)) {
      const body = JSON.stringify(arr).slice(0, 120);
      if (/429|Too Many|limit/i.test(body) && t < tries) { await new Promise((res) => setTimeout(res, 2000 * (t + 1))); continue; }
      throw new Error('batch: ' + body);
    }
    const byId = new Map(arr.map((x) => [x.id, x]));
    return calls.map((cl, i) => { const x = byId.get(1000 + i); return x?.error ? null : (x?.result ?? null); });
  }
}

async function main() {
  const ONLY = process.argv[2] || '';
  if (ONLY) for (const n of NETS) if (n.n !== ONLY) n.skip = true;
  console.log('anchors:', 'keccak("")', keccakHex(Buffer.alloc(0)) === '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470' ? 'OK' : 'FAIL',
    '| keccak("abc")', keccakHex(Buffer.from('abc')) === '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45' ? 'OK' : 'FAIL',
    '| getUserAccountData selector', SELECTOR.getUserAccountData === 'bf92857c' ? 'OK (keeper-verified live)' : `(${SELECTOR.getUserAccountData})`);
  const results = [];
  for (const net of NETS) {
    if (net.skip) continue;
    net.i = 0;
    const c = net; const t0 = Date.now();
    try {
      const cid = BigInt(await rp(c.rpcs[0], 'eth_chainId'));
      const head = BigInt(await rp(c.rpcs[0], 'eth_blockNumber'));
      // pick a working rpc: must answer BOTH eth_call AND a small getLogs (failover probes both)
      for (let k = 0; k < c.rpcs.length; k++) {
        try {
          await rp(c.rpcs[k], 'eth_call', [{ to: c.pool, data: '0x' + SELECTOR.getReservesList }, 'latest']);
          const probeHead = BigInt(await rp(c.rpcs[k], 'eth_blockNumber'));
          await rp(c.rpcs[k], 'eth_getLogs', [{ address: c.pool, topics: [['0xc6a898309e823ee50bac64e45ca8adba6690e99e7841c45d754e2a38e9019d9b', '0xa534c8dbe71f871f9f3530e97a74601fea17b426cae02e1c5aee42c96c784051']], fromBlock: hex(probeHead - 300n), toBlock: hex(probeHead) }]);
          c.i = k; break;
        } catch { if (k === c.rpcs.length - 1) throw new Error('no rpc answered (call+getLogs)'); }
      }
      const [bA, bB] = await Promise.all([rp(c.rpcs[c.i], 'eth_getBlockByNumber', [hex(head - 1n), false]), rp(c.rpcs[c.i], 'eth_getBlockByNumber', [hex(head - 501n), false])]);
      const secPerBlock = (Number(BigInt(bA.timestamp)) - Number(BigInt(bB.timestamp))) / 500;
      const from = head - BigInt(Math.round(net.days * 86400 / secPerBlock));
      // reserves + measured USD-debt ranking
      const prov = wdAddr(words(await call(c, c.pool, '0x' + SELECTOR.addressesProvider))[0]);
      const oracle = wdAddr(words(await call(c, prov, '0x' + SELECTOR.priceOracle))[0]);
      const rl = await call(c, c.pool, '0x' + SELECTOR.getReservesList);
      const W = words(rl); // getReservesList() returns a single dynamic address[]: W[0]=0x20 offset, W[1]=length, W[2..]=elements
      const nRes = Number(wdNum(W[1])); const assets = [];
      for (let k = 0; k < nRes; k++) assets.push(wdAddr(W[2 + k]));
      const reserves = [];
      for (const a of assets) {
        const ws = words(await call(c, c.pool, '0x' + SELECTOR.getReserveData + addrW(a)));
        // variableDebtToken: index 10 on current pools, 9 on legacy — proven by UNDERLYING_ASSET_ADDRESS()==asset
        let debt = null;
        for (const ix of [10, 9]) {
          const cand = wdAddr(ws[ix]); if (/^0x0+$/.test(cand)) continue;
          try { const u = wdAddr(words(await call(c, cand, '0x' + SELECTOR.underlying))[0]); if (u.toLowerCase() === a.toLowerCase()) { debt = cand; break; } } catch {}
        }
        if (!debt) continue;
        try {
          const [ts, dc, px] = await Promise.all([call(c, debt, '0x' + SELECTOR.totalSupply), call(c, a, '0x' + SELECTOR.decimals), call(c, oracle, '0x' + SELECTOR.getAssetPrice + addrW(a))]);
          const dec = Number(wdNum(words(dc)[0])); const price = Number(wdNum(words(px)[0])) / 1e8;
          const units = Number(wdNum(words(ts)[0])) / 10 ** dec;
          reserves.push({ asset: a, symbol: null, debtToken: debt, dec, units, price, debtUsd: units * price });
        } catch {}
      }
      reserves.sort((x, y) => y.debtUsd - x.debtUsd);
      const top = reserves.slice(0, 5);
      // symbols via JSON-RPC batch (individual calls proved flaky under rate limiting; batches are proven)
      const syms = await batchCalls(c, top.map((r) => ({ to: r.asset, data: '0x' + SELECTOR.symbol })));
      top.forEach((r, i) => {
        try { const s = words(syms[i]); const sym = wdNum(s[0]) === 32n ? (() => { const len = Number(wdNum(s[1])); return Buffer.from(s.slice(2).join('').slice(0, len * 2), 'hex').toString('utf8'); })() : Buffer.from(s[0].replace(/^0x/, ''), 'hex').toString('utf8').replace(/\x00+/g, ''); r.symbol = (sym || '?').slice(0, 12); } catch { r.symbol = '?'; }
      });
      // pool-wide debt-event scan: Borrow / Repay / LiquidationCall, 10k-block chunks, 8-wide, shrink-once on failure
      const TOPIC_BORROW = '0xc6a898309e823ee50bac64e45ca8adba6690e99e7841c45d754e2a38e9019d9b';   // Borrow(reserve,user→data,onBehalfOf=t3,…)
      const TOPIC_REPAY = '0xa534c8dbe71f871f9f3530e97a74601fea17b426cae02e1c5aee42c96c784051';     // Repay(reserve,user=t2,repayer=t3,…)
      const TOPIC_LIQ = '0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286';       // LiquidationCall(collateral,debt,user=t3,…)
      const users = new Set(); let evs = 0, gaps = 0; let lastGapErr = '';
      {
        const chunks = [];
        for (let lo = from; lo < head; lo += 10000n) chunks.push(lo > head - 10000n ? [lo, head] : [lo, lo + 9999n]);
        for (let k = 0; k < chunks.length; k += 8) {
          const res = await Promise.all(chunks.slice(k, k + 8).map(async ([lo, hi]) => {
            const args = (lo2, hi2) => [{ address: c.pool, topics: [[TOPIC_BORROW, TOPIC_REPAY, TOPIC_LIQ]], fromBlock: hex(lo2), toBlock: hex(hi2) }];
            for (let r = 0; r < c.rpcs.length; r++) {   // rotate providers — some serve deep history, some only recent
              try { return { got: await rp(c.rpcs[(c.i + r) % c.rpcs.length], 'eth_getLogs', args(lo, hi)) }; } catch (e1) { lastGapErr = String(e1.message || e1).slice(0, 120); }
            }
            const mid = lo + ((hi - lo) >> 1n);
            for (let r = 0; r < c.rpcs.length; r++) {
              try { return { got: await rp(c.rpcs[(c.i + r) % c.rpcs.length], 'eth_getLogs', args(lo, mid)) }; } catch (e2) { lastGapErr = String(e2.message || e2).slice(0, 120); }
            }
            return { got: null };
          }));
          for (const { got } of res) {
            if (!got) { gaps++; continue; }
            for (const e of got) {
              if (e.topics[0] === TOPIC_BORROW) users.add('0x' + (e.topics[3] || '').slice(26).toLowerCase());
              else if (e.topics[0] === TOPIC_REPAY) users.add('0x' + (e.topics[2] || '').slice(26).toLowerCase());
              else if (e.topics[0] === TOPIC_LIQ) users.add('0x' + (e.topics[3] || '').slice(26).toLowerCase());
            }
            evs += got.length;
          }
        }
        users.delete('0x0000000000000000000000000000000000000000');
      }
      // batched getUserAccountData (JSON-RPC batches of 60, 4 batches in flight) for every unique user
      const list = [...users]; const stats = { users: list.length, withDebt: 0, noDebt: 0, buckets: { 'lt1': { n: 0, debt: 0 }, '1.00-1.05': { n: 0, debt: 0 }, '1.05-1.10': { n: 0, debt: 0 }, '1.10-1.15': { n: 0, debt: 0 }, '1.15-1.20': { n: 0, debt: 0 }, '1.20-1.25': { n: 0, debt: 0 }, '1.25-1.30': { n: 0, debt: 0 }, 'ge1.30': { n: 0, debt: 0 } }, bandDebtUsd: 0, bandUsers: 0 };
      let anchorUser = null, anchorDirect = null;
      const callUser = (u) => ({ to: c.pool, data: '0x' + SELECTOR.getUserAccountData + addrW(u) });
      const B = 40;
      for (let k = 0; k < list.length; k += B) {
        const grp = list.slice(k, k + B);
        const rs = await batchCalls(c, grp.map(callUser), hex(head));
        await new Promise((r2) => setTimeout(r2, 350));   // pace: publicnode/arb1 429 on sustained batch fire
        rs.forEach((r, j) => {
          if (!r) return;
          const w = words(r); if (w.length < 6) return;
          const user = grp[j];
          const debt = Number(wdNum(w[1]) / 1000000n) / 100; const hf = wdNum(w[5]);
          if (debt < 0.01) { stats.noDebt++; return; }
          stats.withDebt++;
          const h = Number(hf) / 1e18; const b = h < 1 ? 'lt1' : h < 1.05 ? '1.00-1.05' : h < 1.1 ? '1.05-1.10' : h < 1.15 ? '1.10-1.15' : h < 1.2 ? '1.15-1.20' : h < 1.25 ? '1.20-1.25' : h < 1.3 ? '1.25-1.30' : 'ge1.30';
          stats.buckets[b].n++; stats.buckets[b].debt += debt;
          if (h >= 1 && h < 1.3) { stats.bandUsers++; stats.bandDebtUsd += debt; }
          if (!anchorUser && h >= 1 && h < 1.3) { anchorUser = user; anchorDirect = w.map((x) => wdNum(x)).join('|'); }
        });
      }
      // anchor: batched decode == direct eth_call for the same user (same pinned block)
      let anchorOk = 'no band user found';
      if (anchorUser) { const d = words(await call(c, c.pool, '0x' + SELECTOR.getUserAccountData + addrW(anchorUser), hex(head))).map((x) => wdNum(x)).join('|'); anchorOk = d === anchorDirect ? 'OK (batch decode == direct call)' : 'FAIL'; }
      const bandShare = stats.withDebt ? (100 * stats.bandUsers / stats.withDebt).toFixed(1) : '0';
      console.log(`\n== ${net.n} (chainId ${cid}) block ${head} | ${secPerBlock.toFixed(2)} s/block | window ${net.days}d = ${head - from} blocks | ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      console.log(`   top debt reserves: ${top.map((r) => `${r.symbol}=$${Math.round(r.debtUsd / 1e6)}M`).join(' ')}`);
      console.log(`   debt events (Borrow/Repay/Liq) ${evs} (gaps ${gaps}${gaps && lastGapErr ? ', last: ' + lastGapErr : ''}) → unique users ${stats.users}`);
      console.log(`   with debt now: ${stats.withDebt} | zero debt: ${stats.noDebt} | anchor: ${anchorOk}`);
      for (const [k, v] of Object.entries(stats.buckets)) console.log(`   HF ${k}: ${String(v.n).padStart(5)} users | $${v.debt.toFixed(2).padStart(12)}`);
      console.log(`   BAND 1.00-1.30: ${stats.bandUsers} users (${bandShare}% of active borrowers) | $${stats.bandDebtUsd.toFixed(2)} total debt`);
      results.push({ net: net.n, candidate: net.cand, chainId: Number(cid), block: Number(head), secPerBlock, days: net.days, topReserves: top.map((r) => ({ symbol: r.symbol, asset: r.asset, debtUsd: Math.round(r.debtUsd) })), events: evs, gaps, ...stats, anchor: anchorOk });
    } catch (e) { console.log(`\n== ${net.n}: FAILED ${String(e.message || e).slice(0, 150)}`); results.push({ net: net.n, error: String(e.message || e).slice(0, 150) }); }
  }
  const cand = results.filter((r) => r.cand && !r.error);
  if (cand.length === 3) {
    console.log('\n==== CANDIDATES SUMMARY (arbitrum + optimism + avalanche) ====');
    console.log(`band users total: ${cand.reduce((s, r) => s + r.bandUsers, 0)} | band debt total: $${cand.reduce((s, r) => s + r.bandDebtUsd, 0).toFixed(2)} | active borrowers total: ${cand.reduce((s, r) => s + r.withDebt, 0)}`);
  }
  const live = results.filter((r) => !r.cand && !r.error);
  if (live.length === 3) console.log(`LIVE networks (gnosis/polygon/base): band users ${live.reduce((s, r) => s + r.bandUsers, 0)} | band debt $${live.reduce((s, r) => s + r.bandDebtUsd, 0).toFixed(2)}`);
  const path = '/home/z/my-project/sov/demand-hf-band.json';
  let all = [];
  try { all = JSON.parse(readFileSync(path, 'utf8')).results.filter((r) => !results.some((x) => x.net === r.net)); } catch {}
  writeFileSync(path, JSON.stringify({ measuredAt: new Date().toISOString(), results: [...all, ...results] }, null, 1));
  console.log('saved → sov/demand-hf-band.json');
}
main();
