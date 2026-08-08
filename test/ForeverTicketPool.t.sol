// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { ForeverTicketPool } from "../src/ForeverTicketPool.sol";
import { IERC1155Receiver } from "../src/interfaces/ExternalInterfaces.sol";
import { TestBaseV2 } from "./utils/TestBaseV2.sol";
import {
    MockAToken,
    MockAavePool,
    MockArtRecipient,
    MockBasePaint,
    MockRejectingRecipient,
    MockRewards,
    MockSmartVault,
    MockWETH
} from "./mocks/Mocks.sol";

/// @notice Stands in for the not-yet-built YieldCollectorModuleV2: exposes the exact two-call
///         sequence (arm the expectation, then trigger the mint) a real module would perform,
///         so the pool's module-facing surface can be exercised end to end.
contract PoolCollectHarness {
    ForeverTicketPool public immutable pool;
    MockBasePaint public immutable basePaint;
    MockRewards public immutable rewards;
    address public immutable smartVault;

    constructor(ForeverTicketPool pool_, MockBasePaint basePaint_, MockRewards rewards_, address smartVault_) {
        pool = pool_;
        basePaint = basePaint_;
        rewards = rewards_;
        smartVault = smartVault_;
    }

    function collect(uint256 editions) external payable {
        uint256 day = basePaint.today() - 1;
        pool.prepareDrawDeposit(day, editions);
        rewards.mintLatest{ value: msg.value }(address(pool), editions, smartVault);
    }
}

/// @notice A module-shaped stub whose `pool()`/`smartVault()` deliberately point at the wrong
///         addresses, used only to exercise authorizeModule's cross-check.
contract MismatchedModuleHarness {
    function pool() external pure returns (address) {
        return address(0xBEEF);
    }

    function smartVault() external pure returns (address) {
        return address(0xBEEF);
    }
}

/// @notice A minimal ERC1155-ish BasePaint stand-in that (unlike MockBasePaint) supports
///         operator approvals, needed to exercise donateArt's genuine pull (pool-as-operator)
///         against a SmartVault-held balance without touching the shared, approval-less
///         MockBasePaint used everywhere else.
contract MockApprovableBasePaint {
    uint256 public today = 1_001;
    uint256 public openEditionPrice = 0.0026 ether;
    mapping(address => mapping(uint256 => uint256)) public balanceOf;
    mapping(address => mapping(address => bool)) public isApprovedForAll;

    function mintTo(address to, uint256 id, uint256 amount) external {
        balanceOf[to][id] += amount;
    }

    function setApprovalForAll(address operator, bool approved) external {
        isApprovedForAll[msg.sender][operator] = approved;
    }

    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata) external {
        require(msg.sender == from || isApprovedForAll[from][msg.sender], "not approved");
        balanceOf[from][id] -= amount;
        balanceOf[to][id] += amount;
        if (to.code.length != 0) {
            bytes4 response = IERC1155Receiver(to).onERC1155Received(msg.sender, from, id, amount, "");
            require(response == IERC1155Receiver.onERC1155Received.selector, "rejected");
        }
    }

    function safeBatchTransferFrom(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
    {
        revert("unsupported");
    }
}

