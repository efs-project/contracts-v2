// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {stdError} from "forge-std/StdError.sol";
import {GatedPoll} from "../src/GatedPoll.sol";

// The tests asked for by the independent review of the two contracts before their permanent deployment (2026-12-09):
// a stateful invariant over several polls at once, the count lanes at their limits, the state rebuilt from the logs
// alone, and gates that misbehave in the ways the review listed. They change no contract.

/// Everyone is eligible everywhere.
contract EveryoneGate {
    function eligible(address, bytes32) external pure returns (bool) {
        return true;
    }
}

/// A gate that uses up all the gas it is given.
contract BurningGate {
    fallback() external {
        assembly {
            for {} 1 {} {}
        }
    }
}

/// A gate that answers 64 bytes: the first word is 1, the second is noise.
contract LongAnswerGate {
    fallback() external {
        assembly {
            mstore(0, 1)
            mstore(32, 0xdeadbeef)
            return(0, 64)
        }
    }
}

/// A gate that reverts with whatever bytes it was told to: the counter's own error words among them.
contract MimicGate {
    bytes public answer;

    function set(bytes calldata a) external {
        answer = a;
    }

    fallback() external {
        bytes memory a = answer;
        assembly {
            revert(add(a, 32), mload(a))
        }
    }
}

/// Drives one counter through votes, changes and retracts on six polls at once, and keeps its own count.
contract PollHandler is Test {
    GatedPoll public immutable POLL;
    address public immutable GATE;
    uint16[6] public choicesOf = [uint16(1), 4, 5, 8, 255, 256];
    address[8] public actors;
    /// poll index => actor => choice + 1
    mapping(uint256 => mapping(address => uint256)) public mine;
    /// poll index => choice => count
    mapping(uint256 => mapping(uint256 => uint256)) public ghost;
    uint256[6] public voters;
    uint256 public calls;

    constructor(GatedPoll poll_, address gate_) {
        POLL = poll_;
        GATE = gate_;
        for (uint256 i = 0; i < 8; ++i) {
            actors[i] = address(uint160(0x7000 + i));
        }
    }

    function pollOf(uint256 i) public view returns (GatedPoll.Poll memory) {
        return GatedPoll.Poll({
            author: bytes32(uint256(i + 1)),
            gate: GATE,
            scope: bytes32(uint256(77)),
            choices: choicesOf[i],
            subject: keccak256(abi.encode("invariant poll", i))
        });
    }

    function vote(uint256 pi, uint256 ai, uint256 c) external {
        pi %= 6;
        address a = actors[ai % 8];
        uint16 choice = uint16(c % choicesOf[pi]);
        uint256 prior = mine[pi][a];
        if (prior == uint256(choice) + 1) return; // SameChoice: covered by the unit tests
        vm.prank(a);
        POLL.vote(pollOf(pi), choice);
        if (prior == 0) voters[pi] += 1;
        else ghost[pi][prior - 1] -= 1;
        ghost[pi][choice] += 1;
        mine[pi][a] = uint256(choice) + 1;
        ++calls;
    }

    function retract(uint256 pi, uint256 ai) external {
        pi %= 6;
        address a = actors[ai % 8];
        uint256 prior = mine[pi][a];
        if (prior == 0) return; // NoVote: covered by the unit tests
        vm.prank(a);
        POLL.retract(pollOf(pi));
        ghost[pi][prior - 1] -= 1;
        voters[pi] -= 1;
        mine[pi][a] = 0;
        ++calls;
    }

    function voteOutOfRange(uint256 pi, uint256 ai, uint256 c) external {
        pi %= 6;
        uint16 n = choicesOf[pi];
        uint16 choice = uint16(bound(c, n, type(uint16).max));
        vm.prank(actors[ai % 8]);
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.ChoiceOutOfRange.selector, choice, n));
        POLL.vote(pollOf(pi), choice);
    }
}

