// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;
// agent-19 (23 Dec 2026): fork drill for executor/FlashExecutor.sol: flash loan + liquidationCall + DEX sale + profit gate.
//
// RUN AGAINST A REAL CHAIN FORK (needs an RPC; nothing is broadcast, everything happens inside the forge process):
//   DRILL=1 DRILL_POOL=<aave v3 pool> DRILL_BORROWER=<user with variable debt> DRILL_COLLATERAL=<token> DRILL_DEBT=<token> \
//   DRILL_UNIPOOL=<uniswap v3 pool collateral/debt> DRILL_COVER=<debt units, about half of the debt> \
//   forge test --fork-url $RPC --match-test test_fork_drill -vv
// Take every address from the protocols' official docs and record the source next to the output.
// Without DRILL=1 the fork test is SKIPPED; test_drill_logic_on_mocks runs the same drill() offline.
//
// HONEST LIMIT: the liquidation is FORCED by mocking the oracle price of the collateral while the DEX keeps its real price,
// so the profit figure is inflated and means nothing. The drill proves MECHANICS (the path executes on the real pool, the
// gate reverts, an outsider cannot trigger the callback, no approvals remain), never economics.
import {FlashExecutor} from "../executor/FlashExecutor.sol";

interface IVmDrill {
    function envOr(string calldata, bool) external returns (bool);
    function envAddress(string calldata) external returns (address);
    function envUint(string calldata) external returns (uint256);
    function skip(bool) external;
    function mockCall(address, bytes calldata, bytes calldata) external;
}
interface IAavePool {
    function ADDRESSES_PROVIDER() external view returns (address);
    function getUserAccountData(address) external view returns (uint256, uint256, uint256, uint256, uint256, uint256);
    function flashLoanSimple(address, address, uint256, bytes calldata, uint16) external;
}
interface IAaveProvider { function getPriceOracle() external view returns (address); }
interface IAaveOracle { function getAssetPrice(address) external view returns (uint256); }
interface IToken {
    function balanceOf(address) external view returns (uint256);
    function allowance(address, address) external view returns (uint256);
}
interface IUniV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(address, bool, int256, uint160, bytes calldata) external returns (int256, int256);
}

/// Sells exactly what the executor approved (the seized collateral) into one Uniswap v3 pool, proceeds to the executor.
contract UniV3Adapter {
    uint160 constant MIN_SQRT_RATIO = 4295128739;                                           // v3-core TickMath
    uint160 constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;    // v3-core TickMath
    address public immutable uni;
    address public immutable tokenIn;
    constructor(address _uni, address _tokenIn) { uni = _uni; tokenIn = _tokenIn; }

    function sell() external {
        uint256 amt = IToken(tokenIn).allowance(msg.sender, address(this));
        require(amt > 0, "nothing approved");
        _send(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amt));
        bool zeroForOne = IUniV3Pool(uni).token0() == tokenIn;
        require(zeroForOne || IUniV3Pool(uni).token1() == tokenIn, "pool does not hold the collateral");
        IUniV3Pool(uni).swap(msg.sender, zeroForOne, int256(amt), zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, "");
        require(IToken(tokenIn).balanceOf(address(this)) == 0, "pool could not absorb the whole amount");
    }

    function uniswapV3SwapCallback(int256 d0, int256 d1, bytes calldata) external {
        require(msg.sender == uni, "not the pool");
        _send(abi.encodeWithSelector(0xa9059cbb, uni, uint256(d0 > 0 ? d0 : d1)));
    }

    function _send(bytes memory data) private {
        (bool ok, bytes memory r) = tokenIn.call(data);
        require(ok && (r.length == 0 || abi.decode(r, (bool))), "token");
    }
}

