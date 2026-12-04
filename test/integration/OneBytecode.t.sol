// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Vm} from "forge-std/Vm.sol";
import {KernelFixture} from "../harness/KernelFixture.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {LockCheck} from "../harness/LockCheck.sol";
import {Action} from "../../src/interfaces/Actions.sol";

/// @notice One bytecode on every chain (docs/SHANGHAI-PORT.md "The decision"): the release bytes are compiled for
///         Shanghai, and the same bytes run under the rules of every later fork. This suite runs one publication of
///         the Shanghai build under Shanghai's rules and again, from the same state, under Cancun's, Prague's and
///         Osaka's (`vm.setEvmVersion`), and asserts the gas is the same to the unit: those forks price every opcode
///         the bytes use as Shanghai does. So what gas/model.json's `shanghai` rows say is what the release bytes
///         cost on a Prague chain too.
/// @dev Runs only on the default profile (the Shanghai build). Under `FOUNDRY_EVM_VERSION=prague` and the amsterdam
///      profile the bytes are another compile, and the suite skips.
contract OneBytecodeTest is KernelFixture {
    function _publication(bytes32 tag) internal pure returns (Action[] memory a, bytes[] memory b) {
        bytes memory body = abi.encode("one-bytecode/body", tag);
        a = _acts(
            _create(keccak256(abi.encode("one-bytecode/subject", tag))),
            _publish(TYPE_OK, body),
            _bind(
                FOLDER,
                keccak256(abi.encode("one-bytecode/folder", tag)),
                ROLE,
                _rid(TYPE_OK, "seed"),
                0
            )
        );
        b = _bodies(3, 1, body);
    }

    /// The gas of one publication (the execute frame, a transaction of its own under isolation), then the state
    /// rolled back so the next measurement starts from the same place.
    function _measure(string memory evm) internal returns (uint256 gas, int256 refund) {
        uint256 snap = vm.snapshotState();
        vm.setEvmVersion(evm);
        (Action[] memory a, bytes[] memory b) = _publication("measured");
        vm.cool(k.proxy);
        ledger.execute(a, b, _native(_nonce(principal)), "");
        Vm.Gas memory f = vm.lastFrameGas();
        LockCheck.assertClear(k.proxy);
        (gas, refund) = (f.gasTotalUsed, f.gasRefunded);
        emit log_named_uint(string.concat("one publication under ", evm, ", gas"), gas);
        emit log_named_int(string.concat("one publication under ", evm, ", refund"), refund);
        vm.revertToState(snap);
    }

    function test_the_shanghai_bytes_cost_the_same_under_every_later_forks_rules() public {
        if (keccak256(bytes(KernelDeploy.schedule())) != keccak256("shanghai")) {
            vm.skip(true);
            return;
        }
        bytes memory seed = "seed";
        _exec(_acts(_publish(TYPE_OK, seed)), _bodies(1, 0, seed));
        (uint256 shanghai, int256 refund) = _measure("shanghai");
        string[3] memory later = ["cancun", "prague", "osaka"];
        for (uint256 i; i < later.length; ++i) {
            (uint256 gas, int256 r) = _measure(later[i]);
            assertEq(gas, shanghai, string.concat("the same gas under ", later[i]));
            assertEq(r, refund, string.concat("the same refund under ", later[i]));
        }
        // the lock's clear refunds a slot set and cleared in the transaction: 19,900 on these schedules
        assertGe(refund, 19_900, "the refund carries the lock's clear");
    }
}
