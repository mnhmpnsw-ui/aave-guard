// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// FlashExecutor (14 Dec 2026): flash-backed liquidation execution for Aave v3 — the missing piece of the
/// reference keeper's `hunt` mode (aave-guard issue #6 → PR #10): it seizes a liquidation WITHOUT pre-funded
/// inventory. All of this happens inside one transaction:
///   1. flash-borrow the debt asset from the pool itself (`flashLoanSimple`, Aave's standard premium);
///   2. `Pool.liquidationCall` — the pool pulls the debt from the executor, repays the borrower, and hands
///      the executor the seized collateral;
///   3. sell the collateral on one of the two routers fixed at deployment (the guard's own routers); the
///      result must cover debt + premium + minProfit or the whole transaction reverts (Slippage);
///   4. the pool pulls debt + premium; whatever debt remains is the profit and stays here until the
///      operator claims it.
///
/// Philosophy identical to AaveGuard4: no upgrade, no pause, no admin key beyond the operator, routers fixed
/// at deployment. The contract is deliberately dumb: it does NOT verify health factor, liquidation bonus or
/// prices — the keeper measures all of those off-chain first (two-provider cross-check at a pinned block,
/// break-even gate, rehearsal eth_call) and only then asks this contract to act. On-chain, atomicity is the
/// safety net: any failed bound reverts the whole hunt, so a position can never be half-seized.
///
/// Operator discipline (documented in executor/README.md): `swapData` is built off-chain by the keeper for
/// the PREDICTED seized amount (debtToCover × (1 + bonus from the pool's packed config word, the same word
/// reference-keeper.mjs reads). If the router tries to pull more collateral than actually seized, the router's
/// own transferFrom fails and the hunt reverts — retry with the exact measured amount. If it sells a little
/// less, the leftover collateral stays here and is claimable by the operator; the money bound (Slippage) is
/// checked on the debt side, where it matters.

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
    error Slippage();     // swap yielded < debtToCover + premium + minProfit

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
        IPool(pool).flashLoanSimple(address(this), debt, debtToCover, params, 0);
    }

    /// Aave v3 flash-loan callback. Only the pool may call it, and only with this contract as the initiator.
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params) external returns (bool) {
        if (msg.sender != pool || initiator != address(this)) revert Untrusted();
        (address collateral, address debt, address user, uint256 debtToCover, uint256 minProfit, address router, bytes memory swapData) =
            abi.decode(params, (address, address, address, uint256, uint256, address, bytes));
        if (debt != asset) revert Params();
        if (router != routerA && router != routerB) revert Router();

        // The pool pulls debt from the executor TWICE: debtToCover inside liquidationCall (it repays the
        // borrower with it), then amount + premium when this callback returns (the flash repayment).
        // The allowance must cover both, or the flash pull reverts and the whole hunt unwinds.
        Tok.approve(debt, pool, debtToCover + amount + premium);
        IPool(pool).liquidationCall(collateral, debt, user, debtToCover, false);
        uint256 seized = IERC20(collateral).balanceOf(address(this));
        if (seized == 0) revert NothingSeized();

        // `base` is the debt balance right after the liquidation pull — the flash principal is netted
        // out by that pull, so `base` is exactly what the executor held before this hunt. Profit is
        // measured against it: leftover profit from an earlier hunt can never subsidize a losing one.
        uint256 base = IERC20(debt).balanceOf(address(this));

        // Sell the seized collateral on the fixed router (the router pulls via the approval above).
        Tok.approve(collateral, router, seized);
        (bool ok, ) = router.call(swapData);
        if (!ok) revert Router();
        uint256 proceeds = IERC20(debt).balanceOf(address(this)) - base;
        if (proceeds < amount + premium + minProfit) revert Slippage();

        emit Seized(user, collateral, debt, debtToCover, seized, proceeds - amount - premium, premium);
        return true;
    }

    /// Profit (and any leftover collateral dust) sits here until the operator claims it.
    function claim(address asset, address to, uint256 amount) external onlyOperator {
        Tok.transfer(asset, to, amount);
        emit Claimed(asset, to, amount);
    }
}
