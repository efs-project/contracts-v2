// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {Factory} from "../harness/doubles/Factory.sol";
import {FaultyReads} from "../harness/doubles/FaultyReads.sol";
import {ContractReviewer, ReviewGate, ReviewRule, Reviews} from "../../examples/Reviews.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action, Coordinate} from "../../src/interfaces/Actions.sol";
import {E_REF, E_REJECTED} from "../../src/interfaces/Errors.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {RecordHeader} from "../../src/interfaces/Views.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsNative} from "../../src/lib/EfsNative.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {EfsRead} from "../../src/lib/EfsRead.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {FilesTypes} from "../../src/profiles/FilesTypes.sol";

/// `EfsRead.first` behind an external call.
contract FirstProbe {
    function first(
        EfsRead.Realm memory r,
        bytes32 purpose,
        bytes32 subject,
        bytes32 role,
        bytes32[] memory authors
    ) external view returns (bool, bytes32, bytes32, uint8) {
        return EfsRead.first(r, purpose, subject, role, authors);
    }
}

/// @notice An app with no file in it, on record (the layers experiment, docs/design/layer-check.md): its own Type
///         `review/1` with its own rule, registered by anyone after genesis; a reviewer's statement under the app's
///         own purpose word; and a contract that decides from the reviews of a fixed list of reviewers, two ways.
///         What must hold:
///         - any listed reviewer, against the first listed reviewer who has spoken;
///         - a replaced or taken-back review changes the answer, and "not this" from the first voice stops the walk;
///         - a five-star record published, stated or tagged by someone outside the list changes nothing, and neither
///           does a listed reviewer pointing at something that is not a review of this thing;
///         - two authors publishing the identical review bytes share one record and are still told apart;
///         - the rule refuses a rating out of range, and a review of something that is not a record cannot be
///           published at all (a typed reference is to a record).
///         The gas of each question is logged (`-vv`), from cold accounts.
contract ReviewsTest is TopicReadersBase {
    bytes32 internal constant APP = keccak256("example/reviews/1");

    LensReader internal lens;
    FirstProbe internal probe;
    ReviewGate internal gate; // trusts alice, then bob
    bytes32 internal reviewType;
    bytes32 internal chess; // the thing reviewed: the shared place /games/chess
    bytes32 internal go; // another thing

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        probe = new FirstProbe();
        reviewType = _registerReviewType();
        bytes[] memory w = new bytes[](2);
        (w[0], w[1]) = (bytes("games"), bytes("chess"));
        (Action[] memory a, bytes[] memory b, bytes32 id) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), a, b);
        chess = id;
        (a, b, go) = EfsTopics.registerChild(
            _topicTypes(), EfsTopics.wordPageId(_topicTypes().word, "games"), "go", true
        );
        _execAs(address(this), a, b);
        gate = new ReviewGate(_realm(), reviewType, _lens2(alice, bob));
    }

    /// The app's Type, registered the way any Type is: the rule deployed at its deterministic address, a descriptor
    /// naming it (one declared reference of any Type, one header word), a declaration signed by the descriptor's
    /// key, and a registration anyone may send.
    function _registerReviewType() internal returns (bytes32 id) {
        bytes memory initcode = type(ReviewRule).creationCode;
        address rule = Factory.deploy(initcode);
        FilesTypes.Spec memory s;
        s.name = "review/1";
        s.description = "abi.encode(thing, rating): thing is the record reviewed, rating is 1 to 5";
        s.dependencyClass = 1;
        s.refHeaderWords = 1;
        s.fields = FilesTypes.refField(
            keccak256("example/reviews/field/thing/1"),
            keccak256("example/reviews/semantic/reviewed/1"),
            FilesTypes.REF_ANY
        );
        s.fieldCount = 1;
        bytes memory d = FilesTypes.encode(declarationKey, rule.codehash, keccak256(initcode), s);
        bytes32 ns = APP;
        assembly ("memory-safe") {
            mstore(add(add(d, 32), 34), ns)
        }
        id = FilesTypes.typeIdOf(d);
        bytes memory sig = _declare(r.registry, id);
        r.store.put(d, sig);
        vm.prank(address(0xCAFE));
        (bytes32 got,) = r.registry.registerDescribed(d, sig, rule, "");
        assertEq(got, id, "registered id");
    }

    function _realm() internal view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            address(r.ledger),
            ILedgerReads(address(reads)),
            IFilesPageReader(address(0)),
            lens,
            0,
            0
        );
    }

    function _fresh() internal {
        _cool();
        vm.cool(address(lens));
        vm.cool(address(reads));
        vm.cool(address(gate));
        vm.cool(address(probe));
    }

    function _revision(address who, bytes32 thing) internal view returns (uint64 revision) {
        (, revision,) =
            EfsRead.own(_realm(), _pid(who), Coordinate(Reviews.CURRENT, thing, Reviews.ROLE));
    }

    function _review(address who, bytes32 thing, uint256 rating) internal returns (bytes32 record) {
        Action[] memory a;
        bytes[] memory b;
        (a, b, record) = Reviews.review(reviewType, thing, rating, _revision(who, thing));
        _execAs(who, a, b);
    }

    function _takeBack(address who, bytes32 thing) internal {
        Action[] memory a = new Action[](1);
        a[0] = Reviews.takeBack(thing, _revision(who, thing));
        _execAs(who, a, new bytes[](1));
    }

    function _notThis(address who, bytes32 thing) internal {
        Action[] memory a = new Action[](1);
        a[0] = EfsFiles.unbind(Reviews.CURRENT, thing, Reviews.ROLE, _revision(who, thing));
        _execAs(who, a, new bytes[](1));
    }

    function send(address who, Action[] memory a, bytes[] memory b) external {
        _execAs(who, a, b);
    }

    /// The publication is refused with exactly `err` (selector and arguments): any other revert fails the test.
    function _refusedWith(address who, Action[] memory a, bytes[] memory b, bytes memory err)
        internal
    {
        try this.send(who, a, b) {
            fail("the publication landed");
        } catch (bytes memory got) {
            assertEq(got, err, "refused with this error and no other");
        }
    }

    function _answers(bool any, bool first, string memory when) internal view {
        assertEq(gate.anyAtLeast(chess, 4), any, string.concat("any listed reviewer: ", when));
        assertEq(
            gate.firstAtLeast(chess, 4), first, string.concat("the first who has spoken: ", when)
        );
    }

    // ---- the two questions ---------------------------------------------------------------------------------------

    function test_any_listed_reviewer_and_the_first_who_has_spoken() public {
        _answers(false, false, "nobody has reviewed");

        _review(bob, chess, 5);
        _answers(true, true, "bob gives 5, alice is silent");

        _review(alice, chess, 2);
        _answers(true, false, "alice, first in the list, gives 2");

        _fresh();
        uint256 g = gasleft();
        gate.anyAtLeast(chess, 4);
        g -= gasleft();
        console2.log("read: does ANY of 2 listed reviewers state a review of at least 4", g);
        _fresh();
        g = gasleft();
        gate.firstAtLeast(chess, 4);
        g -= gasleft();
        console2.log("read: does the FIRST listed reviewer who has spoken state one", g);

        (bool found, bytes32 who, bytes32 record, uint8 kind) =
            probe.first(_realm(), Reviews.CURRENT, chess, Reviews.ROLE, _lens2(alice, bob));
        assertTrue(found);
        assertEq(who, _pid(alice), "the first voice is alice's");
        assertEq(record, EfsTopics.recordId(reviewType, Reviews.body(chess, 2)));
        assertEq(kind, 1, "a record");
    }

    function test_the_write_a_reviewer_pays() public {
        _review(bob, go, 3); // bob has published before, and the Type has a record
        Action[] memory a;
        bytes[] memory b;
        (a, b,) = Reviews.review(reviewType, chess, 5, 0);
        _cool();
        uint256 g = gasleft();
        _execAs(bob, a, b);
        g -= gasleft();
        console2.log(
            "write: publish a review record and state it as current (first review of the thing)", g
        );
        (a, b,) = Reviews.review(reviewType, chess, 4, _revision(bob, chess));
        _cool();
        g = gasleft();
        _execAs(bob, a, b);
        g -= gasleft();
        console2.log("write: replace it with another rating", g);
    }

    // ---- a replaced or taken-back review -------------------------------------------------------------------------

    function test_a_replaced_or_taken_back_review_changes_the_answer() public {
        _review(alice, chess, 5);
        _answers(true, true, "alice gives 5");
        _review(alice, chess, 3);
        _answers(false, false, "alice replaces it with 3");
        _review(alice, chess, 4);
        _answers(true, true, "alice replaces it with 4");
        _takeBack(alice, chess);
        _answers(false, false, "alice takes it back");

        // the 5-star record alice first published is still in the ledger: a record is nobody's review by existing
        (Status s, RecordHeader memory h) = reads.recordHeader(
            address(r.ledger), EfsTopics.recordId(reviewType, Reviews.body(chess, 5))
        );
        assertEq(uint8(s), uint8(Status.PRESENT));
        assertEq(h.typeId, reviewType);

        // a taken-back review lets the walk go on; "not this" stops it
        _review(bob, chess, 5);
        _answers(true, true, "alice took hers back, bob gives 5");
        _notThis(alice, chess);
        _answers(true, false, "alice says not this: the first voice decides, bob is not asked");
    }

    // ---- nothing from outside the list counts --------------------------------------------------------------------

    function test_a_five_star_review_from_outside_the_list_changes_nothing() public {
        bytes32 record = _review(carol, chess, 5); // carol publishes the record and states it as her review
        Action[] memory a = new Action[](1);
        a[0] = EfsTopics.tag(chess, record, 0, 0); // and tags the record at the thing
        _execAs(carol, a, new bytes[](1));
        _answers(false, false, "carol is not in the list");

        // a listed reviewer pointing at something that is not a review of THIS thing is no review either:
        // a five-star review of another thing ...
        bytes32 other = _review(alice, go, 5);
        a[0] = EfsFiles.bind(Reviews.CURRENT, chess, Reviews.ROLE, other, 0);
        _execAs(alice, a, new bytes[](1));
        _answers(false, false, "alice points at her review of another thing");
        // ... and a record of another Type (nothing judges a statement under an app's word, so the reader checks)
        a[0] = EfsFiles.bind(Reviews.CURRENT, chess, Reviews.ROLE, go, _revision(alice, chess));
        _execAs(alice, a, new bytes[](1));
        _answers(false, false, "alice points at a topic");
    }

    // ---- identical bytes, two authors ----------------------------------------------------------------------------

    function test_two_authors_with_the_identical_review_are_told_apart() public {
        bytes32 mine = _review(alice, chess, 5);
        bytes32 hers = _review(carol, chess, 5);
        assertEq(mine, hers, "identical bytes are one record");
        (, RecordHeader memory h) = reads.recordHeader(address(r.ledger), mine);
        assertEq(h.occurrences, 2, "published twice, stored once");
        _answers(true, true, "alice states it");

        _takeBack(alice, chess);
        _answers(
            false,
            false,
            "alice took hers back; the record is still there and carol still states it"
        );
        (uint8 state,, bytes32 target) =
            EfsRead.own(_realm(), _pid(carol), Coordinate(Reviews.CURRENT, chess, Reviews.ROLE));
        assertEq(state, 1);
        assertEq(target, mine);

        // both in the list, the same record: each statement is its author's own
        _review(alice, chess, 5);
        _review(bob, chess, 5);
        _takeBack(alice, chess);
        _answers(true, true, "bob still states the same record");
        (bool found, bytes32 who,,) =
            probe.first(_realm(), Reviews.CURRENT, chess, Reviews.ROLE, _lens2(alice, bob));
        assertTrue(found);
        assertEq(who, _pid(bob), "and the read says whose statement it is");
    }

    // ---- what the Type refuses -----------------------------------------------------------------------------------

    function test_the_rule_refuses_a_bad_rating_and_only_a_record_can_be_reviewed() public {
        Action[] memory a;
        bytes[] memory b;
        // the rule's refusal, for the review record (leaf 0)
        bytes memory rejected = abi.encodeWithSelector(E_REJECTED.selector, uint8(0), reviewType);
        (a, b,) = Reviews.review(reviewType, chess, 6, 0);
        _refusedWith(alice, a, b, rejected);
        (a, b,) = Reviews.review(reviewType, chess, 0, 0);
        _refusedWith(alice, a, b, rejected);
        (a, b,) = Reviews.review(reviewType, chess, 5, 0);
        this.send(alice, a, b); // a rating of 5 lands

        // a typed reference is to a record: a created subject (a file is one) cannot be the thing of a review/1;
        // the kernel refuses its reference 0 of leaf 0 as missing (code 1: no record of that id)
        bytes memory missing = abi.encodeWithSelector(E_REF.selector, uint8(0), uint8(0), uint8(1));
        bytes32[] memory xs = _things(1);
        (a, b,) = Reviews.review(reviewType, xs[0], 5, 0);
        _refusedWith(alice, a, b, missing);
        // nor can a home (an address)
        (a, b,) = Reviews.review(reviewType, bytes32(uint256(uint160(alice))), 5, 0);
        _refusedWith(alice, a, b, missing);
    }

    // ---- what a gate does when it cannot tell ---------------------------------------------------------------------

    function test_a_statement_that_is_not_a_review_does_not_pass_min_0() public {
        // alice states, under the app's word, a topic (a record of another Type) as her review of chess
        Action[] memory a = new Action[](1);
        a[0] = EfsFiles.bind(Reviews.CURRENT, chess, Reviews.ROLE, go, 0);
        _execAs(alice, a, new bytes[](1));
        assertFalse(gate.anyAtLeast(chess, 0), "a topic is no review, whatever the minimum");
        assertFalse(gate.firstAtLeast(chess, 0));
        // a created subject (no record of that id: ABSENT_PROVEN) is none either
        bytes32[] memory xs = _things(1);
        a[0] = EfsFiles.bind(Reviews.CURRENT, chess, Reviews.ROLE, xs[0], _revision(alice, chess));
        _execAs(alice, a, new bytes[](1));
        assertFalse(gate.anyAtLeast(chess, 0));
        assertFalse(gate.firstAtLeast(chess, 0));
        // and a review of another thing
        bytes32 other = _review(bob, go, 5);
        a[0] = EfsFiles.bind(Reviews.CURRENT, chess, Reviews.ROLE, other, _revision(alice, chess));
        _execAs(alice, a, new bytes[](1));
        assertFalse(gate.anyAtLeast(chess, 0));
        assertFalse(gate.firstAtLeast(chess, 0));
        // a real review passes min 0
        _review(bob, chess, 1);
        assertTrue(gate.anyAtLeast(chess, 0), "bob's review of 1");
        assertFalse(gate.firstAtLeast(chess, 0), "alice, first, states no review");
    }

    function test_a_read_the_facet_cannot_answer_reverts() public {
        bytes32 record = _review(alice, chess, 5);
        // the read facet, made to answer UNKNOWN for the record's header (word 0 of the reply is the status)
        FaultyReads faulty = new FaultyReads(address(reads));
        faulty.setFault(
            ILedgerReads.recordHeader.selector,
            FaultyReads.Fault(faulty.SET_WORD(), 0, false, bytes32(0), uint256(Status.UNKNOWN))
        );
        EfsRead.Realm memory rm = _realm();
        rm.reads = ILedgerReads(address(faulty));
        ReviewGate blind = new ReviewGate(rm, reviewType, _lens2(alice, bob));
        vm.expectRevert(
            abi.encodeWithSelector(ReviewGate.ReviewUnreadable.selector, record, Status.UNKNOWN)
        );
        blind.anyAtLeast(chess, 4);
        vm.expectRevert(
            abi.encodeWithSelector(ReviewGate.ReviewUnreadable.selector, record, Status.UNKNOWN)
        );
        blind.firstAtLeast(chess, 0);
        // the rating word refused: the same
        faulty.clear(ILedgerReads.recordHeader.selector);
        faulty.setFault(
            ILedgerReads.bodyWords.selector,
            FaultyReads.Fault(faulty.SET_WORD(), 0, false, bytes32(0), uint256(Status.UNSUPPORTED))
        );
        vm.expectRevert(
            abi.encodeWithSelector(ReviewGate.ReviewUnreadable.selector, record, Status.UNSUPPORTED)
        );
        blind.anyAtLeast(chess, 4);
        faulty.clear(ILedgerReads.bodyWords.selector);
        assertTrue(blind.anyAtLeast(chess, 4), "faithful again");
    }

    // ---- a contract as a reviewer --------------------------------------------------------------------------------

    function test_a_contract_is_a_reviewer_like_any_other() public {
        ContractReviewer bot = new ContractReviewer(r.ledger, reviewType);
        bytes32[] memory l = new bytes32[](1);
        l[0] = Keys.contractPrincipal(r.hot.realmOrigin(), address(bot));
        ReviewGate botGate = new ReviewGate(_realm(), reviewType, l);
        assertFalse(botGate.anyAtLeast(chess, 4));
        bot.review(chess, 5);
        assertTrue(botGate.anyAtLeast(chess, 4));
        assertTrue(botGate.firstAtLeast(chess, 4));
        bot.review(chess, 1);
        assertFalse(botGate.anyAtLeast(chess, 4));
    }
}
