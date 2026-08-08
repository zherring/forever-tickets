// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// src/interfaces/ExternalInterfaces.sol

struct Call {
    address target;
    uint256 value;
    bytes data;
}

interface ISmartVault {
    function executeFromModule(Call[] calldata calls) external;
    function enableModule(address module) external;
    function disableModule(address module) external;
    function isModuleEnabled(address module) external view returns (bool);
}

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IWETH is IERC20 {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

interface IAavePool {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
    function withdraw(address asset, uint256 amount, address to) external returns (uint256);
}

interface IAaveAToken is IERC20 {
    function UNDERLYING_ASSET_ADDRESS() external view returns (address);
    function POOL() external view returns (address);
}

interface IBasePaint {
    function today() external view returns (uint256);
    function openEditionPrice() external view returns (uint256);
    function balanceOf(address account, uint256 id) external view returns (uint256);
    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata data)
        external;
    function safeBatchTransferFrom(
        address from,
        address to,
        uint256[] calldata ids,
        uint256[] calldata amounts,
        bytes calldata data
    ) external;
}

interface IBasePaintRewards is IERC20 {
    function mintLatest(address sendMintsTo, uint256 count, address sendRewardsTo) external payable;
    function cashOut(address account) external;
}

interface IERC1155Receiver {
    function onERC1155Received(address operator, address from, uint256 id, uint256 value, bytes calldata data)
        external
        returns (bytes4);

    function onERC1155BatchReceived(
        address operator,
        address from,
        uint256[] calldata ids,
        uint256[] calldata values,
        bytes calldata data
    ) external returns (bytes4);
}

// src/libraries/SafeTransferLib.sol

library SafeTransferLib {
    error TokenCallFailed(address token, bytes data);
    error ETHTransferFailed(address recipient, uint256 amount);

    function safeTransfer(address token, address to, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(0xa9059cbb, to, amount));
    }

    function safeTransferFrom(address token, address from, address to, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(0x23b872dd, from, to, amount));
    }

    function safeApprove(address token, address spender, uint256 amount) internal {
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
    }

    function safeTransferETH(address to, uint256 amount) internal {
        (bool success,) = to.call{ value: amount }("");
        if (!success) revert ETHTransferFailed(to, amount);
    }

    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TokenCallFailed(token, data);
        (bool success, bytes memory result) = token.call(data);
        if (!success || (result.length != 0 && !abi.decode(result, (bool)))) {
            revert TokenCallFailed(token, data);
        }
    }
}

// src/interfaces/PoolInterfaces.sol

interface IForeverTicketPool {
    function smartVault() external view returns (address);
    function experimentEnded() external view returns (bool);
    function liveTicketCount() external view returns (uint256);
    function availableEscrowYield() external view returns (uint256);
    function cumulativeEscrowHarvested() external view returns (uint256);
    function harvestEscrowYield() external returns (uint256 amount);
    function prepareDrawDeposit(uint256 day, uint256 amount) external;
    function resolveStatus()
        external
        view
        returns (bool pending, bool ready, bool expired, bool hasEligible);
}

interface IYieldCollectorModuleV2View {
    function smartVault() external view returns (ISmartVault);
    function pool() external view returns (IForeverTicketPool);
}

// src/YieldCollectorModuleV2.sol

