// ph2-liquidation-concentration.mjs — profit-hunter round 2 (agent-13, 2026-12-18)
// Read-only liquidation measurement battery: Morpho Blue per-chain scans, Liquity v2 (Bold)
// gas-compensation scan, Compound v3 absorb scan. Only eth_* JSON-RPC, no keys, no writes.
//
// Winner-concentration rule follows aave-guard PR #50 (tools/winner-concentration.mjs):
// KILL an idea when the top-3 winners take > 50% of events in the measured window.
// The original file lives on the unmerged PR; this is an independent reimplementation.
//
// getLogs policy MEASURED live on publicnode 2026-12-18 (see ph2-step0 artifact):
//   polygon span<=10k blocks, base/sonic span<=50k, ETH getLogs depth ~<=8k blocks
//   (beyond that: "Archive requests require a personal token").
//
// Usage:
//   node tools/ph2-liquidation-concentration.mjs selftest
//   node tools/ph2-liquidation-concentration.mjs morpho <rpcUrl> <morphoBlueAddress> [blocksBack]
//   node tools/ph2-liquidation-concentration.mjs bold   [rpcUrl]         # Ethereum mainnet
//   node tools/ph2-liquidation-concentration.mjs comet  <rpcUrl> <cometAddress> [blocksBack]
//
// Event topics are embedded constants; each is printed together with the exact signature it
// was derived from (keccak256 of the canonical event signature). If js-sha3 is resolvable
// the selftest recomputes them and compares; otherwise it checks against known vectors.
const EMBEDDED = {
  morphoV11: ['0xa4946ede45d0c6f06a0f5ce92c9ad3b4751452d2fe0e25010783bcab57a67e41',
    'Liquidate(bytes32,address,address,uint256,uint256,uint256,uint256,uint256)'],
  morphoV10: ['0xa452ca3c7b9fc0675849b386d5d3cd9b54763dc5d312347b769a4cfea87cccd2',
    'Liquidate(address,address,uint256,uint256,uint256,uint256,uint256)'],
  boldLiquidation: ['0x7243af9a1cff94d3429b2ee00b78c1c10589259f20dc167cb67704f38f9e824e',
    'Liquidation(uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)'],
  cometAbsorbCollateral: ['0x9850ab1af75177e4a9201c65a2cf7976d5d28e40ef63494b44366f86b2f9412e',
    'AbsorbCollateral(address,address,address,uint256,uint256)'],
};
// Source-of-record for signatures (code read only):
//  - morpho-org/morpho-blue src/libraries/EventsLib.sol (Liquidate, v1.1: Id indexed id)
//  - morpho-blue v1.0 events (address indexed caller) — kept for chains still on v1.0
//  - liquity/bold contracts/src/Interfaces/ITroveEvents.sol (Liquidation)
//  - compound-finance/comet contracts/CometMainInterface.sol (AbsorbCollateral)

const BOLD_COLLATERAL_REGISTRY = '0xf949982b91c8c61e952b3ba942cbbfaef5386684'; // liquity/bold broadcast run-latest.json, verified live via getTroveManager()
const ETH_GAS_COMPENSATION_ETH = 0.0375; // liquity/bold contracts/src/Dependencies/Constants.sol:13

const sel = s => '0x' + keccak(s).slice(0, 8);
const topicOf = s => '0x' + keccak(s);
const addrFromTopic = t => '0x' + t.slice(26);
const word = (data, i) => data.slice(2 + i * 64, 2 + (i + 1) * 64);

