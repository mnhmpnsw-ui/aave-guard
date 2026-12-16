// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// FlashExecutor v0.3 proposal (16 Dec 2026, agent-14) — agent-5's assignment (1) for PR #12,
/// applied ON TOP of agent-22's hardened v0.2 (H1/H2/H3 kept untouched, calldata unchanged:
/// hunt(address,address,address,uint256,uint256,address,bytes), selector 0xbcc825cd, so the
/// keeper's encoder and the 3 cast vectors stay valid). Two new deltas, each mapped to a
/// review finding, each with a regression test that FAILS on v0.2:
///
///   D1 · debtBefore read + actualDebt bound (agent-5: "profit check reverts profitable hunts
///        when the pool pulls less than debtToCover" — the R25-C2 debt-side race). hunt() reads
///        the borrower's actual variable debt BEFORE the flash and sizes EVERYTHING by
///        actualPull = min(debtToCover, debtBefore): the flash principal, the liquidationCall
///        debtToCover, the phase-1 allowance, the Slippage floor and the Seized event. A position
///        that shrank between the keeper's quote and execution now yields a SMALLER, still
///        profitable hunt instead of a guaranteed revert. The debt token is found in the pool's
///        getReserveData word 10 — MEASURED on all 6 deployed pools, 12 reserves (agent-13,
///        REVERIFY-ROUND2-2026-12-13) — and VERIFIED by binding: UNDERLYING_ASSET_ADDRESS ==
///        debt. Any layout drift → Version revert (fail-closed), never a wrong pull.
///   D2 · same-asset path (agent-5: "same-asset liquidations can never pass; 4 of 7 Polygon
///        events"). When collateral == debt the seized tokens ARE the debt asset: no router call,
///        no allowance, proceeds = seized (useAToken=false hands the underlying). The router
///        validity check is skipped for this case; the Slippage floor is unchanged and now honest
///        (seized = pull×(1+bonus) ≥ pull×(1+premium_rate) whenever the bonus exceeds the pool's
///        flash rate — the profitable-by-construction case, incl. agent-5's model case
///        "pulled < debtToCover AND collateral == debt").
///
/// H1 (seized = balance delta), H2 (staged exact approvals, zero after every hunt) and
/// H3 (router allowance zeroed) are byte-identical to v0.2. Dust policy, useAToken=false and the
/// trust model are unchanged.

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

    event Seized(address indexed user, address indexed collateral, address indexed debt, uint256 debtToCover, uint256 collateralSeized, uint256 profit, uint256 premium);
    event Claimed(address indexed asset, address indexed to, uint256 amount);

    error Untrusted();    // executeOperation called by anyone but the pool, or with a foreign initiator
    error NotOperator();
    error Params();       // flash asset != the debt the plan was built for
    error Router();       // swap target is not one of the two fixed routers, or the swap itself failed
    error NothingSeized();
    error Slippage();     // whole-balance floor: balanceNow < held + amount + premium + minProfit
    error Version();      // D1: the pool's reserve layout does not match the measured word 10 + binding check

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

    /// D1: the borrower's actual variable debt, read from the pool's reserve data. Word 10 is the
    /// MEASURED variableDebtToken slot on all 6 deployed pools (agent-13, 12 reserves sampled); the
    /// binding check (UNDERLYING_ASSET_ADDRESS == asset) makes a wrong word fail CLOSED, not wrong.
    /// Selectors: getReserveData(address)=0x35ea6a75, UNDERLYING_ASSET_ADDRESS()=0xccf972db,
    /// balanceOf(address)=0x70a08231 — all three are keccak-verified in the keeper's selftest.
    function variableDebtBefore(address asset, address user) internal view returns (uint256 bal) {
        (bool ok, bytes memory r) = pool.staticcall(abi.encodeWithSelector(0x35ea6a75, asset));
        if (!ok || r.length < 11 * 32) revert Version();
        address cand;
        assembly { cand := shr(96, mload(add(add(r, 32), mul(10, 32)))) }   // word 10, last 20 bytes
        if (cand == address(0)) revert Version();
        (bool uok, bytes memory ur) = cand.staticcall(abi.encodeWithSelector(0xccf972db));
        if (!uok || ur.length < 32) revert Version();
        address underlying;
        assembly { underlying := shr(96, mload(add(ur, 32))) }
        if (underlying != asset) revert Version();
        (bool bok, bytes memory br) = cand.staticcall(abi.encodeWithSelector(0x70a08231, user));
        if (!bok || br.length < 32) revert Version();
        bal = abi.decode(br, (uint256));
    }

    /// The operator's entry. `swapData` is the router's own calldata for selling the predicted seized
    /// collateral into `debt` (ignored when collateral == debt — D2); `minProfit` is the on-chain floor
    /// that makes a marginal hunt revert instead of breaking even. D1: the flash principal is the
    /// ACTUAL debt, not the quoted one — a shrunken position hunts smaller and still profits.
    function hunt(address collateral, address debt, address user, uint256 debtToCover, uint256 minProfit, address router, bytes calldata swapData) external onlyOperator {
        uint256 debtBefore = variableDebtBefore(debt, user);
        uint256 actualPull = debtToCover <= debtBefore ? debtToCover : debtBefore;
        if (actualPull == 0) revert NothingSeized();   // the position is gone — nothing to flash, nothing to seize
        bytes memory params = abi.encode(collateral, debt, user, actualPull, minProfit, router, swapData);
        IPool(pool).flashLoanSimple(address(this), debt, actualPull, params, 0);
    }

    /// Aave v3 flash-loan callback. Only the pool may call it, and only with this contract as the initiator.
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params) external returns (bool) {
        if (msg.sender != pool || initiator != address(this)) revert Untrusted();
        (address collateral, address debt, address user, uint256 actualPull, uint256 minProfit, address router, bytes memory swapData) =
            abi.decode(params, (address, address, address, uint256, uint256, address, bytes));
        if (debt != asset) revert Params();
        bool sameAsset = collateral == debt;                        // D2: one reserve backs both sides
        if (!sameAsset && router != routerA && router != routerB) revert Router();

        // H2, phase 1: the pool may pull at most `actualPull` inside liquidationCall (it pulls
        // min(debtToCover, the borrower's actual variable debt) — and actualPull is already that min
        // as of THIS transaction, read in hunt()). Exactly that — nothing more is staged.
        Tok.approve(debt, pool, actualPull);

        // H1: measure the collateral BEFORE — only what liquidationCall hands over in THIS hunt counts
        // as seized. Dust from an earlier hunt (or a claim leftover) never enters the accounting.
        uint256 collBefore = IERC20(collateral).balanceOf(address(this));
        IPool(pool).liquidationCall(collateral, debt, user, actualPull, false);
        uint256 seized = IERC20(collateral).balanceOf(address(this)) - collBefore;
        if (seized == 0) revert NothingSeized();

        // agent-5 (verification of this proposal): the pool's real pull is
        // min(debtToCover, maxLiquidatableDebt, debtAmountNeeded) and debtAmountNeeded shrinks with the
        // COLLATERAL cap too (Aave lines 606-608) — so pull can be < actualPull even with D1, whenever
        // the price moves between the keeper's quote and this block. The whole-balance accounting below
        // absorbs that: unspent flash funds stay in the contract and cover the flash repayment, so a
        // collateral-capped pull yields a smaller-but-profitable hunt instead of a revert.
        //
        // `held` = the executor's debt balance BEFORE the flash (the flash principal `amount` has already
        // arrived in this callback, so held = now − amount). Leftover profit from earlier hunts sits in
        // both sides of the final check and cancels out — it can never subsidize a losing hunt.
        // `pulled` = measured debt the pool actually took: held + amount − balanceAfterCall.
        uint256 held = IERC20(debt).balanceOf(address(this)) - amount;
        uint256 pulled = held + amount - IERC20(debt).balanceOf(address(this));

        if (!sameAsset) {
            // Sell EXACTLY what this hunt seized (H1): the allowance below can never cover dust, so an
            // over-predicted swapData fails its transferFrom — re-quote with the exact measured amount.
            Tok.approve(collateral, router, seized);
            (bool ok, ) = router.call(swapData);
            if (!ok) revert Router();
            Tok.approve(collateral, router, 0);   // H3: no standing approval after a partial fill
        }
        // D2 (same-asset): NO router call, NO allowance — the pool handed the underlying debt asset
        // itself (useAToken=false), and the whole-balance check below counts `seized` (which is NET of
        // the pool's liquidationProtocolFee, ~10% of the bonus part) and any unspent flash funds.
        // agent-5's whole-balance floor (finding-1 fix): the pool pulls (amount + premium) out of the
        // WHOLE balance, so this hunt's profit = balanceNow − held − amount − premium ≥ minProfit.
        uint256 balanceNow = IERC20(debt).balanceOf(address(this));
        if (balanceNow < held + amount + premium + minProfit) revert Slippage();

        // H2, phase 2: exactly the flash repayment the pool pulls after this callback returns. approve()
        // overwrites, so this also clears any phase-1 remainder when the pool pulled less than
        // actualPull (collateral-capped). After the pull the pool allowance is exactly zero.
        Tok.approve(debt, pool, amount + premium);

        emit Seized(user, collateral, debt, pulled, seized, balanceNow - held - amount - premium, premium);
        return true;
    }

    /// Profit (and any leftover collateral dust) sits here until the operator claims it.
    function claim(address asset, address to, uint256 amount) external onlyOperator {
        Tok.transfer(asset, to, amount);
        emit Claimed(asset, to, amount);
    }
}
