#!/usr/bin/env node
// Known-answer tests for the keeper's two P0 bugs. Zero dependencies, offline, written from the specs:
// keccak256 (FIPS 202 permutation, Keccak padding), secp256k1 address derivation, and the ABI encoding of protect().
const M = (1n << 64n) - 1n, rotl = (x, n) => ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M;
const RC = [0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n];
const ROT = [1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44];
const PI = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1];
function f(s) {
  for (let r = 0; r < 24; r++) {
    const c = []; for (let i = 0; i < 5; i++) c[i] = s[i] ^ s[i + 5] ^ s[i + 10] ^ s[i + 15] ^ s[i + 20];
    for (let i = 0; i < 5; i++) { const t = c[(i + 4) % 5] ^ rotl(c[(i + 1) % 5], 1); for (let j = 0; j < 25; j += 5) s[j + i] ^= t; }
    let t = s[1]; for (let i = 0; i < 24; i++) { const j = PI[i], b = s[j]; s[j] = rotl(t, ROT[i]); t = b; }
    for (let j = 0; j < 25; j += 5) { const b = s.slice(j, j + 5); for (let i = 0; i < 5; i++) s[j + i] ^= (~b[(i + 1) % 5] & M) & b[(i + 2) % 5]; }
    s[0] ^= RC[r];
  }
}
export function keccak256(bytes) {
  const rate = 136, p = new Uint8Array(Math.ceil((bytes.length + 1) / rate) * rate); p.set(bytes); p[bytes.length] ^= 1; p[p.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let o = 0; o < p.length; o += rate) { for (let i = 0; i < 17; i++) { let w = 0n; for (let k = 7; k >= 0; k--) w = (w << 8n) | BigInt(p[o + i * 8 + k]); s[i] ^= w; } f(s); }
  const out = new Uint8Array(32); for (let i = 0; i < 32; i++) out[i] = Number((s[i >> 3] >> BigInt(8 * (i & 7))) & 0xffn); return out;
}
const hex = (b) => Buffer.from(b).toString('hex'), utf8 = (s) => new TextEncoder().encode(s);
const P = (1n << 256n) - (1n << 32n) - 977n, G = [0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n, 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n];
const mod = (a) => ((a % P) + P) % P;
function inv(a) { let [r0, r1, s0, s1] = [mod(a), P, 1n, 0n]; while (r1) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; } return mod(s0); }
function add(a, b) {
  if (!a) return b; if (!b) return a;
  if (a[0] === b[0]) { if (mod(a[1] + b[1]) === 0n) return null; const l = mod(3n * a[0] * a[0] * inv(2n * a[1])), x = mod(l * l - 2n * a[0]); return [x, mod(l * (a[0] - x) - a[1])]; }
  const l = mod((b[1] - a[1]) * inv(b[0] - a[0])), x = mod(l * l - a[0] - b[0]); return [x, mod(l * (a[0] - x) - a[1])];
}
export function pubkey(k) { let r = null, q = G; for (let n = k; n > 0n; n >>= 1n) { if (n & 1n) r = add(r, q); q = add(q, q); } return r; }
const be32 = (n) => Uint8Array.from(n.toString(16).padStart(64, '0').match(/../g).map((h) => parseInt(h, 16)));
export const addressOfKey = (k) => { const [x, y] = pubkey(BigInt(k)); return '0x' + hex(keccak256(Uint8Array.from([...be32(x), ...be32(y)])).slice(12)); };
export const brokenFrom = (k) => '0x' + pubkey(BigInt(k))[0].toString(16).padStart(64, '0').slice(24);   // the line in broadcast()

const SIG = 'protect(address,address,(address,address,uint256,uint256,address,bytes))';
export const selector = (sig) => hex(keccak256(utf8(sig)).slice(0, 4));
const word = (v) => (typeof v === 'bigint' ? v : BigInt(v)).toString(16).padStart(64, '0');
export function encProtect(pool, user, job) {       // job: {collateral, debt, repay, take, router, swapData(hex)}
  const data = job.swapData.replace(/^0x/, ''), padded = data.padEnd(Math.ceil(data.length / 64) * 64, '0');
  const tuple = [job.collateral, job.debt, job.repay, job.take, job.router, 6n * 32n].map(word).join('') + word(BigInt(data.length / 2)) + padded;
  return '0x' + selector(SIG) + word(pool) + word(user) + word(3n * 32n) + tuple;   // the 0x60 offset word is the fix
}
export function decodeProtect(cd) {               // reads strictly by the ABI rules; throws on anything out of bounds
  const w = cd.slice(10).match(/.{64}/g) ?? [], n = (i) => { if (i >= w.length) throw new Error('out of bounds'); return BigInt('0x' + w[i]); };
  const off = Number(n(2)); if (off % 32 || off / 32 >= w.length) throw new Error('bad tuple offset');
  const t = off / 32, bytesOff = Number(n(t + 5)); if (bytesOff !== 192) throw new Error('bad bytes offset');
  const len = Number(n(t + 6)), tail = w.slice(t + 7).join('');
  return { pool: n(0), user: n(1), collateral: n(t), debt: n(t + 1), repay: n(t + 2), take: n(t + 3), router: n(t + 4), swapData: tail.slice(0, len * 2) };
}

function selftest() {
  const eq = (a, b, m) => { if (a !== b) throw new Error(`${m}: got ${a}, want ${b}`); };
  eq(hex(keccak256(utf8(''))), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470', 'keccak(empty)');
  eq(hex(keccak256(utf8('abc'))), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45', 'keccak(abc)');
  eq(hex(keccak256(utf8('a'.repeat(200)))).length, 64, 'multi-block input');
  eq(selector('transfer(address,uint256)'), 'a9059cbb', 'transfer selector'); eq(selector('approve(address,uint256)'), '095ea7b3', 'approve selector');
  eq(addressOfKey(1n), '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf', 'address of key 1');
  eq(addressOfKey(2n), '0x2b5ad5c4795c026514f8317c7a215e218dccd6cf', 'address of key 2');
  eq(brokenFrom(1n) === addressOfKey(1n), false, 'the X-coordinate line gives a different address');
  const job = { collateral: '0x' + '11'.repeat(20), debt: '0x' + '22'.repeat(20), repay: 1000000n, take: 2000000n, router: '0x' + '33'.repeat(20), swapData: '0xdeadbeef' + 'aa'.repeat(40) };
  const cd = encProtect('0x' + 'aa'.repeat(20), '0x' + 'bb'.repeat(20), job), d = decodeProtect(cd);
  eq(d.collateral, BigInt(job.collateral), 'round trip collateral'); eq(d.take, 2000000n, 'round trip take'); eq(d.swapData, job.swapData.slice(2), 'round trip bytes');
  eq(cd.slice(10 + 128, 10 + 192), word(96), 'third head word is the 0x60 offset');
  const broken = cd.slice(0, 10 + 128) + cd.slice(10 + 192);   // the old layout: tuple right after user
  let rejected = false; try { decodeProtect(broken); } catch { rejected = true; } eq(rejected, true, 'old layout must be rejected by a strict decoder');
  console.log('selftest: ok');
  console.log('selector protect:', selector(SIG));
  console.log('vector calldata (compare with: cast calldata "' + SIG + '" 0xaaaa…aa 0xbbbb…bb "(0x1111…11,0x2222…22,1000000,2000000,0x3333…33,0xdeadbeef' + 'aa'.repeat(40) + ')"):');
  console.log(cd);
}
if (import.meta.url === `file://${process.argv[1]}`) selftest();
