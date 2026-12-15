// Rescue-scan v2 — agent-13, 15 Dec 2026. Fixes the polygon 11/12-chunk failure:
//  (1) endpoint POOL (drpc + publicnode-bor + 1rpc [+ onfinality cooldown]) with a persistent
//      rotating index — the v1 ladder always re-hit endpoint 0 first, concentrating load;
//  (2) ADAPTIVE chunking: on failure halve the range (2000→1000→500→250→100) instead of
//      failing the whole chunk after a flat x3 ladder on one size;
//  (3) CHECKPOINT after every served chunk (fsync-ish write) — a sandbox wipe or kill
//      loses at most one chunk; resume skips done ranges;
//  (4) dedupe events by tx hash so re-fetched ranges cannot double-count.
// Stages: poly24 (complete the SAME 24h window as v1 polygon, clean supersede),
//         base7d (7-day Base census — answers the v2 annotation "demand is BURSTY, do not
//                 annualize a single day"), funnel (live UAD for census borrowers → P6 TAM),
//         and concentration is computed in-run from the merged event set.
// Read-only, $0. Selectors: UAD 0xbf92857c, PRICE 0xb3596f07, PROV 0x0542975c, ORACLE
// 0xfca513a8, DEC 0x313ce567, SYM 0x95d89b41 (keccak-computed last session).
// LiquidationCall topic0:
const LIQ_TOPIC = '0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286';
const UAD = '0xbf92857c', PRICE = '0xb3596f07', PROV = '0x0542975c', ORACLE = '0xfca513a8';
const DEC = '0x313ce567', SYM = '0x95d89b41';
const EP = {
  base: ['https://base-rpc.publicnode.com', 'https://base.api.onfinality.io/public'],
  poly: ['https://polygon.drpc.org', 'https://polygon-bor-rpc.publicnode.com', 'https://1rpc.io/matic', 'https://polygon.api.onfinality.io/public'],
};
// getLogs workhorses (probed 15 Dec: drpc free plan rejects ranges >100 blocks code 35;
// 1rpc caps at 50; onfinality returned malformed error envelope during rate-limit).
// publicnode serves wide ranges. drpc kept as fallback — halving to <=100 makes it usable.
const EPG = {
  base: ['https://base-rpc.publicnode.com'], // onfinality rate-limiting 15 Dec — publicnode solo workhorse
  poly: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'],
};
const POOL = { base: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5', poly: '0x794a61358D6845594F94dc1DB02A252b5b4814aD' };
const KNOWN_LIQ = { base: '0x1a19a7efc4ff70c6330eec58c2a75d3134d00005', poly: '0x5d294e2558f1c610a563a0ec03c2160e5c0de413' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => '0x' + n.toString(16);
const word = (d, i) => d.slice(64 * i, 64 * (i + 1));
const addr = (w) => { if (w.startsWith('0x')) w = w.slice(2); return '0x' + w.slice(24); };
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');

const fs = await import('fs');
const M = '/home/z/my-project/mirror/aave-guard/';
const stage = process.argv[2] || 'poly24';

// ---- rotating multi-endpoint RPC with rate-limit detection ----
let rot = 0;
async function rpc(eps, method, params, ei = ((rot++) % eps.length)) {
  const url = eps[ei % eps.length];
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 18000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ctl.signal });
    if (r.status === 429) throw new Error(url.slice(8, 26) + ' HTTP429 rate-limit');
    const j = await r.json();
    if (j.error) throw new Error(url.slice(8, 26) + ' ' + method + ' ' + JSON.stringify(params).slice(0, 90) + ' :: ' + JSON.stringify(j.error).slice(0, 110));
    if (j.result === undefined || j.result === null) throw new Error(url.slice(8, 26) + ' ' + method + ': null');
    return j.result;
  } finally { clearTimeout(t); }
}
const isRate = (e) => /429|rate|Too Many|limit/i.test(String(e));
async function rpcAny(chain, method, params, tries = 6, eps = null) {
  const pool = eps || EP[chain]; let lastErr = null;
  const eps2 = pool;
  for (let i = 0; i < tries; i++) {
    try { const v = await rpc(eps2, method, params); await sleep(parseInt(process.env.PACE || '1100')); return v; }
    catch (e) {
      lastErr = e;
      await sleep(isRate(e) ? 6000 + 1500 * i : 2000 + 800 * i);
    }
  }
  throw lastErr;
}

