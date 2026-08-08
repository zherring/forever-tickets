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

// src/ForeverTicketPool.sol

/// @notice A capped-supply, flat-price, non-transferable ticket pool whose pooled Aave escrow
///         yield mints BasePaints. Every mint draws one 14-day "pick" that can be redeemed
///         against any banked canvas in the shared vault.
/// @dev Compressed Base-mainnet beta, sibling of ForeverCollectorPass. Unaudited.
contract ForeverTicketPool is IERC1155Receiver {
    using SafeTransferLib for address;

    uint256 public constant MAX_TICKETS = 1000;
    uint256 public constant MAX_TICKET_PRICE = 0.026 ether;
    uint256 public constant DEFAULT_TICKET_PRICE = 0.0026 ether;
    uint256 public constant DEFAULT_MAX_TICKETS = 100;
    uint256 public constant ELIGIBILITY_DELAY = 24 hours;
    uint256 public constant PICK_WINDOW = 14 days;
    uint256 public constant REVEAL_DELAY = 10;
    uint16 public constant MAX_DRAW_REARMS = 3;
    uint256 public constant MAX_DRAW_EDITIONS = 10;
    uint256 public constant MAX_CLAIM_BATCH = 32;
    uint256 public constant MAX_RAGEQUIT_BATCH = 100;
    uint256 public constant AAVE_RECEIPT_ROUNDING_TOLERANCE = 10;
    uint256 public constant AAVE_ROUNDING_RESERVE_ETH = 1 gwei;
    uint256 public constant INITIAL_REVIEW_PERIOD = 90 days;

    address public immutable smartVault;
    IBasePaint public immutable basePaint;
    address public immutable basePaintRewards;
    IWETH public immutable weth;
    IAaveAToken public immutable aWeth;
    IAavePool public immutable aavePool;
    uint256 public immutable reviewAt;

    uint256 public ticketPrice;
    uint256 public maxTickets;
    uint256 public roundingReserveFloor;

    address public collectionModule;
    bool public moduleAuthorizationConsumed;

    struct Ticket {
        address owner;
        uint64 purchaseTime;
        uint128 principal;
    }

    uint256 public nextTicketId = 1;
    mapping(uint256 ticketId => Ticket) public tickets;
    uint256[] public liveTicketIds;
    mapping(uint256 ticketId => uint256 slotPlusOne) public ticketSlot;
    uint256 public activatedCount;
    uint256 public totalTicketPrincipal;

    mapping(address account => uint256 amount) public claimablePrincipal;
    uint256 public totalClaimablePrincipal;

    mapping(uint256 day => uint256 amount) public inventory;
    uint256 public totalInventory;

    struct PendingDraw {
        uint64 createdAt;
        uint64 revealBlock;
        uint32 editions;
        uint16 reArms;
    }

    PendingDraw public pendingDraw;
    uint256 public drawNonce;
    uint256 public latestPickExpiry;

    struct Pick {
        address owner;
        uint64 expiresAt;
    }

    Pick[] public picks;
    mapping(uint256 pickId => bool spent) public pickSpent;
    uint256 public livePickCount;

    struct DeliveryExpectation {
        uint256 day;
        uint256 amount;
        bool active;
    }

    DeliveryExpectation public deliveryExpectation;
    bool internal _donationInFlight;

    bool public experimentEnded;
    uint256 public endedAt;
    uint256 private _entered;

    event ModuleAuthorized(address indexed module);
    event TicketConfigUpdated(uint256 ticketPrice, uint256 maxTickets);
    event TicketsPurchased(
        address indexed buyer, uint256 count, uint128 principalPerTicket, uint256[] ticketIds
    );
    event TicketsRageQuit(address indexed owner, uint256 count, uint256 principal);
    event Withdrawn(address indexed account, uint256 principal);
    event RoundingReserveFunded(uint256 ethIn, uint256 aWethReceived);
    event ArtBanked(uint256 indexed day, uint256 amount, uint256 dayInventory, uint256 totalInventory);
    event ArtDonated(uint256 indexed day, uint256 amount, uint256 totalInventory);
    event DrawDepositPrepared(uint256 indexed day, uint256 amount);
    event PendingDrawCreated(uint256 indexed day, uint256 editions, uint256 revealBlock);
    event DrawReArmed(uint256 newRevealBlock);
    event DrawSkipped(uint256 editions);
    event DrawResolved(uint256 editions, uint256 eligibleTickets, bytes32 seedHash);
    event PickWon(uint256 indexed pickId, uint256 indexed ticketId, address indexed owner, uint256 expiresAt);
    event CanvasClaimed(address indexed owner, address indexed to, uint256 indexed pickId, uint256 day);
    event EscrowYieldHarvested(address indexed smartVault, uint256 amount);
    event ExperimentEnded(uint256 endedAt);
    event LeftoverArtSwept(uint256 indexed day, uint256 amount);

    error Unauthorized();
    error InvalidAddress();
    error InvalidAmount();
    error NonTransferable();
    error Reentrancy();
    error Insolvent();
    error ModuleAlreadyAuthorized();
    error ModuleMismatch();
    error UnexpectedERC1155();
    error UnexpectedDelivery();
    error NothingToClaim();
    error UnexpectedReceipt(uint256 expected, uint256 received);
    error ExperimentIsEnded();
    error ExperimentNotEnded();
    error InvalidConfig();
    error TicketCapExceeded();
    error TicketBatchTooLarge();
    error ReserveNotFunded();
    error ClaimBatchTooLarge();
    error DrawPending();
    error NoPendingDraw();
    error DrawNotReady();
    error PickAlreadySpent();
    error PickExpired();
    error SweepTooEarly();
    error AlreadyFunded();

    modifier nonReentrant() {
        if (_entered != 0) revert Reentrancy();
        _entered = 1;
        _;
        _entered = 0;
    }

    modifier whenExperimentActive() {
        if (experimentEnded) revert ExperimentIsEnded();
        _;
    }

    constructor(
        address smartVault_,
        address basePaint_,
        address basePaintRewards_,
        address weth_,
        address aWeth_,
        address aavePool_
    ) {
        if (
            smartVault_ == address(0) || smartVault_.code.length == 0 || basePaint_ == address(0)
                || basePaintRewards_ == address(0) || weth_ == address(0) || aWeth_ == address(0)
                || aavePool_ == address(0)
        ) revert InvalidAddress();
        if (
            basePaint_.code.length == 0 || basePaintRewards_.code.length == 0 || weth_.code.length == 0
                || aWeth_.code.length == 0 || aavePool_.code.length == 0
        ) revert InvalidAddress();

        smartVault = smartVault_;
        basePaint = IBasePaint(basePaint_);
        basePaintRewards = basePaintRewards_;
        weth = IWETH(weth_);
        aWeth = IAaveAToken(aWeth_);
        aavePool = IAavePool(aavePool_);
        reviewAt = block.timestamp + INITIAL_REVIEW_PERIOD;
        ticketPrice = DEFAULT_TICKET_PRICE;
        maxTickets = DEFAULT_MAX_TICKETS;
        if (
            IAaveAToken(aWeth_).UNDERLYING_ASSET_ADDRESS() != weth_ || IAaveAToken(aWeth_).POOL() != aavePool_
        ) revert ModuleMismatch();
    }

    // ---------------------------------------------------------------------
    // SmartVault-only configuration
    // ---------------------------------------------------------------------

    /// @notice Tunes ticket price/supply within the hard-coded beta ceilings.
    function setTicketConfig(uint256 price, uint256 max) external {
        if (msg.sender != smartVault) revert Unauthorized();
        if (price == 0 || price > MAX_TICKET_PRICE || max == 0 || max > MAX_TICKETS) revert InvalidConfig();
        if (max < liveTicketIds.length) revert InvalidConfig();
        // Cutting the price while tickets are live would sell newcomers the same draw odds for
        // less principal, diluting the holders already in. Raise freely; cut only between cohorts.
        if (price < ticketPrice && liveTicketIds.length != 0) revert InvalidConfig();

        ticketPrice = price;
        maxTickets = max;
        emit TicketConfigUpdated(price, max);
    }

    function authorizeModule(address module) external whenExperimentActive {
        if (msg.sender != smartVault) revert Unauthorized();
        if (moduleAuthorizationConsumed) revert ModuleAlreadyAuthorized();
        if (module == address(0) || module.code.length == 0) revert InvalidAddress();

        IYieldCollectorModuleV2View candidate = IYieldCollectorModuleV2View(module);
        if (address(candidate.pool()) != address(this) || address(candidate.smartVault()) != smartVault) {
            revert ModuleMismatch();
        }
        moduleAuthorizationConsumed = true;
        collectionModule = module;
        emit ModuleAuthorized(module);
    }

    /// @notice One-time top-up that absorbs Aave's sub-wei receipt rounding so solvency checks
    ///         never flap on dust.
    function fundRoundingReserve() external payable nonReentrant {
        if (msg.sender != smartVault) revert Unauthorized();
        if (roundingReserveFloor != 0) revert AlreadyFunded();
        if (msg.value != AAVE_ROUNDING_RESERVE_ETH) revert InvalidAmount();

        uint256 received = _supplyETH(msg.value);
        if (received == 0 || _difference(received, msg.value) > AAVE_RECEIPT_ROUNDING_TOLERANCE) {
            revert UnexpectedReceipt(msg.value, received);
        }
        roundingReserveFloor = received;
        emit RoundingReserveFunded(msg.value, received);
        _assertSolvent();
    }

    /// @notice Pulls SmartVault-held BasePaint editions into the vault as pure surplus inventory
    ///         (no picks are minted). SmartVault must have approved this pool as an ERC1155
    ///         operator on the BasePaint contract beforehand.
    function donateArt(uint256 day, uint256 amount) external nonReentrant {
        if (msg.sender != smartVault) revert Unauthorized();
        if (day == 0 || amount == 0) revert InvalidAmount();
        if (_donationInFlight) revert UnexpectedDelivery();

        _donationInFlight = true;
        basePaint.safeTransferFrom(smartVault, address(this), day, amount, "");
        if (_donationInFlight) revert UnexpectedDelivery();
        _assertSolvent();
    }

    /// @notice Permanently stops new ticket sales and new draw deposits. Rage-quit, withdrawals,
    ///         draw resolution and pick claims all remain open so nobody is left stranded.
    function endExperiment() external nonReentrant {
        if (msg.sender != smartVault) revert Unauthorized();
        if (experimentEnded) revert ExperimentIsEnded();

        experimentEnded = true;
        endedAt = block.timestamp;
        emit ExperimentEnded(endedAt);
    }

    /// @notice Sweeps remaining vault inventory to the SmartVault once every outstanding pick
    ///         has had its full 14-day shopping window to claim it.
    function sweepLeftoverArt(uint256[] calldata dayIds) external nonReentrant {
        if (msg.sender != smartVault) revert Unauthorized();
        if (!experimentEnded) revert ExperimentNotEnded();
        // An unresolved draw already banked its editions into inventory but has not yet stamped
        // latestPickExpiry; sweeping now would strip the art its winners will be picked against.
        if (pendingDraw.editions != 0) revert DrawPending();
        uint256 sweepGate = endedAt + PICK_WINDOW;
        if (latestPickExpiry > sweepGate) sweepGate = latestPickExpiry;
        if (block.timestamp <= sweepGate) revert SweepTooEarly();
        if (dayIds.length == 0) revert NothingToClaim();
        if (dayIds.length > MAX_CLAIM_BATCH) revert ClaimBatchTooLarge();

        for (uint256 i; i < dayIds.length; ++i) {
            uint256 day = dayIds[i];
            uint256 amount = inventory[day];
            if (amount != 0) {
                inventory[day] = 0;
                totalInventory -= amount;
                basePaint.safeTransferFrom(address(this), smartVault, day, amount, "");
                emit LeftoverArtSwept(day, amount);
            }
        }
        _assertSolvent();
    }

    // ---------------------------------------------------------------------
    // Module-only
    // ---------------------------------------------------------------------

    /// @notice Arms the expected mint receipt for the module's upcoming collect. Only one draw
    ///         deposit (and thus one PendingDraw) is ever outstanding at a time.
    function prepareDrawDeposit(uint256 day, uint256 amount) external whenExperimentActive {
        if (msg.sender != collectionModule) revert Unauthorized();
        // The pool bounds its own draw size rather than trusting the module's caps: resolveDraw
        // mints one pick per edition, so an unbounded amount would be an unbounded loop.
        if (
            liveTicketIds.length == 0 || day == 0 || amount == 0 || amount > MAX_DRAW_EDITIONS
                || deliveryExpectation.active
        ) {
            revert UnexpectedDelivery();
        }
        if (pendingDraw.editions != 0) revert DrawPending();

        deliveryExpectation = DeliveryExpectation({ day: day, amount: amount, active: true });
        emit DrawDepositPrepared(day, amount);
    }

    // ---------------------------------------------------------------------
    // Tickets
    // ---------------------------------------------------------------------

    function buyTickets(uint256 count)
        external
        payable
        whenExperimentActive
        nonReentrant
        returns (uint256[] memory ticketIds)
    {
        if (count == 0) revert InvalidAmount();
        if (liveTicketIds.length + count > maxTickets) revert TicketCapExceeded();

        uint256 price = ticketPrice;
        uint256 required = price * count;
        if (msg.value != required) revert InvalidAmount();
        // The 1-wei-scale rounding reserve must exist before any refundable principal is escrowed,
        // or Aave's aToken rounding could later push a withdrawal below the solvency line.
        if (roundingReserveFloor == 0) revert ReserveNotFunded();

        uint256 received = _supplyETH(required);
        if (received == 0 || _difference(received, required) > AAVE_RECEIPT_ROUNDING_TOLERANCE) {
            revert UnexpectedReceipt(required, received);
        }
        uint128 perTicket = uint128(received / count);
        // A price so low that the batch floors to zero per ticket would take payment and record
        // no refundable stake at all.
        if (perTicket == 0) revert InvalidAmount();

        ticketIds = new uint256[](count);
        for (uint256 i; i < count; ++i) {
            uint256 ticketId = nextTicketId++;
            tickets[ticketId] =
                Ticket({ owner: msg.sender, purchaseTime: uint64(block.timestamp), principal: perTicket });
            liveTicketIds.push(ticketId);
            ticketSlot[ticketId] = liveTicketIds.length;
            ticketIds[i] = ticketId;
        }
        totalTicketPrincipal += uint256(perTicket) * count;

        emit TicketsPurchased(msg.sender, count, perTicket, ticketIds);
        _assertSolvent();
    }

    /// @notice Burns the caller's tickets and credits their principal as a pull-payable claim.
    function rageQuit(uint256[] calldata ticketIds) external nonReentrant {
        uint256 count = ticketIds.length;
        if (count == 0 || count > MAX_RAGEQUIT_BATCH) revert TicketBatchTooLarge();
        // Freeze the entrant set while a draw is awaiting resolution: rage-quitting after the
        // reveal blockhash is public would let a holder re-roll the winner. resolveDraw is
        // permissionless, so an exiting holder can always resolve first, then quit.
        if (pendingDraw.editions != 0) revert DrawPending();

        uint256 principalSum;
        for (uint256 i; i < count; ++i) {
            uint256 ticketId = ticketIds[i];
            Ticket memory t = tickets[ticketId];
            if (t.owner != msg.sender) revert Unauthorized();

            _removeTicket(ticketId);
            delete tickets[ticketId];
            principalSum += t.principal;
        }

        totalTicketPrincipal -= principalSum;
        claimablePrincipal[msg.sender] += principalSum;
        totalClaimablePrincipal += principalSum;

        emit TicketsRageQuit(msg.sender, count, principalSum);
        _assertSolvent();
    }

    /// @notice Pulls the caller's claimable Aave-backed principal.
    function withdraw() public nonReentrant {
        _withdraw(msg.sender);
    }

    /// @notice The same withdrawal to an explicit recipient, for claimants that reject plain ETH.
    function withdraw(address to) external nonReentrant {
        _withdraw(to);
    }

    function _withdraw(address to) internal {
        if (to == address(0)) revert InvalidAddress();
        uint256 principal = claimablePrincipal[msg.sender];
        if (principal == 0) revert InvalidAmount();

        claimablePrincipal[msg.sender] = 0;
        totalClaimablePrincipal -= principal;

        uint256 withdrawn = aavePool.withdraw(address(weth), principal, address(this));
        if (withdrawn != principal) revert UnexpectedReceipt(principal, withdrawn);
        weth.withdraw(principal);
        to.safeTransferETH(principal);

        _assertSolvent();
        emit Withdrawn(msg.sender, principal);
    }

    /// @dev Two-step partition removal: an activated victim is first swapped into the tail of
    ///      the activated region (shrinking `activatedCount`), then whatever now sits at the
    ///      victim's slot (always inside the pending region) is swap-and-popped normally. Both
    ///      regions stay contiguous and `ticketSlot` (slot+1 encoding) is kept in lockstep.
    function _removeTicket(uint256 ticketId) internal {
        uint256 slotPlusOne = ticketSlot[ticketId];
        if (slotPlusOne == 0) revert Unauthorized();
        uint256 slot = slotPlusOne - 1;

        if (slot < activatedCount) {
            uint256 activatedTail = activatedCount - 1;
            if (slot != activatedTail) {
                uint256 movedId = liveTicketIds[activatedTail];
                liveTicketIds[slot] = movedId;
                ticketSlot[movedId] = slot + 1;
                liveTicketIds[activatedTail] = ticketId;
                ticketSlot[ticketId] = activatedTail + 1;
            }
            activatedCount -= 1;
            slot = activatedTail;
        }

        uint256 lastIndex = liveTicketIds.length - 1;
        if (slot != lastIndex) {
            uint256 movedId = liveTicketIds[lastIndex];
            liveTicketIds[slot] = movedId;
            ticketSlot[movedId] = slot + 1;
        }
        liveTicketIds.pop();
        delete ticketSlot[ticketId];
    }

    // ---------------------------------------------------------------------
    // Draws
    // ---------------------------------------------------------------------

    /// @notice Permissionlessly resolves the outstanding draw once its reveal block has passed.
    /// @dev Re-arms (rather than reverting) if the reveal blockhash fell out of the 256-block
    ///      window or came back zero, so a stalled sequencer can never brick resolution.
    function resolveDraw() external nonReentrant {
        PendingDraw memory draw = pendingDraw;
        if (draw.editions == 0) revert NoPendingDraw();
        if (block.number <= draw.revealBlock) revert DrawNotReady();

        // Skipping needs no randomness, so it is decided before the blockhash is consulted.
        // Eligibility is fixed at draw creation and can never improve with time, so a draw with
        // no eligible ticket must terminate here — otherwise it would re-arm forever below and,
        // with rageQuit frozen while a draw is pending, freeze every holder's principal.
        _activateEligibleTickets(draw.createdAt);
        if (activatedCount == 0) {
            delete pendingDraw;
            emit DrawSkipped(draw.editions);
            return;
        }

        bytes32 h = blockhash(draw.revealBlock);
        if (block.number > draw.revealBlock + 256 || h == bytes32(0)) {
            if (draw.reArms >= MAX_DRAW_REARMS) {
                // Bound the re-roll grind: a resolver who declines unfavorable seeds cannot
                // reset the commit-reveal indefinitely. Editions stay as claimable inventory.
                delete pendingDraw;
                emit DrawSkipped(draw.editions);
                return;
            }
            pendingDraw.revealBlock = uint64(block.number + REVEAL_DELAY);
            pendingDraw.reArms = draw.reArms + 1;
            emit DrawReArmed(pendingDraw.revealBlock);
            return;
        }

        uint32 editions = draw.editions;
        uint256 nonce = drawNonce;
        delete pendingDraw;
        // Draws stay resolvable after shutdown, so the sweep gate must outlast the newest pick.
        if (block.timestamp + PICK_WINDOW > latestPickExpiry) {
            latestPickExpiry = block.timestamp + PICK_WINDOW;
        }

        for (uint256 e; e < editions; ++e) {
            uint256 winnerIndex = uint256(keccak256(abi.encode(_deriveSeed(h, nonce), e))) % activatedCount;
            uint256 winnerId = liveTicketIds[winnerIndex];
            address owner = tickets[winnerId].owner;
            uint64 expiresAt = uint64(block.timestamp + PICK_WINDOW);

            picks.push(Pick({ owner: owner, expiresAt: expiresAt }));
            uint256 pickId = picks.length - 1;
            livePickCount += 1;
            emit PickWon(pickId, winnerId, owner, expiresAt);
        }

        emit DrawResolved(editions, activatedCount, h);
    }

    /// @dev Single Lomuto-style partition sweep over the pending region, moving every ticket
    ///      purchased at least `ELIGIBILITY_DELAY` before the draw was created to the front.
    function _activateEligibleTickets(uint256 cutoff) internal {
        uint256 len = liveTicketIds.length;
        uint256 boundary = activatedCount;

        for (uint256 i = activatedCount; i < len; ++i) {
            uint256 ticketId = liveTicketIds[i];
            if (uint256(tickets[ticketId].purchaseTime) + ELIGIBILITY_DELAY <= cutoff) {
                if (i != boundary) {
                    uint256 otherId = liveTicketIds[boundary];
                    liveTicketIds[boundary] = ticketId;
                    ticketSlot[ticketId] = boundary + 1;
                    liveTicketIds[i] = otherId;
                    ticketSlot[otherId] = i + 1;
                }
                boundary += 1;
            }
        }
        activatedCount = boundary;
    }

    /// @dev Single VRF-swap seam: today this just re-hashes the commit-to-future blockhash, but
    ///      a future upgrade can replace this with a VRF/oracle-derived seed without touching
    ///      any other draw-resolution logic.
    function _deriveSeed(bytes32 h, uint256 nonce) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(h, nonce)));
    }

    // ---------------------------------------------------------------------
    // Picks
    // ---------------------------------------------------------------------

    /// @notice Claims any banked canvas for the given day against an unspent, unexpired pick.
    function claimCanvas(uint256 pickId, uint256 day) external nonReentrant {
        _claimCanvas(pickId, day, msg.sender);
    }

    /// @notice The same claim, delivered to an explicit recipient.
    function claimCanvas(uint256 pickId, uint256 day, address to) external nonReentrant {
        _claimCanvas(pickId, day, to);
    }

    function _claimCanvas(uint256 pickId, uint256 day, address to) internal {
        if (to == address(0)) revert InvalidAddress();
        if (pickId >= picks.length) revert Unauthorized();

        Pick memory pick = picks[pickId];
        if (pick.owner != msg.sender) revert Unauthorized();
        if (pickSpent[pickId]) revert PickAlreadySpent();
        if (block.timestamp > pick.expiresAt) revert PickExpired();

        uint256 amount = inventory[day];
        if (amount == 0) revert NothingToClaim();

        pickSpent[pickId] = true;
        livePickCount -= 1;
        inventory[day] = amount - 1;
        totalInventory -= 1;

        basePaint.safeTransferFrom(address(this), to, day, 1, "");
        emit CanvasClaimed(msg.sender, to, pickId, day);
    }

    // ---------------------------------------------------------------------
    // Yield
    // ---------------------------------------------------------------------

    /// @notice Cumulative escrow yield ever harvested to the SmartVault, regardless of caller.
    ///         Lets YieldCollectorModuleV2 credit escrow yield harvested out-of-band (e.g. by a
    ///         permissionless caller front-running collectBasePaints) instead of losing track of
    ///         it the moment it lands as vault-liquid WETH.
    uint256 public cumulativeEscrowHarvested;

    function availableEscrowYield() public view returns (uint256) {
        uint256 balance = aWeth.balanceOf(address(this));
        uint256 reserved = totalTicketPrincipal + totalClaimablePrincipal + roundingReserveFloor;
        return balance > reserved ? balance - reserved : 0;
    }

    /// @notice Permissionlessly sends only measured aWETH growth to the SmartVault as WETH.
    function harvestEscrowYield() external nonReentrant returns (uint256 amount) {
        amount = availableEscrowYield();
        if (amount == 0) return 0;
        uint256 withdrawn = aavePool.withdraw(address(weth), amount, smartVault);
        if (withdrawn != amount) revert UnexpectedReceipt(amount, withdrawn);
        cumulativeEscrowHarvested += withdrawn;
        _assertSolvent();
        emit EscrowYieldHarvested(smartVault, amount);
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function liveTicketCount() external view returns (uint256) {
        return liveTicketIds.length;
    }

    /// @dev O(N) over live tickets; RPC-only, never call on-chain.
    function ticketIdsOf(address owner) external view returns (uint256[] memory ids) {
        uint256 len = liveTicketIds.length;
        uint256 count;
        for (uint256 i; i < len; ++i) {
            if (tickets[liveTicketIds[i]].owner == owner) count += 1;
        }
        ids = new uint256[](count);
        uint256 j;
        for (uint256 i; i < len; ++i) {
            uint256 id = liveTicketIds[i];
            if (tickets[id].owner == owner) ids[j++] = id;
        }
    }

    /// @dev O(N) over all-time picks; RPC-only, never call on-chain.
    function pickIdsOf(address owner) external view returns (uint256[] memory ids) {
        uint256 len = picks.length;
        uint256 count;
        for (uint256 i; i < len; ++i) {
            if (picks[i].owner == owner && !pickSpent[i]) count += 1;
        }
        ids = new uint256[](count);
        uint256 j;
        for (uint256 i; i < len; ++i) {
            if (picks[i].owner == owner && !pickSpent[i]) ids[j++] = i;
        }
    }

    /// @notice Keeper-facing status the resolver can gate `resolveDraw()` calls on.
    function resolveStatus()
        external
        view
        returns (bool pending, bool ready, bool expired, bool hasEligible)
    {
        PendingDraw memory draw = pendingDraw;
        if (draw.editions == 0) return (false, false, false, false);

        pending = true;
        ready = block.number > draw.revealBlock;
        expired = ready
            && (block.number > draw.revealBlock + 256 || blockhash(draw.revealBlock) == bytes32(0));

        if (activatedCount > 0) {
            hasEligible = true;
        } else {
            uint256 len = liveTicketIds.length;
            for (uint256 i = activatedCount; i < len; ++i) {
                if (uint256(tickets[liveTicketIds[i]].purchaseTime) + ELIGIBILITY_DELAY <= draw.createdAt) {
                    hasEligible = true;
                    break;
                }
            }
        }
    }

    function isSolvent() public view returns (bool) {
        return aWeth.balanceOf(address(this)) >= totalTicketPrincipal + totalClaimablePrincipal;
    }

    // ---------------------------------------------------------------------
    // ERC1155 receiver
    // ---------------------------------------------------------------------

    function onERC1155Received(address operator, address from, uint256 id, uint256 value, bytes calldata)
        external
        returns (bytes4)
    {
        if (msg.sender != address(basePaint)) revert UnexpectedERC1155();

        if (operator == address(this)) {
            if (!_donationInFlight || from != smartVault || id == 0 || value == 0) {
                revert UnexpectedDelivery();
            }
            _donationInFlight = false;
            inventory[id] += value;
            totalInventory += value;
            emit ArtDonated(id, value, totalInventory);
            return this.onERC1155Received.selector;
        }

        if (experimentEnded) revert ExperimentIsEnded();
        DeliveryExpectation memory expected = deliveryExpectation;
        if (
            !expected.active || operator != basePaintRewards || from != basePaintRewards || id != expected.day
                || value != expected.amount || value > type(uint32).max
        ) revert UnexpectedDelivery();

        delete deliveryExpectation;
        inventory[id] += value;
        totalInventory += value;
        emit ArtBanked(id, value, inventory[id], totalInventory);

        uint64 revealBlock = uint64(block.number + REVEAL_DELAY);
        pendingDraw = PendingDraw({
            createdAt: uint64(block.timestamp),
            revealBlock: revealBlock,
            editions: uint32(value),
            reArms: 0
        });
        drawNonce += 1;
        emit PendingDrawCreated(id, value, revealBlock);

        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert UnexpectedDelivery();
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 || interfaceId == 0x4e2312e0;
    }

    // ---------------------------------------------------------------------
    // Internal helpers
    // ---------------------------------------------------------------------

    function _supplyETH(uint256 amount) internal returns (uint256 received) {
        uint256 beforeBalance = aWeth.balanceOf(address(this));
        weth.deposit{ value: amount }();
        address(weth).safeApprove(address(aavePool), 0);
        address(weth).safeApprove(address(aavePool), amount);
        aavePool.supply(address(weth), amount, address(this), 0);
        address(weth).safeApprove(address(aavePool), 0);
        received = aWeth.balanceOf(address(this)) - beforeBalance;
    }

    function _assertSolvent() internal view {
        if (!isSolvent()) revert Insolvent();
    }

    function _difference(uint256 a, uint256 b) internal pure returns (uint256) {
        return a > b ? a - b : b - a;
    }

    receive() external payable {
        if (msg.sender != address(weth)) revert InvalidAmount();
    }
}
