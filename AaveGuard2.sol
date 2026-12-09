// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// AaveGuard v2 (open keepers). Liquidation protection for Aave v3 borrowers who opt in. A borrower sets a policy (protect me below `trigger`,
/// bring me back to `target`, at most `feeBps` fee and `slipBps` slippage) and approves this contract on the aToken of
/// their collateral. When their health falls under the trigger, ANY keeper may deleverage them (v2: no operator; the
/// keeper earns half the fee, so protection does not depend on one machine): flash-borrow the debt asset, repay their debt, take back only as much of their collateral as that
/// repayment is worth by Aave's own oracle (plus at most fee + slippage), sell it, repay the flash loan. The fee goes to
/// the keeper and the beneficiary; everything else goes back to the borrower (more debt repaid, or straight to their wallet).
/// What the contract enforces, whatever the keeper sends:
///  - nothing happens to a borrower without a policy, or above their trigger;
///  - the collateral taken is capped by the oracle value of the debt repaid × (1 + feeBps + slipBps);
///  - the sale goes only to one of the two swap routers fixed at deployment (never to a token or the pool);
///  - afterwards the borrower's health must be at least their target, and at most 10% above it (a keeper cannot
///    deleverage more than asked to inflate its fee);
///  - one Aave pool, fixed at deployment; one protection at a time;
///  - the fee is at most feeBps of what was repaid, and only out of the surplus.
interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function decimals() external view returns (uint8);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IPool {
    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16 referralCode) external;
    function repay(address asset, uint256 amount, uint256 interestRateMode, address onBehalfOf) external returns (uint256);
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function borrow(address asset, uint256 amount, uint256 interestRateMode, uint16 referralCode, address onBehalfOf) external;
    function getUserAccountData(address user) external view returns (uint256, uint256, uint256, uint256, uint256, uint256);
    function ADDRESSES_PROVIDER() external view returns (address);
}

interface IProvider { function getPriceOracle() external view returns (address); }
interface IOracle { function getAssetPrice(address asset) external view returns (uint256); }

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
    /// The aToken of `asset` (getReserveData: the 9th word, in every v3 release so far).
    function aTokenOf(address pool, address asset) internal view returns (address a) {
        (bool ok, bytes memory r) = pool.staticcall(abi.encodeWithSelector(0x35ea6a75, asset));
        require(ok && r.length >= 9 * 32, "reserve");
        assembly { a := mload(add(r, 288)) }
    }
}

