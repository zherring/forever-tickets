// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { ForeverTicketPool } from "../src/ForeverTicketPool.sol";
import { YieldCollectorModuleV2 } from "../src/YieldCollectorModuleV2.sol";
import { MainnetAddresses } from "../src/MainnetAddresses.sol";

interface VmDeploy {
    function envAddress(string calldata name) external returns (address);
    function startBroadcast() external;
    function stopBroadcast() external;
}

contract DeployPoolV2 {
    VmDeploy private constant vm = VmDeploy(address(uint160(uint256(keccak256("hevm cheat code")))));

    event PoolV2Deployment(address indexed pool, address indexed smartVault);

    function run() external returns (ForeverTicketPool pool) {
        require(block.chainid == MainnetAddresses.BASE_CHAIN_ID, "Base only");
        address smartVault = vm.envAddress("SMART_VAULT");

        vm.startBroadcast();
        pool = new ForeverTicketPool(
            smartVault,
            MainnetAddresses.BASEPAINT,
            MainnetAddresses.BASEPAINT_REWARDS,
            MainnetAddresses.WETH,
            MainnetAddresses.AAVE_V3_AWETH,
            MainnetAddresses.AAVE_V3_POOL
        );
        vm.stopBroadcast();

        emit PoolV2Deployment(address(pool), smartVault);
    }
}

contract DeployModuleV2 {
    VmDeploy private constant vm = VmDeploy(address(uint160(uint256(keccak256("hevm cheat code")))));

    event ModuleV2Deployment(address indexed module, address indexed pool, address indexed smartVault);

    function run() external returns (YieldCollectorModuleV2 module) {
        require(block.chainid == MainnetAddresses.BASE_CHAIN_ID, "Base only");
        address smartVault = vm.envAddress("SMART_VAULT");
        address pool = vm.envAddress("POOL");
        address guardian = vm.envAddress("PAUSE_GUARDIAN");

        vm.startBroadcast();
        module = new YieldCollectorModuleV2(
            smartVault,
            MainnetAddresses.WETH,
            MainnetAddresses.AAVE_V3_AWETH,
            MainnetAddresses.AAVE_V3_POOL,
            MainnetAddresses.BASEPAINT,
            MainnetAddresses.BASEPAINT_REWARDS,
            pool,
            guardian
        );
        vm.stopBroadcast();

        emit ModuleV2Deployment(address(module), pool, smartVault);
    }
}
