// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @notice A ticket token that keeps a 1% cut on every transfer (burned), so the
 *         recipient receives strictly less than the sender sent.
 *
 * MD-12: `RansomeGame.mintWithXToken` used to credit `depositPrize(totalPayment)`
 * regardless of what arrived. Any fee-on-transfer or rebasing ticket token would
 * silently over-credit the prize reserve until the last claims of the round
 * reverted. This mock is the shape that test needs — nothing in production uses it.
 */
contract MockFeeERC20 {
    string public name;
    string public symbol;
    uint8 public immutable decimals;
    uint256 public totalSupply;

    uint256 public constant FEE_BPS = 100; // 1% burned per transfer
    uint256 public constant BPS_DENOMINATOR = 10_000;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_, uint8 decimals_) {
        name = name_;
        symbol = symbol_;
        decimals = decimals_;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "MockFeeERC20: allowance");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - amount;
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "MockFeeERC20: balance");
        uint256 fee = (amount * FEE_BPS) / BPS_DENOMINATOR;
        uint256 net = amount - fee;

        balanceOf[from] -= amount;
        balanceOf[to] += net;
        totalSupply -= fee;

        emit Transfer(from, to, net);
        if (fee > 0) emit Transfer(from, address(0), fee);
    }
}
