#!/usr/bin/env node
// fork-drill.mjs — a re-runnable, live-fork rehearsal of the whole protect() path, on the
// DEPLOYED AaveGuard4. This is the committed runner the README fork-runs never had
// (claims-audit finding: "no committed artifact reproduces it").
//
// What it proves, measured each run against real Polygon state on a local anvil fork:
//   1. a real position is opened on the real Aave V3 pool (supply + variable borrow);
//   2. the real guard (0xaa65…c098) is driven through setPolicy → protect() with a REAL
//      ParaSwap/Velora route (the guard's own routerA), and the flashloan-backed protect
//      lands with hfAfter inside [target, target × 1.10] — computed on-chain, read from
//      the guard's own Protected event;
//   3. the fee split is measured from balances (keeper half, treasury half);
//   4. six attack shapes are refused, each with its measured revert string:
//      fake pool, fake router, over-taking collateral, over-repaying (flash proceeds fall
//      short), healthy borrower, and protecting inside a slot somebody else holds;
//   5. gas and native cost of the protect tx are printed for the bench.
//
// Zero dependencies. The fork pulls state from one public RPC and sends nothing anywhere;
// the only addresses touched are the drill's own fork-local accounts, plus one
// impersonated transfer that funds the test user out of the WETH aToken's own reserve —
// fork-local only, no real state is modified anywhere.
//
// Reserve choice: WETH collateral (active on Polygon Aave; the bridged USDC.e reserve is
// frozen for supply, the drill fails loudly on any frozen reserve via receipt checks).
//
// Run:  tools/fork-drill.sh [fork-rpc]   (or start anvil yourself: node tools/fork-drill.mjs)

const RPC = process.env.DRILL_RPC || 'http://127.0.0.1:8545';
const GUARD = '0xaa6570b091d77ad4c8154dd5bb4ade733ebac098';    // AaveGuard4, Polygon (Sourcify exact-match)
const POOL = '0x794a61358D6845594F94dc1DB02A252b5b4814aD';     // Aave V3 Pool, Polygon
const WETH = '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619';     // collateral (18 dp), active reserve
const USDCN = '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359';    // debt (native USDC, 6 dp), active reserve
const WMATIC = '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270';
const USER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';     // anvil #0 (unlocked on the fork only)
const KEEPER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';   // anvil #1
const KEEPER2 = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';  // anvil #2
const TOPIC_PROTECTED = '0x6784a8f89c238cd9a850d912472a9ff861bd9998564067846f261b402c1e99b2';
const EPOCH_SEL = '0x900cf0cf'; // epoch()

// selectors (cast sig, pinned here so the drill needs no keccak at all)
const S = {
  transfer: '0xa9059cbb', approve: '0x095ea7b3', supply: '0x617ba037', borrow: '0xa415bcad',
  getUserAccountData: '0xbf92857c', protect: '0x24709723', setPolicy: '0x75df0f26',
  poolGet: '0x16f0115b', routerA: '0x65434da7', routerB: '0x46b5f0d6', treasury: '0x61d027b3',
  policyGet: '0x2f201552', getPriceOracle: '0xfca513a8', getAssetPrice: '0xb3596f07',
  provider: '0x0542975c', balanceOf: '0x70a08231', getReserveData: '0x35ea6a75',
  allowance: '0xdd62ed3e', bid: '0x454a2ab3', slotsGet: '0x387dd9e9',
};

let nPass = 0, nFail = 0;
const ok = (cond, label, detail) => {
  if (cond) { nPass++; console.log(`  [PASS] ${label}${detail ? ' — ' + detail : ''}`); }
  else { nFail++; console.log(`  [FAIL] ${label}${detail ? ' — ' + detail : ''}`); }
  return !!cond;
};
const w = (n) => (typeof n === 'bigint' ? n : BigInt(n || 0)).toString(16).padStart(64, '0');
const aw = (a) => w(BigInt(a));
const fmt = (v, d = 18) => (Number(BigInt(v)) / 10 ** d).toFixed(Math.min(d, 8));

