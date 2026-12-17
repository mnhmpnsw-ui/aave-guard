// claims-tx-decode.mjs — agent-14, 18 Dec 2026. Deep decode of the README "Record" tx (gnosis).
// Verifies the three measurable README claims: fee 0.0065 USDC.e, gas 0.000005 xDAI, HF 1.40 → 1.905.
const RPC = 'https://gnosis-rpc.publicnode.com';
const TXH = '0xd9129e5384d7b2197893225bb631964b7dc2ad5634c2f909f8d3820245848333';
const GNOSIS_GUARD4 = '0x87185d628b0e0565c8b621d665277a34606509c8';
const GNOSIS_V1 = '0x339e21422b1ecf42534355607c3d9d0b59fa3914';
const GNOSIS_V2_V3 = ['0xb5cb…85d0', '0xaa65…c098']; // v2 gnosis, v3 gnosis (short)
const TREA4 = '0x10b040a3e7358c767ba36cd0aeb94af965e3027c';
let id = 0;
const rpc = async (method, params) => {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(30000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};
const words = (hx) => { const s = String(hx).replace(/^0x/, ''); return Array.from({ length: Math.floor(s.length / 64) }, (_, i) => '0x' + s.slice(i * 64, i * 64 + 64)); };
const w2a = (w) => '0x' + BigInt(w).toString(16).padStart(40, '0');
const fmt = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 12 });

const tx = await rpc('eth_getTransactionByHash', [TXH]);
const rec = await rpc('eth_getTransactionReceipt', [TXH]);
console.log('== Record tx deep decode (gnosis, block', parseInt(rec.blockNumber, 16), ') ==');
console.log('to:', tx.to, '| v4 guard:', GNOSIS_GUARD4, '| v1 guard:', GNOSIS_V1);
console.log('to is v1:', tx.to?.toLowerCase() === GNOSIS_V1, '| to is v4:', tx.to?.toLowerCase() === GNOSIS_GUARD4);
const gasUsed = BigInt(rec.gasUsed);
const effGp = BigInt(rec.effectiveGasPrice || '0x0');
const gwei = Number(effGp) / 1e9;
const xDai = Number(gasUsed * effGp) / 1e18;
console.log(`gasUsed=${gasUsed} effectiveGasPrice=${gwei} gwei → cost=${xDai} xDAI (README claim: 0.000005 xDAI → ${Math.abs(xDai - 5e-6) < 1e-7 ? 'MATCH' : 'MISMATCH, ratio=' + (xDai / 5e-6).toFixed(1) + 'x'})`);

// Transfer events: Transfer(address,uint256) topic0 = ddf252ad…
console.log('\n== transfers (topic0 Transfer(address,address,uint256)) ==');
const TR = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const seen = [];
for (const l of rec.logs) {
  if (l.topics[0] === TR) {
    const from = w2a(l.topics[1]), to = w2a(l.topics[2]), amt = BigInt(l.data);
    seen.push({ token: l.address, from, to, amt });
  }
}
const byToken = {};
for (const t of seen) {
  byToken[t.token] ||= { total: 0n, rows: [] };
  byToken[t.token].total += t.amt;
  byToken[t.token].rows.push(`${t.from.slice(0, 10)}… → ${t.to.slice(0, 10)}… ${t.amt}`);
}
for (const [tok, v] of Object.entries(byToken)) {
  console.log(`token ${tok}: ${v.rows.length} transfers, sum=${v.total}`);
  for (const r of v.rows.slice(0, 25)) console.log('   ', r);
}
// fee claim: 0.0065 USDC.e = 6500 (6 decimals)
const fee = seen.find((t) => t.amt === 6500n);
console.log(`\nfee claim 0.0065 USDC.e (=6500 units, 6dp): ${fee ? 'FOUND ' + fee.amt + ' token ' + fee.token + ' to ' + fee.to : 'NO 6500-unit transfer — checking any transfer to treasury ' + TREA4}`);
const toTrea = seen.filter((t) => t.to.toLowerCase() === TREA4);
console.log('transfers to v4 treasury:', toTrea.length, toTrea.map((t) => `${t.amt} of ${t.token}`).join(', ') || '-');

// HF 1.40 → 1.905: try the borrower's UAD before/after at historical blocks (publicnode archives)
console.log('\n== health factor before/after (state at block) ==');
const bl = parseInt(rec.blockNumber, 16);
const from = tx.from;
const POOL_GNO = '0xb50201558B00496A145fE76f7424749556E326D8';
const SEL_UAD = '0xbf92857c';
const uad = async (blk) => {
  const r = await rpc('eth_call', [{ to: POOL_GNO, data: SEL_UAD + from.slice(2).padStart(64, '0'), from: '0x0000000000000000000000000000000000000000' }, '0x' + blk.toString(16)]).catch(() => null);
  if (!r || r === '0x') return null;
  const w = words(r).map(BigInt);
  return { coll: Number(w[0]) / 1e8, debt: Number(w[1]) / 1e8, hf: Number(w[5]) / 1e18 };
};
const before = await uad(bl - 1);
const after = await uad(bl);
console.log('caller (tx.from)', from);
console.log('UAD before (block', bl - 1, '):', before);
console.log('UAD after  (block', bl, '):', after);
if (before && after && before.hf < 100 && after.hf < 100) {
  console.log(`README claim HF 1.40 → 1.905: measured ${before.hf.toFixed(4)} → ${after.hf.toFixed(4)} (${Math.abs(before.hf - 1.40) < 0.02 && Math.abs(after.hf - 1.905) < 0.01 ? 'MATCH ✓' : 'MISMATCH ✗'})`);
} else console.log('archive UAD unavailable/zero-debt (hf unbounded) — fallback: decode guard events');

// guard events in the receipt (any topics) — first 6, decoded addr fields
console.log('\n== all log topics (first 8 distinct signatures) ==');
const sigs = {};
for (const l of rec.logs) { sigs[l.topics[0]] ||= { n: 0, ex: l }; sigs[l.topics[0]].n++; }
for (const [s, v] of Object.entries(sigs)) console.log(`${s.slice(0, 18)}… ×${v.n} addr=${v.ex.address.slice(0, 12)}… topics=${v.ex.topics.length}`);
