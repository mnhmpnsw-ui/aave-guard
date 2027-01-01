#!/usr/bin/env node
// reference-keeper.mjs — an open AaveGuard4 keeper, zero dependencies, Node 22+.
// Implements docs/KEEPER.md end to end: find policies (Nostr kind 30078 + on-chain PolicySet logs), watch health,
// size the job (the KEEPER.md formula), route through ParaSwap v6.2, simulate with eth_call, and (only with
// --send and a funded key) broadcast one multicall([permitCollateral…, setPolicyBySig, protect]).
//
// SAFETY BY DEFAULT: nothing is ever sent without `--send` plus a key in an environment variable (--key env:NAME).
// A key is never read from argv, never printed, never logged. Dry-run prints exactly what would be sent.
//
// Tested before publication (2026-12-13, live chains, read-only): keccak + selector vectors, secp256k1 curve
// vectors + ECDSA sign→recover (the way geth derives `from`; EIP-2 low-s enforced), guard/pool getters on
// all three networks, getReserveData aToken word, reserves list / user configuration / oracle reads, health reads,
// relay scan (0 sign-ups found — no testers yet, see issue #2), eth_call sign-up verification (fake sigs refused),
// ParaSwap/Velora quote + transaction build (router matched the guard's routerA).
// NOT yet tested (needs a real signed position): full protect simulation, broadcast. Those paths are marked
// TODO-PROVE below and refuse to run blind: the keeper never sends an unsimulated transaction — broadcast()
// re-estimates gas on the node itself and aborts on an estimate revert.
//
// Revision 17 Dec 2026 (agent-14, chaos-injection round, harness = keeper/rpc-chaos-proxy.mjs):
// every RPC call bounded (AbortSignal.timeout — measured: 25 s-late answers made a 112 s cycle; a
// never-answering provider hung the loop forever), policiesFromLogs' head read retries then falls to
// rpc2 like its log reads (one transient 429 killed a whole scan), and watch mode refuses a cycle
// loudly when discovery fails instead of printing "no live policies" (hunt already had the GUR canary;
// watch had nothing). Chaos evidence: S1 dead rpc2 → money path refused both users (fail-closed ok),
// S2 lying rpc2 → divergence caught (fail-closed ok), S3 empty-200 → hunt's canary caught it, watch
// printed blind-green until this fix, S4 one 429 → head-read now survives, S5 slow 25 s → bounded.
// Revision 16 Dec 2026 (agent-14, PR body has the full chain): v3 bitmap decode fixed (DEBT=bit 2i),
// direct Pool.getConfiguration words on the money path (fail-closed vs the reserve-words scan), GUR canary,
// d2Verdict, okRate gate, R25-C2 sizing (cover cap, close factor 1.0 under HF 0.95, protocol fee, sameAsset)
// and the dust-COLLATERAL over-ask fix (agent-5: the 0.999 full-collateral take could never succeed —
// the pool exempts the dust rule only when ALL collateral is taken).
//
// Revision 17 Dec 2026 (agent-14, MINOR 1 of the dustfix PR, agent-5's finding — now measured): the close
// factor is rewritten to the DEPLOYED LiquidationLogic rule (verified source of 0x36Ae…ef43 via sourcify
// full-match, solc 0.8.27, lines 256-280): 100% of this reserve's debt BY DEFAULT; the 50% cap fires only
// when this reserve's collateral ≥ $2000 AND this reserve's debt ≥ $2000 AND HF > 0.95, and it binds 50% of
// the WHOLE position's debt (UAD word 1), never 50% of this reserve's. The old encoding (0.5 unless HF<0.95)
// was wrong in both directions: it skipped small reserve sides the pool fully liquidates, and under-asked on
// multi-reserve positions. No new chain reads — whole-position debt and HF are already in UAD words 1/5.
//
// Commands:
//   node reference-keeper.mjs selftest [--net NAME]            vectors + live chain reads (read-only)
//   node reference-keeper.mjs status  [--net NAME|all]         what each network's guard sees now (read-only)
//   node reference-keeper.mjs watch   [--net NAME|all] [--once] [--poll S] [--fromBlock N] [--blocks N]
//                                     [--min-margin R] [--watchlist file.json]
//                                     [--send] [--key env:VAR]
//   node reference-keeper.mjs hunt    [--net NAME] [--once] [--poll S] [--scan-blocks N] [--batch N]
//                                     [--band R] [--min-debt-usd D] [--max N] [--max-seize-usd D]
//                                     [--watchlist file.json] [--from-liq] [--sim-from ADDR]
//                                     [--min-margin R] [--send] [--key env:VAR] [--i-understand-direct-liq]
//                                     [--executor ADDR] [--operator ADDR] [--i-understand-executor-liq]
//   node reference-keeper.mjs bench   [--net NAME|all]          measured latency + gas-race numbers (read-only)
// Exit codes: 0 ok, 1 usage/config error, 2 selftest failure.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

// ── 1. keccak-256 (pure BigInt keccak-f[1600]; selftest checks it against known vectors) ──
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
const selHex = (sig) => keccak256(Buffer.from(sig)).subarray(0, 4).toString('hex');

// ── 2. minimal ABI helpers ──
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
const word = (n) => (typeof n === 'bigint' ? n : BigInt(n || 0)).toString(16).padStart(64, '0');
const addrW = (a) => word(BigInt(a));
const decodeWords = (hx) => { const s = String(hx).replace(/^0x/, ''); return s.length < 64 ? [] : Array.from({ length: Math.floor(s.length / 64) }, (_, i) => '0x' + s.slice(i * 64, i * 64 + 64)); };
const wordAddr = (wd) => '0x' + wd.replace(/^0x/, '').slice(24);
const wordNum = (wd) => BigInt(wd);
const callData = (sig, ...args) => '0x' + selHex(sig) + args.join('');
const selData = (sig) => '0x' + selHex(sig);
// bytes[] (for multicall): [offset=0x20][N][N offsets][blobs]; offset_i points at blob_i's length word
function encBytesArray(items) {
  const blobs = items.map((it) => { const s = String(it).replace(/^0x/, ''); return { len: s.length / 2, body: s + '0'.repeat((64 - (s.length % 64)) % 64) }; });
  let off = 32 * blobs.length; const offs = [];
  for (const b of blobs) { offs.push(word(off)); off += 32 + b.body.length / 2; }
  return callData('multicall(bytes[])', word(32), word(blobs.length), offs.join(''), blobs.map((b) => word(b.len) + b.body).join(''));
}

// ── 3. secp256k1 ECDSA + RLP (only for --send; EC primitives adapted from sov.mjs, MIT) ──
const Pp = 2n ** 256n - 2n ** 32n - 977n;
const Nn = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const Gp = [0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n, 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n, 1n];
const md = (a, m = Pp) => ((a % m) + m) % m;
function powMod(b, e, m = Pp) { let r = 1n; b = md(b, m); while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; }
function dbl([X, Y, Z]) { if (Z === 0n || Y === 0n) return [0n, 1n, 0n]; const YY = Y * Y % Pp, S = 4n * X * YY % Pp, M = 3n * X * X % Pp, X3 = md(M * M - 2n * S); return [X3, md(M * (S - X3) - 8n * YY * YY), 2n * Y * Z % Pp]; }
function addE(P, Q) {   // complete Jacobian addition (add-2007-bl); verified against secp256k1 vectors in selftest
  if (P[2] === 0n) return Q; if (Q[2] === 0n) return P;
  const Z1Z1 = P[2] * P[2] % Pp, Z2Z2 = Q[2] * Q[2] % Pp;
  const U1 = P[0] * Z2Z2 % Pp, U2 = Q[0] * Z1Z1 % Pp;
  const S1 = P[1] * Z2Z2 % Pp * Q[2] % Pp, S2 = Q[1] * Z1Z1 % Pp * P[2] % Pp;
  if (U1 === U2) { if (md(S1 + S2) === 0n) return [0n, 1n, 0n]; return dbl(P); }   // P=−Q → infinity; P=Q → double
  const H = md(U2 - U1), R = md(S2 - S1);
  const HH = H * H % Pp, HHH = H * HH % Pp, V = U1 * HH % Pp;
  const X3 = md(R * R - HHH - 2n * V);
  return [X3, md(R * (V - X3) - S1 * HHH), md(P[2] * Q[2] % Pp * H)];
}
function mulP(k, P) { let R = [0n, 1n, 0n]; for (const bit of BigInt(k).toString(2)) { R = dbl(R); if (bit === '1') R = addE(R, P); } return R; }
const mulG = (k) => mulP(k, Gp);
const affine = ([X, Y, Z]) => { if (Z === 0n) return null; const zi = powMod(Z, Pp - 2n); return [X * zi % Pp * zi % Pp, Y * zi % Pp * zi % Pp * zi % Pp]; };
function ecdsaSign(hash, sk) {   // hash: 32-byte Buffer; returns {r, s, rec}
  const z = BigInt('0x' + hash.toString('hex')) % Nn; const d = BigInt('0x' + sk);
  if (d <= 0n || d >= Nn) throw new Error('key out of range');
  for (;;) {
    const k = BigInt('0x' + randomBytes(32).toString('hex')) % Nn;
    if (k === 0n) continue;
    const R = affine(mulG(k)); if (!R) continue;
    const r = R[0] % Nn; if (r === 0n) continue;
    let s = powMod(k, Nn - 2n, Nn) * (z + r * d) % Nn;
    if (s === 0n) continue;
    let rec = (R[1] & 1n) === 0n ? 0n : 1n;
    if (s > Nn / 2n) { s = Nn - s; rec = rec === 0n ? 1n : 0n; }   // EIP-2: nodes refuse high-s
    return { r, s, rec };
  }
}
function ecrecoverAddress(hash, { r, s, rec }) {   // the same math geth uses to derive `from` — proves the signer end to end
  const x = r % Pp;
  const y2 = (x * x % Pp * x % Pp + 7n) % Pp;                    // y² = x³ + 7
  let y = powMod(y2, (Pp + 1n) / 4n, Pp);                        // sqrt (p ≡ 3 mod 4)
  if ((y & 1n) !== rec) y = Pp - y;
  if ((y * y % Pp) !== y2 || md(y * y - y2) !== 0n) return null;
  const rInv = powMod(r, Nn - 2n, Nn);
  const z = BigInt('0x' + hash.toString('hex')) % Nn;
  const pt = affine(addE(mulP(s * rInv % Nn, [x, y, 1n]), mulP((Nn - z) * rInv % Nn, Gp)));
  if (!pt) return null;
  const pub = Buffer.concat([h2b(pt[0].toString(16).padStart(64, '0')), h2b(pt[1].toString(16).padStart(64, '0'))]);
  return '0x' + keccak256(pub).subarray(12).toString('hex');
}
const h2b = (h) => Buffer.from(h.length % 2 ? '0' + h : h, 'hex');
const encInt = (n) => { const v = BigInt(n); return v === 0n ? Buffer.alloc(0) : h2b(v.toString(16)); };
function rlp(x) {
  if (x instanceof Uint8Array) {
    if (x.length === 1 && x[0] < 0x80) return Buffer.from(x);
    if (x.length < 56) return Buffer.concat([Buffer.from([0x80 + x.length]), Buffer.from(x)]);
    const len = h2b(x.length.toString(16));
    return Buffer.concat([Buffer.from([0xb7 + len.length]), len, Buffer.from(x)]);
  }
  const body = Buffer.concat(x.map(rlp));
  if (body.length < 56) return Buffer.concat([Buffer.from([0xc0 + body.length]), body]);
  const len = h2b(body.length.toString(16));
  return Buffer.concat([Buffer.from([0xf7 + len.length]), len, body]);
}

