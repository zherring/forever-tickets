// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {
    Call,
    IAaveAToken,
    IAavePool,
    IERC20,
    IERC1155Receiver
} from "../../src/interfaces/ExternalInterfaces.sol";

contract MockERC20 is IERC20 {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
    }

    function mint(address to, uint256 amount) public virtual {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function burn(address from, uint256 amount) public virtual {
        balanceOf[from] -= amount;
        totalSupply -= amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) public virtual returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) public virtual returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockWETH is MockERC20("Wrapped ETH", "WETH") {
    function deposit() external payable {
        mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        burn(msg.sender, amount);
        (bool success,) = msg.sender.call{ value: amount }("");
        require(success, "ETH transfer failed");
    }

    receive() external payable { }
}

contract MockAToken is MockERC20, IAaveAToken {
    address public immutable UNDERLYING_ASSET_ADDRESS;
    address public POOL;

    constructor(address underlying_) MockERC20("Aave WETH", "aWETH") {
        UNDERLYING_ASSET_ADDRESS = underlying_;
    }

    function setPool(address pool_) external {
        require(POOL == address(0), "pool set");
        POOL = pool_;
    }
}

contract MockAavePool is IAavePool {
    MockWETH public immutable weth;
    MockAToken public immutable aWeth;
    bool public failWithdraw;

    constructor(MockWETH weth_, MockAToken aWeth_) {
        weth = weth_;
        aWeth = aWeth_;
    }

    function setFailWithdraw(bool next) external {
        failWithdraw = next;
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(asset == address(weth), "asset");
        weth.transferFrom(msg.sender, address(this), amount);
        aWeth.mint(onBehalfOf, amount);
    }

    function withdraw(address asset, uint256 amount, address to) external returns (uint256) {
        require(!failWithdraw, "withdraw failed");
        require(asset == address(weth), "asset");
        aWeth.burn(msg.sender, amount);
        weth.transfer(to, amount);
        return amount;
    }

    function accrue(address account) external payable {
        weth.deposit{ value: msg.value }();
        aWeth.mint(account, msg.value);
    }

    receive() external payable { }
}

contract MockZapper {
    MockERC20 public immutable token;
    uint256 public outputBps = 10_000;

    constructor(MockERC20 token_) {
        token = token_;
    }

    function setOutputBps(uint256 next) external {
        outputBps = next;
    }

    function deposit() external payable returns (uint256 amount) {
        amount = msg.value * outputBps / 10_000;
        token.mint(msg.sender, amount);
    }
}

contract MockCurve {
    MockWETH public immutable weth;
    MockERC20 public immutable superToken;
    uint256 public inputBps = 10_001;

    constructor(MockWETH weth_, MockERC20 superToken_) {
        weth = weth_;
        superToken = superToken_;
    }

    function setInputBps(uint256 next) external {
        inputBps = next;
    }

    function coins(uint256 index) external view returns (address) {
        return index == 0 ? address(weth) : address(superToken);
    }

    function get_dx(int128 i, int128 j, uint256 dy) external view returns (uint256) {
        require(i == 1 && j == 0, "direction");
        return dy * inputBps / 10_000;
    }

    function get_dy(int128 i, int128 j, uint256 dx) external view returns (uint256) {
        require(i == 1 && j == 0, "direction");
        return dx * 10_000 / inputBps;
    }

    function exchange(int128 i, int128 j, uint256 dx, uint256 minDy) external {
        require(i == 1 && j == 0, "direction");
        superToken.transferFrom(msg.sender, address(this), dx);
        uint256 dy = dx * 10_000 / inputBps;
        require(dy >= minDy, "slippage");
        weth.transfer(msg.sender, dy);
    }
}

contract MockBasePaint {
    uint256 public today = 1_001;
    uint256 public openEditionPrice = 0.0026 ether;
    mapping(address => mapping(uint256 => uint256)) public balanceOf;

    function setToday(uint256 next) external {
        today = next;
    }

    function setOpenEditionPrice(uint256 next) external {
        openEditionPrice = next;
    }

    function mint(uint256 day, address to, uint256 amount) external payable {
        require(day + 1 == today, "wrong day");
        require(msg.value == amount * openEditionPrice, "wrong price");
        balanceOf[to][day] += amount;
        _accept(address(0), to, day, amount);
    }

    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata) external {
        require(msg.sender == from, "not holder");
        balanceOf[from][id] -= amount;
        balanceOf[to][id] += amount;
        _accept(from, to, id, amount);
    }

    function safeBatchTransferFrom(
        address from,
        address to,
        uint256[] calldata ids,
        uint256[] calldata amounts,
        bytes calldata
    ) external {
        require(msg.sender == from, "not holder");
        require(ids.length == amounts.length, "length");
        for (uint256 i; i < ids.length; ++i) {
            balanceOf[from][ids[i]] -= amounts[i];
            balanceOf[to][ids[i]] += amounts[i];
        }
        if (to.code.length != 0) {
            bytes4 response = IERC1155Receiver(to).onERC1155BatchReceived(msg.sender, from, ids, amounts, "");
            require(response == IERC1155Receiver.onERC1155BatchReceived.selector, "rejected");
        }
    }

    function _accept(address from, address to, uint256 id, uint256 amount) internal {
        if (to.code.length != 0) {
            bytes4 response = IERC1155Receiver(to).onERC1155Received(msg.sender, from, id, amount, "");
            require(response == IERC1155Receiver.onERC1155Received.selector, "rejected");
        }
    }
}

