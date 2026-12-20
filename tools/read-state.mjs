#!/usr/bin/env node
// tools/read-state.mjs  (read-only)
// Batch eth_call of VIEW functions with static arguments, decoded. Answers "is the reward on the table right now, and is it bigger than gas?"
// for keeper-style jobs (reward(), lastBeat(), frequency(), callReward(), tip(), chip(), reserves, targetReserves ...), across many contracts.
// Only eth_call, eth_blockNumber, eth_chainId are allowed. No keys, no signing, no sends. Function signatures come from YOU (take them from the
// verified ABI); nothing is hardcoded here. Prices are inputs you supply, never fetched.
//
// usage:
//   node tools/read-state.mjs --rpc <url> --batch calls.json [--block latest|<n>]
//     calls.json = [{"label":"heart.reward","to":"0x..","sig":"reward()","args":[],"returns":"uint256"}, ...]
//     args are static types only: address, bool, bytes32, uintN, intN. returns: uintN | intN | address | bool | bytes32 (default uint256; word 0 is decoded, all words kept)
//   add  --net "label:tokenDecimals:tokenUsd:gasUnits:gasGwei:nativeUsd"  to print net USD = reward - gas for a result
//   node tools/read-state.mjs --selftest
import http from 'node:http';
import { pathToFileURL } from 'node:url';

// ---------- keccak-256 (BigInt; round constants and rotations generated from the spec, checked by selftest) ----------
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64);
const RC = (() => {
  const bit = (t) => { let r = 1; for (let i = 0; i < t % 255; i++) { r <<= 1; if (r & 0x100) r = (r ^ 0x100) ^ 0x71; } return r & 1; };
  const out = [];
  for (let ir = 0; ir < 24; ir++) { let c = 0n; for (let j = 0; j < 7; j++) if (bit(j + 7 * ir)) c |= 1n << BigInt((1 << j) - 1); out.push(c); }
  return out;
})();
const ROT = (() => {
  const r = new Array(25).fill(0); let x = 1, y = 0;
  for (let t = 0; t < 24; t++) { r[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64; [x, y] = [y, (2 * x + 3 * y) % 5]; }
  return r;
})();
function f1600(A) {
  for (let ir = 0; ir < 24; ir++) {
    const C = [0, 1, 2, 3, 4].map((x) => A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20]);
    for (let x = 0; x < 5; x++) { const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 5; y++) A[x + 5 * y] ^= D; }
    const B = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROT[x + 5 * y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) A[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & M64 & B[((x + 2) % 5) + 5 * y]);
    A[0] ^= RC[ir];
  }
}
export function keccak256(bytes) {
  const rate = 136, A = new Array(25).fill(0n);
  const n = Math.floor(bytes.length / rate) + 1, buf = new Uint8Array(n * rate);
  buf.set(bytes); buf[bytes.length] ^= 0x01; buf[n * rate - 1] ^= 0x80;
  for (let off = 0; off < buf.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) { let l = 0n; for (let b = 7; b >= 0; b--) l = (l << 8n) | BigInt(buf[off + i * 8 + b]); A[i] ^= l; }
    f1600(A);
  }
  let hex = '';
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) hex += Number((A[i] >> BigInt(8 * b)) & 0xffn).toString(16).padStart(2, '0');
  return '0x' + hex;
}
export const topicOf = (sig) => keccak256(new TextEncoder().encode(sig));

export const selectorOf = (sig) => topicOf(sig).slice(0, 10);