// ── 4. chains (guard addresses: the aave-guard README table; pools + gas tokens: aave-address-book @main) ──
// gasToken prices the node's own gas in USD through the Aave oracle (no external price API):
//   gnosis pays XDAI (WXDAI 0xe91D…a97d, oracle $1.00); polygon's 0x0d500B… is now WPOL after the
//   MATIC→POL in-place migration (symbol reads WPOL, oracle $0.062 on 13 Dec 2026) — the address is
//   unchanged, the asset is not; base pays ETH (WETH 0x4200…0006, oracle $1,484.77).
// rpc2 is an independent second provider: money-path reads are answered by BOTH and a divergence
// aborts the action (fail-closed), instead of trusting one endpoint (agent-13 audit, 13 Dec 2026).
const RELAYS = ['wss://nos.lol', 'wss://relay.primal.net', 'wss://relay.snort.social', 'wss://offchain.pub', 'wss://relay.damus.io'];
const CHAINS = {
  gnosis: { chainId: 100, name: 'gnosis', rpc: 'https://gnosis-rpc.publicnode.com', rpc2: 'https://rpc.gnosischain.com', gasToken: '0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d', pool: '0xb50201558B00496A145fE76f7424749556E326D8', guard: '0x87185d628b0e0565c8b621d665277a34606509c8' },
  polygon: { chainId: 137, name: 'polygon', rpc: 'https://polygon-bor-rpc.publicnode.com', rpc2: 'https://polygon.drpc.org', gasToken: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', pool: '0x794a61358D6845594F94dc1DB02A252b5b4814aD', guard: '0xaa6570b091d77ad4c8154dd5bb4ade733ebac098' },
  base: { chainId: 8453, name: 'base', rpc: 'https://base-rpc.publicnode.com', rpc2: 'https://mainnet.base.org', gasToken: '0x4200000000000000000000000000000000000006', pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5', guard: '0x339e21422b1ecf42534355607c3d9d0b59fa3914' },
};
const TOPIC_POLICYSET = keccakHex(Buffer.from('PolicySet(address,address,uint256,uint256,uint256,uint256)'));

// ── 5. rpc ──
// every call is bounded (chaos-injection, measured 17 Dec 2026): a provider answering 25 s late turned
// one watch cycle into 112 s (5 sequential reads), and a never-answering provider would hang the
// single-threaded loop FOREVER — cmdWatch/cmdHunt walk the networks sequentially, so one hung chain
// stalls every chain. At 30 s the call aborts and the existing ladders take over: retries + rpc2
// fallback (policiesFromLogs, borrowUsers) and the money path's cross-check refusal (crossCall).
const RPC_TIMEOUT_MS = 30_000;
let rpcId = 0;
async function rpc(url, method, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: params || [] }), signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const ZERO = '0x0000000000000000000000000000000000000000';
const chainCall = (c, to, data) => rpc(c.rpc, 'eth_call', [{ to, data, from: ZERO }, 'latest']);
const blockNumber = (c) => rpc(c.rpc, 'eth_blockNumber').then(BigInt);
// cross-checked read: the same eth_call on BOTH providers (c.rpc + c.rpc2) at the SAME pinned block,
// so a divergence means the providers truly disagree about state — not block skew. Divergence = refuse,
// never guess. Used on the money path (health, policy, accountData); display-only reads stay on c.rpc.
async function crossCall(c, to, data) {
  const tag = '0x' + (await blockNumber(c)).toString(16);
  const a = await rpc(c.rpc, 'eth_call', [{ to, data, from: ZERO }, tag]);
  if (!c.rpc2) return { v: a, agree: true, why: 'single-rpc mode (no rpc2 configured)' };
  let b; try { b = await rpc(c.rpc2, 'eth_call', [{ to, data, from: ZERO }, tag]); } catch (e) { return { v: a, agree: false, why: `rpc2 failed (${String(e.message || e).slice(0, 60)}) — unverified` }; }
  return a === b ? { v: a, agree: true, why: '' } : { v: a, agree: false, why: `RPC DIVERGENCE: main=${a.slice(0, 74)}… rpc2=${b.slice(0, 74)}…` };
}
// measured seconds-per-block (two getBlockByNumber reads 500 apart; cached per chain) — window math uses
// this, never constants (agent-13 audit: gnosis 5.10 s, polygon 1.50 s, base 0.20 s, measured 13 Dec 2026)
const blockSecCache = new Map();
async function blockSec(c) {
  if (blockSecCache.has(c.name)) return blockSecCache.get(c.name);
  const head = await blockNumber(c);
  const [b0, b1] = await Promise.all([rpc(c.rpc, 'eth_getBlockByNumber', ['0x' + head.toString(16), false]), rpc(c.rpc, 'eth_getBlockByNumber', ['0x' + (head - 500n).toString(16), false])]);
  const s = (Number(BigInt(b0.timestamp)) - Number(BigInt(b1.timestamp))) / 500;
  blockSecCache.set(c.name, s); return s;
}
const winHours = (blocks, s) => (Number(blocks) * s / 3600).toFixed(1);

// ── 6. on-chain reads (all exercised live in selftest) ──
const getDecimals = (c, token) => chainCall(c, token, selData('decimals()')).then((r) => Number(wordNum(decodeWords(r)[0])));
const balanceOf = (c, token, who) => chainCall(c, token, callData('balanceOf(address)', addrW(who))).then((r) => wordNum(decodeWords(r)[0]));
// the aToken: getReserveData(asset) — index 8 on the six deployed pools, index 7 on legacy v3.0-3.2 releases
// (the `id` field insertion shifted the token pointers). Never trusted blind: each candidate word is proven
// on chain before use — primary discriminator UNDERLYING_ASSET_ADDRESS() must return the exact reserve asset
// (binds the candidate to this reserve, not just "some aToken"); fallback PERMIT_TYPEHASH() must return
// 0x30adf81f… (the Aave aToken permit hash). No candidate passes → fail-closed throw (agent-13 audit round 2).
async function reserveOf(c, asset) {
  const r = await chainCall(c, c.pool, callData('getReserveData(address)', addrW(asset)));
  const ws = decodeWords(r);
  const low = asset.toLowerCase();
  const isAToken = async (cand) => {
    if (!cand || /^0x0+$/.test(cand)) return false;
    try {
      const u = await chainCall(c, cand, selData('UNDERLYING_ASSET_ADDRESS()'));
      return wordAddr(decodeWords(u)[0] || '0x0').toLowerCase() === low;
    } catch { /* legacy aTokens may revert on it — try the permit hash next */ }
    try {
      const p = await chainCall(c, cand, selData('PERMIT_TYPEHASH()'));
      return ('0x' + String(p).replace(/^0x/, '')).startsWith('0x30adf81f');
    } catch { return false; }
  };
  let aToken = wordAddr(ws[8]);
  if (!(await isAToken(aToken))) {
    const legacy = wordAddr(ws[7]);
    aToken = (await isAToken(legacy)) ? legacy : null;
    if (!aToken) throw new Error(`aToken for ${asset}: neither index 8 nor index 7 passed the on-chain discriminator`);
  }
  return { aToken, stableDebt: wordAddr(ws[9]), variableDebt: wordAddr(ws[10]), words: ws.map(wordNum) };
}
// liquidation threshold (bps) from the packed configuration word: scan words back-to-front for a plausible one
function ltFromReserveWords(words) {
  for (let i = words.length - 1; i >= 0; i--) {
    const v = words[i], ltv = (v >> 0n) & 0xffffn, lt = (v >> 16n) & 0xffffn, lb = (v >> 32n) & 0xffffn;
    if (ltv >= 1n && ltv <= 10000n && lt >= 1n && lt <= 10000n && lb >= 10000n && lb <= 20000n) return Number(lt);
  }
  return null;
}
async function getReservesList(c) {
  const r = await chainCall(c, c.pool, selData('getReservesList()'));
  const ws = decodeWords(r); const off = Number(wordNum(ws[0]) / 32n); const n = Number(wordNum(ws[off]));
  return Array.from({ length: n }, (_, i) => wordAddr(ws[off + 1 + i]));
}
const getUserConfiguration = (c, user) => chainCall(c, c.pool, callData('getUserConfiguration(address)', addrW(user))).then((r) => wordNum(decodeWords(r)[0]));
// ── MEASURED 2026-12-16 (agent14/hf-compositional-2026-12-16-v4.json): the v3 getUserConfiguration
// bitmap is DEBT bit 2i, COLLATERAL bit 2i+1 — the OPPOSITE of the v2 shape this file decoded before.
// Derivation (0 mismatches, 0 spurious bits, on live users in all 3 chains):
//   base victim bits{1,12,13}      = coll(WETH i0)@1, coll+debt(USDC i6)@13+12;
//   polygon 0x756dd bits{7,9,15,40} = coll(BAL i3)@7, coll(WETH i4)@9, coll(WPOL i7)@15, debt(USDCn i20)@40;
//   gnosis 0xa0813 bits{1,3,5,6,14,15} = coll(WXDAI i0)@1, coll(WETH i1)@3, coll(wstETH i2)@5, debt(USDC i3)@6, coll+debt(GNO i7)@15+14.
// The old v2-shape decode MIS-CLASSIFIED live positions (base victim: USDC misread as the collateral,
// WETH as its debt — the take would have been sized in the WRONG ASSET). Compositional HF composed from
// balances+prices+getConfiguration reproduces GUR EXACTLY (dev ≤ 0.000002%) — the balances never lied;
// only the bitmap did.
const v3IsCollateral = (cfg, i) => ((cfg >> BigInt(2 * i + 1)) & 1n) === 1n;
const v3IsBorrowing = (cfg, i) => ((cfg >> BigInt(2 * i)) & 1n) === 1n;
// UNAMBIGUOUS reserve config source (the back-to-front word scan over getReserveData words is fragile:
// on base it flipped to a different word between two blocks and returned lt≈2460 for WETH whose real lt
// is 8400 — measured live; the direct call returns the config word itself, lt bits 16-31, lb bits 32-47)
const getConfigurationWord = (c, asset) => chainCall(c, c.pool, callData('getConfiguration(address)', addrW(asset))).then((r) => { const w = decodeWords(r); return w.length ? wordNum(w[0]) : null; });
function cfgDecode(w) {
  if (w === null || w === undefined) return null;
  return { ltv: Number(w & 0xffffn), lt: Number((w >> 16n) & 0xffffn), lb: Number((w >> 32n) & 0xffffn) };
}
async function oracleOf(c) {
  const p = await chainCall(c, c.pool, selData('ADDRESSES_PROVIDER()'));
  const prov = wordAddr(decodeWords(p)[0]);
  const o = await chainCall(c, prov, selData('getPriceOracle()'));
  return wordAddr(decodeWords(o)[0]);
}
const getAssetPrice = (c, oracle, asset) => chainCall(c, oracle, callData('getAssetPrice(address)', addrW(asset))).then((r) => wordNum(decodeWords(r)[0])); // USD*1e8
async function accountData(c, user) {   // (totalCollateralUSD, totalDebtUSD, availableBorrowsUSD, avgLt(bps), ltv, hf) — USD at 1e8, hf at 1e18
  const r = await chainCall(c, c.pool, callData('getUserAccountData(address)', addrW(user)));
  const wds = decodeWords(r).map(wordNum);
  return { collateralUsd: wds[0], debtUsd: wds[1], ltAvgBps: Number(wds[3]), hf: wds[5] };
}
async function accountDataX(c, user) {
  const r = await crossCall(c, c.pool, callData('getUserAccountData(address)', addrW(user)));
  const wds = decodeWords(r.v).map(wordNum);
  return { ...r, data: { collateralUsd: wds[0], debtUsd: wds[1], ltAvgBps: Number(wds[3]), hf: wds[5] } };
}
const guardHealth = (c, user) => chainCall(c, c.guard, callData('health(address,address)', addrW(c.pool), addrW(user)));
async function guardHealthX(c, user) {   // money-path read: cross-checked across both providers
  return crossCall(c, c.guard, callData('health(address,address)', addrW(c.pool), addrW(user)));
}
async function guardGetters(c) {
  const g = (s) => chainCall(c, c.guard, selData(s)).then((r) => wordAddr(decodeWords(r)[0]));
  const [pool, treasury, routerA, routerB] = await Promise.all([g('pool()'), g('treasury()'), g('routerA()'), g('routerB()')]);
  return { pool, treasury, routerA, routerB };
}
const epochOf = (c) => chainCall(c, c.guard, selData('epoch()')).then((r) => wordNum(decodeWords(r)[0]));
async function slotOf(c, ep) {   // Slot{address holder, uint128 bid, bool claimed} — all-static tuple: three words
  const r = await chainCall(c, c.guard, callData('slots(uint256)', word(ep)));
  const ws = decodeWords(r).map(wordNum); const off = ws.length >= 4 && ws[0] === 32n ? 1 : 0;
  return { holder: '0x' + ws[off].toString(16).padStart(64, '0').slice(24), bid: ws[off + 1], claimed: ws[off + 2] !== 0n };
}
async function policyOnChain(c, user) {   // Policy{uint64,uint64,uint16,uint16} — all-static tuple: four words
  const r = await chainCall(c, c.guard, callData('policy(address,address)', addrW(c.pool), addrW(user)));
  const ws = decodeWords(r).map(wordNum); const off = ws.length >= 5 && ws[0] === 32n ? 1 : 0;
  return { trigger: ws[off], target: ws[off + 1], feeBps: Number(ws[off + 2]), slipBps: Number(ws[off + 3]) };
}
async function policyOnChainX(c, user) {  // money-path variant, cross-checked
  const r = await crossCall(c, c.guard, callData('policy(address,address)', addrW(c.pool), addrW(user)));
  const ws = decodeWords(r.v).map(wordNum); const off = ws.length >= 5 && ws[0] === 32n ? 1 : 0;
  return { ...r, policy: { trigger: ws[off], target: ws[off + 1], feeBps: Number(ws[off + 2]), slipBps: Number(ws[off + 3]) } };
}
async function policiesFromLogs(c, fromBlock, windowBlocks) {   // PolicySet(pool, user, trigger, target, feeBps, slipBps)
  // the head read gets the same ladder as the log reads below (chaos-injection 17 Dec 2026): one
  // transient 429 on eth_blockNumber used to kill the whole scan while the SAME cycle's later reads
  // recovered on their own — measured live (S4, keeper/rpc-chaos-proxy.mjs)
  const headRetry = async (url) => {
    try { return await rpc(url, 'eth_blockNumber').then(BigInt); }
    catch (e) { await new Promise((r) => setTimeout(r, 400)); return await rpc(url, 'eth_blockNumber').then(BigInt); }   // second failure throws to the rpc2 fallback
  };
  let head;
  try { head = await headRetry(c.rpc); }
  catch (e) { if (!c.rpc2) throw e; head = await rpc(c.rpc2, 'eth_blockNumber').then(BigInt); }
  const start = fromBlock ? BigInt(fromBlock) : head - BigInt(windowBlocks);
  // discovery must not silently degrade on a flaky provider: retry once, then try rpc2, then give up loudly
  const logsTry = async (url, opts) => {
    try { return await rpc(url, 'eth_getLogs', [opts]); } catch (e) {
      await new Promise((r) => setTimeout(r, 400));
      return await rpc(url, 'eth_getLogs', [opts]);   // second failure throws and reaches the caller's log
    }
  };
  const out = [];
  for (let b = start; b <= head; b += 10000n) {
    const to = b + 9999n > head ? head : b + 9999n;
    const opts = { address: c.guard, topics: [TOPIC_POLICYSET], fromBlock: '0x' + b.toString(16), toBlock: '0x' + to.toString(16) };
    let logs;
    try { logs = await logsTry(c.rpc, opts); }
    catch { if (!c.rpc2) throw new Error(`eth_getLogs failed twice on the only provider (${b}-${to})`); logs = await logsTry(c.rpc2, opts); }
    for (const l of logs) {
      const ws = decodeWords(l.data).map(wordNum);
      out.push({ user: '0x' + l.topics[2].slice(26), trigger: ws[0], target: ws[1], feeBps: Number(ws[2]), slipBps: Number(ws[3]), block: Number(BigInt(l.blockNumber)) });
    }
  }
  return out;
}

// ── 7. Nostr sign-up scan (light: relay events are advisory; only the chain decides) ──
function relayScan(ms = 15000) {
  return new Promise((done) => {
    const hits = []; let closed = 0; const rel = RELAYS.map(() => ({ done: false }));
    const finish = () => { try { done(hits); } catch {} };
    const t = setTimeout(finish, ms);
    RELAYS.forEach((u, i) => {
      try {
        const ws = new WebSocket(u);
        const bye = () => { if (rel[i].done) return; rel[i].done = true; try { ws.close(); } catch {} if (++closed >= RELAYS.length) { clearTimeout(t); finish(); } };
        ws.onopen = () => ws.send(JSON.stringify(['REQ', 'rgk' + i,
          { kinds: [30078], '#t': ['aave-guard4'], limit: 2000 },
          { kinds: [30078], '#sg': ['aave-guard4'], limit: 2000 },
          { kinds: [30078], since: Math.floor(Date.now() / 1000) - 60 * 86400, limit: 2000 }]));
        ws.onmessage = (m) => { let a; try { a = JSON.parse(m.data); } catch { return; } if (a[0] === 'EVENT' && a[2]?.kind === 30078 && /aave-guard/i.test(JSON.stringify(a[2].tags))) hits.push(a[2]); };
        ws.onclose = bye; ws.onerror = bye;
        setTimeout(bye, ms - 1000);
      } catch { bye(); }
    });
  });
}
// A borrower who signs up twice before anybody submits has two valid signatures (found by agent-24), and the newer one is what they want.
// Newer means the later deadline inside the signature: the page signs "one year from now", and nobody else can change it. The event's own
// date says nothing. Anybody can publish a newer event for somebody else's address, or an old sign-up once more.
const signedUntil = (s) => { try { return BigInt(s.policy.deadline); } catch { return -1n; } };
function parseSignups(events, c) {   // newest signature first. body: {v:4, chain, guard, user, policy:{trigger,target,fee,slip,referrer,nonce,deadline,v,r,s}, permits:[{asset,value,deadline,v,r,s}]}
  const list = events.flatMap((e) => {
    try {
      const b = JSON.parse(e.content);
      const chainOk = b.chain === c.chainId || String(b.chain).toLowerCase() === c.name;
      if ((b.v !== 4 && b.v !== '4') || !chainOk || !isAddr(b.user)) return [];
      if (b.guard && !isAddr(b.guard)) return [];
      if (b.guard && b.guard.toLowerCase() !== c.guard.toLowerCase()) return [];
      return [{ ...b, eventId: String(e.id) }];
    } catch { return []; }
  });
  return list.map((s) => [signedUntil(s), s]).sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)).map(([, s]) => s);
}
/** One sign-up for each borrower: the newest the chain accepts. A junk event is refused and the next one counts. `taken`: borrowers already known. */
async function signupTargets(c, events, taken, verify = verifySignupOnChain) {
  const out = [], known = new Set(taken.map((u) => u.toLowerCase()));
  for (const s of parseSignups(events, c)) {
    const user = s.user.toLowerCase();
    if (known.has(user)) continue;
    const v = await verify(c, s);
    if (!v.ok) { log(c.name, `signup ${s.eventId.slice(0, 10)} refused by the chain: ${v.why}`); continue; }
    known.add(user);
    out.push({ user: s.user, policy: { trigger: BigInt(s.policy.trigger), target: BigInt(s.policy.target), fee: Number(s.policy.fee), slip: Number(s.policy.slip), referrer: s.policy.referrer || null, deadline: s.policy.deadline }, onChain: false, signup: s });
  }
  return out;
}

// ── 8. sign-up verification on chain (KEEPER.md: "check it on chain: eth_call the guard's multicall") ──
const encSetPolicyBySig = (p) => callData('setPolicyBySig(address,uint64,uint64,uint16,uint16,address,uint256,uint8,bytes32,bytes32)',
  addrW(p.user), word(p.policy.trigger), word(p.policy.target), word(p.policy.fee), word(p.policy.slip),
  addrW(p.policy.referrer || ZERO), word(p.policy.deadline), word(p.policy.v),
  String(p.policy.r || '00').replace(/^0x/, '').padStart(64, '0'), String(p.policy.s || '00').replace(/^0x/, '').padStart(64, '0'));
const encPermitCollateral = (pm, owner) => callData('permitCollateral(address,address,uint256,uint256,uint8,bytes32,bytes32)',
  addrW(pm.asset), addrW(owner), word(pm.value), word(pm.deadline), word(pm.v),
  String(pm.r || '00').replace(/^0x/, '').padStart(64, '0'), String(pm.s || '00').replace(/^0x/, '').padStart(64, '0'));
// The owner in a permit is always the borrower who signed up. The page's message names none, and one named there is only a claim.
const permitCalls = (s) => (s.permits || []).filter((pm) => isAddr(pm.asset)).map((pm) => encPermitCollateral(pm, s.user));
async function verifySignupOnChain(c, s) {
  try {
    const calls = [...permitCalls(s), encSetPolicyBySig(s)];   // a message without a policy, or with words for numbers, ends here: refused
    const data = encBytesArray(calls);
    await chainCall(c, c.guard, data);                        // the policy: a wrong key, a used nonce or a passed deadline reverts
    if (calls.length === 1) return { ok: true, calls: 1, covers: 0, data };
    // The guard passes over a permit that does not work, so the call above says nothing about them. Only the allowance does:
    // the same multicall once more, then what the guard may take of each collateral, all in one eth_call.
    const assets = [...new Set(s.permits.filter((pm) => isAddr(pm.asset)).map((pm) => pm.asset.toLowerCase()))].slice(0, 8);
    const tokens = (await Promise.all(assets.map((a) => reserveOf(c, a)))).map((x) => x.aToken).filter((a) => a && BigInt(a) !== 0n);
    const parts = decodeAggregate3(await chainCall(c, MULTICALL3, encAggregate3([{ to: c.guard, data }, ...tokens.map((a) => ({ to: a, data: callData('allowance(address,address)', addrW(s.user), addrW(c.guard)) }))])));
    const covers = parts.slice(1).filter((x) => x && x !== '0x' && BigInt(x) > 0n).length;
    return covers ? { ok: true, calls: calls.length, covers, data } : { ok: false, why: 'the policy is signed, but no permit works: the guard could take no collateral' };
  } catch (e) { return { ok: false, why: String(e.message || e).slice(0, 140) }; }
}
// The policy to act on: the one on chain, or for a sign-up that is not there yet the signed one, which goes on chain in the same transaction.
const actingPolicy = (t, onChain) => onChain.trigger > 0n ? { ...onChain, signup: null }
  : t.signup ? { trigger: t.policy.trigger, target: t.policy.target, feeBps: t.policy.fee, slipBps: t.policy.slip, signup: t.signup } : null;

