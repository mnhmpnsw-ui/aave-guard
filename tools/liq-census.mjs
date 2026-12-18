#!/usr/bin/env node
// liq-census.mjs — READ-ONLY. Which accounts on an Aave v3 pool (or fork) are liquidatable RIGHT NOW, how long have they
// been so, and is there any money in it? A position that stays liquidatable for days has no competition by definition;
// but it may also be underwater (collateral < debt) or dust, so the tool separates those.
//
//   node liq-census.mjs --rpc URL --pool 0xPool [--days 30] [--block-time 2] [--min-debt-usd 50] [--bonus 0.05]
//                       [--max-users 3000] [--max-back 200000] [--out census.csv]
//   node liq-census.mjs --selftest
//
// Borrowers = onBehalfOf of Borrow events in the last --days (a LIMIT: debt opened earlier without a new Borrow event is
// invisible; widen --days). Health via getUserAccountData at 'latest'. For each account with HF < 1 and debt >= min:
//   ratio = collateralUsd / debtUsd   (< 1 means UNDERWATER: bad debt, nobody can profit)
//   bonusEstUsd = min(debt*closeFactor, collateral/(1+bonus)) * bonus   (assumption: --bonus, close factor 0.5; an ESTIMATE)
//   dwell = blocks since the account became liquidatable (exponential back-off + binary search, archive node needed).
// Output separates: liquidatable & solvent & worth > 0 (the opportunity), underwater, and dust.
import { writeFileSync } from 'node:fs';
import http from 'node:http';

const TOPIC_BORROW = '0xb3d084820fb1a9decffb176436bd02558d15fac9b0ddfed8c465bc7359d7dce0';
const SEL_ACCOUNT = '0xbf92857c';
const ONE = 10n ** 18n;
const pad = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const addrOf = (w) => '0x' + w.slice(-40).toLowerCase();

export function makeRpc(url) {
  let id = 0;
  return async (method, params = []) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const j = await r.json();
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    if (j.result === undefined) throw new Error(`${method}: 200 response without result`);   // never treat a glitch as "nothing"
    return j.result;
  };
}

export async function account(rpc, pool, user, tag) {
  const out = (await rpc('eth_call', [{ to: pool, data: SEL_ACCOUNT + pad(user) }, tag])).replace(/^0x/, '');
  if (out.length < 64 * 6) throw new Error('short getUserAccountData result');
  const w = (i) => BigInt('0x' + out.slice(64 * i, 64 * i + 64));
  return { collUsd: Number(w(0)) / 1e8, debtUsd: Number(w(1)) / 1e8, hf: w(5) };
}

// blocks since the account became liquidatable, counted back from `head` (account liquidatable at head)
export async function dwellFrom(rpc, pool, user, head, maxBack) {
  let step = 1, lo = head, hi = null;
  while (step <= maxBack) {
    const b = head - step;
    if ((await account(rpc, pool, user, '0x' + b.toString(16))).hf >= ONE) { hi = b; break; }
    lo = b; step *= 2;
  }
  if (hi === null) return { blocks: maxBack, capped: true };
  while (lo - hi > 1) { const mid = Math.floor((lo + hi) / 2); if ((await account(rpc, pool, user, '0x' + mid.toString(16))).hf < ONE) lo = mid; else hi = mid; }
  return { blocks: head - lo + 1, capped: false };
}

export function classify(a, opt) {
  const ratio = a.debtUsd > 0 ? a.collUsd / a.debtUsd : Infinity;
  const bonusEstUsd = Math.min(a.debtUsd * 0.5, a.collUsd / (1 + opt.bonus)) * opt.bonus;
  const kind = ratio < 1 ? 'underwater' : bonusEstUsd < opt.minBonusUsd ? 'dust' : 'opportunity';
  return { ratio, bonusEstUsd, kind };
}

export async function run(opt, rpc) {
  const pool = opt.pool.toLowerCase();
  const head = Number(BigInt(await rpc('eth_blockNumber', [])));
  const from = head - Math.round(opt.days * 86400 / opt.blockTime);
  const users = new Set();
  for (let b = from; b <= head; b += opt.chunk)
    for (const l of await rpc('eth_getLogs', [{ address: pool, topics: [TOPIC_BORROW], fromBlock: '0x' + b.toString(16), toBlock: '0x' + Math.min(head, b + opt.chunk - 1).toString(16) }])) users.add(addrOf(l.topics[2]));
  let list = [...users]; const total = list.length;
  if (list.length > opt.maxUsers) list = list.slice(0, opt.maxUsers);
  const rows = []; let failed = 0, healthy = 0, nearOne = 0, belowMin = 0;
  for (const u of list) {
    try {
      const a = await account(rpc, pool, u, 'latest');
      if (a.debtUsd < opt.minDebtUsd) { belowMin++; continue; }
      if (a.hf >= ONE) { healthy++; if (a.hf < ONE * 105n / 100n) nearOne++; continue; }
      const d = await dwellFrom(rpc, pool, u, head, opt.maxBack);
      rows.push({ user: u, ...a, hf: Number(a.hf) / 1e18, ...classify(a, opt), dwellBlocks: d.blocks, dwellCapped: d.capped, dwellHours: +(d.blocks * opt.blockTime / 3600).toFixed(2) });
    } catch { failed++; }
  }
  const by = (k) => rows.filter((r) => r.kind === k);
  const sum = (a, f) => +a.reduce((s, r) => s + f(r), 0).toFixed(2);
  const opp = by('opportunity');
  return {
    summary: {
      pool, head, windowDays: opt.days, borrowersFound: total, checked: list.length, failedReads: failed, healthy, healthyWithin5pctOfLiquidation: nearOne, belowMinDebt: belowMin,
      liquidatableNow: rows.length,
      opportunity: { n: opp.length, debtUsd: sum(opp, (r) => r.debtUsd), bonusEstUsd: sum(opp, (r) => r.bonusEstUsd), overOneHour: opp.filter((r) => r.dwellHours > 1).length, overOneDay: opp.filter((r) => r.dwellHours > 24).length },
      underwater: { n: by('underwater').length, debtUsd: sum(by('underwater'), (r) => r.debtUsd) },
      dust: { n: by('dust').length },
      assumptions: { bonus: opt.bonus, closeFactor: 0.5, minBonusUsd: opt.minBonusUsd, minDebtUsd: opt.minDebtUsd },
    }, rows,
  };
}

