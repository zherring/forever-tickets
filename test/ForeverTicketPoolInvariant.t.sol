// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { ForeverTicketPool } from "../src/ForeverTicketPool.sol";
import { YieldCollectorModuleV2 } from "../src/YieldCollectorModuleV2.sol";
import { TestBaseV2, Vm } from "./utils/TestBaseV2.sol";
import {
    MockAToken,
    MockAavePool,
    MockBasePaint,
    MockRewards,
    MockSmartVault,
    MockWETH
} from "./mocks/Mocks.sol";

/// @notice Bounded-action handler wired against the REAL pool + REAL module so every mutation
///         the fuzzer drives goes through the actual accounting paths (not a stand-in harness).
///         Actions pre-check their guard conditions and return early rather than reverting, so
///         `fail_on_revert` runs stay meaningful (mirrors PassHandler's style in
///         ForeverCollectorPassInvariant.t.sol).
contract TicketPoolHandler {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    ForeverTicketPool public immutable pool;
    YieldCollectorModuleV2 public immutable module;
    MockAavePool public immutable aavePool;
    MockSmartVault public immutable vault;
    MockBasePaint public immutable basePaint;

    address[5] public actors;

    // Ghost state: days ever banked/observed through a successful collect, so invariants can
    // recompute inventory totals without an on-chain "all days" enumerator.
    uint256[] public seenDays;
    mapping(uint256 day => bool tracked) internal _dayTracked;

    // Ghost state: total picks ever created (mirrors resolveDraw's push count via the
    // livePickCount delta) and total successful claims, so invariants can walk `picks`/
    // `pickSpent` by id without a public array-length getter.
    uint256 public totalPicksCreated;
    uint256 public totalClaims;
    uint256 internal _drawSeedNonce;

    constructor(
        ForeverTicketPool pool_,
        YieldCollectorModuleV2 module_,
        MockAavePool aavePool_,
        MockSmartVault vault_,
        MockBasePaint basePaint_
    ) {
        pool = pool_;
        module = module_;
        aavePool = aavePool_;
        vault = vault_;
        basePaint = basePaint_;
        actors = [address(0xA11CE), address(0xB0B), address(0xCAFE), address(0xD00D), address(0xFEED)];
        vm.deal(address(this), 100_000 ether);
        for (uint256 i; i < actors.length; ++i) {
            vm.deal(actors[i], 100_000 ether);
        }
    }

    // ---------------------------------------------------------------------
    // Actions
    // ---------------------------------------------------------------------

    function buyTickets(uint256 actorSeed, uint256 countSeed) external {
        if (pool.experimentEnded()) return;
        address buyer = actors[actorSeed % actors.length];
        uint256 count = 1 + (countSeed % 10);

        uint256 live = pool.liveTicketCount();
        uint256 cap = pool.maxTickets();
        if (live >= cap) return;
        if (live + count > cap) count = cap - live;

        uint256 cost = pool.ticketPrice() * count;
        if (buyer.balance < cost) return;

        vm.prank(buyer);
        pool.buyTickets{ value: cost }(count);
    }

    function rageQuit(uint256 actorSeed, uint256 sizeSeed, uint256 offsetSeed) external {
        address actor = actors[actorSeed % actors.length];
        uint256[] memory ids = pool.ticketIdsOf(actor);
        uint256 len = ids.length;
        if (len == 0) return;

        uint256 maxBatch = pool.MAX_RAGEQUIT_BATCH();
        uint256 cap = len < maxBatch ? len : maxBatch;
        uint256 count = 1 + (sizeSeed % cap);
        uint256 offset = offsetSeed % len;

        uint256[] memory quitIds = new uint256[](count);
        for (uint256 i; i < count; ++i) {
            quitIds[i] = ids[(offset + i) % len];
        }

        vm.prank(actor);
        pool.rageQuit(quitIds);
    }

    function withdraw(uint256 actorSeed) external {
        address actor = actors[actorSeed % actors.length];
        if (pool.claimablePrincipal(actor) == 0) return;
        vm.prank(actor);
        pool.withdraw();
    }

    function accrueYield(uint96 poolAmountSeed, uint96 vaultAmountSeed) external {
        uint256 poolAmount = uint256(poolAmountSeed) % 0.02 ether;
        uint256 vaultAmount = uint256(vaultAmountSeed) % 0.02 ether;
        if (poolAmount != 0) aavePool.accrue{ value: poolAmount }(address(pool));
        if (vaultAmount != 0) aavePool.accrue{ value: vaultAmount }(address(vault));
    }

    function depositPrincipalETH(uint96 amountSeed) external {
        uint256 amount = uint256(amountSeed) % 0.5 ether;
        if (amount == 0) return;
        if (address(vault).balance < amount) return;
        vault.ownerCall(address(module), amount, abi.encodeCall(module.depositPrincipalETH, ()));
    }

    /// @dev Advances the mock BasePaint day and warps time forward (so purchased tickets can
    ///      clear ELIGIBILITY_DELAY) before asking the real module to collect. Skips whenever a
    ///      draw is already pending or the module is paused, matching the module's own gates.
    function collect(uint256 warpSeed) external {
        if (pool.experimentEnded()) return;
        if (module.collectionPaused()) return;
        (bool pending,,,) = pool.resolveStatus();
        if (pending) return;

        basePaint.setToday(basePaint.today() + 1);
        vm.warp(block.timestamp + 1 hours + (warpSeed % 3 days));

        YieldCollectorModuleV2.CollectionQuote memory quote = module.quoteCollection();
        if (quote.editions == 0) return;

        module.collectBasePaints();
        _trackDay(basePaint.today() - 1);
    }

    /// @dev Rolls/sets the reveal blockhash so `resolveDraw` can be exercised deterministically.
    ///      Occasionally rolls straight past the 256-block window to exercise the expiry re-arm
    ///      path instead of supplying a hash.
    function resolveDraw(uint256 seed) external {
        (bool pending,,,) = pool.resolveStatus();
        if (!pending) return;

        (, uint64 revealBlock,,) = pool.pendingDraw();
        if (block.number <= revealBlock) {
            vm.roll(uint256(revealBlock) + 1);
        }

        if (seed % 6 == 0) {
            vm.roll(uint256(revealBlock) + 258);
        } else {
            _drawSeedNonce += 1;
            bytes32 h = keccak256(abi.encode("invariant-resolve", seed, revealBlock, _drawSeedNonce));
            vm.setBlockhash(revealBlock, h);
        }

        uint256 before = pool.livePickCount();
        pool.resolveDraw();
        uint256 afterCount = pool.livePickCount();
        if (afterCount > before) totalPicksCreated += (afterCount - before);
    }

    function claimCanvas(uint256 actorSeed, uint256 daySeed) external {
        address actor = actors[actorSeed % actors.length];
        uint256[] memory pickIds = pool.pickIdsOf(actor);
        if (pickIds.length == 0) return;

        uint256 pickId = pickIds[daySeed % pickIds.length];
        (, uint64 expiresAt) = pool.picks(pickId);
        if (block.timestamp > expiresAt) return;

        (uint256 day, bool found) = _dayWithInventory(daySeed);
        if (!found) return;

        vm.prank(actor);
        pool.claimCanvas(pickId, day);
        totalClaims += 1;
    }

    function harvestEscrowYield() external {
        pool.harvestEscrowYield();
    }

    function setTicketConfig(uint256 priceSeed, uint256 maxSeed) external {
        uint256 price = 1 + (priceSeed % pool.MAX_TICKET_PRICE());

        uint256 liveCount = pool.liveTicketCount();
        uint256 hardCap = pool.MAX_TICKETS();
        uint256 lowerBound = liveCount == 0 ? 1 : liveCount;
        uint256 span = hardCap - lowerBound;
        uint256 max = lowerBound + (span == 0 ? 0 : (maxSeed % (span + 1)));

        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.setTicketConfig, (price, max)));
    }

    /// @dev Rare by construction (1-in-50 seeds): once tripped, buy/collect become natural
    ///      no-ops for the remainder of the run, so gating it low keeps the rest of the action
    ///      surface exercised.
    function endExperiment(uint256 seed) external {
        if (pool.experimentEnded()) return;
        if (seed % 50 != 0) return;
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.endExperiment, ()));
    }

    // ---------------------------------------------------------------------
    // Ghost helpers
    // ---------------------------------------------------------------------

    function seenDaysCount() external view returns (uint256) {
        return seenDays.length;
    }

    function _trackDay(uint256 day) internal {
        if (!_dayTracked[day]) {
            _dayTracked[day] = true;
            seenDays.push(day);
        }
    }

    function _dayWithInventory(uint256 seed) internal view returns (uint256 day, bool found) {
        uint256 len = seenDays.length;
        if (len == 0) return (0, false);
        uint256 start = seed % len;
        for (uint256 i; i < len; ++i) {
            uint256 candidate = seenDays[(start + i) % len];
            if (pool.inventory(candidate) != 0) return (candidate, true);
        }
        return (0, false);
    }

    receive() external payable { }
}

