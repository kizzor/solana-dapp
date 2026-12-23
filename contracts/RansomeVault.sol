// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./interfaces/IERC20.sol";

interface IStakingVaultNotifier {
    function notifyRewardAmount(uint256 amount) external;
}

/**
 * @title RansomeVault
 * @notice Holds the accumulated X token prize pool and the 1% treasury reserve.
 * 100% of mint auto-swaps land here and go to the prize pool.
 * The 1% treasury fee is NOT taken at mint. It is charged once at the start
 * of every round (see `chargeRoundFee`), on the funds sourced for that round.
 */
contract RansomeVault {
    IERC20 public immutable xToken;
    address public owner;
    address public gameContract;
    address public treasuryWallet;
    /// @dev The JackpotRouter — the only address allowed to use the skim-free
    ///      jackpot door. Separate from gameContract on purpose: the 1% treasury
    ///      fee is charged once per round at `startRound`, never on an inflow.
    address public jackpotRouter;
    /// @dev XLockVault — accrues staking yield from non-fuel fee inflows.
    address public stakingVault;
    uint256 public prizePoolReserve;
    uint256 public treasuryReserve;
    /// @dev Trapped fee/staking storage (launchpad fees + staking rewards).
    ///      Released in one place, driven by the game itself — there is no
    ///      keeper: at round start the game calls `releaseFunnelAll` and the
    ///      whole reserve moves into prizePoolReserve before draw 1, so the
    ///      round's pot is fixed.
    uint256 public funnelReserve;
    /// @dev Mints for the next round (tickets bought while the current round
    ///      draws). Held out of prizePoolReserve until `releasePending` at the
    ///      next round's start, so the drawing round's pot stays final.
    uint256 public pendingPrizeReserve;
    uint256 public totalXPrizeAccumulated;
    uint256 public totalXPrizeClaimed;
    uint256 public totalTreasuryClaimed;

    /// @dev Treasury fee, in bps. Charged once at round start on the funds
    ///      sourced for that round.
    uint256 public constant PROTOCOL_FEE_BPS = 100; // 1%
    uint256 public constant BPS_DENOMINATOR = 10000;

    // Mutex
    uint256 private _status;
    uint256 private constant _NOT_ENTERED = 1;
    uint256 private constant _ENTERED = 2;

    event PrizeDeposited(address indexed depositor, uint256 totalX, uint256 prizeShare, uint256 treasuryShare);
    event PendingPrizeDeposited(address indexed depositor, uint256 totalX, uint256 prizeShare, uint256 treasuryShare);
    event PendingReleased(uint256 amount, uint256 newPrizeReserve);
    event PrizeClaimed(address indexed winner, uint256 indexed sessionId, uint256 xAmount);
    event TreasuryClaimed(address indexed recipient, uint256 xAmount);
    event GameContractUpdated(address indexed newGameContract);
    event TreasuryWalletUpdated(address indexed newTreasuryWallet);
    event JackpotRouterUpdated(address indexed newJackpotRouter);
    event JackpotCredited(address indexed router, uint256 amount, uint256 newPrizeReserve);
    event FunnelCredited(address indexed router, bytes32 source, uint256 amount, uint256 newFunnelReserve);
    event FunnelReleased(uint256 amount, uint256 newFunnelReserve, uint256 newPrizeReserve);
    event StakingVaultUpdated(address indexed stakingVault);
    event StakingRewardPaid(address indexed user, uint256 amount, uint256 newPrizeReserve);
    event PrizeForfeited(address indexed game, uint256 amount, uint256 newPrizeReserve, uint256 newTreasuryReserve);
    event RoundFeeCharged(uint256 indexed sessionId, uint256 amount, uint256 newPrizeReserve, uint256 newTreasuryReserve);
    event OwnershipTransferred(address indexed oldOwner, address indexed newOwner);

    modifier onlyOwner() {
        require(msg.sender == owner, "RansomeVault: not owner");
        _;
    }

    modifier onlyGame() {
        require(msg.sender == gameContract, "RansomeVault: not game contract");
        _;
    }

    modifier onlyJackpotRouter() {
        require(jackpotRouter != address(0) && msg.sender == jackpotRouter, "RansomeVault: not jackpot router");
        _;
    }

    modifier nonReentrant() {
        require(_status != _ENTERED, "RansomeVault: reentrant call");
        _status = _ENTERED;
        _;
        _status = _NOT_ENTERED;
    }

    constructor(address _xToken, address _treasuryWallet) {
        require(_xToken != address(0), "RansomeVault: zero X token address");
        require(_treasuryWallet != address(0), "RansomeVault: zero treasury address");
        xToken = IERC20(_xToken);
        treasuryWallet = _treasuryWallet;
        owner = msg.sender;
        _status = _NOT_ENTERED;
    }

    /**
     * @notice Receives 100% of swapped X tokens from console mints.
     * All of it goes to the prize pool. No treasury fee is taken at mint;
     * the fee is charged once at round start in `chargeRoundFee`.
     */
    function depositPrize(uint256 totalXAmount) external onlyGame {
        require(totalXAmount > 0, "RansomeVault: zero deposit");

        prizePoolReserve += totalXAmount;
        totalXPrizeAccumulated += totalXAmount;

        emit PrizeDeposited(msg.sender, totalXAmount, totalXAmount, 0);
    }

    /**
     * @notice Receives X tokens bought for the NEXT round while the current one
     *         draws. All of it waits in `pendingPrizeReserve` until the next
     *         round starts. No treasury fee is taken here.
     */
    function depositPending(uint256 totalXAmount) external onlyGame {
        require(totalXAmount > 0, "RansomeVault: zero deposit");

        pendingPrizeReserve += totalXAmount;
        totalXPrizeAccumulated += totalXAmount;

        emit PendingPrizeDeposited(msg.sender, totalXAmount, totalXAmount, 0);
    }

    /**
     * @notice Round start — takes the 1% treasury fee from the prize reserve.
     * @dev Called by the game once per round in `startRound` (before draw 1),
     *      after the funnel and pending mints are released and the vote is
     *      settled. The game passes 1% of the funds sourced for this round.
     *      The tokens stay in this contract; only the accounting moves.
     */
    function chargeRoundFee(uint256 sessionId, uint256 amount) external onlyGame nonReentrant {
        if (amount == 0) return;
        require(prizePoolReserve >= amount, "RansomeVault: fee exceeds prize reserve");

        prizePoolReserve -= amount;
        treasuryReserve += amount;

        emit RoundFeeCharged(sessionId, amount, prizePoolReserve, treasuryReserve);
    }

    /**
     * @notice Round start — moves the mints held for this round into the pot.
     * @dev Called by the game in `startRound`, before draw 1. Never reverts on
     *      zero: it simply releases 0.
     */
    function releasePending() external onlyGame nonReentrant returns (uint256 released) {
        released = pendingPrizeReserve;
        if (released == 0) return 0;

        pendingPrizeReserve = 0;
        prizePoolReserve += released;
        emit PendingReleased(released, prizePoolReserve);
    }

    /**
     * @notice Skim-free jackpot door — 100% of `amount` becomes prize reserve.
     * @dev Unlike depositPrize, this takes NO treasury cut. The tokens must already
     *      be in the vault (JackpotRouter transfers them here before calling).
     *      This keeps the public claim exact: "30 of every 100 bps of the platform
     *      fee funds the jackpot" — not 30 minus 1%.
     * @param amount RAFFLE amount already transferred in.
     * @return newReserve prizePoolReserve after crediting.
     */
    function creditJackpot(uint256 amount, bytes32 source) external onlyJackpotRouter nonReentrant returns (uint256 newReserve) {
        require(amount > 0, "RansomeVault: zero jackpot");
        prizePoolReserve += amount;
        totalXPrizeAccumulated += amount;
        newReserve = prizePoolReserve;
        emit JackpotCredited(msg.sender, amount, newReserve);

        // Staking yield is funded by real fee inflows (swap slice, perps bridge/builder),
        // NOT by the 10% lock fuel (source == "lock"), which stays jackpot-only.
        if (stakingVault != address(0) && source != bytes32("lock")) {
            try IStakingVaultNotifier(stakingVault).notifyRewardAmount(amount) {} catch {}
        }
    }

    /**
     * @notice Skim-free funnel door — 100% of `amount` lands in funnelReserve.
     * @dev Launchpad trading fees (30 bps) are trapped here instead of the live
     *      pot and released later via releaseFunnelAll(). No staking notify: the
     *      reward is delayed with the release. Tokens must already be in the vault.
     */
    function creditFunnel(uint256 amount, bytes32 source) external onlyJackpotRouter nonReentrant returns (uint256 newReserve) {
        require(amount > 0, "RansomeVault: zero funnel");
        funnelReserve += amount;
        totalXPrizeAccumulated += amount;
        newReserve = funnelReserve;
        emit FunnelCredited(msg.sender, source, amount, newReserve);
    }

    /**
     * @notice Round start — moves the whole funnel reserve into the prize pot.
     * @dev Called by the game once per round in `startRound` (before draw 1).
     *      Never reverts on an empty funnel: it simply releases 0.
     * @return released X tokens moved from funnelReserve into prizePoolReserve.
     */
    function releaseFunnelAll() external onlyGame nonReentrant returns (uint256 released) {
        released = funnelReserve;
        if (released == 0) return 0;

        funnelReserve = 0;
        prizePoolReserve += released;
        emit FunnelReleased(released, 0, prizePoolReserve);
    }

    /// @notice Pays an accrued staking yield out of the prize reserve.
    /// @dev Only the staking vault (XLockVault) may call this.
    function claimStakingReward(address user, uint256 amount) external nonReentrant returns (uint256 newReserve) {
        require(msg.sender == stakingVault && stakingVault != address(0), "RansomeVault: not staking vault");
        require(user != address(0), "RansomeVault: zero user");
        require(amount > 0, "RansomeVault: zero reward");
        require(prizePoolReserve >= amount, "RansomeVault: insufficient prize reserve");
        require(xToken.balanceOf(address(this)) >= amount, "RansomeVault: insufficient X balance");

        prizePoolReserve -= amount;
        newReserve = prizePoolReserve;
        require(xToken.transfer(user, amount), "RansomeVault: reward transfer failed");
        emit StakingRewardPaid(user, amount, newReserve);
    }

    /**
     * @notice Moves prize money that nobody claimed into the treasury reserve.
     * @dev The tokens stay in this contract; only the accounting moves. Used by
     *      the game for the two forfeiture rules (unclaimed at the next draw,
     *      and the round-end leftover). Since the money is already here, this
     *      can never fail for lack of balance.
     */
    function forfeitToTreasury(uint256 amount) external onlyGame nonReentrant {
        require(amount > 0, "RansomeVault: zero forfeiture");
        require(prizePoolReserve >= amount, "RansomeVault: forfeiture exceeds prize reserve");

        prizePoolReserve -= amount;
        treasuryReserve += amount;

        emit PrizeForfeited(msg.sender, amount, prizePoolReserve, treasuryReserve);
    }

    /**
     * @notice Releases X tokens directly to a verified winner.
     */
    function distributePrize(
        address winner,
        uint256 sessionId,
        uint256 xAmount
    ) external onlyGame nonReentrant {
        require(winner != address(0), "RansomeVault: invalid winner");
        require(xAmount > 0, "RansomeVault: zero prize");
        require(prizePoolReserve >= xAmount, "RansomeVault: insufficient prize reserve");
        require(xToken.balanceOf(address(this)) >= xAmount, "RansomeVault: insufficient X balance");

        prizePoolReserve -= xAmount;
        totalXPrizeClaimed += xAmount;
        require(xToken.transfer(winner, xAmount), "RansomeVault: transfer failed");

        emit PrizeClaimed(winner, sessionId, xAmount);
    }

    /**
     * @notice Admin function to withdraw the accumulated treasury reserve.
     */
    function claimTreasuryReserve(address recipient) external onlyOwner nonReentrant {
        address target = recipient != address(0) ? recipient : treasuryWallet;
        uint256 amountToClaim = treasuryReserve;
        require(amountToClaim > 0, "RansomeVault: no treasury reserve to claim");
        require(xToken.balanceOf(address(this)) >= amountToClaim, "RansomeVault: insufficient X balance");

        treasuryReserve = 0;
        totalTreasuryClaimed += amountToClaim;
        require(xToken.transfer(target, amountToClaim), "RansomeVault: treasury transfer failed");

        emit TreasuryClaimed(target, amountToClaim);
    }

    function getVaultBalance() external view returns (uint256) {
        return xToken.balanceOf(address(this));
    }

    /* ---------------- Admin Functions ---------------- */

    function setGameContract(address _gameContract) external onlyOwner {
        require(_gameContract != address(0), "RansomeVault: zero address");
        gameContract = _gameContract;
        emit GameContractUpdated(_gameContract);
    }

    function setJackpotRouter(address _jackpotRouter) external onlyOwner {
        require(_jackpotRouter != address(0), "RansomeVault: zero address");
        jackpotRouter = _jackpotRouter;
        emit JackpotRouterUpdated(_jackpotRouter);
    }

    function setStakingVault(address _stakingVault) external onlyOwner {
        require(_stakingVault != address(0), "RansomeVault: zero address");
        stakingVault = _stakingVault;
        emit StakingVaultUpdated(_stakingVault);
    }

    function setTreasuryWallet(address _treasuryWallet) external onlyOwner {
        require(_treasuryWallet != address(0), "RansomeVault: zero address");
        treasuryWallet = _treasuryWallet;
        emit TreasuryWalletUpdated(_treasuryWallet);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "RansomeVault: zero address");
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function rescueTokens(address token, uint256 amount) external onlyOwner {
        require(token != address(xToken), "RansomeVault: cannot rescue prize token");
        require(IERC20(token).transfer(owner, amount), "RansomeVault: rescue failed");
    }

    /// @dev No rail sends native value today; kept so a stray transfer cannot
    ///      brick a caller.
    receive() external payable {}
}
