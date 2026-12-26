// The page's Proof card against a lying snapshot server. Runs the real code cut out of index.html over a stub chain.
// No network, no keys.  node tools/proof-card-test.mjs [path/to/index.html]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(process.argv[2] || new URL('../index.html', import.meta.url), 'utf8');
const line = (name) => { const m = html.match(new RegExp('^const ' + name + ' = .*$', 'm')); assert.ok(m, 'page no longer defines ' + name); return m[0]; };
const from = html.indexOf('const chainProof'), to = html.indexOf('async function stats()');
assert.ok(from > 0 && to > from, 'scanChain not found in the page');
const source = ['strip', 'word', 'words', 'addr', 'T_POLICY', 'T_PROTECTED'].map(line).join('\n') + '\n' + html.slice(from, to);
const build = new Function('proofP', 'NETS', 'rpc', 'call', 'enc', source + '\nreturn { scanChain, T_POLICY, T_PROTECTED };');

const a = (x) => '0x' + x.repeat(20), w = (n) => BigInt(n).toString(16).padStart(64, '0'), topic = (addr) => '0x' + addr.slice(2).padStart(64, '0');
const NET = { name: 'Test', guard: a('aa'), pool: a('bb'), from: 100, span: 1000, rpcs: [] };
const { T_POLICY, T_PROTECTED } = build(null, {}, null, null, {});
const tx = (n) => '0x' + w(n);
const policy = (block, logIndex, trigger, user = a('11')) => ({ blockNumber: '0x' + block.toString(16), logIndex: '0x' + logIndex.toString(16), transactionHash: tx(block * 1000 + logIndex), topics: [T_POLICY, topic(NET.pool), topic(user)], data: '0x' + w(trigger) + w(0) + w(0) + w(0) });
const protection = (block, repaid, logIndex = 0) => ({ blockNumber: '0x' + block.toString(16), logIndex: '0x' + logIndex.toString(16), transactionHash: tx(block * 1000 + 500 + logIndex), topics: [T_PROTECTED, topic(NET.pool), topic(a('11')), topic(a('22'))], data: '0x' + w(BigInt(a('33'))) + w(BigInt(a('44'))) + w(repaid) + w(0) + w(0) + w(0) + w(0) });

async function scan(chain, snapshot, head = 5000) {
  const rpc = async (method, params) => {
    if (method === 'eth_blockNumber') return '0x' + head.toString(16);
    assert.equal(method, 'eth_getLogs');
    const f = parseInt(params[0].fromBlock, 16), t = parseInt(params[0].toBlock, 16);
    return chain.filter((l) => parseInt(l.blockNumber, 16) >= f && parseInt(l.blockNumber, 16) <= t && params[0].topics[0].includes(l.topics[0]));
  };
  // oracle says 1.00 USD (8 decimals); the debt token has 6 decimals
  const call = async (_to, data) => '0x' + w(data.startsWith('0x0542975c') ? BigInt(a('55')) : data.startsWith('0xfca513a8') ? BigInt(a('66')) : data.startsWith('0xb3596f07') ? 100000000n : 6n);
  const proofP = Promise.resolve(snapshot && { chains: { t: { guard: NET.guard, from: NET.from, to: snapshot.to, logs: snapshot.logs } } });
  const r = await build(proofP, { t: NET }, rpc, call, { decimals: () => '0x313ce567' }).scanChain('t');
  return { live: r.live, protections: r.prot.length, usd: r.usd };
}

const on = policy(200, 0, 14n * 10n ** 17n), off = policy(300, 0, 0n), five = protection(400, 5_000_000n * 10n ** 6n);
const none = { live: 0, protections: 0, usd: 0 };
const cases = [
  ['empty chain, empty snapshot', () => scan([], { to: 4000, logs: [] }), none],
  ['honest snapshot of real events is counted', () => scan([on, five], { to: 4000, logs: [on, five] }), { live: 1, protections: 1, usd: 5_000_000 }],
  ['events that do not exist on chain are not counted', () => scan([], { to: 4000, logs: [on, five] }), none],
  ['a snapshot "to" far past the head is ignored, the chain is scanned', () => scan([on], { to: 10_000_000, logs: [] }), { live: 1, protections: 0, usd: 0 }],
  ['a repeated entry counts once', () => scan([five], { to: 4000, logs: [five, five, five] }), { live: 0, protections: 1, usd: 5_000_000 }],
  ['real and forged mixed: only the real one', () => scan([five], { to: 4000, logs: [five, protection(401, 9n * 10n ** 12n)] }), { live: 0, protections: 1, usd: 5_000_000 }],
  ['an inflated amount is never shown', () => scan([five], { to: 4000, logs: [protection(400, 9n * 10n ** 13n)] }), none],
  ['events after the snapshot are read from the chain', () => scan([on, protection(4500, 10n ** 6n)], { to: 4000, logs: [on] }), { live: 1, protections: 1, usd: 1 }],
  ['reordered real events cannot bring a revoked policy back', () => scan([on, off], { to: 4000, logs: [off, on] }), none],
];
let failed = 0;
for (const [name, run, want] of cases) {
  try { assert.deepEqual(await run(), want); console.log('ok   ' + name); }
  catch (e) { failed++; console.log('FAIL ' + name + ' :: ' + (e.actual ? JSON.stringify(e.actual) : e.message)); }
}
console.log(`${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