contract ForeverTicketPoolInvariantTest is TestBaseV2 {
    ForeverTicketPool internal pool;
    YieldCollectorModuleV2 internal module;
    MockWETH internal weth;
    MockAToken internal aWeth;
    MockAavePool internal aavePool;
    MockBasePaint internal basePaint;
    MockRewards internal rewards;
    MockSmartVault internal vault;
    TicketPoolHandler internal handler;

    function setUp() public {
        vm.warp(365 days);
        vm.roll(10_000);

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
            address(0xC0FFEE)
        );

        vault.enableModule(address(module));
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.authorizeModule, (address(module))));

        // Exercise the rounding-reserve path so invariant #1 covers it, per plan.
        vm.deal(address(vault), 1_000_000 ether);
        vault.ownerCall(address(pool), 1 gwei, abi.encodeCall(pool.fundRoundingReserve, ()));

        // Collection cannot be unpaused until a principal floor is on record.
        vault.ownerCall(address(module), 10 ether, abi.encodeCall(module.depositPrincipalETH, ()));
        vault.ownerCall(
            address(module),
            0,
            abi.encodeCall(module.setOperationalLimits, (module.HARD_MAX_AMOUNT(), module.HARD_MAX_EDITIONS()))
        );
        vault.ownerCall(address(module), 0, abi.encodeCall(module.unpauseCollection, ()));

        handler = new TicketPoolHandler(pool, module, aavePool, vault, basePaint);
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(handler);
    }

    // 1. Solvency, including the rounding reserve funded in setUp.
    function invariantSolvency() public view {
        assertTrue(pool.isSolvent());
        assertTrue(
            aWeth.balanceOf(address(pool))
                >= pool.totalTicketPrincipal() + pool.totalClaimablePrincipal() + pool.roundingReserveFloor()
        );
    }

    // 2. Ticket cap.
    function invariantTicketCapRespected() public view {
        assertTrue(pool.liveTicketCount() <= pool.maxTickets());
        assertTrue(pool.maxTickets() <= pool.MAX_TICKETS());
    }

    // 3. Recomputed per-ticket principal sum matches the running total.
    function invariantTicketPrincipalSumMatches() public view {
        uint256 len = pool.liveTicketCount();
        uint256 sum;
        for (uint256 i; i < len; ++i) {
            uint256 id = pool.liveTicketIds(i);
            (,, uint128 principal) = pool.tickets(id);
            sum += principal;
        }
        assertEq(sum, pool.totalTicketPrincipal());
    }

    // 4. Partition consistency: activated/pending regions and the slot round-trip.
    function invariantPartitionConsistency() public view {
        uint256 len = pool.liveTicketCount();
        assertTrue(pool.activatedCount() <= len);
        for (uint256 i; i < len; ++i) {
            uint256 id = pool.liveTicketIds(i);
            assertEq(pool.ticketSlot(id), i + 1);
            (address owner,,) = pool.tickets(id);
            assertTrue(owner != address(0));
        }
    }

    // 5. Inventory conservation across every day the handler has observed being banked.
    function invariantInventoryConservation() public view {
        uint256 len = handler.seenDaysCount();
        uint256 sumInventory;
        uint256 sumBalance;
        for (uint256 i; i < len; ++i) {
            uint256 day = handler.seenDays(i);
            sumInventory += pool.inventory(day);
            sumBalance += basePaint.balanceOf(address(pool), day);
        }
        assertEq(pool.totalInventory(), sumInventory);
        assertEq(sumInventory, sumBalance);
    }

    // 6. Pick guarantee: banked inventory can always cover every unspent, unexpired pick.
    //    Recomputed from picks(i)/pickSpent(i) directly -- livePickCount is documented as a
    //    lazy view counter that never decrements on natural expiry, so it is not trustworthy
    //    for this check.
    function invariantPickGuarantee() public view {
        uint256 total = handler.totalPicksCreated();
        uint256 liveUnspentUnexpired;
        for (uint256 i; i < total; ++i) {
            if (pool.pickSpent(i)) continue;
            (, uint64 expiresAt) = pool.picks(i);
            if (block.timestamp <= expiresAt) liveUnspentUnexpired += 1;
        }
        assertTrue(pool.totalInventory() >= liveUnspentUnexpired);
    }

    // 7. A spent pick never claims again: the on-chain spent count must track the handler's
    //    monotone claim counter exactly (pickSpent bits are never cleared by the contract).
    function invariantSpentPicksStayMonotone() public view {
        uint256 total = handler.totalPicksCreated();
        uint256 spentCount;
        for (uint256 i; i < total; ++i) {
            if (pool.pickSpent(i)) spentCount += 1;
        }
        assertEq(spentCount, handler.totalClaims());
    }

    // 8. Module operational bounds and the founder-vault principal floor.
    function invariantModuleBounds() public view {
        (uint256 amount, uint256 editions) = module.spentLast24Hours();
        assertTrue(amount <= module.HARD_MAX_AMOUNT());
        assertTrue(editions <= module.HARD_MAX_EDITIONS());
        assertTrue(aWeth.balanceOf(address(vault)) >= module.principalFloor());
    }
}
