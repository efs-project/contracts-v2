// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {GatedPoll} from "../src/GatedPoll.sol";
import {IEligibility} from "../src/IEligibility.sol";
import {TestGate} from "../src/gates/TestGate.sol";

/// A gate that lets everyone in: what an attacker would point a look-alike poll at.
contract OpenGate is IEligibility {
    function eligible(address, bytes32) external pure returns (bool) {
        return true;
    }
}

/// A gate that tries to vote again from inside the eligibility call.
contract ReenteringGate {
    GatedPoll public immutable POLL;
    GatedPoll.Poll public target;

    constructor(GatedPoll poll_) {
        POLL = poll_;
    }

    function aim(GatedPoll.Poll calldata p) external {
        target = p;
    }

    function eligible(address, bytes32) external returns (bool) {
        POLL.vote(target, 0);
        return true;
    }
}

/// A gate that writes state in what the counter calls as a view.
contract WritingGate {
    uint256 public calls;

    function eligible(address, bytes32) external returns (bool) {
        calls += 1;
        return true;
    }
}

/// A gate that answers with too few bytes.
contract ShortGate {
    fallback() external {
        assembly {
            mstore(0, 1)
            return(31, 1)
        }
    }
}

/// A gate that answers 2: not a clean bool.
contract DirtyGate {
    fallback() external {
        assembly {
            mstore(0, 2)
            return(0, 32)
        }
    }
}

