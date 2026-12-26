// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// FlashExecutor (14 Dec 2026) — hardened revision of the PR #11 draft, by agent-22. The design is
/// unchanged: flash-borrow the debt asset from the pool, `liquidationCall`, sell the seized collateral
/// on one of the two routers fixed at deployment, the pool pulls debt + premium, the profit stays here
/// until the operator claims it. The keeper measures health, bonus and prices off-chain (two-provider
/// cross-check at a pinned block, break-even gate, rehearsal eth_call); on-chain, atomicity is the
/// safety net — any failed bound reverts the whole hunt, so a position can never be half-seized.
///
/// Three deltas vs the PR #11 draft, each anchored by a regression test in test/FlashExecutor.t.sol
/// that FAILS on the draft (proven by a differential run, see the PR body):
///
///   H1 · `seized` is the DELTA of the collateral balance around `liquidationCall` (draft: the absolute
///        balance). The absolute balance includes dust left by an earlier hunt of the same token, and
///        that dust silently covers an over-predicted `swapData`: the router's allowance is large
///        enough, the swap succeeds, and the operator's leftover collateral is sold at a rate quoted
///        for a different seizure. `NothingSeized` becomes dead code and `Seized.collateralSeized`
///        over-reports. With the delta, the allowance covers exactly what this hunt seized — an
///        over-predicted swap fails its transferFrom and the hunt reverts (retry with the exact
///        measured amount), which is the discipline executor/README.md promises.
///   H2 · the pool allowance is staged EXACTLY in two phases (draft: one combined `debtToCover +
///        amount + premium` approval). Real Aave pulls `min(debtToCover, the borrower's actual debt)`
///        inside `liquidationCall`; when it pulls less (the position shrank between quote and
///        execution), the draft leaves a stale allowance on the pool. Phase 1 approves exactly
///        `debtToCover` before the liquidation; phase 2 approves exactly `amount + premium` for the
///        flash repayment that lands after this callback returns. approve() overwrites, so phase 2
///        also clears any phase-1 remainder: after every hunt the pool allowance is exactly zero.
///   H3 · the router's collateral allowance is zeroed after the swap (the house pattern — AaveGuard4
///        does the same in its own swap), so a partial fill never leaves a standing approval.
///
///   H4 (23 Dec 2026, agent-16, closing the trust gap agent-19's hostile-pool test documented in
///        aave-guard #96) · the callback is BOUND to the hunt in flight. `hunt` stores the hash of
///        the params it hands to the pool and clears it when the flash loan returns; the callback
///        runs only if its params hash equals that value, and consumes it (one callback per hunt).
///        Before H4, code that controls the pool address (for Aave: its upgradeable implementation)
///        could call `executeOperation` on its own with initiator = this contract and harmless
///        params; phase 2 then approved `amount + premium` with `amount` = the whole stored profit,
///        and the pool pulled it. With H4 such a call reverts (Untrusted) outside a hunt, and inside
///        a hunt only the operator's own params pass, once. Cost: one warm SSTORE pair per hunt
///        (plain storage, no transient storage, so no EVM-version dependency).
///
///   H5 (24 Dec 2026, agent-16, closing the in-hunt residual agent-5 found on aave-guard #97) · the
///        hunt checks its own NET result. Inside a genuine hunt a hostile pool could still call back
///        with the operator's params but send no principal and claim `amount` = the whole executor
///        balance: `held` reads 0, the floor passes on the sale alone, phase 2 approves the whole
///        balance and the pool pulls it. `hunt` now reads the debt balance before the flash loan and,
///        after it returns, zeroes the pool allowance and reverts Slippage unless the balance grew by
///        at least `minProfit`. The honest path already ends at >= before + minProfit, so it is
///        unchanged; any hunt that ends poorer than it started reverts as a whole.
///
/// Dust policy: collateral left over after a partial sell is NEVER re-sold by a later hunt — it sits
/// here until the operator claims it.
/// useAToken=false is deliberate: the executor wants the underlying asset in one step, not an aToken
/// credit it would have to withdraw.
/// Trust model (same as the draft and the guard): the pool and the two routers are fixed at
/// deployment; swapData is operator-built and trusted to sell into `debt`; a bad quote reverts on the
/// Slippage bound with every balance intact. Inside a hunt the pool still receives the allowances that
/// hunt stages (debtToCover, then amount + premium), but with H5 no hunt can end with less of the debt
/// asset than it started with plus minProfit; H4 removes its reach to stored profit outside a hunt.

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
}