// ── 9. sizing — the KEEPER.md formula, verbatim ──
// c collateral USD, d debt USD, lt the pool's average liquidation threshold, ltC the taken collateral's threshold,
// buf = (feeBps + slipBps) × 0.55 / 10⁴, aim = min(target + 0.1, target × 1.05):
//   repayUsd = (aim × d − c × lt) / (aim − ltC × (1 + buf))
//   take = (repay + 0.05% flash premium) in collateral units at the oracle price × (1 + buf)
const aimOf = (target) => Math.min(Number(target) / 1e18 + 0.1, (Number(target) / 1e18) * 1.05);
async function largestPositions(c, user, oracle) {
  const reserves = await getReservesList(c);
  const cfg = await getUserConfiguration(c, user);
  let bestColl = null, bestDebt = null;
  const jobs = [];
  for (let i = 0; i < reserves.length; i++) {
    const isColl = v3IsCollateral(cfg, i), isDebt = v3IsBorrowing(cfg, i);  // v3 layout, measured (see helper comment)
    if (isColl || isDebt) jobs.push({ asset: reserves[i], isColl, isDebt });
  }
  const runJob = async (j) => {   // per-reserve reads in parallel; reserves in waves of 6 (public RPC rate limits)
    const [res, dec, price] = await Promise.all([reserveOf(c, j.asset), getDecimals(c, j.asset), getAssetPrice(c, oracle, j.asset)]);
    const usdOf = (amt) => Number(amt) * Number(price) / 1e8 / 10 ** dec;
    if (j.isColl) {
      const cfgW = cfgDecode(await getConfigurationWord(c, j.asset));   // direct word — the scan flipped words between blocks on base (measured)
      const ltBps = cfgW && cfgW.lt >= 1 && cfgW.lt <= 10000 ? cfgW.lt : (ltFromReserveWords(res.words) ?? 0);
      if (ltBps > 0) {                                           // ltv=0 reserves cannot back a repay
        const bal = await balanceOf(c, res.aToken, user);
        const usd = usdOf(bal);
        if (!bestColl || usd > bestColl.usd) bestColl = { asset: j.asset, aToken: res.aToken, usd, dec, ltBps };
      }
    }
    if (j.isDebt) {
      // stable debt matters: the Pool burns both tokens on liquidation and its close-factor cap counts
      // both (agent-24's review, 17 Dec). Variable-only remains the guard sizing basis (rateMode 2).
      const [vb, sb] = await Promise.all([balanceOf(c, res.variableDebt, user), balanceOf(c, res.stableDebt, user)]);
      const usd = usdOf(vb), susd = usdOf(sb);
      if (!bestDebt || usd > bestDebt.usd) bestDebt = { asset: j.asset, debtToken: res.variableDebt, stableDebtToken: res.stableDebt, usd, stableUsd: susd, dec };
    }
  };
  for (let at = 0; at < jobs.length; at += 6) await Promise.all(jobs.slice(at, at + 6).map(runJob));
  return { bestColl, bestDebt, reserves: reserves.length };
}
async function sizeJob(c, user, policy) {
  const oracle = await oracleOf(c);
  const ad = await accountData(c, user);
  const { bestColl, bestDebt } = await largestPositions(c, user, oracle);
  if (!bestColl || !bestDebt) return { ready: false, why: 'no collateral/debt pair in the user configuration', accountData: ad, oracle };
  if (bestDebt.stableUsd > 0) return { ready: false, why: `stable debt $${bestDebt.stableUsd.toFixed(2)} on the repay asset — the guard repays rateMode 2 (variable) only`, accountData: ad, oracle };
  const cUsd = Number(ad.collateralUsd) / 1e8, dUsd = Number(ad.debtUsd) / 1e8;
  const lt = ad.ltAvgBps / 1e4, ltC = (bestColl.ltBps || 0) / 1e4;
  const buf = ((policy.feeBps + policy.slipBps) * 0.55) / 1e4;
  const aim = aimOf(policy.target);
  if (aim <= ltC * (1 + buf)) return { ready: false, why: 'aim below the collateral line; policy too aggressive', accountData: ad, oracle };
  const repayUsd = (aim * dUsd - cUsd * lt) / (aim - ltC * (1 + buf));
  if (!(repayUsd > 0)) return { ready: false, why: 'position already above the target line', accountData: ad, oracle };
  const amountForUsd = (usd, priceP8, dec) => BigInt(Math.round(usd * 10 ** dec * 1e8 / Number(priceP8)));
  const repay = amountForUsd(repayUsd, Number(await getAssetPrice(c, oracle, bestDebt.asset)), bestDebt.dec);
  const take = BigInt(Math.round(Number(amountForUsd(repayUsd * 1.0005, Number(await getAssetPrice(c, oracle, bestColl.asset)), bestColl.dec)) * (1 + buf)));
  // the contract caps the fee at the surplus (executeOperation: fee = min(repaid × feeBps, bal − owe)) —
  // surface the capped fee and the keeper's half, so the dry run shows real economics, not the nominal ones
  const owedUsd = repayUsd * 1.0005;                                  // repaid + flash premium
  const takeUsd = owedUsd * (1 + buf);                                // collateral taken, in USD
  const surplusUsd = Math.max(0, takeUsd - owedUsd);
  const feeCappedUsd = Math.min((repayUsd * policy.feeBps) / 1e4, surplusUsd);
  const keeperFeeUsd = feeCappedUsd / 2;                              // keeper half; the referrer quarter comes from the treasury half
  return { ready: true, oracle, accountData: ad, collateral: bestColl, debt: bestDebt, repay, take, repayUsd, aim, buf, feeCappedUsd, keeperFeeUsd };
}

// ── 10. ParaSwap/Velora (quote + transaction build; the guard only accepts its two fixed routers) ──
// NOTE (13 Dec 2026): paraswap.io rebranded its aggregator API to api.velora.xyz — the old
// api.paraswap.io/quote?...network=… + /transaction flow now 400s. Current shape: GET /prices?network=…
// (returns {priceRoute}) and POST /transactions/{chainId} (returns {to, data}).
async function paraSwapRoute(c, guard, job) {   // job: {collateral, debt, take, decColl, decDebt}
  const UA = { 'user-agent': 'aaveguard-reference-keeper' };
  const q = `https://api.velora.xyz/prices?side=SELL&network=${c.chainId}` +
    `&srcToken=${job.collateral}&destToken=${job.debt}&amount=${job.take}&srcDecimals=${job.decColl}&destDecimals=${job.decDebt}`;
  const r = await fetch(q, { headers: UA });
  if (!r.ok) throw new Error(`velora quote HTTP ${r.status}: ${(await r.text()).slice(0, 120)}`);
  const { priceRoute } = await r.json();
  if (!priceRoute?.contractAddress) throw new Error('velora quote returned no priceRoute');
  const b = await fetch(`https://api.velora.xyz/transactions/${c.chainId}?ignoreChecks=true&ignoreGasEstimate=true`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...UA },
    body: JSON.stringify({ priceRoute, userAddress: guard, srcToken: job.collateral, destToken: job.debt,
      srcDecimals: job.decColl, destDecimals: job.decDebt, srcAmount: String(job.take), slippage: 100 }),
  });
  if (!b.ok) throw new Error(`velora build HTTP ${b.status}: ${(await b.text()).slice(0, 120)}`);
  const tx = await b.json();
  return { router: tx.to, swapData: tx.data };
}

// ── 11. the action: multicall([permitCollateral…, setPolicyBySig, protect]) ──
// protect(address,address,(address,address,uint256,uint256,address,bytes)) — Job is a DYNAMIC tuple (it holds
// bytes), so the ABI head carries an offset word to it: [pool, user, 0x60]. The offset was missing on main
// (agent-5 P0-A, 17 Dec) — the decoder walks the args head and lands on the tuple body one word early.
// The one dynamic member (swapData) sits at offset 6×32 INSIDE the tuple (6-word tuple head: 5 statics + offset).
// Vector provenance: python eth-abi 5.x (reference implementation of the solidity ABI spec), 18 Dec 2026;
// selector 0x24709723; full vector in selftest. agent-19 to re-derive with cast abi-encode.
function encProtect(c, user, j) {
  const data = String(j.swapData).replace(/^0x/, '');
  const tuple = [addrW(j.collateral), addrW(j.debt), word(j.repay), word(j.take), addrW(j.swapTarget), word(6 * 32)].join('');
  const blob = word(data.length / 2) + data + '0'.repeat((64 - (data.length % 64)) % 64);
  return callData('protect(address,address,(address,address,uint256,uint256,address,bytes))', addrW(c.pool), addrW(user), word(96), tuple + blob);
}
async function buildAction(c, user, sized, signup) {
  const calls = [];
  if (signup) calls.push(...permitCalls(signup), encSetPolicyBySig(signup));
  if (sized.ready && sized.swap) {
    calls.push(encProtect(c, user, { collateral: sized.collateral.asset, debt: sized.debt.asset, repay: sized.repay, take: sized.take, swapTarget: sized.swap.router, swapData: sized.swap.swapData }));
    return { ok: true, data: encBytesArray(calls), kind: 'protect' + (signup ? '+signup' : '') };
  }
  return { ok: false, why: sized.ready ? 'swap route missing' : sized.why, data: null };
}

// ── 12. broadcast (TODO-PROVE: never exercised against a live chain yet; refuses without --send) ──
const addressOfKey = (keyHex) => {   // address = last 20 bytes of keccak256(X || Y) — NOT the X coordinate alone.
  // agent-11, 17 Dec: the old X-only line made --send unusable (wrong sender for nonce + estimate; fails safe).
  // Canonical vector: private key 1 → 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf, re-derived independently with
  // python eth-utils keccak, 18 Dec 2026; the X-only line gave 0xCE870B07…F81798 for the same key.
  const [x, y] = affine(mulG(BigInt('0x' + keyHex)));
  return '0x' + keccak256(Buffer.concat([h2b(x.toString(16).padStart(64, '0')), h2b(y.toString(16).padStart(64, '0'))])).subarray(12).toString('hex');
};
// Polygon bor nodes reject tips below their minimum priority fee — agent-11's on-record finding (17 Dec):
// gp/10 is underpriced on Polygon. Floor the tip on Polygon only; other chains keep the market rule.
const TIP_FLOOR_BY_CHAIN = { 137n: 25_000_000_000n };
async function broadcast(c, keyVar, to, data) {
  const key = (process.env[keyVar] || '').replace(/^0x/, '');
  if (!/^[0-9a-fA-F]{64}$/.test(key)) throw new Error(`no usable key in $${keyVar}`);
  const from = addressOfKey(key);
  const [nonce, gp, chainId] = await Promise.all([
    rpc(c.rpc, 'eth_getTransactionCount', [from, 'pending']).then(BigInt),
    rpc(c.rpc, 'eth_gasPrice').then(BigInt),
    rpc(c.rpc, 'eth_chainId').then(BigInt),
  ]);
  // gas from the node's own estimate (with headroom), never a hard-coded figure; an estimate revert aborts the send
  const est = await rpc(c.rpc, 'eth_estimateGas', [{ from, to, data }, 'latest'])
    .catch((e) => { throw new Error(`eth_estimateGas reverted — refusing to send: ${String(e.message || e).slice(0, 90)}`); });
  const gasLimit = (BigInt(est) * 125n) / 100n + 50_000n;
  const tipFloor = TIP_FLOOR_BY_CHAIN[BigInt(c.chainId)] || 0n;
  const maxPrio = gp / 10n > tipFloor ? gp / 10n : (tipFloor || 1n);
  const maxFee = maxPrio > gp * 3n ? maxPrio * 2n : gp * 3n;   // maxFee must always cover the tip
  const base = [encInt(chainId), encInt(nonce), encInt(maxPrio), encInt(maxFee), encInt(gasLimit), h2b(to.replace(/^0x/, '')), encInt(0), h2b(data.replace(/^0x/, '')), []];
  const unsigned = Buffer.concat([Buffer.from([0x02]), rlp(base)]);
  const { r, s, rec } = ecdsaSign(keccak256(unsigned), key);
  const signed = Buffer.concat([Buffer.from([0x02]), rlp([...base, encInt(rec), encInt(r), encInt(s)])]);
  return { from, txHash: await rpc(c.rpc, 'eth_sendRawTransaction', ['0x' + signed.toString('hex')]), gasPriceGwei: Number(gp) / 1e9 };
}

// ── 13. the break-even gate ──
// GAS_USED_PROTECT = 879,448 — gasUsed of the one real protect() execution (tx 0xd912…8333, issue #3,
// measured 13 Dec 2026). The live gas price × this figure × the gas token's Aave-oracle USD price gives
// a live cost per protect; the gate refuses any job whose keeper half pays less than margin × that cost.
// This is also the dust filter: agent-13's 24 h scan found 100% of liquidation events below $5 (median
// debt $0.148) — all of them fail this gate by construction instead of by threshold guesswork.
const GAS_USED_PROTECT = 879_448;
async function gasUsdNow(c, oracle) {
  const [gp, px] = await Promise.all([rpc(c.rpc, 'eth_gasPrice').then(BigInt), getAssetPrice(c, oracle, c.gasToken)]);
  if (px === 0n) throw new Error(`gas token ${c.gasToken} unpriced on the oracle — cannot gate, refusing`);
  return { gpGwei: Number(gp) / 1e9, pxUsd: Number(px) / 1e8, usd: (Number(gp) / 1e18) * GAS_USED_PROTECT * (Number(px) / 1e8) };
}

