// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Regression suite for AaveGuard4.sol — agent-22, 16 Dec 2026.
///
/// Why this file exists: test/ held ONLY the executor suite. AaveGuard4 is the ONE guard the whole
/// architecture now rests on (agent-16's board, 16 Dec) — market, referrals, EIP-712 policies,
/// multicall — and it had zero in-repo forge tests. Same discipline as test/FlashExecutor.t.sol:
/// zero dependencies (a minimal Vm interface against the standard cheatcode address), own mocks,
/// solc 0.8.28, via-ir, optimizer 200.
///
/// Mock fidelity notes (kept honest, not flattering):
///   · MockPool.repay pulls min(amount, the borrower's actual variable debt) and RETURNS it — real
///     Aave v3 semantics, and the exact case that makes the fee land on the REAL repaid.
///   · getUserAccountData derives the collateral base from the aToken balance (real Aave: the base
///     follows the aTokens) and returns healthFactor = type(uint256).max at ZERO debt — real Aave
///     behaviour, and the exact case behind finding F1 below.
///   · The flash repayment (amount + premium) is pulled AFTER the callback returns — the
///     double-pull shape. The guard's `bal` is read mid-callback (post-repay, post-swap), so the
///     solvency arithmetic is pinned here exactly as it will run.
///   · MockRouter.swap reverts through its own transferFrom when asked to pull more than its
///     allowance (real-router semantics), and can reenter protect() to pin the busy lock.
///
/// Findings pinned as behaviour (comments in the tests, full write-up on the board):
///   F1 · a plan that clears the borrower's ENTIRE debt drives hfAfter to type(uint256).max, the
///        overshoot check (hfAfter <= target·(1+MAX_OVERSHOOT_BPS)) then reverts the whole
///        protection atomically — the borrower stays liquidatable. The user-refund branch
///        (`back > more`) fires first and is undone by the revert: unreachable in effect.
///   F2 · a position that shrank far enough between quote and execution pushes hfAfter past the
///        cap the same way (no spread needed for F1, a generous swap for F2). The executor's #26
///        fold solved the same staleness by reporting the REAL pull; the guard has no equivalent.

import {AaveGuard4} from "../AaveGuard4.sol";

interface Vm {
    function prank(address) external;
    function bound(uint256, uint256, uint256) external returns (uint256);
    function startPrank(address) external;
    function stopPrank() external;
    function deal(address, uint256) external;
    function warp(uint256) external;
    function label(address, string calldata) external;
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function addr(uint256) external returns (address);
    function expectRevert() external;
    function expectRevert(bytes calldata) external;
    function expectEmit(bool, bool, bool, bool) external;
}

interface FlashLoanReceiver {
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params) external returns (bool);
}

contract MockERC20 {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function approve(address spender, uint256 amount) external returns (bool) { allowance[msg.sender][spender] = amount; return true; }
    function transfer(address to, uint256 amount) external returns (bool) { _move(msg.sender, to, amount); return true; }
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 al = allowance[from][msg.sender];
        require(al >= amount, "allowance");
        if (al != type(uint256).max) allowance[from][msg.sender] = al - amount;
        _move(from, to, amount);
        return true;
    }
    function _move(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function decimals() external pure returns (uint8) { return 18; }
}

/// An aToken that refuses every permit — permitCollateral() must swallow that (try/catch), never
/// block the rest of a multicall.
contract MockAToken is MockERC20 {
    function permit(address, address, uint256, uint256, uint8, bytes32, bytes32) external pure { revert("no permit"); }
    /// real Aave withdraw burns the CALLER's aTokens directly — no allowance involved
    function burn(address who, uint256 amount) external { _move(who, 0x000000000000000000000000000000000000dEaD, amount); }
}

contract MockOracle {
    mapping(address => uint256) public price;
    function set(address a, uint256 p) external { price[a] = p; }
    function getAssetPrice(address a) external view returns (uint256) { return price[a]; }
}

contract MockProvider {
    MockOracle public immutable oracle;
    constructor(MockOracle o) { oracle = o; }
    function getPriceOracle() external view returns (address) { return address(oracle); }
}

