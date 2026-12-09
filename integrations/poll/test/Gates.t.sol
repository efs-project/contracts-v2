// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {GatedPoll} from "../src/GatedPoll.sol";
import {BiomapperGate} from "../src/gates/BiomapperGate.sol";
import {TestGate} from "../src/gates/TestGate.sol";
import {MockBiomapper} from "@biomapper-sdk/mock/MockBiomapper.sol";
import {IBiomapperLogRead} from "@biomapper-sdk/core/IBiomapperLogRead.sol";

/// The Biomapper gate against Humanode's own mock of Biomapper and BiomapperLog.
contract GatesTest is Test {
    GatedPoll internal poll;
    MockBiomapper internal biomapper;
    IBiomapperLogRead internal biomapperLog;
    BiomapperGate internal gate;

    address internal ann = address(0xA1);
    address internal bob = address(0xB2);
    address internal sybil = address(0x5B);

    /// The contracts under test. The published-bytes suite (test/Published.t.sol) deploys the committed creation code.
    function _newPoll() internal virtual returns (GatedPoll) {
        return new GatedPoll();
    }

    function _newGate(address log) internal virtual returns (BiomapperGate) {
        return new BiomapperGate(log);
    }

    function setUp() public {
        vm.roll(1000);
        poll = _newPoll();
        biomapper = new MockBiomapper(); // starts generation 1000
        biomapperLog = IBiomapperLogRead(biomapper.getMockBiomapperLogAddress());
        gate = _newGate(address(biomapperLog));
    }

    function _poll(uint256 generation) internal view returns (GatedPoll.Poll memory) {
        return GatedPoll.Poll({
            author: bytes32(uint256(1)),
            gate: address(gate),
            scope: bytes32(generation),
            choices: 3,
            subject: keccak256("file")
        });
    }

    function test_gate_isFixedToItsLog() public view {
        assertEq(gate.BIOMAPPER_LOG(), address(biomapperLog));
        assertEq(gate.KIND(), "efs.gate.biomapper/1");
        assertEq(gate.currentScope(), bytes32(uint256(1000)));
    }

    function test_gate_refusesALogWithNoCode() public {
        vm.expectRevert(abi.encodeWithSelector(BiomapperGate.NoCode.selector, address(0xDEAD)));
        new BiomapperGate(address(0xDEAD));
        vm.expectRevert(abi.encodeWithSelector(BiomapperGate.NoCode.selector, address(0)));
        new BiomapperGate(address(0));
    }

    function test_gate_eligibleOnlyWhenBiomappedInTheNamedGeneration() public {
        assertFalse(gate.eligible(ann, bytes32(uint256(1000))));
        vm.roll(1005);
        biomapper.biomap(ann, keccak256("ann's face"));
        assertTrue(gate.eligible(ann, bytes32(uint256(1000))));
        assertFalse(gate.eligible(bob, bytes32(uint256(1000))));
        // a number that is not a generation, and zero, name nobody
        assertFalse(gate.eligible(ann, bytes32(uint256(1001))));
        assertFalse(gate.eligible(ann, bytes32(0)));
        assertFalse(gate.eligible(ann, bytes32(type(uint256).max)));
    }

    function test_vote_onlyUniqueHumansCount() public {
        vm.roll(1005);
        biomapper.biomap(ann, keccak256("ann's face"));
        GatedPoll.Poll memory p = _poll(1000);

        vm.prank(ann);
        poll.vote(p, 2);
        vm.expectRevert(
            abi.encodeWithSelector(GatedPoll.NotEligible.selector, bob, address(gate), bytes32(uint256(1000)))
        );
        vm.prank(bob);
        poll.vote(p, 0);

        (, uint64[] memory counts, uint256 total) = poll.tally(p);
        assertEq(counts[2], 1);
        assertEq(total, 1);
    }

    function test_vote_zeroScopeNeverCounts() public {
        vm.roll(1005);
        biomapper.biomap(ann, keccak256("ann's face"));
        GatedPoll.Poll memory p = _poll(0);
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.NotEligible.selector, ann, address(gate), bytes32(0)));
        vm.prank(ann);
        poll.vote(p, 0);
    }

    /// One person, one vote across a generation change: the same face biomaps a second address in the new
    /// generation. In the poll of the old generation only the first address counts, and in a poll of the new
    /// generation only the second. No poll counts the person twice.
    function test_generationChange_onePersonNeverCountsTwiceInOnePoll() public {
        vm.roll(1005);
        biomapper.biomap(ann, keccak256("ann's face"));
        GatedPoll.Poll memory oldPoll = _poll(1000);
        vm.prank(ann);
        poll.vote(oldPoll, 1);

        vm.roll(2000);
        biomapper.initGeneration(); // generation 2000: nobody is mapped in it
        assertEq(gate.currentScope(), bytes32(uint256(2000)));
        vm.roll(2003);
        biomapper.biomap(sybil, keccak256("ann's face")); // the same person, another address

        // the old poll: ann still counts and can still move her vote; her second address cannot join
        assertTrue(gate.eligible(ann, bytes32(uint256(1000))));
        vm.prank(ann);
        poll.vote(oldPoll, 2);
        vm.expectRevert(
            abi.encodeWithSelector(GatedPoll.NotEligible.selector, sybil, address(gate), bytes32(uint256(1000)))
        );
        vm.prank(sybil);
        poll.vote(oldPoll, 2);
        (,, uint256 total) = poll.tally(oldPoll);
        assertEq(total, 1);

        // a poll of the new generation: only the second address
        GatedPoll.Poll memory newPoll = _poll(2000);
        vm.expectRevert(
            abi.encodeWithSelector(GatedPoll.NotEligible.selector, ann, address(gate), bytes32(uint256(2000)))
        );
        vm.prank(ann);
        poll.vote(newPoll, 0);
        vm.prank(sybil);
        poll.vote(newPoll, 0);
        (,, total) = poll.tally(newPoll);
        assertEq(total, 1);
    }

    function test_testGate_saysTestAndIsOpen() public {
        TestGate t = new TestGate();
        assertEq(t.KIND(), "efs.gate.TEST/1");
        assertEq(t.WARNING(), "TEST GATE. Anyone can make any account eligible. This is not a proof of personhood.");
        bytes32 scope = keccak256("rehearsal 1");
        assertFalse(t.eligible(bob, scope));
        vm.prank(sybil);
        t.allow(scope, bob); // anyone can add anyone
        assertTrue(t.eligible(bob, scope));
        assertFalse(t.eligible(bob, keccak256("rehearsal 2")));
        assertTrue(t.allowed(scope, bob));
    }
}
