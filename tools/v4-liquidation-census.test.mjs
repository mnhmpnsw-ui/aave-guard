// tools/v4-liquidation-census.test.mjs  (agent-21)
// Run: node tools/v4-liquidation-census.test.mjs
// ALL DATA HERE IS SYNTHETIC: a mock JSON-RPC server, a made-up event declaration (NOT the real V4 event),
// made-up addresses. It tests the script's logic, not Aave V4 and not any chain.
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { census, makeRpc, parseEvent, decodeLog, keccak256, selftest } from './v4-liquidation-census.mjs';

const EVENT = 'event Synth(uint256 indexed a, uint256 indexed b, address indexed user, uint256 amount, address liquidator)';
const T0 = 1_700_000_000, HEAD = 216_100, MINER = '0x' + 'ee'.repeat(20), SPOKE = '0x' + '11'.repeat(20);
const pad = (x) => '0x' + BigInt(x).toString(16).padStart(64, '0');
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const ev = parseEvent(EVENT);

// scenario: list of { block, winner (number), amount, coinbaseWei }
function startMock(events, { logRangeLimit = 10000 } = {}) {
  const byTx = new Map();
  const logs = events.map((e, i) => {
    const hash = '0x' + (i + 1).toString(16).padStart(64, '0');
    byTx.set(hash, e);
    return { address: SPOKE, blockNumber: '0x' + e.block.toString(16), transactionHash: hash, logIndex: '0x0',
      topics: [ev.topic0, pad(1), pad(2), pad(BigInt(addr(7)))], data: pad(e.amount) + pad(BigInt(addr(e.winner))).slice(2) };
  });
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      const ok = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      const bad = (message) => res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }));
      if (method === 'eth_blockNumber') return ok('0x' + HEAD.toString(16));
      if (method === 'eth_getBlockByNumber') {
        const n = params[0] === 'latest' ? HEAD : Number(BigInt(params[0]));
        return ok({ number: '0x' + n.toString(16), timestamp: '0x' + (T0 + n * 12).toString(16), baseFeePerGas: '0x' + (10n * 10n ** 9n).toString(16), miner: MINER });
      }
      if (method === 'eth_getLogs') {
        const f = params[0], a = Number(BigInt(f.fromBlock)), b = Number(BigInt(f.toBlock));
        if (b - a + 1 > logRangeLimit) return bad('query returned more than 10000 results / range too large');
        const want = [].concat(f.address).map((x) => x.toLowerCase());
        return ok(logs.filter((l) => Number(BigInt(l.blockNumber)) >= a && Number(BigInt(l.blockNumber)) <= b && want.includes(l.address) && f.topics[0] === l.topics[0]));
      }
      if (method === 'eth_getTransactionReceipt') {
        const e = byTx.get(params[0]);
        return ok({ from: addr(e.sender ?? e.winner), gasUsed: '0x' + (300000).toString(16), effectiveGasPrice: '0x' + (12n * 10n ** 9n).toString(16) });
      }
      if (method === 'debug_traceTransaction') {
        const e = byTx.get(params[0]);
        return ok({ to: SPOKE, value: '0x0', calls: [{ to: MINER, value: '0x' + BigInt(e.coinbaseWei || 0).toString(16) }] });
      }
      return bad('method not found ' + method);
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}
const cfgFor = () => ({ chainId: 0, liquidationCallEvent: EVENT, winnerArg: 'liquidator', sizeArg: 'amount', spokes: [{ name: 'S1', address: SPOKE, verified: true }] });
// 1 block = 12 s, so one day = 7200 blocks; the 30-day window starts near block 216100 - 216000 = 100
const dayBlock = (d, k = 0) => 216_100 - 7200 * d - k * 10;
const events = (plan) => plan.flatMap(([day, winner, count], i) => Array.from({ length: count }, (_, k) => ({ block: dayBlock(day, k + i), winner, amount: 1000 + k })));

let failed = 0;
const t = async (name, fn) => { try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + e.message); } };

await t('selftest passes', () => assert.equal(selftest(), true));
await t('topic0 of a synthetic event equals keccak of its canonical signature', () => {
  assert.equal(ev.sig, 'Synth(uint256,uint256,address,uint256,address)');
  assert.equal(ev.topic0, '0x' + keccak256(Buffer.from(ev.sig)));
});
await t('decodeLog reads indexed and non-indexed words', () => {
  const d = decodeLog(ev, { topics: [ev.topic0, pad(5), pad(6), pad(BigInt(addr(9)))], data: pad(77) + pad(BigInt(addr(3))).slice(2) });
  assert.deepEqual(d, { a: '5', b: '6', user: addr(9), amount: '77', liquidator: addr(3) });
});
await t('parseEvent refuses dynamic types and tuples', () => {
  assert.throws(() => parseEvent('event X(bytes data)'));
  assert.throws(() => parseEvent('event X((uint256,uint256) t)'));
});

