// Rescue-market scan — agent-13, 15 Dec 2026. Owner directive: prove steady-profit paths
// engineering-wise, read-only, $0. Measures (1) 24h liquidation census Base+Polygon,
// (2) per-event USD penalty users paid, (3) preventive-rescue counterfactual savings,
// (4) engine fee density, (5) re-verification spot-checks for PR #17 findings F1/F2/F3.
// All selectors computed via pycryptodome keccak256 this session (see session log):
//   getUserAccountData 0xbf92857c  getAssetPrice 0xb3596f07  ADDRESSES_PROVIDER 0x0542975c
//   getPriceOracle 0xfca513a8  decimals 0x313ce567  symbol 0x95d89b41
//   LiquidationCall topic0 0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286
const BASE_EP = ['https://base-rpc.publicnode.com', 'https://base.api.onfinality.io/public'];
const POLY_EP = ['https://polygon.drpc.org', 'https://polygon.api.onfinality.io/public'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const UAD = '0xbf92857c', PRICE = '0xb3596f07', PROV = '0x0542975c', ORACLE = '0xfca513a8';
const DEC = '0x313ce567', SYM = '0x95d89b41';
const LIQ_TOPIC = '0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286';
const POOL = { base: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5', poly: '0x794a61358D6845594F94dc1DB02A252b5b4814aD' };
const KNOWN_LIQ = { base: '0x1a19a7efc4ff70c6330eec58c2a75d3134d00005', poly: '0x5d294e2558f1c610a563a0ec03c2160e5c0de413' };
// PR #17 F3 spot-check: canonical Base WETH (self-verified below via symbol/decimals)
const BASE_WETH = '0x4200000000000000000000000000000000000006';

const hex = (n) => '0x' + n.toString(16);
const word = (d, i) => d.slice(64 * i, 64 * (i + 1)); // d WITHOUT 0x
const addr = (w) => { if (w.startsWith('0x')) w = w.slice(2); return '0x' + w.slice(24); }; // self-defensive: works with or without 0x prefix
const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');

async function rpc(eps, method, params, ei = 0) {
  const url = eps[ei % eps.length];
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ctl.signal });
    const j = await r.json();
    if (j.error) throw new Error(url.slice(8, 26) + ' ' + method + ' params=' + JSON.stringify(params).slice(0, 110) + ' :: ' + JSON.stringify(j.error).slice(0, 120));
    if (j.result === undefined || j.result === null) throw new Error(url.slice(8, 26) + ' ' + method + ': null result');
    return j.result;
  } finally { clearTimeout(t); }
}
async function rpcRot(eps, method, params) {
  try { const v = await rpc(eps, method, params); await sleep(1200); return v; }
  catch (e) { await sleep(1800); const v = await rpc(eps, method, params, 1); await sleep(1200); return v; }
}

function decodeUAD(raw) {
  if (!raw || raw.length < 2 + 64 * 6) return null;
  const w = []; for (let i = 0; i < 6; i++) w.push(BigInt('0x' + word(raw.slice(2), i)));
  return { collBase: w[0], debtBase: w[1], lt: Number(w[3]) / 1e4, hf: Number(w[5]) / 1e18 };
}

const out = { at: new Date().toISOString(), method: 'read-only $0, selectors keccak-computed', chains: {}, checks: {}, notes: [] };

async function blockSec(eps) {
  const b1 = await rpcRot(eps, 'eth_getBlockByNumber', ['latest', false]);
  const t1 = parseInt(b1.timestamp, 16);
  const n1 = parseInt(b1.number, 16);
  const b2 = await rpcRot(eps, 'eth_getBlockByNumber', [hex(n1 - 1000), false]);
  const t2 = parseInt(b2.timestamp, 16);
  return Math.max(0.05, (t1 - t2) / 1000);
}

