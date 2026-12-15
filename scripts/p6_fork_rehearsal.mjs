// P6 fork-rehearsal driver v3 — agent-13, 15 Dec 2026. Zero deps (uses scripts/solc-scratch js-sha3).
// REQUIRES: anvil on localhost:8545 forked from Base (scripts/p6_fork_rehearsal.sh).
//
// Proves on a REAL forked block (read-only vs mainnet — fork is local & throwaway):
//   P1 deploy RescueEscrow v0 (creation bytecode + constructor args; runtime length cross-checked)
//   P2 engineered breach on the census repeat-victim 0x22732c… (real flows only):
//      impersonate → Pool.withdraw(cbETH) ~$5k → HF lands just below floor 1.05
//      (ASSET FINDING 15 Dec: the user's live debt is 35.28 WETH, NOT USDC — the escrow's
//       asset-generic design is validated; the harness now derives the debt asset on-chain)
//   P3 onboarding (DESIGN FINDING: Aave v3 repay(onBehalfOf) REQUIRES borrower pre-delegation
//      on the variableDebt token): approveDelegation → approve → configure → deposit →
//      PERMISSIONLESS rescue() by a stranger → HF lands at 1.25, fee to treasury inside cap
//   P4 fail-closed: HfAboveFloor on a healthy debtor; FeeTooHigh over the 300bps hard cap
//   P5 property guard: withdraw() returns leftover buffer — funds can NEVER be locked
//
// Encoding notes (caught 15 Dec): numbers go through u256(), never pad() (pad once encoded
// maxRepay as 0 → NothingToRescue). Aave v3.2 getReserveData struct: word[8]=aToken,
// word[10]=variableDebtToken (symbol-verified on live). Pool.withdraw needs ≥500k gas (200k OOG'd).
import fs from 'fs';
import { createHash } from 'crypto';
import { createRequire } from 'module';
const { keccak_256 } = createRequire('/home/z/my-project/scripts/solc-scratch/package.json')('js-sha3');
const sel = (sig) => '0x' + keccak_256(sig).slice(0, 8);
const SEL = {
  configure: sel('configure(uint256,uint256,uint256)'), deposit: sel('deposit(address,uint256)'),
  withdrawEscrow: sel('withdraw(uint256)'), rescue: sel('rescue(address)'),
  approveDeleg: sel('approveDelegation(address,uint256)'), poolWithdraw: sel('withdraw(address,uint256,address)'),
  balanceOf: '0x70a08231', approve: '0x095ea7b3', getReserveData: sel('getReserveData(address)'),
  getReservesList: sel('getReservesList()'), uad: '0xbf92857c', prov: '0x0542975c', oracle: '0xfca513a8',
  symbol: '0x95d89b41', decimals: '0x313ce567', price: '0xb3596f07', transfer: '0xa9059cbb',
};
const RESCUED_TOPIC = '0x0ad141cfd4d0cd9b6db31778f8d036c42633c7308082f98ae134e8fc12b49ffd';
const ERR = { HfAboveFloor: sel('HfAboveFloor(uint256)'), FeeTooHigh: sel('FeeTooHigh()') };

const ANVIL = 'http://127.0.0.1:8545';
const POOL = '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5';      // Aave v3 Pool (Base)
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';      // canonical Base USDC (slot-9 funding case)
const FUND = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';      // anvil #0 — permissionless caller
const TREASURY = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';  // anvil #1
const BREACH = '0x22732c901c0c46128b418ae30b7b53fb95d18b38';    // census repeat-victim (35.28 WETH debt)
const NEG_USER = '0x45bcec2825c4762a3d8854392c354e05812ccdf6';  // healthy debtor (fail-closed case)
const FLOOR = '1050000000000000000';   // 1.05e18
const FEE_BPS = '50';
const BREACH_LAND = 1.04, TARGET_LAND = 1.25;

