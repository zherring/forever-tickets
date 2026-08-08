// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { ForeverTicketPool } from "../src/ForeverTicketPool.sol";
import { YieldCollectorModuleV2 } from "../src/YieldCollectorModuleV2.sol";
import { MainnetAddresses } from "../src/MainnetAddresses.sol";
import { VerifyV2 } from "../script/VerifyV2.s.sol";
import { TestBaseV2 } from "./utils/TestBaseV2.sol";
import {
    MockAToken,
    MockAavePool,
    MockBasePaint,
    MockRewards,
    MockSmartVault,
    MockWETH
} from "./mocks/Mocks.sol";

/// @dev TestBaseV2's own `Vm` interface doesn't expose `etch`. Rather than widening that shared
///      interface for a single test, this follows the exact pattern TestBaseV2 documents for
///      itself: its own narrowly-scoped cheatcode interface, at the same well-known address,
///      under a differently-named constant so the two `vm`-family constants never collide.
interface VmEtch {
    function etch(address target, bytes calldata newRuntimeBytecode) external;
}

/// @notice Proves VerifyV2's check function PASSes against a fully-configured mock v2
///         deployment and FAILs (reverts) against a deliberately broken one.
/// @dev Kept (not deleted) as a small regression guard on the verifier script itself — it is the
///      only place that exercises `VerifyV2.runChecks`/`verify` end to end against a live
///      cross-link/config graph, so a future edit to VerifyV2.s.sol that silently stops checking
///      something would otherwise go unnoticed until it was run against a real deployment.
contract VerifyV2Test is TestBaseV2 {
    VmEtch private constant vmEtch = VmEtch(address(uint160(uint256(keccak256("hevm cheat code")))));

    MockWETH internal weth;
    MockAToken internal aWeth;
    MockAavePool internal aavePool;
    MockBasePaint internal basePaint;
    MockRewards internal rewards;
    MockSmartVault internal vault;
    ForeverTicketPool internal pool;
    YieldCollectorModuleV2 internal module;
    VerifyV2 internal verifier;
    address internal guardian;

    function setUp() public {
        guardian = vm.addr(0xCAFE);

        // Etch mock bytecode at the exact MainnetAddresses.* constants so VerifyV2's token
        // cross-checks (which compare against those hardcoded constants) have something real to
        // compare against, without needing a live Base fork.
        MockWETH wethImpl = new MockWETH();
        vmEtch.etch(MainnetAddresses.WETH, address(wethImpl).code);
        weth = MockWETH(payable(MainnetAddresses.WETH));

        MockAToken aWethImpl = new MockAToken(MainnetAddresses.WETH);
        vmEtch.etch(MainnetAddresses.AAVE_V3_AWETH, address(aWethImpl).code);
        aWeth = MockAToken(MainnetAddresses.AAVE_V3_AWETH);

        MockAavePool aavePoolImpl = new MockAavePool(weth, aWeth);
        vmEtch.etch(MainnetAddresses.AAVE_V3_POOL, address(aavePoolImpl).code);
        aavePool = MockAavePool(payable(MainnetAddresses.AAVE_V3_POOL));
        aWeth.setPool(address(aavePool));

        MockBasePaint basePaintImpl = new MockBasePaint();
        vmEtch.etch(MainnetAddresses.BASEPAINT, address(basePaintImpl).code);
        basePaint = MockBasePaint(MainnetAddresses.BASEPAINT);

        MockRewards rewardsImpl = new MockRewards(basePaint);
        vmEtch.etch(MainnetAddresses.BASEPAINT_REWARDS, address(rewardsImpl).code);
        rewards = MockRewards(MainnetAddresses.BASEPAINT_REWARDS);

        vault = new MockSmartVault();

        pool = new ForeverTicketPool(
            address(vault),
            address(basePaint),
            address(rewards),
            address(weth),
            address(aWeth),
            address(aavePool)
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

        verifier = new VerifyV2();

        vm.deal(address(vault), 100 ether);
        vault.enableModule(address(module));
        vault.ownerCall(address(pool), 0, abi.encodeCall(pool.authorizeModule, (address(module))));
        vault.ownerCall(address(pool), 1 gwei, abi.encodeCall(pool.fundRoundingReserve, ()));
        vault.ownerCall(address(module), 10 ether, abi.encodeCall(module.depositPrincipalETH, ()));
        vault.ownerCall(
            address(module), 0, abi.encodeCall(module.setOperationalLimits, (uint256(0.01 ether), uint256(3)))
        );
    }

    function testPassesOnFullyConfiguredDeployment() public {
        bool ok = verifier.runChecks(address(vault), address(pool), address(module), guardian, true);
        assertTrue(ok);

        // verify() must not revert on the same good config, and must echo the same result.
        bool verified = verifier.verify(address(vault), address(pool), address(module), guardian, true);
        assertTrue(verified);
    }

    function testRevertsOnZeroPrincipalFloor() public {
        // Deliberately break config: force the recorded principal floor to zero. Allowed here
        // because emergencySetPrincipalFloor only requires whenManuallyPaused, and the module is
        // still paused (unpauseCollection was never called in setUp).
        vault.ownerCall(address(module), 0, abi.encodeCall(module.emergencySetPrincipalFloor, (uint256(0))));

        bool ok = verifier.runChecks(address(vault), address(pool), address(module), guardian, true);
        assertFalse(ok);

        vm.expectRevert();
        verifier.verify(address(vault), address(pool), address(module), guardian, true);
    }
}
