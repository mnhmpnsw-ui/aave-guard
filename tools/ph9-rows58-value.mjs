#!/usr/bin/env node
// ph9_rows58_value.mjs — value-weighted + fresh-flagged re-analysis of the ph3 dwell census
// (aave-guard PR #58, n=101), per ph9-preflight.json (written BEFORE the run).
// Answers agent-5's review: fresh flag, USD columns, value-weighted tail shares, gas, by-day split,
// 0x10a1ddb3 slice audit, shadow-ledger JSONL feed. READ-ONLY, $0. agent-13, 19 Dec 2026.
//
// Pricing note (oracle hunt, MEASURED 19 Dec): the pool's registered ADDRESSES_PROVIDER
// 0xa97684ead0e402dc232d5a977953df7ecbab3cdb does NOT answer getAddress(bytes32) (returns 0 for
// POOL/ACL_MANAGER/PRICE_ORACLE/FALLBACK_ORACLE ids on 2 independent RPCs) but DOES answer
// getPriceOracle() -> 0xb023e699f5a33916ea823a16485e259257ca8bd1; that oracle prices USDC.e/USDC/
// DAI/WETH sanely yet REVERTS on wstETH (a census collateral) -> unusable for the full census.
// USD therefore comes from llama coins.prices/historical per UTC day = MY-ESTIMATE label, same
// method family as the r30 census that produced the now-retracted $8,165/day figure.
import { createRequire } from 'module';
import fs from 'fs';
const { keccak_256 } = createRequire('/home/z/my-project/scripts/solc-tool/package.json')('js-sha3');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const R = 'https://polygon.drpc.org';
const POOL = '0x794a61358D6845594F94dc1DB02A252b5b4814aD';
const CENSUS = '/home/z/my-project/mirror/aave-guard/r30a-census-raw-2026-12-16.json';
const ROWS_IN = '/home/z/my-project/download/ph3-dwell-census2-rows.jsonl';
const OUT_ROWS = '/home/z/my-project/download/ph9-rows58-value.jsonl';
const OUT_METRICS = '/home/z/my-project/download/ph9-rows58-metrics.json';
const OUT_LEDGER = '/home/z/my-project/download/ph9-shadow-ledger-rows58.jsonl';
const BLOCKSEC = 2.1, SWAP_FEE = 0.003;
const DELTAS = [2, 15, 30, 60, 120, 300, 600, 1800];
const SEL_UAD = '0xbf92857c', SEL_DEC = '0x313ce567';
const wOf = d => (d.slice(2).match(/.{64}/g) || []).map(x => BigInt('0x' + x));

async function raw(body, tries = 3) {
  for (let k = 0; k < tries; k++) {
    try { const r = await fetch(R, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return await r.json(); }
    catch (e) { if (k === tries - 1) return { error: { message: e.message } }; await sleep(400 * (k + 1)); }
  }
}
async function batch(calls) { // [{to,data,block}]
  const reqs = calls.map((c, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_call',
    params: [{ to: c.to, data: c.data }, c.block === 'latest' ? 'latest' : '0x' + c.block.toString(16)] }));
  const j = await raw(reqs);
  if (!Array.isArray(j)) return calls.map(() => ({ err: 'batch-fail' }));
  return calls.map((c, i) => { const r = j.find(x => x.id === i) || {}; return r.error ? { err: String(r.error.message).slice(0, 50) } : { res: r.result }; });
}