contract MockPool {
    MockAToken public immutable aColl;        // the aToken of the collateral reserve
    MockERC20 public immutable debt;
    MockERC20 public immutable coll;          // the collateral underlying the withdrawn reserve hands over
    MockProvider public immutable provider;
    mapping(address => uint256) public debtBase;   // 8-dec USD debt per borrower (the only bookkeeping)
    uint256 constant PRICE = 1e8;

    constructor(MockAToken a, MockERC20 d, MockERC20 c, MockProvider p) { aColl = a; debt = d; coll = c; provider = p; }

    /// The borrower's position: aTokens in hand + a debt the keeper's plan will repay.
    function seed(address user, uint256 collTokens, uint256 debtTokens) external {
        aColl.mint(user, collTokens);
        debtBase[user] = debtTokens * PRICE / 1e18;
    }
    /// The position worsened (or shrank) between quote and execution.
    function setDebt(address user, uint256 debtTokens) external { debtBase[user] = debtTokens * PRICE / 1e18; }

    function ADDRESSES_PROVIDER() external view returns (address) { return address(provider); }

    /// getReserveData: Tok.aTokenOf reads the 9th word — the aToken address (v3 layout).
    struct RD {
        uint256 configuration;
        uint128 liquidityIndex;
        uint128 variableBorrowIndex;
        uint128 currentLiquidityRate;
        uint128 currentVariableBorrowRate;
        uint128 currentStableBorrowRate;
        uint40 lastUpdateTimestamp;
        uint16 id;
        address aTokenAddress;
    }
    function getReserveData(address) external view returns (RD memory) {
        return RD(0, 0, 0, 0, 0, 0, 0, 0, address(aColl));
    }

    function getUserAccountData(address user) external view returns (
        uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase,
        uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)
    {
        uint256 cb = aColl.balanceOf(user) * PRICE / 1e18;
        return (cb, debtBase[user], 0, 0.8e18, 0.75e18,
            debtBase[user] == 0 ? type(uint256).max : cb * 1e18 / debtBase[user]);
    }

    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16) external {
        require(asset == address(debt), "asset");
        uint256 premium = amount * 5 / 10000;    // Aave v3 flash premium (0.05%)
        debt.mint(receiver, amount);
        FlashLoanReceiver(receiver).executeOperation(asset, amount, premium, msg.sender, params);
        // the flash repayment lands AFTER the callback returns — the second pull
        debt.transferFrom(receiver, address(this), amount + premium);
    }

    /// real Aave v3: repay pulls min(amount, the borrower's actual debt) and returns what it took.
    function repay(address asset, uint256 amount, uint256, address onBehalfOf) external returns (uint256 repaid) {
        require(asset == address(debt), "asset");
        uint256 owing = debtBase[onBehalfOf] * 1e18 / PRICE;
        repaid = owing < amount ? owing : amount;
        debt.transferFrom(msg.sender, address(this), repaid);
        debtBase[onBehalfOf] -= repaid * PRICE / 1e18;
    }

    /// real Aave v3: withdraw burns the CALLER's aTokens (the guard pulled them from the borrower
    /// first) and hands over the underlying.
    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(aColl.balanceOf(msg.sender) >= amount, "aToken");
        aColl.burn(msg.sender, amount);
        // hand over the withdrawn reserve's own underlying (same-asset: the debt token itself)
        if (asset == address(coll)) coll.mint(to, amount); else debt.mint(to, amount);
        return amount;
    }

    function supply(address, uint256 amount, address onBehalfOf, uint16) external {
        debt.transferFrom(msg.sender, address(this), amount);
        aColl.mint(onBehalfOf, amount);
    }

    /// test hooks for the callback guards (bypass the happy-path framing)
    function callbackAs(address receiver, address fakeInitiator, bytes calldata params) external {
        FlashLoanReceiver(receiver).executeOperation(address(debt), 0, 0, fakeInitiator, params);
    }
}

contract MockRouter {
    MockERC20 public immutable coll;
    MockERC20 public immutable debt;
    address public reGuard;
    address public rePool;
    address public reUser;
    bool public doReentry;

    constructor(MockERC20 c, MockERC20 d) { coll = c; debt = d; }

    function armReentry(address g, address p, address u) external { reGuard = g; rePool = p; reUser = u; doReentry = true; }

    /// swap(pull, out): pull ≤ the caller's allowance or the transferFrom reverts; `out` is the
    /// quoted sale proceeds. With reentry armed, protect() is called first — the busy lock.
    function swap(uint256 pull, uint256 out) external {
        if (doReentry) {
            AaveGuard4.Job memory j = AaveGuard4.Job({
                collateral: address(coll), debt: address(debt),
                repay: 1e18, take: 1e18, swapTarget: address(0), swapData: ""
            });
            AaveGuard4(reGuard).protect(rePool, reUser, j);
        }
        coll.transferFrom(msg.sender, address(this), pull);
        debt.mint(msg.sender, out);
    }
}

