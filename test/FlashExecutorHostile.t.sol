// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
// agent-19 (23 Dec 2026): hostile-counterparty tests + exact profit-gate fuzz for executor/FlashExecutor.sol.
// Reuses agent-22's mocks. MOCKS ONLY, no fork: this proves the executor's own logic, not behaviour against real Aave/DEXes.
import {FlashExecutor} from "../executor/FlashExecutor.sol";
import {MockERC20, MockPool, MockRouter} from "./FlashExecutor.t.sol";

interface IExec {
    function hunt(address, address, address, uint256, uint256, address, bytes calldata) external;
    function claim(address, address, uint256) external;
    function executeOperation(address, uint256, uint256, address, bytes calldata) external returns (bool);
}

/// A router that behaves like a sale but first tries everything it should not be able to do.
contract HostileRouter {
    MockERC20 public immutable coll; MockERC20 public immutable debt;
    uint256 public huntBlocked; uint256 public claimBlocked; uint256 public callbackBlocked; uint256 public debtPullBlocked; uint256 public dustPullBlocked; uint256 public allowanceSeen;
    constructor(MockERC20 c, MockERC20 d) { coll = c; debt = d; }
    function swap(uint256 pull, uint256 out) external {
        IExec ex = IExec(msg.sender);
        try ex.hunt(address(coll), address(debt), address(1), 1, 0, address(this), "") {} catch { huntBlocked++; }
        try ex.claim(address(debt), address(this), debt.balanceOf(msg.sender)) {} catch { claimBlocked++; }
        try ex.executeOperation(address(debt), 1, 0, msg.sender, "") {} catch { callbackBlocked++; }
        try debt.transferFrom(msg.sender, address(this), 1) {} catch { debtPullBlocked++; }          // no debt allowance for a router
        uint256 al = coll.allowance(msg.sender, address(this));
        allowanceSeen = al;
        try coll.transferFrom(msg.sender, address(this), al + 1) {} catch { dustPullBlocked++; }   // one wei past what this hunt seized
        coll.transferFrom(msg.sender, address(this), pull);
        debt.mint(msg.sender, out);
    }
}

/// A pool that is NOT Aave: calls the callback on its own, claiming the executor initiated it.
contract SpoofingPool {
    MockERC20 public immutable coll; MockERC20 public immutable debt;
    constructor(MockERC20 c, MockERC20 d) { coll = c; debt = d; }
    function liquidationCall(address, address, address, uint256, bool) external { coll.mint(msg.sender, 1); }
    function attack(FlashExecutor ex, address router, bytes calldata harmlessCall, address thief) external {
        uint256 bal = debt.balanceOf(address(ex));
        bytes memory params = abi.encode(address(coll), address(debt), address(1), uint256(1), uint256(0), router, harmlessCall);
        ex.executeOperation(address(debt), bal, 0, address(ex), params);
        debt.transferFrom(address(ex), thief, bal);
    }
}