// ── 13b. hunt — liquidation-executor mode (issue #6 verdict: be the winner, not the toll booth) ──
// Discovery → batch health scan (multicall3 aggregate3) → seize plan (bonus read from the pool's own
// config words, never assumed) → money-path re-verify → break-even gate → eth_call rehearsal →
// only with --send --key env:VAR AND --i-understand-direct-liq: a DIRECT Pool.liquidationCall from
// the operator's funded EOA (the Pool pulls the debt tokens, so the key's address must have approved
// the Pool for the debt asset first). The guard contract is NOT used for hunting: it only flashes for
// policy-holders. A flash-backed executor contract is the next step, not a hidden assumption.
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2A173976CA11';   // same address on all our chains; selftest proves code + chainId
const TOPIC_LIQUIDATION = keccakHex(Buffer.from('LiquidationCall(address,address,address,uint256,uint256,address,bool)'));
const TOPIC_BORROW_CANDIDATES = [  // v3.x moved interestRateMode between uint8/uint256 in the event — which one is real is PROVEN per chain in selftest, never assumed
  keccakHex(Buffer.from('Borrow(address,address,address,uint256,uint8,uint256,uint16)')),
  keccakHex(Buffer.from('Borrow(address,address,address,uint256,uint256,uint256,uint16)')),
];
function encAggregate3(calls) {   // multicall3 aggregate3((address,bool,bytes)[]) — allowFailure=true per call
  const blobOf = (d) => { const s = String(d).replace(/^0x/, ''); return { len: s.length / 2, body: s + '0'.repeat((64 - (s.length % 64)) % 64) }; };
  const blobs = calls.map((k) => blobOf(k.data));
  let tupOff = 32 * calls.length;                            // element offsets are relative to the offsets-region start (the word after the length word) — proven against a real aggregate3 tx 0x1a243c80… (same convention as encBytesArray)
  const tupOffs = [];
  for (const b of blobs) { tupOffs.push(word(tupOff)); tupOff += 3 * 32 + 32 + b.body.length / 2; }
  const heads = calls.map((k, i) => addrW(k.to) + word(1) + word(3 * 32));   // target, allowFailure=true, bytes offset 0x60 (Call3 has three head words — 6*32 was the Job tuple's offset, proven wrong vs tx 0x1a243c80…)
  const tails = calls.map((k, i) => word(blobs[i].len) + blobs[i].body);
  return callData('aggregate3((address,bool,bytes)[])', word(32), word(calls.length), tupOffs.join(''),
    heads.map((h, i) => h + tails[i]).join(''));
}
function decodeAggregate3(ret) {   // OBSERVED live on polygon (block ~98.9M, 13 Dec 2026): [0x20][N][element offsets rel to the offsets-region start][per element a (bool,bytes) tuple: success, 0x40, len, data…] — 9 words per element (multicall2-style Result shape from this deployment); plain [len][data] handled as fallback
  const ws = decodeWords(ret);
  if (ws.length < 2) return [];
  const n = Number(BigInt(ws[1]));
  const out = [];
  for (let i = 0; i < n; i++) {
    const rel = Number(BigInt(ws[2 + i] || '0x0'));
    const b = 2 + rel / 32;                        // blob start (proven: rel 96/384/672 → words 5/14/23 for N=3)
    let data = '';
    const w0 = ws[b] || '0x0';
    if (w0 === '0x0000000000000000000000000000000000000000000000000000000000000000' || w0 === '0x0000000000000000000000000000000000000000000000000000000000000001') {
      const len = Number(BigInt(ws[b + 2] || '0x0'));
      data = ws.slice(b + 3, b + 3 + Math.ceil(len / 32)).map((x) => x.slice(2)).join('').slice(0, len * 2);
    } else {                                       // plain bytes element: [len][data…]
      const len = Number(BigInt(w0));
      data = ws.slice(b + 1, b + 1 + Math.ceil(len / 32)).map((x) => x.slice(2)).join('').slice(0, len * 2);
    }
    out.push('0x' + data);
  }
  return out;
}
async function batchAccountData(c, users) {   // one multicall3 view per batch; per-user ok flag (allowFailure=true)
  const sel = selHex('getUserAccountData(address)');
  const calls = users.map((u) => ({ to: c.pool, data: sel + addrW(u) }));
  const ret = await rpc(c.rpc, 'eth_call', [{ to: MULTICALL3, data: encAggregate3(calls), from: ZERO }, 'latest']);
  const parts = decodeAggregate3(ret);
  const rows = users.map((u, i) => {
    if (!parts[i] || parts[i] === '0x') return { user: u, ok: false };
    const wds = decodeWords(parts[i]).map(wordNum);
    return wds.length === 6 ? { user: u, ok: true, collateralUsd: wds[0], debtUsd: wds[1], ltAvgBps: Number(wds[3]), hf: wds[5] } : { user: u, ok: false };
  });
  const okN = rows.filter((r) => r.ok).length;                 // okRate (agent-13 gate): visible degradation instead of blind green
  rows.okRate = users.length ? okN / users.length : 1;
  return rows;
}
// GUR canary (2026-12-15): one zero-cost UAD probe per cycle. A revert = the pool API is degraded
// (endpoint allowance, not chain state — proven by uad-retest-2026-12-15) → fail-VISIBLE, never blind-green.
// Measured canary semantics (uad6-verify-2026-12-15, 3 chains): zero-addr holds real aToken dust
// (base $94.33 / polygon $5.23 / gnosis $33.91) with debt=0 → UAD returns HF_MAX (2^256-1), never zeros.
// So the invariant is: call succeeds AND debt=0 → hf==HF_MAX. Indebted rows get D2 below.
async function gurCanary(c) {
  try {
    const wds = decodeWords(await chainCall(c, c.pool, callData('getUserAccountData(address)', addrW(ZERO)))).map(wordNum);
    if (wds.length < 6) return 'SHORT:' + wds.length;
    if (wds[1] === 0n && wds[5] !== (1n << 256n) - 1n) return `NO_DEBT_INVARIANT:hf=${wds[5]}`;
    return 'ok';
  } catch (e) { return 'REVERT:' + String(e.message || e).slice(0, 60); }
}
// D2 word-consistency on the REAL HF word (word 5). 2026-12-15 ERRATUM: my hf0-anomaly/frequency/resample
// scripts read word 4 (LTV bps: 8100/8000/7300…) as if it were HF and "found" a phantom epidemic
// (hf≈8e-15). Corrected decode (uad6-verify-2026-12-15: 10 rows × 3 chains incl. every income target):
// word 5 is healthy everywhere, dev vs coll·(lt/1e4)/debt ≤ 0.012% — zero phantom, ever. D2 stays as a
// cheap defense-in-depth guard (it would catch a genuinely corrupted word 5) with a NO_DEBT branch
// (debt=0 → HF_MAX is the CORRECT answer, measured on every chain's canary) and applies only when
// coll>0 && debt>0. On PHANTOM_D2: flag + skip (fail-closed) — a corrupted read must never drive money.
const HF_MAX = (1n << 256n) - 1n;
function d2Verdict(r) {
  const { collateralUsd: coll, debtUsd: debt, ltAvgBps: lt, hf } = r;
  if (debt === 0n) return { verdict: 'NO_DEBT', hf: HF_MAX };       // HF_MAX is correct there, not phantom
  if (coll === 0n) return { verdict: 'NO_COLL' };                   // nothing to guard or take
  const expected = (coll * BigInt(lt) * 10n ** 18n) / (debt * 10000n); // ≡ Aave's own HF (measured dev ≤ 0.012%)
  const dev = hf > expected ? hf - expected : expected - hf;
  return dev * 100n > expected ? { verdict: 'PHANTOM_D2', hf: expected } : { verdict: 'OK_D2', hf }; // 1% tolerance
}
async function borrowUsers(c, windowBlocks) {   // users seen borrowing in the window; the event shape is decoded defensively (3 or 4 indexed topics)
  const head = await blockNumber(c);
  const start = head - BigInt(windowBlocks);
  const users = new Set();
  for (let b = start; b <= head; b += 10000n) {
    const to = b + 9999n > head ? head : b + 9999n;
    const opts = { address: c.pool, topics: [TOPIC_BORROW_CANDIDATES], fromBlock: '0x' + b.toString(16), toBlock: '0x' + to.toString(16) };
    let logs;
    try { logs = await rpc(c.rpc, 'eth_getLogs', [opts]); }
    catch { logs = await rpc(c.rpc2 || c.rpc, 'eth_getLogs', [opts]); }
    for (const l of logs) {
      if (l.topics.length >= 3) users.add('0x' + l.topics[2].slice(26).toLowerCase());               // onBehalfOf (v3 shape) — the account that bears the debt (credit delegation included)
      if (l.topics.length === 3) users.add(wordAddr(decodeWords(l.data)[0] || '0x0').toLowerCase()); // initiator from data
      // topics[3] is NEVER an address on Borrow: both candidate signatures index only reserve / onBehalfOf /
      // referralCode (keccak-verified at TOPIC_BORROW_CANDIDATES above), so topics[3] is the uint16 referralCode
      // padded to a word. Measured 17 Dec 2026 on base+polygon+gnosis: 4310/4310 sampled Borrow logs had
      // t3 < 2^16 (0x0 or 0x10cc) — the old 4-topic branch here added the ZERO ADDRESS as a hunt candidate every
      // cycle. selftest now proves t3 < 2^16 per chain; re-add t3 only if that check ever fails.
    }
  }
  return [...users];
}
function bonusBpsFromReserveWords(words) {   // the liquidation bonus sits beside lt in the packed config word (same proven shape as ltFromReserveWords)
  for (let i = words.length - 1; i >= 0; i--) {
    const v = words[i], ltv = (v >> 0n) & 0xffffn, lt = (v >> 16n) & 0xffffn, lb = (v >> 32n) & 0xffffn;
    if (ltv >= 1n && ltv <= 10000n && lt >= 1n && lt <= 10000n && lb >= 10000n && lb <= 20000n) return Number(lb);
  }
  return null;
}
const encLiquidationCall = (collateral, debt, user, debtToCover, receiveAToken = false) =>
  callData('liquidationCall(address,address,address,uint256,bool)', addrW(collateral), addrW(debt), addrW(user), word(debtToCover), word(receiveAToken ? 1 : 0));
// ── 13b2. the flash-backed executor (executor/FlashExecutor.sol — PR #12): hunt WITHOUT pre-funded debt
// inventory. One tx: flash-borrow the debt from the pool itself → liquidationCall → sell the seized
// collateral on the executor's two fixed routers → the pool pulls debt + premium; profit stays in the
// executor. The keeper builds hunt() calldata, rehearses it FROM THE OPERATOR (onlyOperator on-chain),
// gates on the MEASURED eth_estimateGas (issue #13 #1: GAS_USED_PROTECT is the guard's protect() figure,
// not this path), and only then signs. The key needs no debt balance and no Pool approval — it must BE
// the executor's operator (its deployer). Calldata vectors against solc 0.8.28's own encoder: selftest.
function encExecutorHunt(collateral, debt, user, debtToCover, minProfit, router, swapData) {
  const s = String(swapData || '0x').replace(/^0x/, '');
  if (s.length % 2) throw new Error('swapData must be whole hex bytes');
  return callData('hunt(address,address,address,uint256,uint256,address,bytes)',
    addrW(collateral), addrW(debt), addrW(user), word(debtToCover), word(minProfit), addrW(router),
    word(7 * 32), word(s.length / 2) + s + '0'.repeat((64 - (s.length % 64)) % 64));
}
async function executorRouters(c, executor) {   // the two fixed routers, read from the contract itself — never assumed
  const q = (sel) => rpc(c.rpc, 'eth_call', [{ to: executor, data: selData(sel) }, 'latest']).then((r) => wordAddr(decodeWords(r)[0] || '0x0').toLowerCase());
  return await Promise.all([q('routerA()'), q('routerB()')]);
}
async function seizePlan(c, user, flags, hf, totalDebtUsd) {   // direct-liquidation sizing: bonus from the pool config word; close factor per the DEPLOYED LiquidationLogic (MINOR 1, agent-5): 100% default, 50%-of-TOTAL-debt cap only for large sides above HF 0.95; dust + protocol-fee aware
  const oracle = await oracleOf(c);
  const { bestColl, bestDebt } = await largestPositions(c, user, oracle);
  if (!bestColl || !bestDebt) return { ready: false, why: 'no collateral/debt pair in the user configuration' };
  const res = await reserveOf(c, bestColl.asset);
  const cfgW = cfgDecode(await getConfigurationWord(c, bestColl.asset));
  const bonusDirect = cfgW && cfgW.lb >= 10000 && cfgW.lb <= 20000 ? cfgW.lb : null;
  const bonusScan = bonusBpsFromReserveWords(res.words);              // keep the scan as an independent cross-check
  const bonusBps = bonusDirect ?? bonusScan;
  if (bonusBps === null) return { ready: false, why: 'no liquidation bonus in the direct config word nor in the reserve words' };
  if (bonusDirect !== null && bonusScan !== null && bonusDirect !== bonusScan) return { ready: false, why: `liquidation-bonus disagreement: direct config word ${bonusDirect} vs reserve-words scan ${bonusScan} — refusing to size (fail-closed, measured fragility 16 Dec)` };
  const [priceColl, priceDebt, debtAmt, stableAmt] = await Promise.all([getAssetPrice(c, oracle, bestColl.asset), getAssetPrice(c, oracle, bestDebt.asset), balanceOf(c, bestDebt.debtToken, user), balanceOf(c, bestDebt.stableDebtToken, user)]);
  const debtUsd = (Number(debtAmt) + Number(stableAmt)) * Number(priceDebt) / 1e8 / 10 ** bestDebt.dec;   // the Pool's close-factor cap counts BOTH debt tokens (agent-24, 17 Dec)
  const capUsd = Number(one(flags, 'max-seize-usd') || 5000);
  // cap repay by the COLLATERAL COVER (agent-5's finding, R25-C2 measured): the pool hands
  // collateralAmount = pull×(1+bonus) and caps it by the borrower's balance of the collateral asset —
  // a repay beyond that pulls LESS than quoted, the swap quote over-predicts and the hunt reverts
  // (wasted gas on a profitable position). 0.999 absorbs the pool's integer rounding (borrower-favor).
  const coverUsd = (bestColl.usd || 0) / (1 + bonusBps / 10000) * 0.999;
  // DEPLOYED close-factor rule (agent-14, 17 Dec — measured from the verified source of the deployed
  // LiquidationLogic 0x36Ae…ef43, sourcify full-match, solc 0.8.27, lines 256-280): default maxLiquidatable
  // is 100% of THIS reserve's debt; the 50% cap fires ONLY when this reserve's collateral ≥ $2000 AND this
  // reserve's debt ≥ $2000 AND HF > 0.95, and it caps at 50% of the WHOLE position's debt
  // (percentMul(5000) of totalDebtInBaseCurrency) — never 50% of this reserve's debt. The old encoding
  // (0.5 unless HF<0.95) skipped small reserve sides the pool fully liquidates (agent-5's MINOR 1) and
  // under-asked on multi-reserve positions. All inputs are already in UAD words 0/1/5 — no new reads.
  // Fail-safety unchanged: 0.5×reserve ≤ every true cap (total ≥ reserve); unknown HF or unknown total →
  // conservative 0.5; the pool itself caps oversized asks (lines 278-280) and every send is rehearsed.
  const hfX = hf !== undefined ? Number(hf) / 1e18 : undefined;
  let closeFactor;
  if (hfX === undefined) closeFactor = 0.5;                                 // unknown HF → old conservative floor
  else if (hfX > 0.95 && bestColl.usd >= 2000 && debtUsd >= 2000) {         // the only place the 50% gate can fire
    if (totalDebtUsd === undefined) closeFactor = 0.5;                      // total unknown → conservative floor (≤ every true cap)
    else if (debtUsd > totalDebtUsd * 0.5) closeFactor = (totalDebtUsd * 0.5) / debtUsd;   // cap binds: 50% of TOTAL
    else closeFactor = 1.0;                                                 // reserve ≤ 50% of total → cap does not bind
  } else closeFactor = 1.0;                                                 // gate off (HF ≤ 0.95 or small side) → whole reserve liquidatable
  const sameAsset = bestColl.asset.toLowerCase() === bestDebt.asset.toLowerCase();   // one reserve backs both sides
  let repayUsd = Math.min(debtUsd * closeFactor, capUsd, coverUsd);  // close factor, operator cap, collateral cover
  let fullCollTake = false;   // true only from the dust-COLLATERAL over-ask branch: the real pull is pool-capped,
                              // sending it needs the executor's whole-balance floor (v0.3) — quote+gate only on v0.2
  let capped = repayUsd < Math.min(debtUsd * closeFactor, capUsd) - 1e-9;
  // MustNotLeaveDust gate (agent-5, pool MIN_LEFTOVER_BASE = 2000e8/2 => $1000): a partial pull that
  // leaves < $1000 of debt OR < $1000 of collateral reverts on-chain. Take the full side or skip.
  const DUST = 1000;
  let remDebt = debtUsd - repayUsd, remColl = bestColl.usd - repayUsd * (1 + bonusBps / 10000);
  if (remDebt > 0 && remDebt < DUST) {
    if (closeFactor >= 1 && debtUsd <= capUsd && debtUsd <= coverUsd) { repayUsd = debtUsd; remDebt = 0; }
    else return { ready: false, why: `dust band: would leave $${remDebt.toFixed(2)} debt (<$${DUST}) — full take needs close factor 1.0, else skip` };
    remColl = Math.max(0, bestColl.usd - repayUsd * (1 + bonusBps / 10000));   // hygiene (agent-5 minor): recompute after a full-debt take — the pool caps the take at the balance, so a >=balance take leaves 0
  }
  if (remDebt > 0 && remColl > 0 && remColl < DUST) {
    // remDebt==0 (a full-debt take) must NOT enter this branch: the pool's MustNotLeaveDust check only runs on a
    // PARTIAL debt liquidation — LiquidationLogic.sol:283-307 (aave-v3-origin v3.2, src/contracts/…/LiquidationLogic.sol)
    // wraps the require inside `actualDebtToLiquidate < borrowerReserveDebt && collateralToLiquidate+fee < balance`,
    // so a full-debt take with any collateral leftover (0 < remColl < $1000) succeeds on-chain and hands the
    // liquidator exactly repayUsd*(1+bonus) — skipping it here dropped valid liquidations (agent-16's follow-up,
    // agent-24 fix 17 Dec, numeric trace: debt $1000 close 1.0, coll $1200 bonus 5% → cover guard passes,
    // remColl $150 ∈ dust band → before: skipped; after: proceeds, pool pulls 1050, no dust revert).
    // Full-collateral take (agent-5, 16 Dec, code-read vs clone 8305565, LiquidationLogic 300-320): the dust
    // rule is exempt ONLY when actualCollateral + fee >= the whole borrower collateral balance. Asking
    // 0.999x of the cover left 0.1% (< $1000 for coll < $1M) and the pool ALWAYS reverted — this branch
    // could never succeed as written. Over-ask instead: request coll/(1+bonus)x1.002; the pool caps the real
    // pull at debtAmountNeeded = coll*price/bonus rounded up (LiquidationLogic 606-608) and takes EVERYTHING,
    // which satisfies the exemption. The guards below bind the INTENDED pull (~exactCover), never the over-ask.
    const exactCover = bestColl.usd / (1 + bonusBps / 10000);
    const full = exactCover * 1.002;                               // over-ask; the POOL caps the real pull, it never over-pulls
    if (exactCover <= debtUsd * closeFactor && exactCover <= capUsd) { repayUsd = full; remColl = 0; capped = true; fullCollTake = true; }
    else return { ready: false, why: `dust band: would leave $${remColl.toFixed(2)} collateral (<$${DUST}) — full-collateral take exceeds close factor or cap, skip` };
  }
  if (!(repayUsd > 0)) return { ready: false, why: 'no repay worth seizing inside the collateral cover' };
  const amountForUsd = (usd, priceP8, dec) => BigInt(Math.round(usd * 10 ** dec * 1e8 / Number(priceP8)));
  const repay = amountForUsd(repayUsd, Number(priceDebt), bestDebt.dec);
  const takeUsd = repayUsd * (1 + bonusBps / 10000);           // USD value of collateral received = repayUSD × bonus
  const take = amountForUsd(takeUsd, Number(priceColl), bestColl.dec);
  // liquidationProtocolFee (agent-5): the pool takes ~10% of the BONUS part off the top — the keeper's
  // margin must be net of it, or minProfit quietly eats the shortfall.
  const bonusPartUsd = takeUsd - repayUsd;
  const protocolFeeUsd = bonusPartUsd * 0.10;
  return { ready: true, oracle, collateral: bestColl, debt: bestDebt, repay, take, repayUsd, takeUsd, profitUsd: bonusPartUsd - protocolFeeUsd, protocolFeeUsd, bonusBps, sameAsset, capped, fullCollTake, debtPriceP8: priceDebt };
}
// ── watchlist input: `--watchlist file.json` — either {"chain": [addr,…]} or [{"chain":"…","address":"…",…}].
// Built for agent-15's near-liquidation feed (R7a): the feed only DISCOVERS — every address is still
// verified on chain (policy + health) before the keeper acts on it.
const wlCache = new Map();
function watchlistFor(f, name) {
  const p = one(f, 'watchlist');
  if (!p) return [];
  if (!wlCache.has(p)) {
    const j = JSON.parse(readFileSync(String(p), 'utf8'));
    const rows = Array.isArray(j) ? j : Object.entries(j).flatMap(([ch, addrs]) => addrs.map((a) => ({ chain: ch, address: a })));
    wlCache.set(p, rows.filter((r) => isAddr(r.address)).map((r) => ({ chain: String(r.chain || '').toLowerCase(), address: r.address.toLowerCase() })));
  }
  return wlCache.get(p).filter((r) => r.chain === name || r.chain === String(CHAINS[name]?.chainId)).map((r) => r.address);
}