/// @notice A fixed-route Splits SmartVault module that spends only measured Aave WETH yield.
/// @dev Compressed Base-mainnet beta. Unaudited and intentionally non-upgradeable.
contract YieldCollectorModuleV2 {
    using SafeTransferLib for address;

    uint256 public constant HARD_MAX_AMOUNT = 0.026 ether;
    uint256 public constant HARD_MAX_EDITIONS = 5;
    uint256 public constant ROLLING_WINDOW = 24 hours;
    uint256 public constant REACTIVATION_DELAY = 1 hours;
    uint256 public constant RECORD_CAPACITY = 5;
    /// @dev Mirrors ForeverTicketPool.AAVE_RECEIPT_ROUNDING_TOLERANCE: the same Aave aToken
    ///      receipt dust tolerance, applied to this module's own pull from Aave in _pullWeth.
    uint256 public constant AAVE_RECEIPT_ROUNDING_TOLERANCE = 10;

    ISmartVault public immutable smartVault;
    IWETH public immutable weth;
    IAaveAToken public immutable aWeth;
    IAavePool public immutable aavePool;
    IBasePaint public immutable basePaint;
    IBasePaintRewards public immutable basePaintRewards;
    IForeverTicketPool public immutable pool;
    address public immutable pauseGuardian;

    uint256 public principalFloor;
    uint256 public maxAmount;
    uint256 public maxEditions;
    bool private _manuallyPaused = true;
    uint256 public unpauseAvailableAt;

    uint256 public cumulativePrincipalFromETH;
    uint256 public cumulativePrincipalFromWETH;
    uint256 public cumulativeTestYieldDeposited;
    uint256 public testYieldOutstanding;
    uint256 public cumulativeTestYieldSpent;
    /// @dev Escrow yield this module has spent, tracked against the pool's
    ///      `cumulativeEscrowHarvested` ledger (see `escrowYieldOutstanding`). Mirrors
    ///      `testYieldOutstanding`/`cumulativeTestYieldSpent`, but for pool-side harvests instead
    ///      of module-side deposits — this is what makes a harvest survive being triggered by
    ///      anyone, at any time, instead of only the module's own same-call harvest.
    uint256 public cumulativeEscrowSpent;
    uint256 public cumulativeCollectedAmount;
    uint256 public cumulativeCollectedEditions;

    struct SpendRecord {
        uint64 timestamp;
        uint8 editions;
        uint128 amount;
    }

    SpendRecord[5] private _spendRecords;
    uint256 private _nextSpendRecord;
    uint256 private _entered;

    struct CollectionQuote {
        uint256 day;
        uint256 amountIn;
        uint256 mintCost;
        uint256 editions;
        uint256 availableYield;
        uint256 amountRemaining;
        uint256 editionsRemaining;
    }

    event PrincipalDepositedETH(uint256 ethIn, uint256 aWethReceived, uint256 newPrincipalFloor);
    event PrincipalDepositedWETH(uint256 requested, uint256 received, uint256 newPrincipalFloor);
    event TestYieldDeposited(uint256 ethIn, uint256 wethReceived, uint256 testYieldOutstanding);
    event PrincipalFloorChanged(uint256 previousFloor, uint256 newFloor, uint256 currentBalance);
    event CollectionPaused(address indexed caller);
    event CollectionUnpaused(uint256 timestamp);
    event CollectionAutoStopped(uint256 currentBalance, uint256 principalFloor);
    event OperationalLimitsUpdated(uint256 maxAmount, uint256 maxEditions);
    event BasePaintsCollected(address indexed caller, uint256 indexed day, uint256 editions, uint256 wethSpent);
    event ResidualReturned(address indexed asset, uint256 amount);
    /// @dev Emitted instead of ResidualReturned when the raw-ETH sweep in _returnResiduals is
    ///      soft-failed (see the comment there) so ops/monitoring can observe stranded dust that
    ///      never made it back to the vault.
    event ResidualStranded(address indexed asset, uint256 amount);

    error Unauthorized();
    error InvalidAddress();
    error InvalidAmount();
    error CollectionIsPaused();
    error CollectionIsActive();
    error ReactivationDelayed(uint256 availableAt);
    error PrincipalViolation(uint256 balance, uint256 floor);
    error PrincipalFloorUnset();
    error OperationalLimitExceeded();
    error NoAffordableEdition();
    error UnexpectedReceipt(uint256 expected, uint256 received);
    error ModuleDisabled();
    error InvalidAaveRoute();
    error PoolMismatch();
    error Reentrancy();
    error ExperimentEnded();

    modifier onlySmartVault() {
        if (msg.sender != address(smartVault)) revert Unauthorized();
        _;
    }

    modifier nonReentrant() {
        if (_entered != 0) revert Reentrancy();
        _entered = 1;
        _;
        _entered = 0;
    }

    modifier whenManuallyPaused() {
        if (!_manuallyPaused) revert CollectionIsActive();
        _;
    }

    constructor(
        address smartVault_,
        address weth_,
        address aWeth_,
        address aavePool_,
        address basePaint_,
        address basePaintRewards_,
        address pool_,
        address pauseGuardian_
    ) {
        if (
            smartVault_ == address(0) || weth_ == address(0) || aWeth_ == address(0)
                || aavePool_ == address(0) || basePaint_ == address(0) || basePaintRewards_ == address(0)
                || pool_ == address(0) || pauseGuardian_ == address(0)
        ) revert InvalidAddress();
        if (
            smartVault_.code.length == 0 || weth_.code.length == 0 || aWeth_.code.length == 0
                || aavePool_.code.length == 0 || basePaint_.code.length == 0
                || basePaintRewards_.code.length == 0 || pool_.code.length == 0
        ) revert InvalidAddress();

        smartVault = ISmartVault(smartVault_);
        weth = IWETH(weth_);
        aWeth = IAaveAToken(aWeth_);
        aavePool = IAavePool(aavePool_);
        basePaint = IBasePaint(basePaint_);
        basePaintRewards = IBasePaintRewards(basePaintRewards_);
        pool = IForeverTicketPool(pool_);
        pauseGuardian = pauseGuardian_;

        if (
            IAaveAToken(aWeth_).UNDERLYING_ASSET_ADDRESS() != weth_ || IAaveAToken(aWeth_).POOL() != aavePool_
        ) revert InvalidAaveRoute();
        if (IForeverTicketPool(pool_).smartVault() != smartVault_) revert PoolMismatch();
        assert(RECORD_CAPACITY >= HARD_MAX_EDITIONS);
    }

    function depositPrincipalETH() external payable onlySmartVault nonReentrant returns (uint256 received) {
        if (msg.value == 0) revert InvalidAmount();
        weth.deposit{ value: msg.value }();
        received = _supplyToVault(msg.value);
        if (received == 0) revert UnexpectedReceipt(msg.value, received);
        principalFloor += received;
        cumulativePrincipalFromETH += received;
        _requireFloorCovered();
        emit PrincipalDepositedETH(msg.value, received, principalFloor);
    }

    function depositPrincipalWETH(uint256 amount)
        external
        onlySmartVault
        nonReentrant
        returns (uint256 received)
    {
        if (amount == 0) revert InvalidAmount();
        _requireModuleEnabled();
        uint256 beforeBalance = weth.balanceOf(address(this));
        _vaultTransfer(address(weth), address(this), amount);
        uint256 pulled = weth.balanceOf(address(this)) - beforeBalance;
        if (pulled != amount) revert UnexpectedReceipt(amount, pulled);
        received = _supplyToVault(pulled);
        if (received == 0) revert UnexpectedReceipt(pulled, received);
        principalFloor += received;
        cumulativePrincipalFromWETH += received;
        _requireFloorCovered();
        emit PrincipalDepositedWETH(amount, received, principalFloor);
    }

    /// @notice SmartVault-only artificial yield for the small-value live mint rehearsal.
    function depositTestYieldETH() external payable onlySmartVault nonReentrant returns (uint256 received) {
        if (msg.value == 0) revert InvalidAmount();
        uint256 beforeBalance = weth.balanceOf(address(this));
        weth.deposit{ value: msg.value }();
        received = weth.balanceOf(address(this)) - beforeBalance;
        address(weth).safeTransfer(address(smartVault), received);
        cumulativeTestYieldDeposited += received;
        testYieldOutstanding += received;
        emit TestYieldDeposited(msg.value, received, testYieldOutstanding);
    }

    function syncPrincipalToBalance() external onlySmartVault whenManuallyPaused {
        uint256 previous = principalFloor;
        uint256 current = aWeth.balanceOf(address(smartVault));
        principalFloor = current;
        if (current < previous) _delayReactivation();
        emit PrincipalFloorChanged(previous, current, current);
    }

    function emergencySetPrincipalFloor(uint256 newFloor) external onlySmartVault whenManuallyPaused {
        uint256 previous = principalFloor;
        uint256 current = aWeth.balanceOf(address(smartVault));
        principalFloor = newFloor;
        if (newFloor < previous) _delayReactivation();
        emit PrincipalFloorChanged(previous, newFloor, current);
    }

    function pauseCollection() external {
        if (msg.sender != address(smartVault) && msg.sender != pauseGuardian) revert Unauthorized();
        _manuallyPaused = true;
        emit CollectionPaused(msg.sender);
    }

    function unpauseCollection() external onlySmartVault {
        if (pool.experimentEnded()) revert ExperimentEnded();
        // A zero floor makes every pre-existing aWETH in the vault look like spendable yield.
        // Force the floor to be recorded before collection can ever start.
        if (principalFloor == 0) revert PrincipalFloorUnset();
        uint256 availableAt = unpauseAvailableAt;
        if (block.timestamp < availableAt) revert ReactivationDelayed(availableAt);
        _requireModuleEnabled();
        _requireFloorCovered();
        _manuallyPaused = false;
        emit CollectionUnpaused(block.timestamp);
    }

    function setOperationalLimits(uint256 maxAmount_, uint256 maxEditions_) external onlySmartVault {
        if (maxAmount_ > HARD_MAX_AMOUNT || maxEditions_ > HARD_MAX_EDITIONS) {
            revert OperationalLimitExceeded();
        }
        maxAmount = maxAmount_;
        maxEditions = maxEditions_;
        emit OperationalLimitsUpdated(maxAmount_, maxEditions_);
    }

    function collectionPaused() public view returns (bool) {
        return
            pool.experimentEnded() || _manuallyPaused || aWeth.balanceOf(address(smartVault)) < principalFloor;
    }

    function manuallyPaused() external view returns (bool) {
        return _manuallyPaused;
    }

    function founderYield() public view returns (uint256) {
        uint256 balance = aWeth.balanceOf(address(smartVault));
        return balance > principalFloor ? balance - principalFloor : 0;
    }

    /// @dev Liquid vault WETH counts toward the budget only up to what this module itself put
    ///      there as rehearsal test yield. Unrelated WETH parked in the vault — an unwound Aave
    ///      position, an unrelated transfer — is not spendable collection budget.
    function creditedTestYield() public view returns (uint256) {
        uint256 liquid = weth.balanceOf(address(smartVault));
        return liquid < testYieldOutstanding ? liquid : testYieldOutstanding;
    }

    /// @dev Escrow yield ever harvested to the vault (by anyone, at any time) minus what this
    ///      module has already spent — the uncapped ledger amount, mirroring
    ///      `testYieldOutstanding`. A harvest that lands via a permissionless direct call to
    ///      `pool.harvestEscrowYield()` shows up here exactly the same as an in-call harvest does.
    function escrowYieldOutstanding() public view returns (uint256) {
        uint256 harvested = pool.cumulativeEscrowHarvested();
        return harvested > cumulativeEscrowSpent ? harvested - cumulativeEscrowSpent : 0;
    }

    /// @dev Liquid-capped escrow credit. Test and escrow credit are drawn from the SAME liquid
    ///      vault WETH pool, so they must not double-count: `creditedTestYield` is given first
    ///      claim on the liquid balance, and this function only credits escrow out of whatever
    ///      liquid remains after that. `creditedTestYield() + creditedEscrowYield()` therefore
    ///      always equals `min(vaultLiquidWeth, testYieldOutstanding + escrowYieldOutstanding)`,
    ///      never more — parked, unrelated WETH still never becomes spendable budget.
    function creditedEscrowYield() public view returns (uint256) {
        uint256 liquid = weth.balanceOf(address(smartVault));
        uint256 testCredit = creditedTestYield();
        uint256 availableLiquidAfterTestCredit = liquid > testCredit ? liquid - testCredit : 0;
        uint256 outstanding = escrowYieldOutstanding();
        return availableLiquidAfterTestCredit < outstanding ? availableLiquidAfterTestCredit : outstanding;
    }

    function availableYield() public view returns (uint256) {
        return founderYield() + creditedTestYield() + creditedEscrowYield() + pool.availableEscrowYield();
    }

    function yieldBreakdown()
        external
        view
        returns (uint256 organicYield, uint256 testYield, uint256 escrowYield, uint256 totalAvailable)
    {
        escrowYield = creditedEscrowYield() + pool.availableEscrowYield();
        testYield = creditedTestYield();
        organicYield = founderYield();
        totalAvailable = organicYield + testYield + escrowYield;
    }

    function spentLast24Hours() public view returns (uint256 amount, uint256 editions) {
        for (uint256 i; i < RECORD_CAPACITY; ++i) {
            SpendRecord memory record = _spendRecords[i];
            if (record.timestamp != 0 && block.timestamp < uint256(record.timestamp) + ROLLING_WINDOW) {
                amount += record.amount;
                editions += record.editions;
            }
        }
    }

    function spendRecords() external view returns (SpendRecord[5] memory) {
        return _spendRecords;
    }

    function quoteCollection() public view returns (CollectionQuote memory quote) {
        quote.availableYield = availableYield();
        uint256 liveTickets = pool.liveTicketCount();
        uint256 today = basePaint.today();
        quote.day = today == 0 ? 0 : today - 1;

        (uint256 spentAmount, uint256 spentEditions) = spentLast24Hours();
        quote.amountRemaining = maxAmount > spentAmount ? maxAmount - spentAmount : 0;
        quote.editionsRemaining = maxEditions > spentEditions ? maxEditions - spentEditions : 0;

        (bool drawPending,,,) = pool.resolveStatus();

        if (
            collectionPaused() || maxAmount == 0 || maxEditions == 0 || quote.day == 0 || liveTickets == 0
                || drawPending || quote.availableYield == 0 || quote.amountRemaining == 0
                || quote.editionsRemaining == 0 || !smartVault.isModuleEnabled(address(this))
        ) return quote;

        uint256 price = basePaint.openEditionPrice();
        if (price == 0) return quote;
        uint256 affordable = quote.availableYield / price;
        uint256 byAmount = quote.amountRemaining / price;
        uint256 editions = quote.editionsRemaining;
        if (affordable < editions) editions = affordable;
        if (byAmount < editions) editions = byAmount;
        if (editions == 0) return quote;

        quote.editions = editions;
        quote.mintCost = price * editions;
        quote.amountIn = quote.mintCost;
    }

    function collectBasePaints() external nonReentrant returns (CollectionQuote memory quote) {
        if (pool.experimentEnded()) revert ExperimentEnded();
        if (_manuallyPaused) revert CollectionIsPaused();
        _requireModuleEnabled();

        uint256 vaultPrincipalBefore = aWeth.balanceOf(address(smartVault));
        if (vaultPrincipalBefore < principalFloor) {
            _manuallyPaused = true;
            emit CollectionAutoStopped(vaultPrincipalBefore, principalFloor);
            return quote;
        }

        quote = quoteCollection();
        if (quote.editions == 0) revert NoAffordableEdition();

        // Pull pool escrow yield into the vault before fixed vault calls. Zero yield is a no-op.
        // The pool tracks cumulative escrow harvested regardless of caller (cumulativeEscrowHarvested),
        // so a permissionless harvest that ran before this call and this call's own harvest both
        // converge to the same `escrowYieldOutstanding()` afterward — nothing harvested is ever
        // budget-invisible, whether it landed in this call or an earlier, unrelated one.
        pool.harvestEscrowYield();
        pool.prepareDrawDeposit(quote.day, quote.editions);

        // Combined liquid credit measured AFTER the harvest above. Test and escrow credit share
        // the same liquid WETH pool (see creditedEscrowYield), so summing the two capped views
        // rather than the two ledgers directly is what keeps this from ever exceeding actual
        // liquid balance or crediting unrelated parked WETH.
        uint256 liquidCap = creditedTestYield() + creditedEscrowYield();
        uint256 fromLiquid = _pullWeth(quote.mintCost, liquidCap);
        weth.withdraw(quote.mintCost);
        basePaintRewards.mintLatest{ value: quote.mintCost }(
            address(pool), quote.editions, address(smartVault)
        );

        _returnResiduals();
        uint256 vaultPrincipalAfter = aWeth.balanceOf(address(smartVault));
        if (vaultPrincipalAfter < principalFloor) {
            revert PrincipalViolation(vaultPrincipalAfter, principalFloor);
        }

        _recordSpend(quote.mintCost, quote.editions);
        // Attribute the liquid spend deterministically: escrow credit first — it is
        // participant-derived and should cycle back into mints promptly — then test credit.
        // fromLiquid never exceeds creditedTestYield() + creditedEscrowYield() <=
        // testYieldOutstanding + escrowYieldOutstanding(), so this always attributes fromLiquid
        // in full between the two ledgers.
        uint256 escrowOutstanding = escrowYieldOutstanding();
        uint256 escrowSpent = fromLiquid < escrowOutstanding ? fromLiquid : escrowOutstanding;
        if (escrowSpent != 0) cumulativeEscrowSpent += escrowSpent;

        uint256 remainingLiquid = fromLiquid - escrowSpent;
        uint256 testSpent = remainingLiquid < testYieldOutstanding ? remainingLiquid : testYieldOutstanding;
        if (testSpent != 0) {
            testYieldOutstanding -= testSpent;
            cumulativeTestYieldSpent += testSpent;
        }
        cumulativeCollectedAmount += quote.mintCost;
        cumulativeCollectedEditions += quote.editions;

        emit BasePaintsCollected(msg.sender, quote.day, quote.editions, quote.mintCost);
    }

    function _supplyToVault(uint256 amount) internal returns (uint256 received) {
        uint256 beforeBalance = aWeth.balanceOf(address(smartVault));
        address(weth).safeApprove(address(aavePool), 0);
        address(weth).safeApprove(address(aavePool), amount);
        aavePool.supply(address(weth), amount, address(smartVault), 0);
        address(weth).safeApprove(address(aavePool), 0);
        received = aWeth.balanceOf(address(smartVault)) - beforeBalance;
    }

    /// @dev Only pulls the liquid vault WETH that was actually measured into the budget —
    ///      `liquidCap` — funding the rest from Aave, so parked WETH is never touched.
    function _pullWeth(uint256 amount, uint256 liquidCap) internal returns (uint256 fromLiquid) {
        uint256 beforeBalance = weth.balanceOf(address(this));
        uint256 liquid = weth.balanceOf(address(smartVault));
        uint256 cap = liquid < liquidCap ? liquid : liquidCap;
        fromLiquid = cap < amount ? cap : amount;
        if (fromLiquid != 0) _vaultTransfer(address(weth), address(this), fromLiquid);

        uint256 remaining = amount - fromLiquid;
        if (remaining != 0) {
            Call[] memory calls = new Call[](1);
            calls[0] = Call({
                target: address(aavePool),
                value: 0,
                data: abi.encodeCall(IAavePool.withdraw, (address(weth), remaining, address(this)))
            });
            smartVault.executeFromModule(calls);
        }
        uint256 received = weth.balanceOf(address(this)) - beforeBalance;
        // Mirrors the pool's AAVE_RECEIPT_ROUNDING_TOLERANCE: tolerate a few wei of Aave aToken
        // receipt dust instead of a byte-exact match. A short receipt is safe to tolerate here —
        // it is not silently absorbed anywhere. `weth.withdraw(quote.mintCost)` runs immediately
        // after this call and requires the module to actually hold `amount` in WETH, so if
        // `received` ever really lands short, that call reverts the whole transaction (nothing is
        // spent, nothing is stranded, the ledgers this call would have updated are untouched).
        // This tolerance only prevents a spurious `UnexpectedReceipt` revert on harmless dust that
        // in practice never manifests here today — the vault-liquid leg above is a plain ERC20
        // transfer (never rounds) and Aave withdrawals of an explicit amount are already
        // byte-exact elsewhere in this codebase (ForeverTicketPool.withdraw) — while staying
        // consistent with the pool's own tolerance pattern if that ever changes.
        if (_difference(received, amount) > AAVE_RECEIPT_ROUNDING_TOLERANCE) {
            revert UnexpectedReceipt(amount, received);
        }
    }

    function _difference(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    function _vaultTransfer(address token, address recipient, uint256 amount) internal {
        Call[] memory calls = new Call[](1);
        calls[0] =
            Call({ target: token, value: 0, data: abi.encodeCall(IERC20.transfer, (recipient, amount)) });
        smartVault.executeFromModule(calls);
    }

    function _returnResiduals() internal {
        uint256 wethResidual = weth.balanceOf(address(this));
        if (wethResidual != 0) {
            // WETH is a known-good ERC20; a failed transfer here is a genuine anomaly, so it
            // stays reverting (safeTransfer) rather than being softened like the ETH leg below.
            address(weth).safeTransfer(address(smartVault), wethResidual);
            emit ResidualReturned(address(weth), wethResidual);
        }
        uint256 ethResidual = address(this).balance;
        if (ethResidual != 0) {
            // Deliberately non-reverting, unlike the WETH leg above: this balance can be credited
            // by a SELFDESTRUCT-forced transfer, which sets address(this).balance directly without
            // ever invoking receive(). That means this dust is not always something the module
            // chose to accept, and the out-of-scope Splits SmartVault's exact accept/reject
            // behavior for a bare ETH push is not something this module controls or can rely on.
            // A vault that reverts on plain ETH pushes must not be able to brick every future
            // collectBasePaints() call just by existing, so the sweep is attempted best-effort and
            // any leftover dust is simply left in the module rather than bricking collection.
            (bool success,) = address(smartVault).call{ value: ethResidual }("");
            if (success) {
                emit ResidualReturned(address(0), ethResidual);
            } else {
                emit ResidualStranded(address(0), ethResidual);
            }
        }
    }

    function _recordSpend(uint256 amount, uint256 editions) internal {
        (uint256 spentAmount, uint256 spentEditions) = spentLast24Hours();
        if (spentAmount + amount > maxAmount || spentAmount + amount > HARD_MAX_AMOUNT) {
            revert OperationalLimitExceeded();
        }
        if (spentEditions + editions > maxEditions || spentEditions + editions > HARD_MAX_EDITIONS) {
            revert OperationalLimitExceeded();
        }

        _spendRecords[_nextSpendRecord] = SpendRecord({
            timestamp: uint64(block.timestamp), editions: uint8(editions), amount: uint128(amount)
        });
        _nextSpendRecord = (_nextSpendRecord + 1) % RECORD_CAPACITY;
    }

    function _requireModuleEnabled() internal view {
        if (!smartVault.isModuleEnabled(address(this))) revert ModuleDisabled();
    }

    function _requireFloorCovered() internal view {
        uint256 balance = aWeth.balanceOf(address(smartVault));
        if (balance < principalFloor) revert PrincipalViolation(balance, principalFloor);
    }

    function _delayReactivation() internal {
        uint256 next = block.timestamp + REACTIVATION_DELAY;
        if (next > unpauseAvailableAt) unpauseAvailableAt = next;
    }

    receive() external payable {
        if (msg.sender != address(weth)) revert Unauthorized();
    }
}
