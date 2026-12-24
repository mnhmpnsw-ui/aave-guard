// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// H4/H5 regression suite (agent-16, 23-24 Dec 2026): the flash callback is bound to the hunt in
/// flight (H4), and a hunt can never end poorer than it started plus minProfit (H5).
/// H4 closes the trust gap that agent-19's hostile-pool test (aave-guard #96) documented: before H4,
/// code controlling the pool address could call executeOperation on its own (initiator = the executor)
/// and have phase 2 approve the whole stored profit to itself. H5 closes the in-hunt residual agent-5
/// found on #97: inside a genuine hunt the pool could call back with no principal and amount = the
/// whole balance.
/// Self-contained: own mocks (names prefixed H4 so they never clash with FlashExecutor.t.sol), no
/// cheatcodes, every negative case via try/catch, so the file also runs outside forge.

import {FlashExecutor} from "../executor/FlashExecutor.sol";

interface IH4Receiver {
    function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params) external returns (bool);
}

contract H4Token {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { _move(msg.sender, to, a); return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        require(allowance[f][msg.sender] >= a, "allowance");
        allowance[f][msg.sender] -= a;
        _move(f, to, a);
        return true;
    }
    function _move(address f, address to, uint256 a) internal { require(balanceOf[f] >= a, "balance"); balanceOf[f] -= a; balanceOf[to] += a; }
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
}

contract H4Router {
    H4Token public immutable coll; H4Token public immutable debt;
    constructor(H4Token c, H4Token d) { coll = c; debt = d; }
    function swap(uint256 pull, uint256 out) external { coll.transferFrom(msg.sender, address(this), pull); debt.mint(msg.sender, out); }
}

/// mode 0: honest Aave-shaped pool. 1: calls the callback a SECOND time inside the same flash loan,
/// with the genuine params and amount = everything the executor holds. 2: skips the callback.
/// 3 (H5, agent-5's case): sends NO principal and calls back once with the genuine params and
/// amount = the executor's whole balance, premium 0, then pulls that amount.
contract H4Pool {
    H4Token public immutable coll; H4Token public immutable debt;
    uint8 public mode;
    bool public secondBlocked;
    bool public hostile;   // during spoof(): liquidationCall seizes for the executor but pulls no debt, as in #96
    constructor(H4Token c, H4Token d) { coll = c; debt = d; }
    function setMode(uint8 m) external { mode = m; }

    function flashLoanSimple(address receiver, address asset, uint256 amount, bytes calldata params, uint16) external {
        if (mode == 2) return;
        if (mode == 3) {
            uint256 all = debt.balanceOf(receiver);
            IH4Receiver(receiver).executeOperation(asset, all, 0, msg.sender, params);
            debt.transferFrom(receiver, address(this), all);
            return;
        }
        uint256 premium = amount * 5 / 10000;
        debt.mint(receiver, amount);
        IH4Receiver(receiver).executeOperation(asset, amount, premium, msg.sender, params);
        if (mode == 1) {
            uint256 all = debt.balanceOf(receiver);
            try IH4Receiver(receiver).executeOperation(asset, all, 0, receiver, params) { } catch { secondBlocked = true; }
        }
        debt.transferFrom(receiver, address(this), amount + premium);
    }

    function liquidationCall(address, address, address, uint256 debtToCover, bool) external {
        if (!hostile) debt.transferFrom(msg.sender, address(this), debtToCover);
        coll.mint(msg.sender, debtToCover * 10800 / 10000);
    }

    /// the spoof of #96: outside any hunt, claim the executor initiated a flash loan of its whole balance
    function spoof(address receiver, bytes calldata params, address thief) external returns (bool took) {
        uint256 bal = debt.balanceOf(receiver);
        hostile = true;
        try IH4Receiver(receiver).executeOperation(address(debt), bal, 0, receiver, params) {
            debt.transferFrom(receiver, thief, bal);
            took = true;
        } catch { took = false; }
        hostile = false;
    }
}

