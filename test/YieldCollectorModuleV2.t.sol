// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { ForeverTicketPool } from "../src/ForeverTicketPool.sol";
import { YieldCollectorModuleV2 } from "../src/YieldCollectorModuleV2.sol";
import { IERC20 } from "../src/interfaces/ExternalInterfaces.sol";
import { TestBaseV2, Vm } from "./utils/TestBaseV2.sol";
import {
    MockAToken,
    MockAavePool,
    MockBasePaint,
    MockRejectingSmartVault,
    MockRewards,
    MockSmartVault,
    MockWETH
} from "./mocks/Mocks.sol";

contract YieldCollectorModuleV2Test is TestBaseV2 {
    MockWETH internal weth;
    MockAToken internal aWeth;
    MockAavePool internal aavePool;
    MockBasePaint internal basePaint;
    MockRewards internal rewards;
    MockSmartVault internal vault;
    ForeverTicketPool internal pool;
    YieldCollectorModuleV2 internal module;
    address internal alice;
    address internal bob;
    address internal guardian;

    function setUp() public {
        vm.warp(10 days);
        vm.roll(10_000);
        alice = vm.addr(0xA11CE);
        bob = vm.addr(0xB0B);
        guardian = vm.addr(0xCAFE);
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);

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
        module = new YieldCollectorModuleV2(
            address(vault),
            address(weth),
            address(aWeth),
            address(aavePool),
            address(basePaint),
            address(rewards),
            address(pool),
            guardian
        );

        vault.enableModule(address(module));
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.authorizeModule, (address(module))));
        vm.deal(address(vault), 100 ether);
    }

    function testCannotUnpauseBeforePrincipalFloorIsRecorded() public {
        vault.ownerCall(
            address(module), 0, abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(1)))
        );
        vm.expectRevert(YieldCollectorModuleV2.PrincipalFloorUnset.selector);
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        _bookTenEtherPrincipal();
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));
        assertFalse(module.manuallyPaused());
    }

    function testParkedVaultWethIsNotSpendableBudget() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);

        // WETH parked in the vault for unrelated reasons (e.g. an unwound Aave position) must
        // not become collection budget just by sitting there.
        weth.mint(address(vault), 5 ether);
        assertEq(module.availableYield(), 0);
        assertEq(module.creditedTestYield(), 0);
        assertEq(module.quoteCollection().editions, 0);

        // Deliberate rehearsal yield still counts, and only up to what was deposited.
        vault.ownerCall(address(module), 0.01 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        assertEq(module.creditedTestYield(), 0.01 ether);
        assertEq(module.availableYield(), 0.01 ether);

        (uint256 organic, uint256 test, uint256 escrow, uint256 total) = module.yieldBreakdown();
        assertEq(organic, 0);
        assertEq(test, 0.01 ether);
        assertEq(escrow, 0);
        assertEq(total, 0.01 ether);
    }

    /// @dev Regression for the budget/spend asymmetry: a collection authorized entirely by
    ///      founder (aWETH) yield must spend from Aave, not from unrelated liquid WETH parked
    ///      in the vault. Also covers the "purely founder-funded leaves testYieldOutstanding
    ///      unchanged" case, since testYieldOutstanding is zero throughout.
    function testCollectionFundedByFounderYieldDoesNotSpendParkedWeth() public {
        _setupFounderYieldWithParkedWeth(0.0026 ether, 5 ether);

        uint256 liquidBefore = weth.balanceOf(address(vault));
        uint256 aWethBefore = aWeth.balanceOf(address(vault));
        assertEq(liquidBefore, 5 ether);

        YieldCollectorModuleV2.CollectionQuote memory quote = module.collectBasePaints();
        assertEq(quote.editions, 1);
        assertEq(quote.mintCost, 0.0026 ether);

        // Parked WETH is byte-for-byte unchanged; the spend came out of aWETH instead.
        assertEq(weth.balanceOf(address(vault)), liquidBefore);
        assertEq(aWeth.balanceOf(address(vault)), aWethBefore - quote.mintCost);
        assertEq(module.founderYield(), 0);
        assertEq(module.testYieldOutstanding(), 0);
        assertEq(module.cumulativeTestYieldSpent(), 0);
    }

    /// @dev Regression: once founder yield is exhausted by a collection, the same parked WETH
    ///      must not be spendable again just because the 24h spend-record window rolled off.
    function testCollectionCannotRepeatDrainParkedWethAfterWindowRolls() public {
        _setupFounderYieldWithParkedWeth(0.0026 ether, 5 ether);

        module.collectBasePaints();
        uint256 liquidAfterFirst = weth.balanceOf(address(vault));
        assertEq(liquidAfterFirst, 5 ether);
        assertEq(module.founderYield(), 0);

        _resolvePendingDraw();
        vm.warp(block.timestamp + 24 hours);

        // No new yield accrued: budget is exhausted, so this must revert rather than dip into
        // the parked WETH again.
        vm.expectRevert(YieldCollectorModuleV2.NoAffordableEdition.selector);
        module.collectBasePaints();

        assertEq(weth.balanceOf(address(vault)), liquidAfterFirst);
    }

    /// @dev A collection partly funded by test yield (the rest from founder/Aave yield) must
    ///      decrement testYieldOutstanding by exactly the liquid test-yield portion spent, not
    ///      by the full mint cost.
    function testPartialTestYieldSpendDecrementsExactLiquidPortion() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);
        vault.ownerCall(address(module), 0.002 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        aavePool.accrue{ value: 0.001 ether }(address(vault));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        assertEq(module.testYieldOutstanding(), 0.002 ether);

        YieldCollectorModuleV2.CollectionQuote memory quote = module.collectBasePaints();
        assertEq(quote.editions, 1);
        assertEq(quote.mintCost, 0.0026 ether);

        // 0.002 ether of the 0.0026 ether mint cost came from liquid test yield; the remaining
        // 0.0006 ether came from Aave (founder yield).
        assertEq(module.testYieldOutstanding(), 0);
        assertEq(module.cumulativeTestYieldSpent(), 0.002 ether);
        assertEq(weth.balanceOf(address(vault)), 0);
        assertEq(aWeth.balanceOf(address(vault)), 10 ether + 0.001 ether - 0.0006 ether);
    }

    /// @dev Regression for the testSpent accounting fix: when pool ESCROW yield and TEST yield
    ///      both fund the same mint, testYieldOutstanding must be decremented by only the liquid
    ///      test-yield portion actually spent (fromLiquid - harvested), not by the full
    ///      min(mintCost, testYieldOutstanding).
    ///
    ///      Numbers: escrow harvested = 0.001 ether, testYieldOutstanding = 0.002 ether, mintCost
    ///      = 0.0026 ether (1 edition). Correct (post-fix): fromLiquid = min(mintCost,
    ///      harvested + testYieldOutstanding) = min(0.0026, 0.003) = 0.0026 ether; testSpent =
    ///      fromLiquid - harvested = 0.0026 - 0.001 = 0.0016 ether, leaving testYieldOutstanding
    ///      = 0.002 - 0.0016 = 0.0004 ether. The OLD buggy formula, min(mintCost,
    ///      testYieldOutstanding) = min(0.0026, 0.002) = 0.002 ether, would have decremented
    ///      testYieldOutstanding to zero instead of 0.0004 ether — that 0.002 ether value is
    ///      exactly what the assertions below must NOT match, which is why this test pins the
    ///      fix. Escrow and test yield alone (0.001 + 0.002 = 0.003) already exceed mintCost, so
    ///      no founder/Aave yield is needed to cover a remainder.
    function testMixedEscrowAndTestYieldSpendDecrementsTestPortionOnly() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);

        // Unrelated WETH parked in the vault (e.g. an unwound Aave position) must remain
        // untouched by the mixed spend below, same as
        // testCollectionFundedByFounderYieldDoesNotSpendParkedWeth.
        weth.mint(address(vault), 5 ether);

        vault.ownerCall(address(module), 0.002 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        aavePool.accrue{ value: 0.001 ether }(address(pool));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        assertEq(module.testYieldOutstanding(), 0.002 ether);
        assertEq(weth.balanceOf(address(vault)), 5.002 ether);

        YieldCollectorModuleV2.CollectionQuote memory quote = module.collectBasePaints();
        assertEq(quote.editions, 1);
        assertEq(quote.mintCost, 0.0026 ether);

        // Pins the fix: 0.0016 ether, not the old formula's 0.002 ether.
        assertEq(module.cumulativeTestYieldSpent(), 0.0016 ether);
        assertEq(module.testYieldOutstanding(), 0.0004 ether);

        // Parked WETH is untouched: post-collection liquid balance is exactly the 5 ether parked
        // plus the 0.0004 ether of unspent test yield left sitting in the vault.
        assertEq(weth.balanceOf(address(vault)), 5.0004 ether);
        assertEq(weth.balanceOf(address(vault)) - module.testYieldOutstanding(), 5 ether);
    }

    /// @dev M-01 regression: an external, unrelated caller front-runs collectBasePaints by
    ///      invoking pool.harvestEscrowYield() directly. Pre-fix, that harvest's WETH is counted
    ///      by neither founderYield() nor creditedTestYield() nor pool.availableEscrowYield()
    ///      (the module's own same-call harvest delta is zero), so quoteCollection() returns zero
    ///      editions and collectBasePaints() reverts NoAffordableEdition forever on otherwise
    ///      spendable yield. Post-fix, escrowYieldOutstanding()/creditedEscrowYield() pick it up
    ///      via the pool's cumulativeEscrowHarvested ledger regardless of who harvested it.
    function testFrontRunHarvestIsNeutralized() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);
        aavePool.accrue{ value: 0.0026 ether }(address(pool));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        // Bob has nothing to do with the module or the vault; he just calls the permissionless
        // pool function directly, ahead of any module collection.
        vm.prank(bob);
        uint256 harvested = pool.harvestEscrowYield();
        assertEq(harvested, 0.0026 ether);
        assertEq(pool.availableEscrowYield(), 0);

        assertEq(module.escrowYieldOutstanding(), 0.0026 ether);
        assertEq(module.creditedEscrowYield(), 0.0026 ether);
        assertGt(module.quoteCollection().editions, 0);

        YieldCollectorModuleV2.CollectionQuote memory quote = module.collectBasePaints();
        assertEq(quote.editions, 1);
        assertEq(quote.mintCost, 0.0026 ether);
        assertEq(module.cumulativeEscrowSpent(), 0.0026 ether);
        assertEq(module.escrowYieldOutstanding(), 0);
        uint256 day = basePaint.today() - 1;
        assertEq(pool.inventory(day), 1);
    }

    /// @dev M-01 regression: a single harvest can cover more than one collection's mintCost. The
    ///      excess must remain credited (not stranded) and be spendable on a later collection,
    ///      with no further accrual needed.
    function testOverHarvestCarriesOverToNextCollection() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);
        aavePool.accrue{ value: 0.0026 ether * 2 }(address(pool));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(1)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        YieldCollectorModuleV2.CollectionQuote memory quote = module.collectBasePaints();
        assertEq(quote.editions, 1);
        assertEq(quote.mintCost, 0.0026 ether);

        // The harvest pulled the full 0.0052 ether of escrow yield in one shot (harvestEscrowYield
        // always harvests everything available); only 0.0026 ether was spendable this collection
        // because maxEditions == 1. The rest must still be credited, not stranded.
        assertEq(pool.availableEscrowYield(), 0);
        assertEq(module.escrowYieldOutstanding(), 0.0026 ether);
        assertEq(module.creditedEscrowYield(), 0.0026 ether);

        _resolvePendingDraw();
        vm.warp(block.timestamp + 24 hours);

        // No new accrual: the leftover escrow credit alone funds the next collection.
        YieldCollectorModuleV2.CollectionQuote memory quote2 = module.collectBasePaints();
        assertEq(quote2.editions, 1);
        assertEq(module.escrowYieldOutstanding(), 0);
        assertEq(module.cumulativeEscrowSpent(), 0.0052 ether);
    }

    /// @dev Regression on the prior critical fix, extended to the harvest/credit interplay this
    ///      change introduces: parked WETH must remain untouched no matter how test credit and a
    ///      (possibly front-run) escrow harvest combine to fund a collection.
    function testParkedWethNeverSpendableAcrossHarvestAndTestCredit() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);

        // Unrelated WETH parked in the vault (e.g. an unwound Aave position) must remain inert.
        weth.mint(address(vault), 5 ether);

        aavePool.accrue{ value: 0.0026 ether }(address(pool));
        vault.ownerCall(address(module), 0.0026 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        // A third party front-runs the harvest before the module ever calls collectBasePaints.
        vm.prank(bob);
        pool.harvestEscrowYield();

        uint256 parkedBefore =
            weth.balanceOf(address(vault)) - module.testYieldOutstanding() - module.escrowYieldOutstanding();
        assertEq(parkedBefore, 5 ether);

        module.collectBasePaints();

        // Both credited ledgers end up fully spent (0.0026 escrow + 0.0026 test = 0.0052 exactly
        // covers a 2-edition, 0.0052 ether mint); either way, parked WETH cannot have moved.
        assertEq(module.testYieldOutstanding(), 0);
        assertEq(module.escrowYieldOutstanding(), 0);
        uint256 parkedAfter =
            weth.balanceOf(address(vault)) - module.testYieldOutstanding() - module.escrowYieldOutstanding();
        assertEq(parkedAfter, 5 ether);
        assertEq(weth.balanceOf(address(vault)), 5 ether);
    }

    /// @dev Attribution correctness: a mixed escrow+test funded collection must decrement each
    ///      ledger by exactly the amount attributed to it under the documented order (escrow
    ///      first, then test), leaving the rest outstanding.
    function testMixedEscrowAndTestYieldAttributionDecrementsBothLedgersExactly() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);

        vault.ownerCall(address(module), 0.002 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        aavePool.accrue{ value: 0.001 ether }(address(pool));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        assertEq(module.testYieldOutstanding(), 0.002 ether);
        assertEq(module.escrowYieldOutstanding(), 0); // not yet harvested

        YieldCollectorModuleV2.CollectionQuote memory quote = module.collectBasePaints();
        assertEq(quote.editions, 1);
        assertEq(quote.mintCost, 0.0026 ether);

        // Escrow credit (0.001 ether, harvested in-call) is attributed first and fully spent; the
        // remaining 0.0016 ether of the mint cost comes from test credit.
        //
        // The two escrow-ledger assertions below are the ones that actually pin the M-01 fix
        // (persisted escrow-yield credit attribution) — they fail on pre-fix code, which didn't
        // track `cumulativeEscrowSpent` this way. The two test-yield assertions that follow hold
        // identically pre- and post-fix; they're here for end-to-end coverage of the split, not
        // as a regression pin.
        assertEq(module.cumulativeEscrowSpent(), 0.001 ether); // discriminating: pins the fix
        assertEq(module.escrowYieldOutstanding(), 0); // discriminating: pins the fix
        assertEq(module.cumulativeTestYieldSpent(), 0.0016 ether); // non-discriminating
        assertEq(module.testYieldOutstanding(), 0.0004 ether); // non-discriminating
    }

    function testPrincipalETHUsesExactAaveReceipt() public {
        vault.ownerCall(address(module), 2 ether, abi.encodeCall(module.depositPrincipalETH, ()));
        assertEq(module.principalFloor(), 2 ether);
        assertEq(aWeth.balanceOf(address(vault)), 2 ether);
        assertEq(module.cumulativePrincipalFromETH(), 2 ether);
    }

    function testPrincipalWETHMeasuresExactRoundTrip() public {
        weth.mint(address(vault), 10 ether);
        vault.ownerCall(address(module), 0, abi.encodeCall(module.depositPrincipalWETH, (10 ether)));
        assertEq(module.principalFloor(), 10 ether);
        assertEq(aWeth.balanceOf(address(vault)), 10 ether);
        assertEq(module.cumulativePrincipalFromWETH(), 10 ether);
    }

    function testArtificialYieldNeverChangesPrincipal() public {
        _bookTenEtherPrincipal();
        vault.ownerCall(address(module), 0.01 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        assertEq(module.principalFloor(), 10 ether);
        assertEq(module.testYieldOutstanding(), 0.01 ether);
        assertEq(module.availableYield(), 0.01 ether);
        assertEq(weth.balanceOf(address(vault)), 0.01 ether);
    }

    function testWithdrawalBelowPrincipalAutomaticallyStopsCollection() public {
        _activateWithYield(0.01 ether, 0.026 ether, 5);
        vault.ownerCall(address(aWeth), 0, abi.encodeCall(IERC20.transfer, (bob, 0.02 ether)));
        assertTrue(module.collectionPaused());
        module.collectBasePaints();
        assertTrue(module.manuallyPaused());
        uint256 day = basePaint.today() - 1;
        assertEq(pool.inventory(day), 0);
    }

    function testSyncAndEmergencyChangesRequireExplicitPause() public {
        _activateWithYield(0.01 ether, 0.026 ether, 5);
        vm.expectRevert(YieldCollectorModuleV2.CollectionIsActive.selector);
        vault.ownerCall(address(module), 0, abi.encodeCall(module.syncPrincipalToBalance, ()));
        vm.expectRevert(YieldCollectorModuleV2.CollectionIsActive.selector);
        vault.ownerCall(
            address(module), 0, abi.encodeCall(module.emergencySetPrincipalFloor, (uint256(9 ether)))
        );
    }

    function testDownwardEmergencyChangeDelaysUnpauseAndUpwardCanFailClosed() public {
        _bookTenEtherPrincipal();
        vault.ownerCall(
            address(module), 0, abi.encodeCall(module.emergencySetPrincipalFloor, (uint256(9 ether)))
        );
        vm.expectRevert();
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));
        vm.warp(block.timestamp + 1 hours);
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));
        assertFalse(module.collectionPaused());

        vault.ownerCall(address(module), 0, abi.encodeCall(module.pauseCollection, ()));
        vault.ownerCall(
            address(module), 0, abi.encodeCall(module.emergencySetPrincipalFloor, (uint256(20 ether)))
        );
        vm.expectRevert();
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));
    }

    function testGuardianCanOnlyPause() public {
        _activateWithYield(0.01 ether, 0.026 ether, 1);
        vm.prank(guardian);
        module.pauseCollection();
        assertTrue(module.collectionPaused());
        vm.expectRevert(YieldCollectorModuleV2.Unauthorized.selector);
        vm.prank(guardian);
        module.unpauseCollection();
    }

    function testOperationalLimitsCannotExceedHardCeilings() public {
        vm.expectRevert(YieldCollectorModuleV2.OperationalLimitExceeded.selector);
        vault.ownerCall(address(module), 0, abi.encodeCall(module.setOperationalLimits, (0.026 ether + 1, 5)));
        vm.expectRevert(YieldCollectorModuleV2.OperationalLimitExceeded.selector);
        vault.ownerCall(address(module), 0, abi.encodeCall(module.setOperationalLimits, (0.026 ether, 6)));
    }

    function testCollectionBanksIntoPoolAndCreatesPendingDraw() public {
        _activateWithYield(0.02 ether, 0.026 ether, 5);
        YieldCollectorModuleV2.CollectionQuote memory quote = module.quoteCollection();
        assertEq(quote.editions, 5);

        module.collectBasePaints();

        uint256 day = basePaint.today() - 1;
        assertEq(basePaint.balanceOf(address(pool), day), 5);
        assertEq(pool.inventory(day), 5);
        assertEq(pool.totalInventory(), 5);
        (uint64 createdAt, uint64 revealBlock, uint32 editions,) = pool.pendingDraw();
        assertEq(uint256(editions), 5);
        assertEq(uint256(createdAt), block.timestamp);
        assertTrue(uint256(revealBlock) > block.number);
        assertEq(aWeth.balanceOf(address(vault)), 10 ether);
        assertTrue(aWeth.balanceOf(address(vault)) >= module.principalFloor());
        assertGt(rewards.balanceOf(address(vault)), 0);
        (uint256 spent, uint256 spentEditions) = module.spentLast24Hours();
        assertEq(spent, quote.mintCost);
        assertEq(spentEditions, 5);
    }

    function testEscrowYieldFundsCollectionWithoutTouchingEitherPrincipal() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);
        uint256 ticketPrincipal = pool.totalTicketPrincipal();
        aavePool.accrue{ value: 0.003 ether }(address(pool));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(1)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        module.collectBasePaints();
        assertEq(aWeth.balanceOf(address(pool)), ticketPrincipal + pool.roundingReserveFloor());
        assertEq(aWeth.balanceOf(address(vault)), 10 ether);
        uint256 day = basePaint.today() - 1;
        assertEq(pool.inventory(day), 1);
        assertTrue(pool.isSolvent());
    }

    function testZeroLiveTicketsReturnsZeroQuote() public {
        _bookTenEtherPrincipal();
        vault.ownerCall(address(module), 0.01 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));
        assertEq(module.quoteCollection().editions, 0);
    }

    function testPendingDrawBlocksNewQuoteUntilResolved() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);
        vault.ownerCall(address(module), 0.006 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        YieldCollectorModuleV2.CollectionQuote memory quote = module.quoteCollection();
        assertGt(quote.editions, 0);
        module.collectBasePaints();

        (bool pendingBefore,,,) = pool.resolveStatus();
        assertTrue(pendingBefore);

        // Top up yield generously: edition/amount headroom remain, but the quote must still
        // come back empty while the draw is unresolved.
        vault.ownerCall(address(module), 0.02 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        assertEq(module.quoteCollection().editions, 0);

        _resolvePendingDraw();

        assertGt(module.quoteCollection().editions, 0);
    }

    function testExperimentShutdownPermanentlyStopsModuleAndPreservesBothPrincipalPools() public {
        _activateWithYield(0.01 ether, 0.026 ether, 5);
        uint256 founderPrincipal = module.principalFloor();

        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));

        assertTrue(pool.experimentEnded());
        assertTrue(module.collectionPaused());
        assertEq(module.quoteCollection().editions, 0);
        assertEq(aWeth.balanceOf(address(vault)), founderPrincipal);

        vm.expectRevert(YieldCollectorModuleV2.ExperimentEnded.selector);
        module.collectBasePaints();
        vm.expectRevert(YieldCollectorModuleV2.ExperimentEnded.selector);
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        uint256[] memory aliceTickets = pool.ticketIdsOf(alice);
        vm.prank(alice);
        pool.rageQuit(aliceTickets);
        vm.prank(alice);
        pool.withdraw();
        assertEq(pool.claimablePrincipal(alice), 0);
        assertEq(aWeth.balanceOf(address(vault)), founderPrincipal);
        assertTrue(pool.isSolvent());
    }

    function testRollingWindowExpiresAtExactlyTwentyFourHours() public {
        _activateWithYield(0.05 ether, 0.026 ether, 5);
        module.collectBasePaints();
        (, uint256 editionsBefore) = module.spentLast24Hours();
        assertEq(editionsBefore, 5);

        _resolvePendingDraw();
        vm.expectRevert(YieldCollectorModuleV2.NoAffordableEdition.selector);
        module.collectBasePaints();

        vm.warp(block.timestamp + 24 hours);
        (, uint256 editionsAfter) = module.spentLast24Hours();
        assertEq(editionsAfter, 0);
        module.collectBasePaints();
    }

    function testDownstreamMintFailureRollsBackAllCustodyAndAccounting() public {
        _activateWithYield(0.01 ether, 0.026 ether, 1);
        uint256 liquidBefore = weth.balanceOf(address(vault));
        rewards.setFailMint(true);
        vm.expectRevert();
        module.collectBasePaints();
        assertEq(weth.balanceOf(address(vault)), liquidBefore);
        uint256 day = basePaint.today() - 1;
        assertEq(pool.inventory(day), 0);
        (uint256 spent,) = module.spentLast24Hours();
        assertEq(spent, 0);
        (,, uint32 editions,) = pool.pendingDraw();
        assertEq(uint256(editions), 0);
        (,, bool active) = pool.deliveryExpectation();
        assertFalse(active);
    }

    function testDisabledModuleCannotCollect() public {
        _activateWithYield(0.01 ether, 0.026 ether, 1);
        vault.disableModule(address(module));
        vm.expectRevert(YieldCollectorModuleV2.ModuleDisabled.selector);
        module.collectBasePaints();
    }

    /// @dev Normal-path regression for the audit-581 fix: a raw ETH residual (modeled here via
    ///      vm.deal, which sets address(this).balance directly without ever invoking receive() —
    ///      exactly what a SELFDESTRUCT-forced transfer would do) must still be swept to a vault
    ///      that accepts a plain ETH push, exactly as before the fix below.
    function testForcedEthResidualIsSweptWhenVaultAcceptsEth() public {
        _activateWithYield(0.0026 ether, 0.026 ether, 5);

        vm.deal(address(module), 1);
        uint256 vaultBalanceBefore = address(vault).balance;

        // NOT a regression pin — this is the happy-path companion to the rejecting-vault test
        // below, which is the one that actually pins the fix. Verified empirically: reverting
        // _returnResiduals' ETH leg to the pre-fix safeTransferETH form leaves this test passing
        // (pre-fix also emitted ResidualReturned on a successful sweep). It is kept because the
        // accepting-vault path must keep working — the fix must not silently stop sweeping, and
        // must never emit ResidualStranded when the vault did accept the ETH.
        vm.recordLogs();
        vm.expectEmit(true, false, false, true);
        emit YieldCollectorModuleV2.ResidualReturned(address(0), 1);
        YieldCollectorModuleV2.CollectionQuote memory quote = module.collectBasePaints();

        bytes32 strandedSig = keccak256("ResidualStranded(address,uint256)");
        Vm.Log[] memory entries = vm.getRecordedLogs();
        for (uint256 i; i < entries.length; ++i) {
            if (entries[i].topics.length == 0) continue;
            assertTrue(entries[i].topics[0] != strandedSig);
        }

        assertEq(quote.editions, 1);
        assertEq(address(module).balance, 0);
        assertEq(address(vault).balance, vaultBalanceBefore + 1);
    }

    /// @dev Audit-581 (LeftClaw #581) regression: YieldCollectorModuleV2.receive() correctly
    ///      rejects ETH from any sender other than WETH, but a SELFDESTRUCT-forced transfer
    ///      credits address(this).balance at the EVM level WITHOUT ever invoking receive() —
    ///      modeled here via vm.deal, which has exactly that balance-only-credit effect.
    ///      Pre-fix, _returnResiduals swept the ETH balance unconditionally via
    ///      SafeTransferLib.safeTransferETH, which reverts the whole collectBasePaints() call if
    ///      the vault won't accept a bare `.call{value}("")` — bricking every future collection
    ///      forever. Post-fix, the sweep is best-effort: collection must still succeed and the
    ///      stranded wei must remain in the module rather than reverting.
    function testForcedEthResidualDoesNotBrickCollectionWhenVaultRejectsEth() public {
        MockWETH weth2 = new MockWETH();
        MockAToken aWeth2 = new MockAToken(address(weth2));
        MockAavePool aavePool2 = new MockAavePool(weth2, aWeth2);
        aWeth2.setPool(address(aavePool2));
        MockBasePaint basePaint2 = new MockBasePaint();
        MockRewards rewards2 = new MockRewards(basePaint2);
        MockRejectingSmartVault rejectingVault = new MockRejectingSmartVault();
        ForeverTicketPool pool2 = new ForeverTicketPool(
            address(rejectingVault),
            address(basePaint2),
            address(rewards2),
            address(weth2),
            address(aWeth2),
            address(aavePool2)
        );
        YieldCollectorModuleV2 module2 = new YieldCollectorModuleV2(
            address(rejectingVault),
            address(weth2),
            address(aWeth2),
            address(aavePool2),
            address(basePaint2),
            address(rewards2),
            address(pool2),
            guardian
        );

        rejectingVault.enableModule(address(module2));
        rejectingVault.ownerCall(address(pool2), 0, abi.encodeCall(pool2.authorizeModule, (address(module2))));
        vm.deal(address(rejectingVault), 100 ether);

        rejectingVault.ownerCall(address(module2), 10 ether, abi.encodeCall(module2.depositPrincipalETH, ()));
        if (pool2.roundingReserveFloor() == 0) {
            rejectingVault.ownerCall(address(pool2), 1 gwei, abi.encodeCall(pool2.fundRoundingReserve, ()));
        }
        uint256 price = pool2.ticketPrice();
        vm.prank(alice);
        pool2.buyTickets{ value: price }(1);

        rejectingVault.ownerCall(
            address(module2), 0.0026 ether, abi.encodeCall(module2.depositTestYieldETH, ())
        );
        rejectingVault.ownerCall(
            address(module2),
            0,
            abi.encodeCall(module2.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        rejectingVault.ownerCall(address(module2), 0, abi.encodeCall(module2.unpauseCollection, ()));

        // Model the selfdestruct-forced credit: sets balance directly, bypassing receive().
        vm.deal(address(module2), 1);
        uint256 rejectingVaultBalanceBefore = address(rejectingVault).balance;

        YieldCollectorModuleV2.CollectionQuote memory quote = module2.collectBasePaints();

        // Collection still succeeds: the edition was minted despite the stranded dust.
        assertEq(quote.editions, 1);
        uint256 day = basePaint2.today() - 1;
        assertEq(pool2.inventory(day), 1);

        // The forced wei is left behind in the module rather than bricking the sweep/collection.
        assertEq(address(module2).balance, 1);
        assertEq(address(rejectingVault).balance, rejectingVaultBalanceBefore);
    }

    function testYieldBreakdownIncludesPoolEscrowYield() public {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);
        vault.ownerCall(address(module), 0.01 ether, abi.encodeCall(module.depositTestYieldETH, ()));
        aavePool.accrue{ value: 0.004 ether }(address(pool));

        (uint256 organicYield, uint256 testYield, uint256 escrowYield, uint256 totalAvailable) =
            module.yieldBreakdown();
        assertEq(escrowYield, 0.004 ether);
        assertEq(testYield, 0.01 ether);
        assertEq(totalAvailable, organicYield + testYield + escrowYield);
        assertEq(totalAvailable, module.availableYield());
    }

    function testFuzzRollingSequenceNeverExceedsHardLimits(uint32[12] memory gaps) public {
        _activateWithYield(2 ether, 0.026 ether, 5);
        for (uint256 i; i < gaps.length; ++i) {
            vm.warp(block.timestamp + bound(gaps[i], 0, 8 hours));
            _resolvePendingDrawIfAny();
            YieldCollectorModuleV2.CollectionQuote memory quote = module.quoteCollection();
            if (quote.editions != 0) module.collectBasePaints();
            (uint256 spent, uint256 editions) = module.spentLast24Hours();
            assertTrue(spent <= 0.026 ether);
            assertTrue(editions <= 5);
        }
    }

    function _bookTenEtherPrincipal() internal {
        vault.ownerCall(address(module), 10 ether, abi.encodeCall(module.depositPrincipalETH, ()));
    }

    function _buyTicket(address who, uint256 count) internal returns (uint256[] memory ids) {
        if (pool.roundingReserveFloor() == 0) {
            vault.ownerCall(address(pool), 1 gwei, abi.encodeCall(pool.fundRoundingReserve, ()));
        }
        uint256 price = pool.ticketPrice();
        vm.prank(who);
        ids = pool.buyTickets{ value: price * count }(count);
    }

    /// @dev Founder yield accrued directly onto the vault's aWETH via Aave, plus unrelated WETH
    ///      "parked" liquid in the vault (e.g. an unwound Aave position) that must never be
    ///      spendable collection budget.
    function _setupFounderYieldWithParkedWeth(uint256 founderYieldAmount, uint256 parkedWeth) internal {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);
        if (founderYieldAmount != 0) aavePool.accrue{ value: founderYieldAmount }(address(vault));
        if (parkedWeth != 0) weth.mint(address(vault), parkedWeth);
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (uint256(0.026 ether), uint256(5)))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));
    }

    function _activateWithYield(uint256 testYield, uint256 amountLimit, uint256 editionLimit) internal {
        _bookTenEtherPrincipal();
        _buyTicket(alice, 1);
        vault.ownerCall(address(module), testYield, abi.encodeCall(module.depositTestYieldETH, ()));
        vault.ownerCall(
            address(module), 0, abi.encodeCall(module.setOperationalLimits, (amountLimit, editionLimit))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));
    }

    function _resolvePendingDraw() internal {
        (, uint64 revealBlock,,) = pool.pendingDraw();
        vm.roll(uint256(revealBlock) + 1);
        vm.setBlockhash(revealBlock, keccak256(abi.encode("resolve", revealBlock, block.timestamp)));
        pool.resolveDraw();
    }

    function _resolvePendingDrawIfAny() internal {
        (bool pending,,,) = pool.resolveStatus();
        if (!pending) return;
        _resolvePendingDraw();
    }

    receive() external payable { }
}