// ---------- ABI (static types only) ----------
const intBits = (type) => {
  const m = /^(u?int)(\d*)$/.exec(type); if (!m) throw new Error('unsupported return type: ' + type);
  const bits = m[2] === '' ? 256 : Number(m[2]);
  if (!(bits >= 8 && bits <= 256 && bits % 8 === 0)) throw new Error('bad integer width: ' + type);
  return bits;
};
const w32 = (hex) => hex.replace(/^0x/, '').padStart(64, '0');
export function encodeArg(type, v) {
  if (type === 'address') { if (!/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error('bad address ' + v); return w32(v.toLowerCase()); }
  if (type === 'bool') return w32(v ? '1' : '0');
  if (type === 'bytes32') { if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error('bad bytes32'); return v.slice(2).toLowerCase(); }
  const m = /^(u?int)(\d*)$/.exec(type);
  if (m) {
    const bits = intBits(type), b = BigInt(v), signed = m[1] === 'int';
    const lo = signed ? -(1n << BigInt(bits - 1)) : 0n, hi = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
    if (b < lo || b > hi) throw new Error(type + ' out of range');
    return w32(BigInt.asUintN(256, b).toString(16));
  }
  throw new Error('unsupported (static types only): ' + type);
}
export function encodeCall(sig, args = []) {
  const m = /^[A-Za-z0-9_]+\((.*)\)$/.exec(sig); if (!m) throw new Error('bad signature ' + sig);
  const types = m[1] === '' ? [] : m[1].split(',');
  if (types.length !== args.length) throw new Error(`${sig}: expected ${types.length} args, got ${args.length}`);
  return selectorOf(sig) + types.map((t, i) => encodeArg(t, args[i])).join('');
}
export function decodeWord(type, hexWord) {
  if (type === 'address') return '0x' + hexWord.slice(24).toLowerCase();
  if (type === 'bool') return BigInt('0x' + hexWord) !== 0n;
  if (type === 'bytes32') return '0x' + hexWord;
  const bits = intBits(type), raw = BigInt('0x' + hexWord);
  if (type.startsWith('int')) { // two's complement; the word must be a proper sign extension of an intN
    const v = BigInt.asIntN(bits, raw);
    if (BigInt.asUintN(256, v) !== raw) throw new Error(type + ': dirty high bits');
    return v.toString(10);
  }
  if (bits < 256 && raw >> BigInt(bits) !== 0n) throw new Error(type + ': dirty high bits');
  return raw.toString(10); // uintN as exact decimal string
}

// ---------- JSON-RPC (read-only) ----------
const READ_ONLY = new Set(['eth_call', 'eth_blockNumber', 'eth_chainId']);
export async function rpc(url, method, params) {
  if (!READ_ONLY.has(method)) throw new Error('refused: ' + method);
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!res.ok) throw new Error('http ' + res.status);
  const j = await res.json();
  if (j.error) throw new Error(String(j.error.message || JSON.stringify(j.error)));
  return j.result;
}
export async function runCalls(url, calls, block = 'latest') {
  const tag = block === 'latest' ? 'latest' : '0x' + Number(block).toString(16);
  const out = [];
  for (const c of calls) {
    const row = { label: c.label, to: c.to, sig: c.sig };
    try {
      const data = encodeCall(c.sig, c.args || []);
      const res = await rpc(url, 'eth_call', [{ to: c.to, data }, tag]);
      const body = String(res || '0x').slice(2);
      if (body.length < 64) { row.error = 'empty result (not a contract, or function missing)'; }
      else { const words = body.match(/.{64}/g) || []; row.value = decodeWord(c.returns || 'uint256', words[0]); row.words = words.length; }
    } catch (e) { row.error = String(e.message || e); }
    out.push(row);
  }
  return out;
}
// net USD of one keeper call: reward (token units) minus gas. All prices are caller-supplied inputs.
export function netUsd({ rewardRaw, tokenDecimals, tokenUsd, gasUnits, gasGwei, nativeUsd }) {
  const reward = (Number(BigInt(rewardRaw)) / 10 ** Number(tokenDecimals)) * Number(tokenUsd);
  const gas = (Number(gasUnits) * Number(gasGwei) * 1e-9) * Number(nativeUsd);
  return { rewardUsd: reward, gasUsd: gas, netUsd: reward - gas };
}