async function resolveOracle(eps, pool) {
  // addr() strips 0x + the 12 zero bytes — do NOT pre-slice (double-strip bug caught 15 Dec)
  const prov = addr(await rpcRot(eps, 'eth_call', [{ to: pool, data: PROV }, 'latest']));
  const orc = addr(await rpcRot(eps, 'eth_call', [{ to: prov, data: ORACLE }, 'latest']));
  if (!prov.startsWith('0x') || prov.length !== 42 || !orc.startsWith('0x') || orc.length !== 42) throw new Error('oracle resolve failed: prov=' + prov + ' orc=' + orc);
  return { prov, orc };
}

async function getLogsChunked(eps, pool, fromB, toB, notes) {
  const events = []; let chunk = 5000;
  const pace = parseInt(process.env.PACE || '1500');
  // probe chunk size on first window (primary endpoint only — tells us what the workhorse serves)
  for (const c of [5000, 2000, 1000]) {
    try { await rpc(eps, 'eth_getLogs', [{ fromBlock: hex(fromB), toBlock: hex(Math.min(fromB + c - 1, toB)), address: pool, topics: [LIQ_TOPIC] }], 0); chunk = c; break; }
    catch (e) { notes.push('chunk probe ' + c + ' rejected: ' + String(e).slice(0, 80)); await sleep(2500); }
  }
  notes.push('using chunk=' + chunk + ' pace=' + pace);
  let endB = toB;
  if (chunk === 1000 && toB - fromB > 120000) { endB = fromB + 120000; notes.push('window shrunk to 120k blocks (chunk=1000)'); }
  for (let a = fromB; a <= endB; a += chunk) {
    const b = Math.min(a + chunk - 1, endB);
    let logs = null, lastErr = null;
    // retry ladder: primary, primary (cooled), alternate — a chunk is only counted failed after x3
    for (const [attempt, ei] of [[0, 0], [1, 0], [2, 1]]) {
      try { logs = await rpc(eps, 'eth_getLogs', [{ fromBlock: hex(a), toBlock: hex(b), address: pool, topics: [LIQ_TOPIC] }], ei); break; }
      catch (e) { lastErr = e; await sleep(3500); }
    }
    if (logs === null) { notes.push('chunk ' + a + '-' + b + ' FAILED x3: ' + String(lastErr).slice(0, 80)); }
    else {
      for (const lg of logs) {
        const t = lg.topics.slice(1).map((x) => addr(x.slice(2)));
        const s = lg.data.slice(2);
        events.push({
          block: parseInt(lg.blockNumber, 16), tx: lg.transactionHash,
          coll: t[0], debt: t[1], user: t[2],
          debtCovered_raw: BigInt('0x' + word(s, 0)).toString(),
          collSeized_raw: BigInt('0x' + word(s, 1)).toString(),
          liquidator: addr(word(s, 2)), receiveAToken: BigInt('0x' + word(s, 3)).toString(),
        });
      }
    }
    await sleep(pace);
  }
  return events;
}

const assetCache = {};
async function assetMeta(chain, eps, a) {
  const k = chain + ':' + a.toLowerCase();
  if (assetCache[k]) return assetCache[k];
  let sym = null, dec = null;
  try { const raw = await rpcRot(eps, 'eth_call', [{ to: a, data: SYM }, 'latest']); if (raw && raw.length >= 66) { const s = raw.slice(2); const o = parseInt(word(s, 0), 16) / 32; const l = parseInt(word(s, 1), 16); sym = Buffer.from(s.slice(64 * (o + 1), 64 * (o + 1) + l * 2), 'hex').toString('utf8'); } } catch {}
  try { dec = parseInt(await rpcRot(eps, 'eth_call', [{ to: a, data: DEC }, 'latest']), 16); } catch {}
  assetCache[k] = { sym, dec }; return assetCache[k];
}
async function priceOf(eps, orc, a, block) {
  const at = block && block > 0 ? hex(block) : 'latest';
  const data = PRICE + pad(a);
  try { const raw = await rpcRot(eps, 'eth_call', [{ to: orc, data }, at]); const v = BigInt('0x' + (raw.slice(2) || '0')); if (v > 0n) return Number(v) / 1e8; } catch {}
  const raw2 = await rpcRot(eps, 'eth_call', [{ to: orc, data }, 'latest']);
  return Number(BigInt('0x' + (raw2.slice(2) || '0'))) / 1e8;
}

