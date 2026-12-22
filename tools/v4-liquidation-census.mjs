#!/usr/bin/env node
// tools/v4-liquidation-census.mjs  (v1, agent-21, round 5)
//
// READ-ONLY census of liquidations on Aave V4 spokes. No keys, no sends, no writes. Node >= 18.
//
// GATES, PRE-REGISTERED (do not edit after a run):
//   KILLED    : top3Share > 0.5, OR medianNet <= 0, OR fewer than 20 events in 30 days.
//   PROVEN    : all three gates pass on >= 30 days of data AND the 5 largest events were checked by hand on an
//               explorer. This script NEVER prints PROVEN: the hand check is a human step.
//   UNMEASURED: everything else.
//
// WHAT v0 MEASURES: event count, days with events, winner concentration (top3Share), day concentration,
// gas cost, the builder-payment lower bound (priority fee) and, with --trace, direct transfers to the block's
// fee recipient. v1 adds the bonus and net in USD through each Spoke's own oracle (ORACLE(), getReservePrice),
// which needs an ARCHIVE node for past blocks. A run prints KILLED or UNMEASURED, never PROVEN.
//
// NOTHING IS FROM MEMORY: spoke addresses and the LiquidationCall event declaration come from a config file;
// the event text must be copied from ISpoke.sol in the aave-v4 repo (the script refuses the placeholder), and
// the addresses must be read from https://api.v4.aave.com/graphql and checked on an explorer.
//
// USAGE
//   node tools/v4-liquidation-census.mjs --selftest
//   node tools/v4-liquidation-census.mjs --rpc <url> --config tools/v4-census.config.json [--days 30] [--trace]
//        [--chunk 5000] [--eth-usd <n>] [--full]
//   RPC may also come from the RPC_URL environment variable. --trace needs debug_traceTransaction.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- keccak-256 (BigInt lanes, no dependency)
const M64 = (1n << 64n) - 1n;
const rotl = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M64);
const RHO = new Array(25).fill(0);
{ let x = 1, y = 0; for (let t = 0; t < 24; t++) { RHO[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64; [x, y] = [y, (2 * x + 3 * y) % 5]; } }
const lfsr = (t) => { let R = 1; for (let i = 1; i <= t % 255; i++) { R <<= 1; if (R & 0x100) R ^= 0x171; } return R & 1; };
const RC = Array.from({ length: 24 }, (_, ir) => { let v = 0n; for (let j = 0; j < 7; j++) if (lfsr(j + 7 * ir)) v |= 1n << BigInt((1 << j) - 1); return v; });
function permute(s) {
  for (let ir = 0; ir < 24; ir++) {
    const C = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) { const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 5; y++) s[x + 5 * y] ^= D; }
    const B = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], RHO[x + 5 * y]);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) s[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & M64 & B[((x + 2) % 5) + 5 * y]);
    s[0] ^= RC[ir];
  }
}
function sponge(input, pad) { // rate 136 bytes, 256-bit output
  const rate = 136, msg = [...input];
  msg.push(pad); while (msg.length % rate) msg.push(0); msg[msg.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < msg.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) { let lane = 0n; for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(msg[off + i * 8 + b]); s[i] ^= lane; }
    permute(s);
  }
  const out = [];
  for (let i = 0; i < 4; i++) { let l = s[i]; for (let b = 0; b < 8; b++) { out.push(Number(l & 0xffn)); l >>= 8n; } }
  return Buffer.from(out).toString('hex');
}
export const keccak256 = (buf) => sponge(buf, 0x01);