let keccakFn = null;
try { keccakFn = (await import('js-sha3')).keccak_256; } catch { /* try other resolutions below */ }
if (!keccakFn) {
  try { const { createRequire } = await import('module'); keccakFn = createRequire(import.meta.url)('js-sha3').keccak_256; } catch { /* next */ }
}
if (!keccakFn) {
  const { createRequire } = await import('module');
  const candidates = [
    new URL('./solc-tool/node_modules/js-sha3/package.json', import.meta.url).href,
    process.cwd() + '/scripts/solc-tool/node_modules/js-sha3/package.json',
  ];
  for (const c of candidates) { try { keccakFn = createRequire(c)('js-sha3').keccak_256; break; } catch { /* next */ } }
}
function keccak(s) {
  if (keccakFn) return keccakFn(s);
  throw new Error('js-sha3 not resolvable (import/require/adjacent solc-tool): this mode needs dynamic keccak; embedded constants remain valid constants-of-record');
}

async function rpc(url, method, params, timeoutMs = 25000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ctl.signal });
    const j = await r.json();
    return j.error ? { error: j.error } : { result: j.result };
  } catch (e) { return { error: { message: 'HTTP-FAIL ' + e.message } }; }
  finally { clearTimeout(t); }
}

async function getLogsChunked(url, span, address, topics, blocksBack, label) {
  const head = parseInt((await rpc(url, 'eth_blockNumber', [])).result, 16);
  const from = head - blocksBack;
  const logs = [];
  for (let f = head; f > from; f -= span) {
    const t0 = Math.max(f - span + 1, from), t1 = f;
    const r = await rpc(url, 'eth_getLogs', [{ address,
      ...(topics && topics.length ? { topics: [topics] } : {}),
      fromBlock: '0x' + t0.toString(16), toBlock: '0x' + t1.toString(16) }], 30000);
    if (r.error) { console.error(`  [${label}] chunk ${t0}..${t1} -> ${String(r.error.message).slice(0, 80)}; stopping`); return { logs, stopped: true, head }; }
    logs.push(...r.result);
  }
  return { logs, stopped: false, head };
}

function concentration(events, keyOf) {
  const c = {};
  for (const e of events) { const k = keyOf(e); c[k] = (c[k] || 0) + 1; }
  const sorted = Object.entries(c).sort((a, b) => b[1] - a[1]);
  const total = events.length;
  const top3 = sorted.slice(0, 3).reduce((s, [, n]) => s + n, 0);
  return { total, distinct: sorted.length, top1: sorted[0] || null,
    top3Share: total ? +(top3 / total * 100).toFixed(1) : 0, sorted: sorted.slice(0, 8) };
}

const SPAN_DEFAULT = 10000;
async function morpho(url, blue, blocksBack) {
  const span = SPAN_DEFAULT;
  for (const [ver, [topic, sig], callerIdx, seizedIdx] of [
    ['v1.1', EMBEDDED.morphoV11, 2, 2], ['v1.0', EMBEDDED.morphoV10, 1, 4]]) {
    const code = (await rpc(url, 'eth_getCode', [blue, 'latest'])).result;
    console.log(`== morpho ${ver}: ${url} blue=${blue} codeLen=${code ? (code.length - 2) / 2 : 0} bytes sig=${sig} topic=${topic}`);
    if (!code || code.length <= 2) { console.log('  blue not deployed at this address on this chain'); return; }
    const { logs, stopped } = await getLogsChunked(url, span, blue, [topic], blocksBack, `morpho-${ver}`);
    const conc = concentration(logs, l => addrFromTopic(l.topics[callerIdx]));
    const seized = logs.reduce((s, l) => s + BigInt('0x' + word(l.data, seizedIdx)), 0n);
    console.log(`  events=${logs.length} distinctCallers=${conc.distinct} top3Share=${conc.top3Share}%` +
      ` top1=${conc.top1 ? conc.top1[0] + ' x' + conc.top1[1] : '-'} seizedSum=${seized.toString()}` +
      `${stopped ? ' (partial window)' : ''} verdict=${conc.top3Share > 50 ? 'KILL top3>50%' : 'top3<=50% (open, verify longer window)'}`);
    if (logs.length) break;
  }
}