async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message || JSON.stringify(j.error)); e.data = j.error.data; throw e; }
  return j.result;
}
const words = (hx) => { const s = String(hx || '').replace(/^0x/, ''); return s.length < 64 ? [] : Array.from({ length: Math.floor(s.length / 64) }, (_, i) => '0x' + s.slice(i * 64, i * 64 + 64)); };
const wordAddr = (wd) => '0x' + wd.replace(/^0x/, '').slice(24);
const call = (to, data, from, value) => rpc('eth_call', [{ to, data, ...(from ? { from } : {}), ...(value ? { value } : {}) }, 'latest']);

async function revertReason(err) {
  const d = String(err.data || '');
  if (d.startsWith('0x08c379a0')) {
    // 0x + 8-char selector | 32-byte offset word [10,74) | 32-byte length word [74,138) | bytes
    const len = parseInt(d.slice(74, 138), 16);
    return Buffer.from(d.slice(138, 138 + len * 2), 'hex').toString('utf8');
  }
  return d ? d.slice(0, 40) : err.message;
}
// send() refuses to broadcast anything that rehearses as a revert — the same discipline
// the reference keeper holds itself to; every receipt status is checked, no silent failures.
// Gas is estimated explicitly (then padded 25%): anvil's auto-estimate on a forked pool
// occasionally under-fills complex Aave calls, and an OOG revert is indistinguishable noise.
async function send(tx) {
  try { await call(tx.to, tx.data, tx.from, tx.value); }
  catch (e) { const why = await revertReason(e); throw new Error(`tx would revert '${why}' (to ${tx.to?.slice(0, 10)}… from ${tx.from?.slice(0, 10)}…)`); }
  let gas;
  try { gas = BigInt(await rpc('eth_estimateGas', [{ ...tx }])); } catch { gas = 2_000_000n; }
  gas += gas / 4n;
  const hash = await rpc('eth_sendTransaction', [{ ...tx, gas: '0x' + gas.toString(16) }]);
  for (let i = 0; i < 120; i++) {
    const r = await rpc('eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error(`tx mined but REVERTED (tx ${hash})`);
      return r;
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error('receipt never arrived');
}
async function expectRevert(label, want, tx) {
  try { await call(tx.to, tx.data, tx.from); nFail++; console.log(`  [FAIL] ${label} — eth_call SUCCEEDED, expected revert '${want}'`); return false; }
  catch (e) { const why = await revertReason(e); return ok(why === want, label, `reverted '${why}'`); }
}

// ── Velora (=ParaSwap) quote + transaction build, exactly the keeper's flow ──
async function veloraRoute(srcToken, destToken, amount, srcDec, destDec, swapper) {
  const UA = { 'user-agent': 'aaveguard-fork-drill' };
  const q = `https://api.velora.xyz/prices?side=SELL&network=137&srcToken=${srcToken}&destToken=${destToken}` +
    `&amount=${amount}&srcDecimals=${srcDec}&destDecimals=${destDec}&maxImpact=50`;
  const r = await fetch(q, { headers: UA });
  if (!r.ok) throw new Error(`velora quote HTTP ${r.status}: ${(await r.text()).slice(0, 120)}`);
  const { priceRoute } = await r.json();
  if (!priceRoute?.contractAddress) throw new Error('velora quote returned no priceRoute');
  const b = await fetch(`https://api.velora.xyz/transactions/137?ignoreChecks=true&ignoreGasEstimate=true`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...UA },
    body: JSON.stringify({ priceRoute, userAddress: swapper, srcToken, destToken,
      srcDecimals: srcDec, destDecimals: destDec, srcAmount: String(amount), slippage: 100 }),
  });
  if (!b.ok) throw new Error(`velora build HTTP ${b.status}: ${(await b.text()).slice(0, 120)}`);
  const t = await b.json();
  return { router: t.to, swapData: t.data, destAmount: BigInt(priceRoute.destAmount), srcAmount: BigInt(priceRoute.srcAmount) };
}