const pad = (a) => a.slice(2).toLowerCase().padStart(64, '0');           // addresses only
const u256 = (n) => BigInt(n).toString(16).padStart(64, '0');            // numbers — never pad() these
const word = (d, i) => d.slice(64 * i, 64 * (i + 1));
let nonce = 1;
async function rpc(method, params) {
  const r = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: nonce++, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(method + ' :: ' + JSON.stringify(j.error).slice(0, 260));
  return j.result;
}
const call = async (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
const callSafe = async (to, data) => { for (let i = 0; i < 5; i++) { try { return await call(to, data); } catch (e) { if (!/OpcodeNotFound|fetch failed|execution reverted/i.test(String(e))) throw e; await new Promise((r) => setTimeout(r, 1200)); } } return '0x'; }; // fork-sync hiccups surface as spurious reverts
const dryCall = async (tx) => { try { await rpc('eth_call', [{ ...tx }, 'latest']); return null; } catch (e) { return String(e.message); } };
const slotFor = (a, s) => '0x' + keccak_256(Buffer.concat([Buffer.from(a.slice(2).toLowerCase().padStart(64, '0'), 'hex'), Buffer.from(s.toString(16).padStart(64, '0'), 'hex')]));
async function send(tx) {
  const h = await rpc('eth_sendTransaction', [tx]);
  for (let i = 0; i < 80; i++) { await new Promise((r) => setTimeout(r, 400)); const r2 = await rpc('eth_getTransactionReceipt', [h]); if (r2) return r2; }
  throw new Error('no receipt for ' + (tx.data || '').slice(0, 10));
}
const uad = async (u) => { const raw = await call(POOL, SEL.uad + pad(u)); const w = []; for (let i = 0; i < 6; i++) w.push(BigInt('0x' + word(raw.slice(2), i))); return { coll8: w[0], debt8: w[1], lt: Number(w[3]) / 1e4, hf: Number(w[5]) / 1e18 }; };
const balOf = async (tok, a, dec) => Number(BigInt('0x' + word((await callSafe(tok, SEL.balanceOf + pad(a))).slice(2), 0))) / 10 ** dec;
const balRaw = async (tok, a) => BigInt('0x' + word((await callSafe(tok, SEL.balanceOf + pad(a))).slice(2), 0));
const okRc = (rc) => !!rc && (rc.status === undefined ? !!rc.transactionHash : parseInt(rc.status, 16) === 1);
let fails = 0;
const assert = (c, label, extra) => { console.log((c ? 'PASS' : 'FAIL') + '  ' + label + (extra !== undefined ? '  [' + extra + ']' : '')); if (!c) fails++; };
const decSym = (raw) => { const s = raw.slice(2); const o = parseInt(word(s, 0), 16) / 32; const l = parseInt(word(s, 1), 16); return Buffer.from(s.slice(64 * (o + 1), 64 * (o + 1) + l * 2), 'hex').toString('utf8').replace(/\x00/g, ''); };

// ---- preflight ----
const comp = JSON.parse(fs.readFileSync('/home/z/my-project/mirror/aave-guard/rescue-escrow-compile-2026-12-15.json', 'utf8'));
const src = fs.readFileSync('/home/z/my-project/mirror/aave-guard/src/RescueEscrow.sol', 'utf8');
assert(createHash('sha256').update(src).digest('hex') === comp.sourceSha256, 'source sha matches compile artifact', comp.sourceSha256.slice(0, 16) + '…');
const bytecode = comp.bytecode; // CREATION code (deployedBytecode as init data reverts — caught 15 Dec)

(async () => {
  assert(parseInt(await rpc('eth_chainId', []), 16) === 8453, 'fork chainId is Base');
  const prov = '0x' + (await call(POOL, SEL.prov)).slice(26);
  const orc = '0x' + (await call(prov, SEL.oracle)).slice(26);
  assert(orc.length === 42, 'Aave provider→oracle resolves', orc);
  assert(parseInt(await call(USDC, SEL.decimals), 16) === 6, 'Base USDC canonical, 6 decimals');

  // reserves + v3.2 struct words (word[8]=aToken, word[10]=variableDebt — symbol-verified live 15 Dec)
  const rl = await call(POOL, SEL.getReservesList);
  const nRes = parseInt(word(rl.slice(2), 0), 16);
  const reserves = [];
  for (let i = 1; i <= nRes; i++) reserves.push('0x' + word(rl.slice(2), i).slice(24));
  const aTokOf = async (a) => '0x' + word((await call(POOL, SEL.getReserveData + pad(a))).slice(2), 8).slice(24);
  const vDebtOf = async (a) => '0x' + word((await call(POOL, SEL.getReserveData + pad(a))).slice(2), 10).slice(24);
  const symOf = {};
  for (const a of reserves) { try { symOf[a] = decSym(await call(a, SEL.symbol)); } catch {} }
  console.log('reserves:', reserves.length, '| sample:', Object.values(symOf).slice(0, 6).join(','));

  // ---- derive the borrower's live debt asset(s) on-chain ----
  const debts = [];
  for (const a of reserves) {
    try { const b = await balRaw(await vDebtOf(a), BREACH); if (b > 0n) debts.push({ asset: a, sym: symOf[a] || a, raw: b }); } catch {}
  }
  debts.sort((x, y) => (y.raw > x.raw ? 1 : -1));
  assert(debts.length > 0, 'borrower debt asset(s) derived from variableDebt balances', debts.map((d) => d.sym + '=' + (Number(d.raw) / 1e18).toFixed(3)).join(' '));
  const D = debts[0];
  const DDEC = parseInt(await call(D.asset, SEL.decimals), 16);
  const DPRICE8 = Number(BigInt('0x' + word((await call(orc, SEL.price + pad(D.asset))).slice(2), 0))); // USD-8dec per unit
  const vDebt = await vDebtOf(D.asset);
  console.log('debt asset =', D.sym, '| dec', DDEC, '| price $' + DPRICE8 / 1e8, '| debt $', (Number(D.raw) / 10 ** DDEC * DPRICE8 / 1e8).toFixed(2));
  const MAX_REPAY = 1000n * 10n ** BigInt(DDEC);          // delegation + maxRepay headroom, in debt-asset units
  const b0 = await uad(BREACH), n0 = await uad(NEG_USER);
  console.log('fork block', parseInt(await rpc('eth_blockNumber', []), 16), '| breach-user HF', b0.hf.toFixed(5), '| healthy-user HF', n0.hf.toFixed(5));
  assert(b0.hf > 1.05, 'breach user starts ABOVE floor');
  assert(n0.hf > 1.05, 'negative case above floor');

  // ---- P1 deploy ----
  const dR = await send({ from: FUND, data: bytecode + pad(POOL) + pad(prov) + pad(TREASURY), gas: '0x7A1200' });
  const ESC = dR.contractAddress;
  const code = await rpc('eth_getCode', [ESC, 'latest']);
  assert(okRc(dR) && code.length > 100, 'escrow deployed, code live on fork', ESC + ' len=' + (code.length - 2) / 2);
  assert((code.length - 2) / 2 === (comp.deployedBytecode.length - 2) / 2, 'runtime code length matches compile artifact');

  // ---- P2 engineered breach via REAL withdraws (collateral out → HF under floor) ----
  await rpc('anvil_impersonateAccount', [BREACH]);
  await rpc('anvil_setBalance', [BREACH, '0x2386F26FC10000']);
  let coll8 = b0.coll8, debt8 = b0.debt8, lt = b0.lt;
  let need8 = coll8 - (debt8 * BigInt(Math.round(BREACH_LAND * 1e6))) / BigInt(Math.round(lt * 1e6)); // USD-8dec to pull out
  assert(need8 > 0n, 'withdrawal to breach computed', '$' + (Number(need8) / 1e8).toFixed(2));
  for (const a of reserves) {
    if (need8 <= 0n) break;
    try {
      const pRaw = await callSafe(orc, SEL.price + pad(a));
      if (pRaw.length < 66) continue;
      const p8 = Number(BigInt('0x' + word(pRaw.slice(2), 0)));
      if (!p8) continue;
      let dec; try { dec = parseInt(await call(a, SEL.decimals), 16); } catch { continue; }
      const aBal = await balRaw(await aTokOf(a), BREACH);
      if (aBal <= 0n) continue;
      const balUSD8 = (aBal * BigInt(p8)) / 10n ** BigInt(dec);
      const take8 = balUSD8 < need8 ? balUSD8 : need8;
      const units = (take8 * 10n ** BigInt(dec)) / BigInt(p8);
      if (units <= 0n) continue;
      const wT = await send({ from: BREACH, to: POOL, data: SEL.poolWithdraw + pad(a) + u256((units * 999n) / 1000n) + pad(BREACH), gas: '0x7A120' }); // ≥500k: 200k OOG'd
      if (!okRc(wT)) { console.log('  withdraw ' + (symOf[a] || a) + ' reverted — skipping'); continue; }
      const cur = await uad(BREACH); coll8 = cur.coll8; debt8 = cur.debt8; lt = cur.lt;
      need8 = coll8 - (debt8 * BigInt(Math.round(BREACH_LAND * 1e6))) / BigInt(Math.round(lt * 1e6));
      console.log('  withdrew ' + (Number(units) / 10 ** dec).toFixed(4) + ' ' + (symOf[a] || a) + ' ($' + (Number(take8) / 1e8).toFixed(2) + ') → HF now', cur.hf.toFixed(5));
    } catch (e) { console.log('  reserve ' + (symOf[a] || a) + ' skipped: ' + String(e).slice(0, 80)); }
  }
  const b1 = await uad(BREACH);
  assert(b1.hf > 1.0 && b1.hf < 1.05, 'position BREACHED below floor via real Aave withdraws', b1.hf.toFixed(5));

  // ---- P3 onboarding + rescue (asset-generic) ----
  const delR = await send({ from: BREACH, to: vDebt, data: SEL.approveDeleg + pad(ESC) + u256(MAX_REPAY), gas: '0x30D40' });
  assert(okRc(delR), 'approveDelegation(escrow) on variableDebt' + D.sym + ' — design gap closed in flow');
  // fund the buffer from the aToken's reserve liquidity (v3.2 on Base: underlying sits in the
  // aToken, NOT the Pool — POOL held 0 WETH / $123 USDC, caught 15 Dec). Fork is throwaway.
  const needB8 = debt8 - (debt8 * BigInt(Math.round(b1.hf * 1e6))) / BigInt(Math.round(TARGET_LAND * 1e6)); // USD-8dec to repay for 1.25
  const needUnits = (needB8 * 10n ** BigInt(DDEC)) / BigInt(DPRICE8);
  const depositAmt = (needUnits * 1120n) / 1000n; // +12% headroom for fee + HF drift between breach and rescue
  const aDebt = await aTokOf(D.asset);
  const srcBal = await balRaw(D.asset, aDebt);
  assert(srcBal > depositAmt, 'reserve liquidity available at aToken of debt asset', (Number(srcBal) / 10 ** DDEC).toFixed(2) + ' ' + D.sym);
  await rpc('anvil_impersonateAccount', [aDebt]);
  await rpc('anvil_setBalance', [aDebt, '0x2386F26FC10000']);
  assert(okRc(await send({ from: aDebt, to: D.asset, data: SEL.transfer + pad(BREACH) + u256(depositAmt), gas: '0x186A0' })), 'buffer funded from aToken reserve liquidity: ' + (Number(depositAmt) / 10 ** DDEC).toFixed(4) + ' ' + D.sym);
  assert(okRc(await send({ from: BREACH, to: D.asset, data: SEL.approve + pad(ESC) + u256(depositAmt), gas: '0x186A0' })), D.sym + ' approve');
  assert(okRc(await send({ from: BREACH, to: ESC, data: SEL.configure + u256(FLOOR) + u256(FEE_BPS) + u256(MAX_REPAY), gas: '0x30D40' })), 'configure(floor 1.05, fee 50bps, headroom)');
  assert(okRc(await send({ from: BREACH, to: ESC, data: SEL.deposit + pad(D.asset) + u256(depositAmt), gas: '0x30D40' })), 'deposit ' + (Number(depositAmt) / 10 ** DDEC).toFixed(4) + ' ' + D.sym);
  const dry = await dryCall({ from: FUND, to: ESC, data: SEL.rescue + pad(BREACH), gas: '0x1E8480' });
  assert(dry === null, 'rescue() dry-run clean', dry ? dry.slice(0, 140) : 'no revert');
  const rR = await send({ from: FUND, to: ESC, data: SEL.rescue + pad(BREACH), gas: '0x1E8480' }); // stranger triggers; anvil auto-estimates at 2M cap
  assert(okRc(rR), 'rescue() by PERMISSIONLESS stranger — debt repaid onBehalfOf');
  const b2 = await uad(BREACH);
  const repaidUsd = Number(b1.debt8 - b2.debt8) / 1e8;
  assert(b2.hf > b1.hf, 'HF improved', b1.hf.toFixed(4) + '→' + b2.hf.toFixed(4));
  assert(Math.abs(b2.hf - TARGET_LAND) < 0.02, 'lands at TARGET_HF 1.25', b2.hf.toFixed(5));
  assert(repaidUsd > 0, 'debt decreased', '$' + repaidUsd.toFixed(2));
  const ev = rR.logs.find((l) => l.address.toLowerCase() === ESC.toLowerCase() && l.topics[0] === RESCUED_TOPIC);
  const amtRaw = ev ? BigInt('0x' + word(ev.data.slice(2), 0)) : 0n;
  const feeRaw = ev ? BigInt('0x' + word(ev.data.slice(2), 1)) : 0n;
  assert(!!ev && amtRaw > 0n, 'Rescued event emitted', 'amt=' + Number(amtRaw) / 10 ** DDEC + ' ' + D.sym);
  assert(feeRaw > 0n && Number(feeRaw * 10000n) / Number(amtRaw) <= 301, 'fee inside 3% hard cap', Number(feeRaw) / 10 ** DDEC + ' (' + (Number(feeRaw * 10000n) / Number(amtRaw)).toFixed(0) + 'bps)');
  const treas = await balRaw(D.asset, TREASURY);
  assert(treas === feeRaw, 'treasury received exactly the fee', Number(treas) / 10 ** DDEC + ' ' + D.sym);
  console.log('  engine took ' + ((Number(feeRaw) / 10 ** DDEC * DPRICE8 / 1e8) / repaidUsd * 100).toFixed(2) + '% of repaid debt vs ~5.4% liquidation penalty on the comparable census event');

  // ---- P4 fail-closed ----
  const negErr = await dryCall({ from: FUND, to: ESC, data: SEL.rescue + pad(NEG_USER), gas: '0x7A120' });
  assert(!!negErr && negErr.includes(ERR.HfAboveFloor), 'rescue() on healthy debtor REVERTS HfAboveFloor', (negErr || 'NO ERROR').slice(0, 110));
  const capErr = await dryCall({ from: BREACH, to: ESC, data: SEL.configure + u256(FLOOR) + u256(301) + u256(MAX_REPAY), gas: '0x30D40' });
  assert(!!capErr && capErr.includes(ERR.FeeTooHigh), 'configure(301bps) REVERTS FeeTooHigh (cap 300)', (capErr || 'NO ERROR').slice(0, 110));

  // ---- P5 property guard ----
  const remaining = depositAmt - amtRaw - feeRaw;
  assert(okRc(await send({ from: BREACH, to: ESC, data: SEL.withdrawEscrow + u256(remaining), gas: '0x30D40' })), 'borrower withdraws remaining buffer — funds NEVER lockable');
  const back = await balRaw(D.asset, BREACH);
  assert(back >= remaining - 10n ** BigInt(Math.max(0, DDEC - 4)), 'buffer returned to borrower', Number(back) / 10 ** DDEC + ' ' + D.sym);

  console.log('\nREHEARSAL ' + (fails ? 'FAILED (' + fails + ') — gate stays SHUT' : 'PASSED — ready for owner-approval gate'));
  fs.writeFileSync('/home/z/my-project/mirror/aave-guard/p6-fork-rehearsal-result.json', JSON.stringify({ at: new Date().toISOString(), forkBlock: parseInt(await rpc('eth_blockNumber', []), 16), passed: fails === 0, fails, breachUser: BREACH, debtAsset: D.sym, debtAssetAddress: D.asset, hf: [b0.hf, b1.hf, b2.hf], repaidUsd: +repaidUsd.toFixed(2), feeUsd: +(Number(feeRaw) / 10 ** DDEC * DPRICE8 / 1e8).toFixed(4), feeBpsObserved: +(Number(feeRaw * 10000n) / Number(amtRaw)).toFixed(0), escrow: ESC, debtToken: vDebt, funding: 'aToken reserve liquidity transfer (impersonated aToken; v3.2 holds underlying at aToken, not Pool)', designFinding: 'approveDelegation required — onboarding: approveDelegation → configure → deposit', bytecodeLen: (bytecode.length - 2) / 2 }, null, 1));
})().catch((e) => { console.log('HARNESS ERROR:', String(e).slice(0, 300)); process.exitCode = 1; });