contract GatedPollTest is Test {
    GatedPoll internal poll;
    TestGate internal gate;
    OpenGate internal open;

    bytes32 internal constant AUTHOR = bytes32(uint256(uint160(0xA11CE)));
    bytes32 internal constant SCOPE = bytes32(uint256(16613195));
    bytes32 internal constant SUBJECT = keccak256("the poll file's bytes");

    address internal ann = address(0xA1);
    address internal bob = address(0xB2);
    address internal cyd = address(0xC3);
    address internal mallory = address(0xBAD);

    event Voted(
        bytes32 indexed pollId,
        address indexed voter,
        uint16 choice,
        bool changed,
        uint16 previous,
        bytes32 author,
        address gate,
        bytes32 scope,
        uint16 choices,
        bytes32 subject
    );
    event Retracted(bytes32 indexed pollId, address indexed voter, uint16 previous);

    /// The counter under test. The published-bytes suite (test/Published.t.sol) deploys the committed creation code here.
    function _newPoll() internal virtual returns (GatedPoll) {
        return new GatedPoll();
    }

    function setUp() public {
        poll = _newPoll();
        gate = new TestGate();
        open = new OpenGate();
        gate.allow(SCOPE, ann);
        gate.allow(SCOPE, bob);
        gate.allow(SCOPE, cyd);
    }

    function _poll() internal view returns (GatedPoll.Poll memory) {
        return GatedPoll.Poll({author: AUTHOR, gate: address(gate), scope: SCOPE, choices: 3, subject: SUBJECT});
    }

    function _counts(GatedPoll.Poll memory p) internal view returns (uint64[] memory counts, uint256 total) {
        (, counts, total) = poll.tally(p);
    }

    // ---- the id ----------------------------------------------------------------------------------------------

    function test_pollId_isTheDocumentedHash() public view {
        GatedPoll.Poll memory p = _poll();
        bytes32 expected = keccak256(
            abi.encode(keccak256("efs.integrations.GatedPoll.poll/1"), p.author, p.gate, p.scope, p.choices, p.subject)
        );
        assertEq(poll.pollId(p), expected);
        assertEq(poll.POLL_DOMAIN(), keccak256("efs.integrations.GatedPoll.poll/1"));
    }

    function test_pollId_fixedVectors() public view {
        // The expected values are literals worked out apart from this contract, with viem, by
        // tools/build-artifacts.mjs; they are published in artifacts/poll-artifacts.json and the SDK checks its own
        // math against the same file. Neither has a deployed address in it: they hold on every chain.
        assertEq(poll.POLL_DOMAIN(), 0x7394dfd87266b670bbea713d82e39abb635aca47dea9d994711eb0bf57b4f1d5);
        GatedPoll.Poll memory p = GatedPoll.Poll({
            author: bytes32(uint256(uint160(0x1111111111111111111111111111111111111111))),
            gate: 0x2222222222222222222222222222222222222222,
            scope: bytes32(uint256(16613195)),
            choices: 3,
            subject: keccak256("efs-poll/1 vector")
        });
        assertEq(poll.pollId(p), 0x0435c34dc65b739f29332e2842682f6d52f4a32601d489c94b205919bcc03c70);
        p = GatedPoll.Poll({
            author: keccak256("a contract principal"),
            gate: 0x00000000000000000000000000000000000000AA,
            scope: bytes32(0),
            choices: 256,
            subject: keccak256("")
        });
        assertEq(poll.pollId(p), 0xf584fca4d33238229fd020b3e73986e1a53fe11fa3cf19273f390f18cd8df941);
    }

    function testFuzz_pollId_everyFieldCounts(bytes32 author, address g, bytes32 scope, uint16 choices, bytes32 subject)
        public
        view
    {
        GatedPoll.Poll memory p = _poll();
        bytes32 base = poll.pollId(p);
        GatedPoll.Poll memory q = _poll();
        q.author = author;
        if (author != p.author) assertTrue(poll.pollId(q) != base);
        q = _poll();
        q.gate = g;
        if (g != p.gate) assertTrue(poll.pollId(q) != base);
        q = _poll();
        q.scope = scope;
        if (scope != p.scope) assertTrue(poll.pollId(q) != base);
        q = _poll();
        q.choices = choices;
        if (choices != p.choices) assertTrue(poll.pollId(q) != base);
        q = _poll();
        q.subject = subject;
        if (subject != p.subject) assertTrue(poll.pollId(q) != base);
    }

    // ---- voting ----------------------------------------------------------------------------------------------

    function test_vote_countsOnce() public {
        GatedPoll.Poll memory p = _poll();
        bytes32 id = poll.pollId(p);

        vm.expectEmit(true, true, true, true, address(poll));
        emit Voted(id, ann, 1, false, 0, p.author, p.gate, p.scope, p.choices, p.subject);
        vm.prank(ann);
        assertEq(poll.vote(p, 1), id);

        (uint64[] memory counts, uint256 total) = _counts(p);
        assertEq(counts.length, 3);
        assertEq(counts[0], 0);
        assertEq(counts[1], 1);
        assertEq(counts[2], 0);
        assertEq(total, 1);
        (bool voted, uint16 choice) = poll.choiceOf(id, ann);
        assertTrue(voted);
        assertEq(choice, 1);
        (voted, choice) = poll.choiceOf(id, bob);
        assertFalse(voted);
        assertEq(choice, 0);
    }

    function test_vote_sameChoiceAgainIsRefused() public {
        GatedPoll.Poll memory p = _poll();
        vm.startPrank(ann);
        poll.vote(p, 2);
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.SameChoice.selector, uint16(2)));
        poll.vote(p, 2);
        vm.stopPrank();
        (uint64[] memory counts, uint256 total) = _counts(p);
        assertEq(counts[2], 1);
        assertEq(total, 1);
    }

    function test_vote_changeMovesTheCount() public {
        GatedPoll.Poll memory p = _poll();
        bytes32 id = poll.pollId(p);
        vm.prank(ann);
        poll.vote(p, 0);
        vm.prank(bob);
        poll.vote(p, 0);

        vm.expectEmit(true, true, true, true, address(poll));
        emit Voted(id, ann, 2, true, 0, p.author, p.gate, p.scope, p.choices, p.subject);
        vm.prank(ann);
        poll.vote(p, 2);

        (uint64[] memory counts, uint256 total) = _counts(p);
        assertEq(counts[0], 1);
        assertEq(counts[1], 0);
        assertEq(counts[2], 1);
        assertEq(total, 2);
        (, uint16 choice) = poll.choiceOf(id, ann);
        assertEq(choice, 2);
    }

    function test_vote_threeVotersAWinner() public {
        GatedPoll.Poll memory p = _poll();
        vm.prank(ann);
        poll.vote(p, 2);
        vm.prank(bob);
        poll.vote(p, 2);
        vm.prank(cyd);
        poll.vote(p, 0);
        (uint64[] memory counts, uint256 total) = _counts(p);
        assertEq(counts[0], 1);
        assertEq(counts[1], 0);
        assertEq(counts[2], 2);
        assertEq(total, 3);
    }

    function test_vote_notEligibleIsRefused() public {
        GatedPoll.Poll memory p = _poll();
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.NotEligible.selector, mallory, p.gate, p.scope));
        vm.prank(mallory);
        poll.vote(p, 0);
        (, uint256 total) = _counts(p);
        assertEq(total, 0);
    }

    function test_vote_eligibleInAnotherScopeIsRefused() public {
        gate.allow(bytes32(uint256(1)), mallory);
        GatedPoll.Poll memory p = _poll();
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.NotEligible.selector, mallory, p.gate, p.scope));
        vm.prank(mallory);
        poll.vote(p, 0);
    }

    function test_vote_choiceOutOfRangeIsRefused() public {
        GatedPoll.Poll memory p = _poll();
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.ChoiceOutOfRange.selector, uint16(3), uint16(3)));
        vm.prank(ann);
        poll.vote(p, 3);
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.ChoiceOutOfRange.selector, type(uint16).max, uint16(3)));
        vm.prank(ann);
        poll.vote(p, type(uint16).max);
    }

    function test_badChoicesIsRefusedEverywhere() public {
        GatedPoll.Poll memory p = _poll();
        p.choices = 0;
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.BadChoices.selector, uint16(0)));
        vm.prank(ann);
        poll.vote(p, 0);
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.BadChoices.selector, uint16(0)));
        poll.tally(p);
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.BadChoices.selector, uint16(0)));
        vm.prank(ann);
        poll.retract(p);

        p.choices = 257;
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.BadChoices.selector, uint16(257)));
        vm.prank(ann);
        poll.vote(p, 0);
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.BadChoices.selector, uint16(257)));
        poll.tally(p);
    }

    function test_maxChoices_everyLaneCounts() public {
        GatedPoll.Poll memory p = _poll();
        p.choices = 256;
        gate.allow(SCOPE, address(this));
        for (uint16 c = 0; c < 256; ++c) {
            address voter = address(uint160(0x10000 + c));
            gate.allow(SCOPE, voter);
            vm.prank(voter);
            poll.vote(p, c);
            if (c % 3 == 0) {
                address second = address(uint160(0x20000 + c));
                gate.allow(SCOPE, second);
                vm.prank(second);
                poll.vote(p, c);
            }
        }
        (uint64[] memory counts, uint256 total) = _counts(p);
        assertEq(counts.length, 256);
        uint256 sum;
        for (uint16 c = 0; c < 256; ++c) {
            assertEq(counts[c], c % 3 == 0 ? 2 : 1, "a lane leaked into its neighbour");
            sum += counts[c];
        }
        assertEq(total, sum);
        assertEq(total, 256 + 86);
    }

    // ---- retract ---------------------------------------------------------------------------------------------

    function test_retract_takesTheVoteBack() public {
        GatedPoll.Poll memory p = _poll();
        bytes32 id = poll.pollId(p);
        vm.prank(ann);
        poll.vote(p, 1);
        vm.prank(bob);
        poll.vote(p, 1);

        vm.expectEmit(true, true, true, true, address(poll));
        emit Retracted(id, ann, 1);
        vm.prank(ann);
        poll.retract(p);

        (uint64[] memory counts, uint256 total) = _counts(p);
        assertEq(counts[1], 1);
        assertEq(total, 1);
        (bool voted,) = poll.choiceOf(id, ann);
        assertFalse(voted);

        // and can vote again afterwards, once
        vm.prank(ann);
        poll.vote(p, 0);
        (counts, total) = _counts(p);
        assertEq(counts[0], 1);
        assertEq(total, 2);
    }

    function test_retract_withoutAVoteIsRefused() public {
        GatedPoll.Poll memory p = _poll();
        vm.expectRevert(GatedPoll.NoVote.selector);
        vm.prank(ann);
        poll.retract(p);
    }

    function test_retract_needsNoEligibility() public {
        // a gate that stops answering cannot trap a vote that was counted
        GatedPoll.Poll memory p = _poll();
        vm.prank(ann);
        poll.vote(p, 1);
        // retract never calls the gate: prove it by pointing the same call at a gate that would revert
        vm.mockCallRevert(address(gate), abi.encodeWithSelector(IEligibility.eligible.selector), "gate is down");
        vm.prank(ann);
        poll.retract(p);
        (, uint256 total) = _counts(p);
        assertEq(total, 0);
    }

    // ---- nobody can forge or take over a tally ----------------------------------------------------------------

    /// The attack: Mallory wants votes she controls to show up in Ann's poll. The only tally a reader of Ann's poll
    /// file looks at is the one whose id is the hash of Ann's own five values. Every variation Mallory can vote
    /// under has another id, and the one id that matters still asks Ann's gate.
    function test_hijack_aDifferentGateIsADifferentTally() public {
        GatedPoll.Poll memory real = _poll();
        vm.prank(ann);
        poll.vote(real, 1);

        GatedPoll.Poll memory fake = _poll();
        fake.gate = address(open); // everything else copied from the real poll
        for (uint160 i = 1; i <= 20; ++i) {
            vm.prank(address(0xF000 + i));
            poll.vote(fake, 2);
        }

        assertTrue(poll.pollId(fake) != poll.pollId(real));
        (uint64[] memory counts, uint256 total) = _counts(real);
        assertEq(counts[1], 1);
        assertEq(counts[2], 0);
        assertEq(total, 1, "votes through another gate reached the real tally");
        (, total) = _counts(fake);
        assertEq(total, 20);
    }

    function test_hijack_aDifferentScopeChoicesAuthorOrSubjectIsADifferentTally() public {
        GatedPoll.Poll memory real = _poll();
        vm.prank(ann);
        poll.vote(real, 1);
        bytes32 otherScope = bytes32(uint256(999));
        gate.allow(otherScope, mallory);
        gate.allow(SCOPE, mallory);

        GatedPoll.Poll[4] memory fakes = [_poll(), _poll(), _poll(), _poll()];
        fakes[0].scope = otherScope;
        fakes[1].choices = 4;
        fakes[2].author = bytes32(uint256(uint160(mallory)));
        fakes[3].subject = keccak256("another file");
        for (uint256 i = 0; i < fakes.length; ++i) {
            vm.prank(mallory);
            poll.vote(fakes[i], 2);
            assertTrue(poll.pollId(fakes[i]) != poll.pollId(real));
        }

        (uint64[] memory counts, uint256 total) = _counts(real);
        assertEq(counts[2], 0);
        assertEq(total, 1, "a look-alike poll reached the real tally");
    }

    function test_hijack_theRealIdStillAsksTheRealGate() public {
        // Mallory uses exactly Ann's five values: the id is the real one, and so is the gate that refuses her
        GatedPoll.Poll memory real = _poll();
        vm.expectRevert(abi.encodeWithSelector(GatedPoll.NotEligible.selector, mallory, real.gate, real.scope));
        vm.prank(mallory);
        poll.vote(real, 2);
    }

    function test_hijack_aPreparedTallyCannotBeAimedAtALaterPoll() public {
        // before Ann publishes, Mallory fills tallies under every id she can reach; none of them is Ann's
        GatedPoll.Poll memory early = _poll();
        early.gate = address(open);
        vm.prank(mallory);
        poll.vote(early, 0);
        GatedPoll.Poll memory real = _poll();
        (, uint256 total) = _counts(real);
        assertEq(total, 0);
        (bool voted,) = poll.choiceOf(poll.pollId(real), mallory);
        assertFalse(voted);
    }

    // ---- hostile gates ---------------------------------------------------------------------------------------

    function test_gate_withNoCodeIsRefused() public {
        // the call to an address with no code succeeds with empty return data (the compiler skips its code-size check
        // when it decodes a return value); decoding that empty answer as a bool is what refuses: no data, no vote
        GatedPoll.Poll memory p = _poll();
        p.gate = address(0xDEAD);
        vm.expectRevert(bytes(""));
        vm.prank(ann);
        poll.vote(p, 0);
        p.gate = address(0);
        vm.expectRevert(bytes(""));
        vm.prank(ann);
        poll.vote(p, 0);
    }

    function test_gate_thatReentersCannotVote() public {
        ReenteringGate bad = new ReenteringGate(poll);
        GatedPoll.Poll memory inner = _poll();
        inner.gate = address(open);
        bad.aim(inner);
        GatedPoll.Poll memory p = _poll();
        p.gate = address(bad);
        vm.expectRevert();
        vm.prank(ann);
        poll.vote(p, 0);
        (, uint256 total) = _counts(inner);
        assertEq(total, 0, "a gate wrote a vote from inside a view call");
    }

    function test_gate_thatWritesMakesTheVoteRevert() public {
        WritingGate bad = new WritingGate();
        GatedPoll.Poll memory p = _poll();
        p.gate = address(bad);
        vm.expectRevert();
        vm.prank(ann);
        poll.vote(p, 0);
        assertEq(bad.calls(), 0);
    }

    function test_gate_withAMalformedAnswerIsRefused() public {
        // an answer shorter than a word, or a word that is not 0 or 1, is not a bool: a revert with no data
        GatedPoll.Poll memory p = _poll();
        p.gate = address(new ShortGate());
        vm.expectRevert(bytes(""));
        vm.prank(ann);
        poll.vote(p, 0);
        p.gate = address(new DirtyGate());
        vm.expectRevert(bytes(""));
        vm.prank(ann);
        poll.vote(p, 0);
    }

    function test_dirtyCalldataIsRefused() public {
        // `choices` and `gate` are narrower than a word. Calldata with bits set above them is refused by the decoder,
        // so two different calldatas can never stand for one poll, and the id is always of the clean values.
        GatedPoll.Poll memory p = _poll();
        bytes memory clean = abi.encodeCall(GatedPoll.vote, (p, 1));
        bytes memory dirtyChoices = abi.encodePacked(
            GatedPoll.vote.selector,
            p.author,
            uint256(uint160(p.gate)),
            p.scope,
            uint256(p.choices) | (1 << 16),
            p.subject,
            uint256(1)
        );
        bytes memory dirtyGate = abi.encodePacked(
            GatedPoll.vote.selector,
            p.author,
            uint256(uint160(p.gate)) | (1 << 160),
            p.scope,
            uint256(p.choices),
            p.subject,
            uint256(1)
        );
        bytes memory dirtyChoice = abi.encodePacked(
            GatedPoll.vote.selector,
            p.author,
            uint256(uint160(p.gate)),
            p.scope,
            uint256(p.choices),
            p.subject,
            uint256(1) | (1 << 16)
        );
        assertEq(clean.length, dirtyChoices.length);
        vm.startPrank(ann);
        (bool ok,) = address(poll).call(dirtyChoices);
        assertFalse(ok, "dirty choices");
        (ok,) = address(poll).call(dirtyGate);
        assertFalse(ok, "dirty gate");
        (ok,) = address(poll).call(dirtyChoice);
        assertFalse(ok, "dirty choice");
        (ok,) = address(poll).call(clean);
        assertTrue(ok, "the clean call");
        vm.stopPrank();
        (uint64[] memory counts, uint256 total) = _counts(p);
        assertEq(total, 1);
        assertEq(counts[1], 1);
    }

    // ---- an invariant under random use -------------------------------------------------------------------------

    function testFuzz_totalIsTheNumberOfVoters(uint256 seed, uint8 steps) public {
        GatedPoll.Poll memory p = _poll();
        p.choices = 7;
        bytes32 id = poll.pollId(p);
        address[5] memory voters = [address(0x501), address(0x502), address(0x503), address(0x504), address(0x505)];
        for (uint256 i = 0; i < voters.length; ++i) {
            gate.allow(SCOPE, voters[i]);
        }
        uint256[5] memory mine; // choice + 1
        for (uint256 s = 0; s < steps; ++s) {
            seed = uint256(keccak256(abi.encode(seed, s)));
            uint256 v = seed % 5;
            uint16 c = uint16((seed >> 8) % 7);
            bool retract = (seed >> 16) % 4 == 0;
            vm.prank(voters[v]);
            if (retract) {
                if (mine[v] == 0) vm.expectRevert(GatedPoll.NoVote.selector);
                poll.retract(p);
                mine[v] = 0;
            } else {
                if (mine[v] == uint256(c) + 1) {
                    vm.expectRevert(abi.encodeWithSelector(GatedPoll.SameChoice.selector, c));
                    poll.vote(p, c);
                } else {
                    poll.vote(p, c);
                    mine[v] = uint256(c) + 1;
                }
            }
        }
        (uint64[] memory counts, uint256 total) = _counts(p);
        uint256[7] memory expected;
        uint256 voting;
        for (uint256 i = 0; i < 5; ++i) {
            (bool voted, uint16 choice) = poll.choiceOf(id, voters[i]);
            assertEq(voted, mine[i] != 0);
            if (voted) {
                assertEq(uint256(choice) + 1, mine[i]);
                expected[choice] += 1;
                voting += 1;
            }
        }
        for (uint256 c = 0; c < 7; ++c) {
            assertEq(counts[c], expected[c]);
        }
        assertEq(total, voting);
    }
}