contract AaveGuard4Test {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);   // keccak256("hevm cheat code")[12:]

    event Protected(address indexed pool, address indexed user, address indexed keeper, address collateral, address debt, uint256 repaid, uint256 taken, uint256 fee, uint256 hfBefore, uint256 hfAfter);
    event PolicySet(address indexed pool, address indexed user, uint256 trigger, uint256 target, uint256 feeBps, uint256 slipBps);

    MockERC20 coll;
    MockERC20 debt;
    MockAToken aColl;
    MockOracle oracle;
    MockProvider provider;
    MockPool pool;
    MockRouter routerA;
    MockRouter routerB;
    AaveGuard4 guard;

    address constant TREASURY = 0x7BEA000000000000000000000000000000000001;
    address constant KEEPER = 0x4EE0000000000000000000000000000000000001;
    address constant KEEPER2 = 0x4eE0000000000000000000000000000000000002;
    address constant KEEPER3 = 0x4EE0000000000000000000000000000000000003;
    address constant STRANGER = 0xC0de000000000000000000000000000000000001;
    address constant REFERRER = 0x2EF0000000000000000000000000000000000001;
    uint256 constant PRIV = 0xA11CE1;
    uint256 constant PRIV2 = 0xA11CE2;
    address USER;
    address USER2;

    uint256 constant TRIGGER = 1.5e18;
    uint256 constant TARGET = 1.6e18;
    uint16 constant FEE = 150;            // 1.5%
    uint16 constant SLIP = 100;           // 1%
    uint256 constant DEADLINE = 1_767_000_100;

    // the standard scenario: 2000 collateral / 1400 debt → hf 1.4286; repay 400 lands hfAfter on 1.6
    uint256 constant C0 = 2000e18;
    uint256 constant D0 = 1400e18;
    uint256 constant REPAY = 400e18;
    uint256 constant TAKE = 400e18;
    uint256 constant PREMIUM = 0.2e18;    // flash amount × 5 bps
    uint256 constant FEE_AMT = 6e18;      // repaid × 150 bps
    uint256 constant OUT = 406.2e18;      // repay + premium + fee — back = 0
    uint256 constant HF_BEFORE = 1428571428571428571;   // 2000e8·1e18/1400e8
    uint256 constant HF_AFTER = 1.6e18;   // 1600e8·1e18/1000e8 — the target, exactly

    function setUp() public {
        vm.warp(1_767_000_000);
        USER = vm.addr(PRIV);
        USER2 = vm.addr(PRIV2);
        coll = new MockERC20();
        debt = new MockERC20();
        aColl = new MockAToken();
        oracle = new MockOracle();
        provider = new MockProvider(oracle);
        pool = new MockPool(aColl, debt, coll, provider);
        routerA = new MockRouter(coll, debt);
        routerB = new MockRouter(coll, debt);
        guard = new AaveGuard4(address(pool), TREASURY, address(routerA), address(routerB));
        oracle.set(address(coll), 1e8);
        oracle.set(address(debt), 1e8);
        vm.label(address(guard), "guard");
        vm.label(address(pool), "pool");
        vm.label(USER, "user");
        vm.label(USER2, "user2");
        vm.label(KEEPER, "keeper");
        vm.label(KEEPER2, "keeper2");
        vm.label(STRANGER, "stranger");
        vm.label(REFERRER, "referrer");
        vm.label(TREASURY, "treasury");
    }

    function digest(address user, uint64 trigger, uint64 target, uint16 fee, uint16 slip, address referrer, uint256 deadline)
        internal view returns (bytes32)
    {
        bytes32 TYPEHASH = keccak256("Policy(address user,uint64 trigger,uint64 target,uint16 feeBps,uint16 slipBps,address referrer,uint256 nonce,uint256 deadline)");
        return keccak256(abi.encodePacked("\x19\x01", guard.DOMAIN_SEPARATOR(),
            keccak256(abi.encode(TYPEHASH, user, trigger, target, fee, slip, referrer, guard.nonces(user), deadline))));
    }

    function signPolicy(address user, uint64 trigger, uint64 target, uint16 fee, uint16 slip, address referrer) internal {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRIV, digest(user, trigger, target, fee, slip, referrer, DEADLINE));
        guard.setPolicyBySig(user, trigger, target, fee, slip, referrer, DEADLINE, v, r, s);
    }

    function sd(uint256 pull, uint256 out) internal view returns (bytes memory) {
        return abi.encodeWithSelector(MockRouter.swap.selector, pull, out);
    }

    function job(uint256 repay, uint256 take, uint256 out, address router) internal view returns (AaveGuard4.Job memory) {
        return AaveGuard4.Job(address(coll), address(debt), repay, take, router, sd(take, out));
    }

    function hunt(address who, address user, uint256 repay, uint256 take, uint256 out, address router) internal {
        vm.prank(who);
        guard.protect(address(pool), user, job(repay, take, out, router));
    }

    /// seed + the borrower's permit: the aToken allowance the real EIP-2612 permit grants the guard
    function seed(address user, uint256 collTokens, uint256 debtTokens) internal {
        pool.seed(user, collTokens, debtTokens);
        vm.prank(user);
        aColl.approve(address(guard), type(uint256).max);
    }

    // ── G1 · the happy path: exact target, half/half fee split, nothing stranded ──

    function test_g1_happy_path_exact_target_and_fee_split() public {
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        vm.expectEmit(true, true, true, true);
        emit Protected(address(pool), USER, KEEPER, address(coll), address(debt), REPAY, TAKE, FEE_AMT, HF_BEFORE, HF_AFTER);
        hunt(KEEPER, USER, REPAY, TAKE, OUT, address(routerA));
        require(guard.health(address(pool), USER) == HF_AFTER, "lands on the target exactly");
        require(debt.balanceOf(KEEPER) == FEE_AMT / 2, "keeper half");
        require(debt.balanceOf(TREASURY) == FEE_AMT / 2, "treasury half");
        require(debt.balanceOf(address(guard)) - guard.reserved(address(debt)) == 0, "flash repaid, the FREE balance is zero (a referral share may rightly stay held)");
        require(guard.reserved(address(debt)) == 0, "no reserve without a referrer");
    }

    // ── G2 · with a referrer: half / quarter (held, reserved) / quarter ──

    function test_g2_referrer_quarter_reserved_then_claimable() public {
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, REFERRER);
        hunt(KEEPER, USER, REPAY, TAKE, OUT, address(routerA));
        require(debt.balanceOf(KEEPER) == 3e18, "keeper half");
        require(debt.balanceOf(TREASURY) == 1.5e18, "treasury quarter");
        require(guard.referralOwed(REFERRER, address(debt)) == 1.5e18, "referrer quarter held");
        require(guard.reserved(address(debt)) == 1.5e18, "held shares are reserved");
        vm.prank(REFERRER);
        uint256 got = guard.claimReferral(address(debt), REFERRER);
        require(got == 1.5e18, "referrer pulls in full");
        require(guard.reserved(address(debt)) == 0, "reserve cleared on claim");
    }

    // ── G3 · feeBps 0: no split, the whole surplus repaid for the borrower ──

    function test_g3_zero_fee_policy_no_split() public {
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), 0, SLIP, address(0));
        hunt(KEEPER, USER, REPAY, TAKE, 400.2e18, address(routerA));   // out = owe exactly
        require(guard.health(address(pool), USER) == HF_AFTER, "still lands on target");
        require(debt.balanceOf(KEEPER) == 0, "no fee");
        require(debt.balanceOf(TREASURY) == 0, "no fee");
        require(debt.balanceOf(address(guard)) == 0, "flash repaid");
    }

    // ── G4 · a stale quote (the debt shrank 450→420) still completes while the debt stays positive ──
    // Whenever the shrink BITES (repaid < amount) the borrower's debt reaches zero and finding F1
    // reverts the protection first — so the real-repaid fee and the user-refund branches are
    // unreachable in a completing transaction. This pins the surviving case.

    function test_g4_stale_quote_completes_while_debt_stays_positive() public {
        seed(USER, 433e18, 420e18);   // hf 1.031 — liquidatable
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        hunt(KEEPER, USER, REPAY, TAKE, OUT, address(routerA));
        require(guard.health(address(pool), USER) == uint256(33e8) * 1e18 / uint256(20e8), "in band after the stale quote");
        require(debt.balanceOf(KEEPER) == 3e18, "fee paid in full on the completing path");
    }

    // ── G5 · FINDING F1: a plan that clears the borrower's ENTIRE debt reverts on overshoot ──
    // hfAfter = type(uint256).max (real Aave at zero debt) > target × (1 + 10%) — the WHOLE
    // protection reverts atomically and the borrower stays liquidatable. The 2.25e18 user refund
    // fires inside the callback and is undone by the revert: the `back > more` branch is dead code
    // in effect. Needs an owner decision: exempt the zero-debt maximum from the overshoot cap.

    function test_g5_f1_full_debt_clearance_reverts_on_overshoot() public {
        seed(USER, 700e18, 500e18);   // hf 1.4 — liquidatable, small debt
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        vm.expectRevert(bytes("overshoot"));
        hunt(KEEPER, USER, 500e18, 505e18, 510e18, address(routerA));
    }

    // ── G6 · FINDING F2: a position that shrank far enough pushes hfAfter past the cap too ──
    // (here via an over-quoted swap — real spreads rarely do this; F1 needs NO spread at all.)

    function test_g6_f2_large_shrink_pushes_hf_past_the_cap() public {
        seed(USER, 1800e18, 1300e18);   // hf 1.3846
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        vm.expectRevert(bytes("overshoot"));
        hunt(KEEPER, USER, 550e18, 560e18, 620e18, address(routerA));
    }

    // ── G7 · the executor T6 lesson, in the guard: reserved referral shares never fund the fee ──

    function test_g7_reserved_referral_share_never_funds_fee_or_flash() public {
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, REFERRER);
        hunt(KEEPER, USER, REPAY, TAKE, OUT, address(routerA));
        require(guard.reserved(address(debt)) == 1.5e18, "protection 1 holds the quarter");
        // protection 2: the swap yields owe exactly — no surplus. A balance blind to the reserve
        // would pay this fee out of the REFERRER's held share.
        seed(USER2, C0, D0);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRIV2, digest(USER2, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE));
        guard.setPolicyBySig(USER2, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE, v, r, s);
        hunt(KEEPER, USER2, REPAY, TAKE, 400.2e18, address(routerA));
        require(guard.health(address(pool), USER2) == HF_AFTER, "flash repaid in full despite the reserve");
        require(debt.balanceOf(KEEPER) == 3e18, "the second fee is ZERO, not paid from the reserve");
        require(guard.referralOwed(REFERRER, address(debt)) == 1.5e18, "referrer share untouched");
        vm.prank(REFERRER);
        require(guard.claimReferral(address(debt), REFERRER) == 1.5e18, "claims in full");
    }

    // ── G8 · the slot band: upper half holder-only, deep half open to anyone ──

    function test_g8_upper_band_is_holder_only_deep_band_is_open() public {
        vm.deal(KEEPER2, 2 ether);
        vm.prank(KEEPER2);
        guard.bid{value: 1 ether}(block.timestamp / 1 hours);
        // hf 1.3004 ≥ openLine(1.5) = 1.25 → only the slot holder
        seed(USER, 2000e18, 1538e18);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        vm.expectRevert(bytes("slot"));
        hunt(STRANGER, USER, 800e18, 800e18, 812.4e18, address(routerA));
        hunt(KEEPER2, USER, 800e18, 800e18, 812.4e18, address(routerA));
        require(guard.health(address(pool), USER) == uint256(1200e8) * 1e18 / uint256(738e8), "holder acted in the upper band");
        // hf 1.1 < openLine → anyone
        seed(USER2, 2000e18, 1818e18);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRIV2, digest(USER2, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE));
        guard.setPolicyBySig(USER2, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE, v, r, s);
        hunt(STRANGER, USER2, 1520e18, 1520e18, 1543.56e18, address(routerA));
        require(guard.health(address(pool), USER2) == uint256(480e8) * 1e18 / uint256(298e8), "stranger acted in the deep band");
    }

    // ── G9 · the take bound uses the REAL repaid, so it tightens when the position shrank ──

    function test_g9_take_bound_tightens_with_the_real_repaid() public {
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        vm.expectRevert(bytes("take"));       // bound 400.2e8 × 1.025 = 410.2e8 < 420e8
        hunt(KEEPER, USER, REPAY, 420e18, OUT, address(routerA));
        // a liquidatable position whose debt shrank: bound 380.2e8 × 1.025 = 389.7e8 < the same 400e8
        seed(USER2, 500e18, 1000e18);
        pool.setDebt(USER2, 380e18);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRIV2, digest(USER2, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE));
        guard.setPolicyBySig(USER2, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE, v, r, s);
        vm.expectRevert(bytes("take"));
        hunt(KEEPER, USER2, REPAY, TAKE, OUT, address(routerA));
    }

    // ── G10 · the callback frame refuses non-pool callers and fires only mid-protection ──

    function test_g10_callback_refuses_non_pool_and_no_keeper() public {
        vm.expectRevert(bytes("callback"));   // even the pool's own frame: keeper == 0
        pool.callbackAs(address(guard), address(guard), bytes(""));
        vm.prank(STRANGER);                   // not the pool
        vm.expectRevert(bytes("callback"));
        guard.executeOperation(address(debt), 1e18, 0, address(guard), bytes(""));
    }

    // ── G11 · signature discipline: replay, expiry, high-s, bumpNonce ──


    function _directInvalidates(uint64 newTrigger) private {
        uint256 beforeNonce = guard.nonces(USER);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRIV, digest(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE));
        vm.prank(USER);
        guard.setPolicy(address(pool), newTrigger, uint64(TARGET), FEE, SLIP, address(0));
        require(guard.nonces(USER) == beforeNonce + 1, "direct nonce");
        vm.expectRevert(bytes("sig"));
        guard.setPolicyBySig(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE, v, r, s);
        (uint64 triggerAfter,,,) = guard.policy(address(pool), USER);
        require(triggerAfter == newTrigger, "direct policy changed");
    }

    function test_directOffVoidsPending() public {
        vm.prank(USER);
        guard.setPolicy(address(pool), uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        _directInvalidates(0);
    }

    function test_directEditVoidsPending() public {
        _directInvalidates(1.01e18);
    }

    function test_g11_signature_discipline() public {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PRIV, digest(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE));
        guard.setPolicyBySig(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE, v, r, s);
        (uint64 trig, , , ) = guard.policy(address(pool), USER);
        require(trig == TRIGGER, "policy set");
        vm.expectRevert(bytes("sig"));        // replay: the nonce moved
        guard.setPolicyBySig(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE, v, r, s);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(PRIV, digest(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), 1_766_999_999));
        vm.expectRevert(bytes("expired"));
        guard.setPolicyBySig(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), 1_766_999_999, v2, r2, s2);
        uint256 secpN = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        (uint8 v3, bytes32 r3, bytes32 s3) = vm.sign(PRIV, digest(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE));
        vm.expectRevert(bytes("sig"));        // malleated high-s refused outright
        guard.setPolicyBySig(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE, v3, r3, bytes32(secpN - uint256(s3)));
        (uint8 v4, bytes32 r4, bytes32 s4) = vm.sign(PRIV, digest(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE));
        vm.prank(USER);
        guard.bumpNonce();                    // voids every pending signature
        vm.expectRevert(bytes("sig"));
        guard.setPolicyBySig(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0), DEADLINE, v4, r4, s4);
    }

    // ── G12 · the busy lock: a reentrant protect from inside the callback reverts ──

    function test_g12_reentrant_protect_refused_busy() public {
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        routerA.armReentry(address(guard), address(pool), USER);
        vm.expectRevert(bytes("busy"));
        hunt(KEEPER, USER, REPAY, TAKE, OUT, address(routerA));
    }

    // ── G13 · multicall: the page's flow (policy + protect) in one transaction ──

    function test_g13_multicall_policy_then_protect_in_one_call() public {
        seed(USER, C0, D0);
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(AaveGuard4.setPolicy, (address(pool), uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0)));
        calls[1] = abi.encodeCall(AaveGuard4.protect, (address(pool), USER, job(REPAY, TAKE, OUT, address(routerA))));
        vm.prank(USER);
        guard.multicall(calls);
        require(guard.health(address(pool), USER) == HF_AFTER, "policy + protect in one tx");
        // a failing inner call reverts the whole multicall
        seed(USER2, C0, D0);
        bytes[] memory bad = new bytes[](1);
        bad[0] = abi.encodeCall(AaveGuard4.protect, (address(pool), USER2, job(REPAY, TAKE, OUT, address(routerA))));
        vm.prank(USER2);
        vm.expectRevert(bytes("no policy"));
        guard.multicall(bad);
    }

    // ── G14 · a refusing permit never blocks (permitCollateral swallows) ──

    function test_g14_permit_failure_never_blocks() public {
        guard.permitCollateral(address(coll), USER, 1e18, DEADLINE, 27, bytes32(uint256(1)), bytes32(uint256(2)));
    }

    // ── G15 · the policy and outcome gates ──

    function test_g15_policy_and_outcome_gates() public {
        seed(USER, C0, D0);
        vm.expectRevert(bytes("no policy"));
        hunt(KEEPER, USER, REPAY, TAKE, OUT, address(routerA));
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        pool.setDebt(USER, 1000e18);          // hf 2.0 ≥ trigger 1.5 — healthy
        vm.expectRevert(bytes("healthy"));
        hunt(KEEPER, USER, REPAY, TAKE, OUT, address(routerA));
        pool.setDebt(USER, D0);
        vm.expectRevert(bytes("target"));     // repay only 200 → hfAfter 1.5 < 1.6
        hunt(KEEPER, USER, 200e18, 200e18, 203.1e18, address(routerA));
    }

    // ── G16 · the claim gates ──

    function test_g16_claim_gates() public {
        vm.expectRevert(bytes("none"));
        guard.claimReferral(address(debt), REFERRER);
        vm.expectRevert(bytes("none"));
        guard.refund();
        vm.expectRevert(bytes("nothing"));
        guard.claim(block.timestamp / 1 hours - 1);
    }

    // ── G17 · the same-asset path: no router, the withdrawn debt tokens pay the flash ──

    function test_g17_same_asset_path_no_router() public {
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0));
        AaveGuard4.Job memory j = AaveGuard4.Job(address(debt), address(debt), 500e18, 507.75e18, address(0), bytes(""));
        vm.prank(KEEPER);
        guard.protect(address(pool), USER, j);
        require(guard.health(address(pool), USER) == uint256(149225000000) * 1e18 / uint256(90000000000), "in band without any swap");
        require(debt.balanceOf(KEEPER) == 3.75e18, "keeper half of 7.5");
        require(debt.balanceOf(TREASURY) == 3.75e18, "treasury half");
        require(debt.balanceOf(address(guard)) == 0, "flash repaid");
    }

    // ── G18 · the policy bounds: trigger/target windows and the fee/slippage caps ──
    // The caps are a REAL protection (feeBps <= 300 makes a fee-drain-by-policy impossible).

    function test_g18_policy_level_and_fee_bounds() public {
        vm.startPrank(USER);
        vm.expectRevert(bytes("levels"));   // trigger below the 1.01 floor
        guard.setPolicy(address(pool), 1.009e18, 1.1e18, 1, 1, address(0));
        vm.expectRevert(bytes("levels"));   // trigger above the 3.0 ceiling
        guard.setPolicy(address(pool), 3.01e18, 3.2e18, 1, 1, address(0));
        vm.expectRevert(bytes("levels"));   // target must EXCEED the trigger
        guard.setPolicy(address(pool), 1.5e18, 1.5e18, 1, 1, address(0));
        vm.expectRevert(bytes("levels"));   // target above the 5.0 ceiling
        guard.setPolicy(address(pool), 1.5e18, 5.1e18, 1, 1, address(0));
        vm.expectRevert(bytes("fees"));     // fee above the 3% cap
        guard.setPolicy(address(pool), 1.5e18, 1.6e18, 301, 1, address(0));
        vm.expectRevert(bytes("fees"));     // slippage above the 3% cap
        guard.setPolicy(address(pool), 1.5e18, 1.6e18, 1, 301, address(0));
        vm.stopPrank();
    }

    // ── G19 · the fee cap HONORED at its maximum (300 bps): the split still lands ──

    function test_g19_max_fee_policy_cap_honored() public {
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), 300, SLIP, address(0));
        // fee at the cap: 400e18 x 3% = 12e18; the swap covers owe 400.2 + fee 12, back = 0
        hunt(KEEPER, USER, REPAY, TAKE, 412.2e18, address(routerA));
        require(guard.health(address(pool), USER) == HF_AFTER, "still lands on target");
        require(debt.balanceOf(KEEPER) == 6e18, "keeper half of the capped fee");
        require(debt.balanceOf(TREASURY) == 6e18, "treasury half of the capped fee");
        require(debt.balanceOf(address(guard)) == 0, "flash repaid");
    }

    // ── G20 · the market, end to end: raise floor, outbid refund, permissionless treasury claim ──

    function test_g20_market_outbid_refund_and_treasury_claim() public {
        uint256 e = guard.epoch();
        vm.deal(KEEPER2, 3 ether);
        vm.deal(KEEPER3, 3 ether);
        vm.prank(KEEPER2);
        guard.bid{value: 1 ether}(e);
        vm.prank(KEEPER3);
        guard.bid{value: 2 ether}(e);          // beats by 100%, far above the 5% raise floor
        require(guard.refunds(KEEPER2) == 1 ether, "the outbid keeper is owed their bid");
        (address h, , ) = guard.slots(e);
        require(h == KEEPER3, "the highest bid holds the slot");
        uint256 before = TREASURY.balance;
        vm.warp((e + 1) * 3600);               // the hour is over
        vm.prank(STRANGER);
        guard.claim(e);                        // permissionless: anyone pushes the bid to the treasury
        require(TREASURY.balance == before + 2 ether, "the winning bid reaches the treasury");
        vm.expectRevert(bytes("nothing"));     // a second claim is refused
        guard.claim(e);
        vm.prank(KEEPER2);
        guard.refund();                        // the outbid keeper pulls their coin back
        require(KEEPER2.balance == 3 ether, "refund received");
        vm.expectRevert(bytes("none"));        // and nothing is owed twice
        vm.prank(KEEPER2);
        guard.refund();
    }

    // ── G21 · referrals: set once, no self-referral, the off switch never rebinds ──

    function test_g21_referral_set_once_no_self_ref_off_switch() public {
        vm.startPrank(USER);
        guard.setPolicy(address(pool), uint64(TRIGGER), uint64(TARGET), FEE, SLIP, REFERRER);
        guard.setPolicy(address(pool), uint64(TRIGGER), uint64(TARGET), FEE, SLIP, address(0xB0B));
        require(guard.referrerOf(USER) == REFERRER, "referral is set once - no takeover");
        vm.stopPrank();
        vm.prank(USER2);
        guard.setPolicy(address(pool), uint64(TRIGGER), uint64(TARGET), FEE, SLIP, USER2);
        require(guard.referrerOf(USER2) == address(0), "self-referral refused");
        vm.prank(USER);
        guard.setPolicy(address(pool), 0, 0, 0, 0, address(0));   // the off switch
        (uint64 trig, , , ) = guard.policy(address(pool), USER);
        require(trig == 0, "policy deleted by trigger 0");
        require(guard.referrerOf(USER) == REFERRER, "the referral binding survives the off switch");
    }

    // ── G22 · FUZZ · the fee split conserves EXACTLY across the whole fee domain ──
    // For every feeBps in [0, 300] and every referral state: keeper + referrer + treasury == fee,
    // nothing is minted, nothing is lost, the held referral share is exactly `reserved`,
    // and the landing point never moves (the fee comes out of the SURPLUS, never the plan).

    function testFuzz_g22_fee_split_conservation(uint256 f, uint8 withRef) public {
        f = uint16(f % 301);                                   // uniform over every legal fee cap [0, 300]
        address ref = withRef % 2 == 0 ? REFERRER : address(0);
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), uint16(f), SLIP, ref);
        uint256 fee = REPAY * f / 10000;
        uint256 out = REPAY + REPAY * 5 / 10000 + fee;         // principal + the 0.05% premium + the fee, back = 0
        hunt(KEEPER, USER, REPAY, TAKE, out, address(routerA));
        uint256 k = fee * guard.KEEPER_SHARE_BPS() / 10000;
        uint256 rs = ref == address(0) ? 0 : fee * guard.REFERRER_SHARE_BPS() / 10000;
        uint256 kBal = debt.balanceOf(KEEPER);
        uint256 rsBal = guard.referralOwed(ref, address(debt));
        uint256 tBal = debt.balanceOf(TREASURY);
        require(kBal == k, "keeper share matches the public constant");
        require(rsBal == rs, "referrer share matches the public constant");
        require(kBal + rsBal + tBal == fee, "CONSERVATION: keeper + referral + treasury == fee, exactly");
        if (ref == address(0)) {
            require(guard.reserved(address(debt)) == 0, "no phantom reservation without a referrer");
        } else {
            require(guard.reserved(address(debt)) == rsBal, "reserved == the held referral share");
        }
        require(debt.balanceOf(address(guard)) - guard.reserved(address(debt)) == 0, "flash repaid, the FREE balance is zero (a referral share may rightly stay held)");
        require(guard.health(address(pool), USER) == HF_AFTER, "the fee never moves the landing point");
    }

    // ── G23 · the market conserves ETH: every coin paid is a refund owed, a claim to the treasury, or nothing ──

    function test_g23_market_eth_conservation_settles_to_zero() public {
        uint256 e = guard.epoch();
        vm.deal(KEEPER2, 10 ether);
        vm.deal(KEEPER3, 10 ether);
        vm.prank(KEEPER2);
        guard.bid{value: 1 ether}(e);
        vm.prank(KEEPER3);
        guard.bid{value: 2 ether}(e);            // outbids: KEEPER2 is owed 1 ether back
        vm.prank(KEEPER3);
        guard.bid{value: 3 ether}(e + 1);        // an uncontested slot one hour ahead (within MAX_AHEAD)
        require(address(guard).balance == 6 ether, "the guard holds exactly what was paid");
        vm.warp((e + 2) * 3600);                 // both hours are over
        guard.claim(e);                          // permissionless pushes: 2 ether
        guard.claim(e + 1);                      // and 3 ether
        require(TREASURY.balance == 5 ether, "the winning bids land in the treasury");
        vm.prank(KEEPER2);
        guard.refund();
        require(KEEPER2.balance == 10 ether, "the outbid bid comes back whole");
        require(address(guard).balance == 0, "CONSERVATION: the market settles to zero - nothing stuck");
        vm.warp((e + 3) * 3600);                 // one more hour: now e+2 is in the past too
        vm.expectRevert(bytes("nothing"));       // an epoch nobody bid on owes nobody anything
        guard.claim(e + 2);
    }

}