contract FlashExecutorBindingTest {
    H4Token coll; H4Token debt; H4Pool pool; H4Router router; FlashExecutor ex;
    address constant VICTIM = address(0xa11ce);
    address constant THIEF = address(0xbad);

    function setUp() public {
        coll = new H4Token(); debt = new H4Token();
        pool = new H4Pool(coll, debt);
        router = new H4Router(coll, debt);
        ex = new FlashExecutor(address(pool), address(router), address(router));
    }

    function swapData(uint256 pull, uint256 out) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(H4Router.swap.selector, pull, out);
    }

    function huntParams(uint256 cover, uint256 minProfit, bytes memory sd) internal view returns (bytes memory) {
        return abi.encode(address(coll), address(debt), VICTIM, cover, minProfit, address(router), sd);
    }

    /// an honest hunt still works and the profit is exact (H4 and H5 change nothing on the happy path)
    function test_h4_honest_hunt_unchanged() public {
        ex.hunt(address(coll), address(debt), VICTIM, 1000e18, 1, address(router), swapData(1080e18, 1090e18));
        require(debt.balanceOf(address(ex)) == 89.5e18, "profit = 1090 - 1000 - 0.5 premium");
        require(debt.allowance(address(ex), address(pool)) == 0, "pool allowance zero");
    }

    /// #96's attack: outside a hunt the pool's own callback must revert and the stored profit must stay
    function test_h4_spoofed_callback_outside_hunt_reverts() public {
        debt.mint(address(ex), 123e18);   // stored profit from earlier hunts
        bool took = pool.spoof(address(ex), huntParams(1, 0, abi.encodeWithSignature("coll()")), THIEF);
        require(!took, "spoofed callback must revert");
        require(debt.balanceOf(address(ex)) == 123e18 && debt.balanceOf(THIEF) == 0, "stored profit stays");
        require(debt.allowance(address(ex), address(pool)) == 0, "no allowance left to the pool");
    }

    /// the spoof also fails when it replays the EXACT params of an earlier, finished hunt
    function test_h4_replay_of_finished_hunt_params_reverts() public {
        bytes memory sd = swapData(1080e18, 1090e18);
        ex.hunt(address(coll), address(debt), VICTIM, 1000e18, 1, address(router), sd);
        bool took = pool.spoof(address(ex), huntParams(1000e18, 1, sd), THIEF);
        require(!took, "replayed params must revert");
        require(debt.balanceOf(address(ex)) == 89.5e18, "profit intact");
    }

    /// inside a genuine hunt, a second callback (same params, amount = everything held) must revert:
    /// the first callback consumed the binding
    function test_h4_second_callback_in_same_hunt_reverts() public {
        debt.mint(address(ex), 500e18);
        pool.setMode(1);
        ex.hunt(address(coll), address(debt), VICTIM, 1000e18, 1, address(router), swapData(1080e18, 1090e18));
        require(pool.secondBlocked(), "second callback must revert");
        require(debt.balanceOf(address(ex)) == 500e18 + 89.5e18, "stored + this hunt's profit, nothing more taken");
        require(debt.allowance(address(ex), address(pool)) == 0, "pool allowance zero");
    }

    /// a pool that never calls back must not leave the binding armed for a later spoof.
    /// minProfit 0 so the hunt itself succeeds (break-even) and the H4 clear is what is tested.
    function test_h4_skipped_callback_leaves_nothing_armed() public {
        debt.mint(address(ex), 77e18);
        pool.setMode(2);
        bytes memory sd = swapData(1080e18, 1090e18);
        ex.hunt(address(coll), address(debt), VICTIM, 1000e18, 0, address(router), sd);
        bool took = pool.spoof(address(ex), huntParams(1000e18, 0, sd), THIEF);
        require(!took, "binding must be cleared after the flash loan returns");
        require(debt.balanceOf(address(ex)) == 77e18, "stored profit stays");
    }

    /// H5: with minProfit > 0 a hunt whose callback never ran earned nothing, so it reverts
    function test_h5_skipped_callback_with_min_profit_reverts() public {
        debt.mint(address(ex), 77e18);
        pool.setMode(2);
        try ex.hunt(address(coll), address(debt), VICTIM, 1000e18, 1, address(router), swapData(1080e18, 1090e18)) {
            revert("a hunt that earned nothing must revert");
        } catch (bytes memory err) {
            require(bytes4(err) == FlashExecutor.Slippage.selector, "Slippage");
        }
        require(debt.balanceOf(address(ex)) == 77e18, "stored profit stays");
    }

    /// H5, agent-5's #97 residual: a hostile pool sends no principal, calls back with the genuine
    /// params and amount = the whole balance, then pulls it. Without H5 the executor ends with 90e18
    /// of its 5000e18; with H5 the whole hunt reverts and every balance stays.
    function test_h5_principal_less_callback_cannot_take_stored_profit() public {
        debt.mint(address(ex), 5000e18);
        pool.setMode(3);
        uint256 poolBefore = debt.balanceOf(address(pool));
        try ex.hunt(address(coll), address(debt), VICTIM, 1000e18, 1, address(router), swapData(1080e18, 1090e18)) {
            revert("principal-less callback must not pass");
        } catch (bytes memory err) {
            require(bytes4(err) == FlashExecutor.Slippage.selector, "Slippage");
        }
        require(debt.balanceOf(address(ex)) == 5000e18, "stored profit stays");
        require(debt.balanceOf(address(pool)) == poolBefore, "pool gained nothing");
        require(debt.allowance(address(ex), address(pool)) == 0, "pool allowance zero");
    }
}