abstract contract DrillBase {
    IVmDrill constant vmd = IVmDrill(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    struct Cfg { address pool; address borrower; address collateral; address debt; address uniPool; uint256 cover; }

    function _hf(Cfg memory c) internal view returns (uint256 hf) { (,,,,, hf) = IAavePool(c.pool).getUserAccountData(c.borrower); }

    function drill(Cfg memory c) internal returns (uint256 profit) {
        address oracle = IAaveProvider(IAavePool(c.pool).ADDRESSES_PROVIDER()).getPriceOracle();
        uint256 price = IAaveOracle(oracle).getAssetPrice(c.collateral);
        for (uint256 i = 0; i < 80 && _hf(c) >= 1e18; i++) {
            price = price * 99 / 100;
            vmd.mockCall(oracle, abi.encodeWithSelector(IAaveOracle.getAssetPrice.selector, c.collateral), abi.encode(price));
        }
        require(_hf(c) < 1e18, "drill: cannot push the borrower below HF 1 with this collateral");

        UniV3Adapter adapter = new UniV3Adapter(c.uniPool, c.collateral);
        FlashExecutor ex = new FlashExecutor(c.pool, address(adapter), address(adapter));
        bytes memory sell = abi.encodeCall(UniV3Adapter.sell, ());

        // 1) the profit gate: everything runs (flash, liquidation, sale) and ONLY the gate stops it
        try ex.hunt(c.collateral, c.debt, c.borrower, c.cover, type(uint128).max, address(adapter), sell) {
            revert("drill: gate did not hold");
        } catch (bytes memory why) { require(bytes4(why) == FlashExecutor.Slippage.selector, "drill: failed before the gate"); }
        require(IToken(c.debt).balanceOf(address(ex)) == 0 && IToken(c.collateral).balanceOf(address(ex)) == 0, "drill: failed hunt left funds");

        // 2) an outsider asks the REAL pool to call the executor back: must be refused
        bytes memory params = abi.encode(c.collateral, c.debt, c.borrower, c.cover, uint256(0), address(adapter), sell);
        try IAavePool(c.pool).flashLoanSimple(address(ex), c.debt, c.cover, params, 0) {
            revert("drill: outsider triggered the callback");
        } catch (bytes memory why) { require(bytes4(why) == FlashExecutor.Untrusted.selector, "drill: wrong refusal"); }

        // 3) the real hunt
        ex.hunt(c.collateral, c.debt, c.borrower, c.cover, 1, address(adapter), sell);
        profit = IToken(c.debt).balanceOf(address(ex));
        require(profit >= 1, "drill: no profit left in the executor");
        require(IToken(c.collateral).balanceOf(address(ex)) == 0, "drill: collateral left behind");
        require(IToken(c.collateral).allowance(address(ex), address(adapter)) == 0, "drill: router approval left");
        require(IToken(c.debt).allowance(address(ex), c.pool) == 0, "drill: pool approval left");
    }
}

contract ExecutorForkDrillTest is DrillBase {
    event log_named_uint(string key, uint256 val);
    function test_fork_drill() public {
        if (!vmd.envOr("DRILL", false)) { vmd.skip(true); return; }
        uint256 profit = drill(Cfg(vmd.envAddress("DRILL_POOL"), vmd.envAddress("DRILL_BORROWER"), vmd.envAddress("DRILL_COLLATERAL"),
            vmd.envAddress("DRILL_DEBT"), vmd.envAddress("DRILL_UNIPOOL"), vmd.envUint("DRILL_COVER")));
        emit log_named_uint("profit (debt units, INFLATED by the forced price; mechanics only)", profit);
    }
}

// ------------------------------------------------------------------ offline self-test of the drill itself
contract DToken {
    mapping(address => uint256) public balanceOf; mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) { allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true; }
}
contract DOracle { mapping(address => uint256) public p; function set(address a, uint256 v) external { p[a] = v; } function getAssetPrice(address a) external view returns (uint256) { return p[a]; } }
contract DAave {   // collateral and debt both 18 decimals, liquidation threshold 80%, bonus 5%, flash premium 0.05%
    DOracle public oracle; DToken public coll; DToken public debt; address public user; uint256 public collAmt; uint256 public debtAmt;
    constructor(DOracle o, DToken c, DToken d, address u, uint256 ca, uint256 da) { oracle = o; coll = c; debt = d; user = u; collAmt = ca; debtAmt = da; }
    function ADDRESSES_PROVIDER() external view returns (address) { return address(this); }
    function getPriceOracle() external view returns (address) { return address(oracle); }
    function _hf() internal view returns (uint256) { return collAmt * oracle.getAssetPrice(address(coll)) * 8000 / 10000 * 1e18 / (debtAmt * oracle.getAssetPrice(address(debt))); }
    function getUserAccountData(address) external view returns (uint256, uint256, uint256, uint256, uint256, uint256) { return (0, 0, 0, 0, 0, _hf()); }
    function flashLoanSimple(address r, address asset, uint256 amount, bytes calldata params, uint16) external {
        uint256 prem = amount * 5 / 10000; DToken(asset).mint(r, amount);
        FlashExecutor(r).executeOperation(asset, amount, prem, msg.sender, params);
        DToken(asset).transferFrom(r, address(this), amount + prem);
    }
    function liquidationCall(address, address, address, uint256 cover, bool) external {
        require(_hf() < 1e18, "healthy");
        uint256 pull = cover < debtAmt ? cover : debtAmt; debt.transferFrom(msg.sender, address(this), pull); debtAmt -= pull;
        uint256 seized = pull * oracle.getAssetPrice(address(debt)) / oracle.getAssetPrice(address(coll)) * 10500 / 10000; collAmt -= seized; coll.mint(msg.sender, seized);
    }
}
contract DUni {    // sells token0 (collateral) for token1 at the MARKET price, which does not move with the mocked oracle
    address public token0; address public token1; uint256 public price;
    constructor(address t0, address t1, uint256 p) { token0 = t0; token1 = t1; price = p; }
    function swap(address to, bool zeroForOne, int256 amtIn, uint160, bytes calldata data) external returns (int256, int256) {
        require(zeroForOne, "one direction only");
        uint256 out = uint256(amtIn) * price / 1e8; DToken(token1).mint(to, out);
        uint256 before = DToken(token0).balanceOf(address(this));
        UniV3Adapter(msg.sender).uniswapV3SwapCallback(amtIn, -int256(out), data);
        require(DToken(token0).balanceOf(address(this)) == before + uint256(amtIn), "not paid");
        return (amtIn, -int256(out));
    }
}

contract ExecutorDrillSelfTest is DrillBase {
    function test_drill_logic_on_mocks() public {
        DToken c = new DToken(); DToken d = new DToken(); DOracle o = new DOracle();
        o.set(address(c), 2000e8); o.set(address(d), 1e8);
        DAave aave = new DAave(o, c, d, address(0xB0B), 1e18, 1200e18);      // 1 coll ($2000) backing $1200: HF 1.33
        DUni uni = new DUni(address(c), address(d), 2000e8);
        uint256 profit = drill(Cfg(address(aave), address(0xB0B), address(c), address(d), address(uni), 600e18));
        require(profit > 0, "profit");
    }
}