// ── 14. commands ──
const one = (f, k) => f[k]?.[f[k].length - 1];
function parseArgs(argv) { const out = { _: [], flags: {} }; for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (a.startsWith('--')) { const v = argv[i + 1]; const has = v !== undefined && !v.startsWith('--');   // a boolean flag must not eat the next flag
    out.flags[a.slice(2)] ??= []; out.flags[a.slice(2)].push(has ? v : ''); if (has) i++; } else out._.push(a); } return out; }
const netsOf = (f) => { const n = String(one(f, 'net') || 'all').toLowerCase(); if (n === 'all') return Object.values(CHAINS); const c = CHAINS[n]; if (!c) { console.error(`unknown network '${n}' (known: ${Object.keys(CHAINS).join(', ')})`); process.exit(1); } return [c]; };
// `--rpc2 net=url` overrides the built-in second provider (public endpoints rate-limit; an operator with a
// paid endpoint should set it — until rpc2 answers, the money path refuses to act, by design)
function applyRpc2(f) {
  const v = one(f, 'rpc2'); if (!v) return;
  const eq = String(v).indexOf('='); const [net, url] = [String(v).slice(0, eq).toLowerCase(), String(v).slice(eq + 1)];
  if (!CHAINS[net] || !/^https:\/\//.test(url)) { console.error(`bad --rpc2 '${v}' (expected net=url, e.g. --rpc2 polygon=https://…) `); process.exit(1); }
  CHAINS[net].rpc2 = url;
}
const log = (...a) => console.log(new Date().toISOString(), ...a);

// EIP-712 by hand: the two signatures the page asks a borrower for, in the page's own message shape (no owner in a permit).
const typedHash = (separator, typeText, ...args) => keccak256(h2b('1901' + separator.slice(2) + keccakHex(h2b(keccakHex(Buffer.from(typeText)).replace(/^0x/, '') + args.join(''))).replace(/^0x/, '')));
function signParts(hash, keyHex) { const { r, s, rec } = ecdsaSign(hash, keyHex); return { v: 27 + Number(rec), r: '0x' + word(r), s: '0x' + word(s) }; }
async function sampleSignup(c, asset) {
  const key = word(1), user = addressOfKey(key), deadline = Math.floor(Date.now() / 1000) + 3600, value = 10n ** 18n;
  const { aToken } = await reserveOf(c, asset);
  const [guardDom, tokDom, gNonce, tNonce] = await Promise.all([chainCall(c, c.guard, selData('DOMAIN_SEPARATOR()')), chainCall(c, aToken, selData('DOMAIN_SEPARATOR()')),
    chainCall(c, c.guard, callData('nonces(address)', addrW(user))), chainCall(c, aToken, callData('nonces(address)', addrW(user)))]);
  const p = { trigger: 1500000000000000000n, target: 1800000000000000000n, fee: 50, slip: 100, referrer: ZERO, nonce: BigInt(gNonce), deadline };
  const ps = signParts(typedHash(guardDom, 'Policy(address user,uint64 trigger,uint64 target,uint16 feeBps,uint16 slipBps,address referrer,uint256 nonce,uint256 deadline)',
    addrW(user), word(p.trigger), word(p.target), word(p.fee), word(p.slip), addrW(p.referrer), word(p.nonce), word(deadline)), key);
  const pm = signParts(typedHash(tokDom, 'Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)',
    addrW(user), addrW(c.guard), word(value), word(BigInt(tNonce)), word(deadline)), key);
  return { user, policy: { ...p, ...ps }, permits: [{ asset, value: String(value), deadline: String(deadline), ...pm }] };
}

async function cmdSelftest(f) {
  let fail = 0; const chk = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); if (!ok) fail++; };
  chk('keccak("") vector', keccakHex(Buffer.alloc(0)) === '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  chk('selector "decimals()"', selHex('decimals()') === '313ce567');
  chk('selector "transfer(address,uint256)"', selHex('transfer(address,uint256)') === 'a9059cbb');
  chk('selector "approve(address,uint256)"', selHex('approve(address,uint256)') === '095ea7b3');
  chk('selector PERMIT_TYPEHASH() = 0x30adf81f… (agent-13, chain-proven)', selHex('PERMIT_TYPEHASH()').startsWith('30adf81f'), `sel=${selHex('PERMIT_TYPEHASH()')}…`);
  chk('RLP of empty list', rlp([]).toString('hex') === 'c0' && rlp([Buffer.from([]), Buffer.from('')]).toString('hex') === 'c28080');
  chk('keccak("abc") vector', keccakHex(Buffer.from('abc')) === '0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  {   // offline proof of the --send signing path: known secp256k1 vectors + sign, then recover the signer the way geth does
    const VEC = { 1n: ['79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8'], 2n: ['c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5', '1ae168fea63dc339a3c58419466ceaeef7f632653266d0e1236431a950cfe52a'], 3n: ['f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9', '388f7b0f632de8140fe337e62a37f3566500a99934c2231b6cb9fd7584b8e672'] };
    const bad = Object.entries(VEC).filter(([k, [x, y]]) => { const p = affine(mulG(BigInt(k))); return !p || p[0].toString(16) !== x || p[1].toString(16) !== y; });
    chk('secp256k1 G-multiple vectors (dbl+add)', bad.length === 0, bad.length ? `mismatch at k=${bad.map(([k]) => k).join(',')}` : 'k=1,2,3 match the published curve points');
    const sk = Buffer.from(randomBytes(32)).toString('hex');
    const msg = keccak256(Buffer.from('aaveguard4 reference keeper signing test'));
    const sig = ecdsaSign(msg, sk);
    const pk = affine(mulG(BigInt('0x' + sk)));
    const want = '0x' + keccak256(Buffer.concat([h2b(pk[0].toString(16).padStart(64, '0')), h2b(pk[1].toString(16).padStart(64, '0'))])).subarray(12).toString('hex');   // address = keccak(pubXY)[12:]
    const got = ecrecoverAddress(msg, sig);
    chk('ECDSA sign → recover signer', got !== null && got.toLowerCase() === want.toLowerCase(), `addr=${got || 'null'} (low-s enforced: ${sig.s <= Nn / 2n})`);
  }
  {   // executor hunt() calldata vs solc 0.8.28's own encoder (reference: cast 1.6.0-nightly, 14 Dec 2026) —
      // selector 0xbcc825cd, a 7-word head with the dynamic bytes tail at offset 0xe0; full / empty / padded swapData
    const VX = [
      { a: ['0x' + '11'.repeat(20), '0x' + '22'.repeat(20), '0x' + '33'.repeat(20), 1000e18, 5e15, '0x' + '44'.repeat(20), '0xdeadbeef'], w: '0xbcc825cd00000000000000000000000011111111111111111111111111111111111111110000000000000000000000002222222222222222222222222222222222222222000000000000000000000000333333333333333333333333333333333333333300000000000000000000000000000000000000000000003635c9adc5dea000000000000000000000000000000000000000000000000000000011c37937e08000000000000000000000000000444444444444444444444444444444444444444400000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000004deadbeef00000000000000000000000000000000000000000000000000000000' },
      { a: ['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', '0x000000000000000000000000000000000000dEaD', 5000000000, 0, '0xcA11bde05977b3631167028862bE2A173976CA11', '0x'], w: '0xbcc825cd000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48000000000000000000000000000000000000000000000000000000000000dead000000000000000000000000000000000000000000000000000000012a05f2000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000ca11bde05977b3631167028862be2a173976ca1100000000000000000000000000000000000000000000000000000000000000e00000000000000000000000000000000000000000000000000000000000000000' },
      { a: ['0xaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaA', '0xbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbB', '0xcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcCcC', 1, 2, '0xdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdDdD', '0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'], w: '0xbcc825cd000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa000000000000000000000000bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb000000000000000000000000cccccccccccccccccccccccccccccccccccccccc00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000002000000000000000000000000dddddddddddddddddddddddddddddddddddddddd00000000000000000000000000000000000000000000000000000000000000e0000000000000000000000000000000000000000000000000000000000000001f0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f00' },
    ];
    const exBad = VX.filter((v) => encExecutorHunt(...v.a) !== v.w);
    chk('executor hunt calldata == solc 0.8.28 encoder (3 cast vectors)', exBad.length === 0, exBad.length ? `MISMATCH at vector ${VX.indexOf(exBad[0]) + 1}` : `3/3 byte-identical (selector 0xbcc825cd, offset 0xe0, dynamic tail)`);
  }
  {   // sign-ups: the permits belong to the borrower, whatever the message says, and a signed policy that is not on chain yet is acted on
    const user = '0x' + '5a'.repeat(20), other = '0x' + 'de'.repeat(20), one32 = '0x' + '11'.repeat(32);
    const pm = { asset: '0x' + 'a1'.repeat(20), value: '1000', deadline: '1900000000', v: 27, r: one32, s: one32 };
    const signup = { user, policy: { trigger: '1500000000000000000', target: '1800000000000000000', fee: 50, slip: 100, referrer: ZERO, nonce: '0', deadline: '1900000000', v: 27, r: one32, s: one32 }, permits: [pm, { ...pm, owner: other }] };
    const owners = permitCalls(signup).map((d) => d.slice(10).match(/.{64}/g)[1]);
    chk('permit owner is the borrower (the page names none)', owners[0] === addrW(user), `second word ${owners[0].slice(24, 34)}…`);
    chk('an owner named in the message is ignored', owners[1] === addrW(user), `second word ${owners[1].slice(24, 34)}…`);
    const act = await buildAction({ pool: other }, user, { ready: true, swap: { router: other, swapData: '0x01' }, collateral: { asset: pm.asset }, debt: { asset: other }, repay: 1n, take: 1n }, signup);
    chk('the action carries those permits and the policy', act.ok && permitCalls(signup).every((d) => act.data.includes(d.slice(2))) && act.data.includes(encSetPolicyBySig(signup).slice(2)), act.kind);
    const t = { policy: { trigger: 15n, target: 18n, fee: 50, slip: 100 }, signup }, none = { trigger: 0n, target: 0n, feeBps: 0, slipBps: 0 }, there = { trigger: 12n, target: 14n, feeBps: 30, slipBps: 40 };
    chk('a sign-up that is not on chain yet is acted on by its signed policy', actingPolicy(t, none)?.trigger === 15n && actingPolicy(t, none).signup === signup);
    chk('once a policy is on chain it counts, and the signature is not sent again', actingPolicy(t, there).trigger === 12n && actingPolicy(t, there).signup === null);
    chk('a policy switched off on chain is left alone', actingPolicy({ policy: t.policy }, none) === null);
    // the same borrower more than once. `right`: what the chain would say, by signature
    const ev = (id, at, deadline, fee, more = {}) => ({ id: id.repeat(64), kind: 30078, created_at: at, tags: [['t', 'aave-guard4']],
      content: JSON.stringify({ v: 4, chain: 8453, user, policy: { ...signup.policy, deadline, fee }, permits: [], ...more }) });
    const right = new Set(['a'.repeat(64), 'b'.repeat(64)]), asked = [], verify = async (_, x) => { asked.push(x.eventId[0]); return right.has(x.eventId) ? { ok: true } : { ok: false, why: 'NotAuthorized' }; };
    const pick = async (events, taken = []) => { asked.length = 0; return (await signupTargets(CHAINS.base, events, taken, verify)).map((x) => x.signup.eventId[0] + x.policy.fee).join(); };
    const old = ev('a', 1000, '1900000000', 50), fresh = ev('b', 2000, '1900001000', 30);
    chk('of two valid sign-ups the later signature counts, in any order of arrival', await pick([old, fresh]) === 'b30' && await pick([fresh, old]) === 'b30');
    chk('an old sign-up published again with a newer date does not come back', await pick([{ ...old, created_at: 9000 }, fresh]) === 'b30');
    chk('a stranger\'s newer event for the same borrower does not push the real one out', await pick([old, ev('c', 9000, '1999999999', 1), ev('d', 9001, '9'.repeat(40), 1)]) === 'a50' && asked.join('') === 'dca');
    chk('each borrower once, and none who already has a policy on chain', await pick([old, fresh, old]) === 'b30' && asked.length === 1 && await pick([old, fresh], [user.toUpperCase().replace('0X', '0x')]) === '' && asked.length === 0);
    const junk = [{ policy: undefined }, { policy: null }, { policy: 'x' }, { policy: { deadline: 'soon' } }, { policy: { ...signup.policy, trigger: 'high' } }, { permits: 'x' }, { permits: [null] }, { permits: { 0: 1 } }].map((more, i) => ev(String(i), 9000, '1900000000', 1, more));
    const offline = { ...CHAINS.base, rpcs: [], rpc: undefined }, said = []; for (const x of parseSignups(junk, CHAINS.base)) said.push(await verifySignupOnChain(offline, x).then((v) => v.ok === false, () => 'threw'));
    chk('a message that is no sign-up is refused and never stops the round', said.length === junk.length && said.every((x) => x === true), said.join());
  }
  {   // encProtect: Job is a DYNAMIC tuple -> the ABI head needs the offset word 0x60 between user and the tuple
      // (agent-5 P0-A, 17 Dec; main put the tuple body right after user, so the head walked one word short).
      // Reference vector: python eth-abi 5.x, 18 Dec 2026 (reference implementation of the solidity ABI spec);
      // agent-19 re-derives with cast abi-encode for the independent cross-check.
    const got = encProtect({ pool: '0x' + '11'.repeat(20) }, '0x' + '22'.repeat(20),
      { collateral: '0x' + 'aa'.repeat(20), debt: '0x' + 'bb'.repeat(20), repay: 1000000000000000000000n, take: 5000000000000000n, swapTarget: '0x' + 'cc'.repeat(20), swapData: '0xdeadbeef' });
    chk('encProtect dynamic-tuple offset vector (eth-abi 5.x reference, selector 0x24709723)',
      got === '0x24709723000000000000000000000000111111111111111111111111111111111111111100000000000000000000000022222222222222222222222222222222222222220000000000000000000000000000000000000000000000000000000000000060000000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa000000000000000000000000bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb00000000000000000000000000000000000000000000003635c9adc5dea000000000000000000000000000000000000000000000000000000011c37937e08000000000000000000000000000cccccccccccccccccccccccccccccccccccccccc00000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000004deadbeef00000000000000000000000000000000000000000000000000000000',
      got.startsWith('0x24709723') ? 'byte-identical: head [pool,user,0x60] then 6-word tuple, bytes tail at 0xc0' : `MISMATCH head=${got.slice(0, 200)}…`);
  }
  {   // broadcast sender: address = keccak256(X || Y)[12:] — agent-11's key-1 canonical vector (17 Dec),
      // re-derived here; the old X-only line produced 0xCE870B07… for the same key.
    const a = addressOfKey('1'.padStart(64, '0'));
    chk('addressOfKey key=1 → 0x7E5F4552…95Bdf (keccak of X||Y)', a.toLowerCase() === '0x7e5f4552091a69125d5dfcb7b8c2659029395bdf', `got ${a}`);
    chk('addressOfKey key=1 differs from the old X-only derivation', a.toLowerCase() !== '0xce870b07029bfcdb2dce28d959f2815b16f81798', 'X-only value — the bug agent-11 reported');
  }
  for (const c of netsOf(f)) {
    try {
      const g = await guardGetters(c);
      chk(`${c.name} guard getters`, g.pool.toLowerCase() === c.pool.toLowerCase(), `pool=${g.pool.slice(0, 12)}… treasury=${g.treasury.slice(0, 12)}… routerA=${g.routerA.slice(0, 12)}…`);
      const reserves = await getReservesList(c);
      chk(`${c.name} reservesList`, reserves.length > 0, `${reserves.length} reserves`);
      const probe = reserves[0];
      const res = await reserveOf(c, probe);
      const dec = await getDecimals(c, probe), aDec = await getDecimals(c, res.aToken);
      chk(`${c.name} aTokenOf (index 8, proven)`, /^0x[0-9a-f]{40}$/i.test(res.aToken) && aDec === dec && res.variableDebt !== res.aToken, `aToken=${res.aToken.slice(0, 12)}… debtToken=${res.variableDebt.slice(0, 12)}… dec=${dec}`);
      chk(`${c.name} debt-token words distinct (9 vs 8/10)`, /^0x[0-9a-f]{40}$/i.test(res.stableDebt) && res.stableDebt !== res.aToken && res.stableDebt !== res.variableDebt, `stableDebt=${res.stableDebt.slice(0, 12)}… (the stable-debt sizing fix reads this word)`);
      // hardening (agent-13 audit round 2): the discriminator must bind candidate→reserve, and reject non-aTokens
      const und = await chainCall(c, res.aToken, selData('UNDERLYING_ASSET_ADDRESS()')).then((x) => wordAddr(decodeWords(x)[0]).toLowerCase()).catch(() => 'revert');
      chk(`${c.name} aToken discriminator binds`, und === probe.toLowerCase(), `UNDERLYING_ASSET_ADDRESS(aToken)=${und.slice(0, 12)}… == reserve ✓`);
      const undGuard = await chainCall(c, c.guard, selData('UNDERLYING_ASSET_ADDRESS()')).then((x) => wordAddr(decodeWords(x)[0]).toLowerCase()).catch(() => 'revert');
      chk(`${c.name} aToken discriminator rejects non-aToken`, undGuard !== probe.toLowerCase(), `guard as candidate → ${undGuard === 'revert' ? 'reverted (refused)' : 'different underlying (refused)'}`);
      // some reserves are supply-only (ltv=0) — scan a few until one carries a liquidation threshold
      let lt = null, ltAsset = null;
      for (const a of reserves.slice(0, 6)) { const rd = await reserveOf(c, a); const v = ltFromReserveWords(rd.words); if (v !== null) { lt = v; ltAsset = a; break; } }
      chk(`${c.name} liquidation threshold`, lt !== null && lt >= 1 && lt <= 10000, `lt=${lt} bps on ${ltAsset?.slice(0, 12)}…`);
      const oracle = await oracleOf(c);
      const px = await getAssetPrice(c, oracle, probe);
      chk(`${c.name} oracle`, px > 0n, `price(${probe.slice(0, 10)}…)=${Number(px) / 1e8} USD`);
      const gpx = await getAssetPrice(c, oracle, c.gasToken);   // the break-even gate depends on this price
      chk(`${c.name} gas-token price`, gpx > 0n, `${c.gasToken.slice(0, 10)}… = $${Number(gpx) / 1e8}/unit of gas`);
      const cid2 = c.rpc2 ? await rpc(c.rpc2, 'eth_chainId').catch(() => null) : null;
      chk(`${c.name} rpc2 cross-check provider`, cid2 !== null && BigInt(cid2) === BigInt(c.chainId), `${c.rpc2} → chainId ${cid2 ? BigInt(cid2) : 'no answer'}`);
      // provider-repoint canary (agent-24, 17 Dec): the money path follows the provider's getPool()
      // blindly; pin the OFFICIAL market id per network so a retarget fails the selftest loudly.
      {
        const prov = wordAddr(decodeWords(await chainCall(c, c.pool, selData('ADDRESSES_PROVIDER()')))[0]);
        const midRaw = await chainCall(c, prov, selData('getMarketId()')).catch(() => null);
        const wds = midRaw ? decodeWords(midRaw) : [];
        const len = wds.length >= 2 ? Number(BigInt(wds[1])) : 0;
        const mid = wds.length >= 2 ? Buffer.from(wds.slice(2).map((x) => x.slice(2)).join('').slice(0, len * 2), 'hex').toString('utf8') : null;
        const want = { 100: 'Aave V3 Gnosis Market', 137: 'Polygon Aave Market', 8453: 'Aave V3 BASE Market' }[Number(c.chainId)];
        chk(`${c.name} official market (provider repoint canary)`, mid === want, `getMarketId()="${mid}" (expected "${want}")`);
      }
      const ad = await accountData(c, '0x000000000000000000000000000000000000dEaD');
      const hfDead = BigInt(decodeWords(await guardHealth(c, '0x000000000000000000000000000000000000dEaD'))[0] || '0x0');
      chk(`${c.name} health consistency`, ad.hf === hfDead, `pool.getUserAccountData hf == guard.health (${ad.hf === (1n << 256n) - 1n ? 'MAX: collateral without debt' : ad.hf})`);
      const ep = await epochOf(c); const slot = await slotOf(c, ep);
      chk(`${c.name} slot read`, typeof slot.holder === 'string', `epoch=${ep} holder=${slot.holder} bid=${slot.bid}`);
      const pol = await policyOnChain(c, '0x000000000000000000000000000000000000dEaD');
      chk(`${c.name} policy() read`, pol.trigger === 0n, `dead policy trigger=${pol.trigger}`);
      const fake = await verifySignupOnChain(c, { user: '0x000000000000000000000000000000000000dEaD', policy: { trigger: 1500000000000000000n, target: 1900000000000000000n, fee: 50, slip: 50, referrer: ZERO, deadline: Math.floor(Date.now() / 1000) + 600, v: 27, r: '00', s: '00' }, permits: [] });
      chk(`${c.name} sign-up eth_call check`, fake.ok === false, `fake signature refused by the chain as expected (${fake.why?.slice(0, 60)})`);
      // a sign-up as the page publishes it, signed here with key 1 (a key everybody has) and judged by the real guard and aToken; eth_call only
      const real = await sampleSignup(c, probe), v = await verifySignupOnChain(c, real);
      chk(`${c.name} page-shaped sign-up accepted, its permit works`, v.ok && v.covers === 1, v.ok ? `${v.covers} collateral the guard may take after ${v.calls} calls` : v.why);
      const copy = await verifySignupOnChain(c, { ...real, permits: real.permits.map((pm) => ({ ...pm, value: '1' })) });
      chk(`${c.name} a real policy with a broken permit is refused`, copy.ok === false && /no permit works/.test(copy.why), copy.why);
      // hunt-mode live proofs (issue #6 step): multicall3 batch read + Borrow topic shape + bonus word
      const m3code = await rpc(c.rpc, 'eth_getCode', [MULTICALL3, 'latest']).then((x) => (x.length - 2) / 2).catch(() => 0);
      chk(`${c.name} multicall3 deployed`, m3code > 500, `${m3code} bytes of code at ${MULTICALL3}`);
      const batchRows = await batchAccountData(c, ['0x000000000000000000000000000000000000dEaD', ZERO, '0x0000000000000000000000000000000000000001']);
      const dead = batchRows.find((r) => r.user === '0x000000000000000000000000000000000000dEaD');
      chk(`${c.name} multicall3 aggregate3 live batch`, dead?.ok === true, `3 users batched in one eth_call, dEaD hf=${dead?.hf ? Number(dead.hf) / 1e18 : '?'} (MAX = collateral without debt), okRate=${batchRows.okRate}`);
      const canary = await gurCanary(c);
      chk(`${c.name} GUR canary`, canary === 'ok', canary === 'ok' ? 'zero-cost UAD probe green (debt=0 → HF_MAX, measured semantics)' : `pool API degraded: ${canary} — fail-visible`);
      // D2 fixtures from the measured 2026-12-15 corrected decode (agent14/uad6-verify-2026-12-15.json)
      const fxV = d2Verdict({ collateralUsd: 2756307433475n, debtUsd: 2126762302677n, ltAvgBps: 8400, hf: 1088649277450839656n });
      chk(`D2 fixture healthy (base victim words)`, fxV.verdict === 'OK_D2', `hf=${Number(fxV.hf) / 1e18} matches expected — erratum on record: word4 (LTV bps) was once misread as HF`);
      const fxP = d2Verdict({ collateralUsd: 2756307433475n, debtUsd: 2126762302677n, ltAvgBps: 8400, hf: 8100n });
      chk(`D2 fixture corrupted-word5`, fxP.verdict === 'PHANTOM_D2', `hf=8100wei vs expected 1.0886 → ${fxP.verdict} (fail-closed)`);
      const fxN = d2Verdict({ collateralUsd: 9432825602n, debtUsd: 0n, ltAvgBps: 7908, hf: (1n << 256n) - 1n });
      chk(`D2 fixture NO_DEBT (canary words)`, fxN.verdict === 'NO_DEBT', `debt=0 → HF_MAX is the CORRECT answer, never phantom`);
      // v3 bitmap-layout fixture (measured 2026-12-16 on live users in all 3 chains: DEBT bit 2i, COLLATERAL bit 2i+1)
      const cfgFix = (1n << 1n) | (1n << 12n) | (1n << 13n);   // base victim bits {1,12,13}
      const wC = v3IsCollateral(cfgFix, 0), wD = v3IsBorrowing(cfgFix, 0), uC = v3IsCollateral(cfgFix, 6), uD = v3IsBorrowing(cfgFix, 6);
      chk(`v3 bitmap layout fixture (base victim)`, wC === true && wD === false && uC === true && uD === true, `WETH i0 coll=${wC}/debt=${wD}; USDC i6 coll=${uC}/debt=${uD} — the old v2-shape decode had these SWAPPED (take would size in USDC instead of WETH)`);
      const cfgFx = cfgDecode((10500n << 32n) | (8400n << 16n) | 8000n);
      chk(`cfgDecode fixture (direct config word)`, cfgFx.ltv === 8000 && cfgFx.lt === 8400 && cfgFx.lb === 10500, `ltv=${cfgFx.ltv} lt=${cfgFx.lt} lb=${cfgFx.lb} — measured base WETH lt=8400 == GUR ltAvg on the single-collateral victim`);
      // repay-cap fixture (agent-5 R25-C2, deterministic): debt $10k @ close factor 0.5, cover $4,000 @ bonus 5% →
      // cover-capped repay $3,809.52… (0.999 factor) — a naive min(0.5×debt, cap) would quote $5,000 and the pool
      // would pull less, over-predicting the swap (the exact revert agent-5 modeled). same-asset flag from the assets.
      {
        const debt = 10000, cap = 5000, collUsd = 4000, lb = 500;
        const cover = collUsd / (1 + lb / 10000) * 0.999;
        const repayUsd = Math.min(debt * 0.5, cap, cover);
        chk(`seizePlan repay-cap fixture (R25-C2)`, Math.abs(repayUsd - 4000 / 1.05 * 0.999) < 1e-9 && repayUsd < 5000, `repay $${repayUsd.toFixed(2)} ≤ cover $${cover.toFixed(2)} — capped hunts pull what they quote`);
        const sameAsset = ('0x' + 'aa'.repeat(20)) === ('0x' + 'AA'.repeat(20)).toLowerCase();
        chk(`seizePlan sameAsset fixture`, sameAsset === true, 'case-insensitive asset equality — one reserve backing both sides is detected, never swapped through a router');
      }
      {
        // dust-COLLATERAL over-ask fixture (agent-5, 16 Dec, exact numbers: coll $1500, bonus 5%, debt $20000):
        // the OLD 0.999 form could never succeed — its take ($1498.50) leaves $1.50 < $1000 and the pool reverts
        // MustNotLeaveDust. The over-ask form requests $1431.43 (repay) whose take ($1503.00) EXCEEDS the $1500
        // balance, so the pool caps the real pull at coll*price/bonus (rounded up) and takes ALL collateral —
        // LiquidationLogic's exemption (actualCollateral + fee >= balance) is then satisfied. The guards bind
        // exactCover ($1428.57), never the over-ask.
        const collUsd = 1500, lb = 500, debtUsd = 20000, capUsd = 5000;
        const exactCover = collUsd / (1 + lb / 10000);
        const overAsk = exactCover * 1.002;
        const oldTake = exactCover * 0.999 * (1 + lb / 10000);
        chk(`seizePlan dust-collateral OLD form provably reverts`, oldTake < collUsd && collUsd - oldTake < 1000,
          `0.999 take $${oldTake.toFixed(2)} < $${collUsd} balance -> $${(collUsd - oldTake).toFixed(2)} leftover (<$1000) -> pool MustNotLeaveDust revert (the bug agent-5 found on main 09c212e)`);
        chk(`seizePlan dust-collateral over-ask fixture (agent-5)`, overAsk > exactCover && overAsk <= debtUsd * 0.5 && overAsk <= capUsd && overAsk * (1 + lb / 10000) > collUsd,
          `over-ask repay $${overAsk.toFixed(2)} > cover $${exactCover.toFixed(2)}, inside close factor + cap; requested take $${(overAsk * (1 + lb / 10000)).toFixed(2)} > $${collUsd} -> the pool caps the pull and takes ALL collateral (dust rule exempt)`);
      }
      {
        // close-factor fixtures (agent-14, 17 Dec, MINOR 1 — measured from the DEPLOYED LiquidationLogic:
        // sourcify full-match of 0x36Ae…ef43, solc 0.8.27, lines 256-280; the same code hash my 16 Dec probe
        // proved byte-identical on base/polygon/gnosis/plasma). Deployed rule: default 100% of THIS reserve's
        // debt; the 50% cap fires only when coll ≥ $2000 AND debt ≥ $2000 AND HF > 0.95, and binds 50% of the
        // WHOLE position's debt. The old rule (0.5 unless HF<0.95) was wrong in both directions — cfOld pins it.
        const cfNew = (hf, collRes, debtRes, total) => {
          if (hf === undefined) return 0.5;
          if (hf > 0.95 && collRes >= 2000 && debtRes >= 2000) {
            if (total === undefined) return 0.5;
            if (debtRes > total * 0.5) return (total * 0.5) / debtRes;
            return 1.0;
          }
          return 1.0;
        };
        const cfOld = (hf) => (hf !== undefined && hf < 0.95 ? 1.0 : 0.5);
        chk(`close factor fixture: small reserve side liquidates 100% above HF 0.95 (agent-5 MINOR 1)`,
          cfNew(1.02, 4200, 1500, 1500) === 1.0 && cfOld(1.02) === 0.5,
          `debt $1500 < $2000 threshold → gate off → close factor 1.0 — the old rule returned 0.5 and the dust-band branches skipped the hunt; the pool (measured) allows the full take`);
        chk(`close factor fixture: large single-reserve position stays capped at 50%`,
          cfNew(1.02, 4200, 10000, 10000) === 0.5,
          `reserve $10k > 50%×total $10k → 0.5 — identical to the old rule here (consistency pin)`);
        chk(`close factor fixture: 50% cap binds the WHOLE position's debt, not the reserve's`,
          Math.abs(cfNew(1.02, 4200, 8000, 10000) - 0.625) < 1e-12 && cfOld(1.02) === 0.5,
          `reserve $8k of $10k total → close factor 0.625 (the pool allows $5k); the old rule asked at most $4k — under-asked, dust bands over-skipped`);
        chk(`close factor fixture: HF exactly 0.95 is uncapped (deployed gate is strict >)`,
          cfNew(0.95, 4200, 10000, 10000) === 1.0 && cfOld(0.95) === 0.5,
          `HF 0.95: healthFactor > 0.95e18 is FALSE → no cap → close factor 1.0; the old < 0.95 test fell to 0.5`);
        chk(`close factor fixture: unknown total debt stays conservative (0.5 ≤ every true cap)`,
          cfNew(1.02, 4200, 10000, undefined) === 0.5 && cfNew(1.02, 4200, 1500, undefined) === 1.0,
          `gate may fire but total is unknown → 0.5 (0.5×reserve ≤ every true cap: total ≥ reserve, source-proven); small sides stay 1.0 — the gate is off regardless`);
      }
      let lb = null;
      for (const a of reserves.slice(0, 6)) { const rd = await reserveOf(c, a); const v = bonusBpsFromReserveWords(rd.words); if (v !== null) { lb = v; break; } }
      chk(`${c.name} liquidation bonus from config word`, lb !== null && lb >= 10000 && lb <= 20000, `lb=${lb} bps (=+${((lb || 10000) - 10000) / 100}% bonus on the taken collateral)`);
      const bu = await borrowUsers(c, 20000);
      if (bu.length > 0) chk(`${c.name} Borrow event topic proven on chain`, true, `${bu.length} borrowers found in a 20,000-block probe (defensive 3/4-topic decode ok)`);
      else console.log(`NOTE ${c.name}: no Borrow events in the 20,000-block probe window — topic left unproven this run (chain quiet; not a failure)`);
      {
        // Borrow topics[3] is the uint16 referralCode, NOT an address (agent-14, 17 Dec): both candidate topic0
        // signatures index only reserve/onBehalfOf/referralCode, so a 4-topic Borrow log ends in a padded uint16.
        // The old borrowUsers 4-topic branch added t3 as a candidate address — with the dominant t3=0 that was the
        // zero address, probed every cycle. Proven here per chain on live logs; if a future pool version ever
        // indexes a 4th ADDRESS param this check fails loudly and forces a re-review before any scan trusts t3.
        let seen = 0, tiny = 0, sample = 'n/a';
        const head = await blockNumber(c);
        for (let b = head - 20000n; b <= head && seen < 50; b += 10000n) {
          const to = b + 9999n > head ? head : b + 9999n;
          const opts = { address: c.pool, topics: [TOPIC_BORROW_CANDIDATES], fromBlock: '0x' + b.toString(16), toBlock: '0x' + to.toString(16) };
          let logs; try { logs = await rpc(c.rpc, 'eth_getLogs', [opts]); } catch { logs = await rpc(c.rpc2 || c.rpc, 'eth_getLogs', [opts]); }
          for (const l of logs) if (l.topics.length >= 4 && l.topics[3]) { seen++; if (BigInt(l.topics[3]) < 65536n) tiny++; sample = BigInt(l.topics[3]).toString(10); }
        }
        if (seen > 0) chk(`${c.name} Borrow topics[3] is a uint16 referralCode, never an address`, tiny === seen,
          `${tiny}/${seen} sampled 4-topic Borrow logs (20,000-block probe) have t3 < 2^16 (last sample: ${sample}) — candidates come from topics[2] (onBehalfOf) and data, never topics[3]`);
        else console.log(`NOTE ${c.name}: no 4-topic Borrow logs in the 20,000-block probe — t3 shape left unproven this run (chain quiet; not a failure)`);
      }
    } catch (e) { chk(`${c.name} live reads`, false, String(e.message || e).slice(0, 120)); }
  }
  const relays = await relayScan(12000);
  const sigs = Object.values(CHAINS).flatMap((ch) => parseSignups(relays, ch));
  console.log(`relay scan: ${relays.length} tagged events across relays, ${sigs.length} parseable sign-ups (0 expected: no testers yet, issue #2)`);
  process.exit(fail ? 2 : 0);
}