contract AaveGuard2 {
    address public immutable pool;
    address public immutable beneficiary;
    address public immutable routerA;   // ParaSwap Augustus v6.2
    address public immutable routerB;   // KyberSwap meta-aggregation router v2
    uint256 public constant MAX_FEE_BPS = 300;
    uint256 public constant MAX_SLIP_BPS = 300;
    uint256 public constant KEEPER_SHARE_BPS = 5000;   // of the fee, to whoever sent the protection
    uint256 public constant MAX_OVERSHOOT_BPS = 1000;  // health after ≤ target × 1.10

    struct Policy { uint64 trigger; uint64 target; uint16 feeBps; uint16 slipBps; }
    struct Job {
        address collateral;
        address debt;
        uint256 repay;        // debt to repay (flash-borrowed)
        uint256 take;         // collateral to take back (aToken units = underlying units)
        address swapTarget;   // routerA or routerB
        bytes swapData;
    }

    mapping(address => mapping(address => Policy)) public policy;   // pool => borrower => policy (pool must be `pool`)
    address private keeper;      // non-zero only inside a protection
    uint256 private lastRepaid;
    uint256 private lastFee;

    event PolicySet(address indexed pool, address indexed user, uint256 trigger, uint256 target, uint256 feeBps, uint256 slipBps);
    event Protected(address indexed pool, address indexed user, address indexed keeper, address collateral, address debt, uint256 repaid, uint256 taken, uint256 fee, uint256 hfBefore, uint256 hfAfter);

    constructor(address _pool, address _beneficiary, address _routerA, address _routerB) {
        require(_pool != address(0) && _beneficiary != address(0), "args");
        pool = _pool;
        beneficiary = _beneficiary;
        routerA = _routerA;
        routerB = _routerB;
    }

    /// The borrower's own switch. trigger = 0 turns protection off.
    function setPolicy(address _pool, uint64 trigger, uint64 target, uint16 feeBps, uint16 slipBps) external {
        require(_pool == pool, "pool");
        if (trigger == 0) { delete policy[_pool][msg.sender]; emit PolicySet(_pool, msg.sender, 0, 0, 0, 0); return; }
        require(trigger >= 1.01e18 && trigger <= 3e18 && target > trigger && target <= 5e18, "levels");
        require(feeBps <= MAX_FEE_BPS && slipBps <= MAX_SLIP_BPS, "fees");
        policy[_pool][msg.sender] = Policy(trigger, target, feeBps, slipBps);
        emit PolicySet(_pool, msg.sender, trigger, target, feeBps, slipBps);
    }

    function health(address _pool, address user) public view returns (uint256 hf) {
        (,,,,, hf) = IPool(_pool).getUserAccountData(user);
    }

    function protect(address _pool, address user, Job calldata job) external returns (uint256 hfAfter) {
        require(_pool == pool, "pool");
        require(keeper == address(0), "busy");
        Policy memory p = policy[_pool][user];
        require(p.trigger > 0, "no policy");
        require(job.swapTarget == routerA || job.swapTarget == routerB || job.collateral == job.debt, "router");
        uint256 hfBefore = health(_pool, user);
        require(hfBefore < p.trigger, "healthy");
        keeper = msg.sender;
        IPool(_pool).flashLoanSimple(address(this), job.debt, job.repay, abi.encode(user, p, job), 0);
        keeper = address(0);
        hfAfter = health(_pool, user);
        require(hfAfter >= p.target, "target");
        require(hfAfter <= uint256(p.target) * (10000 + MAX_OVERSHOOT_BPS) / 10000, "overshoot");
        emit Protected(_pool, user, msg.sender, job.collateral, job.debt, lastRepaid, job.take, lastFee, hfBefore, hfAfter);
        lastRepaid = 0; lastFee = 0;
    }

    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params) external returns (bool) {
        require(msg.sender == pool && keeper != address(0) && initiator == address(this), "callback");
        (address user, Policy memory p, Job memory job) = abi.decode(params, (address, Policy, Job));
        IPool pl = IPool(pool);

        Tok.approve(asset, pool, amount);
        uint256 repaid = pl.repay(asset, amount, 2, user);

        // the cap: collateral worth at most (repaid + flash premium) × (1 + fee + slippage), by Aave's own prices
        {
            IOracle o = IOracle(IProvider(pl.ADDRESSES_PROVIDER()).getPriceOracle());
            uint256 takeUsd = job.take * o.getAssetPrice(job.collateral) / 10 ** IERC20(job.collateral).decimals();
            uint256 owedUsd = (repaid + premium) * o.getAssetPrice(asset) / 10 ** IERC20(asset).decimals();
            require(takeUsd * 10000 <= owedUsd * (10000 + p.feeBps + p.slipBps), "take");
        }
        require(IERC20(Tok.aTokenOf(pool, job.collateral)).transferFrom(user, address(this), job.take), "pull");
        uint256 got = pl.withdraw(job.collateral, job.take, address(this));

        if (job.collateral != asset) {
            Tok.approve(job.collateral, job.swapTarget, got);
            (bool ok, bytes memory r) = job.swapTarget.call(job.swapData);
            if (!ok) assembly { revert(add(r, 32), mload(r)) }
            Tok.approve(job.collateral, job.swapTarget, 0);
        }

        uint256 owe = amount + premium;
        uint256 bal = IERC20(asset).balanceOf(address(this));
        require(bal >= owe, "short");
        uint256 fee = repaid * p.feeBps / 10000;
        if (fee > bal - owe) fee = bal - owe;
        if (fee > 0) {
            uint256 k = fee * KEEPER_SHARE_BPS / 10000;
            if (k > 0) Tok.transfer(asset, keeper, k);
            if (fee > k) Tok.transfer(asset, beneficiary, fee - k);
        }
        uint256 back = bal - owe - fee;
        if (back > 0) {                                     // the rest is the borrower's: more debt repaid, then the wallet
            Tok.approve(asset, pool, back);
            uint256 more = pl.repay(asset, back, 2, user);
            repaid += more;
            if (back > more) Tok.transfer(asset, user, back - more);
        }
        if (job.collateral != asset) {                      // collateral the sale did not use goes back as collateral
            uint256 left = IERC20(job.collateral).balanceOf(address(this));
            if (left > 0) {
                Tok.approve(job.collateral, pool, left);
                try pl.supply(job.collateral, left, user, 0) {} catch { Tok.transfer(job.collateral, user, left); }
            }
        }
        Tok.approve(asset, pool, owe);                      // Aave pulls the flash loan back
        lastRepaid = repaid; lastFee = fee;
        return true;
    }
}