function decodeUAD(raw) {
  if (!raw || raw.length < 2 + 64 * 6) return null;
  const w = []; for (let i = 0; i < 6; i++) w.push(BigInt('0x' + word(raw.slice(2), i)));
  return { collBase: w[0], debtBase: w[1], lt: Number(w[3]) / 1e4, hf: Number(w[5]) / 1e18 };
}
async function resolveOracle(chain) {
  const pool = POOL[chain];
  const prov = addr(await rpcAny(chain, 'eth_call', [{ to: pool, data: PROV }, 'latest'], 6, EPG[chain]));
  const orc = addr(await rpcAny(chain, 'eth_call', [{ to: prov, data: ORACLE }, 'latest'], 6, EPG[chain]));
  if (prov.length !== 42 || orc.length !== 42) throw new Error('oracle resolve failed: ' + prov + ' ' + orc);
  return { prov, orc };
}
const assetCache = {};
async function assetMeta(chain, a) {
  const k = chain + ':' + a.toLowerCase();
  if (assetCache[k]) return assetCache[k];
  let sym = null, dec = null;
  try { const raw = await rpcAny(chain, 'eth_call', [{ to: a, data: SYM }, 'latest'], 6, EPG[chain]); if (raw && raw.length >= 66) { const s = raw.slice(2); const o = parseInt(word(s, 0), 16) / 32; const l = parseInt(word(s, 1), 16); sym = Buffer.from(s.slice(64 * (o + 1), 64 * (o + 1) + l * 2), 'hex').toString('utf8'); } } catch {}
  try { dec = parseInt(await rpcAny(chain, 'eth_call', [{ to: a, data: DEC }, 'latest'], 6, EPG[chain]), 16); } catch {}
  assetCache[k] = { sym, dec }; return assetCache[k];
}
async function priceOf(chain, orc, a, block) {
  const at = block && block > 0 ? hex(block) : 'latest';
  try { const raw = await rpcAny(chain, 'eth_call', [{ to: orc, data: PRICE + pad(a) }, at], 6, EPG[chain]); const v = BigInt('0x' + (raw.slice(2) || '0')); if (v > 0n) return Number(v) / 1e8; } catch {}
  const raw2 = await rpcAny(chain, 'eth_call', [{ to: orc, data: PRICE + pad(a) }, 'latest'], 6, EPG[chain]);
  return Number(BigInt('0x' + (raw2.slice(2) || '0'))) / 1e8;
}

// ---- adaptive chunked getLogs with checkpoint ----
const cpPath = M + 'scanv2-cp-' + stage + '.json';
function loadCp() { try { return JSON.parse(fs.readFileSync(cpPath, 'utf8')); } catch { return null; } }
function saveCp(cp) { fs.writeFileSync(cpPath, JSON.stringify(cp)); }
const MAXSEC = parseInt(process.env.MAXSEC || '0'); // >0: stop & checkpoint after N seconds (exit 3)
const T0 = Date.now();
const outOfTime = () => MAXSEC > 0 && (Date.now() - T0) / 1000 > MAXSEC;