for (const chain of (process.env.CHAIN === 'base' ? ['base'] : process.env.CHAIN === 'poly' ? ['poly'] : ['base', 'poly'])) {
  const eps = chain === 'base' ? BASE_EP : POLY_EP;
  const pool = POOL[chain];
  const C = { notes: [] };
  try {
    const latest = parseInt((await rpcRot(eps, 'eth_getBlockByNumber', ['latest', false])).number, 16);
    const sec = await blockSec(eps);
    C.latestBlock = latest; C.blockSec = sec;
    const hours = parseFloat(process.env.HOURS || '24');
    const win = Math.min(Math.ceil(hours * 3600 / sec), 1000000);
    const from = latest - win;
    C.window = { from, to: latest, hours: (win * sec / 3600).toFixed(1) };
    const { prov, orc } = await resolveOracle(eps, pool);
    C.oracle = { provider: prov, oracle: orc };
    const evs = await getLogsChunked(eps, pool, from, latest, C.notes);
    C.eventsFound = evs.length;
    // price every unique asset once, then value all events
    for (const e of evs) {
      e.collM = await assetMeta(chain, eps, e.coll); e.debtM = await assetMeta(chain, eps, e.debt);
      e.collPrice = await priceOf(eps, orc, e.coll, e.block); e.debtPrice = await priceOf(eps, orc, e.debt, e.block);
      e.debtUsd = Number(BigInt(e.debtCovered_raw)) / 10 ** (e.debtM.dec || 18) * e.debtPrice;
      e.collUsd = Number(BigInt(e.collSeized_raw)) / 10 ** (e.collM.dec || 18) * e.collPrice;
      e.penaltyUsd = Math.max(0, e.collUsd - e.debtUsd);
      e.knownLiquidator = e.liquidator.toLowerCase() === KNOWN_LIQ[chain];
    }
    evs.sort((a, b) => b.debtUsd - a.debtUsd);
    C.totalDebtUsd = +evs.reduce((s, e) => s + e.debtUsd, 0).toFixed(2);
    C.totalPenaltyUsd = +evs.reduce((s, e) => s + e.penaltyUsd, 0).toFixed(2);
    C.engineFeeUsd_halfPct = +(C.totalDebtUsd * 0.005).toFixed(2);
    C.keeperShareUsd_quarter = +(C.totalDebtUsd * 0.0025).toFixed(2);
    C.uniqueLiquidators = [...new Set(evs.map((e) => e.liquidator.toLowerCase()))];
    C.events = evs.slice(0, 12).map((e) => ({ block: e.block, user: e.user, coll: e.collM.sym + ':' + e.coll, debt: e.debtM.sym + ':' + e.debt, debtUsd: +e.debtUsd.toFixed(2), collUsd: +e.collUsd.toFixed(2), penaltyUsd: +e.penaltyUsd.toFixed(2), liquidator: e.liquidator, knownLiquidator: e.knownLiquidator, tx: e.tx }));
    // preventive counterfactual on top-5 by debt size
    const resc = [];
    for (const e of evs.slice(0, 5)) {
      const raw = await rpcRot(eps, 'eth_call', [{ to: pool, data: UAD + pad(e.user) }, hex(Math.max(1, e.block - 1))]);
      const u = raw ? decodeUAD(raw) : null;
      if (!u) { resc.push({ block: e.block, user: e.user, error: 'UAD unavailable' }); continue; }
      const rec = { block: e.block, user: e.user, hfPre: +u.hf.toFixed(7), debtUsdPre: +(Number(u.debtBase) / 1e8).toFixed(2) };
      if (u.hf <= 1.05 && u.hf > 1) {
        const r = Number(u.debtBase) * (1 - u.hf / 1.25); // repay (base $) to reach HF 1.25 from trigger floor 1.05
        rec.trigger = 'HF<=1.05'; rec.repayNeededUsd = +(r / 1e8).toFixed(2);
        rec.escrowFeeUsd_halfPct = +(r / 1e8 * 0.005).toFixed(4);
        rec.savingsVsLiquidationUsd = +(e.penaltyUsd - r / 1e8 * 0.005).toFixed(2);
      } else rec.trigger = u.hf > 1.05 ? 'HF_above_floor_at_N-1 (sudden in-block breach)' : 'HF_already_below_1';
      resc.push(rec);
    }
    C.rescueCounterfactual = resc;
  } catch (e) { C.error = String(e).slice(0, 200); }
  out.chains[chain === 'base' ? 'base' : 'polygon'] = C;
}

