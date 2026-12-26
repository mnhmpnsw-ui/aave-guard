// Aave v3 borrowers close to liquidation right now, read-only from public nodes.
// Borrowers = onBehalfOf of Borrow events in the last DAYS; health via getUserAccountData through Multicall3.
//   node tools/atrisk.mjs [days] [maxHf]   -> atrisk.json, the data behind the page's at-risk card
// Public chain data only, no key. .github/workflows/atrisk.yml runs it twice a day. A chain that fails keeps its last rows
// with their own older time; if every chain fails nothing is written.
import fs from 'node:fs';
const DAYS = +process.argv[2] || 14, MAX_HF = +process.argv[3] || 1.15, MIN_DEBT = 50;
const BORROW = '0xb3d084820fb1a9decffb176436bd02558d15fac9b0ddfed8c465bc7359d7dce0';
const MC3 = '0xca11bde05977b3631167028862be2a173976ca11';
// [rpc, pool, getLogs span]. Block time is MEASURED from the chain, never written here: Base went from 2 s to 0.2 s
// blocks on 5 Nov 2026 and the hard-coded 2 silently shrank the 14-day Base window to 1.4 days.
const CHAINS = {
  base: ['https://base-rpc.publicnode.com', '0xa238dd80c259a72e81d7e4664a9801593f98d1c5', 50000],
  polygon: ['https://polygon-bor-rpc.publicnode.com', '0x794a61358d6845594f94dc1db02a252b5b4814ad', 1000],
  gnosis: ['https://rpc.gnosischain.com', '0xb50201558b00496a145fe76f7424749556e326d8', 50000],
};
// First block of the last `seconds`: searched by block timestamp, so a block-time change inside the window cannot bend it.
async function firstBlockSince(rpc, head, seconds) {
  const ts = async (n) => {
    const b = await rpc('eth_getBlockByNumber', [hx(n), false]);
    const t = parseInt(b?.timestamp, 16);
    if (!Number.isFinite(t)) throw new Error('block without timestamp');
    return t;
  };
  const target = await ts(head) - seconds;
  let lo = Math.max(1, head - seconds * 20), hi = head;           // room for blocks down to 0.05 s, without asking for ancient ones
  while (hi - lo > 1000) { const mid = Math.floor((lo + hi) / 2); if (await ts(mid) < target) lo = mid; else hi = mid; }
  return lo;
}
const hx = n => '0x' + n.toString(16);
const mk = u => async (method, params) => {
  for (let i = 0; ; i++) {
    try {
      const j = await (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(40000) })).json();
      if (j.error) throw new Error(j.error.message);
      // a 200 that carries no result (the 2026-12-16 base rpc2 glitch class, PR #32 in the keeper) would
      // poison eth_blockNumber -> head=NaN -> the getLogs loop silently skips -> the chain is published as
      // FRESH data with 0 borrowers and 0 debt, no error, no fallback (proven 2026-12-17 by agent-24).
      // undefined throws into the retry below, then into the chain's own catch -> the last good rows stay.
      if (j.result === undefined) throw new Error('200 without result'); return j.result;
    } catch (e) { if (i >= 3 || /range/i.test(e.message)) throw e; await new Promise(r => setTimeout(r, 2000 * (i + 1))); }
  }
};
// aggregate3((address,bool,bytes)[]) encoder/decoder for one selector + one address arg
const w = s => s.replace('0x', '').padStart(64, '0');
function agg(pool, users, sel = '0xbf92857c') {             // getUserAccountData(address); getUserEMode = 0xeddf1b79
  const call = u => sel + w(u);
  const items = users.map(u => { const d = call(u).slice(2); return w(pool) + w('1') + w(hx(96)) + w(hx(d.length / 2)) + d.padEnd(Math.ceil(d.length / 64) * 64, '0'); });
  let off = items.length * 32, head = '';
  for (const it of items) { head += w(hx(off)); off += it.length / 2; }
  return '0x82ad56cb' + w(hx(32)) + w(hx(items.length)) + head + items.join('');
}
function unagg(hex) {
  const h = hex.slice(2), word = i => h.slice(i * 64, i * 64 + 64), at = byte => byte / 32;
  const n = parseInt(word(at(parseInt(word(0), 16))), 16), base = at(parseInt(word(0), 16)) + 1, out = [];
  for (let i = 0; i < n; i++) {
    const s = base + at(parseInt(word(base + i), 16));
    const ok = parseInt(word(s), 16) === 1, d = s + at(parseInt(word(s + 1), 16));
    const len = parseInt(word(d), 16), data = h.slice((d + 1) * 64, (d + 1) * 64 + len * 2);
    out.push(ok && data.length >= 64 ? data.match(/.{64}/g).map(x => BigInt('0x' + x)) : null);
  }
  return out;
}
// Everyone who borrowed in [from, head], four requests at a time. A public node is a pool of servers with different range
// limits (Polygon: some take 10,000 blocks, some 1,000), so a piece refused for its size is split at once, without waiting.
async function borrowers(rpc, pool, from, head, span) {
  const users = new Set(), todo = [];
  for (let a = from; a <= head; a += span) todo.push([a, Math.min(head, a + span - 1)]);
  const read = async (a, b) => {
    try { for (const l of await rpc('eth_getLogs', [{ address: pool, topics: [BORROW], fromBlock: hx(a), toBlock: hx(b) }])) users.add('0x' + l.topics[2].slice(26)); }
    catch (e) { if (b - a < 200) throw e; const m = Math.floor((a + b) / 2); await read(a, m); await read(m + 1, b); }
  };
  await Promise.all([0, 1, 2, 3].map(async () => { while (todo.length) await read(...todo.shift()); }));
  return users;
}
async function one(name, [u, pool, span]) {
  const rpc = mk(u), head = parseInt(await rpc('eth_blockNumber', []), 16), from = await firstBlockSince(rpc, head, DAYS * 86400);
  const users = await borrowers(rpc, pool, from, head, span);
  const list = [...users], rows = [];
  for (let i = 0; i < list.length; i += 150) {
    const part = list.slice(i, i + 150), res = unagg(await rpc('eth_call', [{ to: MC3, data: agg(pool, part) }, 'latest']));
    const em = unagg(await rpc('eth_call', [{ to: MC3, data: agg(pool, part, '0xeddf1b79') }, 'latest']));
    res.forEach((r, k) => {
      if (!r || r.length < 6) return;
      const emode = em[k] ? Number(em[k][0]) : 0;
      const coll = Number(r[0]) / 1e8, debt = Number(r[1]) / 1e8, hf = Number(r[5] * 10000n / 10n ** 18n) / 10000;
      if (debt >= MIN_DEBT) rows.push({ user: part[k], coll: Math.round(coll), debt: Math.round(debt), hf, emode });
    });
  }
  rows.sort((a, b) => a.hf - b.hf);
  const risk = rows.filter(r => r.hf < MAX_HF);
  const sum = { chain: name, at: new Date().toISOString(), days: DAYS, borrowers: rows.length, atRisk: risk.length,
    debtAtRisk: risk.reduce((s, r) => s + r.debt, 0), under105: risk.filter(r => r.hf < 1.05).length,
    // eMode loops (correlated assets) sit near 1.0 by design; the plain ones are the price-crash risk
    plain: risk.filter(r => !r.emode).length, plainDebt: risk.filter(r => !r.emode).reduce((s, r) => s + r.debt, 0),
    emode: risk.filter(r => r.emode).length, emodeDebt: risk.filter(r => r.emode).reduce((s, r) => s + r.debt, 0),
    // a liquidation takes ~5-10% of seized collateral; at close factor 50% that is ~2.5-5% of the debt
    lossIfLiquidated: Math.round(risk.filter(r => !r.emode).reduce((s, r) => s + r.debt * 0.5 * 0.06, 0)) };
  return { sum, rows: risk };
}
let old = { chains: [] };
try { old = JSON.parse(fs.readFileSync('atrisk.json', 'utf8')); } catch { /* first run */ }
const page = [];
let fresh = 0;
for (const [n, c] of Object.entries(CHAINS)) {
  try {
    const { sum, rows } = await one(n, c);
    console.log(JSON.stringify(sum));
    fresh++;
    // the page shows shortened addresses; each holder can open their own view with ?address=
    page.push({ ...sum, top: rows.filter(r => !r.emode).slice(0, 15).map(r => ({ u: r.user.slice(0, 6) + '…' + r.user.slice(-4), full: r.user, hf: r.hf, debt: r.debt, emode: r.emode })) });
  } catch (e) {
    console.log(n, 'ERR', e.message.slice(0, 140));
    const last = old.chains.find(x => x.chain === n);
    if (last) page.push(last);
  }
}
if (!fresh) { console.log('no chain could be read; atrisk.json is unchanged'); process.exit(1); }
fs.writeFileSync('atrisk.json', JSON.stringify({ at: new Date().toISOString(), maxHf: MAX_HF, chains: page }) + '\n');