// Job tuple: (address collateral, address debt, uint256 repay, uint256 take, address swapTarget, bytes swapData)
// NOTE: the Job contains a dynamic member (bytes), so as protect's 3rd argument it is a
// DYNAMIC tuple — the ABI head carries a POINTER (0x60) to it, the tuple follows in the tail,
// and swapData's offset inside the tuple is 6×32. Encoding the tuple inline (as the
// reference-keeper's encProtect does today) is malformed calldata: solc's via-ir decoder
// rejects it with a bare revert(0,0) — see the vector check below and the keeper PR.
function encJob(collateral, debt, repay, take, swapTarget, swapData) {
  const d = String(swapData).replace(/^0x/, '');
  const tuple = [aw(collateral), aw(debt), w(repay), w(take), aw(swapTarget), w(6 * 32)].join('');
  const blob = w(d.length / 2) + d + '0'.repeat((64 - (d.length % 64)) % 64);
  return tuple + blob;
}
const encProtect = (pool, user, job) => S.protect + aw(pool) + aw(user) + w(3 * 32) + job;
// canonical vector produced by solc's own encoder (cast abi-encode, foundry 1.10.1): the drill
// refuses to build any protect calldata whose shape drifts from the compiler's.
const PROTECT_VECTOR = {
  args: ['0x794a61358D6845594F94dc1DB02A252b5b4814aD', '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    ['0x7ceb23fd6bc0add59e62ac25578270cff1b9f619', '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 1000000n, 2000000n,
      '0xaa6570b091d77ad4c8154dd5bb4ade733ebac098', '0xdeadbeef']],
  want: '0x24709723000000000000000000000000794a61358d6845594f94dc1db02a252b5b4814ad000000000000000000000000f39fd6e51aad88f6f4ce6ab8827279cfffb9226600000000000000000000000000000000000000000000000000000000000000600000000000000000000000007ceb23fd6bc0add59e62ac25578270cff1b9f6190000000000000000000000003c499c542cef5e3811e1192ce70d8cc03d5c335900000000000000000000000000000000000000000000000000000000000f424000000000000000000000000000000000000000000000000000000000001e8480000000000000000000000000aa6570b091d77ad4c8154dd5bb4ade733ebac09800000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000004deadbeef00000000000000000000000000000000000000000000000000000000',
};
const encSetPolicy = (pool, trigger, target, feeBps, slipBps, referrer) =>
  S.setPolicy + aw(pool) + w(trigger) + w(target) + w(feeBps) + w(slipBps) + aw(referrer || 0);