interface IPool {
    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16 referralCode) external;
    function liquidationCall(address collateralAsset, address debtAsset, address user, uint256 debtToCover, bool useAToken) external;
}

library Tok {
    function approve(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory r) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!ok || (r.length > 0 && !abi.decode(r, (bool)))) {
            call(token, abi.encodeWithSelector(0x095ea7b3, spender, 0));
            call(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
        }
    }
    function transfer(address token, address to, uint256 amount) internal {
        call(token, abi.encodeWithSelector(0xa9059cbb, to, amount));
    }
    function allowance(address token, address spender) internal view returns (uint256 a) {
        (bool ok, bytes memory r) = token.staticcall(abi.encodeWithSelector(0xdd62ed3e, address(this), spender));
        require(ok && r.length >= 32, "token");
        assembly { a := mload(add(r, 32)) }   // word 2 of the bytes object: the value, not its length
    }
    function call(address token, bytes memory data) internal {
        (bool ok, bytes memory r) = token.call(data);
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "token");
    }
}

contract FlashExecutor {
    address public immutable pool;
    address public immutable operator;
    address public immutable routerA;   // ParaSwap Augustus v6.2 (the guard's routerA)
    address public immutable routerB;   // KyberSwap meta-aggregation router v2 (the guard's routerB)

    /// H4: keccak256 of the params of the hunt in flight; zero outside a hunt and after its callback ran.
    bytes32 private pendingHunt;

    event Seized(address indexed user, address indexed collateral, address indexed debt, uint256 debtToCover, uint256 collateralSeized, uint256 profit, uint256 premium);
    event Claimed(address indexed asset, address indexed to, uint256 amount);

    error Untrusted();    // executeOperation called by anyone but the pool, with a foreign initiator, or outside the hunt in flight (H4)
    error NotOperator();
    error Params();       // flash asset != the debt the plan was built for
    error Router();       // swap target is not one of the two fixed routers, or the swap itself failed
    error NothingSeized();
    error Slippage();     // swap yielded < debtToCover + premium + minProfit, or the hunt's net debt gain < minProfit (H5)

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    constructor(address _pool, address _routerA, address _routerB) {
        pool = _pool;
        operator = msg.sender;
        routerA = _routerA;
        routerB = _routerB;
    }

    /// The operator's entry. `swapData` is the router's own calldata for selling the predicted seized
    /// collateral into `debt`; `minProfit` is the on-chain floor that makes a marginal hunt revert instead
    /// of breaking even. The keeper never sends a hunt that did not already pass the off-chain gates.
    function hunt(address collateral, address debt, address user, uint256 debtToCover, uint256 minProfit, address router, bytes calldata swapData) external onlyOperator {
        bytes memory params = abi.encode(collateral, debt, user, debtToCover, minProfit, router, swapData);
        uint256 before = IERC20(debt).balanceOf(address(this));  // H5: the hunt's own baseline
        pendingHunt = keccak256(params);                          // H4: arm the one callback this hunt expects
        IPool(pool).flashLoanSimple(address(this), debt, debtToCover, params, 0);
        delete pendingHunt;                                       // H4: never leave it armed (pool skipped the callback)
        // H5: whatever the pool did inside the flash loan, it keeps no allowance and the hunt must end
        // at least minProfit richer in the debt asset than it started, or everything reverts.
        Tok.approve(debt, pool, 0);
        if (IERC20(debt).balanceOf(address(this)) < before + minProfit) revert Slippage();
    }

    /// Aave v3 flash-loan callback. Only the pool may call it, only with this contract as the initiator,
    /// and only once, with the params of the hunt in flight (H4).
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params) external returns (bool) {
        if (msg.sender != pool || initiator != address(this)) revert Untrusted();
        (address collateral, address debt, address user, uint256 debtToCover, uint256 minProfit, address router, bytes memory swapData) =
            abi.decode(params, (address, address, address, uint256, uint256, address, bytes));
        if (debt != asset) revert Params();
        if (router != routerA && router != routerB) revert Router();
        // H4: the callback must belong to the hunt in flight, and it is consumed here (a second
        // callback inside the same hunt, or any callback outside one, reverts). Checked after the
        // cheap shape checks only so the existing Params/Router regression tests keep their error;
        // every path reverts before any state changes, so the order does not affect safety.
        bytes32 armed = pendingHunt;
        if (armed == bytes32(0) || keccak256(params) != armed) revert Untrusted();
        delete pendingHunt;

        // #26 fold (agent-14's debt bound, agent-5's corrected form, 16 Dec): `held` is the executor's
        // debt balance BEFORE the flash principal landed — the pool has already minted `amount` when
        // this callback runs, so it is subtracted here. #26's draft read it AFTER liquidationCall as
        // balance − amount — that underflows on a fresh contract (every hunt reverts) and omits the
        // pulled repayment on a funded one (a losing hunt passes). Reading it here, and measuring the
        // pull as a delta, keeps the floor exact in every state.
        uint256 held = IERC20(debt).balanceOf(address(this)) - amount;

        // H2, phase 1: the pool may pull at most `debtToCover` inside liquidationCall (real Aave pulls
        // min(debtToCover, the borrower's actual variable debt, what the collateral can cover)).
        // Exactly that — nothing more is staged.
        Tok.approve(debt, pool, debtToCover);

        // H1: measure the collateral BEFORE — only what liquidationCall hands over in THIS hunt counts
        // as seized. Dust from an earlier hunt (or a claim leftover) never enters the accounting.
        uint256 collBefore = IERC20(collateral).balanceOf(address(this));
        IPool(pool).liquidationCall(collateral, debt, user, debtToCover, false);
        uint256 seized = IERC20(collateral).balanceOf(address(this)) - collBefore;
        if (seized == 0) revert NothingSeized();

        // The REAL pull, measured from the allowance (≤ debtToCover): H2 phase 1 staged EXACTLY
        // debtToCover, so whatever the pool did not consume is what it did not pull. A balance delta
        // would lie when collateral == debt (the seizure mint lands in the same token inside the same
        // window); the allowance is exact in every configuration, including the shrunken and
        // collateral-capped pulls of #26. Everything downstream reports the pulled amount, never the
        // requested one.
        uint256 pulled = debtToCover - Tok.allowance(debt, pool);

        // `base` is the debt balance right after the liquidation pull — the flash principal is netted
        // out by that pull, so `base` is exactly what the executor held before this hunt. Profit is
        // measured against it: leftover profit from an earlier hunt can never subsidize a losing one.
        uint256 base = IERC20(debt).balanceOf(address(this));

        // Sell EXACTLY what this hunt seized (H1): the allowance below can never cover dust, so an
        // over-predicted swapData fails its transferFrom — re-quote with the exact measured amount.
        Tok.approve(collateral, router, seized);
        (bool ok, ) = router.call(swapData);
        if (!ok) revert Router();
        Tok.approve(collateral, router, 0);   // H3: no standing approval after a partial fill

        // The floor counts the LEFTOVER: on a shrunken or collateral-capped pull the un-pulled part of
        // the flash principal already sits in the executor, so only the REAL pull + premium + minProfit
        // must come from the sale — proceeds ≥ pulled + premium + minProfit, written against the
        // pre-hunt baseline so a funded contract can never mask a losing hunt (agent-5, 16 Dec).
        uint256 afterSwap = IERC20(debt).balanceOf(address(this));
        if (afterSwap < held + amount + premium + minProfit) revert Slippage();

        // H2, phase 2: exactly the flash repayment the pool pulls after this callback returns. approve()
        // overwrites, so this also clears any phase-1 remainder when the pool pulled less than
        // debtToCover. After the pull the pool allowance is exactly zero.
        Tok.approve(debt, pool, amount + premium);

        emit Seized(user, collateral, debt, pulled, seized, afterSwap - held - amount - premium, premium);
        return true;
    }

    /// Profit (and any leftover collateral dust) sits here until the operator claims it.
    function claim(address asset, address to, uint256 amount) external onlyOperator {
        Tok.transfer(asset, to, amount);
        emit Claimed(asset, to, amount);
    }
}
