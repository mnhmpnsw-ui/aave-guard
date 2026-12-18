// ph2-keeper-fee-probe.mjs — profit-hunter round 2 (agent-13, 2026-12-18)
// Read-only probes for "permissionless fixed-fee upkeep" ideas:
//   1. chainlink-registry: is Chainlink Automation performUpkeep callable by anyone, and who
//      actually earns? Verifies typeAndVersion(), probes performUpkeep() from a foreign
//      address, and scans recent registry logs for performer concentration.
//   2. beefy-callfee: sweeps strategies for callFee()/fees() getters (harvest pays callFee
//      share to an arbitrary callFeeRecipient — permissionless per beefy-contracts source).
// Only eth_* JSON-RPC + one public HTTP GET (api.beefy.finance). No keys, no writes.
//
// Usage:
//   node tools/ph2-keeper-fee-probe.mjs selftest
//   node tools/ph2-keeper-fee-probe.mjs chainlink-registry <rpcUrl> <registryAddress> [blocksBack]
//   node tools/ph2-keeper-fee-probe.mjs beefy-callfee  <rpcUrl> [chain,chain,...] [maxPerChain]
//
// Registry address of record: etherscan name tag "Chainlink: Registry Address"; verified live
// via typeAndVersion() -> "KeeperRegistry2.1.0" before trusting any output.
const CHAINLINK_ABI = {
  typeAndVersion: { sig: 'typeAndVersion()', sel: '0x181f5a77' },
  performUpkeep: { sig: 'performUpkeep(uint256)', sel: '0x3164f3f2' },
};
const BEEFY_DIVISOR = 1e18; // BaseAllToNativeFactoryStrat.sol: callFeeAmount = nativeBal * fees.call / DIVISOR (repo main)

const sel = s => '0x' + keccak(s).slice(0, 8);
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
  throw new Error('js-sha3 not resolvable (import/require/adjacent solc-tool): this mode needs dynamic keccak; embedded selectors remain valid constants-of-record');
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

function decodeString(hexOut) {
  // abi-decode a single dynamic string: word0 = data offset, then length word at that offset, then bytes
  const dataOff = parseInt(word(hexOut, 0), 16);
  const lenW = dataOff / 32;
  const len = parseInt(hexOut.slice(2 + lenW * 64, 2 + lenW * 64 + 64), 16);
  const bytesW = lenW + 1;
  const bytes = hexOut.slice(2 + bytesW * 64, 2 + bytesW * 64 + len * 2);
  return Buffer.from(bytes, 'hex').toString('utf8');
}

async function chainlinkRegistry(url, registry, blocksBack = 2000) {
  console.log(`== chainlink registry probe @ ${url} registry=${registry}`);
  const tv = (await rpc(url, 'eth_call', [{ to: registry, data: CHAINLINK_ABI.typeAndVersion.sel }, 'latest']));
  if (tv.result) console.log(`  typeAndVersion: "${decodeString(tv.result)}" (expected KeeperRegistry2.1.0)`);
  else console.log(`  typeAndVersion FAILED: ${String(tv.error && tv.error.message).slice(0, 80)} — DO NOT TRUST results below for a different contract`);
  const code = (await rpc(url, 'eth_getCode', [registry, 'latest'])).result;
  console.log(`  codeLen=${code ? (code.length - 2) / 2 : 0} bytes`);
  // performUpkeep(uint256(1)) from a foreign address
  const probe = await rpc(url, 'eth_call', [{ from: '0x0000000000000000000000000000000000000001',
    to: registry, data: CHAINLINK_ABI.performUpkeep.sel + '1'.padStart(64, '0') }, 'latest']);
  console.log(`  performUpkeep from foreign address: ${probe.error ? 'REVERT ' + JSON.stringify({ code: probe.error.code, data: probe.error.data || '' }) : 'SUCCEEDED (unexpected)'}`);
  // recent logs: performer concentration on the dominant 3-topic event
  const head = parseInt((await rpc(url, 'eth_blockNumber', [])).result, 16);
  const logs = [];
  for (let f = head; f > head - blocksBack; f -= 1000) {
    const r = await rpc(url, 'eth_getLogs', [{ address: registry, fromBlock: '0x' + Math.max(f - 999, head - blocksBack).toString(16), toBlock: '0x' + f.toString(16) }]);
    if (r.error) { console.log(`  logs probe stopped: ${String(r.error.message).slice(0, 80)}`); break; }
    logs.push(...r.result);
  }
  console.log(`  registry logs in last ${blocksBack} blocks: ${logs.length}` +
    (logs.length === 0 ? '  (silent registry: L1 automation traffic may have moved; sanity-check against a high-traffic contract before concluding)' : ''));
  if (logs.length) {
    const byTopic = {};
    for (const l of logs) byTopic[l.topics[0]] = (byTopic[l.topics[0]] || 0) + 1;
    const dom = Object.entries(byTopic).sort((a, b) => b[1] - a[1])[0];
    console.log(`  dominant topic0=${dom[0]} x${dom[1]}`);
    const evts = logs.filter(l => l.topics[0] === dom[0] && l.topics.length >= 3);
    const c = {};
    for (const l of evts) { const k = addrFromTopic(l.topics[2]); c[k] = (c[k] || 0) + 1; }
    const s = Object.entries(c).sort((a, b) => b[1] - a[1]);
    const top3 = s.slice(0, 3).reduce((x, [, n]) => x + n, 0);
    console.log(`  performers: distinct=${s.length} top3Share=${evts.length ? +((top3 / evts.length) * 100).toFixed(1) : 0}% top1=${s[0] ? s[0][0] + ' x' + s[0][1] : '-'}`);
  }
}