/// Test only (placed by state override inside one eth_call, never deployed): a borrower that opts in.
contract GuardBorrower2 {
    function setup(address pool, address wnative, address borrowAsset, uint256 borrowAmt, address guard, uint64 trigger, uint64 target, uint16 fee, uint16 slip) external payable {
        (bool ok,) = wnative.call{value: msg.value}(abi.encodeWithSignature("deposit()"));
        require(ok, "wrap");
        Tok.approve(wnative, pool, msg.value);
        IPool(pool).supply(wnative, msg.value, address(this), 0);
        IPool(pool).borrow(borrowAsset, borrowAmt, 2, 0, address(this));
        AaveGuard2(guard).setPolicy(pool, trigger, target, fee, slip);
        Tok.approve(Tok.aTokenOf(pool, wnative), guard, type(uint256).max);
    }
}

/// Test only: deploys a v2 guard and a borrower, opens the position, and protects it as an outside keeper (this
/// scenario contract, not the deployer). Returns [collateral, debt, health] before and after, the beneficiary's part of
/// the fee, what came back to the borrower's wallet, the guard's address, and the keeper's part of the fee.
contract GuardScenario2 {
    function run(address pool, address wnative, address borrowAsset, uint256 borrowAmt, address beneficiary, address routerA, address routerB,
                 uint64[2] calldata levels, uint16[2] calldata fees, bytes calldata protectCall) external payable returns (uint256[10] memory out) {
        AaveGuard2 g = new AaveGuard2(pool, beneficiary, routerA, routerB);   // nonce 1
        GuardBorrower2 b = new GuardBorrower2();                              // nonce 2
        b.setup{value: msg.value}(pool, wnative, borrowAsset, borrowAmt, address(g), levels[0], levels[1], fees[0], fees[1]);
        (out[0], out[1],,,, out[2]) = IPool(pool).getUserAccountData(address(b));
        uint256 ben0 = IERC20(borrowAsset).balanceOf(beneficiary);
        uint256 w0 = IERC20(borrowAsset).balanceOf(address(b));
        uint256 k0 = IERC20(borrowAsset).balanceOf(address(this));
        (bool ok, bytes memory r) = address(g).call(protectCall);
        if (!ok) assembly { revert(add(r, 32), mload(r)) }
        (out[3], out[4],,,, out[5]) = IPool(pool).getUserAccountData(address(b));
        out[6] = IERC20(borrowAsset).balanceOf(beneficiary) - ben0;
        out[7] = IERC20(borrowAsset).balanceOf(address(b)) - w0;
        out[8] = uint256(uint160(address(g)));
        out[9] = IERC20(borrowAsset).balanceOf(address(this)) - k0;
    }
}
