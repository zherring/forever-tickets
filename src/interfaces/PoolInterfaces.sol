// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { ISmartVault } from "./ExternalInterfaces.sol";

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