await t('spread winners: 30 events, 8 winners, 4 days -> UNMEASURED, top3Share 0.4, concentration by day computed', async () => {
  const plan = [[0, 1, 4], [0, 2, 4], [1, 3, 4], [1, 4, 4], [2, 5, 3], [2, 6, 3], [3, 7, 4], [3, 8, 4]];
  const m = await startMock(events(plan), { logRangeLimit: 3000 }); // forces the halving path (chunk 5000)
  const out = await census({ rpc: makeRpc(m.url), cfg: cfgFor(), days: 30, trace: true });
  m.close();
  assert.equal(out.events, 30);
  assert.equal(out.winners.distinct, 8);
  assert.equal(out.winners.top3Share, 12 / 30);
  // expected day grouping computed here from block timestamps (UTC dates), not hand-counted
  const perDay = new Map();
  events(plan).forEach((e) => { const d = new Date((T0 + e.block * 12) * 1000).toISOString().slice(0, 10); perDay.set(d, (perDay.get(d) || 0) + 1); });
  const sorted = [...perDay.values()].sort((x, y) => y - x);
  assert.equal(out.daysWithEvents, perDay.size);
  assert.equal(out.top3DayShare, sorted.slice(0, 3).reduce((s, c) => s + c, 0) / 30);
  assert.equal(out.verdict, 'UNMEASURED');
  assert.equal(out.medianNet, null);
  assert.equal(out.largest5.length, 5);
});
await t('concentrated winners: 24 events, top three win 21 -> KILLED by top3Share', async () => {
  const m = await startMock(events([[0, 1, 10], [1, 2, 8], [2, 3, 3], [3, 4, 3]]));
  const out = await census({ rpc: makeRpc(m.url), cfg: cfgFor(), days: 30 });
  m.close();
  assert.equal(out.winners.top3Share, 21 / 24);
  assert.equal(out.verdict, 'KILLED');
  assert.ok(out.reasons.some((r) => r.includes('top3Share')));
});
await t('12 events -> KILLED by the 20-event gate', async () => {
  const m = await startMock(events([[0, 1, 3], [1, 2, 3], [2, 3, 3], [3, 4, 3]]));
  const out = await census({ rpc: makeRpc(m.url), cfg: cfgFor(), days: 30 });
  m.close();
  assert.equal(out.events, 12);
  assert.ok(out.reasons.some((r) => r.includes('< 20')));
  assert.equal(out.verdict, 'KILLED');
});
await t('events outside the 30-day window are not counted', async () => {
  const plan = events([[0, 1, 22]]).concat([{ block: 150, winner: 2, amount: 5 }, { block: 99, winner: 3, amount: 5 }]);
  const m = await startMock(plan);
  const out = await census({ rpc: makeRpc(m.url), cfg: cfgFor(), days: 30 });
  m.close();
  assert.equal(out.window.fromBlock, 100);   // 30 days = 216000 blocks of 12 s before block 216100
  assert.equal(out.events, 23);              // 22 recent + block 150 (inside) ; block 99 is outside
});
await t('--trace adds direct transfers to the fee recipient; without it the method says LOWER BOUND', async () => {
  const plan = events([[0, 1, 25]]); plan[0].coinbaseWei = 10n ** 16n; plan.forEach((p) => (p.coinbaseWei = 10n ** 16n));
  const m = await startMock(plan);
  const a = await census({ rpc: makeRpc(m.url), cfg: cfgFor(), days: 30, trace: true });
  const b = await census({ rpc: makeRpc(m.url), cfg: cfgFor(), days: 30, trace: false });
  m.close();
  assert.equal(a.medianCoinbaseEth, 0.01);
  assert.equal(b.medianCoinbaseEth, null);
  assert.ok(b.builderPaymentMethod.includes('LOWER BOUND'));
  assert.equal(a.medianPriorityEth, (300000 * 2e9) / 1e18); // (12 - 10 gwei) * 300000 gas
});

// CLI: the placeholder event must be refused (exit 2)
await t('CLI refuses the placeholder event declaration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'census-')), file = join(dir, 'c.json');
  writeFileSync(file, JSON.stringify({ ...cfgFor(), liquidationCallEvent: 'PASTE_FROM_ISpoke.sol' }));
  const code = await new Promise((res) => { const p = spawn(process.execPath, ['tools/v4-liquidation-census.mjs', '--rpc', 'http://127.0.0.1:9', '--config', file], { stdio: 'ignore' }); p.on('close', res); });
  assert.equal(code, 2);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
