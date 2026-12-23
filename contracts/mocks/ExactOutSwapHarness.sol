// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {IUnlockCallback} from "@uniswap/v4-core/src/interfaces/callback/IUnlockCallback.sol";

import {IERC20} from "../interfaces/IERC20.sol";
import {IV4PoolManager} from "../interfaces/IV4PoolManager.sol";

/**
 * @title ExactOutSwapHarness
 * @notice Test-only exact-output door into a graduated launchpad pool. The
 *         product router (`LaunchSwapRouter`) is exact-input only, so this
 *         harness exists so the suite can exercise the hook's exact-output
 *         branches (buy exact coins out for ETH; sell for exact ETH out).
 *
 *         Nothing here belongs on a live chain.
 */
contract ExactOutSwapHarness is IUnlockCallback {
    IV4PoolManager public immutable poolManager;

    event BoughtExactOut(
        address indexed buyer,
        address indexed token,
        uint256 ethPaid,
        uint256 tokensOut,
        address recipient
    );
    event SoldExactOut(
        address indexed seller,
        address indexed token,
        uint256 tokensIn,
        uint256 ethOut,
        address recipient
    );

    constructor(address _poolManager) {
        require(_poolManager != address(0), "ExactOut: zero manager");
        poolManager = IV4PoolManager(_poolManager);
    }

    /// @notice Buy an exact amount of coins, paying ETH up to `maxEthIn`.
    function buyExactOut(
        PoolKey calldata key,
        uint256 tokensOut,
        uint256 maxEthIn,
        address recipient
    ) external payable returns (uint256 ethPaid) {
        require(tokensOut > 0, "ExactOut: zero tokens");
        require(maxEthIn > 0 && msg.value >= maxEthIn, "ExactOut: bad max ETH");
        require(recipient != address(0), "ExactOut: zero recipient");

        bytes memory result = poolManager.unlock(
            abi.encode(address(this), true, key, tokensOut, maxEthIn, recipient)
        );
        ethPaid = abi.decode(result, (uint256));
        if (msg.value > ethPaid) {
            (bool ok, ) = msg.sender.call{value: msg.value - ethPaid}("");
            require(ok, "ExactOut: refund failed");
        }
        emit BoughtExactOut(msg.sender, Currency.unwrap(key.currency1), ethPaid, tokensOut, recipient);
    }

    /// @notice Sell coins for an exact amount of ETH, pulling up to `maxTokensIn`.
    function sellExactOut(
        PoolKey calldata key,
        uint256 ethOut,
        uint256 maxTokensIn,
        address recipient
    ) external returns (uint256 tokensIn) {
        require(ethOut > 0, "ExactOut: zero ETH");
        require(maxTokensIn > 0, "ExactOut: bad max tokens");
        require(recipient != address(0), "ExactOut: zero recipient");

        address token = Currency.unwrap(key.currency1);
        require(IERC20(token).transferFrom(msg.sender, address(this), maxTokensIn), "ExactOut: pull failed");

        bytes memory result = poolManager.unlock(
            abi.encode(address(this), false, key, ethOut, maxTokensIn, recipient)
        );
        tokensIn = abi.decode(result, (uint256));
        uint256 refund = maxTokensIn - tokensIn;
        if (refund > 0) {
            require(IERC20(token).transfer(msg.sender, refund), "ExactOut: refund failed");
        }
        emit SoldExactOut(msg.sender, token, tokensIn, ethOut, recipient);
    }

    /// @dev `data` carries the caller address (poolManager is msg.sender here).
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(poolManager), "ExactOut: not pool manager");
        (
            address caller,
            bool isBuy,
            PoolKey memory key,
            uint256 exactAmount,
            uint256 limit,
            address recipient
        ) = abi.decode(data, (address, bool, PoolKey, uint256, uint256, address));
        require(caller == address(this), "ExactOut: foreign unlock");

        address token = Currency.unwrap(key.currency1);

        if (isBuy) {
            BalanceDelta delta = poolManager.swap(
                key,
                SwapParams({
                    zeroForOne: true,
                    amountSpecified: int256(exactAmount),
                    sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1
                }),
                ""
            );
            int128 ethDelta = delta.amount0();
            int128 tokDelta = delta.amount1();
            require(tokDelta > 0, "ExactOut: zero tokens out");
            uint256 ethOwed = ethDelta < 0 ? uint256(uint128(-ethDelta)) : 0;
            require(ethOwed <= limit, "ExactOut: slippage");

            poolManager.sync(Currency.wrap(address(0)));
            poolManager.settle{value: ethOwed}();
            poolManager.take(Currency.wrap(token), recipient, uint256(uint128(tokDelta)));
            return abi.encode(ethOwed);
        }

        BalanceDelta delta = poolManager.swap(
            key,
            SwapParams({
                zeroForOne: false,
                amountSpecified: int256(exactAmount),
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        int128 ethDelta = delta.amount0();
        int128 tokDelta = delta.amount1();
        require(ethDelta > 0, "ExactOut: zero ETH out");
        uint256 tokensOwed = tokDelta < 0 ? uint256(uint128(-tokDelta)) : 0;
        require(tokensOwed <= limit, "ExactOut: slippage");

        poolManager.sync(Currency.wrap(token));
        require(IERC20(token).transfer(address(poolManager), tokensOwed), "ExactOut: settle failed");
        poolManager.settle();
        poolManager.take(Currency.wrap(address(0)), recipient, uint256(uint128(ethDelta)));
        return abi.encode(tokensOwed);
    }

    receive() external payable {
        revert("ExactOut: no plain ETH");
    }
}
