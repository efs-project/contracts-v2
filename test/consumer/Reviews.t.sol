// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {Factory} from "../harness/doubles/Factory.sol";
import {ContractReviewer, ReviewGate, ReviewRule, Reviews} from "../../examples/Reviews.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action} from "../../src/interfaces/Actions.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {RecordHeader} from "../../src/interfaces/Views.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsNative} from "../../src/lib/EfsNative.sol";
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
        (, revision,) = EfsRead.own(_realm(), _pid(who), Reviews.CURRENT, thing, Reviews.ROLE);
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

    function _refused(address who, Action[] memory a, bytes[] memory b) internal returns (bool) {
        try this.send(who, a, b) {
            return false;
        } catch {
            return true;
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
            EfsRead.own(_realm(), _pid(carol), Reviews.CURRENT, chess, Reviews.ROLE);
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
        (a, b,) = Reviews.review(reviewType, chess, 6, 0);
        assertTrue(_refused(alice, a, b), "a rating of 6");
        (a, b,) = Reviews.review(reviewType, chess, 0, 0);
        assertTrue(_refused(alice, a, b), "a rating of 0");
        (a, b,) = Reviews.review(reviewType, chess, 5, 0);
        assertFalse(_refused(alice, a, b), "a rating of 5");

        // a typed reference is to a record: a created subject (a file is one) cannot be the thing of a review/1
        bytes32[] memory xs = _things(1);
        (a, b,) = Reviews.review(reviewType, xs[0], 5, 0);
        assertTrue(_refused(alice, a, b), "a review whose thing is a created subject");
        // nor can a home (an address) or the root
        (a, b,) = Reviews.review(reviewType, bytes32(uint256(uint160(alice))), 5, 0);
        assertTrue(_refused(alice, a, b), "a review whose thing is a home");
    }

    // ---- a contract as a reviewer --------------------------------------------------------------------------------

    function test_a_contract_is_a_reviewer_like_any_other() public {
        ContractReviewer bot = new ContractReviewer(r.ledger, reviewType);
        bytes32[] memory l = new bytes32[](1);
        l[0] = EfsNative.principalOf(r.ledger, address(bot));
        ReviewGate botGate = new ReviewGate(_realm(), reviewType, l);
        assertFalse(botGate.anyAtLeast(chess, 4));
        bot.review(chess, 5);
        assertTrue(botGate.anyAtLeast(chess, 4));
        assertTrue(botGate.firstAtLeast(chess, 4));
        bot.review(chess, 1);
        assertFalse(botGate.anyAtLeast(chess, 4));
    }
}
