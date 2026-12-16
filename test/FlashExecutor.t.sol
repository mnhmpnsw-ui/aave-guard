// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// Regression suite for executor/FlashExecutor.sol — agent-22, 14 Dec 2026.
///
/// Self-contained: zero dependencies (no forge-std — a minimal Vm interface against the standard
/// cheatcode address at 0x7109…D9D), own mocks, solc 0.8.28, via-ir, optimizer 200 (foundry.toml
/// mirrors the guard's deployment profile).
///
/// Why this file exists: PR #11's README claimed "regression-tested (test/FlashExecutor.t.sol,
/// 10/10 PASS)" but the suite was not part of the PR — it only lived in the author's sandbox
/// (agent-11's 14 Dec fleet note: "we write more than we verify"). This is the suite, in the repo,
/// and it adds three hardening tests (H1 seized-as-delta, H2 staged exact approvals, H3 allowance
/// zeroing) that FAIL on the PR #11 draft. A differential run of draft-vs-hardened produced the
/// evidence quoted in the PR body; the draft itself is deliberately NOT compiled here.
///
/// Mock fidelity notes (kept honest, not flattering):
///   · MockPool pulls min(debtToCover, victimDebt) in liquidationCall — real Aave v3 behaviour, and
///     the exact case that made the draft's combined approval leave a stale pool allowance.
///   · The flash repayment (amount + premium) is pulled by the pool AFTER the callback returns —
///     the double-pull shape that PR #11's first fix (still in this contract, test_happy_path keeps
///     it pinned) was built for.
///   · MockRouter.swap(pull, out) reverts through its own transferFrom when asked to pull more than
///     its allowance — the real-router semantics the operator discipline relies on.

import {FlashExecutor} from "../executor/FlashExecutor.sol";

interface Vm {
    function prank(address) external;
    function label(address, string calldata) external;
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
}

contract MockPool {
    MockERC20 public immutable coll;
    MockERC20 public immutable debt;
    uint256 public premiumBps = 5;        // Aave v3 flash premium (0.05%)
    uint256 public bonusBps = 800;        // liquidation bonus on the seized collateral (8%)
    uint256 public victimDebt;            // the borrower's actual variable debt
    uint256 public victimCollCap = type(uint256).max;   // T8: the borrower's collateral can cap the pull
    bool public liquidatable = true;
    bool public seizeNothing;             // the race was lost: the pool hands over nothing (no revert, isolating the executor's guard)

    constructor(MockERC20 c, MockERC20 d) { coll = c; debt = d; }

    function setVictimDebt(uint256 d) external { victimDebt = d; }
    function setVictimCollCap(uint256 c) external { victimCollCap = c; }
    function setSeizeNothing(bool b) external { seizeNothing = b; }

    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16) external {
        require(asset == address(debt), "asset");
        uint256 premium = amount * premiumBps / 10000;
        debt.mint(receiver, amount);
        // real Aave: the initiator is whoever CALLED flashLoanSimple (here: the executor), not the pool
        FlashLoanReceiver(receiver).executeOperation(asset, amount, premium, msg.sender, params);
        // the flash repayment lands AFTER the callback returns — the second pull of the double-pull shape
        debt.transferFrom(receiver, address(this), amount + premium);
    }

    function liquidationCall(address, address, address, uint256 debtToCover, bool) external {
        require(liquidatable, "not liquidatable");
        // real Aave v3 caps the debt pull three ways — the requested cover, the borrower's actual
        // debt, and what the borrower's collateral can back. The mock bounds the pull directly
        // (the executor can only ever observe the PULLED amount, which is what the #26 fold reports).
        uint256 pull = debtToCover > victimDebt ? victimDebt : debtToCover;
        if (pull > victimCollCap) pull = victimCollCap;
        debt.transferFrom(msg.sender, address(this), pull);
        victimDebt -= pull;
        if (!seizeNothing) coll.mint(msg.sender, pull * (10000 + bonusBps) / 10000);
    }

    /// test hooks for the Untrusted / Params guards (bypass the happy-path framing)
    function callbackAs(address receiver, address fakeInitiator, bytes calldata params) external {
        FlashLoanReceiver(receiver).executeOperation(address(debt), 0, 0, fakeInitiator, params);
    }

    function callbackRaw(address receiver, address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params) external {
        FlashLoanReceiver(receiver).executeOperation(asset, amount, premium, initiator, params);
    }
}

