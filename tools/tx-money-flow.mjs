#!/usr/bin/env node
// tx-money-flow.mjs — ground-truth P&L for ONE liquidation tx: every ERC20 Transfer in/out of the Morpho
// singleton and the winner's address, decoded and priced. Settles what the winner ACTUALLY received.
// usage: node tx-money-flow.mjs --rpc URL --tx 0x.. --to 0xMorpho --winner 0xWinner --label x
import { topicOf } from './winner-concentration.mjs';

const SIG_TRANSFER = 'Transfer(address,address,uint256)';
const TOPIC = topicOf(SIG_TRANSFER);
const RPC_OK = new Set(['eth_getTransactionReceipt', 'eth_call']);
const rpc = async (u, m, p) => {
  if (!RPC_OK.has(m)) throw new Error('refused ' + m);
  const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) });
  const j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 90)); return j.result;
};
const addrOf = (t) => '0x' + t.slice(-40).toLowerCase();
const a = process.argv.slice(2), o = {};
for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { o[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
if (!o.rpc || !o.tx || !o.to) { console.error('need --rpc --tx --to'); process.exit(2); }
const to = o.to.toLowerCase(), winner = (o.winner || '').toLowerCase();

const rec = await rpc(o.rpc, 'eth_getTransactionReceipt', [o.tx]);
if (!rec) { console.log('no receipt'); process.exit(1); }
console.log(`tx=${o.tx} status=${parseInt(rec.status, 16)} gasUsed=${BigInt(rec.gasUsed).toString()} effGasPrice=${(BigInt(rec.effectiveGasPrice) / 1000000000n).toString()} gwei  block=${parseInt(rec.blockNumber, 16)}`);
const flows = [];
for (const l of rec.logs) {
  if (l.topics[0] !== TOPIC || l.topics.length !== 3) continue;
  const token = l.address.toLowerCase(), from = addrOf(l.topics[1]), toA = addrOf(l.topics[2]), amt = BigInt('0x' + l.data.slice(2, 66));
  const isMorphoEdge = from === to || toA === to;
  const isWinnerEdge = winner && (from === winner || toA === winner);
  if (isMorphoEdge || isWinnerEdge) flows.push({ token, from, to: toA, amt: amt.toString(), via: isMorphoEdge ? 'morpho-edge' : 'winner-edge' });
}
// decimals for each touched token (read-only eth_call)
for (const f of flows) {
  if (f._dec !== undefined) continue;
  const d = await rpc(o.rpc, 'eth_call', [{ to: f.token, data: '0x313ce567' }, 'latest']).catch(() => null);
  f._dec = d && d !== '0x' ? Number(BigInt(d)) : null;
}
for (const f of flows) {
  const human = f._dec !== null ? (Number(BigInt(f.amt)) / 10 ** f._dec).toFixed(6) : 'dec?';
  console.log(`${f.via} token=${f.token} dec=${f._dec} ${f.from.slice(0, 10)}.. -> ${f.to.slice(0, 10)}.. amt=${f.amt} (${human})`);
}
if (!flows.length) console.log('no ERC20 edge transfers found (native-only flow or unusual pattern)');