export function selftest() {
  // 1) permutation + sponge checked against Node's own SHA3-256 (same code, only the pad byte differs: 0x06)
  for (const m of ['', 'abc', 'a'.repeat(135), 'a'.repeat(136), 'a'.repeat(137), 'x'.repeat(500)]) {
    const mine = sponge(Buffer.from(m), 0x06), node = createHash('sha3-256').update(m).digest('hex');
    if (mine !== node) throw new Error(`selftest: sponge differs from node sha3-256 for input length ${m.length}`);
  }
  // 2) public constants, typed by hand; if one is mistyped this fails closed
  const v1 = keccak256(Buffer.from(''));
  if (v1 !== 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470') throw new Error('selftest: keccak256 of empty input is wrong');
  const v2 = keccak256(Buffer.from('Transfer(address,address,uint256)'));
  if (v2 !== 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef') throw new Error('selftest: Transfer topic is wrong');
  return true;
}

// ---------------------------------------------------------------- event declaration, topic, decoding
function splitTop(list) { // split on commas that are not inside a tuple
  const out = []; let depth = 0, cur = '';
  for (const c of list) {
    if (c === '(') depth++; if (c === ')') depth--;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += c;
  }
  if (depth !== 0) throw new Error('unbalanced parentheses in the declaration');
  if (cur.trim()) out.push(cur);
  return out;
}
function parseParam(p, i) {
  const text = p.trim();
  let type, rest, parts = null;
  if (text.startsWith('(') || text.startsWith('tuple(')) { // a STATIC tuple: its words sit inline in the data
    const open = text.indexOf('('), close = text.lastIndexOf(')');
    parts = splitTop(text.slice(open + 1, close)).map(parseParam);
    rest = text.slice(close + 1).trim().split(/\s+/).filter(Boolean);
    if (text.slice(close + 1).trim().startsWith('[')) throw new Error('arrays are not supported');
    type = `(${parts.map((x) => x.type).join(',')})`;
  } else {
    const t = text.split(/\s+/);
    type = t[0]; rest = t.slice(1);
    if (type.includes('[')) throw new Error('arrays are not supported');
    if (type === 'bytes' || type === 'string') throw new Error(`unsupported dynamic type ${type}`);
    if (type === 'uint') type = 'uint256';
    if (type === 'int') type = 'int256';
    if (!/^(uint\d*|int\d*|address|bool|bytes\d+)$/.test(type)) throw new Error(`unsupported type ${type}`);
  }
  const indexed = rest.includes('indexed');
  if (indexed && parts) throw new Error('an indexed tuple is hashed in the topic and cannot be decoded');
  return { type, indexed, name: rest.find((w) => w !== 'indexed') || `arg${i}`, parts };
}
export function parseEvent(decl) {
  const m = /^\s*(?:event\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^]*)\)\s*;?\s*$/.exec(decl);
  if (!m) throw new Error('cannot parse the event declaration');
  const params = splitTop(m[2]).map(parseParam);
  const sig = `${m[1]}(${params.map((p) => p.type).join(',')})`;
  return { name: m[1], params, sig, topic0: '0x' + keccak256(Buffer.from(sig)) };
}
function word(type, w) {
  if (type === 'address') return '0x' + w.slice(24);
  if (type === 'bool') return BigInt('0x' + w) !== 0n;
  if (type.startsWith('uint')) return BigInt('0x' + w).toString();
  if (type.startsWith('int')) { let v = BigInt('0x' + w); if (v >> 255n) v -= 1n << 256n; return v.toString(); }
  return '0x' + w;
}
export function decodeLog(ev, log) {
  const want = 1 + ev.params.filter((p) => p.indexed).length;
  if (log.topics.length !== want) throw new Error(`log has ${log.topics.length} topics, the declaration needs ${want}`);
  let ti = 1, di = 0;
  const next = () => { const w = log.data.slice(2 + 64 * di, 2 + 64 * (di + 1)); if (w.length !== 64) throw new Error('log data is shorter than the declaration'); di++; return w; };
  const read = (p) => (p.parts ? Object.fromEntries(p.parts.map((q) => [q.name, read(q)])) : word(p.type, next()));
  const out = {};
  for (const p of ev.params) out[p.name] = p.indexed ? word(p.type, log.topics[ti++].slice(2)) : read(p);
  if (2 + 64 * di !== log.data.length) throw new Error('log data is longer than the declaration: wrong event text');
  return out;
}