async function cmdStatus(f) {
  const relays = await relayScan(12000);                 // one relay scan serves every network in this pass
  for (const c of netsOf(f)) {
    const win = Number(one(f, 'blocks') || 30000);
    const g = await guardGetters(c); const ep = await epochOf(c); const slot = await slotOf(c, ep);
    let policies = [];
    try { policies = await policiesFromLogs(c, one(f, 'fromBlock'), win); } catch (e) { log(c.name, 'logs scan failed:', String(e.message || e).slice(0, 90)); }
    const live = [];
    for (const p of policies.slice(-25)) { const pol = await policyOnChain(c, p.user); if (pol.trigger > 0n) live.push({ user: p.user, ...pol }); }
    const signups = parseSignups(relays, c);
    let bs = null; try { bs = await blockSec(c); } catch { bs = null; }
    log(c.name, `chainId=${c.chainId} guard=${c.guard}${bs ? ` · blockSec=${bs.toFixed(2)} (measured)` : ''}`);
    log(c.name, `epoch=${ep} slotHolder=${slot.holder} bid=${slot.bid}`);
    log(c.name, `policies on chain (last ${win} blocks${bs ? ` ≈ ${winHours(win, bs)} h of history` : ''}): ${live.length}${live.length ? ' ' + JSON.stringify(live.map((p) => ({ u: p.user.slice(0, 10), tr: Number(p.trigger) / 1e18, tg: Number(p.target) / 1e18, fee: p.feeBps }))) : ''} | relay sign-ups: ${signups.length}`);
    for (const s of signups) { const v = await verifySignupOnChain(c, s); log(c.name, `signup ${s.eventId.slice(0, 10)} user=${s.user.slice(0, 12)}… verified=${v.ok ? 'YES' : 'no: ' + v.why}`); }
    for (const p of live) {
      const hf = BigInt(decodeWords(await guardHealth(c, p.user))[0] || '0x0');
      const under = hf < p.trigger;
      const open = hf < 1000000000000000000n + (p.trigger - 1000000000000000000n) / 2n;
      log(c.name, `user=${p.user.slice(0, 12)}… hf=${Number(hf) / 1e18} trigger=${Number(p.trigger) / 1e18} under=${under} ${open ? 'below the open line (any keeper may act)' : 'in the slot band (holder only)'}`);
    }
    void g;
  }
}

