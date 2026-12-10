// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// AaveGuard v3 and the sovereign treasury (Bridge 7.29, 10 Dec 2026). Shared pieces as in AaveGuard2.sol.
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

interface IPermit {
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external;
}

/// The sovereign treasury of one network. Every guard fee lands here; anyone may put an idle balance to work on Aave
/// (supplied for the treasury, earning the supply rate); only the owner may take anything out, and only to itself.
contract SovTreasury {
    address public immutable owner;
    address public immutable pool;

    event Swept(address indexed asset, uint256 amount);
    event Taken(address indexed asset, uint256 amount, bool fromAave);

    constructor(address _owner, address _pool) {
        require(_owner != address(0) && _pool != address(0), "args");
        owner = _owner;
        pool = _pool;
    }

    receive() external payable {}

    /// Anyone: supply the whole balance of `asset` to Aave on behalf of the treasury.
    function sweep(address asset) external {
        uint256 b = IERC20(asset).balanceOf(address(this));
        require(b > 0, "empty");
        Tok.approve(asset, pool, b);
        IPool(pool).supply(asset, b, address(this), 0);
        emit Swept(asset, b);
    }

    /// The owner: withdraw `amount` of `asset` from the treasury's Aave position (type(uint256).max = all), to the owner.
    function withdraw(address asset, uint256 amount) external {
        require(msg.sender == owner, "owner");
        uint256 got = IPool(pool).withdraw(asset, amount, owner);
        emit Taken(asset, got, true);
    }

    /// The owner: take a raw token balance (asset = 0: the native coin), to the owner.
    function take(address asset, uint256 amount) external {
        require(msg.sender == owner, "owner");
        if (asset == address(0)) { (bool ok,) = owner.call{value: amount}(""); require(ok, "send"); }
        else Tok.transfer(asset, owner, amount);
        emit Taken(asset, amount, false);
    }
}