contract GatedPollInvariantTest is Test {
    GatedPoll internal poll;
    PollHandler internal handler;

    function setUp() public {
        poll = new GatedPoll();
        handler = new PollHandler(poll, address(new EveryoneGate()));
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 64
    function invariant_tallyAndChoicesAreTheGhostCount() public view {
        for (uint256 pi = 0; pi < 6; ++pi) {
            GatedPoll.Poll memory p = handler.pollOf(pi);
            (bytes32 id, uint64[] memory counts, uint256 total) = poll.tally(p);
            assertEq(id, poll.pollId(p));
            assertEq(counts.length, p.choices);
            assertEq(total, handler.voters(pi), "total is not the number of voters");
            uint256 sum;
            for (uint256 c = 0; c < counts.length; ++c) {
                assertEq(counts[c], handler.ghost(pi, c), "a count differs from the ghost count");
                sum += counts[c];
            }
            assertEq(sum, total);
            for (uint256 ai = 0; ai < 8; ++ai) {
                address a = handler.actors(ai);
                (bool voted, uint16 choice) = poll.choiceOf(id, a);
                uint256 m = handler.mine(pi, a);
                assertEq(voted, m != 0);
                assertEq(uint256(choice), m == 0 ? 0 : m - 1);
            }
        }
    }
}

contract GatedPollReviewTest is Test {
    GatedPoll internal poll;
    EveryoneGate internal everyone;
    address internal ann = address(0xA1);
    address internal bob = address(0xB2);

    function setUp() public {
        poll = new GatedPoll();
        everyone = new EveryoneGate();
    }

    function _poll(address gate, uint16 choices) internal pure returns (GatedPoll.Poll memory) {
        return GatedPoll.Poll({
            author: bytes32(uint256(1)),
            gate: gate,
            scope: bytes32(uint256(9)),
            choices: choices,
            subject: keccak256("review")
        });
    }

    // ---- the count lanes at their limits ----------------------------------------------------------------------

    /// _counts is the contract's second state variable (slot 1), _votes its first (slot 0).
    function _countSlot(bytes32 id, uint256 word) internal pure returns (bytes32) {
        return keccak256(abi.encode(word, keccak256(abi.encode(id, uint256(1)))));
    }

    function _voteSlot(bytes32 id, address voter) internal pure returns (bytes32) {
        return keccak256(abi.encode(voter, keccak256(abi.encode(id, uint256(0)))));
    }

    function _lanes(uint64 a, uint64 b, uint64 c, uint64 d) internal pure returns (bytes32) {
        return bytes32(uint256(a) | (uint256(b) << 64) | (uint256(c) << 128) | (uint256(d) << 192));
    }

    function test_lanes_theSlotsAreWhereTheTestsWriteThem() public {
        GatedPoll.Poll memory p = _poll(address(everyone), 8);
        bytes32 id = poll.pollId(p);
        vm.prank(ann);
        poll.vote(p, 5);
        assertEq(vm.load(address(poll), _countSlot(id, 1)), _lanes(0, 1, 0, 0));
        assertEq(vm.load(address(poll), _voteSlot(id, ann)), bytes32(uint256(6)));
    }

    function test_lanes_fullAndEmptyNeighboursAreUntouched() public {
        uint64 max = type(uint64).max;
        GatedPoll.Poll memory p = _poll(address(everyone), 8);
        bytes32 id = poll.pollId(p);
        vm.store(address(poll), _countSlot(id, 0), _lanes(max, 0, max, 0));
        vm.store(address(poll), _countSlot(id, 1), _lanes(0, max - 1, 0, max));
        vm.prank(ann);
        poll.vote(p, 1);
        vm.prank(bob);
        poll.vote(p, 5);
        assertEq(vm.load(address(poll), _countSlot(id, 0)), _lanes(max, 1, max, 0));
        assertEq(vm.load(address(poll), _countSlot(id, 1)), _lanes(0, max, 0, max));
        (, uint64[] memory counts, uint256 total) = poll.tally(p);
        assertEq(counts[0], max);
        assertEq(counts[1], 1);
        assertEq(counts[2], max);
        assertEq(counts[3], 0);
        assertEq(counts[4], 0);
        assertEq(counts[5], max);
        assertEq(counts[6], 0);
        assertEq(counts[7], max);
        assertEq(total, 4 * uint256(max) + 1);
        // a move between lanes of one word, next to full lanes
        vm.prank(ann);
        poll.vote(p, 3);
        assertEq(vm.load(address(poll), _countSlot(id, 0)), _lanes(max, 0, max, 1));
    }

    function test_lanes_aFullLaneRefusesOneMoreAndNothingMoves() public {
        uint64 max = type(uint64).max;
        GatedPoll.Poll memory p = _poll(address(everyone), 4);
        bytes32 id = poll.pollId(p);
        bytes32 before = _lanes(0, max, 0, max);
        vm.store(address(poll), _countSlot(id, 0), before);
        for (uint16 c = 1; c < 4; c += 2) {
            vm.expectRevert(stdError.arithmeticError);
            vm.prank(ann);
            poll.vote(p, c);
        }
        assertEq(vm.load(address(poll), _countSlot(id, 0)), before);
        (bool voted,) = poll.choiceOf(id, ann);
        assertFalse(voted);
    }

    function test_lanes_anEmptyLaneRefusesOneLessAndNothingMoves() public {
        uint64 max = type(uint64).max;
        GatedPoll.Poll memory p = _poll(address(everyone), 4);
        bytes32 id = poll.pollId(p);
        // a stored vote for choice 2 whose lane is empty, between two full lanes: unreachable by voting
        bytes32 before = _lanes(0, max, 0, max);
        vm.store(address(poll), _countSlot(id, 0), before);
        vm.store(address(poll), _voteSlot(id, ann), bytes32(uint256(3)));
        vm.expectRevert(stdError.arithmeticError);
        vm.prank(ann);
        poll.retract(p);
        vm.expectRevert(stdError.arithmeticError);
        vm.prank(ann);
        poll.vote(p, 0);
        assertEq(vm.load(address(poll), _countSlot(id, 0)), before);
        assertEq(vm.load(address(poll), _voteSlot(id, ann)), bytes32(uint256(3)));
    }

    // ---- the state rebuilt from the logs alone ----------------------------------------------------------------

    bytes32 internal constant VOTED =
        keccak256("Voted(bytes32,address,uint16,bool,uint16,bytes32,address,bytes32,uint16,bytes32)");
    bytes32 internal constant RETRACTED = keccak256("Retracted(bytes32,address,uint16)");

    /// The state as rebuilt from the logs: id => choice => count, and id => voter => choice + 1.
    mapping(bytes32 => mapping(uint256 => uint256)) internal rebuiltCount;
    mapping(bytes32 => mapping(address => uint256)) internal rebuiltChoice;

    function _reviewPoll(uint256 k) internal view returns (GatedPoll.Poll memory p) {
        uint16[4] memory sizes = [uint16(1), 5, 8, 256];
        p = _poll(address(everyone), sizes[k]);
        p.author = bytes32(k);
    }

    function _voter(uint256 i) internal pure returns (address) {
        return address(uint160(0x9000 + i));
    }

    function _randomUse(uint256 seed) internal {
        for (uint256 s = 0; s < 60; ++s) {
            seed = uint256(keccak256(abi.encode(seed, s)));
            GatedPoll.Poll memory p = _reviewPoll(seed % 4);
            address a = _voter((seed >> 8) % 6);
            (bool voted, uint16 current) = poll.choiceOf(poll.pollId(p), a);
            uint16 c = uint16((seed >> 24) % p.choices);
            if ((seed >> 16) % 4 == 0) {
                if (voted) {
                    vm.prank(a);
                    poll.retract(p);
                }
            } else if (!(voted && current == c)) {
                vm.prank(a);
                poll.vote(p, c);
            }
        }
    }

    function _applyVoted(Vm.Log memory l) internal {
        bytes32 id = l.topics[1];
        address voter = address(uint160(uint256(l.topics[2])));
        (
            uint16 c,
            bool changed,
            uint16 previous,
            bytes32 author,
            address gate,
            bytes32 scope,
            uint16 choices,
            bytes32 subject
        ) = abi.decode(l.data, (uint16, bool, uint16, bytes32, address, bytes32, uint16, bytes32));
        // the id is recomputable from the log alone
        assertEq(keccak256(abi.encode(poll.POLL_DOMAIN(), author, gate, scope, choices, subject)), id);
        assertEq(changed, rebuiltChoice[id][voter] != 0);
        if (changed) {
            assertEq(uint256(previous) + 1, rebuiltChoice[id][voter]);
            rebuiltCount[id][previous] -= 1;
        }
        rebuiltCount[id][c] += 1;
        rebuiltChoice[id][voter] = uint256(c) + 1;
    }

    function _applyRetracted(Vm.Log memory l) internal {
        bytes32 id = l.topics[1];
        address voter = address(uint160(uint256(l.topics[2])));
        uint16 previous = abi.decode(l.data, (uint16));
        assertEq(uint256(previous) + 1, rebuiltChoice[id][voter]);
        rebuiltCount[id][previous] -= 1;
        rebuiltChoice[id][voter] = 0;
    }

    /// forge-config: default.fuzz.runs = 128
    function testFuzz_logsRebuildTallyAndChoices(uint256 seed) public {
        vm.recordLogs();
        _randomUse(seed);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            assertEq(logs[i].emitter, address(poll));
            if (logs[i].topics[0] == VOTED) _applyVoted(logs[i]);
            else if (logs[i].topics[0] == RETRACTED) _applyRetracted(logs[i]);
            else revert("a log of another kind");
        }
        for (uint256 k = 0; k < 4; ++k) {
            GatedPoll.Poll memory p = _reviewPoll(k);
            (bytes32 id, uint64[] memory counts, uint256 total) = poll.tally(p);
            uint256 sum;
            for (uint256 c = 0; c < counts.length; ++c) {
                assertEq(counts[c], rebuiltCount[id][c], "the logs and the tally disagree");
                sum += counts[c];
            }
            assertEq(total, sum);
            for (uint256 v = 0; v < 6; ++v) {
                (bool voted, uint16 c) = poll.choiceOf(id, _voter(v));
                assertEq(voted, rebuiltChoice[id][_voter(v)] != 0, "the logs and choiceOf disagree");
                if (voted) assertEq(uint256(c) + 1, rebuiltChoice[id][_voter(v)]);
            }
        }
    }

    // ---- gates that misbehave ---------------------------------------------------------------------------------

    function test_gate_thatBurnsAllGasRevertsTheVote() public {
        GatedPoll.Poll memory p = _poll(address(new BurningGate()), 3);
        vm.prank(ann);
        vm.expectRevert();
        poll.vote{gas: 2_000_000}(p, 0);
        (,, uint256 total) = poll.tally(p);
        assertEq(total, 0);
    }

    /// The answer is decoded as one bool; bytes after the first word are not looked at. A first word of 1 is a yes.
    function test_gate_thatAnswersMoreThan32BytesIsReadByItsFirstWord() public {
        GatedPoll.Poll memory p = _poll(address(new LongAnswerGate()), 3);
        vm.prank(ann);
        poll.vote(p, 2);
        (, uint64[] memory counts, uint256 total) = poll.tally(p);
        assertEq(total, 1);
        assertEq(counts[2], 1);
    }

    /// A gate's revert is passed on as it is. So the counter's own error words can come from a gate: a wallet that
    /// shows "NotEligible" or "SameChoice" is showing what the gate said, not necessarily what the counter decided.
    function test_gate_thatRevertsWithTheCountersOwnErrorsIsPassedOnAsItIs() public {
        MimicGate mimic = new MimicGate();
        GatedPoll.Poll memory p = _poll(address(mimic), 3);
        bytes[4] memory words = [
            abi.encodeWithSelector(GatedPoll.NotEligible.selector, bob, address(0xFEED), bytes32(uint256(1))),
            abi.encodeWithSelector(GatedPoll.SameChoice.selector, uint16(2)),
            abi.encodeWithSelector(GatedPoll.BadChoices.selector, uint16(0)),
            abi.encodeWithSelector(GatedPoll.NoVote.selector)
        ];
        for (uint256 i = 0; i < words.length; ++i) {
            mimic.set(words[i]);
            vm.expectRevert(words[i]);
            vm.prank(ann);
            poll.vote(p, 0);
        }
        (,, uint256 total) = poll.tally(p);
        assertEq(total, 0);
    }

    /// No precompile answers a gate's question with a clean yes: every vote through 0x01 to 0x09 reverts.
    function test_gate_aPrecompileIsNeverAYes() public {
        for (uint160 a = 1; a <= 9; ++a) {
            GatedPoll.Poll memory p = _poll(address(a), 3);
            vm.prank(ann);
            try poll.vote(p, 0) {
                emit log_named_address("a precompile let a vote count", address(a));
                fail();
            } catch {}
            (,, uint256 total) = poll.tally(p);
            assertEq(total, 0);
        }
    }
}