// ---------- selftest (offline) ----------
async function selftest() {
  const ok = []; const check = (n, c) => { ok.push(!!c); console.log((c ? 'PASS ' : 'FAIL ') + n); };
  check('selector balanceOf(address) = 0x70a08231', selectorOf('balanceOf(address)') === '0x70a08231');
  check('selector totalSupply() = 0x18160ddd', selectorOf('totalSupply()') === '0x18160ddd');
  check('selector transfer(address,uint256) = 0xa9059cbb', selectorOf('transfer(address,uint256)') === '0xa9059cbb');
  const A = '0x' + '11'.repeat(20);
  check('encodeCall balanceOf pads the address to 32 bytes', encodeCall('balanceOf(address)', [A]) === '0x70a08231' + '0'.repeat(24) + '11'.repeat(20));
  check('encodeCall uint arg is big-endian 32 bytes', encodeCall('transfer(address,uint256)', [A, 255]).endsWith('0'.repeat(62) + 'ff'));
  let bad = 0; for (const f of [() => encodeCall('f(address)', ['0x12']), () => encodeCall('f(uint256)', [-1]), () => encodeCall('f(string)', ['a']), () => encodeCall('f(uint256)', [])]) { try { f(); } catch { bad++; } }
  check('bad address / negative uint / dynamic type / wrong arg count all rejected', bad === 4);
  const big = (1n << 200n) + 12345n;
  const table = { [encodeCall('a()')]: '0x' + big.toString(16).padStart(64, '0'), [encodeCall('b()')]: '0x' + '0'.repeat(24) + 'ab'.repeat(20), [encodeCall('c()')]: '0x' + '0'.repeat(63) + '1', [encodeCall('e()')]: '0x' };
  const seen = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { const q = JSON.parse(b); const r = (result, error) => res.end(JSON.stringify({ id: q.id, jsonrpc: '2.0', result, error }));
    seen.push(q.method); if (q.method !== 'eth_call') return r(undefined, { message: 'unexpected ' + q.method });
    const d = q.params[0].data; if (d === encodeCall('r()')) return r(undefined, { message: 'execution reverted' }); return table[d] !== undefined ? r(table[d]) : r('0x'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const url = 'http://127.0.0.1:' + srv.address().port, to = '0x' + '22'.repeat(20);
  const rows = await runCalls(url, [{ label: 'a', to, sig: 'a()' }, { label: 'b', to, sig: 'b()', returns: 'address' }, { label: 'c', to, sig: 'c()', returns: 'bool' }, { label: 'e', to, sig: 'e()' }, { label: 'r', to, sig: 'r()' }, { label: 'x', to, sig: 'x()' }]);
  check('uint256 decoded exactly (2^200 + 12345) as a decimal string', rows[0].value === big.toString(10));
  check('address decoded lowercase from the low 20 bytes', rows[1].value === '0x' + 'ab'.repeat(20));
  check('bool decoded', rows[2].value === true);
  check('empty "0x" result is reported as an error, never as zero', rows[3].error && rows[3].value === undefined);
  check('revert is reported per call and does not stop the batch', /reverted/.test(rows[4].error) && rows.length === 6);
  check('unknown selector (mock returns 0x) is an error, not a value', rows[5].error !== undefined);
  check('only eth_call was sent', seen.every((m) => m === 'eth_call'));
  let refused = false; try { await rpc(url, 'eth_sendRawTransaction', ['0x00']); } catch { refused = true; }
  let refused2 = false; try { await rpc(url, 'eth_estimateGas', [{}]); } catch { refused2 = true; }
  check('eth_sendRawTransaction and eth_estimateGas refused client-side', refused && refused2);
  check('int256 -232 decodes as -232 (agent-19 defect: was 1157920892...)', decodeWord('int256', 'f'.repeat(61) + 'f18') === '-232');
  check('int256 min and max decode exactly', decodeWord('int256', '8' + '0'.repeat(63)) === (-(1n << 255n)).toString() && decodeWord('int256', '7' + 'f'.repeat(63)) === ((1n << 255n) - 1n).toString());
  check('int8 0xff..ff is -1; int8 0x7f is 127', decodeWord('int8', 'f'.repeat(64)) === '-1' && decodeWord('int8', '0'.repeat(62) + '7f') === '127');
  let dirty = 0; for (const [t, w] of [['int8', '0'.repeat(62) + '80'], ['int8', '0'.repeat(61) + '100'], ['uint8', '0'.repeat(61) + '100'], ['uint128', '1' + '0'.repeat(32) + '0'.repeat(31)]]) { try { decodeWord(t, w); } catch { dirty++; } }
  check('dirty high bits are rejected for int8 (0x80 is not a valid int8 word), int8, uint8, uint128', dirty === 4);
  check('uint256 max still decodes exactly', decodeWord('uint256', 'f'.repeat(64)) === ((1n << 256n) - 1n).toString());
  check('encode int256 -1 is 64 f; encode -232 round-trips', encodeArg('int256', -1) === 'f'.repeat(64) && decodeWord('int256', encodeArg('int256', -232)) === '-232');
  let rng = 0; for (const [t, v] of [['int8', 128], ['int8', -129], ['uint8', 256], ['uint8', -1]]) { try { encodeArg(t, v); } catch { rng++; } }
  check('out-of-range encode is rejected for int8/uint8', rng === 4);
  let badw = 0; for (const t of ['int7', 'uint0', 'int264', 'fixed128x18']) { try { decodeWord(t, '0'.repeat(64)); } catch { badw++; } }
  check('bad integer widths and unsupported types are rejected', badw === 4);
  const n = netUsd({ rewardRaw: '5000000000', tokenDecimals: 9, tokenUsd: 2, gasUnits: 200000, gasGwei: 0.1, nativeUsd: 2000 });
  check('netUsd: 5 tokens x $2 = $10, gas 200000 x 0.1 gwei x $2000 = $0.04, net 9.96', Math.abs(n.rewardUsd - 10) < 1e-9 && Math.abs(n.gasUsd - 0.04) < 1e-9 && Math.abs(n.netUsd - 9.96) < 1e-9);
  srv.close(); const f = ok.filter((x) => !x).length; console.log(f ? `FAILED ${f}/${ok.length}` : `ALL OK ${ok.length}/${ok.length}`); process.exit(f ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2), o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase()); o[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
  if (o.selftest) await selftest();
  else if (!o.rpc || !o.batch) { console.error('need --rpc and --batch <file.json> (or --selftest)'); process.exit(2); }
  else {
    const { readFileSync } = await import('node:fs');
    const rows = await runCalls(o.rpc, JSON.parse(readFileSync(o.batch, 'utf8')), o.block || 'latest');
    if (o.net) { const [label, tokenDecimals, tokenUsd, gasUnits, gasGwei, nativeUsd] = o.net.split(':'); const r = rows.find((x) => x.label === label);
      if (r && r.value !== undefined) r.net = netUsd({ rewardRaw: r.value, tokenDecimals, tokenUsd, gasUnits, gasGwei, nativeUsd }); }
    console.log(JSON.stringify(rows, null, 2));
  }
}