/// AaveGuard v3. v2 (open keepers, one pool, health after ≤ target × 1.10) plus:
///  - sign-up by signature: the borrower signs the policy (EIP-712) and an aToken permit (EIP-2612) in their wallet, with
///    no transaction and no gas; any keeper submits both, with the protection, in one multicall, when it is needed;
///  - a market for the right to act: keepers bid (in the native coin) for an hour-long slot. Inside the slot, while a
///    borrower is in the upper half of the band under their trigger, only the slot holder may protect them; deeper than
///    that anyone may, so a silent slot holder never leaves a borrower exposed. Winning bids go to the treasury;
///  - fees: half to the keeper, half to the treasury (never to an address that can change).
contract AaveGuard3 {
    address public immutable pool;
    address public immutable treasury;
    address public immutable routerA;   // ParaSwap Augustus v6.2
    address public immutable routerB;   // KyberSwap meta-aggregation router v2
    bytes32 public immutable DOMAIN_SEPARATOR;
    uint256 public constant MAX_FEE_BPS = 300;
    uint256 public constant MAX_SLIP_BPS = 300;
    uint256 public constant KEEPER_SHARE_BPS = 5000;
    uint256 public constant MAX_OVERSHOOT_BPS = 1000;
    uint256 public constant EPOCH = 3600;
    uint256 public constant MIN_RAISE_BPS = 500;      // a new bid beats the last by at least 5%
    uint256 public constant MAX_AHEAD = 168;          // slots may be bought up to a week ahead
    bytes32 public constant POLICY_TYPEHASH =
        keccak256("Policy(address user,uint64 trigger,uint64 target,uint16 feeBps,uint16 slipBps,uint256 nonce,uint256 deadline)");

    struct Policy { uint64 trigger; uint64 target; uint16 feeBps; uint16 slipBps; }
    struct Job {
        address collateral;
        address debt;
        uint256 repay;
        uint256 take;
        address swapTarget;
        bytes swapData;
    }
    struct Slot { address holder; uint128 bid; bool claimed; }

    mapping(address => mapping(address => Policy)) public policy;   // pool => borrower => policy (pool must be `pool`)
    mapping(address => uint256) public nonces;                      // per borrower, for signed policies
    mapping(uint256 => Slot) public slots;                          // epoch => highest bid
    mapping(address => uint256) public refunds;                     // outbid keepers' coins, to pull
    address private keeper;
    uint256 private lastRepaid;
    uint256 private lastFee;

    event PolicySet(address indexed pool, address indexed user, uint256 trigger, uint256 target, uint256 feeBps, uint256 slipBps);
    event Protected(address indexed pool, address indexed user, address indexed keeper, address collateral, address debt, uint256 repaid, uint256 taken, uint256 fee, uint256 hfBefore, uint256 hfAfter);
    event Bid(uint256 indexed epoch, address indexed keeper, uint256 amount);
    event Claimed(uint256 indexed epoch, address indexed keeper, uint256 amount);

    constructor(address _pool, address _treasury, address _routerA, address _routerB) {
        require(_pool != address(0) && _treasury != address(0), "args");
        pool = _pool;
        treasury = _treasury;
        routerA = _routerA;
        routerB = _routerB;
        DOMAIN_SEPARATOR = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("AaveGuard"), keccak256("3"), block.chainid, address(this)));
    }

    // ── policies ──

    function setPolicy(address _pool, uint64 trigger, uint64 target, uint16 feeBps, uint16 slipBps) external {
        require(_pool == pool, "pool");
        _set(msg.sender, trigger, target, feeBps, slipBps);
    }

    /// Anyone submits a borrower's signed policy (trigger 0 = off). Each signature is good once, until its deadline.
    function setPolicyBySig(address user, uint64 trigger, uint64 target, uint16 feeBps, uint16 slipBps, uint256 deadline,
                            uint8 v, bytes32 r, bytes32 s) external {
        require(block.timestamp <= deadline, "expired");
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR,
            keccak256(abi.encode(POLICY_TYPEHASH, user, trigger, target, feeBps, slipBps, nonces[user], deadline))));
        require(uint256(s) <= 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0, "sig");
        address signer = ecrecover(digest, v, r, s);
        require(signer != address(0) && signer == user, "sig");
        nonces[user]++;
        _set(user, trigger, target, feeBps, slipBps);
    }

    /// The borrower: void every signed policy not yet submitted.
    function bumpNonce() external { nonces[msg.sender]++; }

    /// Anyone submits a borrower's permit on the aToken of `asset` (this pool's), to this guard. A permit someone else
    /// already used does not stop the rest of a multicall.
    function permitCollateral(address asset, address owner, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external {
        address aTok = Tok.aTokenOf(pool, asset);
        try IPermit(aTok).permit(owner, address(this), value, deadline, v, r, s) {} catch {}
    }

    function _set(address user, uint64 trigger, uint64 target, uint16 feeBps, uint16 slipBps) private {
        if (trigger == 0) { delete policy[pool][user]; emit PolicySet(pool, user, 0, 0, 0, 0); return; }
        require(trigger >= 1.01e18 && trigger <= 3e18 && target > trigger && target <= 5e18, "levels");
        require(feeBps <= MAX_FEE_BPS && slipBps <= MAX_SLIP_BPS, "fees");
        policy[pool][user] = Policy(trigger, target, feeBps, slipBps);
        emit PolicySet(pool, user, trigger, target, feeBps, slipBps);
    }

    // ── the market for the right to act ──

    function epoch() public view returns (uint256) { return block.timestamp / EPOCH; }

    function bid(uint256 e) external payable {
        require(e >= epoch() && e <= epoch() + MAX_AHEAD, "epoch");
        Slot storage sl = slots[e];
        require(msg.value > sl.bid && msg.value * 10000 >= uint256(sl.bid) * (10000 + MIN_RAISE_BPS) && msg.value <= type(uint128).max, "low");
        if (sl.holder != address(0)) refunds[sl.holder] += sl.bid;
        sl.holder = msg.sender;
        sl.bid = uint128(msg.value);
        emit Bid(e, msg.sender, msg.value);
    }

    function refund() external {
        uint256 a = refunds[msg.sender];
        require(a > 0, "none");
        refunds[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: a}("");
        require(ok, "send");
    }

    /// Anyone, once the hour is over: the winning bid goes to the treasury.
    function claim(uint256 e) external {
        require(e < epoch(), "open");
        Slot storage sl = slots[e];
        require(!sl.claimed && sl.bid > 0, "nothing");
        sl.claimed = true;
        (bool ok,) = treasury.call{value: sl.bid}("");
        require(ok, "treasury");
        emit Claimed(e, sl.holder, sl.bid);
    }

    /// The health under which anyone may protect: halfway between 1 and the trigger.
    function openLine(uint64 trigger) public pure returns (uint256) { return 1e18 + (uint256(trigger) - 1e18) / 2; }

    // ── protection ──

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
        if (hfBefore >= openLine(p.trigger)) {
            address h = slots[epoch()].holder;
            require(h == address(0) || h == msg.sender, "slot");
        }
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
            if (fee > k) Tok.transfer(asset, treasury, fee - k);
        }
        uint256 back = bal - owe - fee;
        if (back > 0) {
            Tok.approve(asset, pool, back);
            uint256 more = pl.repay(asset, back, 2, user);
            repaid += more;
            if (back > more) Tok.transfer(asset, user, back - more);
        }
        if (job.collateral != asset) {
            uint256 left = IERC20(job.collateral).balanceOf(address(this));
            if (left > 0) {
                Tok.approve(job.collateral, pool, left);
                try pl.supply(job.collateral, left, user, 0) {} catch { Tok.transfer(job.collateral, user, left); }
            }
        }
        Tok.approve(asset, pool, owe);
        lastRepaid = repaid; lastFee = fee;
        return true;
    }

    /// Several calls of this contract in one transaction (permit, signed policy, protect), each as the same sender.
    function multicall(bytes[] calldata data) external returns (bytes[] memory out) {
        out = new bytes[](data.length);
        for (uint256 i; i < data.length; i++) {
            (bool ok, bytes memory r) = address(this).delegatecall(data[i]);
            if (!ok) assembly { revert(add(r, 32), mload(r)) }
            out[i] = r;
        }
    }
}

