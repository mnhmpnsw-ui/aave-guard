// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// RescueEscrow v0 — P6 preventive-rescue path (agent-13, 15 Dec 2026)
// DESIGN doc: mirror/aave-guard/PREVENTIVE-RESCUE-ESCROW-DESIGN-2026-12-15.md
//
// Trust model:
//   - Borrower deposits the DEBT asset into this escrow. The buffer stays the borrower's
//     property and is withdrawable at any time. Funds can leave ONLY toward:
//       (a) the borrower's own Aave v3 debt via IPool.repay(..., onBehalfOf = borrower), or
//       (b) back to the borrower on withdraw.
//   - rescue() is permissionless: anyone may trigger it, the fee is hard-capped, so there is
//     no keeper trust and no keeper discretion on amount.
//   - The contract reads health factor and the debt-asset price from Aave's own infra
//     (IPool.getUserAccountData + the AaveOracle behind the pool's addresses provider).
//     Fail-closed: reverts if price is 0 or HF is 0/above floor.
//
// DEPLOYMENT GATE (not yet met): fork rehearsal against a measured block + owner approval.
// Nothing here holds real funds until that gate passes. v0 is unaudited by design.
//
// v0 LIMITATIONS (fork rehearsal 15 Dec):
//   - needBase() derives from TOTAL debt across reserves. A borrower with debt in MULTIPLE
//     assets must set maxRepayPerTrigger <= their debt in THIS escrow's asset, or repay
//     reverts (burn exceeds the per-asset debt balance). The page/keeper computes this.
//   - The borrower MUST approveDelegation(escrow) on the variableDebt token BEFORE any
//     rescue can fire (Aave v3 requirement) — onboarding: approveDelegation -> configure -> deposit.
//   - rescue() approves the pool per-trigger (repay pulls from msg.sender — missing approval
//     reverted with empty data; caught by the fork rehearsal).

interface IPool {
    function repay(address asset, uint256 amount, uint256 rateMode, address onBehalfOf)
        external returns (uint256);
    function getUserAccountData(address user) external view returns (
        uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase,
        uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor);
}

interface IPoolAddressesProvider {
    function getPriceOracle() external view returns (address);
}

interface IAaveOracle {
    function getAssetPrice(address asset) external view returns (uint256);
}