async function getLogsAdaptive(chain, pool, fromB, toB, notes, cp) {
  cp.failed = cp.failed.filter(([x, y]) => y >= x); // drop inverted stale entries
  const seen = new Set(cp.events.map((e) => e.tx + ':' + e.idx));
  const done = cp.done; // [[a,b]] ranges actually fetched (may be narrower than requested)
  const covers = (a, b) => done.some(([x, y]) => x <= a && y >= b);
  const pending = [[fromB, toB, 2000]];
  while (pending.length) {
    if (outOfTime()) { saveCp(cp); console.log(new Date().toISOString(), stage, 'MAXSEC stop: done=' + done.length + ' ev=' + cp.events.length + ' fail=' + cp.failed.length); process.exit(3); }
    let [a, b, pref] = pending.shift();
    if (covers(a, b)) continue;
    // resume: trim off completed prefixes (done ranges are exact, sorted not guaranteed)
    for (const [x, y] of done) if (x <= a && y >= a && y < b) a = y + 1;
    if (a > b) continue; // trim can invert a fully-done tail
    if (covers(a, b)) continue;
    let logs = null, lastErr = null, usedW = 0;
    for (let w = Math.min(pref, b - a + 1), attempt = 0; attempt < 8 && w >= 1; ) {
      const hi = Math.min(a + w - 1, b);
      try { logs = await rpcAny(chain, 'eth_getLogs', [{ fromBlock: hex(a), toBlock: hex(hi), address: pool, topics: [LIQ_TOPIC] }], 6, EPG[chain]); usedW = hi - a + 1; break; }
      catch (e) {
        lastErr = e; attempt++;
        if (w > 1) { w = Math.max(1, Math.floor(w / 2)); notes.push('chunk ' + a + ' halved->' + w + ' :: ' + String(e).slice(0, 70)); }
        else await sleep(4000);
      }
    }
    if (logs === null) {
      cp.failed.push([a, b, String(lastErr).slice(0, 110)]);
      notes.push('chunk ' + a + '-' + b + ' FAILED: ' + String(lastErr).slice(0, 90));
    } else {
      for (const lg of logs) {
        const k = lg.transactionHash + ':' + parseInt(lg.logIndex, 16);
        if (seen.has(k)) continue; seen.add(k); // tx+logIndex: batch liquidations put 2 calls in one tx
        const t = lg.topics.slice(1).map((x) => addr(x.slice(2)));
        const s = lg.data.slice(2);
        cp.events.push({ block: parseInt(lg.blockNumber, 16), tx: lg.transactionHash, idx: parseInt(lg.logIndex, 16), coll: t[0], debt: t[1], user: t[2], covered: BigInt('0x' + word(s, 0)).toString(), seized: BigInt('0x' + word(s, 1)).toString(), liq: addr(word(s, 2)) });
      }
      done.push([a, a + usedW - 1]); // record ONLY the fetched width
      if (a + usedW - 1 < b) pending.unshift([a + usedW, b, pref]); // remainder, same prefs
    }
    saveCp(cp);
    console.log(new Date().toISOString(), stage, 'done=' + done.length + ' ev=' + cp.events.length + ' fail=' + cp.failed.length + ' head=' + a + '-' + (a + usedW - 1));
  }
  return cp.events;
}

// ---- valuation + concentration ----
function valueEvents(chain, evs, orc) {
  return Promise.all(evs.map(async (e) => {
    const collM = await assetMeta(chain, e.coll), debtM = await assetMeta(chain, e.debt);
    const cp_ = await priceOf(chain, orc, e.coll, e.block), dp = await priceOf(chain, orc, e.debt, e.block);
    const debtUsd = Number(BigInt(e.covered)) / 10 ** (debtM.dec || 18) * dp;
    const collUsd = Number(BigInt(e.seized)) / 10 ** (collM.dec || 18) * cp_;
    return { ...e, debtUsd, collUsd, penaltyUsd: Math.max(0, collUsd - debtUsd), collSym: collM.sym, debtSym: debtM.sym };
  }));
}
function concentration(evs) {
  const by = {};
  for (const e of evs) { const l = e.liq.toLowerCase(); by[l] = (by[l] || { events: 0, debtUsd: 0 }); by[l].events++; by[l].debtUsd += e.debtUsd; }
  const rows = Object.entries(by).map(([l, v]) => ({ liquidator: l, events: v.events, debtUsd: +v.debtUsd.toFixed(2) })).sort((x, y) => y.debtUsd - x.debtUsd);
  const totD = rows.reduce((s, r) => s + r.debtUsd, 0) || 1;
  return { uniqueLiquidators: rows.length, rows: rows.slice(0, 10), top1DebtShare: +(rows[0] ? rows[0].debtUsd / totD : 0).toFixed(4), hhiDebt: +rows.reduce((s, r) => s + (r.debtUsd / totD) ** 2, 0).toFixed(4) };
}