/// Test only (placed by state override at an address whose key the test holds): a borrower with no policy and no approval.
contract GuardBorrower3 {
    function setup(address pool, address wnative, address borrowAsset, uint256 borrowAmt) external payable {
        (bool ok,) = wnative.call{value: msg.value}(abi.encodeWithSignature("deposit()"));
        require(ok, "wrap");
        Tok.approve(wnative, pool, msg.value);
        IPool(pool).supply(wnative, msg.value, address(this), 0);
        IPool(pool).borrow(borrowAsset, borrowAmt, 2, 0, address(this));
    }
}

/// Test only: a keeper (its own address, so the guard sees distinct callers).
contract TestKeeper {
    function go(address to, uint256 value, bytes calldata data) external payable returns (bool ok, bytes memory r) {
        (ok, r) = to.call{value: value}(data);
    }
    receive() external payable {}
}

/// Test only: treasury + guard, a borrower that signed but never sent a transaction, two keepers. Keeper A buys the
/// current hour; keeper B submits the signed sign-up + protection first (refused while the borrower is inside the slot
/// band, accepted deeper), then keeper A if B was refused; the treasury puts its half of the fee to work on Aave; the
/// slot cannot be claimed before the hour ends; a stranger cannot withdraw the treasury; the same signatures cannot run twice.
contract GuardScenario3 {
    function run(address pool, address wnative, address borrowAsset, uint256 borrowAmt, address owner, address routerA, address routerB,
                 address borrower, bytes calldata multicallData) external payable returns (uint256[16] memory out) {
        SovTreasury t = new SovTreasury(owner, pool);                       // nonce 1
        AaveGuard3 g = new AaveGuard3(pool, address(t), routerA, routerB);  // nonce 2
        TestKeeper a = new TestKeeper();                                     // nonce 3
        TestKeeper b = new TestKeeper();                                     // nonce 4
        uint256 bidWei = 1e15;
        GuardBorrower3(borrower).setup{value: msg.value - bidWei}(pool, wnative, borrowAsset, borrowAmt);
        (out[0], out[1],,,, out[2]) = IPool(pool).getUserAccountData(borrower);
        (bool okBid,) = a.go{value: bidWei}(address(g), bidWei, abi.encodeWithSelector(AaveGuard3.bid.selector, g.epoch()));
        require(okBid, "bid");
        uint256 w0 = IERC20(borrowAsset).balanceOf(borrower);
        (bool okB,) = b.go(address(g), 0, multicallData);
        out[3] = okB ? 1 : 0;
        TestKeeper actor = b;
        if (!okB) {
            (bool okA, bytes memory r) = a.go(address(g), 0, multicallData);
            if (!okA) assembly { revert(add(r, 32), mload(r)) }
            actor = a;
        }
        (out[4], out[5],,,, out[6]) = IPool(pool).getUserAccountData(borrower);
        out[7] = IERC20(borrowAsset).balanceOf(address(actor));       // the acting keeper's half of the fee
        out[8] = IERC20(borrowAsset).balanceOf(address(t));           // the treasury's half
        out[9] = IERC20(borrowAsset).balanceOf(borrower) - w0;
        t.sweep(borrowAsset);
        out[10] = IERC20(Tok.aTokenOf(pool, borrowAsset)).balanceOf(address(t));   // now earning on Aave
        (bool okClaim,) = address(g).call(abi.encodeWithSelector(AaveGuard3.claim.selector, g.epoch()));
        out[11] = okClaim ? 1 : 0;
        out[12] = uint256(uint160(address(g)));
        (bool okReplay,) = a.go(address(g), 0, multicallData);
        out[13] = okReplay ? 1 : 0;
        (bool okSteal,) = address(t).call(abi.encodeWithSelector(SovTreasury.withdraw.selector, borrowAsset, type(uint256).max));
        out[14] = okSteal ? 1 : 0;
        out[15] = g.nonces(borrower);
    }
}