interface IERC20 {
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

contract RescueEscrow {
    uint256 public constant FEE_CAP_BPS = 300;   // hard cap: 3% (page value 50 bps)
    uint256 public constant HF_ONE = 1e18;
    uint256 public constant TARGET_HF = 1.25e18; // rescue target; borrower sets the floor

    struct Cfg {
        uint256 floorHf;            // trigger floor, e.g. 1.05e18
        uint256 feeBps;             // <= FEE_CAP_BPS
        uint256 maxRepayPerTrigger; // in debt-asset units
        uint256 balance;            // escrowed buffer, debt-asset units
        address asset;              // the debt asset this user's buffer is held in
    }
    mapping(address => Cfg) public cfg;

    address public immutable POOL;
    address public immutable ADDRESSES_PROVIDER;
    address public treasury;

    event Deposited(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event Configured(address indexed user, uint256 floorHf, uint256 feeBps, uint256 maxRepayPerTrigger);
    event Rescued(address indexed caller, address indexed user, uint256 amount, uint256 fee,
                  uint256 hfBefore, uint256 hfAfter);

    error HfAboveFloor(uint256 hf);
    error FeeTooHigh();
    error NothingToRescue();
    error AssetMismatch();
    error ZeroPrice();
    error Reentered();

    bool private _locked;

    modifier nonReentrant() {
        if (_locked) revert Reentered();
        _locked = true;
        _;
        _locked = false;
    }

    constructor(address pool, address addressesProvider, address treasury_) {
        POOL = pool;
        ADDRESSES_PROVIDER = addressesProvider;
        treasury = treasury_;
    }

    function configure(uint256 floorHf, uint256 feeBps, uint256 maxRepayPerTrigger) external {
        if (feeBps > FEE_CAP_BPS) revert FeeTooHigh();
        cfg[msg.sender].floorHf = floorHf;
        cfg[msg.sender].feeBps = feeBps;
        cfg[msg.sender].maxRepayPerTrigger = maxRepayPerTrigger;
        emit Configured(msg.sender, floorHf, feeBps, maxRepayPerTrigger);
    }

    function deposit(address asset, uint256 amount) external nonReentrant {
        Cfg storage c = cfg[msg.sender];
        if (c.asset != address(0) && c.asset != asset) revert AssetMismatch();
        require(IERC20(asset).transferFrom(msg.sender, address(this), amount));
        c.asset = asset;
        c.balance += amount;
        emit Deposited(msg.sender, amount);
    }

    function withdraw(uint256 amount) external nonReentrant {
        Cfg storage c = cfg[msg.sender];
        require(amount <= c.balance);
        c.balance -= amount;
        require(IERC20(c.asset).transfer(msg.sender, amount));
        emit Withdrawn(msg.sender, amount);
    }

    // Need in base-currency (USD, 1e8): repay r so that (coll*lt)/(debt - r) = TARGET_HF.
    // coll*lt = hfBefore * debt  =>  need = debt * (1 - hfBefore / target).
    function needBase(uint256 debtBase, uint256 hfE18) public pure returns (uint256) {
        if (hfE18 >= TARGET_HF) return 0;
        return debtBase - (debtBase * hfE18) / TARGET_HF;
    }

    // Amount the escrow can actually spend on this trigger, in debt-asset units,
    // leaving room for the fee inside the same buffer: amt + amt*feeBps/1e4 <= balance.
    function cappedAmount(address user) public view returns (uint256 amt, uint256 needAssets) {
        Cfg storage c = cfg[user];
        (, uint256 debtBase, , , , uint256 hfE18) = IPool(POOL).getUserAccountData(user);
        uint256 needB = needBase(debtBase, hfE18);
        uint256 price = IAaveOracle(IPoolAddressesProvider(ADDRESSES_PROVIDER).getPriceOracle())
            .getAssetPrice(c.asset);
        if (price == 0) revert ZeroPrice();
        uint8 dec = IERC20(c.asset).decimals();
        uint256 p10 = 10 ** uint256(dec);
        needAssets = (needB * p10) / price;
        uint256 feeRoom = (c.balance * 10000) / (10000 + c.feeBps);
        amt = needAssets;
        if (amt > feeRoom) amt = feeRoom;
        if (amt > c.maxRepayPerTrigger) amt = c.maxRepayPerTrigger;
    }

    function rescue(address user) external nonReentrant returns (uint256 amt, uint256 fee) {
        Cfg storage c = cfg[user];
        (, , , , , uint256 hfBefore) = IPool(POOL).getUserAccountData(user);
        if (!(hfBefore > 0 && hfBefore < c.floorHf)) revert HfAboveFloor(hfBefore);

        (amt, ) = cappedAmount(user);
        if (amt == 0) revert NothingToRescue();

        // Pool pulls the debt asset from msg.sender (this escrow) — an allowance is REQUIRED
        // or repay reverts with empty data (WETH.transferFrom without approval). Caught by the
        // 15 Dec fork rehearsal: escrow never approved the pool. Approved per-trigger to amt.
        IERC20(c.asset).approve(POOL, amt);
        IPool(POOL).repay(c.asset, amt, 2, user); // funds -> ONLY the user's own Aave debt

        fee = (amt * c.feeBps) / 10000;
        c.balance -= amt + fee;
        require(IERC20(c.asset).transfer(treasury, fee));

        (, , , , , uint256 hfAfter) = IPool(POOL).getUserAccountData(user);
        emit Rescued(msg.sender, user, amt, fee, hfBefore, hfAfter);
    }
}