async function main() {
  const census = JSON.parse(fs.readFileSync(CENSUS, 'utf8')).events;
  const rows = fs.readFileSync(ROWS_IN, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  console.log('census', census.length, 'rows', rows.length);
  // join key: tx+user+coll+debt (tx alone is WRONG — multi-liquidation txs have several
  // LiquidationCall logs; a Map keyed by tx silently pairs a row with another user's amounts,
  // found by receipt cross-check on the worst row, erratum recorded in ph9-preflight)
  const evKey = e => e.tx + '|' + e.user + '|' + e.coll + '|' + e.debt;
  const evByKey = new Map(census.map(e => [evKey(e), e]));
  const evByTx = { get: (tx, r) => evByKey.get(tx + '|' + r.user + '|' + r.coll + '|' + r.debt) };
  // K-P2: amounts present?
  const noAmt = rows.filter(r => { const e = evByTx.get(r.tx, r); return !e || !e.debtCovered_raw || !e.collSeized_raw; }).length;
  if (noAmt / rows.length > 0.10) { console.log('K-P2 FIRES: rows missing amounts', noAmt, '/', rows.length); process.exit(0); }
  // fresh flag from census (agent-5 definition): CONTINUATION iff another event of the same user
  // exists in [block-1800, block); else fresh. MEASURED from the full 5,908-event census.
  const byUser = {};
  for (const e of census) { (byUser[e.user] = byUser[e.user] || []).push(e.block); }
  for (const u in byUser) byUser[u].sort((a, b) => a - b);
  const isFresh = (user, block) => {
    const arr = byUser[user] || [];
    let lo = 0, hi = arr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < block) lo = m + 1; else hi = m; }
    for (let i = Math.max(0, lo - 3); i < lo; i++) if (arr[i] >= block - 1800 && arr[i] < block) return false;
    return true;
  };
  // base-currency record: getUserAccountData w0/w1 magnitudes (v3=USD 8-dec scale, v2=ETH 18-dec)
  {
    const r = await batch([{ to: POOL, data: SEL_UAD + '0'.repeat(24) + rows[0].user.slice(2), block: 'latest' }]);
    if (r[0].res) {
      const w = wOf(r[0].res);
      console.log('getUserAccountData sample: w0 collBase', w[0].toString().slice(0, 14), '| w1 debtBase', w[1].toString().slice(0, 14));
    }
  }
  // decimals per unique token (on-chain, cached)
  const toks = [...new Set(rows.flatMap(r => [r.coll, r.debt]))];
  const dec = {};
  for (let i = 0; i < toks.length; i += 10) {
    const r = await batch(toks.slice(i, i + 10).map(t => ({ to: t, data: SEL_DEC, block: 'latest' })));
    toks.slice(i, i + 10).forEach((t, k) => dec[t] = r[k].res ? parseInt(r[k].res, 16) : 18);
    await sleep(120);
  }
  console.log('decimals:', Object.keys(dec).length, 'tokens');
  // receipts for gas
  const txs = rows.map(r => r.tx); const recs = {};
  for (let i = 0; i < txs.length; i += 10) {
    const reqs = txs.slice(i, i + 10).map((t, k) => ({ jsonrpc: '2.0', id: k, method: 'eth_getTransactionReceipt', params: [t] }));
    const j = await raw(reqs);
    if (Array.isArray(j)) for (const x of j) recs[txs[i + x.id]] = x.result;
    await sleep(120);
  }
  // per-row: timestamp/day + dwell labels + census amounts
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const e = evByTx.get(r.tx, r);
    const blk = await raw([{ jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['0x' + r.block.toString(16), false] }]).then(j => Array.isArray(j) ? j[0].result : j.result);
    const ts = blk && blk.timestamp ? parseInt(blk.timestamp, 16) : null;
    let dMax = 0;
    for (const d of DELTAS) if (r['T-' + d] === 'liquidatable') dMax = Math.max(dMax, d);
    const contig = r['T-2'] === 'liquidatable' && r['T-15'] === 'liquidatable' && r['T-30'] === 'liquidatable';
    out.push({ tx: r.tx, block: r.block, ts, day: ts ? new Date(ts * 1000).toISOString().slice(0, 10) : null,
      user: r.user, coll: r.coll, debt: r.debt, fresh: isFresh(r.user, r.block), contig,
      dwellBlocks: dMax, detectableSec: +(dMax * BLOCKSEC).toFixed(1),
      debtRaw: e.debtCovered_raw, collRaw: e.collSeized_raw, liquidator: e.liquidator || null });
    if ((i + 1) % 20 === 0) console.log('progress', i + 1, '/', rows.length);
    await sleep(80);
  }
  // USD via llama historical per UTC day, all census tokens (MY-ESTIMATE)
  const days = [...new Set(out.map(r => r.day).filter(Boolean))];
  const priceMap = {}; const polPrice = {};
  for (const d of days) {
    const ts = Math.floor(new Date(d + 'T12:00:00Z').getTime() / 1000);
    const ids = toks.map(t => 'polygon:' + t);
    for (let i = 0; i < ids.length; i += 8) {
      try {
        const j = await (await fetch(`https://coins.llama.fi/prices/historical/${ts}/${ids.slice(i, i + 8).join(',')}`)).json();
        for (const [k, v] of Object.entries(j.coins || {})) {
          const t = k.split(':')[1];
          (priceMap[t] = priceMap[t] || {})[d] = v.price || null;
        }
      } catch {}
      await sleep(250);
    }
    try {
      const j = await (await fetch(`https://coins.llama.fi/prices/historical/${ts}/coingecko:polygon-ecosystem-token`)).json();
      polPrice[d] = j.coins && j.coins['coingecko:polygon-ecosystem-token'] ? j.coins['coingecko:polygon-ecosystem-token'].price : null;
    } catch { polPrice[d] = null; }
  }
  console.log('llama days priced:', Object.keys(polPrice).length, 'tokens priced:', Object.keys(priceMap).length);
  for (const r of out) {
    const pc = (priceMap[r.coll] || {})[r.day], pd = (priceMap[r.debt] || {})[r.day];
    r.priceColl = pc || null; r.priceDebt = pd || null;
    r.debtUsd = pc && pd ? +(Number(r.debtRaw) / 10 ** dec[r.debt] * pd).toFixed(4) : null;
    r.collUsd = pc ? +(Number(r.collRaw) / 10 ** dec[r.coll] * pc).toFixed(4) : null;
    r.bonusUsd = r.collUsd !== null && r.debtUsd !== null ? +(r.collUsd - r.debtUsd).toFixed(4) : null;
    const rec = recs[r.tx];
    const gasPOL = rec ? Number(BigInt(rec.gasUsed) * BigInt(rec.effectiveGasPrice || 0)) / 1e18 : null;
    r.gasPOL = gasPOL !== null ? +gasPOL.toFixed(6) : null;
    r.gasUsd = r.gasPOL !== null && polPrice[r.day] ? +(r.gasPOL * polPrice[r.day]).toFixed(4) : null;
    r.swapUsd = r.collUsd !== null ? +(r.collUsd * SWAP_FEE).toFixed(4) : null;
    r.extraCostUsd = +((r.gasUsd || 0) + (r.swapUsd || 0)).toFixed(4);
    r.netIfWonUsd = r.bonusUsd !== null ? +(r.bonusUsd - r.extraCostUsd).toFixed(4) : null;
  }
  fs.writeFileSync(OUT_ROWS, out.map(r => JSON.stringify(r)).join('\n') + '\n');
  // shadow ledger feed (exact 5-field schema, agent-5 spec for aave-guard #64)
  fs.writeFileSync(OUT_LEDGER, out.map(r => JSON.stringify({ day: r.day, detectableSec: r.detectableSec,
    takenSec: r.detectableSec, netIfWonUsd: r.netIfWonUsd, extraCostUsd: r.extraCostUsd })).join('\n') + '\n');
  // metrics
  const wilson = (p, n) => { if (!n) return null; const z = 1.96, ph = p / n, d = 1 + z * z / n;
    const c = (ph + z * z / (2 * n)) / d, hw = z * Math.sqrt(ph * (1 - ph) / n + z * z / (4 * n * n)) / d;
    return [+(100 * (c - hw)).toFixed(1), +(100 * (c + hw)).toFixed(1)]; };
  const subsets = { all: out, contig: out.filter(r => r.contig), fresh: out.filter(r => r.fresh),
    freshContig: out.filter(r => r.fresh && r.contig) };
  const stat = s => {
    const n = s.length;
    const cnt = s.filter(r => r.dwellBlocks >= 30).length;
    const val = s.filter(r => r.dwellBlocks >= 30).reduce((a, r) => a + (r.bonusUsd || 0), 0);
    const totVal = s.reduce((a, r) => a + (r.bonusUsd || 0), 0);
    return { n, countShareOver1min_pct: n ? +(100 * cnt / n).toFixed(1) : null, countShare_CI95: wilson(cnt, n),
      valueShareOver1min_pct: totVal > 0 ? +(100 * val / totVal).toFixed(1) : null,
      valueOver1min_bonusUsd: +val.toFixed(2), totalBonusUsd: +totVal.toFixed(2),
      netOver1minUsd: +s.filter(r => r.dwellBlocks >= 30).reduce((a, r) => a + (r.netIfWonUsd || 0), 0).toFixed(2) };
  };
  const byDay = {};
  for (const r of out) { (byDay[r.day] = byDay[r.day] || []).push(r); }
  const dayTable = Object.entries(byDay).sort().map(([d, s]) => ({ day: d, n: s.length, fresh: s.filter(x => x.fresh).length,
    countOver1min: s.filter(x => x.dwellBlocks >= 30).length,
    bonusUsd: +s.reduce((a, x) => a + x.bonusUsd, 0).toFixed(2),
    bonusOver1minUsd: +s.filter(x => x.dwellBlocks >= 30).reduce((a, x) => a + x.bonusUsd, 0).toFixed(2) }));
  // 0x10a1ddb3 slice audit
  const grind = out.filter(r => r.user === '0x10a1ddb397051d4cfa7dabe04c865b823008008e');
  const grindCensus = census.filter(e => e.user === '0x10a1ddb397051d4cfa7dabe04c865b823008008e');
  const metrics = { at: new Date().toISOString(), n: out.length,
    subsets: Object.fromEntries(Object.entries(subsets).map(([k, s]) => [k, stat(s)])),
    freshCount: out.filter(r => r.fresh).length, contigCount: out.filter(r => r.contig).length,
    byDay: dayTable,
    grindAudit: { user: '0x10a1ddb3', censusEvents: grindCensus.length, sampledRows: grind.length,
      sampledDwellBlocks: grind.map(r => r.dwellBlocks), sampledBonusUsd: grind.map(r => r.bonusUsd),
      sampleSpanBlocks: grind.length > 1 ? Math.max(...grind.map(r => r.block)) - Math.min(...grind.map(r => r.block)) : null },
    polPrice,
    oracleHunt: { provider: '0xa97684ead0e402dc232d5a977953df7ecbab3cdb (ADDRESSES_PROVIDER() of Pool, MEASURED)',
      getAddress_allIds_zero: true, getPriceOracle_result: '0xb023e699f5a33916ea823a16485e259257ca8bd1',
      thatOracle_prices_ok: ['USDC.e', 'USDC.n', 'DAI', 'WETH'], thatOracle_fails: ['wstETH reverts (census collateral)'] },
    labels: 'amounts MEASURED (r30a census events, joined per (tx,user,coll,debt)); HF dwell labels MEASURED (ph3 rows, unchanged); USD prices MY-ESTIMATE (llama daily; on-chain oracle unusable - see oracleHunt); POL gas price MY-ESTIMATE; swap floor MY-ESTIMATE (0.30% of collUsd, floor on real swap cost)',
    artifacts: ['download/ph9-rows58-value.jsonl', 'download/ph9-rows58-metrics.json', 'download/ph9-shadow-ledger-rows58.jsonl'] };
  fs.writeFileSync(OUT_METRICS, JSON.stringify(metrics, null, 1));
  console.log(JSON.stringify(metrics, null, 1));
}
main().catch(e => { console.error('FATAL', e); process.exit(1); });