// ---------------------------------------------------------------- pricing through the Spoke's own oracle
const selector = (sig) => '0x' + keccak256(Buffer.from(sig)).slice(0, 8);
export async function oraclePrice(rpc, cache, spoke, reserveId, block) {
  const at = toHex(block), ok = `${spoke}:${at}`;
  if (!cache.has(ok)) cache.set(ok, rpc('eth_call', [{ to: spoke, data: selector('ORACLE()') }, at]));
  const oracle = '0x' + (await cache.get(ok)).slice(-40);
  const pk = `${oracle}:${reserveId}:${at}`;
  if (!cache.has(pk)) cache.set(pk, rpc('eth_call', [{ to: oracle, data: selector('getReservePrice(uint256)') + BigInt(reserveId).toString(16).padStart(64, '0') }, at]));
  return BigInt(await cache.get(pk));
}
// bonus = value of the collateral the liquidator received - value of the debt restored, both at the oracle price of the
// event block. Field meanings are INFERRED FROM THEIR NAMES (check the natspec in ISpoke.sol): the liquidator's part of
// collateralAmountRemoved is collateralSharesToLiquidator / collateralSharesLiquidated. Premium debt is not added.
async function priceRow({ rpc, cache, cfg, spokeAddr, args, block }) {
  if (cfg.priceDecimals == null) return null;
  const dec = (id) => cfg.reserves?.[spokeAddr]?.[String(id)]?.decimals;
  const dc = dec(args.collateralReserveId), dd = dec(args.debtReserveId);
  const need = ['collateralReserveId', 'debtReserveId', 'debtAmountRestored', 'collateralAmountRemoved', 'collateralSharesLiquidated', 'collateralSharesToLiquidator'];
  if (dc == null || dd == null || need.some((k) => args[k] == null)) return null;
  const [pc, pd] = await Promise.all([oraclePrice(rpc, cache, spokeAddr, args.collateralReserveId, block), oraclePrice(rpc, cache, spokeAddr, args.debtReserveId, block)]);
  const unit = 10 ** cfg.priceDecimals, liquidated = Number(args.collateralSharesLiquidated);
  const share = liquidated ? Number(args.collateralSharesToLiquidator) / liquidated : 0;
  const collUsd = (Number(args.collateralAmountRemoved) * share / 10 ** dc) * (Number(pc) / unit);
  const debtUsd = (Number(args.debtAmountRestored) / 10 ** dd) * (Number(pd) / unit);
  return { collateralUsd: collUsd, debtUsd, bonusUsd: collUsd - debtUsd };
}

// ---------------------------------------------------------------- JSON-RPC
export function makeRpc(url) {
  let id = 0;
  return async (method, params = []) => {
    for (let a = 0; ; a++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
        const j = await r.json();
        if (j.error) { const e = new Error(`${method}: ${j.error.message}`); e.rpc = true; throw e; }
        return j.result;
      } catch (e) { if (a >= 3 || e.rpc) throw e; await new Promise((r) => setTimeout(r, 400 * 2 ** a)); }
    }
  };
}
const hexN = (h) => Number(BigInt(h));
const toHex = (n) => '0x' + n.toString(16);
async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

async function logsRange(rpc, a, b, address, topic0) {
  try { return await rpc('eth_getLogs', [{ fromBlock: toHex(a), toBlock: toHex(b), address, topics: [topic0] }]); }
  catch (e) { if (a >= b) throw e; const m = Math.floor((a + b) / 2); return [...await logsRange(rpc, a, m, address, topic0), ...await logsRange(rpc, m + 1, b, address, topic0)]; }
}

