// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// KNOWN DEFECT K-3 (tools/RELEASE.md §15, "Found by the 2026-12-04 audit"). A CHARACTERIZATION test: it PINS THE
// CURRENT, WRONG BEHAVIOUR so the defect stays visible and its fix is noticed. A pass here is NOT a passing gate.
// When the finding is fixed, this test MUST be inverted (or replaced by the test of the right behaviour) in the same
// change: a fix that leaves it passing has not fixed the finding.
//
// Written by the auditor as a proof of concept and run unmodified by an independent verifier at main b2b7e21.
//
// What it shows, at b2b7e21: once a transition has expired, anyone may call `abortTransition()` on the ledger, and
// that call sets `cooldownUntil = block.number + maxTransitionBlocks` (src/core/LedgerControl.sol:590-601). The
// lazily observed expiry sets `deadline + maxTransitionBlocks` instead (LedgerControl.sol:544-546, 571-572). So a
// stranger who waits and calls it just before the controller's next activation moves the end of the cooldown from a
// block long past to a full `maxTransitionBlocks` in the future, and the controller's next `beginTransition` is
// refused E_TRANSITION_COOLDOWN for that long. One call per expired transition.
//
// Expected to PASS at b2b7e21 (it asserts the behaviour the report describes).

import {ControlFixture} from "../harness/ControlFixture.sol";
import {E_TRANSITION_COOLDOWN} from "../../src/interfaces/Errors.sol";

contract StrangerAbortRestartsCooldownPoC is ControlFixture {
    uint32 internal constant MAX_BLOCKS = 7_200; // KernelDeploy.s1Limits().maxTransitionBlocks

    function setUp() public override {
        super.setUp();
        vm.roll(1_000);
    }

    function test_stranger_abort_after_expiry_restarts_the_cooldown() public {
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
        assertEq(
            transitionWord().cooldownUntil,
            later + MAX_BLOCKS,
            "the stranger's abort counts the cooldown from now"
        );
        activate(nextSet());
        vm.expectRevert(
            abi.encodeWithSelector(E_TRANSITION_COOLDOWN.selector, uint48(later + MAX_BLOCKS))
        );
        ctl.beginTransition(3, uint48(later + 100));

        // refused until a full maxTransitionBlocks after the stranger's call
        vm.roll(later + MAX_BLOCKS - 1);
        uint48 d = uint48(later + MAX_BLOCKS + 99);
        vm.expectRevert(
            abi.encodeWithSelector(E_TRANSITION_COOLDOWN.selector, uint48(later + MAX_BLOCKS))
        );
        ctl.beginTransition(3, d);
        vm.roll(later + MAX_BLOCKS);
        ctl.beginTransition(3, d);
        assertEq(transitionWord().target, 3);
    }
}
