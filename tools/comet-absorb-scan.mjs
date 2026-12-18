#!/usr/bin/env node
// tools/comet-absorb-scan.mjs  (read-only) — profit-hunter r2 measurement for the "Compound V3 absorb fixed
// reward" idea: absorb() is permissionless, needs no capital (debt moves to reserves), and the absorber gets a
// fixed reward. Questions answered with on-chain data for ONE Comet deployment:
//   1. how many absorb events/transactions happened in the window, and the USD value absorbed (the events
//      carry usdValue — MEASURED 18 Dec 2026 on arb1.arbitrum.io (scripts/ph/comet-unit-rederive.mjs, 4 txs,
//      usdValue/basePaidOut = 100.000000 exactly => usdValue is USD x 1e8 fixed point; source: CometMainInterface.sol
//      L46/L49 "uint basePaidOut, uint usdValue"). The sum/median below divide the raw word by 1e8. For 18-dec
//      base tokens (e.g. USDe markets) the same 1e8 scale is ASSUMED, not re-derived — labelled ESTIMATE.)
//   2. who does the absorbing (top-3 share, fleet kill rule: > 50% => contested => dead)  [reuses PR #50 analyse()]
//   3. does this deployment pay a fixed absorber reward at all? eth_call liquidatorReward() — absent on some
//      deployments is itself a recorded finding. Reward $ estimate is labelled ESTIMATE (tx count x reward unit).
// Sources used, quoted in comments — never from memory:
//   - event texts: compound-finance/comet contracts/CometMainInterface.sol L46/L49
//   - comet addresses: compound-finance/comet deployments/<network>/<market>/roots.json ("comet" field)
//     (fetch the right roots.json and pass its "comet" value as --comet; do not paste addresses from memory)
// Read-only RPC set: eth_blockNumber, eth_getLogs, eth_call. No keys, no signing, no sends.
//   usage:
//     node tools/comet-absorb-scan.mjs --rpc URL --comet 0x.. --label mainnet-usdc \
//          [--days 180] [--blocks-per-day 7200] [--from N] [--to N] [--chunk 5000] [--out file.json]
//     node tools/comet-absorb-scan.mjs --selftest      (fully offline, mock RPC)
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { topicOf, keccak256, analyse } from './winner-concentration.mjs';

// resilient chunked getLogs — same halving contract as PR #50's getLogsChunked, but ALSO halves on HTTP
// errors (429/403 rate limits and archive caps, measured 18 Dec: publicnode caps polygon at 10000 blocks,
// eth archive is paywalled) and paces 250 ms between successful chunks to stay under shared free-tier
// rate limits. Halves down to 50 blocks before giving up.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function getLogsChunkedResilient(url, filter, from, to, chunk = 5000) {
  const out = []; let size = chunk, a = from;
  while (a <= to) {
    const b = Math.min(to, a + size - 1);
    try {
      const r = await rpc(url, 'eth_getLogs', [{ ...filter, fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]);
      out.push(...r); a = b + 1; if (size < chunk) size = Math.min(chunk, size * 2);
      await sleep(250);
    } catch (e) {
      if (size <= 50) throw e;
      size = Math.max(50, Math.floor(size / 2)); // range/limit/http errors: halve and retry
    }
  }
  return out;
}

const SIG_ABSORB_DEBT = 'AbsorbDebt(address,address,uint256,uint256)';
const SIG_ABSORB_COLL = 'AbsorbCollateral(address,address,address,uint256,uint256)';
const SIG_LIQ_REWARD = 'liquidatorReward()';
const SIG_BASE_TOKEN = 'baseToken()';
export const selectorOf = (sig) => topicOf(sig).slice(0, 10);
const word = (res, i) => ('0x' + res.slice(2 + 64 * i, 2 + 64 * (i + 1)));
export const addrFromWord = (w) => (typeof w === 'string' && w.length === 66 ? '0x' + w.slice(26).toLowerCase() : null);
export const u256FromWord = (w) => (typeof w === 'string' && w.length === 66 ? BigInt(w) : null);

const READ_ONLY = new Set(['eth_blockNumber', 'eth_call', 'eth_getLogs']);
export async function rpc(url, method, params) {
  if (!READ_ONLY.has(method)) throw new Error('refused: ' + method);
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!res.ok) throw new Error('http ' + res.status);
  const j = await res.json();
  if (j.error) throw new Error(String(j.error.message || JSON.stringify(j.error)));
  return j.result;
}
export async function ethCall(url, to, sig) {
  try { return await rpc(url, 'eth_call', [{ to, data: selectorOf(sig) }, 'latest']); } catch (e) { return { _err: String(e.message || e).slice(0, 80) }; }
}