contract MockRewards is MockERC20("BasePaint Rewards", "BPR"), IERC1155Receiver {
    MockBasePaint public immutable basePaint;
    bool public failMint;

    constructor(MockBasePaint basePaint_) {
        basePaint = basePaint_;
    }

    function setFailMint(bool next) external {
        failMint = next;
    }

    function mintLatest(address sendMintsTo, uint256 count, address sendRewardsTo) external payable {
        require(!failMint, "forced mint failure");
        uint256 day = basePaint.today() - 1;
        basePaint.mint{ value: msg.value }(day, address(this), count);
        basePaint.safeTransferFrom(address(this), sendMintsTo, day, count, "");
        if (sendRewardsTo != address(0)) mint(sendRewardsTo, msg.value / 100);
    }

    function cashOut(address) external pure { }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }
}

contract MockSmartVault is IERC1155Receiver {
    mapping(address => bool) public isModuleEnabled;

    function enableModule(address module) external {
        isModuleEnabled[module] = true;
    }

    function disableModule(address module) external {
        isModuleEnabled[module] = false;
    }

    function executeFromModule(Call[] calldata calls) external {
        require(isModuleEnabled[msg.sender], "module disabled");
        for (uint256 i; i < calls.length; ++i) {
            (bool success, bytes memory result) = calls[i].target.call{ value: calls[i].value }(calls[i].data);
            if (!success) {
                assembly ("memory-safe") {
                    revert(add(result, 0x20), mload(result))
                }
            }
        }
    }

    function ownerCall(address target, uint256 value, bytes calldata data)
        external
        returns (bytes memory result)
    {
        bool success;
        (success, result) = target.call{ value: value }(data);
        if (!success) {
            assembly ("memory-safe") {
                revert(add(result, 0x20), mload(result))
            }
        }
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    receive() external payable { }
}

/// @notice Same wiring as MockSmartVault, but deliberately has no payable receive/fallback, so a
///         bare `.call{value}("")` (e.g. YieldCollectorModuleV2's ETH residual sweep) reverts.
///         Used to prove a module cannot be bricked by a vault that won't accept a plain ETH push.
contract MockRejectingSmartVault is IERC1155Receiver {
    mapping(address => bool) public isModuleEnabled;

    function enableModule(address module) external {
        isModuleEnabled[module] = true;
    }

    function disableModule(address module) external {
        isModuleEnabled[module] = false;
    }

    function executeFromModule(Call[] calldata calls) external {
        require(isModuleEnabled[msg.sender], "module disabled");
        for (uint256 i; i < calls.length; ++i) {
            (bool success, bytes memory result) = calls[i].target.call{ value: calls[i].value }(calls[i].data);
            if (!success) {
                assembly ("memory-safe") {
                    revert(add(result, 0x20), mload(result))
                }
            }
        }
    }

    function ownerCall(address target, uint256 value, bytes calldata data)
        external
        returns (bytes memory result)
    {
        bool success;
        (success, result) = target.call{ value: value }(data);
        if (!success) {
            assembly ("memory-safe") {
                revert(add(result, 0x20), mload(result))
            }
        }
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    // Deliberately no receive()/fallback(): a plain ETH push reverts with no data.
}

contract MockArtRecipient is IERC1155Receiver {
    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }
}

contract MockRejectingRecipient is IERC1155Receiver {
    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert("reject single");
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert("reject batch");
    }
}

interface IPassActions {
    function buy() external payable;
    function claimBanked(uint256[] calldata dayIds) external;
    function rageQuit() external;
    function withdraw() external;
    function withdraw(address to) external;
}

/// @notice Can own and operate the pass but deliberately rejects every ERC-1155 delivery.
contract MockRejectingPassHolder is IERC1155Receiver {
    bool public acceptsArt;
    bool public acceptsEth = true;

    function setAcceptsArt(bool accepts) external {
        acceptsArt = accepts;
    }

    function setAcceptsEth(bool accepts) external {
        acceptsEth = accepts;
    }

    function buyPass(address pass) external payable {
        IPassActions(pass).buy{ value: msg.value }();
    }

    function claimPassBacklog(address pass, uint256[] calldata dayIds) external {
        IPassActions(pass).claimBanked(dayIds);
    }

    function rageQuitPass(address pass) external {
        IPassActions(pass).rageQuit();
    }

    function withdrawFromPass(address pass) external {
        IPassActions(pass).withdraw();
    }

    function withdrawFromPassTo(address pass, address to) external {
        IPassActions(pass).withdraw(to);
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata)
        external
        view
        returns (bytes4)
    {
        if (acceptsArt) return IERC1155Receiver.onERC1155Received.selector;
        revert("reject single");
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        view
        returns (bytes4)
    {
        if (acceptsArt) return IERC1155Receiver.onERC1155BatchReceived.selector;
        revert("reject batch");
    }

    receive() external payable {
        if (!acceptsEth) revert("reject eth");
    }
}