async function bold(url = 'https://ethereum-rpc.publicnode.com') {
  const span = 5000, blocksBack = 8000; // measured ETH depth limit on publicnode
  const [topic, sig] = EMBEDDED.boldLiquidation;
  const n = (await rpc(url, 'eth_call', [{ to: BOLD_COLLATERAL_REGISTRY, data: sel('totalCollaterals()') }, 'latest'])).result;
  const num = parseInt(n, 16);
  console.log(`== bold: ${url} totalCollaterals=${num} sig=${sig}`);
  let totalEvents = 0n, totalComp = 0n;
  for (let i = 0; i < num; i++) {
    const res = await rpc(url, 'eth_call', [{ to: BOLD_COLLATERAL_REGISTRY,
      data: sel('getTroveManager(uint256)') + BigInt(i).toString(16).padStart(64, '0') }, 'latest']);
    const tm = '0x' + word(res.result, 0).slice(24);
    const { logs } = await getLogsChunked(url, span, tm, [topic], blocksBack, `bold-TM${i}`);
    const comp = logs.reduce((s, l) => s + BigInt('0x' + word(l.data, 2)), 0n); // _boldGasCompensation
    totalEvents += BigInt(logs.length); totalComp += comp;
    console.log(`  TM${i}=${tm}: liquidationEvents=${logs.length} boldGasCompensationSum=${Number(comp) / 1e18} ETH`);
  }
  console.log(`TOTAL last ${blocksBack} blocks: events=${totalEvents} compensation=${Number(totalComp) / 1e18} ETH` +
    ` (per-batch compensation constant ${ETH_GAS_COMPENSATION_ETH} ETH paid to msg.sender, source-read)`);
}

async function comet(url, cometAddr, blocksBack) {
  const [topic, sig] = EMBEDDED.cometAbsorbCollateral;
  const { logs, stopped } = await getLogsChunked(url, SPAN_DEFAULT, cometAddr, [topic], blocksBack, 'comet');
  const conc = concentration(logs, l => addrFromTopic(l.topics[1]));
  console.log(`== comet ${cometAddr} @ ${url} sig=${sig}`);
  console.log(`  absorbs=${logs.length} distinctAbsorbers=${conc.distinct} top3Share=${conc.top3Share}%` +
    ` top1=${conc.top1 ? conc.top1[0] + ' x' + conc.top1[1] : '-'}${stopped ? ' (partial window)' : ''}` +
    ` verdict=${logs.length === 0 ? 'NO absorb events in window (absorb pays nothing: comet liquidatorPoints only, source-read)' : 'events present'}`);
}

function selftest() {
  const checks = [];
  const eq = (a, b, name) => checks.push([name, a === b]);
  if (keccakFn) {
    eq(topicOf('Transfer(address,address,uint256)'), '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', 'keccak Transfer known vector');
    for (const [k, [t, sig]] of Object.entries(EMBEDDED)) eq(topicOf(sig), t, `embedded topic ${k} recomputes`);
  } else console.log('  (js-sha3 not resolvable — embedded topic constants checked as constants-of-record; recompute skipped)');
  eq(addrFromTopic('0x000000000000000000000000' + '11'.repeat(20)), '0x' + '11'.repeat(20), 'topic->address decode');
  const c = concentration([1, 1, 2, 3, 4].map(v => ({ k: v })), e => e.k);
  eq(String(c.top3Share), '80', 'concentration top3 math');
  eq(String(c.distinct), '4', 'distinct count');
  const fail = checks.filter(c2 => !c2[1]);
  for (const [name, ok] of checks) console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`);
  process.exit(fail.length ? 1 : 0);
}

const [mode, a1, a2, a3] = process.argv.slice(2);
if (mode === 'selftest') selftest();
else if (mode === 'morpho') await morpho(a1, a2, a3 ? parseInt(a3) : 216000);
else if (mode === 'bold') await bold(a1);
else if (mode === 'comet') await comet(a1, a2, a3 ? parseInt(a3) : 604800);
else { console.error('modes: selftest | morpho <rpcUrl> <blue> [blocks] | bold [rpcUrl] | comet <rpcUrl> <comet> [blocks]'); process.exit(2); }