contract ForeverTicketPoolTest is TestBaseV2 {
    ForeverTicketPool internal pool;
    MockWETH internal weth;
    MockAToken internal aWeth;
    MockAavePool internal aavePool;
    MockBasePaint internal basePaint;
    MockRewards internal rewards;
    MockSmartVault internal vault;
    PoolCollectHarness internal module;

    address internal alice;
    address internal bob;
    address internal carol;

    function setUp() public {
        vm.warp(365 days);
        vm.roll(10_000);
        alice = vm.addr(0xA11CE);
        bob = vm.addr(0xB0B);
        carol = vm.addr(0xCA501);
        vm.deal(alice, 1000 ether);
        vm.deal(bob, 1000 ether);
        vm.deal(carol, 1000 ether);
        vm.deal(address(this), 1000 ether);

        weth = new MockWETH();
        aWeth = new MockAToken(address(weth));
        aavePool = new MockAavePool(weth, aWeth);
        aWeth.setPool(address(aavePool));
        basePaint = new MockBasePaint();
        rewards = new MockRewards(basePaint);
        vault = new MockSmartVault();

        pool = new ForeverTicketPool(
            address(vault), address(basePaint), address(rewards), address(weth), address(aWeth), address(aavePool)
        );
        module = new PoolCollectHarness(pool, basePaint, rewards, address(vault));
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.authorizeModule, (address(module))));
    }

    // ---------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------

    function _buyTickets(address who, uint256 count) internal returns (uint256[] memory ids) {
        _ensureReserveFunded();
        uint256 price = pool.ticketPrice();
        vm.prank(who);
        ids = pool.buyTickets{ value: price * count }(count);
    }

    function _ensureReserveFunded() internal {
        if (pool.roundingReserveFloor() == 0) {
            vm.deal(address(vault), address(vault).balance + 1 gwei);
            vault.ownerCall(address(pool), 1 gwei, abi.encodeCall(pool.fundRoundingReserve, ()));
        }
    }

    function _collect(uint256 editions) internal {
        uint256 cost = basePaint.openEditionPrice() * editions;
        module.collect{ value: cost }(editions);
    }

    function _resolveWithHash(bytes32 hash) internal {
        (, uint64 revealBlock,,) = pool.pendingDraw();
        vm.roll(uint256(revealBlock) + 1);
        vm.setBlockhash(revealBlock, hash);
        pool.resolveDraw();
    }

    function _assertPartitionInvariant() internal view {
        uint256 len = pool.liveTicketCount();
        for (uint256 i; i < len; ++i) {
            uint256 id = pool.liveTicketIds(i);
            assertEq(pool.ticketSlot(id), i + 1);
        }
    }

    function _deployDonationPool() internal returns (ForeverTicketPool pool2, MockApprovableBasePaint art2) {
        art2 = new MockApprovableBasePaint();
        pool2 = new ForeverTicketPool(
            address(vault), address(art2), address(rewards), address(weth), address(aWeth), address(aavePool)
        );
    }

    // ---------------------------------------------------------------------
    // buyTickets: exact payment, cap, config gating
    // ---------------------------------------------------------------------

    function testBuyTicketsExactPaymentSucceeds() public {
        uint256 price = pool.ticketPrice();
        uint256[] memory ids = _buyTickets(alice, 3);
        assertEq(ids.length, 3);
        assertEq(pool.liveTicketCount(), 3);
        assertEq(pool.totalTicketPrincipal(), price * 3);
        assertTrue(pool.isSolvent());
        _assertPartitionInvariant();
    }

    function testFuzzBuyTicketsRequiresExactPayment(uint256 count, uint256 offset, bool over) public {
        count = bound(count, 1, 20);
        uint256 price = pool.ticketPrice();
        uint256 required = price * count;
        uint256 wrongAmount;
        if (over) {
            offset = bound(offset, 1, 1 ether);
            wrongAmount = required + offset;
        } else {
            offset = bound(offset, 1, required);
            wrongAmount = required - offset;
        }
        vm.deal(alice, wrongAmount + 1 ether);
        vm.expectRevert(ForeverTicketPool.InvalidAmount.selector);
        vm.prank(alice);
        pool.buyTickets{ value: wrongAmount }(count);
    }

    function testBuyTicketsZeroCountReverts() public {
        vm.expectRevert(ForeverTicketPool.InvalidAmount.selector);
        vm.prank(alice);
        pool.buyTickets{ value: 0 }(0);
    }

    function testBuyTicketsCapExceededReverts() public {
        uint256 max = pool.maxTickets();
        _buyTickets(alice, max);
        assertEq(pool.liveTicketCount(), max);

        uint256 price = pool.ticketPrice();
        vm.expectRevert(ForeverTicketPool.TicketCapExceeded.selector);
        vm.prank(bob);
        pool.buyTickets{ value: price }(1);
    }

    function testBuyTicketsBatchPrincipalAccountingIsExact() public {
        uint256 price = pool.ticketPrice();
        uint256 count = 7;
        uint256[] memory ids = _buyTickets(alice, count);

        uint256 sum;
        for (uint256 i; i < ids.length; ++i) {
            (, , uint128 principal) = pool.tickets(ids[i]);
            assertEq(uint256(principal), price);
            sum += principal;
        }
        assertEq(sum, price * count);
        assertEq(pool.totalTicketPrincipal(), sum);
        assertEq(pool.availableEscrowYield(), 0);
        assertTrue(pool.isSolvent());
    }

    function testBuyTicketsBlockedAfterExperimentEnded() public {
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        uint256 price = pool.ticketPrice();
        vm.expectRevert(ForeverTicketPool.ExperimentIsEnded.selector);
        vm.prank(alice);
        pool.buyTickets{ value: price }(1);
    }

    // ---------------------------------------------------------------------
    // Adversarial-review regressions (H-1, H-2, M-2)
    // ---------------------------------------------------------------------

    function testBuyRequiresFundedReserve() public {
        ForeverTicketPool fresh = new ForeverTicketPool(
            address(vault), address(basePaint), address(rewards), address(weth), address(aWeth), address(aavePool)
        );
        uint256 price = fresh.ticketPrice();
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(ForeverTicketPool.ReserveNotFunded.selector);
        fresh.buyTickets{ value: price }(1);
    }

    function testRageQuitBlockedWhileDrawPending() public {
        uint256[] memory ids = _buyTickets(alice, 2);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);

        vm.prank(alice);
        vm.expectRevert(ForeverTicketPool.DrawPending.selector);
        pool.rageQuit(ids);

        // resolveDraw is permissionless, so the exit path is always resolve-then-quit.
        _resolveWithHash(keccak256("h1"));
        vm.prank(alice);
        pool.rageQuit(ids);
        vm.prank(alice);
        pool.withdraw();
        assertTrue(pool.isSolvent());
    }

    function testSweepBlockedWhileDrawUnresolved() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(2);
        uint256 day = basePaint.today() - 1;

        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        vm.warp(pool.endedAt() + pool.PICK_WINDOW() + 1);

        uint256[] memory dayIds = new uint256[](1);
        dayIds[0] = day;
        vm.expectRevert(ForeverTicketPool.DrawPending.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));

        // Once resolved, the winner holds real picks and the sweep waits out their window.
        _resolveWithHash(keccak256("h2"));
        assertEq(pool.pickIdsOf(alice).length, 2);
        vm.warp(pool.latestPickExpiry() + 1);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));
        assertTrue(pool.isSolvent());
    }

    function testPoolRejectsOversizedDraw() public {
        _buyTickets(alice, 1);
        uint256 day = basePaint.today() - 1;
        uint256 tooMany = pool.MAX_DRAW_EDITIONS() + 1;

        vm.expectRevert(ForeverTicketPool.UnexpectedDelivery.selector);
        vm.prank(address(module));
        pool.prepareDrawDeposit(day, tooMany);
    }

    function testPoolAcceptsDrawAtItsOwnCap() public {
        _buyTickets(alice, 1);
        uint256 day = basePaint.today() - 1;
        // Hoisted: a view call in the argument list would consume the prank.
        uint256 cap = pool.MAX_DRAW_EDITIONS();

        vm.prank(address(module));
        pool.prepareDrawDeposit(day, cap);

        (, uint256 armed,) = pool.deliveryExpectation();
        assertEq(armed, cap);
    }

    function testTicketPriceCannotBeCutWhileTicketsAreLive() public {
        _buyTickets(alice, 1);
        uint256 price = pool.ticketPrice();

        vm.expectRevert(ForeverTicketPool.InvalidConfig.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (price - 1, 100)));

        // Raising is always allowed; cutting is fine again once nobody is holding.
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (price * 2, 100)));
        assertEq(pool.ticketPrice(), price * 2);
    }

    /// @dev The `perTicket == 0` guard in buyTickets is defensive: at par Aave receipts it is
    ///      unreachable, since msg.value = price * count >= count. This pins the boundary
    ///      behaviour it protects — every ticket keeps a non-zero refundable stake.
    function testMinimumPriceStillRecordsRefundablePrincipal() public {
        _ensureReserveFunded();
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (1, 100)));

        vm.prank(alice);
        uint256[] memory ids = pool.buyTickets{ value: 2 }(2);
        for (uint256 i; i < ids.length; ++i) {
            (,, uint128 principal) = pool.tickets(ids[i]);
            assertGt(uint256(principal), 0);
        }
        assertEq(pool.totalTicketPrincipal(), 2);
        assertTrue(pool.isSolvent());
    }

    function testIneligibleDrawSkipsImmediatelyAndFreesExits() public {
        // A draw created while every ticket is younger than ELIGIBILITY_DELAY can never gain an
        // eligible entrant, so it must terminate rather than re-arm forever with exits frozen.
        uint256[] memory ids = _buyTickets(alice, 1);
        _collect(1);

        (,, uint32 editions,) = pool.pendingDraw();
        assertEq(uint256(editions), 1);
        vm.prank(alice);
        vm.expectRevert(ForeverTicketPool.DrawPending.selector);
        pool.rageQuit(ids);

        // Past the blockhash window, where the old ordering would have re-armed indefinitely.
        (, uint64 revealBlock,,) = pool.pendingDraw();
        vm.roll(uint256(revealBlock) + 300);
        pool.resolveDraw();

        (,, uint32 afterEditions,) = pool.pendingDraw();
        assertEq(uint256(afterEditions), 0);
        assertEq(pool.livePickCount(), 0);
        assertEq(pool.totalInventory(), 1); // editions survive as claimable surplus

        vm.prank(alice);
        pool.rageQuit(ids);
        vm.prank(alice);
        pool.withdraw();
        assertTrue(pool.isSolvent());
    }

    function testReArmsAreCappedThenDrawSkips() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);

        for (uint256 i; i < pool.MAX_DRAW_REARMS(); ++i) {
            (, uint64 revealBlock,, uint16 reArms) = pool.pendingDraw();
            assertEq(uint256(reArms), i);
            vm.roll(uint256(revealBlock) + 300); // blockhash gone -> re-arm
            pool.resolveDraw();
            (,, uint32 stillPending,) = pool.pendingDraw();
            assertEq(uint256(stillPending), 1);
        }

        // One more expiry past the cap terminates the draw instead of granting another re-roll.
        (, uint64 finalReveal,,) = pool.pendingDraw();
        vm.roll(uint256(finalReveal) + 300);
        pool.resolveDraw();

        (,, uint32 cleared,) = pool.pendingDraw();
        assertEq(uint256(cleared), 0);
        assertEq(pool.livePickCount(), 0);
        assertEq(pool.totalInventory(), 1);
        assertTrue(pool.isSolvent());
    }

    // ---------------------------------------------------------------------
    // setTicketConfig gating and bounds
    // ---------------------------------------------------------------------

    function testSetTicketConfigNonVaultReverts() public {
        vm.expectRevert(ForeverTicketPool.Unauthorized.selector);
        vm.prank(alice);
        pool.setTicketConfig(0.001 ether, 50);
    }

    function testSetTicketConfigRejectsZeroPrice() public {
        vm.expectRevert(ForeverTicketPool.InvalidConfig.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (0, 50)));
    }

    function testSetTicketConfigRejectsPriceAboveCeiling() public {
        uint256 ceiling = pool.MAX_TICKET_PRICE();
        vm.expectRevert(ForeverTicketPool.InvalidConfig.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (ceiling + 1, 50)));
    }

    function testSetTicketConfigRejectsMaxAboveHardCap() public {
        uint256 hardCap = pool.MAX_TICKETS();
        vm.expectRevert(ForeverTicketPool.InvalidConfig.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (0.001 ether, hardCap + 1)));
    }

    function testSetTicketConfigRejectsMaxBelowLiveCount() public {
        _buyTickets(alice, 5);
        vm.expectRevert(ForeverTicketPool.InvalidConfig.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (0.001 ether, 4)));
    }

    function testSetTicketConfigUpdatesState() public {
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (0.005 ether, 200)));
        assertEq(pool.ticketPrice(), 0.005 ether);
        assertEq(pool.maxTickets(), 200);
    }

    // ---------------------------------------------------------------------
    // rageQuit / withdraw
    // ---------------------------------------------------------------------

    function testRageQuitCreditsPrincipalAndRemovesTicket() public {
        uint256[] memory ids = _buyTickets(alice, 1);
        uint256 principalBefore = pool.totalTicketPrincipal();

        vm.prank(alice);
        pool.rageQuit(ids);

        assertEq(pool.liveTicketCount(), 0);
        assertEq(pool.totalTicketPrincipal(), 0);
        assertEq(pool.claimablePrincipal(alice), principalBefore);
        assertEq(pool.ticketSlot(ids[0]), 0);
        assertTrue(pool.isSolvent());
    }

    function testRageQuitRejectsNonOwner() public {
        uint256[] memory ids = _buyTickets(alice, 1);
        vm.expectRevert(ForeverTicketPool.Unauthorized.selector);
        vm.prank(bob);
        pool.rageQuit(ids);
    }

    function testRageQuitBatchTooLargeReverts() public {
        uint256[] memory ids = new uint256[](101);
        vm.expectRevert(ForeverTicketPool.TicketBatchTooLarge.selector);
        vm.prank(alice);
        pool.rageQuit(ids);
    }

    function testRageQuitEmptyBatchReverts() public {
        uint256[] memory ids = new uint256[](0);
        vm.expectRevert(ForeverTicketPool.TicketBatchTooLarge.selector);
        vm.prank(alice);
        pool.rageQuit(ids);
    }

    function testWithdrawNothingReverts() public {
        vm.expectRevert(ForeverTicketPool.InvalidAmount.selector);
        vm.prank(alice);
        pool.withdraw();
    }

    function testWithdrawToZeroAddressReverts() public {
        uint256[] memory ids = _buyTickets(alice, 1);
        vm.prank(alice);
        pool.rageQuit(ids);
        vm.expectRevert(ForeverTicketPool.InvalidAddress.selector);
        vm.prank(alice);
        pool.withdraw(address(0));
    }

    function testWithdrawPaysOutFullPrincipal() public {
        uint256 price = pool.ticketPrice();
        uint256[] memory ids = _buyTickets(alice, 2);
        vm.prank(alice);
        pool.rageQuit(ids);

        uint256 before = alice.balance;
        vm.prank(alice);
        pool.withdraw();
        assertEq(alice.balance - before, price * 2);
        assertTrue(pool.isSolvent());
    }

    // ---------------------------------------------------------------------
    // Partition round-trip invariants
    // ---------------------------------------------------------------------

    function testPartitionPendingRegionSwapAndPop() public {
        uint256[] memory ids = _buyTickets(alice, 5);
        uint256 victim = ids[2];

        uint256[] memory quitIds = new uint256[](1);
        quitIds[0] = victim;
        vm.prank(alice);
        pool.rageQuit(quitIds);

        assertEq(pool.liveTicketCount(), 4);
        assertEq(pool.ticketSlot(victim), 0);
        _assertPartitionInvariant();
    }

    function testPartitionActivatedAndPendingRegionsStaySeparateAfterQuit() public {
        uint256[] memory firstBatch = _buyTickets(alice, 3);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        _resolveWithHash(keccak256("partition-seed"));
        assertEq(pool.activatedCount(), 3);

        // Buy more tickets after the draw: these land in the pending region.
        uint256[] memory secondBatch = _buyTickets(bob, 2);
        assertEq(pool.liveTicketCount(), 5);

        // Quit an activated ticket: activatedCount must shrink, pending region stays intact.
        uint256[] memory quitActivated = new uint256[](1);
        quitActivated[0] = firstBatch[1];
        vm.prank(alice);
        pool.rageQuit(quitActivated);
        assertEq(pool.activatedCount(), 2);
        assertEq(pool.liveTicketCount(), 4);
        _assertPartitionInvariant();

        // Quit a pending ticket: activatedCount must be unaffected.
        uint256[] memory quitPending = new uint256[](1);
        quitPending[0] = secondBatch[0];
        vm.prank(bob);
        pool.rageQuit(quitPending);
        assertEq(pool.activatedCount(), 2);
        assertEq(pool.liveTicketCount(), 3);
        _assertPartitionInvariant();
    }

    // ---------------------------------------------------------------------
    // ERC1155 receiver gating
    // ---------------------------------------------------------------------

    function testReceiverRejectsCallerOtherThanBasePaint() public {
        vm.expectRevert(ForeverTicketPool.UnexpectedERC1155.selector);
        vm.prank(alice);
        pool.onERC1155Received(address(rewards), address(rewards), 1, 1, "");
    }

    function testReceiverModulePathRejectsWithoutActiveExpectation() public {
        _buyTickets(alice, 1);
        vm.prank(address(basePaint));
        vm.expectRevert(ForeverTicketPool.UnexpectedDelivery.selector);
        pool.onERC1155Received(address(rewards), address(rewards), 1_000, 1, "");
    }

    function testReceiverModulePathRejectsWrongOperator() public {
        _buyTickets(alice, 1);
        uint256 day = basePaint.today() - 1;
        vm.prank(address(module));
        pool.prepareDrawDeposit(day, 1);

        vm.prank(address(basePaint));
        vm.expectRevert(ForeverTicketPool.UnexpectedDelivery.selector);
        pool.onERC1155Received(alice, address(rewards), day, 1, "");
    }

    function testReceiverModulePathRejectsMismatchedAmount() public {
        _buyTickets(alice, 1);
        uint256 day = basePaint.today() - 1;
        vm.prank(address(module));
        pool.prepareDrawDeposit(day, 1);

        vm.prank(address(basePaint));
        vm.expectRevert(ForeverTicketPool.UnexpectedDelivery.selector);
        pool.onERC1155Received(address(rewards), address(rewards), day, 2, "");
    }

    function testReceiverModulePathRejectsAfterExperimentEnded() public {
        _buyTickets(alice, 1);
        uint256 day = basePaint.today() - 1;
        vm.prank(address(module));
        pool.prepareDrawDeposit(day, 1);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));

        vm.prank(address(basePaint));
        vm.expectRevert(ForeverTicketPool.ExperimentIsEnded.selector);
        pool.onERC1155Received(address(rewards), address(rewards), day, 1, "");
    }

    function testReceiverModulePathHappyPathCreatesPendingDraw() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(2);

        uint256 day = basePaint.today() - 1;
        assertEq(pool.inventory(day), 2);
        assertEq(pool.totalInventory(), 2);
        (uint64 createdAt,, uint32 editions,) = pool.pendingDraw();
        assertEq(uint256(editions), 2);
        assertEq(uint256(createdAt), block.timestamp);
    }

    function testReceiverDonationPathRejectsWhenFlagNotArmed() public {
        vm.prank(address(basePaint));
        vm.expectRevert(ForeverTicketPool.UnexpectedDelivery.selector);
        pool.onERC1155Received(address(pool), address(vault), 1, 1, "");
    }

    function testBatchReceiveAlwaysReverts() public {
        uint256[] memory ids = new uint256[](1);
        uint256[] memory amounts = new uint256[](1);
        vm.expectRevert(ForeverTicketPool.UnexpectedDelivery.selector);
        pool.onERC1155BatchReceived(address(this), address(this), ids, amounts, "");
    }

    // ---------------------------------------------------------------------
    // donateArt
    // ---------------------------------------------------------------------

    function testDonateArtNonVaultReverts() public {
        vm.expectRevert(ForeverTicketPool.Unauthorized.selector);
        vm.prank(alice);
        pool.donateArt(1_000, 1);
    }

    function testDonateArtZeroAmountReverts() public {
        vm.expectRevert(ForeverTicketPool.InvalidAmount.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.donateArt, (1_000, 0)));
    }

    function testDonateArtJuicesInventoryWithoutPicks() public {
        (ForeverTicketPool pool2, MockApprovableBasePaint art2) = _deployDonationPool();
        uint256 day = 5_000;
        art2.mintTo(address(vault), day, 3);

        vm.prank(address(vault));
        art2.setApprovalForAll(address(pool2), true);

        vm.prank(address(vault));
        pool2.donateArt(day, 3);

        assertEq(pool2.inventory(day), 3);
        assertEq(pool2.totalInventory(), 3);
        assertEq(pool2.livePickCount(), 0);
        assertTrue(pool2.isSolvent());
    }

    function testDonateArtWithoutPriorApprovalReverts() public {
        (ForeverTicketPool pool2, MockApprovableBasePaint art2) = _deployDonationPool();
        uint256 day = 5_001;
        art2.mintTo(address(vault), day, 1);

        vm.expectRevert();
        vm.prank(address(vault));
        pool2.donateArt(day, 1);
    }

    // ---------------------------------------------------------------------
    // Draw resolution
    // ---------------------------------------------------------------------

    function testResolveDrawRevertsWithoutPendingDraw() public {
        vm.expectRevert(ForeverTicketPool.NoPendingDraw.selector);
        pool.resolveDraw();
    }

    function testResolveDrawRevertsBeforeRevealBlock() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);

        vm.expectRevert(ForeverTicketPool.DrawNotReady.selector);
        pool.resolveDraw();
    }

    function testResolveDrawReArmsOnZeroHash() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);

        (, uint64 revealBlock,,) = pool.pendingDraw();
        vm.roll(uint256(revealBlock) + 1);
        vm.setBlockhash(revealBlock, bytes32(0));
        pool.resolveDraw();

        (, uint64 newRevealBlock, uint32 editions,) = pool.pendingDraw();
        assertEq(uint256(editions), 1);
        assertGt(uint256(newRevealBlock), uint256(revealBlock));
        assertEq(pool.livePickCount(), 0);
    }

    function testResolveDrawReArmsAfterWindowExpires() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);

        (, uint64 revealBlock,,) = pool.pendingDraw();
        vm.roll(uint256(revealBlock) + 257);
        pool.resolveDraw();

        (, uint64 newRevealBlock, uint32 editions,) = pool.pendingDraw();
        assertEq(uint256(editions), 1);
        assertGt(uint256(newRevealBlock), uint256(revealBlock));
        assertEq(pool.livePickCount(), 0);
    }

    function testResolveDrawSkipsWhenNoEligibleTickets() public {
        // Ticket bought right before the collect: it has not cleared ELIGIBILITY_DELAY yet.
        _buyTickets(alice, 1);
        _collect(1);
        uint256 day = basePaint.today() - 1;

        _resolveWithHash(keccak256("no-eligible"));

        assertEq(pool.activatedCount(), 0);
        assertEq(pool.livePickCount(), 0);
        assertEq(pool.inventory(day), 1);
        (, , uint32 editions,) = pool.pendingDraw();
        assertEq(uint256(editions), 0);
    }

    function testResolveDrawHappyPathAssignsPickToEligibleTicket() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;

        _resolveWithHash(keccak256("happy-path"));

        assertEq(pool.activatedCount(), 1);
        assertEq(pool.livePickCount(), 1);
        (address owner, uint64 expiresAt) = pool.picks(0);
        assertEq(owner, alice);
        assertEq(uint256(expiresAt), block.timestamp + pool.PICK_WINDOW());
        assertEq(pool.inventory(day), 1);
        assertTrue(pool.totalInventory() >= pool.livePickCount());
    }

    function testResolveDrawMultiEditionCreatesMultiplePicks() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(3);

        _resolveWithHash(keccak256("multi-pick"));

        assertEq(pool.livePickCount(), 3);
        for (uint256 i; i < 3; ++i) {
            (address owner,) = pool.picks(i);
            assertEq(owner, alice);
        }
    }

    function testFuzzFreshTicketNeverWinsAmongEligible(bytes32 hash) public {
        // A zero blockhash takes the re-arm path by design; resolution needs a real hash.
        if (hash == bytes32(0)) hash = keccak256("nonzero-fallback");
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        uint256[] memory freshIds = _buyTickets(bob, 1); // ineligible: bought right at collect time
        _collect(1);

        _resolveWithHash(hash);

        assertEq(pool.activatedCount(), 1);
        if (pool.livePickCount() != 0) {
            (address owner,) = pool.picks(0);
            assertEq(owner, alice);
            assertFalse(owner == bob);
        }
        assertFalse(pool.ticketSlot(freshIds[0]) == 0);
    }

    // ---------------------------------------------------------------------
    // Pick lifecycle
    // ---------------------------------------------------------------------

    function testClaimCanvasHappyPath() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;
        _resolveWithHash(keccak256("claim-happy"));

        uint256 before = basePaint.balanceOf(alice, day);
        vm.prank(alice);
        pool.claimCanvas(0, day);

        assertEq(basePaint.balanceOf(alice, day), before + 1);
        assertTrue(pool.pickSpent(0));
        assertEq(pool.livePickCount(), 0);
        assertEq(pool.inventory(day), 0);
    }

    function testClaimCanvasRevertsForSpentPick() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;
        _resolveWithHash(keccak256("claim-spent"));

        vm.prank(alice);
        pool.claimCanvas(0, day);

        vm.expectRevert(ForeverTicketPool.PickAlreadySpent.selector);
        vm.prank(alice);
        pool.claimCanvas(0, day);
    }

    function testClaimCanvasRevertsAfterExpiry() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;
        _resolveWithHash(keccak256("claim-expiry"));

        uint256 window = pool.PICK_WINDOW();
        vm.warp(block.timestamp + window + 1);

        vm.expectRevert(ForeverTicketPool.PickExpired.selector);
        vm.prank(alice);
        pool.claimCanvas(0, day);
    }

    function testClaimCanvasRejectsNonOwner() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;
        _resolveWithHash(keccak256("claim-nonowner"));

        vm.expectRevert(ForeverTicketPool.Unauthorized.selector);
        vm.prank(bob);
        pool.claimCanvas(0, day);
    }

    function testClaimCanvasToVariantDeliversElsewhere() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;
        _resolveWithHash(keccak256("claim-to"));

        uint256 before = basePaint.balanceOf(bob, day);
        vm.prank(alice);
        pool.claimCanvas(0, day, bob);
        assertEq(basePaint.balanceOf(bob, day), before + 1);
    }

    function testClaimCanvasToRejectingRecipientReverts() public {
        MockRejectingRecipient rejecting = new MockRejectingRecipient();
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;
        _resolveWithHash(keccak256("claim-reject"));

        vm.expectRevert();
        vm.prank(alice);
        pool.claimCanvas(0, day, address(rejecting));
    }

    function testClaimCanvasToAcceptingContractSucceeds() public {
        MockArtRecipient accepting = new MockArtRecipient();
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;
        _resolveWithHash(keccak256("claim-accept"));

        vm.prank(alice);
        pool.claimCanvas(0, day, address(accepting));
        assertEq(basePaint.balanceOf(address(accepting), day), 1);
    }

    function testInventoryNeverBelowLivePicksAcrossMixedSequence() public {
        _buyTickets(alice, 2);
        _buyTickets(bob, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(2);
        _resolveWithHash(keccak256("seq-1"));
        assertTrue(pool.totalInventory() >= pool.livePickCount());

        basePaint.setToday(basePaint.today() + 1);
        _collect(1);
        _resolveWithHash(keccak256("seq-2"));
        assertTrue(pool.totalInventory() >= pool.livePickCount());

        uint256[] memory pending = pool.pickIdsOf(alice);
        if (pending.length != 0) {
            (, uint64 expiresAt) = pool.picks(pending[0]);
            // Claim against whichever day still has banked inventory.
            for (uint256 d = 999; d <= basePaint.today(); ++d) {
                if (pool.inventory(d) != 0 && block.timestamp <= expiresAt) {
                    vm.prank(alice);
                    pool.claimCanvas(pending[0], d);
                    break;
                }
            }
        }
        assertTrue(pool.totalInventory() >= pool.livePickCount());
    }

    // ---------------------------------------------------------------------
    // endExperiment / sweepLeftoverArt
    // ---------------------------------------------------------------------

    function testEndExperimentNonVaultReverts() public {
        vm.expectRevert(ForeverTicketPool.Unauthorized.selector);
        vm.prank(alice);
        pool.endExperiment();
    }

    function testEndExperimentTwiceReverts() public {
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        vm.expectRevert(ForeverTicketPool.ExperimentIsEnded.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
    }

    function testEndExperimentBlocksPrepareDrawDeposit() public {
        _buyTickets(alice, 1);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));

        uint256 day = basePaint.today() - 1;
        vm.prank(address(module));
        vm.expectRevert(ForeverTicketPool.ExperimentIsEnded.selector);
        pool.prepareDrawDeposit(day, 1);
    }

    function testEndExperimentAllowsRageQuitWithdrawResolveAndClaim() public {
        uint256[] memory aliceIds = _buyTickets(alice, 1);
        uint256[] memory bobIds = _buyTickets(bob, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);
        uint256 day = basePaint.today() - 1;

        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        assertTrue(pool.experimentEnded());

        // resolveDraw still works post-end.
        _resolveWithHash(keccak256("post-end-resolve"));
        assertEq(pool.livePickCount(), 1);

        // rageQuit + withdraw still work post-end.
        vm.prank(bob);
        pool.rageQuit(bobIds);
        vm.prank(bob);
        pool.withdraw();

        // Pick claim still works within its window post-end.
        uint256[] memory alicePicks = pool.pickIdsOf(alice);
        if (alicePicks.length != 0) {
            vm.prank(alice);
            pool.claimCanvas(alicePicks[0], day);
        }
        vm.prank(alice);
        pool.rageQuit(aliceIds);
        vm.prank(alice);
        pool.withdraw();

        assertTrue(pool.isSolvent());
    }

    function testSweepLeftoverArtRequiresEndedFirst() public {
        uint256[] memory dayIds = new uint256[](1);
        dayIds[0] = 1_000;
        vm.expectRevert(ForeverTicketPool.ExperimentNotEnded.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));
    }

    function testSweepLeftoverArtTooEarlyReverts() public {
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        uint256[] memory dayIds = new uint256[](1);
        dayIds[0] = 1_000;
        vm.expectRevert(ForeverTicketPool.SweepTooEarly.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));
    }

    function testSweepLeftoverArtBatchTooLargeReverts() public {
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        uint256 window = pool.PICK_WINDOW();
        vm.warp(block.timestamp + window + 1);

        uint256[] memory dayIds = new uint256[](33);
        vm.expectRevert(ForeverTicketPool.ClaimBatchTooLarge.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));
    }

    function testSweepLeftoverArtTransfersSurplusToVaultAfterWindow() public {
        _buyTickets(alice, 1);
        _collect(2); // fresh ticket -> DrawSkipped -> pure surplus inventory
        uint256 day = basePaint.today() - 1;
        _resolveWithHash(keccak256("sweep-surplus"));
        assertEq(pool.inventory(day), 2);

        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        uint256 window = pool.PICK_WINDOW();
        vm.warp(block.timestamp + window + 1);

        uint256[] memory dayIds = new uint256[](1);
        dayIds[0] = day;
        uint256 before = basePaint.balanceOf(address(vault), day);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));

        assertEq(basePaint.balanceOf(address(vault), day) - before, 2);
        assertEq(pool.inventory(day), 0);
        assertEq(pool.totalInventory(), 0);
    }

    function testSweepWaitsForPicksWonAfterShutdown() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(2);
        uint256 day = basePaint.today() - 1;

        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        uint256 endedAt = pool.endedAt();

        // The draw earned pre-shutdown resolves two days later; its picks outlive endedAt + window.
        vm.warp(endedAt + 2 days);
        _resolveWithHash(keccak256("post-end-late-resolve"));
        uint256[] memory alicePicks = pool.pickIdsOf(alice);
        assertEq(alicePicks.length, 2);
        assertEq(pool.latestPickExpiry(), endedAt + 2 days + pool.PICK_WINDOW());

        uint256[] memory dayIds = new uint256[](1);
        dayIds[0] = day;
        vm.warp(endedAt + pool.PICK_WINDOW() + 1);
        vm.expectRevert(ForeverTicketPool.SweepTooEarly.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));

        // The late-won pick is still honored inside its own window.
        vm.warp(endedAt + 15 days);
        vm.prank(alice);
        pool.claimCanvas(alicePicks[0], day);
        assertEq(pool.inventory(day), 1);

        vm.warp(pool.latestPickExpiry() + 1);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));
        assertEq(pool.inventory(day), 0);
        assertTrue(pool.isSolvent());
    }

    // ---------------------------------------------------------------------
    // Yield / rounding reserve
    // ---------------------------------------------------------------------

    function testFundRoundingReserveNonVaultReverts() public {
        vm.expectRevert(ForeverTicketPool.Unauthorized.selector);
        vm.prank(alice);
        pool.fundRoundingReserve{ value: 1 gwei }();
    }

    function testFundRoundingReserveWrongValueReverts() public {
        vm.deal(address(vault), 1 ether);
        vm.expectRevert(ForeverTicketPool.InvalidAmount.selector);
        vault.ownerCall(address(pool), 1 gwei + 1, abi.encodeCall(pool.fundRoundingReserve, ()));
    }

    function testFundRoundingReserveSucceedsOnce() public {
        vm.deal(address(vault), 1 ether);
        vault.ownerCall(address(pool), 1 gwei, abi.encodeCall(pool.fundRoundingReserve, ()));
        assertEq(pool.roundingReserveFloor(), 1 gwei);

        vm.expectRevert(ForeverTicketPool.AlreadyFunded.selector);
        vault.ownerCall(address(pool), 1 gwei, abi.encodeCall(pool.fundRoundingReserve, ()));
    }

    function testAvailableEscrowYieldExcludesPrincipalAndReserve() public {
        vm.deal(address(vault), 1 ether);
        vault.ownerCall(address(pool), 1 gwei, abi.encodeCall(pool.fundRoundingReserve, ()));
        _buyTickets(alice, 2);
        assertEq(pool.availableEscrowYield(), 0);

        aavePool.accrue{ value: 0.01 ether }(address(pool));
        assertEq(pool.availableEscrowYield(), 0.01 ether);
    }

    function testHarvestEscrowYieldSendsOnlyMeasuredGrowth() public {
        _buyTickets(alice, 2);
        aavePool.accrue{ value: 0.02 ether }(address(pool));

        uint256 before = weth.balanceOf(address(vault));
        pool.harvestEscrowYield();
        assertEq(weth.balanceOf(address(vault)) - before, 0.02 ether);
        assertEq(pool.availableEscrowYield(), 0);
        assertTrue(pool.isSolvent());
    }

    // ---------------------------------------------------------------------
    // Module authorization (one-shot)
    // ---------------------------------------------------------------------

    function testAuthorizeModuleAlreadyConsumedReverts() public {
        PoolCollectHarness other = new PoolCollectHarness(pool, basePaint, rewards, address(vault));
        vm.expectRevert(ForeverTicketPool.ModuleAlreadyAuthorized.selector);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.authorizeModule, (address(other))));
    }

    function testAuthorizeModuleNonVaultReverts() public {
        PoolCollectHarness other = new PoolCollectHarness(pool, basePaint, rewards, address(vault));
        vm.expectRevert(ForeverTicketPool.Unauthorized.selector);
        vm.prank(alice);
        pool.authorizeModule(address(other));
    }

    function testAuthorizeModuleRejectsEOA() public {
        // Fresh pool with no module authorized yet.
        ForeverTicketPool freshPool = new ForeverTicketPool(
            address(vault), address(basePaint), address(rewards), address(weth), address(aWeth), address(aavePool)
        );
        vm.expectRevert(ForeverTicketPool.InvalidAddress.selector);
        vault.ownerCall(address(freshPool), 0, abi.encodeCall(freshPool.authorizeModule, (alice)));
    }

    function testAuthorizeModuleRejectsMismatch() public {
        ForeverTicketPool freshPool = new ForeverTicketPool(
            address(vault), address(basePaint), address(rewards), address(weth), address(aWeth), address(aavePool)
        );
        MismatchedModuleHarness bad = new MismatchedModuleHarness();
        vm.expectRevert(ForeverTicketPool.ModuleMismatch.selector);
        vault.ownerCall(address(freshPool), 0, abi.encodeCall(freshPool.authorizeModule, (address(bad))));
    }

    // ---------------------------------------------------------------------
    // prepareDrawDeposit guards
    // ---------------------------------------------------------------------

    function testPrepareDrawDepositRevertsWithoutLiveTickets() public {
        uint256 day = basePaint.today() - 1;
        vm.prank(address(module));
        vm.expectRevert(ForeverTicketPool.UnexpectedDelivery.selector);
        pool.prepareDrawDeposit(day, 1);
    }

    function testPrepareDrawDepositRevertsWhileDrawPending() public {
        _buyTickets(alice, 1);
        vm.warp(block.timestamp + 25 hours);
        _collect(1);

        uint256 day = basePaint.today() - 1;
        vm.prank(address(module));
        vm.expectRevert(ForeverTicketPool.DrawPending.selector);
        pool.prepareDrawDeposit(day, 1);
    }

    function testPrepareDrawDepositNonModuleReverts() public {
        _buyTickets(alice, 1);
        uint256 day = basePaint.today() - 1;
        vm.expectRevert(ForeverTicketPool.Unauthorized.selector);
        vm.prank(alice);
        pool.prepareDrawDeposit(day, 1);
    }

    // ---------------------------------------------------------------------
    // Scripted end-to-end lifecycle
    // ---------------------------------------------------------------------

    function testFullLifecycle() public {
        // 1. Buy tickets.
        uint256[] memory aliceTickets = _buyTickets(alice, 2);
        uint256[] memory bobTickets = _buyTickets(bob, 1);
        _assertPartitionInvariant();

        // 2. Clear the eligibility delay.
        vm.warp(block.timestamp + 25 hours);

        // 3. Module collects (mint via mocks), banking editions and arming a PendingDraw.
        _collect(2);
        uint256 day = basePaint.today() - 1;
        assertEq(pool.inventory(day), 2);

        // 4. Resolve the draw.
        _resolveWithHash(keccak256("lifecycle-seed"));
        assertEq(pool.livePickCount(), 2);
        _assertPartitionInvariant();

        // 5. Pick-claim: whoever won pick 0 claims their canvas.
        (address winner,) = pool.picks(0);
        uint256[] memory winnerPicks = pool.pickIdsOf(winner);
        uint256 balBefore = basePaint.balanceOf(winner, day);
        vm.prank(winner);
        pool.claimCanvas(winnerPicks[0], day);
        assertEq(basePaint.balanceOf(winner, day), balBefore + 1);

        // 6. Quit: bob rage-quits his ticket regardless of who won picks.
        uint256 bobPrincipalBefore = pool.claimablePrincipal(bob);
        vm.prank(bob);
        pool.rageQuit(bobTickets);
        assertGt(pool.claimablePrincipal(bob), bobPrincipalBefore);
        _assertPartitionInvariant();

        // 7. End the experiment.
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
        assertTrue(pool.experimentEnded());

        // 8. Refund: bob withdraws, then alice quits and withdraws too (both stay open post-end).
        uint256 bobEthBefore = bob.balance;
        vm.prank(bob);
        pool.withdraw();
        assertGt(bob.balance, bobEthBefore);

        vm.prank(alice);
        pool.rageQuit(aliceTickets);
        vm.prank(alice);
        pool.withdraw();

        // 9. Sweep whatever inventory is still unclaimed once the pick window has fully lapsed.
        uint256 window = pool.PICK_WINDOW();
        vm.warp(block.timestamp + window + 1);
        uint256[] memory dayIds = new uint256[](1);
        dayIds[0] = day;
        uint256 vaultBalBefore = basePaint.balanceOf(address(vault), day);
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.sweepLeftoverArt, (dayIds)));
        assertTrue(basePaint.balanceOf(address(vault), day) >= vaultBalBefore);

        // `livePickCount` is a lazy view counter (per spec it is only decremented on claim, not
        // on natural expiry), so once expired picks have actually lapsed and their backing
        // canvases have been swept, it can legitimately overstate live demand. Solvency is the
        // real safety invariant here.
        assertTrue(pool.isSolvent());
    }
}