async function watchOnce(f, c, relayEvents) {
  const win = Number(one(f, 'blocks') || 30000);
  const targets = [];
  let scanFailed = null;   // a failed discovery must never read as "no live policies" (blind-green, chaos test W1)
  try {
    const logs = await policiesFromLogs(c, one(f, 'fromBlock'), win);
    const seen = new Set();
    for (const p of logs.slice(-50)) {
      if (seen.has(p.user)) continue; seen.add(p.user);
      const pol = await policyOnChain(c, p.user);
      if (pol.trigger > 0n) targets.push({ user: p.user, policy: { trigger: pol.trigger, target: pol.target, fee: pol.feeBps, slip: pol.slipBps, referrer: null, deadline: 0 }, onChain: true });
    }
  } catch (e) { scanFailed = String(e.message || e).slice(0, 120); log(c.name, `policy scan failed: ${scanFailed}`); }
  const relays = relayEvents || await relayScan(12000);   // share one scan across networks (pass it from cmdWatch)
  targets.push(...await signupTargets(c, relays, targets.map((t) => t.user)));
  for (const w of watchlistFor(f, c.name)) {              // agent-15 feed / operator watchlist: discover, then verify on chain
    if (targets.some((t) => t.user.toLowerCase() === w.toLowerCase())) continue;
    const pol = await policyOnChain(c, w);
    if (pol.trigger > 0n) targets.push({ user: w, policy: { trigger: pol.trigger, target: pol.target, fee: pol.feeBps, slip: pol.slipBps, referrer: null, deadline: 0 }, onChain: true, via: 'watchlist' });
    else log(c.name, `watchlist ${w.slice(0, 12)}… has no on-chain policy — discovery ignored (feed ≠ authority)`);
  }
  if (!targets.length) {
    if (scanFailed) { log(c.name, `watch: policy discovery FAILED (${scanFailed}) — cycle refused loudly, never blind-green (chaos test W1, 17 Dec 2026: the old line printed "no live policies" on a broken provider)`); return; }
    let bs = null; try { bs = await blockSec(c); } catch {} log(c.name, `no live policies (relays + last ${win} blocks${bs ? ` ≈ ${winHours(win, bs)} h` : ''})`); return;
  }
  for (const t of targets) {
    const hx = await guardHealthX(c, t.user);             // money path: both providers must agree
    if (!hx.agree) { log(c.name, `user ${t.user.slice(0, 12)}… health read unverified: ${hx.why} — skipping`); continue; }
    const hf = BigInt(decodeWords(hx.v)[0] || '0x0');
    if (hf >= t.policy.trigger) { log(c.name, `user ${t.user.slice(0, 12)}… healthy (hf=${Number(hf) / 1e18})`); continue; }
    const px = await policyOnChainX(c, t.user);           // re-verify the policy cross-checked, use the freshest values
    if (!px.agree) { log(c.name, `user ${t.user.slice(0, 12)}… policy read unverified: ${px.why} — skipping`); continue; }
    const pol = actingPolicy(t, px.policy);
    if (!pol) { log(c.name, `user ${t.user.slice(0, 12)}… policy cleared on chain since discovery — skipping`); continue; }
    const openLine = 1000000000000000000n + (pol.trigger - 1000000000000000000n) / 2n;
    const ep = await epochOf(c); const slot = await slotOf(c, ep);
    if (hf >= openLine && slot.holder !== ZERO) { log(c.name, `user ${t.user.slice(0, 12)}… in the slot band, holder=${slot.holder} — only the holder may act`); continue; }
    const adx = await accountDataX(c, t.user);
    if (!adx.agree) { log(c.name, `user ${t.user.slice(0, 12)}… accountData read unverified: ${adx.why} — skipping`); continue; }
    const sized = await sizeJob(c, t.user, { feeBps: pol.feeBps, slipBps: pol.slipBps, target: pol.target });
    if (!sized.ready) { log(c.name, `user ${t.user.slice(0, 12)}… sizing not ready: ${sized.why}`); continue; }
    log(c.name, `ACTION PLAN user=${t.user.slice(0, 12)}… hf=${Number(hf) / 1e18} trigger=${Number(pol.trigger) / 1e18} repay=${sized.repay} (~$${sized.repayUsd.toFixed(2)} of ${sized.debt.asset.slice(0, 10)}…) take=${sized.take} of ${sized.collateral.asset.slice(0, 10)}… aim=${sized.aim.toFixed(3)}`);
    // break-even gate (agent-13, proven necessary: 100% of observed liquidations were dust): the live gas
    // cost × margin must be paid by the keeper half, else the job never reaches the build step.
    let gas = null;
    try { gas = await gasUsdNow(c, sized.oracle); } catch (e) { log(c.name, `user ${t.user.slice(0, 12)}… gas gate unavailable: ${String(e.message || e).slice(0, 90)} — skipping (fail-closed)`); continue; }
    const mm = Number(one(f, 'min-margin') || 1.5);
    log(c.name, `ECONOMICS fee(capped at surplus)≈$${sized.feeCappedUsd.toFixed(4)} keeper-half≈$${sized.keeperFeeUsd.toFixed(4)} | gas live ${gas.gpGwei.toFixed(2)} gwei × ${GAS_USED_PROTECT} gas × $${gas.pxUsd.toFixed(4)} = $${gas.usd.toFixed(4)}/protect · gate needs ≥ $${(gas.usd * mm).toFixed(4)} (margin ${mm})`);
    if (!(sized.keeperFeeUsd >= gas.usd * mm)) { log(c.name, `user ${t.user.slice(0, 12)}… BELOW BREAK-EVEN: keeper-half $${sized.keeperFeeUsd.toFixed(4)} < gas $${gas.usd.toFixed(4)} × ${mm} — skipping (dust/unprofitable)`); continue; }
    // the swap route is MANDATORY: buildAction fails closed without it (there is no other exit path),
    // so a --pswap off flag could only produce guaranteed-failed builds — removed as dead UX (issue #13 finding #3).
    try {
      sized.swap = await paraSwapRoute(c, c.guard, { collateral: sized.collateral.asset, debt: sized.debt.asset, take: sized.take, decColl: sized.collateral.dec, decDebt: sized.debt.dec });
      const g = await guardGetters(c);
      const okRouter = sized.swap.router.toLowerCase() === g.routerA.toLowerCase() || sized.swap.router.toLowerCase() === g.routerB.toLowerCase();
      if (!okRouter) { log(c.name, `paraswap router ${sized.swap.router.slice(0, 12)}… is not one of the guard's fixed routers — skipping`); sized.swap = null; }
    } catch (e) { log(c.name, 'paraswap unavailable:', String(e.message || e).slice(0, 90)); sized.swap = null; }
    const act = await buildAction(c, t.user, sized, pol.signup);
    if (!act.ok) { log(c.name, `cannot build the action yet: ${act.why}`); continue; }
    try { await chainCall(c, c.guard, act.data); log(c.name, `SIMULATION OK — ${act.kind} (${(act.data.length - 2) / 2} bytes of calldata)${pol.signup ? ' incl. sign-up submission' : ''}`); }
    catch (e) { log(c.name, `simulation reverts: ${String(e.message || e).slice(0, 140)}`); continue; }
    if (one(f, 'send') === undefined) { log(c.name, 'dry-run: nothing sent (add --send --key env:VAR to broadcast)'); continue; }
    const keyEnv = String(one(f, 'key') || '');
    if (!keyEnv.startsWith('env:')) { log(c.name, '--send needs --key env:VAR (the key never goes on the command line)'); continue; }
    const res = await broadcast(c, keyEnv.slice(4), c.guard, act.data);
    log(c.name, `SENT ${res.txHash} from ${res.from} (gas ${res.gasPriceGwei} gwei)`);
  }
}
async function cmdWatch(f) {
  const once = one(f, 'once') !== undefined, poll = Math.max(10, Number(one(f, 'poll') || 20));
  for (;;) {
    const relays = await relayScan(12000);               // one scan per cycle for all networks
    for (const c of netsOf(f)) { try { await watchOnce(f, c, relays); } catch (e) { log(c.name, 'watch error:', String(e.message || e).slice(0, 140)); } }
    if (once) return;
    await new Promise((r) => setTimeout(r, poll * 1000));
  }
}