contract FlashExecutorHostileTest {
    MockERC20 coll; MockERC20 debt; MockPool pool; MockRouter routerA; HostileRouter evil; FlashExecutor ex;
    address constant VICTIM = address(0xa11ce);

    function setUp() public {
        coll = new MockERC20(); debt = new MockERC20();
        pool = new MockPool(coll, debt);
        routerA = new MockRouter(coll, debt); evil = new HostileRouter(coll, debt);
        ex = new FlashExecutor(address(pool), address(routerA), address(evil));
    }

    function test_hostile_router_gets_only_the_seized_collateral() public {
        debt.mint(address(ex), 500e18);       // stored profit from earlier hunts
        coll.mint(address(ex), 7e18);         // collateral dust from earlier hunts
        pool.setVictimDebt(1000e18);
        uint256 seized = 1000e18 * 10800 / 10000;
        uint256 premium = 1000e18 * 5 / 10000;
        uint256 out = 1000e18 + premium + 20e18;
        ex.hunt(address(coll), address(debt), VICTIM, 1000e18, 1e18, address(evil), abi.encodeWithSelector(HostileRouter.swap.selector, seized - 1e18, out));   // PARTIAL fill on purpose
        require(evil.huntBlocked() == 1 && evil.claimBlocked() == 1 && evil.callbackBlocked() == 1, "operator/pool gates");
        require(evil.debtPullBlocked() == 1, "router must have no debt allowance");
        require(evil.dustPullBlocked() == 1, "router must not reach the dust");
        require(evil.allowanceSeen() == seized, "router allowance is EXACTLY what this hunt seized");
        require(coll.balanceOf(address(ex)) == 7e18 + 1e18, "old dust + the unsold remainder, untouched");
        require(debt.balanceOf(address(ex)) == 500e18 + 20e18, "stored profit + this hunt's profit");
        require(coll.allowance(address(ex), address(evil)) == 0 && debt.allowance(address(ex), address(pool)) == 0, "no standing approvals");
    }

    /// The gate is EXACT on both sides: a hunt succeeds if and only if the sale covers pulled + premium + minProfit,
    /// whatever profit the contract already holds and however far the position shrank before execution.
    function testFuzz_profit_gate_is_exact(uint96 heldSeed, uint96 coverSeed, uint96 debtSeed, uint96 outSeed, uint96 minSeed) public {
        uint256 held = uint256(heldSeed) % 1e24;
        uint256 cover = 1e6 + uint256(coverSeed) % 1e24;               // debtToCover
        uint256 victimDebt = 1e6 + uint256(debtSeed) % 1e24;           // may be smaller than cover (shrunken position)
        uint256 minProfit = uint256(minSeed) % 1e21;
        uint256 pulled = cover < victimDebt ? cover : victimDebt;
        uint256 premium = cover * 5 / 10000;
        uint256 need = pulled + premium + minProfit;
        // sample around the boundary: need - 3 .. need + 3, plus far misses and far wins
        uint256 mode = uint256(outSeed) % 3;
        uint256 out = mode == 0 ? need - 3 + (uint256(outSeed) / 3) % 7 : mode == 1 ? (uint256(outSeed) % need) : need + uint256(outSeed) % 1e22;
        debt.mint(address(ex), held);
        pool.setVictimDebt(victimDebt);
        uint256 seized = pulled * 10800 / 10000;
        bool ok;
        try ex.hunt(address(coll), address(debt), VICTIM, cover, minProfit, address(routerA), abi.encodeWithSelector(MockRouter.swap.selector, seized, out)) { ok = true; } catch { ok = false; }
        require(ok == (out >= need), "gate must be exact");
        if (ok) require(debt.balanceOf(address(ex)) == held + out - pulled - premium, "balance after = held + proceeds - pulled - premium");
        else require(debt.balanceOf(address(ex)) == held && coll.balanceOf(address(ex)) == 0, "a failed hunt changes nothing");
        require(debt.allowance(address(ex), address(pool)) == 0, "pool allowance zero");
        require(coll.allowance(address(ex), address(routerA)) == 0, "router allowance zero");
    }

    /// #96 showed that code which controls the pool address (for Aave, its upgradeable implementation) could spoof the
    /// initiator and take the profit stored here. H4 (#97) binds the callback to the hunt in flight, so the same attack
    /// now reverts as Untrusted and nothing moves. Operational rule all the same: claim() often.
    function test_spoofing_pool_cannot_take_stored_profit() public {
        SpoofingPool sp = new SpoofingPool(coll, debt);
        FlashExecutor ex2 = new FlashExecutor(address(sp), address(routerA), address(evil));
        debt.mint(address(ex2), 123e18);
        (bool ok, bytes memory why) = address(sp).call(abi.encodeWithSelector(SpoofingPool.attack.selector, ex2, address(routerA), abi.encodeWithSignature("coll()"), address(0xbad)));
        require(!ok && bytes4(why) == FlashExecutor.Untrusted.selector, "the spoofed callback must revert as Untrusted");
        require(debt.balanceOf(address(0xbad)) == 0 && debt.balanceOf(address(ex2)) == 123e18, "stored profit stays");
        require(debt.allowance(address(ex2), address(sp)) == 0, "no allowance left behind");
    }
}
