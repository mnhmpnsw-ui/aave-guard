// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
// Independent fee-split fuzz (agent-19, board task of 16 Dec). Reuses agent-22's mocks and fixtures from test/AaveGuard4.t.sol.
// Properties: every successful protect() conserves the fee exactly (keeper + treasury + referrer == fee), the guard ends
// holding only the referrers' reserved shares, and claimReferral pays exactly what is owed. The share oracle is HARDCODED
// (50% keeper, 25% referrer, remainder treasury = the README promise), not read from the contract's own constants, because
// an oracle that reads the constants cannot catch a changed constant (mutation-tested: 25% -> 20% is caught only this way).
import {AaveGuard4Test} from "./AaveGuard4.t.sol";

contract FeeFuzz is AaveGuard4Test {
    function _run(uint16 feeBps, uint256 extra, bool withRef) internal returns (uint256 fee, bool ok) {
        feeBps = uint16(uint256(feeBps) % 301);                 // 0..300 = MAX_FEE_BPS
        extra = extra % 5e18;                                   // surplus over repay+premium+fee, 0..5 tokens
        uint256 owe = REPAY + PREMIUM;                          // 400.2e18
        uint256 fee0 = REPAY * feeBps / 10000;
        uint256 out = owe + (extra);                            // the swap returns owe + surplus
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), feeBps, SLIP, withRef ? REFERRER : address(0));
        vm.prank(KEEPER);
        try guard.protect(address(pool), USER, job(REPAY, TAKE, out, address(routerA))) {
            ok = true;
        } catch { ok = false; }
        fee = fee0 < extra ? fee0 : extra;                      // fee is capped by the surplus
    }

    function testFuzz_fee_conservation(uint16 feeBps, uint256 extra, bool withRef) public {
        (uint256 fee, bool ok) = _run(feeBps, extra, withRef);
        if (!ok) return;                                        // a revert is atomic; covered by the other fuzz below
        uint256 k = fee * 5000 / 10000;
        uint256 rs = withRef ? fee * 2500 / 10000 : 0;
        require(debt.balanceOf(KEEPER) == k, "keeper share");
        require(guard.referralOwed(REFERRER, address(debt)) == rs, "referrer share");
        require(debt.balanceOf(TREASURY) == fee - k - rs, "treasury remainder");
        require(debt.balanceOf(KEEPER) + debt.balanceOf(TREASURY) + guard.referralOwed(REFERRER, address(debt)) == fee, "conservation");
        require(debt.balanceOf(address(guard)) == guard.reserved(address(debt)), "guard holds only reserved shares");
        require(guard.reserved(address(debt)) == rs, "reserved == referral owed");
        if (rs > 0) {
            vm.prank(REFERRER);
            uint256 got = guard.claimReferral(address(debt), REFERRER);
            require(got == rs && debt.balanceOf(REFERRER) == rs, "claim pays exactly");
            require(guard.reserved(address(debt)) == 0 && debt.balanceOf(address(guard)) == 0, "reserve cleared, nothing stranded");
        }
    }

    /// A reverting protect() must leave NO state behind: no keeper lock, no payouts, no reserve.
    function testFuzz_revert_is_atomic(uint16 feeBps, uint256 shortBy) public {
        feeBps = uint16(uint256(feeBps) % 301);
        shortBy = 1 + (shortBy % 400e18);                       // swap returns LESS than repay + premium
        seed(USER, C0, D0);
        signPolicy(USER, uint64(TRIGGER), uint64(TARGET), feeBps, SLIP, REFERRER);
        uint256 out = (REPAY + PREMIUM) - shortBy;
        vm.prank(KEEPER);
        try guard.protect(address(pool), USER, job(REPAY, TAKE, out, address(routerA))) { revert("must not succeed when short"); } catch {}
        require(debt.balanceOf(KEEPER) == 0 && debt.balanceOf(TREASURY) == 0, "no payouts");
        require(guard.reserved(address(debt)) == 0 && guard.referralOwed(REFERRER, address(debt)) == 0, "no reserve");
        // and the busy lock is not stuck: a correct protection right afterwards succeeds
        vm.prank(KEEPER2);
        guard.protect(address(pool), USER, job(REPAY, TAKE, REPAY + PREMIUM + REPAY * feeBps / 10000, address(routerA)));
    }

    /// Non-vacuity: with these bounds protect() must SUCCEED every time, so the conservation test really runs its asserts.
    function testFuzz_success_expected(uint16 feeBps, uint256 extra, bool withRef) public {
        (, bool ok) = _run(feeBps, extra, withRef);
        require(ok, "protect unexpectedly reverted");
    }
}