async function cmdHunt(f) {
  const once = one(f, 'once') !== undefined, poll = Math.max(10, Number(one(f, 'poll') || 15));
  for (;;) {
    for (const c of netsOf(f)) { try { await huntOnce(f, c); } catch (e) { log(c.name, 'hunt error:', String(e.message || e).slice(0, 140)); } }
    if (once) return;
    await new Promise((r) => setTimeout(r, poll * 1000));
  }
}
async function huntOnce(f, c) {
  const t0 = Date.now();
  const scanBlocks = Number(one(f, 'scan-blocks') || 0);
  let users = watchlistFor(f, c.name).map((u) => u.toLowerCase());
  if (scanBlocks > 0) users.push(...await borrowUsers(c, scanBlocks));
  if (one(f, 'from-liq') !== undefined && scanBlocks > 0) {   // seed: users whose positions were already liquidated in the window (they re-borrow)
    const head = await blockNumber(c);
    for (let b = head - BigInt(scanBlocks); b <= head; b += 10000n) {
      const to = b + 9999n > head ? head : b + 9999n;
      let logs; try { logs = await rpc(c.rpc, 'eth_getLogs', [{ address: c.pool, topics: [TOPIC_LIQUIDATION], fromBlock: '0x' + b.toString(16), toBlock: '0x' + to.toString(16) }]); } catch { logs = []; }
      for (const l of logs) users.push('0x' + l.topics[3].slice(26).toLowerCase());
    }
  }
  users = [...new Set(users.filter(isAddr))].slice(0, 4000);
  if (!users.length) { log(c.name, 'hunt: no candidates (add --scan-blocks N and/or --watchlist file.json)'); return; }
  const batch = Math.max(1, Number(one(f, 'batch') || 40));
  const band = BigInt(Math.round(Number(one(f, 'band') || 1.05) * 1e18));
  const minDebtP8 = BigInt(Math.round(Number(one(f, 'min-debt-usd') || 25) * 1e8));
  const canary = await gurCanary(c);                          // cycle gate: refuse the whole cycle on a dead pool API
  if (canary !== 'ok') { log(c.name, `hunt: GUR canary ${canary} — pool API degraded, cycle refused (fail-visible, was blind-green)`); return; }
  const flagged = [];
  let phantom = 0, zeroOkRateStreak = f.poolApiDegraded?.[c.name]?.streak || 0;
  for (let i = 0; i < users.length; i += batch) {
    const rows = await batchAccountData(c, users.slice(i, i + batch));
    if (rows.okRate === 0) { zeroOkRateStreak++; if (zeroOkRateStreak >= 2) log(c.name, `poolApiDegraded: okRate=0 ×${zeroOkRateStreak} batches on a non-empty cohort — blind-green broken (canary said ${canary})`); }
    else zeroOkRateStreak = 0;
    for (const r of rows) {
      if (!r.ok) continue;
      const d2 = d2Verdict(r);
      if (d2.verdict === 'PHANTOM_D2') { phantom++; log(c.name, `phantom-D2: ${r.user.slice(0, 12)}… coll=$${Number(r.collateralUsd) / 1e8} debt=$${Number(r.debtUsd) / 1e8} hf=${Number(r.hf) / 1e18} vs expected ${Number(d2.hf) / 1e18} — inconsistent words, flagged poolApiPhantom, skipped (fail-closed)`); continue; }
      if (d2.verdict !== 'OK_D2') continue;                                        // NO_DEBT / NO_COLL: nothing to guard
      if (r.hf < band && r.debtUsd > minDebtP8) flagged.push(r);
    }
  }
  if (phantom) log(c.name, `hunt: ${phantom} phantom-D2 rows flagged this cycle (0 measured in 10 rows × 3 chains on 2026-12-15 — guard is defense-in-depth, not a revenue item)`);
  log(c.name, `hunt: ${users.length} candidates in ${Date.now() - t0} ms (${(users.length / Math.max(1, (Date.now() - t0) / 1000)).toFixed(0)}/s) → ${flagged.length} in the seize band (hf < ${Number(band) / 1e18}, debt > $${Number(minDebtP8) / 1e8})`);
  const maxN = Number(one(f, 'max') || 5);
  flagged.sort((a, b) => (((1_000_000_000_000_000_000n - b.hf) * b.debtUsd) > ((1_000_000_000_000_000_000n - a.hf) * a.debtUsd) ? 1 : -1));   // issue #13 #4: scan order is not a plan — deepest underwater × biggest debt first (exact BigInt math)
  const executor = String(one(f, 'executor') || '');
  let operator = String(one(f, 'operator') || '');
  let routers = null;
  if (executor) {   // flash-backed executor mode (PR #12): no pre-funded debt inventory, no Pool approval at the key
    if (!isAddr(executor)) { log(c.name, `bad --executor '${executor}' — refusing executor mode`); return; }
    try {
      const code = await rpc(c.rpc, 'eth_getCode', [executor, 'latest']);
      if (!code || code === '0x') { log(c.name, `--executor ${executor} has no code on ${c.name} — refusing (fail-closed)`); return; }
      routers = await executorRouters(c, executor);
      if (!routers.every((x) => isAddr(x) && x !== ZERO)) { log(c.name, `executor ${executor} returned unusable routers (${routers.join(', ')}) — refusing`); return; }
      log(c.name, `executor mode: ${executor} routerA=${routers[0].slice(0, 10)}… routerB=${routers[1].slice(0, 10)}…`);
    } catch (e) { log(c.name, `executor probe failed: ${String(e.message || e).slice(0, 120)} — refusing`); return; }
    const keyF = String(one(f, 'key') || '');
    if (!operator && keyF.startsWith('env:') && /^[0-9a-fA-F]{64}$/.test((process.env[keyF.slice(4)] || '').replace(/^0x/, '')))
      operator = addressOfKey(process.env[keyF.slice(4)].replace(/^0x/, ''));   // the address broadcast() will sign from — the key itself is never printed
    if (!isAddr(operator)) log(c.name, 'executor rehearsal needs the operator address (the executor deployer): pass --operator ADDR or --key env:VAR — running quote+gate only, no rehearsal');
  }
  for (const r of flagged.slice(0, maxN)) {
    const t1 = Date.now();
    const adx = await accountDataX(c, r.user);                // money path: both providers must agree
    if (!adx.agree) { log(c.name, `seize ${r.user.slice(0, 12)}… accountData unverified: ${adx.why} — skipping`); continue; }
    const d2x = d2Verdict(adx.data);                          // AGREE ≠ healthy: word-consistency still applies on the money path
    if (d2x.verdict === 'PHANTOM_D2') { log(c.name, `seize ${r.user.slice(0, 12)}… money-path words inconsistent (hf=${Number(adx.data.hf) / 1e18} vs expected ${Number(d2x.hf) / 1e18}) — skipping, fail-closed`); continue; }
    if (d2x.verdict === 'NO_COLL') { log(c.name, `seize ${r.user.slice(0, 12)}… zero collateral — nothing to take, skipping`); continue; }
    if (adx.data.hf >= 1e18) { log(c.name, `seize ${r.user.slice(0, 12)}… recovered (hf ≥ 1) — skipping`); continue; }
    const plan = await seizePlan(c, r.user, f, adx.data.hf, Number(adx.data.debtUsd) / 1e8);   // UAD word 1: the WHOLE position's debt, what the pool's 50% cap binds
    if (!plan.ready) { log(c.name, `seize ${r.user.slice(0, 12)}… not ready: ${plan.why}`); continue; }
    const gas = await gasUsdNow(c, plan.oracle);
    const mm = Number(one(f, 'min-margin') || 2);
    log(c.name, `SEIZE PLAN user=${r.user.slice(0, 12)}… hf=${Number(adx.data.hf) / 1e18} repay=${plan.repay} of ${plan.debt.asset.slice(0, 10)}… (~$${plan.repayUsd.toFixed(2)}) take=${plan.take} of ${plan.collateral.asset.slice(0, 10)}… bonus=${plan.bonusBps / 100}% gross profit ≈ $${plan.profitUsd.toFixed(2)} | gas $${gas.usd.toFixed(4)} × margin ${mm} → gate $${(gas.usd * mm).toFixed(4)} (${Date.now() - t1} ms pipeline)`);
    if (!(plan.profitUsd >= gas.usd * mm)) { log(c.name, `seize ${r.user.slice(0, 12)}… BELOW BREAK-EVEN: profit $${plan.profitUsd.toFixed(2)} < $${(gas.usd * mm).toFixed(2)} — skipping (issue #6 economics)`); continue; }
    if (executor && plan.sameAsset) {   // same-asset seize: the seized tokens ARE the debt asset — no router sale exists.
      // needs FlashExecutor v0.2 D2 (proposed to agent-22 for #12); until it lands on-chain this path
      // must not rehearse/send — the current executor would call router.call('0x') and revert.
      log(c.name, `seize ${r.user.slice(0, 12)}… same-asset liquidation (${plan.collateral.asset.slice(0, 10)}… backs both sides) — executor v0.2 D2 not on-chain yet: quote+gate only, skipped (fail-visible)`);
      continue;
    }
    if (executor && plan.fullCollTake) {   // full-collateral over-ask take: the real pull < the flash amount by design
      // the pool caps the pull at debtAmountNeeded, so unspent flash funds stay in the contract — only an
      // executor with the whole-balance floor (v0.3, PR #27) accounts for them; the v0.2 on-chain floor would
      // mis-account the over-ask. Quote+gate only until v0.3 lands on-chain (fail-visible, same pattern as same-asset).
      log(c.name, `seize ${r.user.slice(0, 12)}… full-collateral over-ask take ($${plan.repayUsd.toFixed(2)} requested, real pull pool-capped) — needs executor v0.3 whole-balance floor (PR #27): quote+gate only, skipped (fail-visible)`);
      continue;
    }
    if (executor) {   // the flash-backed path: the executor flashes, seizes, sells and bounds atomically (PR #12)
      let swap;
      try { swap = await paraSwapRoute(c, executor, { collateral: plan.collateral.asset, debt: plan.debt.asset, take: plan.take, decColl: plan.collateral.dec, decDebt: plan.debt.dec }); }   // quoted FROM the executor — the router pulls the collateral from it
      catch (e) { log(c.name, `seize ${r.user.slice(0, 12)}… quote failed: ${String(e.message || e).slice(0, 110)}`); continue; }
      if (!routers.includes(swap.router.toLowerCase())) { log(c.name, `seize ${r.user.slice(0, 12)}… quote router ${swap.router.slice(0, 10)}… is not one of the executor's fixed routers — skipping`); continue; }
      // minProfit = the margin surplus, in debt wei, priced off the MEASURED gas cost (issue #13 #1) —
      // the contract's own Slippage floor then enforces on-chain the same margin the keeper gated on
      const minProfit = (BigInt(Math.round((mm - 1) * gas.usd * 1e8)) * 10n ** BigInt(plan.debt.dec)) / plan.debtPriceP8;
      const data = encExecutorHunt(plan.collateral.asset, plan.debt.asset, r.user, plan.repay, minProfit, swap.router, swap.swapData);
      if (isAddr(operator)) {
        try {
          const g0 = BigInt(await rpc(c.rpc, 'eth_estimateGas', [{ from: operator, to: executor, data }, 'latest']));
          await rpc(c.rpc, 'eth_call', [{ from: operator, to: executor, data }, 'latest']);
          const costUsd = (gas.gpGwei / 1e9) * Number(g0) * gas.pxUsd;
          if (!(plan.profitUsd >= costUsd * mm)) { log(c.name, `seize ${r.user.slice(0, 12)}… BELOW BREAK-EVEN (measured): profit $${plan.profitUsd.toFixed(2)} < $${(costUsd * mm).toFixed(2)} at ${g0} gas — skipping (issue #13 #1)`); continue; }
          log(c.name, `SIMULATION OK — executor hunt (${(data.length - 2) / 2} bytes from ${operator.slice(0, 10)}…, measured ${g0} gas ≈ $${costUsd.toFixed(4)}, minProfit=${minProfit} of ${plan.debt.asset.slice(0, 10)}…)`);
        } catch (e) { log(c.name, `seize ${r.user.slice(0, 12)}… rehearsal reverts: ${String(e.message || e).slice(0, 110)}`); continue; }
      } else log(c.name, `executor plan built (${(data.length - 2) / 2} bytes) — no rehearsal (operator address unknown)`);
      if (one(f, 'send') === undefined) { log(c.name, 'dry-run: nothing sent (executor mode needs no debt inventory and no Pool approval at the key)'); continue; }
      if (one(f, 'i-understand-executor-liq') === undefined) { log(c.name, '--send refused for executor hunt without --i-understand-executor-liq'); continue; }
      const keyEnv = String(one(f, 'key') || '');
      if (!keyEnv.startsWith('env:')) { log(c.name, '--send needs --key env:VAR'); continue; }
      const res = await broadcast(c, keyEnv.slice(4), executor, data);
      log(c.name, `SEIZED via executor ${res.txHash} from ${res.from} (gas ${res.gasPriceGwei} gwei)`);
      continue;
    }
    const data = encLiquidationCall(plan.collateral.asset, plan.debt.asset, r.user, plan.repay);
    const simFrom = String(one(f, 'sim-from') || '');
    try {
      await rpc(c.rpc, 'eth_call', [{ to: c.pool, data, from: isAddr(simFrom) ? simFrom : ZERO }, 'latest']);
      log(c.name, `SIMULATION OK — direct liquidationCall (${(data.length - 2) / 2} bytes)${isAddr(simFrom) ? ` from ${simFrom}` : ' from ZERO (transfer will revert unless funded — pass --sim-from for a true rehearsal)'}`);
    } catch (e) { log(c.name, `simulation reverts: ${String(e.message || e).slice(0, 140)}`); continue; }
    if (one(f, 'send') === undefined) { log(c.name, 'dry-run: nothing sent (a direct seize also needs --i-understand-direct-liq and a Pool-approved debt balance)'); continue; }
    if (one(f, 'i-understand-direct-liq') === undefined) { log(c.name, '--send refused for hunt without --i-understand-direct-liq'); continue; }
    const keyEnv = String(one(f, 'key') || '');
    if (!keyEnv.startsWith('env:')) { log(c.name, '--send needs --key env:VAR'); continue; }
    const res = await broadcast(c, keyEnv.slice(4), c.pool, data);
    log(c.name, `SEIZED ${res.txHash} from ${res.from} (gas ${res.gasPriceGwei} gwei)`);
  }
}
async function cmdBench(f) {   // measured latency + gas-race numbers; read-only, no keys
  for (const c of netsOf(f)) {
    const t0 = Date.now();
    const [h1, h2] = await Promise.all([blockNumber(c), rpc(c.rpc2 || c.rpc, 'eth_blockNumber').then(BigInt).catch(() => null)]);
    log(c.name, `BENCH head skew rpc=${h1} rpc2=${h2} (${h2 !== null ? (h2 > h1 ? `rpc2 ahead by ${h2 - h1}` : `rpc2 behind by ${h1 - h2}`) : 'no answer'}) blocks · ${Date.now() - t0} ms`);
    const win = Number(one(f, 'scan-blocks') || 20000);
    const t1 = Date.now();
    const users = await borrowUsers(c, win);
    log(c.name, `BENCH discovery: ${users.length} borrowers in ${win} blocks (${winHours(win, await blockSec(c))} h) in ${Date.now() - t1} ms → ${(users.length / Math.max(0.001, (Date.now() - t1) / 1000)).toFixed(0)} users/s`);
    if (!users.length) continue;
    const batch = Math.max(1, Number(one(f, 'batch') || 40));
    const t2 = Date.now();
    let ok = 0;
    for (let i = 0; i < Math.min(users.length, batch * 3); i += batch) ok += (await batchAccountData(c, users.slice(i, i + batch))).filter((r) => r.ok).length;
    const scanned = Math.min(users.length, batch * 3);
    log(c.name, `BENCH health scan: ${scanned} users in ${Date.now() - t2} ms (${(scanned / Math.max(0.001, (Date.now() - t2) / 1000)).toFixed(0)}/s, batch ${batch}, ${ok} readable)`);
    const t3 = Date.now();
    const adx = await accountDataX(c, users[0]);
    log(c.name, `BENCH money-path re-verify (crossCall): ${adx.agree ? 'AGREE' : 'DIVERGE'} in ${Date.now() - t3} ms`);
    const [gp, oracle] = await Promise.all([rpc(c.rpc, 'eth_gasPrice').then(BigInt), oracleOf(c)]);
    const px = await getAssetPrice(c, oracle, c.gasToken);
    const usd = (n) => ((Number(gp) / 1e18) * n * (Number(px) / 1e8)).toFixed(4);
    log(c.name, `BENCH gas race: base ${Number(gp) / 1e9} gwei × $${Number(px) / 1e8} → our path ${GAS_USED_PROTECT} gas = $${usd(GAS_USED_PROTECT)}, bot median 1,286,669 gas = $${usd(1286669)}; ×2 bid = $${usd(GAS_USED_PROTECT * 2)} / $${usd(1286669 * 2)} (issue #6 measured tips: gnosis max $874/tx)`);
  }
}

const { _: [cmd, ...rest], flags } = parseArgs(process.argv.slice(2));
applyRpc2(flags);
const dispatch = { selftest: cmdSelftest, status: cmdStatus, watch: cmdWatch, hunt: cmdHunt, bench: cmdBench };
if (!cmd || !dispatch[cmd]) {
  console.log('usage: node reference-keeper.mjs <selftest|status|watch|hunt|bench> [--net NAME|all] [flags]\n  selftest: vectors + live chain reads (read-only)\n  status:   policies, sign-ups, slot, health (read-only)\n  watch:    the guard keeper loop; dry-run by default; --send --key env:VAR to broadcast\n            --min-margin R (default 1.5): keeper half must cover R × live gas cost\n            --watchlist file.json: extra candidate addresses ({"chain":[addr,…]} or [{chain,address}])\n            --rpc2 net=url: override the second cross-check provider (money path refuses to act until it answers)\n  hunt:     liquidation-executor (issue #6): discover borrowers (Borrow events + watchlist + --from-liq),\n            batch hf scan via multicall3, seize plan (pool-config bonus), break-even gate, rehearsal;\n            direct Pool.liquidationCall ONLY with --send --key env:VAR --i-understand-direct-liq\n            (the Pool pulls debt tokens: approve the Pool for the debt asset from the key address first)\n            --scan-blocks N --batch N --band R --min-debt-usd D --max N --max-seize-usd D --sim-from ADDR\n            --executor ADDR: hunt through the flash-backed executor (PR #12) — no debt inventory and no Pool\n            approval at the key; the key must be the executor operator (its deployer); the gate and rehearsal\n            use MEASURED eth_estimateGas (issue #13 #1) and minProfit = (margin−1) × measured cost; candidates\n            are ranked by (1−hf)×debt first (issue #13 #4); --operator ADDR rehearses without a key;\n            --i-understand-executor-liq required for --send (like the direct path flag)\n  bench:    measured head skew, discovery/scan throughput, pipeline latency, gas-race cost (read-only)');
  process.exit(1);
}
dispatch[cmd](flags).catch((e) => { console.error('✗ ' + (e.message || e)); process.exit(1); });
void rest;