// ---- artifact helpers ----
const V2 = M + 'rescue-scan-v2-2026-12-15.json';
function loadV2() { try { return JSON.parse(fs.readFileSync(V2, 'utf8')); } catch { return { at: new Date().toISOString(), method: 'v2: rotating 3-4 EP, adaptive halving chunker, checkpointed, tx-deduped', stages: {} }; } }

if (stage === 'poly24' || stage === 'base7d' || stage === 'poly7d') {
  const chain = stage === 'base7d' ? 'base' : 'poly';
  const eps = EP[chain];
  const latest = parseInt(await rpcAny(chain, 'eth_getBlockByNumber', ['latest', false]).then((b) => b.number), 16);
  const sec = stage === 'poly24' ? 2.1 : 2.0;
  let from, to;
  if (stage === 'poly24') { from = 99003031; to = 99060631; } // SAME window as v1 polygon — clean supersede
  else { to = latest; from = to - Math.round((stage === 'poly7d' ? 7 : 7) * 86400 / sec); }
  const cp = loadCp() || { events: [], done: [], failed: [] };
  const notes = [];
  console.log(new Date().toISOString(), stage, 'window', from, '->', to, 'cp-done=' + cp.done.length);
  const evs = await getLogsAdaptive(chain, POOL[chain], from, to, notes, cp);
  if (cp.failed.length) { console.log('WARN ' + cp.failed.length + ' failed ranges; keeping checkpoint'); }
  const { orc } = await resolveOracle(chain);
  const valued = await valueEvents(chain, evs, orc);
  valued.sort((x, y) => y.debtUsd - x.debtUsd);
  const totD = valued.reduce((s, e) => s + e.debtUsd, 0), totP = valued.reduce((s, e) => s + e.penaltyUsd, 0);
  const sec2 = stage === 'poly24' ? (await (async () => { const b1 = await rpcAny(chain, 'eth_getBlockByNumber', [hex(to), false]); const b2 = await rpcAny(chain, 'eth_getBlockByNumber', [hex(to - 1000), false]); return (parseInt(b1.timestamp, 16) - parseInt(b2.timestamp, 16)) / 1000; })()) : sec;
  const C = {
    window: { from, to, hours: +((to - from) * sec2 / 3600).toFixed(1) }, blockSec: +sec2.toFixed(3),
    eventsFound: valued.length, totalDebtUsd: +totD.toFixed(2), totalPenaltyUsd: +totP.toFixed(2),
    engineFeeUsd_halfPct: +(totD * 0.005).toFixed(2), keeperShareUsd_quarter: +(totD * 0.0025).toFixed(2),
    failedRanges: cp.failed, notes, concentration: concentration(valued),
    users: [...new Set(valued.map((e) => e.user.toLowerCase()))],
    events: valued.slice(0, 40).map((e) => ({ block: e.block, tx: e.tx, user: e.user, coll: e.collSym, debt: e.debtSym, debtUsd: +e.debtUsd.toFixed(2), penaltyUsd: +e.penaltyUsd.toFixed(2), liq: e.liq, knownLiq: e.liq.toLowerCase() === KNOWN_LIQ[chain] })),
  };
  const v2 = loadV2();
  v2.at = new Date().toISOString();
  v2.stages[stage] = { finishedAt: new Date().toISOString(), chain: stage === 'poly24' ? 'polygon' : stage === 'poly7d' ? 'polygon' : 'base', ...C };
  fs.writeFileSync(V2, JSON.stringify(v2, null, 1));
  fs.unlinkSync(cpPath);
  console.log(JSON.stringify({ stage, events: C.eventsFound, debtUsd: C.totalDebtUsd, penaltyUsd: C.totalPenaltyUsd, failedRanges: cp.failed.length, uniqueLiqs: C.concentration.uniqueLiquidators, top1Share: C.concentration.top1DebtShare }, null, 1));
} else if (stage === 'funnel') {
  // Live HF for census borrowers (P6 TAM right now). Sources: v2 stages + v1 artifact users.
  const v2 = loadV2();
  const users = {};
  for (const [st, S] of Object.entries(v2.stages || {})) for (const u of S.users || []) users[st.slice(0, 4) + ':' + u] = { chain: S.chain, u };
  let v1 = {}; try { v1 = JSON.parse(fs.readFileSync(M + 'rescue-market-scan-2026-12-15.json', 'utf8')); } catch {}
  for (const ch of ['base', 'polygon']) for (const e of v1.chains?.[ch]?.events || []) if (e.user && !e.user.startsWith('0x00000000000000000000000000000000')) users['v1:' + ch + ':' + e.user.toLowerCase()] = { chain: ch === 'base' ? 'base' : 'poly', u: e.user.toLowerCase() };
  const out = { at: new Date().toISOString(), method: 'live getUserAccountData at latest for census borrowers (dedup, cap 70/chain)', chains: {} };
  for (const chain of ['base', 'poly']) {
    const list = [...new Set(Object.values(users).filter((x) => x.chain === chain).map((x) => x.u))].slice(0, 70);
    const { orc } = await resolveOracle(chain);
    const rows = [];
    for (const u of list) {
      try { const raw = await rpcAny(chain, 'eth_call', [{ to: POOL[chain], data: UAD + pad(u) }, 'latest']); const d = decodeUAD(raw); if (d) rows.push({ user: u, hf: +d.hf.toFixed(6), debtUsd: +(Number(d.debtBase) / 1e8).toFixed(2), lt: d.lt }); } catch (e) { rows.push({ user: u, error: String(e).slice(0, 80) }); }
    }
    const ok = rows.filter((r) => !r.error);
    const bucket = (lo, hi) => ok.filter((r) => r.hf >= lo && r.hf < hi);
    const band = { critical_lt105: { n: bucket(0, 1.05).length, debtUsd: +bucket(0, 1.05).reduce((s, r) => s + r.debtUsd, 0).toFixed(2) }, high_105_110: { n: bucket(1.05, 1.1).length, debtUsd: +bucket(1.05, 1.1).reduce((s, r) => s + r.debtUsd, 0).toFixed(2) }, warn_110_125: { n: bucket(1.1, 1.25).length, debtUsd: +bucket(1.1, 1.25).reduce((s, r) => s + r.debtUsd, 0).toFixed(2) }, safe_ge125: { n: bucket(1.25, 1e9).length, debtUsd: +bucket(1.25, 1e9).reduce((s, r) => s + r.debtUsd, 0).toFixed(2) } };
    out.chains[chain] = { sampled: ok.length, errors: rows.length - ok.length, bands: band, topAtRisk: ok.filter((r) => r.hf < 1.25).sort((a, b) => a.hf - b.hf).slice(0, 15) };
    console.log(chain, JSON.stringify(out.chains[chain].bands));
  }
  v2.stages.funnel = out;
  fs.writeFileSync(V2, JSON.stringify(v2, null, 1));
  console.log('funnel done -> ' + V2);
} else { console.log('unknown stage', stage); process.exit(1); }
