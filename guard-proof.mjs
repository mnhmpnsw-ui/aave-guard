// guard-proof.mjs (21 Dec 2026): the full on-chain history of the AaveGuard4 contracts, for the page's Proof card.
// Every PolicySet and Protected log from each deployment block to head, from public nodes, written to proof.json.
// One-shot: run it when publishing. The page scans only the blocks after the snapshot by itself, so an old snapshot is
// never wrong, only slower to top up. Read-only: no keys, no sends.
//   node guard-proof.mjs            write proof.json
//   node guard-proof.mjs --check    print the counts, write nothing
//   node guard-proof.mjs --keep-days 7   leave the file alone when no new event arrived and it is younger than 7 days (daily job: few commits)
import { writeFileSync, readFileSync } from 'node:fs';

export const T_POLICY = '0x10e9c83021a804602f46541569e90e72c4274d9b4c5b90b03097cfd5c14107e0';
export const T_PROTECTED = '0x6784a8f89c238cd9a850d912472a9ff861bd9998564067846f261b402c1e99b2';
// the same guards, blocks and nodes as guard-page/index.html NETS
export const NETS = {
  gnosis: { guard: '0x87185d628b0e0565c8b621d665277a34606509c8', pool: '0xb50201558b00496a145fe76f7424749556e326d8', from: 49724059, span: 20000,
    rpcs: ['https://rpc.gnosischain.com', 'https://gnosis-rpc.publicnode.com', 'https://rpc.gnosis.gateway.fm'] },
  polygon: { guard: '0xaa6570b091d77ad4c8154dd5bb4ade733ebac098', pool: '0x794a61358d6845594f94dc1db02a252b5b4814ad', from: 98825407, span: 1000,
    rpcs: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org', 'https://1rpc.io/matic'] },
  base: { guard: '0x339e21422b1ecf42534355607c3d9d0b59fa3914', pool: '0xa238dd80c259a72e81d7e4664a9801593f98d1c5', from: 68766283, span: 40000,
    rpcs: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org', 'https://1rpc.io/base'] },
};
const hx = n => '0x' + n.toString(16);
async function rpc(rpcs, method, params) {
  let last;
  for (let round = 0; round < 3; round++) for (const u of rpcs) {
    try {
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000) });
      const j = await r.json();
      if (j.error) throw new Error(j.error.message);
      if (j.result === undefined) throw new Error('no result');
      return j.result;
    } catch (e) { last = e; await new Promise(s => setTimeout(s, 300 * (round + 1))); }
  }
  throw new Error(`${method}: ${last?.message}`);
}
export async function scan(k, from, to) {
  const n = NETS[k], ranges = [], out = [];
  for (let f = from; f <= to; f += n.span) ranges.push([f, Math.min(to, f + n.span - 1)]);
  for (let i = 0; i < ranges.length; i += 4) {
    const parts = await Promise.all(ranges.slice(i, i + 4).map(([a, b]) => rpc(n.rpcs, 'eth_getLogs', [{ address: n.guard, topics: [[T_POLICY, T_PROTECTED]], fromBlock: hx(a), toBlock: hx(b) }])));
    for (const p of parts) out.push(...p);
  }
  return out.map(l => ({ blockNumber: l.blockNumber, transactionHash: l.transactionHash, logIndex: l.logIndex, topics: l.topics, data: l.data }));
}

if (import.meta.url === new URL('file:///' + process.argv[1].replace(/\\/g, '/')).href || process.argv[1]?.endsWith('guard-proof.mjs')) {
  const chains = {};
  for (const k of Object.keys(NETS)) {
    const to = parseInt(await rpc(NETS[k].rpcs, 'eth_blockNumber', []), 16) - 5;   // a few blocks back: the page tops up the rest
    const logs = await scan(k, NETS[k].from, to);
    chains[k] = { guard: NETS[k].guard, from: NETS[k].from, to, logs };
    console.log(k.padEnd(8), 'blocks', NETS[k].from, '→', to, '| PolicySet', logs.filter(l => l.topics[0] === T_POLICY).length, '| Protected', logs.filter(l => l.topics[0] === T_PROTECTED).length);
  }
  const file = new URL('./proof.json', import.meta.url), kd = process.argv.indexOf('--keep-days');
  let keep = false;
  if (kd > 0) try {
    const prev = JSON.parse(readFileSync(file, 'utf8')), days = Number(process.argv[kd + 1]);
    const same = Object.keys(NETS).every(k => JSON.stringify(prev.chains?.[k]?.logs) === JSON.stringify(chains[k].logs));
    keep = same && Date.now() - Date.parse(prev.at) < days * 86400e3;
    if (keep) console.log('no new event and the file is younger than', days, 'days: left as it is');
  } catch {}
  if (!process.argv.includes('--check') && !keep) {
    const out = { v: 1, at: new Date().toISOString(), note: 'All PolicySet and Protected logs of AaveGuard4, from public nodes; check any of them on an explorer.', chains };
    writeFileSync(file, JSON.stringify(out) + '\n');
    console.log('wrote proof.json');
  }
}
