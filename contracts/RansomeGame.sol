// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./interfaces/IERC20.sol";
import "./interfaces/ISwapRouter.sol";
import "./GridLib.sol";
import "./XLockVault.sol";
import "./RansomeVault.sol";

interface IFunnelSettle {
    function settleRound(uint256 sessionId) external;
}

/**
 * @title RansomeGame
 * @notice Hacking Game Engine on Robinhood Chain (Arbitrum Orbit L2).
 * Strictly accepts USDG, USDT, USDC and X. A ticket is $0.50 USD, flat, in
 * every rail — there is no discount tier any more (dropped 2026-12-02).
 * Mints swap 100% of proceeds into X tokens directly into RansomeVault. The
 * vault takes no fee at mint: the 1% treasury fee is charged once at the
 * start of every round (`startRound`).
 *
 * There is no ETH rail and there will not be one until it is built properly:
 * a USD ticket paid in ETH needs a WETH wrap plus a router that supports
 * `multicall`/`refundETH`, and the only ETH price the contract could use is
 * one the authority sets — the single manipulable price input in the whole
 * economy. Paying in a token priced in the same unit as the ticket keeps the
 * $0.50 exact with no oracle in the path.
 */
contract RansomeGame {
    IERC20 public immutable xToken;
    IERC20 public immutable usdgToken;
    /// @dev Optional rails. On Robinhood Chain only USDG is canonical today, so
    ///      these may be zero at construction and filled in later by `setStablecoins`
    ///      — requiring them up front would have blocked the whole deploy on two
    ///      addresses nobody uses yet. A zero rail is simply not accepted at mint.
    IERC20 public usdtToken;
    IERC20 public usdcToken;

    /// @dev The lock vault still fuels the jackpot and pays yield, but it no
    ///      longer prices a ticket: every mint is the same $0.50.
    XLockVault public immutable lockVault;
    RansomeVault public immutable gameVault;
    ISwapRouter public swapRouter;

    address public owner;
    address public authority;

    // ─── USD-DENOMINATED TICKET PRICING (2026-11-01) ──────────────────────
    // A ticket costs a fixed $0.50 USD in ANY rail, for every wallet. The token
    // rail converts that USD figure using `tokenPriceInUsd`, which the authority
    // keeps in step with the market.
    //
    // The old $0.25 price for wallets holding 1,000 locked tokens is GONE (user
    // decision, 2026-12-02): one price, one entry cost, no eligibility read in
    // the mint path. Do not reintroduce a second price without re-pricing both
    // the stablecoin and token constants together.
    //
    // Previously this was a hardcoded "50 tokens". On a freshly launched coin
    // that is worth cents, so tickets were effectively free and — because there
    // was no setter — the only fix was redeploying the game and losing every
    // registered ticket and pending claim. Do not reintroduce a token-count price.
    uint256 public constant TICKET_PRICE_USD = 50_000_000; // $0.50, 8 dp
    /// @dev 6-dp mirror of TICKET_PRICE_USD for the stablecoin rails.
    uint256 public stablecoinTicketPrice = 500_000; // $0.50 (6 decimals)

    /// @notice USD price of the prize token, 8 decimals (e.g. $0.02 -> 2_000_000).
    /// @dev MUST be set before the token rail can mint; 0 makes ticketTokens revert.
    uint256 public tokenPriceInUsd;

    uint24 public dexPoolFee = 10000; // 1% for Pons pools

    /// @notice WETH — the routing hub. Pons launches pair ONLY against WETH, so a
    ///         stablecoin has no direct X pool and must be paid through here.
    /// @dev Zero means "single hop only"; deploy-live sets it to the Pons WETH.
    address public weth;

    /// @notice Fee tier of the stable -> WETH hop (USDG/WETH is 100 = 0.01 % on
    ///         Robinhood Chain, and the deepest of the four deployed tiers).
    uint24 public stableHopFee = 100;

    uint8 public constant MAX_DRAWS = 59;

    /// @notice Seconds a new round waits for mints and votes before its draws
    ///         start. The keeper starts it; the contract does not enforce it.
    uint256 public constant ROUND_WAIT_SECONDS = 60;

    // ─── TIER BUCKETS (2026-11-04, §6.17.6f) ──────────────────────────────
    // These are BUCKETS of the round pot, NOT per-winner awards. A bucket is
    // divided equally among every grid that lands on that tier at the draw
    // that completed it, and an unclaimed cut goes BACK INTO THE POT when the
    // NEXT number is drawn — it is not paid to treasury and it is not lost
    // (changed 2026-11-04; the old rule was "forfeit to treasury").
    //
    // Sum = 9,900 bps (99%). The other 1% simply stays in the reserve until a
    // later bucket or a later round wins it. Never let this sum exceed 10,000 —
    // it is the solvency guard that makes it impossible for one draw to reserve
    // more than the pot holds.
    uint256 public constant BPS_DENOMINATOR = 10_000;

    struct Session {
        uint256 id;
        uint8 drawCount;
        bool active;
        bool settled;
        /// @dev True once the round's draws have started (the pot is final).
        bool drawing;
        /// @dev When the round was created (start of its waiting phase).
        uint256 createdAt;
        /// @dev When draw 1 became possible (set by `startRound`).
        uint256 startedAt;
        /// @dev The final pot the round plays for (set by `startRound`).
        uint256 potAtStart;
        /// @dev Outstanding (reserved, still unpaid) allocations on this round.
        uint256 allocated;
        uint8[MAX_DRAWS] drawnNumbers;
        mapping(uint8 => bool) isDrawn;
    }

    uint256 public currentSessionId;
    mapping(uint256 => Session) internal sessions;

    /// @notice The entropy behind draw `drawIndex` of a session.
    /// @dev Stored (not just emitted) so a client can recompute the ball with
    ///      one RPC read: r = seed % remaining, then the r-th undrawn number.
    ///      A draw that does not match its seed is a provable lie.
    mapping(uint256 => mapping(uint8 => bytes32)) public drawSeeds;

    // Device registration: sessionId => deviceId => Device
    struct Device {
        address owner;
        bytes32 gridHash;
        bool registered;
        /// @dev Draws already made when this ticket was bought. A tier only
        ///      pays if it completed AFTER this — otherwise a sniper could
        ///      mint a board out of numbers already on the wall and claim a
        ///      win that had happened before the ticket existed.
        uint8 mintedAt;
    }
    mapping(uint256 => mapping(uint256 => Device)) public devices;
    mapping(uint256 => uint256) public sessionDeviceCount;

    /// @notice sessionId => board hash => already minted this round.
    /// @dev One board, one ticket, per round. Duplicates are worthless on
    ///      their own (the bucket just splits) but they are the first half of
    ///      the cloning attack: a revealed board is public calldata, so
    ///      anyone who saw a claim could re-mint an exact copy of a nearly
    ///      finished card and ride it to its next tier for free. Scoped per
    ///      session on purpose — the same card is a different proposition once
    ///      the wall is wiped.
    mapping(uint256 => mapping(bytes32 => bool)) public gridUsed;

    // Claim records: sessionId => deviceId => winType => claimed
    mapping(uint256 => mapping(uint256 => mapping(uint8 => bool))) public isWinClaimed;

    // ─── WIN / CLAIM PATH (2026-11-04) ────────────────────────────────────
    // A reserved tier win. Created at the draw that completed the tier and
    // paid by the winner pressing claim, whenever they get round to it. The
    // claim window never closes: the amount stays reserved until the owner
    // takes it, so a sleeping winner is never robbed by the next draw and the
    // winnings simply pile up. Only a claim, not a clock, frees the reserve.
    struct Allocation {
        address owner;
        uint256 sessionId;
        uint256 deviceId;
        uint8 winType;
        uint256 amount;
        /// @dev How many equal cuts this tier was split into when it was
        ///      allocated. Kept so the cabinet can print "1 of 3" instead of
        ///      making the winner guess why their cut is a third of the brick.
        uint32 splitWith;
        bool claimed;
        /// @dev How many numbers existed when the authority declared this
        ///      tier. The reveal is checked against exactly those draws, so a
        ///      later ball cannot be smuggled into the proof.
        uint8 drawnUpTo;
    }

    /// @notice A tier completion the authority declares alongside a draw.
    /// @dev winType 0-3 are the board tiers (EARLY_FIVE, TOP/MIDDLE/BOTTOM
    ///      LINE). winType 4 means "this grid completed a full house" and the
    ///      contract derives the rung itself — the caller never names FH1/2/3.
    struct WinClaim {
        uint256 deviceId;
        uint8 winType;
    }

    /// @notice Full houses awarded this round: 0 → FH1, 1 → FH2, 2 → FH3.
    /// @dev The ladder belongs to the round, not to a wallet: the first full
    ///      house that lands in the round takes FH1, the next takes FH2, the
    ///      third takes FH3 and ends the round at that draw. A new round starts
    ///      back at FH1. The caller never names FH1/2/3 — the contract derives it.
    mapping(uint256 => uint8) public fullHouseRung;

    /// @notice A grid that has completed all 15 numbers is terminal.
    mapping(uint256 => mapping(uint256 => bool)) public gridClosed;

    /// @notice allocationId => reserved win. Id 0 means "none".
    mapping(uint256 => Allocation) public allocations;
    /// @notice sessionId => deviceId => winType => allocationId
    mapping(uint256 => mapping(uint256 => mapping(uint8 => uint256))) public allocationIdOf;
    uint256 public allocationCount;

    /// @dev Sum of every outstanding allocation across every session. Payouts
    ///      size against `prizePoolReserve - totalAllocated` so two wins can
    ///      never be sized from the same token.
    uint256 public totalAllocated;

    /// @notice sessionId => RAFFLE minted for that round (waiting + previous round's draws).
    mapping(uint256 => uint256) public roundMintedX;

    /// @notice sessionId => wallet => tickets minted in that round (the vote weight).
    mapping(uint256 => mapping(address => uint256)) public roundTickets;
    /// @notice Funnel market that settles the coin vote on the round's final draw.
    address public funnelMarket;

    bool public paused;

    event SessionStarted(uint256 indexed sessionId, uint256 timestamp);
    /// @dev `potAtStart` is the final pot for the round: funnel, waiting mints
    ///      and voted coins are already inside before draw 1.
    event RoundStarted(uint256 indexed sessionId, uint256 potAtStart);
    event NumberDrawn(uint256 indexed sessionId, uint8 drawIndex, uint8 number, bytes32 seed);
    event SessionEnded(uint256 indexed sessionId, uint8 totalDraws);
    event ConsolesMinted(
        uint256 indexed sessionId,
        address indexed player,
        address paymentToken,
        uint8 count,
        uint256 xTokensBought
    );
    event WinClaimed(
        uint256 indexed sessionId,
        uint256 indexed deviceId,
        address indexed winner,
        uint8 winType,
        uint256 xAmountAwarded
    );
    event WinAllocated(
        uint256 indexed sessionId,
        uint256 indexed deviceId,
        uint8 winType,
        address indexed winner,
        uint256 amount,
        uint256 splitWith,
        uint256 potAtDraw
    );
    event FullHouseRecorded(
        uint256 indexed sessionId,
        uint256 indexed deviceId,
        address indexed wallet,
        uint8 winType,
        uint32 lifetimeCount
    );
    /// @dev `carriedForward` is the available pot the next round opens with,
    ///      after the funnel and the voted coins have been added.
    event RoundSettled(uint256 indexed sessionId, uint256 carriedForward);
    /// @dev `released` is the whole vault funnel moved into the pot at round
    ///      start. Emitted there, so the fixed pot of every round is auditable.
    event RoundFunnelReleased(uint256 indexed sessionId, uint256 released);
    event FunnelSettlementFailed(uint256 indexed sessionId);
    event TokenPriceUpdated(uint256 newPrice);
    event WethUpdated(address indexed newWeth);
    event StableHopFeeUpdated(uint24 newFee);
    event StablecoinsUpdated(address usdt, address usdc);
    event AuthorityUpdated(address indexed newAuthority);
    event RouterUpdated(address indexed newRouter);
    event FunnelMarketUpdated(address indexed funnelMarket);
    event PausedStateChanged(bool isPaused);

    modifier onlyOwner() {
        require(msg.sender == owner, "RansomeGame: not owner");
        _;
    }

    modifier onlyAuthority() {
        require(msg.sender == authority || msg.sender == owner, "RansomeGame: not authority");
        _;
    }

    modifier whenNotPaused() {
        require(!paused, "RansomeGame: paused");
        _;
    }

    constructor(
        address _xToken,
        address _usdgToken,
        address _usdtToken,
        address _usdcToken,
        address _lockVault,
        address _gameVault,
        address _swapRouter,
        address _authority
    ) {
        require(_xToken != address(0), "RansomeGame: zero X address");
        require(_usdgToken != address(0), "RansomeGame: zero USDG address");
        // USDT/USDC may be zero: they are optional rails set later (see setStablecoins).
        require(_lockVault != address(0), "RansomeGame: zero lockVault address");
        require(_gameVault != address(0), "RansomeGame: zero gameVault address");
        require(_authority != address(0), "RansomeGame: zero authority address");

        xToken = IERC20(_xToken);
        usdgToken = IERC20(_usdgToken);
        usdtToken = IERC20(_usdtToken);
        usdcToken = IERC20(_usdcToken);

        lockVault = XLockVault(_lockVault);
        gameVault = RansomeVault(payable(_gameVault));
        swapRouter = ISwapRouter(_swapRouter);
        authority = _authority;
        owner = msg.sender;

        _startNewSession();
    }

    /* ---------------- Console Minting with Auto-Swap ---------------- */

    /**
     * @notice Mint consoles with strictly USDG, USDT, or USDC.
     * Swaps 100% of payment into X tokens and sends to RansomeVault. No
     * treasury fee is taken at mint; it is charged at round start.
     */
    function mintWithStablecoin(
        address stablecoin,
        uint8 count,
        uint8[27][] calldata boards,
        uint256 minXOut
    ) external whenNotPaused {
        require(
            stablecoin != address(0) &&
                (stablecoin == address(usdgToken) ||
                    stablecoin == address(usdtToken) ||
                    stablecoin == address(usdcToken)),
            "RansomeGame: only USDG, USDT, or USDC allowed"
        );
        require(count > 0 && count <= 100, "RansomeGame: count 1-100");
        require(boards.length == count, "RansomeGame: boards mismatch");

        require(sessions[currentSessionId].active, "RansomeGame: session not active");
        // Tickets minted while the round draws wait for the next round.
        uint256 target = _openSessionId();

        uint256 pricePerUnit = stablecoinTicketPrice;
        uint256 totalPayment = pricePerUnit * count;

        // Collect payment
        require(IERC20(stablecoin).transferFrom(msg.sender, address(this), totalPayment), "Transfer failed");

        // Swap 100% stablecoin to X tokens
        uint256 xBought = _swapToXToken(stablecoin, totalPayment, minXOut);
        require(xBought > 0, "Zero X bought");

        // Transfer all X tokens to game vault. The vault credits 100% to the
        // prize pool and takes no fee here.
        // Credit the measured delta, not the router's quote: a fee-on-transfer
        // ticket token delivers less than it says, and crediting the gross makes
        // the reserve insolvent by the last claim (MD-12).
        uint256 vaultBefore = xToken.balanceOf(address(gameVault));
        require(xToken.transfer(address(gameVault), xBought), "Vault transfer failed");
        uint256 received = xToken.balanceOf(address(gameVault)) - vaultBefore;
        require(received > 0, "RansomeGame: zero X received");

        if (target == currentSessionId) {
            gameVault.depositPrize(received);
        } else {
            gameVault.depositPending(received);
        }
        roundMintedX[target] += received;
        roundTickets[target][msg.sender] += count;

        _registerDevices(target, count, boards);
        emit ConsolesMinted(target, msg.sender, stablecoin, count, received);
    }

    /**
     * @notice Mint consoles directly with X tokens on Robinhood Chain.
     * Deposits 100% of X tokens directly into RansomeVault.
     */
    function mintWithXToken(
        uint8 count,
        uint8[27][] calldata boards
    ) external whenNotPaused {
        require(count > 0 && count <= 100, "RansomeGame: count 1-100");
        require(boards.length == count, "RansomeGame: boards mismatch");

        require(sessions[currentSessionId].active, "RansomeGame: session not active");
        // Tickets minted while the round draws wait for the next round.
        uint256 target = _openSessionId();

        uint256 pricePerUnit = ticketTokens();
        uint256 totalPayment = pricePerUnit * count;

        uint256 vaultBefore = xToken.balanceOf(address(gameVault));
        require(xToken.transferFrom(msg.sender, address(gameVault), totalPayment), "Transfer to vault failed");

        // Credit what the vault actually holds, not `totalPayment`. A 1% burn / transfer
        // fee would otherwise reserve more than the vault received, and the last
        // claims of the round would revert on an empty reserve (MD-12).
        uint256 received = xToken.balanceOf(address(gameVault)) - vaultBefore;
        require(received > 0, "RansomeGame: zero X received");

        if (target == currentSessionId) {
            gameVault.depositPrize(received);
        } else {
            gameVault.depositPending(received);
        }
        roundMintedX[target] += received;
        roundTickets[target][msg.sender] += count;

        _registerDevices(target, count, boards);
        emit ConsolesMinted(target, msg.sender, address(xToken), count, received);
    }

    /**
     * @notice Turns a player's boards into tickets.
     * @dev The board travels in the clear — not as a hash — so that three rules
     *      can be enforced BEFORE a ticket exists:
     *
     *        1. `GridLib.validate`: a real card — fifteen distinct numbers in
     *           1-90, five per row. `claimWin` re-checks the same array.
     *        2. Cold board: none of its fifteen numbers may already be on the
     *           wall. This is what kills sniping. A board built out of numbers
     *           already drawn starts the round with hits it did not earn — a
     *           complete board would start at fifteen.
     *        3. No second copy this round (`gridUsed`). A revealed board is
     *           public calldata, so without this anyone could re-mint a
     *           claimed 12-of-15 card and ride it to its next tier for free,
     *           and a full house could be stacked ten times over.
     *
     *      Accepting the cells instead of a hash is the whole fix: the contract
     *      is the only party that sees them, so the cold and duplicate rules
     *      cannot be sidestepped by sending a hash that does not describe the
     *      card. The hash is derived HERE and is what `claimWin` compares
     *      against, so a ticket can only ever be claimed with the board that
     *      was actually checked at mint.
     */
    function _registerDevices(uint256 sessionId, uint8 count, uint8[27][] calldata boards) internal {
        Session storage s = sessions[sessionId];
        uint256 startIndex = sessionDeviceCount[sessionId];
        uint8 mintedAt = s.drawCount;

        for (uint8 i = 0; i < count; i++) {
            uint8[27] calldata board = boards[i];
            require(GridLib.validate(board), "RansomeGame: malformed board");

            for (uint256 c = 0; c < 27; c++) {
                uint8 n = board[c];
                if (n == 0) continue;
                require(!s.isDrawn[n], "RansomeGame: board has a drawn number");
            }

            bytes32 gridHash = keccak256(abi.encodePacked(board));
            require(!gridUsed[sessionId][gridHash], "RansomeGame: board already minted");
            gridUsed[sessionId][gridHash] = true;

            devices[sessionId][startIndex + i] = Device({
                owner: msg.sender,
                gridHash: gridHash,
                registered: true,
                mintedAt: mintedAt
            });
        }
        sessionDeviceCount[sessionId] = startIndex + count;
    }

    /**
     * @notice Convert a payment token into X through the router.
     * @dev Two shapes, because the venue decides which one is possible:
     *
     *      - WETH in, or no hub configured: one direct `exactInputSingle` against
     *        the X pool at `dexPoolFee` (10000 on Pons). This is the Pons-issued
     *        token's own pool.
     *      - Any stablecoin: Pons pairs X with WETH ONLY, so a USDG→X pool does not
     *        exist. Route `stable → WETH → X` as one `exactInput`, with
     *        `stableHopFee` for the first hop and `dexPoolFee` for the second.
     *        Without this every stablecoin mint would revert on the real venue
     *        even though it works against the local mock.
     */
    function _swapToXToken(address tokenIn, uint256 amountIn, uint256 minOut) internal returns (uint256 amountOut) {
        if (address(swapRouter) == address(0)) return 0;
        IERC20(tokenIn).approve(address(swapRouter), 0);
        IERC20(tokenIn).approve(address(swapRouter), amountIn);

        if (tokenIn == weth || weth == address(0)) {
            ISwapRouter.ExactInputSingleParams memory params = ISwapRouter.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: address(xToken),
                fee: dexPoolFee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: 0
            });
            return swapRouter.exactInputSingle(params);
        }

        bytes memory path = abi.encodePacked(tokenIn, stableHopFee, weth, dexPoolFee, address(xToken));
        return
            swapRouter.exactInput(
                ISwapRouter.ExactInputParams({
                    path: path,
                    recipient: address(this),
                    amountIn: amountIn,
                    amountOutMinimum: minOut
                })
            );
    }

    /* ---------------- Draws & Session Management ---------------- */

    /**
     * @notice Draws the next number from on-chain entropy and reserves every
     *         tier it completes.
     * @param completions Tier completions for THIS draw, declared by the
     *        authority. The contract computes every amount; the caller only
     *        says "this grid completed this tier". A full house is declared as
     *        winType 4 and the rung is derived on-chain.
     * @dev THE BALL IS NOT AN ARGUMENT. It is derived inside the transaction
     *      from `block.prevrandao`, which the chain fixes only once the
     *      transaction is being included — so the caller cannot compute which
     *      number it is about to draw, let alone pick a favourable one. The
     *      old signature took the ball as a parameter, which meant whoever
     *      held the authority key chose the outcome of every draw.
     *
     *      The seed is stored and emitted so the derivation is auditable:
     *      anyone can recompute the ball from `drawSeeds` and the already
     *      drawn set, and a mismatch is on-chain proof of tampering.
     *
     *      Trust note: `prevrandao` is the only ingredient unknown at signing
     *      time. If your chain pins it to a constant (some Orbit/AnyTrust
     *      configurations do), the seed falls back to being predictable from
     *      the previous blockhash — check it is non-constant before the pot is
     *      worth attacking.
     *
     *      Order of operations is the rule:
     *        1. store the number,
     *        2. reserve this draw's buckets against the pot as it stands now,
     *        3. if this draw is FH3 or draw 59, close the round and open the
     *           next round's waiting phase.
     *
     *      Draws only run after `startRound`, which fixes the pot for the round.
     */
    function drawNumber(WinClaim[] calldata completions) external onlyAuthority whenNotPaused {
        uint256 sessionId = currentSessionId;
        Session storage s = sessions[sessionId];
        require(s.active, "RansomeGame: session not active");
        require(s.drawing, "RansomeGame: round not started");
        require(s.drawCount < MAX_DRAWS, "RansomeGame: max draws reached");

        uint8 drawIndex = s.drawCount;
        bytes32 seed = keccak256(
            abi.encodePacked(
                block.prevrandao,
                blockhash(block.number - 1),
                address(this),
                sessionId,
                drawIndex
            )
        );
        uint8 number = _pickUndrawn(s, seed);

        s.drawnNumbers[drawIndex] = number;
        s.isDrawn[number] = true;
        s.drawCount = drawIndex + 1;
        drawSeeds[sessionId][drawIndex] = seed;

        emit NumberDrawn(sessionId, s.drawCount, number, seed);

        // Step 1 — reserve the buckets this number completed.
        _allocate(sessionId, completions);

        // Step 2 — the round ends on the FH3 draw, or on draw 59 if FH3 never
        // lands. The close seals the round and opens the next round's waiting
        // phase. The pot was already fixed at the round's start.
        if (s.drawCount == MAX_DRAWS || fullHouseRung[sessionId] == 3) {
            _closeRound(sessionId, s);
        }
    }

    /// @notice Start the waiting round's draws and fix its final pot.
    /// @dev Runs before draw 1. The whole vault funnel, the mints held for
    ///      this round and the CASINO from this round's voted coins all enter
    ///      the prize pot in this one transaction, so `potAtStart` is the final
    ///      pot every draw of the round sizes against.
    ///
    ///      A round start can NEVER be blocked. Settlement is best-effort: a
    ///      failed coin swap is skipped inside settleRound, and if the whole
    ///      settleRound call reverts the game catches it and the round still
    ///      starts with the minted funds already in the pot.
    ///
    ///      The 1% treasury fee is charged here, once per round, on the funds
    ///      sourced for this round (funnel + pending mints + vote settlement).
    ///      Nothing is taken at mint time.
    function startRound() external onlyAuthority whenNotPaused {
        uint256 sessionId = currentSessionId;
        Session storage s = sessions[sessionId];
        require(s.active, "RansomeGame: session not active");
        require(!s.drawing, "RansomeGame: round already started");

        uint256 poolBefore = gameVault.prizePoolReserve();
        // Mints made while this round waited already sit in prizePoolReserve.
        // roundMintedX also counts the mints held in pending from the previous
        // round's draw, so subtract pending to get the waiting mints only.
        uint256 pendingBefore = gameVault.pendingPrizeReserve();
        uint256 waitingMints = roundMintedX[sessionId] > pendingBefore
            ? roundMintedX[sessionId] - pendingBefore
            : 0;

        uint256 released = gameVault.releaseFunnelAll();
        emit RoundFunnelReleased(sessionId, released);
        gameVault.releasePending();

        // Settlement is best-effort: a revert here must never stop the round.
        // The pot is still fixed from the minted funds in the vault.
        if (funnelMarket != address(0)) {
            try IFunnelSettle(funnelMarket).settleRound(sessionId) {} catch {
                emit FunnelSettlementFailed(sessionId);
            }
        }

        // Treasury fee: 1% of the funds sourced for this round, once at start.
        uint256 sourced = waitingMints + (gameVault.prizePoolReserve() - poolBefore);
        uint256 fee = (sourced * gameVault.PROTOCOL_FEE_BPS()) / BPS_DENOMINATOR;
        if (fee > 0) gameVault.chargeRoundFee(sessionId, fee);

        s.drawing = true;
        s.startedAt = block.timestamp;
        s.potAtStart = _availablePot();

        emit RoundStarted(sessionId, s.potAtStart);
    }

    /// @dev Round close, run on the FH3 draw or on draw 59, whichever comes
    ///      first. The pot was fixed at `startRound`; the close only seals the
    ///      round, marks it settled and opens the next round's waiting phase.
    function _closeRound(uint256 sessionId, Session storage s) internal {
        s.active = false;
        s.drawing = false;
        emit SessionEnded(sessionId, s.drawCount);

        _settle(sessionId, s);
        _startNewSession();
    }

    /// @dev Walks the undrawn numbers upward and returns the r-th one, with
    ///      r = seed mod remaining. Deterministic for a given seed and drawn
    ///      set, which is what makes the ball reproducible off-chain. The
    ///      modulo bias is at most 90/2^256 and is not exploitable.
    function _pickUndrawn(Session storage s, bytes32 seed) internal view returns (uint8) {
        uint256 target = uint256(seed) % (90 - s.drawCount);
        for (uint8 n = 1; n <= 90; n++) {
            if (s.isDrawn[n]) continue;
            if (target == 0) return n;
            target--;
        }
        revert("RansomeGame: no numbers left");
    }

    /* ---------------- Win allocation ---------------- */

    /// @notice A tier's bucket, in bps of the pot at the winning draw.
    function tierBucketBps(uint8 winType) public pure returns (uint256) {
        if (winType <= 3) return 500;        // EARLY_FIVE + the three lines, 5% each
        if (winType <= 5) return 1950;       // FULL_HOUSE_1 / FULL_HOUSE_2, 19.5% each
        if (winType == 6) return 4000;       // FULL_HOUSE_3, 40%
        revert("RansomeGame: invalid win type");
    }

    function _allocate(uint256 sessionId, WinClaim[] calldata completions) internal {
        uint256 n = completions.length;
        if (n == 0) return;

        uint8[] memory resolved = new uint8[](n);
        uint256[7] memory tierCount;

        // Pass 1 — resolve. The full-house rung belongs to the round and is
        // consumed in this draw's declaration order: the first full house is
        // FH1, the next FH2, the third FH3. A 4th full house in the same round
        // cannot exist — FH3 already closed it.
        for (uint256 i = 0; i < n; i++) {
            uint256 deviceId = completions[i].deviceId;
            uint8 declared = completions[i].winType;
            Device storage d = devices[sessionId][deviceId];

            require(d.registered, "RansomeGame: device not registered");
            require(!gridClosed[sessionId][deviceId], "RansomeGame: grid is closed");
            require(declared <= 4, "RansomeGame: invalid win type");

            uint8 wt = declared;
            if (declared == 4) {
                // A full house pays the round's NEXT rung, never a chosen one.
                uint8 rung = fullHouseRung[sessionId];
                require(rung < 3, "RansomeGame: full houses done");
                wt = uint8(4 + rung);
                fullHouseRung[sessionId] = rung + 1;
                gridClosed[sessionId][deviceId] = true;
                emit FullHouseRecorded(sessionId, deviceId, d.owner, wt, uint32(rung) + 1);
            }

            require(
                allocationIdOf[sessionId][deviceId][wt] == 0,
                "RansomeGame: tier already allocated"
            );

            resolved[i] = wt;
            tierCount[wt] += 1;
        }

        // Pass 2 — every bucket is sized against the pot as it stands now, so
        // a later draw can never spend the same tokens twice.
        uint256 pot = _availablePot();

        for (uint256 i = 0; i < n; i++) {
            _allocateOne(sessionId, completions[i].deviceId, resolved[i], pot, tierCount[resolved[i]]);
        }
    }

    function _allocateOne(
        uint256 sessionId,
        uint256 deviceId,
        uint8 wt,
        uint256 pot,
        uint256 count
    ) internal {
        uint256 bucket = (pot * tierBucketBps(wt)) / BPS_DENOMINATOR;
        uint256 share = bucket / count;

        if (share == 0) {
            // Dust pot: the tier is recorded so it cannot be re-declared, but
            // there is nothing to reserve.
            allocationIdOf[sessionId][deviceId][wt] = type(uint256).max;
            return;
        }

        uint256 id = ++allocationCount;
        Allocation storage a = allocations[id];
        a.owner = devices[sessionId][deviceId].owner;
        a.sessionId = sessionId;
        a.deviceId = deviceId;
        a.winType = wt;
        a.amount = share;
        a.splitWith = uint32(count);
        a.drawnUpTo = sessions[sessionId].drawCount;

        allocationIdOf[sessionId][deviceId][wt] = id;
        sessions[sessionId].allocated += share;
        totalAllocated += share;

        emit WinAllocated(sessionId, deviceId, wt, a.owner, share, count, pot);
    }

    /// @dev Tokens the pot can still commit: reserve minus everything already
    ///      reserved but unpaid. This is the number every payout is sized from.
    function _availablePot() internal view returns (uint256) {
        uint256 reserve = gameVault.prizePoolReserve();
        if (reserve <= totalAllocated) return 0;
        return reserve - totalAllocated;
    }

    /// @dev Round end: the pot carries forward whole. Reservations stay put
    ///      until their owner claims them — claiming is open forever, so
    ///      `availablePot()` already excludes every unpaid win and the rest is
    ///      the next round's opening jackpot. Nothing is paid to treasury and
    ///      nothing is reset.
    ///
    ///      Consequence to keep in mind when reading the economics: the house's
    ///      take is now the 1% fee charged at round start only. An earlier rule
    ///      sent the leftover to treasury at the seal; that is gone on purpose.
    function _settle(uint256 sessionId, Session storage s) internal {
        if (s.settled) return;
        s.settled = true;

        emit RoundSettled(sessionId, _availablePot());
    }

    /// @dev Opens the next round in its waiting phase. Draws wait for
    ///      `startRound`; mints and votes are open for this session.
    function _startNewSession() internal {
        currentSessionId++;
        Session storage s = sessions[currentSessionId];
        s.id = currentSessionId;
        s.active = true;
        s.drawing = false;
        s.createdAt = block.timestamp;
        s.startedAt = 0;
        s.drawCount = 0;

        emit SessionStarted(currentSessionId, block.timestamp);
    }

    /// @dev The session that accepts mints and votes right now: the current
    ///      round while it waits, or the next round while the current one draws.
    function _openSessionId() internal view returns (uint256) {
        return sessions[currentSessionId].drawing ? currentSessionId + 1 : currentSessionId;
    }

    /* ---------------- Claiming Wins (In-Game OR Lobby) ---------------- */

    /**
     * @notice The winner claims their reserved cut by revealing their board.
     * @param grid The board this ticket committed to at mint, as 27 cells in
     *        row-major order with 0 for an empty cell.
     * @dev Until this reveal existed a reserved tier was paid on the authority's
     *      word alone: it could declare `winType 4` for any ticket it liked and
     *      hand out 19.5% of the pot without a single number matching. The
     *      contract now recomputes the tier from the board and the draws that
     *      existed when the tier was declared, so a fabricated completion has
     *      nothing to claim. Because the claim window never closes, its reserve
     *      stays locked instead of recycling — fabrication is self-harming, as
     *      it only shrinks the pot every other winner is paid from.
     *
     *      Three bounds make the proof airtight:
     *        1. the board must hash to the ticket's committed `gridHash`,
     *        2. the tier must be true within `drawnUpTo` draws — it cannot be
     *           repainted with numbers that arrived after the declaration,
     *        3. it must have completed AFTER the ticket was minted, and be
     *           declared within one draw of completing. Without (3) a sniper
     *           could mint a board out of numbers already on the wall and claim
     *           a win that predates the ticket, and the house could sit on a
     *           finished card until the pot peaked.
     *
     *      Claiming one tier does NOT remove the grid — it keeps playing, and a
     *      later full house is a second claim. Deliberately callable while
     *      paused: the money is already owed. There is no deadline: the reserve
     *      waits as long as the wallet does, so winnings pile up until collected.
     */
    function claimWin(
        uint256 sessionId,
        uint256 deviceId,
        uint8 winType,
        uint8[27] calldata grid
    ) external {
        uint256 id = allocationIdOf[sessionId][deviceId][winType];
        require(id != 0 && id != type(uint256).max, "RansomeGame: nothing to claim");

        Allocation storage a = allocations[id];
        require(a.owner == msg.sender, "RansomeGame: not your win");
        require(!a.claimed, "RansomeGame: already claimed");

        Device storage d = devices[sessionId][deviceId];
        require(
            keccak256(abi.encodePacked(grid)) == d.gridHash,
            "RansomeGame: board does not match the ticket"
        );
        require(GridLib.validate(grid), "RansomeGame: malformed board");

        uint8 completedAt = GridLib.completedAt(
            grid,
            _drawnNumbersUpTo(sessionId, a.drawnUpTo),
            winType
        );
        require(completedAt != 0, "RansomeGame: that tier was never completed");
        require(completedAt > d.mintedAt, "RansomeGame: that board was already won at mint");
        require(a.drawnUpTo - completedAt <= 1, "RansomeGame: win declared too late");

        a.claimed = true;
        totalAllocated -= a.amount;
        sessions[sessionId].allocated -= a.amount;
        isWinClaimed[sessionId][deviceId][winType] = true;

        gameVault.distributePrize(msg.sender, sessionId, a.amount);

        emit WinClaimed(sessionId, deviceId, msg.sender, winType, a.amount);
    }

    /// @dev The session's numbers up to `upTo` draws, in draw order.
    function _drawnNumbersUpTo(uint256 sessionId, uint8 upTo) internal view returns (uint8[] memory list) {
        Session storage s = sessions[sessionId];
        list = new uint8[](upTo);
        for (uint8 i = 0; i < upTo; i++) list[i] = s.drawnNumbers[i];
    }

    /* ---------------- Views ---------------- */

    /**
     * @notice Exactly what `claimWin` checks, without moving money — for the
     *         cabinet to show why a RANSOM would be refused before it is signed.
     */
    function verifyReveal(
        uint256 sessionId,
        uint256 deviceId,
        uint8 winType,
        uint8[27] calldata grid
    )
        external
        view
        returns (
            bool boardMatches,
            bool boardValid,
            uint8 completedAt,
            bool afterMint,
            bool timely
        )
    {
        Device storage d = devices[sessionId][deviceId];
        uint256 id = allocationIdOf[sessionId][deviceId][winType];
        uint8 upTo = (id == 0 || id == type(uint256).max)
            ? sessions[sessionId].drawCount
            : allocations[id].drawnUpTo;

        boardMatches = keccak256(abi.encodePacked(grid)) == d.gridHash;
        boardValid = GridLib.validate(grid);
        completedAt = GridLib.completedAt(grid, _drawnNumbersUpTo(sessionId, upTo), winType);
        afterMint = completedAt > d.mintedAt;
        timely = completedAt != 0 && upTo - completedAt <= 1;
    }

    function getSession(uint256 sessionId) external view returns (
        uint256 id,
        uint8 drawCount,
        bool active,
        uint256 startedAt,
        uint8[] memory drawnNumbersList
    ) {
        Session storage s = sessions[sessionId];
        drawnNumbersList = new uint8[](s.drawCount);
        for (uint8 i = 0; i < s.drawCount; i++) {
            drawnNumbersList[i] = s.drawnNumbers[i];
        }
        return (s.id, s.drawCount, s.active, s.startedAt, drawnNumbersList);
    }

    function isNumberDrawn(uint256 sessionId, uint8 number) external view returns (bool) {
        return sessions[sessionId].isDrawn[number];
    }

    /// @notice Tokens the pot can still commit right now (reserve − reserved).
    function availablePot() external view returns (uint256) {
        return _availablePot();
    }

    /// @notice The pot of the current round.
    /// @dev While the round waits, `potAtStart` is 0 and `potNow` is what the
    ///      pot holds so far. Once the round draws, `potAtStart` is the final
    ///      pot: the funnel and the voted coins were already moved in.
    function roundPot()
        external
        view
        returns (
            uint256 potAtStart,
            uint256 potNow,
            uint256 pendingFunnel,
            uint256 pendingMints
        )
    {
        potAtStart = sessions[currentSessionId].potAtStart;
        potNow = gameVault.prizePoolReserve();
        pendingFunnel = gameVault.funnelReserve();
        pendingMints = gameVault.pendingPrizeReserve();
    }

    /// @notice The session that accepts mints and votes now (the waiting round,
    ///         or the next round while the current one draws).
    function openSessionId() external view returns (uint256) {
        return _openSessionId();
    }

    /// @notice True once the round's draws have started.
    function isDrawing(uint256 sessionId) external view returns (bool) {
        return sessions[sessionId].drawing;
    }

    /// @notice True once the round's vote is closed (draws started or round closed).
    function isRoundStarted(uint256 sessionId) external view returns (bool) {
        Session storage s = sessions[sessionId];
        return s.drawing || s.settled;
    }

    /// @notice When the round's waiting phase began (round creation time).
    function waitingSince(uint256 sessionId) external view returns (uint256) {
        return sessions[sessionId].createdAt;
    }

    /// @notice Outstanding reservations on a round.
    function sessionAllocated(uint256 sessionId) external view returns (uint256) {
        return sessions[sessionId].allocated;
    }

    function isRoundSettled(uint256 sessionId) external view returns (bool) {
        return sessions[sessionId].settled;
    }

    /// @notice What one grid can claim for a tier: amount, whether it is paid,
    ///         and how many equal cuts that tier was split into.
    function claimableOf(
        uint256 sessionId,
        uint256 deviceId,
        uint8 winType
    ) external view returns (uint256 amount, bool claimed, uint32 splitWith) {
        uint256 id = allocationIdOf[sessionId][deviceId][winType];
        if (id == 0 || id == type(uint256).max) return (0, false, 0);
        Allocation memory a = allocations[id];
        return (a.amount, a.claimed, a.splitWith);
    }

    /* ---------------- Admin ---------------- */

    function setAuthority(address _authority) external onlyOwner {
        require(_authority != address(0), "RansomeGame: zero address");
        authority = _authority;
        emit AuthorityUpdated(_authority);
    }

    /**
     * @notice Keep the ticket price honest as the prize token trades.
     * @dev USD-denominated tickets: the token amount owed = $0.50 / tokenPriceInUsd.
     *      Set this BEFORE opening minting, and update it with the market.
     * @param newPrice Token price in USD with 8 decimals (e.g. $0.02 -> 2_000_000).
     */
    function setTokenPriceInUsd(uint256 newPrice) external onlyAuthority {
        require(newPrice > 0, "RansomeGame: invalid token price");
        tokenPriceInUsd = newPrice;
        emit TokenPriceUpdated(newPrice);
    }

    /**
     * @notice Tokens owed for ONE ticket at the current price, rounded UP.
     * @dev Rounding up keeps the house from under-charging dust on every mint.
     */
    function ticketTokens() public view returns (uint256) {
        require(tokenPriceInUsd > 0, "RansomeGame: token price unset");
        return (TICKET_PRICE_USD * 1e18 + tokenPriceInUsd - 1) / tokenPriceInUsd;
    }

    function setSwapRouter(address _router) external onlyOwner {
        require(_router != address(0), "RansomeGame: zero address");
        swapRouter = ISwapRouter(_router);
        emit RouterUpdated(_router);
    }

    function setDexPoolFee(uint24 _fee) external onlyOwner {
        dexPoolFee = _fee;
    }

    /// @notice Set the WETH routing hub used for the stablecoin two-hop path.
    function setWeth(address _weth) external onlyOwner {
        require(_weth != address(0), "RansomeGame: zero weth");
        weth = _weth;
        emit WethUpdated(_weth);
    }

    /// @notice Set the fee tier of the stable -> WETH hop (e.g. 100, 500, 3000, 10000).
    function setStableHopFee(uint24 _fee) external onlyOwner {
        require(_fee < 1_000_000, "RansomeGame: invalid fee");
        stableHopFee = _fee;
        emit StableHopFeeUpdated(_fee);
    }

    /// @notice Fill in the optional USDT/USDC rails after deploy. Zero disables a rail.
    function setStablecoins(address _usdt, address _usdc) external onlyOwner {
        usdtToken = IERC20(_usdt);
        usdcToken = IERC20(_usdc);
        emit StablecoinsUpdated(_usdt, _usdc);
    }

    function setFunnelMarket(address _funnelMarket) external onlyOwner {
        require(_funnelMarket != address(0), "RansomeGame: zero funnel market");
        funnelMarket = _funnelMarket;
        emit FunnelMarketUpdated(_funnelMarket);
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit PausedStateChanged(_paused);
    }
}