export async function collect(o) {
  const head = parseInt(await rpc(o.rpc, 'eth_blockNumber', []), 16);
  const bpd = Number(o.blocksPerDay || 7200);
  const to = o.to !== undefined ? Number(o.to) : head;
  const from = o.from !== undefined ? Number(o.from) : Math.max(0, to - Math.round(Number(o.days || 180) * bpd));
  const debtTopic = topicOf(SIG_ABSORB_DEBT), collTopic = topicOf(SIG_ABSORB_COLL);
  const chunk = Number(o.chunk || 20000);

  const [debtLogs, collLogs] = await Promise.all([
    getLogsChunkedResilient(o.rpc, { address: o.comet, topics: [debtTopic] }, from, to, chunk),
    getLogsChunkedResilient(o.rpc, { address: o.comet, topics: [collTopic] }, from, to, chunk),
  ]);

  const rows = [];
  for (const l of debtLogs) rows.push({ kind: 'debt', absorber: addrFromWord(l.topics[1]), usdValue: u256FromWord(word(l.data, 1)), basePaidOut: u256FromWord(word(l.data, 0)), tx: l.transactionHash, block: parseInt(l.blockNumber, 16) });
  for (const l of collLogs) rows.push({ kind: 'collateral', absorber: addrFromWord(l.topics[1]), usdValue: u256FromWord(word(l.data, 1)), collateralAbsorbed: u256FromWord(word(l.data, 0)), tx: l.transactionHash, block: parseInt(l.blockNumber, 16) });

  const evs = rows.map((r) => ({ winner: r.absorber, block: r.block, value: Number(r.usdValue || 0n) / 1e8 }));
  const conc = analyse(evs, { killTop3: 0.5, minEvents: 20 });

  const rewardRes = await ethCall(o.rpc, o.comet, SIG_LIQ_REWARD);
  const baseRes = await ethCall(o.rpc, o.comet, SIG_BASE_TOKEN);
  const liquidatorReward = u256FromWord(typeof rewardRes === 'string' ? word(rewardRes, 0) : 'x') === null ? null : u256FromWord(word(rewardRes, 0)).toString();
  const baseToken = addrFromWord(typeof baseRes === 'string' ? word(baseRes, 0) : '');

  const txCount = new Set(rows.map((r) => r.tx)).size;
  return {
    label: o.label || 'comet', comet: o.comet, head, window: { from, to, days: o.days || 180, blocksPerDay: bpd },
    topic0: { absorbDebt: debtTopic, absorbCollateral: collTopic },
    absorbEvents: rows.length, absorbTransactions: txCount,
    usdValueSumAbsorbed: rows.reduce((s, r) => s + Number(r.usdValue || 0n) / 1e8, 0),
    usdValueMedianPerEvent: (() => { const xs = rows.map((r) => Number(r.usdValue || 0n) / 1e8).sort((a, b) => a - b); return xs.length ? xs[Math.floor((xs.length - 1) / 2)] : null; })(),
    absorbers: { top1Share: conc.top1Share, top3Share: conc.top3Share, distinctWinners: conc.distinctWinners, verdict: conc.verdict, top10: conc.top10 },
    liquidatorReward: liquidatorReward, baseToken: baseToken, liquidatorRewardGetterPresent: liquidatorReward !== null,
    rewardEstimateIfWeAbsorbedOnce: liquidatorReward !== null ? { note: 'ESTIMATE: fixed reward paid per absorb() transaction, in base token units', units: liquidatorReward } : { note: 'absent on this deployment — measured by eth_call revert' },
  };
}