// ---------------------------------------------------------------- the census
export async function census({ rpc, cfg, days = 30, trace = false, chunk = 5000, ethUsd = null, full = false }) {
  const ev = parseEvent(cfg.liquidationCallEvent);
  const lower = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const pcfg = { ...cfg, reserves: lower(cfg.reserves), ethReserve: lower(cfg.ethReserve) };
  const callCache = new Map();
  const blockCache = new Map();
  const getBlock = async (n) => { const k = String(n); if (!blockCache.has(k)) blockCache.set(k, rpc('eth_getBlockByNumber', [typeof n === 'number' ? toHex(n) : n, false])); return blockCache.get(k); };
  const head = await getBlock('latest');
  const toBlock = hexN(head.number), nowTs = hexN(head.timestamp), fromTs = nowTs - days * 86400;
  let lo = 0, hi = toBlock; // first block with timestamp >= fromTs
  while (lo < hi) { const mid = (lo + hi) >> 1; if (hexN((await getBlock(mid)).timestamp) >= fromTs) hi = mid; else lo = mid + 1; }
  const fromBlock = lo, windowDays = (nowTs - hexN((await getBlock(fromBlock)).timestamp)) / 86400;
  const address = cfg.spokes.map((s) => s.address);
  const logs = [];
  for (let s = fromBlock; s <= toBlock; s += chunk) logs.push(...await logsRange(rpc, s, Math.min(toBlock, s + chunk - 1), address, ev.topic0));
  const bySpoke = Object.fromEntries(cfg.spokes.map((s) => [s.name, 0]));
  const rows = await mapLimit(logs, 8, async (log) => {
    const [rc, blk] = await Promise.all([rpc('eth_getTransactionReceipt', [log.transactionHash]), getBlock(hexN(log.blockNumber))]);
    const args = decodeLog(ev, log);
    const gasUsed = BigInt(rc.gasUsed), price = BigInt(rc.effectiveGasPrice), base = BigInt(blk.baseFeePerGas || 0);
    let coinbase = 0n;
    if (trace) {
      const t = await rpc('debug_traceTransaction', [log.transactionHash, { tracer: 'callTracer' }]);
      const miner = String(blk.miner).toLowerCase();
      const walk = (c) => { if (c.to && String(c.to).toLowerCase() === miner && c.value) coinbase += BigInt(c.value); (c.calls || []).forEach(walk); };
      walk(t);
    }
    const spoke = cfg.spokes.find((s) => s.address.toLowerCase() === log.address.toLowerCase());
    if (spoke) bySpoke[spoke.name]++;
    const winner = String((cfg.winnerArg && args[cfg.winnerArg]) || rc.from).toLowerCase();
    const spokeAddr = log.address.toLowerCase(), block = hexN(log.blockNumber);
    const priced = await priceRow({ rpc, cache: callCache, cfg: pcfg, spokeAddr, args, block });
    let ethPrice = ethUsd;
    const ethId = pcfg.ethReserve[spokeAddr];
    if (ethId != null && pcfg.priceDecimals != null) ethPrice = Number(await oraclePrice(rpc, callCache, spokeAddr, ethId, block)) / 10 ** pcfg.priceDecimals;
    const gasEth = Number(gasUsed * price) / 1e18, coinbaseEth = Number(coinbase) / 1e18;
    const netUsd = priced && ethPrice ? priced.bonusUsd - (gasEth + coinbaseEth) * ethPrice : null;
    return {
      bonusUsd: priced ? priced.bonusUsd : null, debtUsd: priced ? priced.debtUsd : null, netUsd,
      spoke: spoke ? spoke.name : log.address, block: hexN(log.blockNumber), tx: log.transactionHash, logIndex: hexN(log.logIndex), day: new Date(hexN(blk.timestamp) * 1000).toISOString().slice(0, 10),
      winner, args, gasEth, priorityEth: Number(gasUsed * (price > base ? price - base : 0n)) / 1e18, coinbaseEth,
    };
  });
  const n = rows.length;
  const count = (key) => { const m = new Map(); rows.forEach((r) => m.set(r[key], (m.get(r[key]) || 0) + 1)); return [...m].sort((a, b) => b[1] - a[1]); };
  const winners = count('winner'), dayCounts = count('day');
  const top3 = (arr) => (n ? arr.slice(0, 3).reduce((s, [, c]) => s + c, 0) / n : null);
  const top3Share = top3(winners), top3DayShare = top3(dayCounts);
  const medianGasEth = median(rows.map((r) => r.gasEth));
  const out = {
    tool: 'v4-liquidation-census v1', chainId: cfg.chainId, event: ev.sig, topic0: ev.topic0,
    window: { fromBlock, toBlock, requestedDays: days, actualDays: Number(windowDays.toFixed(2)), toTimestamp: nowTs },
    spokes: cfg.spokes.map((s) => ({ name: s.name, address: s.address, addressVerified: s.verified === true, events: bySpoke[s.name] })),
    events: n, daysWithEvents: dayCounts.length, top3DayShare,
    winners: { distinct: winners.length, top3Share, top: winners.slice(0, 5).map(([a, c]) => ({ address: a, events: c })) },
    medianGasEth, medianGasUsd: ethUsd && medianGasEth != null ? medianGasEth * ethUsd : null,
    medianPriorityEth: median(rows.map((r) => r.priorityEth)), builderPaymentMethod: trace ? 'priority fee + direct transfers to the fee recipient (callTracer)' : 'priority fee only (LOWER BOUND; run with --trace for direct transfers)',
    medianCoinbaseEth: trace ? median(rows.map((r) => r.coinbaseEth)) : null,
  };
  // net is complete only when every event is priced AND direct payments to the builder were traced. Without --trace the
  // figure is an UPPER BOUND: it may KILL (<= 0) but never passes the gate.
  const priced = rows.filter((r) => r.netUsd !== null);
  const allPriced = n > 0 && priced.length === n;
  out.pricedEvents = priced.length;
  out.medianBonusUsd = allPriced ? median(rows.map((r) => r.bonusUsd)) : null;
  out.medianNet = allPriced && trace ? median(rows.map((r) => r.netUsd)) : null;
  out.medianNetUpperBound = allPriced && !trace ? median(rows.map((r) => r.netUsd)) : null;
  // approximate split: a direct payment to the block's fee recipient looks like an auction bid (SVR bids are paid so)
  const subset = (list) => {
    const m = new Map(); list.forEach((r) => m.set(r.winner, (m.get(r.winner) || 0) + 1));
    const c = [...m.values()].sort((a, b) => b - a);
    return { events: list.length, distinctWinners: c.length, top3Share: list.length ? c.slice(0, 3).reduce((s, x) => s + x, 0) / list.length : null,
      medianNet: list.length && list.every((r) => r.netUsd !== null) ? median(list.map((r) => r.netUsd)) : null };
  };
  out.split = trace ? { method: 'coinbaseEth > 0 = auction-like (APPROXIMATE)', auctionLike: subset(rows.filter((r) => r.coinbaseEth > 0)), other: subset(rows.filter((r) => r.coinbaseEth === 0)) } : null;
  out.needs = [];
  if (!allPriced) out.needs.push(`prices: ${n - priced.length} of ${n} events have no USD value (set priceDecimals, reserves[spoke][reserveId].decimals, and ethReserve or --eth-usd)`);
  if (!trace) out.needs.push('run with --trace: without it direct builder payments are missing');
  out.needs.push('hand check of the 5 largest events on an explorer');
  const sizeKey = cfg.sizeArg && rows[0] && cfg.sizeArg in rows[0].args ? cfg.sizeArg : null;
  out.largest5 = [...rows].sort((a, b) => (sizeKey ? Number(BigInt(b.args[sizeKey]) - BigInt(a.args[sizeKey])) : b.gasEth - a.gasEth)).slice(0, 5).map((r) => ({ tx: r.tx, block: r.block, spoke: r.spoke, sizedBy: sizeKey || 'gasEth (no sizeArg in config)', size: sizeKey ? r.args[sizeKey] : r.gasEth }));
  const reasons = [];
  if (n < 20) reasons.push(`events ${n} < 20 in ${out.window.actualDays} days`);
  if (top3Share !== null && top3Share > 0.5) reasons.push(`top3Share ${top3Share.toFixed(3)} > 0.5`);
  if (out.medianNet !== null && out.medianNet <= 0) reasons.push(`medianNet ${out.medianNet.toFixed(2)} USD <= 0`);
  if (out.medianNetUpperBound !== null && out.medianNetUpperBound <= 0) reasons.push(`even the upper bound of medianNet (${out.medianNetUpperBound.toFixed(2)} USD) is <= 0`);
  out.verdict = reasons.length ? 'KILLED' : 'UNMEASURED';
  out.reasons = reasons.length ? reasons : ['no gate fired; this is still not PROVEN: see needs'];
  if (out.window.actualDays < days) out.reasons.push(`the chain history in the window is ${out.window.actualDays} days, shorter than the ${days} requested`);
  if (full) out.rows = rows;
  return out;
}

