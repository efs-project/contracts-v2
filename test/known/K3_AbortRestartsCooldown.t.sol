// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// K-3: clearing an expired pause must never extend it (tools/RELEASE.md §15).

import {ControlFixture} from "../harness/ControlFixture.sol";

contract ExpiredAbortCooldownTest is ControlFixture {
    uint32 internal constant MAX_BLOCKS = 7_200; // KernelDeploy.s1Limits().maxTransitionBlocks

    function setUp() public override {
        super.setUp();
        vm.roll(1_000);
    }

    function test_stranger_abort_after_expiry_cannot_restart_the_cooldown() public {
        uint48 deadline = uint48(vm.getBlockNumber() + 100);
        ctl.beginTransition(2, deadline);
        // the transition expires and nobody observes it; five full cooldowns pass
        uint256 later = uint256(deadline) + 5 * uint256(MAX_BLOCKS);
        vm.roll(later);

        // baseline: the controller activates revision 2 and pauses again at once for revision 3
        uint256 snap = vm.snapshotState();
        activate(nextSet());
        assertEq(
            transitionWord().cooldownUntil,
            uint256(deadline) + MAX_BLOCKS,
            "the observed expiry counts the cooldown from the old deadline"
        );
        ctl.beginTransition(3, uint48(later + 100));
        assertEq(transitionWord().target, 3, "baseline: the next pause begins");
        vm.revertToState(snap);

        // the same block, with a stranger's call first
        vm.prank(stranger);
        ctl.abortTransition();
        assertEq(transitionWord().cooldownUntil, uint256(deadline) + MAX_BLOCKS);
        activate(nextSet());
        ctl.beginTransition(3, uint48(later + 100));
        assertEq(transitionWord().target, 3);
    }
}
