// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {IERC20Like, StumpBox} from "../src/StumpBox.sol";

/// Deploys StumpBox for $IGNOT on Robinhood Chain. The deployer becomes the owner; the sealer is the one argument.
/// Without --broadcast this only simulates:
///   forge script script/DeployStumpBox.s.sol --sig "run(address)" <sealer> --rpc-url <node>
contract DeployStumpBox is Script {
    uint256 internal constant CHAIN_ID = 4663;
    IERC20Like internal constant IGNOT = IERC20Like(0x6CB26c30326A4598489B34e4D2550d6455f16630);
    uint256 internal constant BURN_AMOUNT = 250_000e18;
    uint256 internal constant MAX_PER_EXAM = 10;

    function run(address initialSealer) external returns (StumpBox box) {
        require(block.chainid == CHAIN_ID, "not Robinhood Chain");
        vm.startBroadcast();
        box = new StumpBox(IGNOT, BURN_AMOUNT, MAX_PER_EXAM, initialSealer);
        vm.stopBroadcast();
        console.log("StumpBox   ", address(box));
        console.log("owner      ", box.owner());
        console.log("token      ", address(box.token()));
        console.log("burnAmount ", box.burnAmount());
        console.log("maxPerExam ", box.maxPerExam());
        console.log("sealer     ", box.sealer());
        console.log("constructor args, ABI-encoded:");
        console.logBytes(abi.encode(IGNOT, BURN_AMOUNT, MAX_PER_EXAM, initialSealer));
    }
}