async function selftest() {
  const A = (n) => '0x' + n.toString(16).padStart(40, '0');
  const POOL = A(0xaa), U = { open: A(0x11), healthy: A(0x22), under: A(0x33), dust: A(0x44) };
  const HEAD = 100000, since = { [U.open]: 99000, [U.under]: 99500, [U.dust]: 99900 };
  // coll/debt in 1e8 USD: open 1500/1000, healthy 3000/1000, under 800/1000, dust 50/40 (debt below min filtered by value? debt 60 >= min 50)
  const data = { [U.open]: [1500, 1000], [U.healthy]: [3000, 1000], [U.under]: [800, 1000], [U.dust]: [62, 60] };
  const hf = (u, b) => (u === U.healthy ? 3n * ONE : b >= since[u] ? ONE * 9n / 10n : ONE * 12n / 10n);
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const q = JSON.parse(b); let result;
      if (q.method === 'eth_blockNumber') result = '0x' + HEAD.toString(16);
      else if (q.method === 'eth_getLogs') result = Object.values(U).map((u) => ({ topics: [TOPIC_BORROW, '0x' + pad(A(1)), '0x' + pad(u)] }));
      else if (q.method === 'eth_call') {
        const u = '0x' + q.params[0].data.slice(-40); const blk = q.params[1] === 'latest' ? HEAD : parseInt(q.params[1], 16);
        const [c, d] = data[u]; const w = (v) => BigInt(v).toString(16).padStart(64, '0');
        result = '0x' + w(BigInt(c) * 10n ** 8n) + w(BigInt(d) * 10n ** 8n) + w(0) + w(0) + w(0) + hf(u, blk).toString(16).padStart(64, '0');
      }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result }));
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const { summary, rows } = await run({ pool: POOL, days: 1, blockTime: 2, chunk: 100000, minDebtUsd: 50, minBonusUsd: 2, bonus: 0.05, maxUsers: 100, maxBack: 200000 }, makeRpc(`http://127.0.0.1:${srv.address().port}`));
  srv.close();
  const bad = []; const r = Object.fromEntries(rows.map((x) => [x.user, x]));
  if (summary.liquidatableNow !== 3 || summary.healthy !== 1) bad.push('counts');
  if (r[U.open]?.kind !== 'opportunity' || r[U.open].dwellBlocks !== 1001) bad.push(`open ${r[U.open]?.kind} ${r[U.open]?.dwellBlocks}`);   // liquidatable at blocks 99000..100000
  if (r[U.under]?.kind !== 'underwater' || r[U.under].dwellBlocks !== 501) bad.push('under');
  if (r[U.dust]?.kind !== 'dust' || r[U.dust].dwellBlocks !== 101) bad.push(`dust ${r[U.dust]?.kind} ${r[U.dust]?.dwellBlocks}`);
  if (Math.abs(r[U.open].bonusEstUsd - 25) > 1e-9) bad.push(`bonusEst ${r[U.open].bonusEstUsd}`);      // min(500, 1428.57) * 0.05
  if (summary.opportunity.n !== 1 || summary.underwater.n !== 1 || summary.dust.n !== 1) bad.push('summary');
  console.log(bad.length ? 'SELFTEST FAIL: ' + bad.join('; ') : 'SELFTEST PASS (census + dwell + opportunity/underwater/dust split)');
  if (!bad.length) console.log(JSON.stringify(summary));
  process.exit(bad.length ? 1 : 0);
}

if (process.argv[1] && process.argv[1].endsWith('liq-census.mjs')) {
  const f = {}; const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2); f[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
  if (f.selftest) await selftest();
  else {
    for (const k of ['rpc', 'pool']) if (!f[k]) { console.error(`missing --${k} (see header)`); process.exit(2); }
    const { summary, rows } = await run({ pool: f.pool, days: +(f.days ?? 30), blockTime: +(f['block-time'] ?? 2), chunk: +(f.chunk ?? 2000), minDebtUsd: +(f['min-debt-usd'] ?? 50), minBonusUsd: +(f['min-bonus-usd'] ?? 1), bonus: +(f.bonus ?? 0.05), maxUsers: +(f['max-users'] ?? 3000), maxBack: +(f['max-back'] ?? 200000) }, makeRpc(f.rpc));
    console.log(JSON.stringify(summary, null, 1));
    if (f.out) writeFileSync(String(f.out), 'user,hf,debtUsd,collUsd,ratio,kind,bonusEstUsd,dwellBlocks,dwellHours,dwellCapped\n' + rows.map((r) => [r.user, r.hf, r.debtUsd, r.collUsd, r.ratio, r.kind, r.bonusEstUsd, r.dwellBlocks, r.dwellHours, r.dwellCapped].join(',')).join('\n') + '\n');
  }
}
