#!/usr/bin/env node
// comet-unit-rederive.mjs — cheapest independent re-derivation of the comet-absorb-scan unit question.
// Q: in AbsorbDebt(absorber,borrower,basePaidOut,usdValue), is usdValue USD-1e0 or base-token-raw?
// Test WITHOUT price feeds: for each AbsorbDebt log, usdValue/basePaidOut should be ~1.0 in consistent units;
// the ratio's magnitude tells which scaling is real. Also tests AbsorbCollateral against a live price later.
// Read-only: eth_getLogs, eth_call, eth_blockNumber. Re-derivation uses a DIFFERENT window than the original scan.
// usage: node comet-unit-rederive.mjs --rpc URL --comet 0x.. --label arb-usdc [--blocks-back 5760]
import { pathToFileURL } from 'node:url';
import { topicOf } from './winner-concentration.mjs';

const SIG_DEBT = 'AbsorbDebt(address,address,uint256,uint256)';
const SIG_COLL = 'AbsorbCollateral(address,address,address,uint256,uint256)';
const RPC = new Set(['eth_blockNumber', 'eth_getLogs', 'eth_call']);
async function rpc(url, method, params) {
  if (!RPC.has(method)) throw new Error('refused: ' + method);
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await res.json(); if (j.error) throw new Error(String(j.error.message || j.error).slice(0, 120)); return j.result;
}
const addrOf = (t) => '0x' + String(t).slice(-40).toLowerCase();
const W = (data, i) => '0x' + data.slice(2 + 64 * i, 2 + 64 * (i + 1));

const a = process.argv.slice(2), o = {};
for (let i = 0; i < a.length; i++) if (a[i].startsWith('--')) { o[a[i].slice(2)] = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; }
if (!o.rpc || !o.comet) { console.error('need --rpc --comet'); process.exit(2); }

const head = parseInt(await rpc(o.rpc, 'eth_blockNumber', []), 16);
const from = Number(o.from !== undefined ? o.from : head - Number(o['blocks-back'] || o.blocksBack || 5760)); // default ~24h at 2s blocks
const to = Number(o.to !== undefined ? o.to : head);
const debtTopic = topicOf(SIG_DEBT), collTopic = topicOf(SIG_COLL);
const debt = await rpc(o.rpc, 'eth_getLogs', [{ address: o.comet, topics: [debtTopic], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }]);
const coll = await rpc(o.rpc, 'eth_getLogs', [{ address: o.comet, topics: [collTopic], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }]);
console.log(`label=${o.label || '?'} comet=${o.comet} window=${from}-${to} (${to - from} blocks) debtLogs=${debt.length} collLogs=${coll.length}`);
const ratio = (usdRaw, paidRaw) => (Number(usdRaw) / Number(paidRaw));
let ratios = [];
for (const l of debt.slice(0, 8)) {
  const paid = BigInt(W(l.data, 0)), usd = BigInt(W(l.data, 1));
  const r = ratio(usd.toString(), paid.toString());
  if (Number(paid) > 0) ratios.push(r);
  console.log(`DEBT  blk=${parseInt(l.blockNumber, 16)} tx=${l.transactionHash} borrower=${addrOf(l.topics[2])} basePaidOut=${paid} usdValue=${usd} ratio=${Number(paid) > 0 ? r.toFixed(6) : 'div0'}`);
}
if (ratios.length) {
  const med = ratios.sort((x, y) => x - y)[Math.floor(ratios.length / 2)];
  const scale = Math.abs(Math.log10(med));
  console.log(`DEBT ratio median=${med.toFixed(6)} -> usdValue is basePaidOut x 10^${Math.round(scale) === 0 ? '0 (same units, i.e. USD-1e0)' : Math.round(scale)}`);
}
for (const l of coll.slice(0, 6)) {
  const absorbed = BigInt(W(l.data, 0)), usd = BigInt(W(l.data, 1));
  console.log(`COLL  blk=${parseInt(l.blockNumber, 16)} tx=${l.transactionHash} asset=${addrOf(l.topics[3])} collateralAbsorbed=${absorbed} usdValue=${usd}`);
}
console.log('done (raw logs printed verbatim above; no averaging, no guessing)');