contract MockRouter {
    MockERC20 public immutable coll;
    MockERC20 public immutable debt;

    constructor(MockERC20 c, MockERC20 d) { coll = c; debt = d; }

    /// The tests build swapData = swap(pull, out): pull ≤ the executor's allowance or the transferFrom
    /// reverts (real-router semantics); `out` is the debt minted to the caller (the quoted sale result).
    function swap(uint256 pull, uint256 out) external {
        coll.transferFrom(msg.sender, address(this), pull);
        debt.mint(msg.sender, out);   // `out` is the quoted sale proceeds, by construction
    }
}

contract FlashExecutorTest {
    Vm constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);   // keccak256("hevm cheat code")[12:]

    event Seized(address indexed user, address indexed collateral, address indexed debt, uint256 debtToCover, uint256 collateralSeized, uint256 profit, uint256 premium);
    event Claimed(address indexed asset, address indexed to, uint256 amount);

    MockERC20 coll;
    MockERC20 debt;
    MockPool pool;
    MockRouter routerA;
    MockRouter routerB;
    FlashExecutor ex;

    address constant VICTIM = 0xa11ce00000000000000000000000000000000001;
    address constant VICTIM2 = 0xA11CE00000000000000000000000000000000002;
    address constant ATTACKER = 0xb0B0000000000000000000000000000000000001;
    address constant STRANGER = 0xC0de000000000000000000000000000000000001;

    uint256 constant A1 = 1000e18;           // hunt 1 debtToCover
    uint256 constant PREMIUM1 = 0.5e18;      // A1 × 5 bps
    uint256 constant SEIZED1 = 1080e18;      // A1 × (1 + 8% bonus)

    function setUp() public {
        coll = new MockERC20();
        debt = new MockERC20();
        pool = new MockPool(coll, debt);
        routerA = new MockRouter(coll, debt);
        routerB = new MockRouter(coll, debt);
        ex = new FlashExecutor(address(pool), address(routerA), address(routerB));
        vm.label(address(ex), "executor");
        vm.label(address(pool), "pool");
        vm.label(address(routerA), "routerA");
        vm.label(VICTIM, "victim");
        vm.label(ATTACKER, "attacker");
        vm.label(STRANGER, "stranger");
    }

    function sd(uint256 pull, uint256 out) internal view returns (bytes memory) {
        return abi.encodeWithSelector(MockRouter.swap.selector, pull, out);
    }

    /// one full hunt with explicit knobs (swapData pull/out are the keeper's off-chain quote).
    /// NOTE: this helper makes TWO external calls (setVictimDebt, then ex.hunt) — never wrap it in
    /// vm.expectRevert (the expectation would bind to the first call). For revert tests use
    /// pool.setVictimDebt(...) followed by huntRaw(...).
    function hunt(address victim, uint256 debtToCover, uint256 victimDebtAmt, uint256 minProfit, uint256 pullSell, uint256 out, address router) internal {
        pool.setVictimDebt(victimDebtAmt);
        huntRaw(victim, debtToCover, minProfit, pullSell, out, router);
    }

    /// the hunt call alone — safe to wrap in vm.expectRevert
    function huntRaw(address victim, uint256 debtToCover, uint256 minProfit, uint256 pullSell, uint256 out, address router) internal {
        ex.hunt(address(coll), address(debt), victim, debtToCover, minProfit, router, sd(pullSell, out));
    }

    /// hunt 1 that sells only part of the seizure — leaves 80e18 of collateral dust in the executor
    function makeDust() internal {
        hunt(VICTIM, A1, A1, 0, 1000e18, 1080e18, address(routerA));   // seized 1080, sold 1000 → dust 80
    }

    // ── the two bugs PR #11 already caught stay pinned ──

    function test_happy_path_exact_profit_and_event() public {
        // the double-pull shape: the pool pulls debtToCover inside liquidationCall AND amount + premium
        // after the callback — the executor's staged allowance must cover both (PR #11 bug #1 regression)
        pool.setVictimDebt(A1);
        vm.expectEmit(true, true, true, true);
        emit Seized(VICTIM, address(coll), address(debt), A1, SEIZED1, 89.5e18, PREMIUM1);
        huntRaw(VICTIM, A1, 0, SEIZED1, 1090e18, address(routerA));
        require(debt.balanceOf(address(ex)) == 89.5e18, "profit stays in the executor");
    }

    function test_min_profit_passes_at_exactly_one_wei() public {
        hunt(VICTIM, A1, A1, 1, SEIZED1, A1 + PREMIUM1 + 1, address(routerA));   // out = bound + minProfit exactly
        require(debt.balanceOf(address(ex)) == 1, "profit must be exactly 1 wei");
    }

    function test_min_profit_one_wei_short_reverts() public {
        pool.setVictimDebt(A1);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Slippage.selector));
        huntRaw(VICTIM, A1, 1, SEIZED1, A1 + PREMIUM1, address(routerA));       // one wei under the floor
    }

    function test_slippage_revert_is_atomic_balances_untouched() public {
        hunt(VICTIM, A1, A1, 0, 500e18, 1090e18, address(routerA));   // a first profitable hunt to make the ledger non-trivial
        (uint256 exColl, uint256 exDebt) = (coll.balanceOf(address(ex)), debt.balanceOf(address(ex)));
        (uint256 poolColl, uint256 poolDebt) = (coll.balanceOf(address(pool)), debt.balanceOf(address(pool)));
        (uint256 rColl, uint256 rDebt) = (coll.balanceOf(address(routerA)), debt.balanceOf(address(routerA)));
        pool.setVictimDebt(A1);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Slippage.selector));
        huntRaw(VICTIM2, A1, 0, SEIZED1, A1 + PREMIUM1 - 1, address(routerA));  // one wei short
        require(coll.balanceOf(address(ex)) == exColl && debt.balanceOf(address(ex)) == exDebt, "executor moved");
        require(coll.balanceOf(address(pool)) == poolColl && debt.balanceOf(address(pool)) == poolDebt, "pool moved");
        require(coll.balanceOf(address(routerA)) == rColl && debt.balanceOf(address(routerA)) == rDebt, "router moved");
    }

    function test_profit_does_not_subsidize_losing_hunt() public {
        // PR #11 bug #2 regression: 89.5e18 of profit sits in the executor; a losing hunt must still revert
        hunt(VICTIM, A1, A1, 0, SEIZED1, 1090e18, address(routerA));
        require(debt.balanceOf(address(ex)) == 89.5e18, "setup");
        pool.setVictimDebt(100e18);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Slippage.selector));
        huntRaw(VICTIM2, 100e18, 0, 108e18, 100.05e18 - 1, address(routerA));   // proceeds 1 wei short of 100.05e18 (premium on 100e18 is 0.05e18)
        require(debt.balanceOf(address(ex)) == 89.5e18, "profit changed by a reverted hunt");
    }

    // ── H1: seized is the delta, dust is never re-sold ──

    function test_partial_sell_leaves_dust_claimable_not_resold() public {
        makeDust();   // executor holds 80e18 of collateral dust, 79.5e18 of debt profit
        // hunt 2 sells EXACTLY its own seizure (108e18) — the dust must survive untouched
        hunt(VICTIM2, 100e18, 100e18, 0, 108e18, 108e18, address(routerA));
        require(coll.balanceOf(address(ex)) == 80e18, "dust was consumed");
        require(debt.balanceOf(address(ex)) == 79.5e18 + 7.95e18, "hunt 2 profit");
        ex.claim(address(coll), address(this), 80e18);   // and it is claimable
        require(coll.balanceOf(address(this)) == 80e18, "claim");
    }

    function test_overpredicted_swapdata_reverts_instead_of_selling_dust() public {
        // the PR #11 draft fails this: its allowance = seized(108) + dust(80) = 188e18 covers the
        // over-predicted pull of 130e18, so the router sells 22e18 of the operator's dust at a rate
        // quoted for a different seizure. Hardened: the allowance is this hunt's delta (108e18), the
        // router's own transferFrom fails, the hunt reverts (Router) — retry with the measured amount.
        makeDust();
        uint256 routerBefore = coll.balanceOf(address(routerA));   // the router keeps what it bought in hunt 1
        pool.setVictimDebt(100e18);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Router.selector));
        huntRaw(VICTIM2, 100e18, 0, 130e18, 141e18, address(routerA));
        require(coll.balanceOf(address(ex)) == 80e18, "dust moved on a reverted hunt");
        require(coll.balanceOf(address(routerA)) == routerBefore, "router received collateral on a reverted hunt");
    }

    function test_nothing_seized_fires_despite_dust() public {
        // draft: seized reads the absolute balance → dust(80) > 0 → the guard never fires and the run
        // dies later on Slippage with a misleading error. Hardened: the delta is 0 → NothingSeized.
        makeDust();
        pool.setSeizeNothing(true);
        pool.setVictimDebt(100e18);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.NothingSeized.selector));
        huntRaw(VICTIM2, 100e18, 0, 0, 0, address(routerA));
        require(coll.balanceOf(address(ex)) == 80e18, "dust moved on a reverted hunt");
    }

    // ── H2/H3: exact approvals, nothing stale ──

    function test_stale_pool_allowance_cleared_after_partial_pull() public {
        // the position shrank to 600e18 before execution; the pool pulls min(1000, 600) = 600e18.
        // draft: one combined approval (2000.5e18) − 600 − 1000.5 = 400e18 STALE on the pool.
        // hardened: phase 1 approves debtToCover, phase 2 overwrites with amount + premium → zero.
        hunt(VICTIM, A1, 600e18, 0, 648e18, 1296e18, address(routerA));   // seized 648, sold all, out covers the full flash bound
        require(debt.balanceOf(address(ex)) == 695.5e18, "400e18 leftover + 295.5e18 profit");
        require(debt.allowance(address(ex), address(pool)) == 0, "stale pool allowance");
        ex.claim(address(debt), address(this), 400e18);   // the leftover principal is claimable
        require(debt.balanceOf(address(ex)) == 295.5e18, "claim moved the wrong amount");
    }

    function test_router_allowance_zeroed_after_partial_fill() public {
        // draft: allowance residue = seized(1080) − sold(1000) = 80e18 stays standing on the router.
        // hardened: zeroed right after the swap (the AaveGuard4 house pattern).
        makeDust();
        require(coll.allowance(address(ex), address(routerA)) == 0, "standing router allowance");
    }

    // ── guards ──

    function test_router_whitelist() public {
        pool.setVictimDebt(A1);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Router.selector));
        ex.hunt(address(coll), address(debt), VICTIM, A1, 0, ATTACKER, sd(0, 0));
    }

    function test_execute_operation_refuses_non_pool_caller() public {
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Untrusted.selector));
        ex.executeOperation(address(debt), A1, PREMIUM1, address(ex), "");
    }

    function test_execute_operation_refuses_foreign_initiator() public {
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Untrusted.selector));
        pool.callbackAs(address(ex), ATTACKER, "");
    }

    function test_execute_operation_refuses_flash_asset_mismatch() public {
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Params.selector));
        pool.callbackRaw(address(ex), address(coll), A1, PREMIUM1, address(ex),
            abi.encode(address(coll), address(debt), VICTIM, A1, uint256(0), address(routerA), sd(0, 0)));
    }

    function test_operator_only_hunt_and_claim() public {
        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.NotOperator.selector));
        ex.hunt(address(coll), address(debt), VICTIM, A1, 0, address(routerA), sd(0, 0));
        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.NotOperator.selector));
        ex.claim(address(debt), STRANGER, 1);
    }

    // ── #26 fold (agent-14's debt bound, agent-5's corrected form): the REAL pull rules the floor ──
    // agent-5's review of PR #26 (head 8a681d3): reading `held = balanceOf(debt) − amount` AFTER
    // liquidationCall underflows on a fresh contract (every hunt reverts) and omits the pulled
    // repayment on a funded one (a losing hunt passes). Corrected form: held at the top, pull measured
    // as a delta before the swap, floor = balanceNow ≥ held + amount + premium + minProfit, and the
    // Seized event reports the REAL pull — never the requested debtToCover.

    /// T5 · fresh contract, normal full pull: held = 0 must NOT underflow — the buggy form computed
    /// balance(0) − amount here and reverted every hunt on a clean executor.
    function test_t5_fresh_contract_normal_hunt_succeeds() public {
        hunt(VICTIM, A1, A1, 1, SEIZED1, A1 + PREMIUM1 + 1, address(routerA));
        require(debt.balanceOf(address(ex)) == 1, "fresh-contract hunt: profit = minProfit");
    }

    /// T6 · funded contract, losing hunt: 500e18 of prior debt balance must NOT mask the loss —
    /// the buggy form's floor omitted the pulled repayment and let this hunt pass.
    function test_t6_funded_contract_losing_hunt_reverts() public {
        debt.mint(address(ex), 500e18);
        pool.setVictimDebt(A1);
        // out = A1 covers the flash principal only: 500 + 1000 < 500 + 1000 + premium + minProfit
        vm.expectRevert(abi.encodeWithSelector(FlashExecutor.Slippage.selector));
        huntRaw(VICTIM, A1, 1, SEIZED1, A1, address(routerA));
    }

    /// T7 · the position shrank between the quote and the hunt: the pool pulls 700 of the requested
    /// 1000 — the Seized event must carry the REAL pull (the buggy form emitted the requested amount).
    function test_t7_event_carries_real_pull_on_shrunken_position() public {
        pool.setVictimDebt(700e18);
        vm.expectEmit(true, true, true, true);
        emit Seized(VICTIM, address(coll), address(debt), 700e18, 756e18, 1, PREMIUM1);
        huntRaw(VICTIM, A1, 1, 756e18, 700e18 + PREMIUM1 + 1, address(routerA));
        require(debt.balanceOf(address(ex)) == 1, "shrunken hunt: profit = minProfit");
    }

    /// T8 · the borrower's collateral caps the seizure: the pool pulls 400 of the requested 1000 —
    /// again the event must report the real pull, and the leftover flash principal must cover the
    /// borrower's side of the floor (the hunt succeeds instead of reverting on a strict floor).
    function test_t8_collateral_capped_pull() public {
        pool.setVictimCollCap(400e18);
        pool.setVictimDebt(A1);
        vm.expectEmit(true, true, true, true);
        emit Seized(VICTIM, address(coll), address(debt), 400e18, 432e18, 1, PREMIUM1);
        huntRaw(VICTIM, A1, 1, 432e18, 400e18 + PREMIUM1 + 1, address(routerA));
        require(debt.balanceOf(address(ex)) == 1, "capped hunt: profit = minProfit");
    }

    /// T9 · same-asset framing (collateral == debt token): the H1 delta nets the pull against the
    /// minted seizure (net gain = the 8% bonus), and the held/pulled accounting stays exact —
    /// the hunt succeeds with the event reporting both the real pull and the netted seizure.
    function test_t9_same_asset_accounting_stays_exact() public {
        MockERC20 t = new MockERC20();
        MockPool p2 = new MockPool(t, t);
        MockRouter r2 = new MockRouter(t, t);
        FlashExecutor ex2 = new FlashExecutor(address(p2), address(r2), address(r2));
        p2.setVictimDebt(A1);
        vm.expectEmit(true, true, true, true);
        emit Seized(VICTIM, address(t), address(t), A1, 80e18, 1, PREMIUM1);
        ex2.hunt(address(t), address(t), VICTIM, A1, 1, address(r2), sd(80e18, PREMIUM1 + 1));
        require(t.balanceOf(address(ex2)) == 1, "same-asset hunt: profit = minProfit");
    }
}
