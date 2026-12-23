// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./interfaces/IERC20.sol";
import "./interfaces/IWETH.sol";
import "./interfaces/ISwapRouter.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

interface IFunnelGame {
    function openSessionId() external view returns (uint256);
    function isRoundStarted(uint256 sessionId) external view returns (bool);
    function roundTickets(uint256 sessionId, address wallet) external view returns (uint256);
    function tokenPriceInUsd() external view returns (uint256);
}

interface IFunnelFactory {
    function curveOf(address token) external view returns (address);
}

interface IFunnelCurve {
    function currentPrice() external view returns (uint256);
    function graduated() external view returns (bool);
    function sell(uint256 tokenAmount, uint256 minEthOut) external returns (uint256 ethOut);
}

interface IFunnelGraduator {
    function poolKeyOf(address token) external view returns (PoolKey memory);
}

interface IFunnelPoolManager {
    function extsload(bytes32 slot) external view returns (bytes32);
}

interface IFunnelLaunchRouter {
    function sell(
        PoolKey calldata key,
        uint256 amountIn,
        uint256 minEthOut,
        address recipient
    ) external returns (uint256 ethOut);
}

interface IFunnelJackpotRouter {
    function injectJackpot(uint256 amount, bytes32 source) external returns (uint256);
}

/**
 * @title FunnelMarket
 * @notice The funnel now holds the launched coins themselves (deepseek §6.73.6).
 *
 * Coins enter through the 30 bps funnel slice of every launchpad trade, paid in
 * the launched coin and credited here (`creditCoin`). Ticket minters vote for
 * the coins they want liquidated: each ticket minted for a round is one vote,
 * cast for one coin, and each vote liquidates $0.25 of that coin (half of the
 * $0.50 ticket).
 *
 * Tickets minted while a round draws belong to the NEXT round (`openSessionId`),
 * and that round's vote closes when `RansomeGame.startRound` runs — before draw
 * 1. `settleRound` runs inside that same transaction, so the voted coins are
 * sold and the CASINO is in the pot before the round's draws start (RansomeGame
 * uses try/catch so a swap failure can never brick a start; `settleRound` can
 * be retried by anyone once the round has started drawing). For every voted
 * coin the contract sells the voted amount through the coin's own venue (the
 * curve before graduation, the v4 pool after), swaps the ETH to CASINO through
 * the WETH/CASINO pool, and injects the CASINO straight into the prize pot
 * through `JackpotRouter.injectJackpot`.
 */