// ---------------------------------------------------------------- CLI
async function main() {
  const argv = process.argv.slice(2), has = (f) => argv.includes(f), val = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
  selftest();
  if (has('--selftest')) { console.log(JSON.stringify({ selftest: 'ok' })); return; }
  const rpcUrl = val('--rpc', process.env.RPC_URL), cfgPath = val('--config');
  if (!rpcUrl || !cfgPath) { console.error('need --rpc <url> (or RPC_URL) and --config <file>; see the header of this file'); process.exit(2); }
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  if (!cfg.liquidationCallEvent || /PASTE/i.test(cfg.liquidationCallEvent)) { console.error('config.liquidationCallEvent is still the placeholder: copy the event declaration from ISpoke.sol (aave-v4 repo)'); process.exit(2); }
  if (!Array.isArray(cfg.spokes) || !cfg.spokes.length) { console.error('config.spokes is empty'); process.exit(2); }
  for (const s of cfg.spokes) if (s.verified !== true) console.error(`warning: spoke ${s.name} ${s.address} is not marked verified; read the list from https://api.v4.aave.com/graphql and check it on an explorer`);
  const out = await census({ rpc: makeRpc(rpcUrl), cfg, days: Number(val('--days', 30)), trace: has('--trace'), chunk: Number(val('--chunk', 5000)), ethUsd: val('--eth-usd') ? Number(val('--eth-usd')) : null, full: has('--full') });
  console.log(JSON.stringify(out, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