// ---------- selftest (offline: parsing vectors + mock RPC with and without the reward getter) ----------
async function selftest() {
  const ok = []; const check = (name, cond) => { ok.push([name, !!cond]); console.log((cond ? 'PASS ' : 'FAIL ') + name); };
  check('selectorOf shape', /^0x[0-9a-f]{8}$/.test(selectorOf(SIG_LIQ_REWARD)));
  check('absorb selectors differ', selectorOf(SIG_ABSORB_DEBT) !== selectorOf(SIG_ABSORB_COLL));
  const hex = (x, pad) => x.toString(16).padStart(pad, '0');
  check('addrFromWord on 66-char word', addrFromWord('0x' + '0'.repeat(24) + 'ab'.repeat(20)) === '0x' + 'ab'.repeat(20));
  check('u256FromWord parses', u256FromWord('0x' + hex(1234n, 64)) === 1234n);
  check('u256FromWord rejects junk', u256FromWord('0xzz') === null);
  const mk = (kind, blk, absorber, usd, tx) => {
    const topic0 = kind === 'debt' ? topicOf(SIG_ABSORB_DEBT) : topicOf(SIG_ABSORB_COLL);
    const topics = kind === 'debt' ? [topic0, '0x' + '0'.repeat(24) + absorber.slice(2), '0x' + '0'.repeat(24) + '22'.repeat(20)] : [topic0, '0x' + '0'.repeat(24) + absorber.slice(2), '0x' + '0'.repeat(24) + '22'.repeat(20), '0x' + '0'.repeat(24) + '33'.repeat(20)];
    return { address: '0x' + '1'.repeat(40), blockNumber: hex(blk, 6), transactionHash: '0x' + tx.padStart(64, '0'), topics, data: '0x' + hex(0, 64) + hex(usd, 64) };
  };
  const A = '0x' + 'aa'.repeat(20), B = '0x' + 'bb'.repeat(20);
  // 30 absorb TXs by A (one debt log each), 10 by B — plus 5 collateral logs sharing A's tx (dedup check)
  const dataset = [
    ...[...Array(30).keys()].map((i) => mk('debt', 1000 + i * 3, A, 1000 + i, String(i))),
    ...[...Array(10).keys()].map((i) => mk('debt', 1120 + i * 3, B, 5000 + i, String(30 + i))),
    ...[...Array(5).keys()].map((i) => mk('collateral', 1000 + i * 3, A, 2000 + i, String(i))),
  ];
  const serveWith = (rewardResult) => new Promise((resolve) => {
    const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      const q = JSON.parse(b); const reply = (result, error) => res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result, error }));
      if (q.method === 'eth_blockNumber') return reply('0x' + hex(1400, 6));
      if (q.method === 'eth_getLogs') { const f = parseInt(q.params[0].fromBlock, 16), t = parseInt(q.params[0].toBlock, 16);
        if (t - f + 1 > 100) return reply(undefined, { message: 'query exceeds max block range 100' });
        const topic0 = q.params[0].topics[0]; const kind = topic0 === topicOf(SIG_ABSORB_DEBT) ? 'debt' : 'collateral';
        return reply(dataset.filter((l) => l.topics[0] === topic0 && parseInt(l.blockNumber, 16) >= f && parseInt(l.blockNumber, 16) <= t).map((l) => ({ ...l, blockNumber: '0x' + parseInt(l.blockNumber, 16).toString(16) }))); }
      if (q.method === 'eth_call') { const d = q.params[0].data; if (rewardResult === null) return reply(undefined, { message: 'execution reverted' });
        if (d.startsWith(selectorOf(SIG_LIQ_REWARD))) return reply('0x' + hex(25e6, 64));
        if (d.startsWith(selectorOf(SIG_BASE_TOKEN))) return reply('0x' + '0'.repeat(24) + 'ee'.repeat(20));
        return reply(undefined, { message: 'unexpected selector' }); }
      return reply(undefined, { message: 'unexpected ' + q.method });
    }); });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
  let srv = await serveWith('reward');
  const url = 'http://127.0.0.1:' + srv.address().port;
  const r = await collect({ rpc: url, comet: '0x' + '1'.repeat(40), from: 1000, to: 1400, chunk: 1000 });
  check('mock: 45 events seen (40 debt + 5 collateral)', r.absorbEvents === 45);
  check('mock: tx dedup gives 40 absorb transactions', r.absorbTransactions === 40);
  check('mock: verdict DEAD_CONTESTED (A = 77.8%)', r.absorbers.verdict === 'DEAD_CONTESTED' && Math.abs(r.absorbers.top1Share - 35 / 45) < 1e-9);
  check('mock: usdValue sum = (30435+50045+10010)/1e8 (usdValue is USD x 1e8, measured 18 Dec)', Math.abs(r.usdValueSumAbsorbed - (30435 + 50045 + 10010) / 1e8) < 1e-12);
  check('mock: reward getter present and parsed (25e6)', r.liquidatorRewardGetterPresent === true && r.liquidatorReward === '25000000');
  check('mock: baseToken decoded', r.baseToken === '0x' + 'ee'.repeat(20));
  srv.close();
  srv = await serveWith(null);
  const r2 = await collect({ rpc: 'http://127.0.0.1:' + srv.address().port, comet: '0x' + '1'.repeat(40), from: 1000, to: 1400, chunk: 1000 });
  check('mock: reverting getter recorded as absent, not a crash', r2.liquidatorRewardGetterPresent === false && r2.liquidatorReward === null);
  srv.close();
  let refused = false;
  try { await rpc('http://127.0.0.1:1', 'eth_sendRawTransaction', ['0x00']); } catch { refused = true; }
  check('write methods refused client-side', refused);
  const bad = ok.filter((x) => !x[1]).length;
  console.log(bad ? 'FAILED ' + bad + '/' + ok.length : 'ALL OK ' + ok.length + '/' + ok.length);
  process.exit(bad ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = process.argv.slice(2), o = {};
  for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { const k = a[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase()); o[k] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
  if (o.selftest) await selftest();
  else if (!o.rpc || !o.comet) { console.error('need --rpc --comet (or --selftest)'); process.exit(2); }
  else {
    const r = await collect(o);
    console.log(JSON.stringify(r, (k, v) => (k === 'top10' ? v.slice(0, 5) : v), 2));
    if (o.out) { const fs = await import('node:fs'); fs.writeFileSync(String(o.out), JSON.stringify(r, null, 2)); }
  }
}