contract FunnelMarket {
    address public owner;
    address public authority;
    address public game;
    address public factory;
    IERC20 public immutable raffle;
    IWETH public immutable weth;
    ISwapRouter public swapRouter;
    uint24 public poolFee;
    IFunnelJackpotRouter public jackpotRouter;
    IFunnelPoolManager public poolManager;
    IFunnelGraduator public graduator;
    IFunnelLaunchRouter public launchRouter;

    /// @notice USD price of ETH, 8 dp (keeper/owner maintained).
    uint256 public ethPriceInUsd;

    /// @notice Half of a $0.50 ticket = $0.25, 8 dp.
    uint256 public constant VOTE_USD = 25_000_000;
    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant SLIPPAGE_BPS = 500;

    /// @notice Launched coin balance held by the funnel.
    mapping(address token => uint256) public coinReserve;
    /// @notice sessionId => coin => votes cast this round.
    mapping(uint256 sessionId => mapping(address token => uint256)) public votes;
    /// @notice sessionId => wallet => votes already used.
    mapping(uint256 sessionId => mapping(address wallet => uint256)) public usedVotes;
    /// @notice sessionId => coins that received at least one vote (for settlement).
    mapping(uint256 sessionId => address[]) private _votedCoins;
    /// @notice sessionId => coin => already listed in _votedCoins.
    mapping(uint256 sessionId => mapping(address token => bool)) private _votedSeen;
    /// @notice sessionId => settlement already ran.
    mapping(uint256 sessionId => bool) public roundSettled;

    uint256 private _status;
    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;

    event CoinCredited(address indexed token, uint256 amount, bytes32 source, uint256 newReserve);
    event Voted(uint256 indexed sessionId, address indexed voter, address indexed token, uint256 count);
    event CoinLiquidated(
        uint256 indexed sessionId,
        address indexed token,
        uint256 voteCount,
        uint256 coinSold,
        uint256 ethOut,
        uint256 raffleOut
    );
    event CoinLiquidationFailed(uint256 indexed sessionId, address indexed token);
    event RoundSettled(uint256 indexed sessionId, uint256 raffleInjected);
    event EthPriceUpdated(uint256 newPrice);
    event AuthorityUpdated(address indexed newAuthority);
    event FactoryUpdated(address indexed factory);
    event OwnerUpdated(address indexed oldOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "FunnelMarket: not owner");
        _;
    }

    modifier onlyAuthority() {
        require(msg.sender == authority || msg.sender == owner, "FunnelMarket: not authority");
        _;
    }

    modifier nonReentrant() {
        require(_status != _ENTERED, "FunnelMarket: reentrant");
        _status = _ENTERED;
        _;
        _status = _NOT_ENTERED;
    }

    constructor(
        address _game,
        address _raffle,
        address _weth,
        address _swapRouter,
        uint24 _poolFee,
        address _jackpotRouter,
        address _poolManager,
        address _graduator,
        address _launchRouter
    ) {
        require(_game != address(0), "FunnelMarket: zero game");
        require(_raffle != address(0), "FunnelMarket: zero raffle");
        require(_weth != address(0), "FunnelMarket: zero weth");
        require(_swapRouter != address(0), "FunnelMarket: zero router");
        require(_poolFee > 0, "FunnelMarket: zero pool fee");
        require(_jackpotRouter != address(0), "FunnelMarket: zero jackpot router");
        require(_poolManager != address(0), "FunnelMarket: zero pool manager");
        require(_graduator != address(0), "FunnelMarket: zero graduator");
        require(_launchRouter != address(0), "FunnelMarket: zero launch router");

        owner = msg.sender;
        authority = msg.sender;
        game = _game;
        raffle = IERC20(_raffle);
        weth = IWETH(_weth);
        swapRouter = ISwapRouter(_swapRouter);
        poolFee = _poolFee;
        jackpotRouter = IFunnelJackpotRouter(_jackpotRouter);
        poolManager = IFunnelPoolManager(_poolManager);
        graduator = IFunnelGraduator(_graduator);
        launchRouter = IFunnelLaunchRouter(_launchRouter);
        _status = _NOT_ENTERED;
    }

    /* ---------------- Coin deposits ---------------- */

    /// @notice Credit launched coins into the funnel. Caller must approve first.
    /// @dev Permissionless on purpose: anyone may donate a coin to the funnel.
    function creditCoin(address token, uint256 amount, bytes32 source) external {
        require(token != address(0), "FunnelMarket: zero token");
        require(amount > 0, "FunnelMarket: zero amount");
        require(IERC20(token).transferFrom(msg.sender, address(this), amount), "FunnelMarket: transfer failed");
        coinReserve[token] += amount;
        emit CoinCredited(token, amount, source, coinReserve[token]);
    }

    /* ---------------- Voting ---------------- */

    /// @notice Cast `count` votes for `token` in the open round.
    /// @dev Each ticket minted for the open round is one vote; one coin per
    ///      vote. The open round is the waiting round, or the next round while
    ///      the current one draws.
    function vote(address token, uint256 count) external {
        require(count > 0, "FunnelMarket: zero votes");
        address curve = IFunnelFactory(factory).curveOf(token);
        require(curve != address(0), "FunnelMarket: not a coin");
        require(IFunnelCurve(curve).graduated(), "FunnelMarket: coin not graduated");

        uint256 session = IFunnelGame(game).openSessionId();
        require(!IFunnelGame(game).isRoundStarted(session), "FunnelMarket: round started");

        uint256 tickets = IFunnelGame(game).roundTickets(session, msg.sender);
        uint256 used = usedVotes[session][msg.sender];
        require(used + count <= tickets, "FunnelMarket: not enough tickets");

        usedVotes[session][msg.sender] = used + count;
        votes[session][token] += count;
        if (!_votedSeen[session][token]) {
            _votedSeen[session][token] = true;
            _votedCoins[session].push(token);
        }

        emit Voted(session, msg.sender, token, count);
    }

    /* ---------------- Views ---------------- */

    /// @notice Coins that received votes in a session.
    function votedCoins(uint256 sessionId) external view returns (address[] memory) {
        return _votedCoins[sessionId];
    }

    /// @notice ETH wei per whole coin token, scaled 1e18.
    function coinPriceEth(address token) public view returns (uint256) {
        address curve = IFunnelFactory(factory).curveOf(token);
        require(curve != address(0), "FunnelMarket: not a coin");

        if (!IFunnelCurve(curve).graduated()) {
            return IFunnelCurve(curve).currentPrice();
        }

        // Graduated: current v4 pool price from PoolManager slot0.
        PoolKey memory key = IFunnelGraduator(graduator).poolKeyOf(token);
        bytes32 poolId = keccak256(abi.encode(key));
        bytes32 stateSlot = keccak256(abi.encodePacked(poolId, bytes32(uint256(6))));
        bytes32 data = IFunnelPoolManager(poolManager).extsload(stateSlot);
        uint160 sqrtP = uint160(uint256(data) & ((1 << 160) - 1));
        require(sqrtP > 0, "FunnelMarket: no pool price");
        uint256 step = FullMath.mulDiv(1 << 192, 1e18, uint256(sqrtP));
        return step / uint256(sqrtP);
    }

    /// @notice Coin amount (token wei) worth $0.25 per vote, capped by the funnel balance.
    function coinsToSell(address token, uint256 voteCount) public view returns (uint256) {
        if (voteCount == 0) return 0;
        require(ethPriceInUsd > 0, "FunnelMarket: no ETH price");
        uint256 p = coinPriceEth(token);
        require(p > 0, "FunnelMarket: zero coin price");
        uint256 usdPerToken8dp = (p * ethPriceInUsd) / 1e18;
        require(usdPerToken8dp > 0, "FunnelMarket: coin price too small");
        uint256 target = (voteCount * VOTE_USD * 1e18) / usdPerToken8dp;
        uint256 held = coinReserve[token];
        return target < held ? target : held;
    }

    /// @notice What the round's settlement will liquidate for a coin right now.
    function quoteLiquidation(uint256 sessionId, address token)
        external
        view
        returns (uint256 voteCount, uint256 coinAmount)
    {
        voteCount = votes[sessionId][token];
        coinAmount = coinsToSell(token, voteCount);
    }

    /* ---------------- Settlement ---------------- */

    /// @notice Close the round's vote and swap the voted coins into CASINO for the prize pot.
    /// @dev Called by the game at `startRound` (before draw 1). Settlement must
    ///      finish there so the pot is final before draw 1; no retry after draw.
    function settleRound(uint256 sessionId) external nonReentrant {
        require(!roundSettled[sessionId], "FunnelMarket: settled");
        require(msg.sender == game, "FunnelMarket: game only");
        roundSettled[sessionId] = true;

        address[] storage coins = _votedCoins[sessionId];
        uint256 totalRaffle;
        for (uint256 i = 0; i < coins.length; i++) {
            address token = coins[i];
            uint256 v = votes[sessionId][token];
            if (v == 0) continue;
            uint256 amount = coinsToSell(token, v);
            if (amount == 0) continue;
            try this.liquidateCoin(sessionId, token, amount) returns (uint256 raffleOut) {
                totalRaffle += raffleOut;
            } catch {
                emit CoinLiquidationFailed(sessionId, token);
            }
        }

        emit RoundSettled(sessionId, totalRaffle);
    }

    /// @notice Liquidate one voted coin amount: sell coin -> ETH -> CASINO -> prize pot.
    /// @dev Self-call only so a single bad coin cannot revert the whole settlement.
    function liquidateCoin(uint256 sessionId, address token, uint256 amount) external returns (uint256 raffleOut) {
        require(msg.sender == address(this), "FunnelMarket: self only");
        require(amount > 0 && amount <= coinReserve[token], "FunnelMarket: bad amount");

        coinReserve[token] -= amount;

        uint256 ethOut = _sellCoin(token, amount);
        require(ethOut > 0, "FunnelMarket: zero ETH out");

        weth.deposit{value: ethOut}();
        require(weth.approve(address(swapRouter), 0), "FunnelMarket: approve reset");
        require(weth.approve(address(swapRouter), ethOut), "FunnelMarket: approve failed");

        raffleOut = swapRouter.exactInputSingle(
            ISwapRouter.ExactInputSingleParams({
                tokenIn: address(weth),
                tokenOut: address(raffle),
                fee: poolFee,
                recipient: address(this),
                amountIn: ethOut,
                amountOutMinimum: _minRaffleOut(ethOut),
                sqrtPriceLimitX96: 0
            })
        );
        require(raffleOut > 0, "FunnelMarket: zero CASINO out");

        require(raffle.approve(address(jackpotRouter), 0), "FunnelMarket: approve reset");
        require(raffle.approve(address(jackpotRouter), raffleOut), "FunnelMarket: approve failed");
        jackpotRouter.injectJackpot(raffleOut, bytes32("vote"));

        emit CoinLiquidated(sessionId, token, votes[sessionId][token], amount, ethOut, raffleOut);
    }

    function _sellCoin(address token, uint256 amount) internal returns (uint256 ethOut) {
        address curve = IFunnelFactory(factory).curveOf(token);
        require(curve != address(0), "FunnelMarket: not a coin");

        uint256 p = coinPriceEth(token);
        uint256 expected = (amount * p) / 1e18;
        uint256 minEth = (expected * (BPS_DENOMINATOR - SLIPPAGE_BPS)) / BPS_DENOMINATOR;

        if (!IFunnelCurve(curve).graduated()) {
            require(IERC20(token).approve(curve, 0), "FunnelMarket: approve reset");
            require(IERC20(token).approve(curve, amount), "FunnelMarket: approve failed");
            ethOut = IFunnelCurve(curve).sell(amount, minEth);
        } else {
            PoolKey memory key = IFunnelGraduator(graduator).poolKeyOf(token);
            require(IERC20(token).approve(address(launchRouter), 0), "FunnelMarket: approve reset");
            require(IERC20(token).approve(address(launchRouter), amount), "FunnelMarket: approve failed");
            ethOut = IFunnelLaunchRouter(launchRouter).sell(key, amount, minEth, address(this));
        }
        require(ethOut > 0, "FunnelMarket: zero ETH out");
    }

    function _minRaffleOut(uint256 ethOut) internal view returns (uint256) {
        uint256 tokenPrice = IFunnelGame(game).tokenPriceInUsd();
        require(tokenPrice > 0, "FunnelMarket: no CASINO price");
        uint256 expected = (ethOut * ethPriceInUsd) / tokenPrice;
        return (expected * (BPS_DENOMINATOR - SLIPPAGE_BPS)) / BPS_DENOMINATOR;
    }

    /* ---------------- Admin ---------------- */

    function setFactory(address _factory) external onlyOwner {
        require(_factory != address(0), "FunnelMarket: zero factory");
        factory = _factory;
        emit FactoryUpdated(_factory);
    }

    function setEthPriceInUsd(uint256 _price8dp) external onlyAuthority {
        require(_price8dp > 0, "FunnelMarket: zero price");
        ethPriceInUsd = _price8dp;
        emit EthPriceUpdated(_price8dp);
    }

    function setAuthority(address _authority) external onlyOwner {
        require(_authority != address(0), "FunnelMarket: zero authority");
        authority = _authority;
        emit AuthorityUpdated(_authority);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "FunnelMarket: zero owner");
        emit OwnerUpdated(owner, newOwner);
        owner = newOwner;
    }

    receive() external payable {}
}