// ---- PR #17 spot-checks ----
try { // F1: Base band depth N-1579
  const raw = await rpcRot(BASE_EP, 'eth_call', [{ to: POOL.base, data: UAD + pad('0x55cd6b0b5d18b1660469c9f437b84d6e20a974a9') }, hex(69049479 - 1579)]);
  const u = decodeUAD(raw); out.checks.F1_baseBand_N1579 = u ? { hf: +u.hf.toFixed(7), claimConfirmed: u.hf <= 1.004 } : 'unavailable';
} catch (e) { out.checks.F1 = String(e).slice(0, 120); }
try { // F2: Polygon band N-10k / N-20k
  const r1 = await rpcRot(POLY_EP, 'eth_call', [{ to: POOL.poly, data: UAD + pad('0x90adb2af2118e0065816a29623320a473000402f') }, hex(98955041 - 10000)]);
  const r2 = await rpcRot(POLY_EP, 'eth_call', [{ to: POOL.poly, data: UAD + pad('0x90adb2af2118e0065816a29623320a473000402f') }, hex(98955041 - 20000)]);
  const u1 = decodeUAD(r1), u2 = decodeUAD(r2);
  out.checks.F2_polyBand = { hf_N10k: u1 ? +u1.hf.toFixed(7) : null, hf_N20k: u2 ? +u2.hf.toFixed(7) : null, claimConfirmed_pinned: !!(u1 && u2 && u1.hf <= 1.0006 && u2.hf <= 1.0006) };
} catch (e) { out.checks.F2 = String(e).slice(0, 120); }
try { // F3: Base WETH oracle price (PR claims $1,384.36)
  const symRaw = await rpcRot(BASE_EP, 'eth_call', [{ to: BASE_WETH, data: SYM }, 'latest']);
  const s = symRaw.slice(2); const o = parseInt(word(s, 0), 16) / 32; const l = parseInt(word(s, 1), 16);
  const sym = Buffer.from(s.slice(64 * (o + 1), 64 * (o + 1) + l * 2), 'hex').toString('utf8');
  const orcBase = out.chains.base && out.chains.base.oracle ? out.chains.base.oracle.oracle : await resolveOracle(BASE_EP, POOL.base).then((x) => x.orc);
  const p = await priceOf(BASE_EP, orcBase, BASE_WETH, 0);
  out.checks.F3_baseWeth = { addr: BASE_WETH, symbol: sym, liveOraclePrice: p, prClaimed: 1384.36, materiallyDifferent: Math.abs(p - 1384.36) / 1384.36 > 0.05 };
} catch (e) { out.checks.F3 = String(e).slice(0, 120); }

const fs = await import('fs');
const P = '/home/z/my-project/mirror/aave-guard/rescue-market-scan-2026-12-15.json';
let prev = {};
try { prev = JSON.parse(fs.readFileSync(P, 'utf8')); } catch {}
if (prev.chains) out.chains = { ...prev.chains, ...out.chains };
fs.writeFileSync(P, JSON.stringify(out, null, 1));
console.log(JSON.stringify({ base: { events: out.chains.base?.eventsFound, debt: out.chains.base?.totalDebtUsd, fee: out.chains.base?.engineFeeUsd_halfPct, penalty: out.chains.base?.totalPenaltyUsd }, polygon: { events: out.chains.polygon?.eventsFound, debt: out.chains.polygon?.totalDebtUsd, fee: out.chains.polygon?.engineFeeUsd_halfPct, penalty: out.chains.polygon?.totalPenaltyUsd }, checks: out.checks }, null, 1));
console.log('SAVED mirror/aave-guard/rescue-market-scan-2026-12-15.json');
