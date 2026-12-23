#!/usr/bin/env node
// Yield floor collector: what a deposit in an ERC-4626 vault actually earned, hour by hour, from share price.
// Read-only: eth_call and block headers only. No keys. Writes shadow-ledger records (JSONL).
import fs from 'node:fs';
const CONVERT = '0x07a2d13a';                                   // convertToAssets(uint256)
const SHARES = (10n ** 18n).toString(16).padStart(64, '0');     // one share of an 18-decimals vault
const hex = (n) => '0x' + n.toString(16);

export async function collect(rpc, { vault, usd, hours = 24, blocksPerHour = 1800, chain = 'base' }) {
  const head = Number(BigInt(await rpc('eth_blockNumber', [])));
  const price = async (b) => {
    const r = await rpc('eth_call', [{ to: vault, data: CONVERT + SHARES }, hex(b)]);
    if (!r || r === '0x') throw new Error(`no answer at block ${b}: wrong address or no history`);
    return BigInt(r);
  };
  const out = [];
  for (let i = hours - 1; i >= 0; i--) {
    const end = head - i * blocksPerHour, a = await price(end - blocksPerHour), b = await price(end);
    if (b < a) throw new Error(`share price FELL between blocks ${end - blocksPerHour} and ${end}: stop and look`);
    const ts = Number(BigInt((await rpc('eth_getBlockByNumber', [hex(end), false])).timestamp));
    const gross = usd * (Number((b - a) * 10n ** 18n / a) / 1e18);
    out.push({ stream: 'yield-floor', chain, id: `${vault.toLowerCase()}-${end}`, ts: new Date(ts * 1000).toISOString(),
      gross_usd: gross, gas_used: 1, native_usd: 1, base_gas_gwei: 0 });   // holding costs no gas; entry and exit are one-off
  }
  return out;
}

async function selftest() {
  const fake = (fall) => async (m, p) => {
    if (m === 'eth_blockNumber') return hex(100000);
    if (m === 'eth_getBlockByNumber') return { timestamp: hex(1797000000 + Number(BigInt(p[0])) * 2) };
    const b = BigInt(p[1]); return hex(fall && b > 99000n ? 900000n : 1000000n + b / 1800n);
  };
  const rows = await collect(fake(false), { vault: '0xAbC', usd: 1000 });
  if (rows.length !== 24 || !(rows[0].gross_usd > 0) || new Set(rows.map((r) => r.id)).size !== 24) throw new Error('rows');
  if (!(rows[0].ts < rows[23].ts)) throw new Error('order');
  if (Math.abs(rows[23].gross_usd - 1000 / 1000054) > 1e-6) throw new Error(`amount ${rows[23].gross_usd}`);
  let threw = false; try { await collect(fake(true), { vault: '0xAbC', usd: 1000 }); } catch { threw = true; }
  if (!threw) throw new Error('a falling share price must stop the run');
  console.log('selftest: ok');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2), opt = (n, d) => { const i = a.indexOf(n); return i < 0 ? d : a[i + 1]; };
  if (a.includes('--selftest')) await selftest();
  else if (opt('--rpc') && opt('--vault') && opt('--usd')) {
    let id = 0;
    const rpc = async (method, params) => {
      const j = await (await fetch(opt('--rpc'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(30000) })).json();
      if (j.error) throw new Error(`${method}: ${j.error.message}`); return j.result;
    };
    const rows = await collect(rpc, { vault: opt('--vault'), usd: Number(opt('--usd')), hours: Number(opt('--hours', 24)) });
    fs.writeFileSync(opt('--out', 'opps.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    console.log(`earned in ${rows.length} h: ${rows.reduce((s, r) => s + r.gross_usd, 0).toFixed(6)} USD on ${opt('--usd')} USD`);
  } else console.error('usage: --selftest | --rpc URL --vault 0x… --usd 39 [--hours 24] [--out opps.jsonl]');
}