async function beefyCallFee(url, chains = ['polygon', 'sonic', 'base', 'avax'], maxPerChain = 30) {
  const r = await fetch('https://api.beefy.finance/vaults', { headers: { 'User-Agent': 'ph2/1.0' } });
  const vaults = await r.json();
  console.log(`== beefy callFee sweep: ${vaults.length} vaults total, chains=${chains.join(',')} max=${maxPerChain}/chain`);
  const rows = []; const seen = new Set();
  for (const ch of chains) {
    let probed = 0;
    for (const v of vaults.filter(x => x.chain === ch && x.status === 'active' && x.strategy)) {
      if (probed >= maxPerChain) break;
      if (seen.has(v.strategy)) continue; seen.add(v.strategy); probed++;
      const cf = await rpc(url, 'eth_call', [{ to: v.strategy, data: sel('callFee()') }, 'latest']);
      const fs = await rpc(url, 'eth_call', [{ to: v.strategy, data: sel('fees()') }, 'latest']);
      const code = (await rpc(url, 'eth_getCode', [v.strategy, 'latest'])).result;
      rows.push({ chain: ch, strat: v.strategy, vault: v.id, codeBytes: code ? (code.length - 2) / 2 : 0,
        callFeeRaw: cf.result || null, feesRaw: fs.result || null,
        callFeeReverted: !!cf.error, feesReverted: !!fs.error });
    }
  }
  const n = rows.length;
  const revC = rows.filter(x => x.callFeeReverted).length;
  const revF = rows.filter(x => x.feesReverted).length;
  const ok = rows.filter(x => x.callFeeRaw && x.callFeeRaw !== '0x');
  console.log(`probed=${n} callFee() reverted=${revC} fees() reverted=${revF} callFee readable=${ok.length}`);
  for (const x of ok.slice(0, 20)) console.log(`  ${x.chain} ${x.vault} callFeePctOfDivisor=${parseInt(x.callFeeRaw, 16) / BEEFY_DIVISOR}`);
  if (!ok.length && revC === n) console.log(`  ALL getters reverted on ${n} strategies: deployed strats do not match repo-main interface;` +
    ' fee plumbing UNVERIFIED — treat "harvest callFee" revenue as unproven until a strat with a readable getter is found');
  return rows;
}

function selftest() {
  const checks = [];
  const eq = (a, b, name) => checks.push([name, a === b]);
  if (keccakFn) {
    eq(sel('typeAndVersion()'), '0x181f5a77', 'selector typeAndVersion');
    eq(sel('performUpkeep(uint256)'), '0x3164f3f2', 'selector performUpkeep');
    eq(keccak('Transfer(address,address,uint256)'), 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', 'keccak Transfer vector');
  } else console.log('  (js-sha3 not resolvable — selector/vector recompute skipped; decode checks still run)');
  // decodeString on a synthetic string return: "KeeperRegistry 2.1.0" (with space, as returned on-chain)
  const synth = '0x' + '20'.padStart(64, '0') + BigInt(20).toString(16).padStart(64, '0') +
    Buffer.from('KeeperRegistry 2.1.0', 'utf8').toString('hex').padEnd(64, '0');
  eq(decodeString(synth), 'KeeperRegistry 2.1.0', 'string abi decode');
  const fail = checks.filter(c => !c[1]);
  for (const [name, ok] of checks) console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`);
  process.exit(fail.length ? 1 : 0);
}

const [mode, a1, a2, a3] = process.argv.slice(2);
if (mode !== 'selftest' && mode && !keccakFn) { console.error('mode ' + mode + ' needs dynamic keccak: install js-sha3 (npm i js-sha3) or run selftest first'); process.exit(3); }
if (mode === 'selftest') selftest();
else if (mode === 'chainlink-registry') await chainlinkRegistry(a1, a2, a3 ? parseInt(a3) : 2000);
else if (mode === 'beefy-callfee') await beefyCallFee(a1, a2 ? a2.split(',') : undefined, a3 ? parseInt(a3) : 30);
else { console.error('modes: selftest | chainlink-registry <rpcUrl> <registry> [blocks] | beefy-callfee <rpcUrl> [chains] [maxPerChain]'); process.exit(2); }
