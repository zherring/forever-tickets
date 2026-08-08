// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { ForeverTicketPool } from "../src/ForeverTicketPool.sol";
import { YieldCollectorModuleV2 } from "../src/YieldCollectorModuleV2.sol";
import { MainnetAddresses } from "../src/MainnetAddresses.sol";
import { ISmartVault } from "../src/interfaces/ExternalInterfaces.sol";

/// @dev Same minimal-interface pattern DeployV2.s.sol and TestBaseV2.sol use in this repo
///      (there is no forge-std dependency here) — only the cheatcodes this script needs.
interface VmVerify {
    function envAddress(string calldata name) external returns (address);
    function envOr(string calldata name, bool defaultValue) external returns (bool value);
    function toString(address value) external pure returns (string memory);
    function toString(uint256 value) external pure returns (string memory);
    function toString(bool value) external pure returns (string memory);
}

/// @notice Post-deployment readback verifier for the v2 lottery system (audit finding M7).
/// @dev Read-only: every check is a view call over already-deployed contracts, no broadcast.
///      Meant to be run after the full ops runbook (docs/12_LOTTERY_POOL_SPEC.md §8) — pool
///      deploy, module deploy, `authorizeModule`, `fundRoundingReserve`, `enableModule`,
///      principal funding, `setOperationalLimits` — not immediately after DeployV2.s.sol alone,
///      since several of the checks below (operational limits, principal floor) are only
///      meaningful once those SmartVault-side configuration calls have happened.
///
/// Usage:
///   forge script script/VerifyV2.s.sol --rpc-url $BASE_RPC
///
/// Required env vars (SMART_VAULT / POOL / PAUSE_GUARDIAN reuse the exact names
/// DeployV2.s.sol's DeployPoolV2/DeployModuleV2 read, so a deploy .env can be reused as-is):
///   SMART_VAULT      - the Splits SmartVault address
///   POOL             - the deployed ForeverTicketPool address
///   PAUSE_GUARDIAN   - the module's configured pause guardian address
///   MODULE           - the deployed YieldCollectorModuleV2 address. DeployV2.s.sol has no env
///                      var for this (it deploys the module fresh in the same run and never
///                      reads its own output address back), so this name is introduced here
///                      following DeployV2's existing single-word convention (`POOL`).
///
/// Optional env vars:
///   EXPECT_PAUSED    - "true"/"false", default true. Whether module.manuallyPaused() is
///                      expected to read true (fresh/rehearsal deployment) or false (go-live
///                      deployment, run after step 9 of the ops runbook).
contract VerifyV2 {
    VmVerify private constant vm = VmVerify(address(uint160(uint256(keccak256("hevm cheat code")))));
    /// @dev Foundry's well-known console-log precompile address. Logged to via a raw low-level
    ///      `.call` (not a typed interface call) because this address carries no real code:
    ///      Solidity's automatic EXTCODESIZE guard on ordinary high-level interface calls would
    ///      revert before the call is even made. forge-std's own console.sol/console2.sol go
    ///      through the same raw-call path for the same reason.
    address private constant CONSOLE = 0x000000000000000000636F6e736F6c652e6c6f67;

    /// @notice Broadcast-free entrypoint: `forge script script/VerifyV2.s.sol --rpc-url $BASE_RPC`.
    function run() external {
        require(block.chainid == MainnetAddresses.BASE_CHAIN_ID, "Base only");

        address smartVaultAddr = vm.envAddress("SMART_VAULT");
        address poolAddr = vm.envAddress("POOL");
        address moduleAddr = vm.envAddress("MODULE");
        address pauseGuardianAddr = vm.envAddress("PAUSE_GUARDIAN");
        bool expectPaused = vm.envOr("EXPECT_PAUSED", true);

        verify(smartVaultAddr, poolAddr, moduleAddr, pauseGuardianAddr, expectPaused);
    }

    /// @notice Runs every readback check and reverts if any of them failed, so the script's
    ///         process exit code signals pass/fail. Thin wrapper around `runChecks` so a test
    ///         can assert the revert behavior directly (see test/VerifyV2.t.sol).
    function verify(
        address smartVaultAddr,
        address poolAddr,
        address moduleAddr,
        address pauseGuardianAddr,
        bool expectPaused
    ) public returns (bool allPassed) {
        allPassed = runChecks(smartVaultAddr, poolAddr, moduleAddr, pauseGuardianAddr, expectPaused);
        require(allPassed, "VerifyV2: one or more checks failed");
    }

    /// @notice Runs every readback check, logging PASS/FAIL with actual-vs-expected for each,
    ///         and returns whether all of them passed. Does not revert, so a caller (including a
    ///         test) can call this directly and inspect the boolean result rather than catching a
    ///         revert.
    function runChecks(
        address smartVaultAddr,
        address poolAddr,
        address moduleAddr,
        address pauseGuardianAddr,
        bool expectPaused
    ) public returns (bool allPassed) {
        ForeverTicketPool pool = ForeverTicketPool(payable(poolAddr));
        YieldCollectorModuleV2 module = YieldCollectorModuleV2(payable(moduleAddr));
        ISmartVault vaultView = ISmartVault(smartVaultAddr);

        allPassed = true;
        _log("== VerifyV2: post-deploy readback (audit M7) ==");

        // ---------------------------------------------------------------
        // 1. Cross-links
        // ---------------------------------------------------------------
        _log("-- cross-links --");
        allPassed = _checkAddr("module.pool() == POOL", address(module.pool()), poolAddr) && allPassed;
        allPassed =
            _checkAddr("pool.smartVault() == SMART_VAULT", pool.smartVault(), smartVaultAddr) && allPassed;
        allPassed = _checkAddr(
            "module.smartVault() == SMART_VAULT", address(module.smartVault()), smartVaultAddr
        ) && allPassed;
        allPassed =
            _checkAddr("pool.collectionModule() == MODULE", pool.collectionModule(), moduleAddr) && allPassed;
        allPassed = _checkAddr(
            "module.pauseGuardian() == PAUSE_GUARDIAN", module.pauseGuardian(), pauseGuardianAddr
        ) && allPassed;

        allPassed = _checkAddr(
            "module.weth() == MainnetAddresses.WETH", address(module.weth()), MainnetAddresses.WETH
        ) && allPassed;
        allPassed = _checkAddr(
            "module.aWeth() == MainnetAddresses.AAVE_V3_AWETH",
            address(module.aWeth()),
            MainnetAddresses.AAVE_V3_AWETH
        ) && allPassed;
        allPassed = _checkAddr(
            "module.aavePool() == MainnetAddresses.AAVE_V3_POOL",
            address(module.aavePool()),
            MainnetAddresses.AAVE_V3_POOL
        ) && allPassed;
        allPassed = _checkAddr(
            "module.basePaint() == MainnetAddresses.BASEPAINT",
            address(module.basePaint()),
            MainnetAddresses.BASEPAINT
        ) && allPassed;
        allPassed = _checkAddr(
            "module.basePaintRewards() == MainnetAddresses.BASEPAINT_REWARDS",
            address(module.basePaintRewards()),
            MainnetAddresses.BASEPAINT_REWARDS
        ) && allPassed;

        allPassed = _checkAddr(
            "pool.weth() == MainnetAddresses.WETH", address(pool.weth()), MainnetAddresses.WETH
        ) && allPassed;
        allPassed = _checkAddr(
            "pool.aWeth() == MainnetAddresses.AAVE_V3_AWETH",
            address(pool.aWeth()),
            MainnetAddresses.AAVE_V3_AWETH
        ) && allPassed;
        allPassed = _checkAddr(
            "pool.aavePool() == MainnetAddresses.AAVE_V3_POOL",
            address(pool.aavePool()),
            MainnetAddresses.AAVE_V3_POOL
        ) && allPassed;
        allPassed = _checkAddr(
            "pool.basePaint() == MainnetAddresses.BASEPAINT",
            address(pool.basePaint()),
            MainnetAddresses.BASEPAINT
        ) && allPassed;
        allPassed = _checkAddr(
            "pool.basePaintRewards() == MainnetAddresses.BASEPAINT_REWARDS",
            pool.basePaintRewards(),
            MainnetAddresses.BASEPAINT_REWARDS
        ) && allPassed;

        // ---------------------------------------------------------------
        // 2. Module enablement
        // ---------------------------------------------------------------
        _log("-- module enablement --");
        allPassed = _checkBool(
            "smartVault.isModuleEnabled(MODULE)", vaultView.isModuleEnabled(moduleAddr), true
        ) && allPassed;
        _log(
            "NOTE: ISmartVault exposes isModuleEnabled(address) only, no module enumeration, so "
            "\"nothing but V2 is enabled\" cannot be verified as a set-equality check here. v1 no "
            "longer exists in this repo to check against by address either. Confirm v1 is "
            "disabled operationally (see ops runbook step 6) before go-live."
        );

        // ---------------------------------------------------------------
        // 3. Principal floor
        // ---------------------------------------------------------------
        _log("-- principal floor --");
        uint256 floor = module.principalFloor();
        uint256 vaultAWeth = module.aWeth().balanceOf(smartVaultAddr);
        allPassed = _checkNonZero("module.principalFloor() != 0", floor) && allPassed;
        // DeployV2.s.sol does not fund the principal floor itself (that is a separate,
        // operator-timed SmartVault call, §8 step in docs/12_LOTTERY_POOL_SPEC.md), so there is
        // no fixed "expected funding constant" to check the floor against here. What IS always
        // checkable, and is the exact invariant the module itself enforces on every state
        // change (`_requireFloorCovered`), is that the recorded floor never exceeds the vault's
        // current aWETH balance. Asserting floor == balance instead would spuriously fail the
        // moment any yield accrues, which is the module's normal, expected operating state.
        allPassed = _checkLe(
            "module.principalFloor() <= vault aWETH balance (floor covered)", floor, vaultAWeth
        ) && allPassed;

        // ---------------------------------------------------------------
        // 4. Operational limits
        // ---------------------------------------------------------------
        _log("-- operational limits --");
        uint256 maxAmount = module.maxAmount();
        uint256 maxEditions = module.maxEditions();
        uint256 hardMaxAmount = module.HARD_MAX_AMOUNT();
        uint256 hardMaxEditions = module.HARD_MAX_EDITIONS();
        allPassed = _checkNonZero("module.maxAmount() != 0", maxAmount) && allPassed;
        allPassed = _checkNonZero("module.maxEditions() != 0", maxEditions) && allPassed;
        allPassed = _checkLe("module.maxAmount() <= HARD_MAX_AMOUNT", maxAmount, hardMaxAmount) && allPassed;
        allPassed =
            _checkLe("module.maxEditions() <= HARD_MAX_EDITIONS", maxEditions, hardMaxEditions) && allPassed;

        // ---------------------------------------------------------------
        // 5. Pause state
        // ---------------------------------------------------------------
        _log("-- pause state --");
        allPassed = _checkBool(
            "module.manuallyPaused() == EXPECT_PAUSED", module.manuallyPaused(), expectPaused
        ) && allPassed;

        // ---------------------------------------------------------------
        // 6. Pool config
        // ---------------------------------------------------------------
        _log("-- pool config --");
        allPassed = _checkEqUint(
            "pool.ticketPrice() == pool.DEFAULT_TICKET_PRICE()",
            pool.ticketPrice(),
            pool.DEFAULT_TICKET_PRICE()
        ) && allPassed;
        allPassed = _checkEqUint(
            "pool.maxTickets() == pool.DEFAULT_MAX_TICKETS()", pool.maxTickets(), pool.DEFAULT_MAX_TICKETS()
        ) && allPassed;
        allPassed = _checkLe(
            "pool.ticketPrice() <= pool.MAX_TICKET_PRICE()", pool.ticketPrice(), pool.MAX_TICKET_PRICE()
        ) && allPassed;
        allPassed = _checkLe("pool.maxTickets() <= pool.MAX_TICKETS()", pool.maxTickets(), pool.MAX_TICKETS())
            && allPassed;

        // ---------------------------------------------------------------
        // 7. Funding
        // ---------------------------------------------------------------
        _log("-- funding --");
        allPassed = _checkGe("vault aWETH balance >= module.principalFloor()", vaultAWeth, floor) && allPassed;
        allPassed = _checkNonZero(
            "pool.roundingReserveFloor() != 0 (mandatory before the pool can go live)",
            pool.roundingReserveFloor()
        ) && allPassed;
        allPassed = _checkEqUint("pool holds no unexpected loose ETH", poolAddr.balance, 0) && allPassed;
        allPassed = _checkEqUint("module holds no unexpected loose ETH", moduleAddr.balance, 0) && allPassed;

        _log("================================================");
        _log(allPassed ? "VerifyV2: ALL CHECKS PASSED" : "VerifyV2: ONE OR MORE CHECKS FAILED");
    }

    // ---------------------------------------------------------------
    // Internal check/log helpers
    // ---------------------------------------------------------------

    function _checkAddr(string memory label, address actual, address expected) internal returns (bool ok) {
        ok = actual == expected;
        _log(
            string.concat(
                ok ? "[PASS] " : "[FAIL] ",
                label,
                " | actual=",
                vm.toString(actual),
                " expected=",
                vm.toString(expected)
            )
        );
    }

    function _checkBool(string memory label, bool actual, bool expected) internal returns (bool ok) {
        ok = actual == expected;
        _log(
            string.concat(
                ok ? "[PASS] " : "[FAIL] ",
                label,
                " | actual=",
                vm.toString(actual),
                " expected=",
                vm.toString(expected)
            )
        );
    }

    function _checkEqUint(string memory label, uint256 actual, uint256 expected) internal returns (bool ok) {
        ok = actual == expected;
        _log(
            string.concat(
                ok ? "[PASS] " : "[FAIL] ",
                label,
                " | actual=",
                vm.toString(actual),
                " expected=",
                vm.toString(expected)
            )
        );
    }

    function _checkNonZero(string memory label, uint256 actual) internal returns (bool ok) {
        ok = actual != 0;
        _log(string.concat(ok ? "[PASS] " : "[FAIL] ", label, " | actual=", vm.toString(actual)));
    }

    function _checkLe(string memory label, uint256 actual, uint256 ceiling) internal returns (bool ok) {
        ok = actual <= ceiling;
        _log(
            string.concat(
                ok ? "[PASS] " : "[FAIL] ",
                label,
                " | actual=",
                vm.toString(actual),
                " ceiling=",
                vm.toString(ceiling)
            )
        );
    }

    function _checkGe(string memory label, uint256 actual, uint256 floorValue) internal returns (bool ok) {
        ok = actual >= floorValue;
        _log(
            string.concat(
                ok ? "[PASS] " : "[FAIL] ",
                label,
                " | actual=",
                vm.toString(actual),
                " floor=",
                vm.toString(floorValue)
            )
        );
    }

    function _log(string memory message) internal {
        (bool ok,) = CONSOLE.call(abi.encodeWithSignature("log(string)", message));
        ok; // console logging is best-effort; never let it affect check results
    }
}