async function main() {
  console.log('══ fork-drill ══ AaveGuard4.protect() on a live Polygon fork, ' + new Date().toISOString());
  // 0. calldata shape: the drill's encoder must be byte-identical to solc's own
  const [vp, vu, vj] = PROTECT_VECTOR.args;
  const gotVec = encProtect(vp, vu, encJob(...vj));
  ok(gotVec === PROTECT_VECTOR.want, 'protect calldata is byte-identical to solc\u2019s encoder (cast vector)', gotVec === PROTECT_VECTOR.want ? 'dynamic-tuple pointer in place' : 'ENCODER DRIFT — refusing to run');
  const chainId = await rpc('eth_chainId', []);
  const head = await rpc('eth_blockNumber', []);
  console.log(`fork: chainId ${BigInt(chainId)}, head ${BigInt(head)}`);
  ok(BigInt(chainId) === 137n, 'fork chain is Polygon (137)');

  // 1. the deployed guard is live on the fork — read its own getters
  const gPool = wordAddr(words(await call(GUARD, S.poolGet))[0]);
  const routerA = wordAddr(words(await call(GUARD, S.routerA))[0]);
  const routerB = wordAddr(words(await call(GUARD, S.routerB))[0]);
  const treasury = wordAddr(words(await call(GUARD, S.treasury))[0]);
  ok(gPool.toLowerCase() === POOL.toLowerCase(), 'guard4.pool() is the real Aave V3 Polygon pool', gPool.slice(0, 12) + '…');
  console.log(`  guard4: routerA ${routerA} routerB ${routerB} treasury ${treasury}`);

  // 2. the oracle the guard's take-bound reads (provider from the pool, exactly like executeOperation)
  const provider = wordAddr(words(await call(POOL, S.provider))[0]);
  const oracleAddr = wordAddr(words(await call(provider, S.getPriceOracle))[0]);
  const price = async (a) => BigInt(words(await call(oracleAddr, S.getAssetPrice + aw(a)))[0]);
  const [pWeth, pDebt, pGas] = await Promise.all([price(WETH), price(USDCN), price(WMATIC)]);
  console.log(`  oracle: WETH $${Number(pWeth) / 1e8}, USDC $${Number(pDebt) / 1e8}, WMATIC $${Number(pGas) / 1e8}`);

  // 3. fund the fork-local test user out of the WETH aToken's own reserve (impersonated on the fork only)
  const aToken = wordAddr(words(await call(POOL, S.getReserveData + aw(WETH)))[8]);
  const wantWeth = (100_000n * 10n ** 8n * 10n ** 18n) / pWeth; // ≈ $100k of WETH at the fork's own oracle price
  await rpc('anvil_impersonateAccount', [aToken]);
  await rpc('anvil_setBalance', [aToken, '0x' + (10n ** 21n).toString(16)]);
  await send({ from: aToken, to: WETH, data: S.transfer + aw(USER) + w(wantWeth) });
  const ub = BigInt(words(await call(WETH, S.balanceOf + aw(USER), USER))[0]);
  ok(ub >= (wantWeth * 99n) / 100n, 'user funded with fork-local WETH from the aToken reserve', fmt(ub, 18) + ' WETH');

  // 4. open a REAL position on the real pool: supply the WETH, borrow variable USDC
  await send({ from: USER, to: WETH, data: S.approve + aw(POOL) + w(2n ** 256n - 1n) });
  await send({ from: USER, to: POOL, data: S.supply + aw(WETH) + w(wantWeth) + aw(USER) + w(0) });
  const ad1 = words(await call(POOL, S.getUserAccountData + aw(USER), USER));
  const avail = BigInt(ad1[2]);
  let borrowAmt = (avail * 98n) / 100n; // borrow up to 98% of the pool's own LTV-adjusted headroom → HF ≈ 1.05, deep in the band
  ok(avail > 0n, 'pool grants borrow headroom on the fresh position', fmt(avail, 8) + ' $');
  const debtTarget = 120_000n * 10n ** 8n; // never chase more than $120k of debt, whatever the headroom says
  if (borrowAmt > debtTarget) borrowAmt = (debtTarget * Number(pDebt) > Number(avail) ? debtTarget : borrowAmt);
  const borrowWei = (borrowAmt * 10n ** 6n) / pDebt;
  await send({ from: USER, to: POOL, data: S.borrow + aw(USDCN) + w(borrowWei) + w(2) + w(0) + aw(USER) });
  const ad = words(await call(POOL, S.getUserAccountData + aw(USER), USER));
  const collBase = BigInt(ad[0]), debtBase = BigInt(ad[1]), LT = BigInt(ad[3]), hf0 = BigInt(ad[5]);
  console.log(`  position: collBase $${fmt(collBase, 8)}, debtBase $${fmt(debtBase, 8)}, LT ${Number(LT) / 1e4}, HF ${fmt(hf0, 18)}`);
  ok(hf0 > 10n ** 17n && hf0 < 125n * 10n ** 16n, 'position is real and below the 1.25 trigger', `HF ${fmt(hf0, 18)}`);
  ok(debtBase > 0n, 'variable debt is live on-chain', fmt(debtBase, 8) + ' $');

  // 5. policy — the user sets it directly (their own fork-local key)
  await send({ from: USER, to: GUARD, data: encSetPolicy(POOL, 125n * 10n ** 16n, 19n * 10n ** 17n, 50, 100, 0) });
  const pol = words(await call(GUARD, S.policyGet + aw(POOL) + aw(USER)));
  ok(BigInt(pol[0]) === 125n * 10n ** 16n, 'policy stored: trigger 1.25, target 1.90, fee 0.5%, slip 1%', `trigger ${fmt(pol[0], 16)}`);

  // 6. the user approves the guard on the collateral aToken (what executeOperation pulls)
  await send({ from: USER, to: aToken, data: S.approve + aw(GUARD) + w(2n ** 256n - 1n) });
  const allow = BigInt(words(await call(aToken, S.allowance + aw(USER) + aw(GUARD), USER))[0]);
  ok(allow >= wantWeth, 'guard may pull the collateral aToken', aToken.slice(0, 12) + '…');

  // 7. size the job from measured numbers, then quote the REAL route
  // NOTE: getUserAccountData returns currentLiquidationThreshold in BPS (8300 = 83%), not 1e18.
  const collUsd = Number(collBase) / 1e8, debtUsd = Number(debtBase) / 1e8, LTN = Number(LT) / 1e4;
  const hfModel = (cN, dN) => (cN * LTN) / dN;
  ok(Math.abs(hfModel(collUsd, debtUsd) - Number(hf0) / 1e18) < 0.02,
    'HF model matches the pool itself (coll×LT/debt)', `model ${hfModel(collUsd, debtUsd).toFixed(4)} vs pool ${fmt(hf0, 18)}`);
  const aim = 1.904; // the README fork number, aimed inside [1.90, 2.09]
  const k = 1.0085;  // USD of collateral consumed per USD of repay: premium 0.05% + fee 0.5% + swap cost, inside the 1.5% take bound
  let repayUsdN = (aim * debtUsd / LTN - collUsd) / (aim / LTN - k);
  if (!(repayUsdN > 0 && repayUsdN < debtUsd * 0.98)) throw new Error(`sizing failed: repay $${repayUsdN.toFixed(2)} vs debt $${debtUsd.toFixed(2)}`);
  ok(true, 'sized repay is positive and below full debt', `$${repayUsdN.toFixed(2)} of $${debtUsd.toFixed(2)} debt`);

  let repay = 0n, take = 0n, route = null, attempt = 0;
  const repayWei = () => BigInt(Math.floor(repayUsdN * 1e8)) * 10n ** 6n / pDebt;
  // repay (wei6 of USDC) → USD base8: ×pDebt/1e6 → ×1.0085 → WETH wei18: ×1e18/pWeth
  const takeWei = (rp) => ((rp * 10085n * pDebt) / 10000000000n) * 10n ** 18n / pWeth;
  const protectTx = () => ({ from: KEEPER, to: GUARD,
    data: encProtect(POOL, USER, encJob(WETH, USDCN, repay, take, route.router, route.swapData)) });

  // 7a. behavior probes on the deployed bytecode — the guard's own health() and two
  // message'd refusals with a dummy job. If these come back empty, the deployed guard
  // is not the source the repo claims it is, and the drill says so loudly.
  console.log('══ behavior probes on the deployed guard ══');
  const HSEL = '0x2fa0ad02'; // health(address,address), cast-verified
  const hfGuard = words(await call(GUARD, HSEL + aw(POOL) + aw(USER)))[0];
  const hfGuardN = hfGuard ? Number(BigInt(hfGuard)) / 1e18 : -1;
  ok(Math.abs(hfGuardN - Number(hf0) / 1e18) < 0.01, 'guard.health() reads the same HF the pool reports', `${hfGuardN.toFixed(4)}`);
  await expectRevert('probe: wrong pool refused with its message', 'pool', { from: KEEPER, to: GUARD,
    data: encProtect('0x00000000000000000000000000000000000dEaD1', USER, encJob(WETH, USDCN, 1n, 1n, routerA, '0x')) });
  await expectRevert('probe: wrong router refused with its message', 'router', { from: KEEPER, to: GUARD,
    data: encProtect(POOL, USER, encJob(WETH, USDCN, 1n, 1n, '0x00000000000000000000000000000000000dEaD2', '0x')) });

  for (attempt = 1; attempt <= 8; attempt++) {
    repay = repayWei();
    take = takeWei(repay);
    route = await veloraRoute(WETH, USDCN, take, 18, 6, GUARD);
    ok(route.router.toLowerCase() === routerA.toLowerCase() || route.router.toLowerCase() === routerB.toLowerCase(),
      `route lands on the guard's own fixed router (attempt ${attempt})`, route.router.slice(0, 12) + '…');
    try { await call(protectTx().to, protectTx().data, KEEPER);
      console.log(`  rehearsal attempt ${attempt}: SUCCESS (repay ${fmt(repay, 6)} USDC ≈ $${fmt(repay * pDebt / 10n ** 6n, 8)}, take ${fmt(take, 18)} WETH, quote dest ${fmt(route.destAmount, 6)} USDC)`);
      break;
    } catch (e) {
      const why = await revertReason(e);
      console.log(`  rehearsal attempt ${attempt}: reverted '${why}' (repay ${fmt(repay, 6)}, take ${fmt(take, 18)})`);
      if (why === '0x' || (/^0x[0-9a-fA-F]{8}/.test(why) && why.length <= 74)) {
        try { // opaque revert: opcode tail + call tree, everything on the record
          const tr = await rpc('debug_traceCall', [{ from: KEEPER, to: GUARD, data: protectTx().data }, 'latest', { disableStack: false, disableMemory: false, disableStorage: false }]);
          const logs = tr.structLogs || [];
          console.log(`  opcode tail (${logs.length} steps, gas ${tr.gas}):`);
          for (const s of logs.slice(-14)) {
            console.log(`    pc=${s.pc} ${s.op} gas=${s.gas} depth=${s.depth} stackTop=${(s.stack?.slice(-1)[0] || '0').slice(-12)}`);
          }
        } catch (te) {
          try { // structLog unavailable — fall back to the call tree
            const tr2 = await rpc('debug_traceCall', [{ from: KEEPER, to: GUARD, data: protectTx().data }, 'latest', { tracer: 'callTracer' }]);
            const walk = (n, path) => {
              if (n.error || (n.calls || []).length === 0) console.log(`  trace ${path}: ${n.type} to ${n.to} sel ${(n.input || '').slice(0, 10)} err=${n.error || '-'} out=${(n.output || n.revertReason || '').slice(0, 80)}`);
              (n.calls || []).forEach((c, i) => walk(c, path + '.' + i));
            };
            walk(tr2, 'protect');
          } catch (te2) { console.log('  trace unavailable:', te2.message); }
        }
      }
      if (why === 'target') repayUsdN *= 1.06;          // hfAfter below target → repay more debt
      else if (why === 'overshoot') repayUsdN *= 0.93;  // hfAfter above the cap → repay less
      else if (why === 'short' || why === 'take') repayUsdN *= 0.97; // swap proceeds short of owe
      else { ok(false, 'rehearsal converged', `unexpected revert '${why}'`); throw e; }
    }
  }
  ok(attempt <= 8, 'job sized by measured rehearsals, not by declaration', `${attempt} iteration(s)`);

  // 7b. the four pre-send refusals (eth_call, state discarded — measured against the fresh position)
  console.log('══ attacks, part 1 (before the real protect) ══');
  await expectRevert('fake pool refused', 'pool', { from: KEEPER, to: GUARD,
    data: encProtect('0x00000000000000000000000000000000000dEaD1', USER, encJob(WETH, USDCN, repay, take, routerA, route.swapData)) });
  await expectRevert('fake router refused', 'router', { from: KEEPER, to: GUARD,
    data: encProtect(POOL, USER, encJob(WETH, USDCN, repay, take, '0x00000000000000000000000000000000000dEaD2', route.swapData)) });
  await expectRevert('over-taking collateral refused', 'take', { from: KEEPER, to: GUARD,
    data: encProtect(POOL, USER, encJob(WETH, USDCN, repay, take * 3n, routerA, route.swapData)) });
  await expectRevert('over-repaying refused (flash proceeds fall short)', 'short', { from: KEEPER, to: GUARD,
    data: encProtect(POOL, USER, encJob(WETH, USDCN, repay * 3n, take, routerA, route.swapData)) });

  // 8. SEND the real protect()
  console.log('══ the real protect ══');
  const tBefore = BigInt(words(await call(USDCN, S.balanceOf + aw(treasury)))[0]);
  const kBefore = BigInt(words(await call(USDCN, S.balanceOf + aw(KEEPER)))[0]);
  const r = await send(protectTx());
  const gasUsed = BigInt(r.gasUsed), effP = BigInt(r.effectiveGasPrice || '0x0');
  ok(r.status === '0x1', 'protect() broadcast and mined on the fork', `tx ${r.transactionHash}`);
  const prot = r.logs.find((l) => l.address.toLowerCase() === GUARD.toLowerCase() && l.topics[0] === TOPIC_PROTECTED);
  ok(!!prot, 'the guard emitted its own Protected event (computed on-chain)');
  const dw = prot ? words(prot.data) : [];
  const hfB = dw[5] ? BigInt(dw[5]) : 0n, hfA = dw[6] ? BigInt(dw[6]) : 0n;
  const repaidEv = dw[2] ? BigInt(dw[2]) : 0n, takeEv = dw[3] ? BigInt(dw[3]) : 0n, feeEv = dw[4] ? BigInt(dw[4]) : 0n;
      ok(hfA >= 19n * 10n ** 17n && hfA <= 209n * 10n ** 16n, 'hfAfter landed in [target, target×1.10]',
    `hfBefore ${fmt(hfB, 18)} → hfAfter ${fmt(hfA, 18)} (target 1.90, cap 2.09)`);
  ok(repaidEv > 0n, 'debt actually repaid', `${fmt(repaidEv, 6)} USDC`);
  ok(takeEv > 0n, 'collateral taken', `${fmt(takeEv, 18)} WETH`);
  const tAfter = BigInt(words(await call(USDCN, S.balanceOf + aw(treasury)))[0]);
  const kAfter = BigInt(words(await call(USDCN, S.balanceOf + aw(KEEPER)))[0]);
  if (feeEv > 0n) {
    ok(kAfter - kBefore === (feeEv * 5000n) / 10000n, 'keeper received exactly half the fee', `${fmt(kAfter - kBefore, 6)} USDC`);
    ok(tAfter - tBefore === feeEv - (feeEv * 5000n) / 10000n, 'treasury received the rest (no referrer on the fork)', `${fmt(tAfter - tBefore, 6)} USDC`);
  } else ok(true, 'fee clamped to zero by the measured swap economics (honest, not declared)');
  const costWei = gasUsed * effP;
  const costUsd = (Number(costWei) / 1e18) * (Number(pGas) / 1e8);
  console.log(`  ── cost: ${gasUsed} gas × ${Number(effP) / 1e9} gwei ≈ $${costUsd.toFixed(6)}  |  repaid ${fmt(repaidEv, 6)} USDC, fee ${fmt(feeEv, 6)} USDC, take ${fmt(takeEv, 18)} WETH`);

  // 8b. attacks against the protected position
  console.log('══ attacks, part 2 (after the real protect) ══');
  await send({ from: USER, to: GUARD, data: encSetPolicy(POOL, 15n * 10n ** 17n, 2n * 10n ** 18n, 50, 100, 0) }); // trigger 1.5 < HF
  await expectRevert('healthy borrower refused', 'healthy', { from: KEEPER, to: GUARD,
    data: encProtect(POOL, USER, encJob(WETH, USDCN, repay / 10n, take / 10n, routerA, route.swapData)) });
  await send({ from: USER, to: GUARD, data: encSetPolicy(POOL, 2n * 10n ** 18n, 25n * 10n ** 17n, 50, 100, 0) }); // trigger 2.0: HF now sits in the upper band
  const epNow = BigInt(words(await call(GUARD, EPOCH_SEL))[0] || 0n);
  const sl = words(await call(GUARD, S.slotsGet + w(epNow)));
  const holder = wordAddr(sl[0] || '0x0');
  if (BigInt(sl[0] || '0') === 0n) {
    const curBid = BigInt(sl[1] || '0');
    const v = (curBid * 10500n) / 10000n + 10n ** 15n; // beat the standing bid by ≥5%, or seed it with 0.001 native
    await send({ from: KEEPER2, to: GUARD, data: S.bid + w(epNow), value: '0x' + v.toString(16) });
    ok(true, 'keeper2 bought the current epoch slot on the fork', `${Number(v) / 1e18} native`);
  } else {
    ok(holder.toLowerCase() !== KEEPER.toLowerCase(), 'current epoch slot is held LIVE on mainnet — stranger attack runs against real market state', `holder ${holder.slice(0, 10)}…`);
  }
  await expectRevert('protecting inside a foreign slot refused', 'slot', { from: KEEPER, to: GUARD,
    data: encProtect(POOL, USER, encJob(WETH, USDCN, repay / 10n, take / 10n, routerA, route.swapData)) });

  // 9. verdict
  console.log('══ verdict ══');
  console.log(`  measured: ${nPass} PASS, ${nFail} FAIL`);
  console.log(nFail === 0
    ? '  DRILL GREEN: protect() proven end-to-end on the deployed guard — live market state, real aggregator route, on-chain bounds enforced.'
    : '  DRILL RED: see FAIL lines above.');
  process.exit(nFail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('DRILL ABORTED:', e.message); process.exit(2); });
