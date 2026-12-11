// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Action} from "../src/interfaces/Actions.sol";
import {AcceptContext, IAcceptor, RefHeader} from "../src/interfaces/IAcceptor.sol";
import {ILedger} from "../src/interfaces/ILedger.sol";
import {ILedgerReads} from "../src/interfaces/ILedgerReads.sol";
import {ILensReader} from "../src/interfaces/Readers.sol";
import {Status} from "../src/interfaces/Results.sol";
import {RecordHeader} from "../src/interfaces/Views.sol";
import {EfsFiles} from "../src/lib/EfsFiles.sol";
import {EfsNative} from "../src/lib/EfsNative.sol";
import {EfsRead} from "../src/lib/EfsRead.sol";
import {EfsTopics} from "../src/lib/EfsTopics.sol";

/// @title Reviews — an app's own data on EFS with no file in it: a Type, a rule and a purpose word of its own
/// @notice A review is a record of the app's Type `review/1`: `abi.encode(thing, rating)`, where `thing` is a
///         declared reference (the record reviewed: a topic, or any other record) and `rating` is 1 to 5. The Type's
///         rule (`ReviewRule`) refuses any other shape at admission, for every author, for good.
///         A reviewer STATES their current review: a statement under the app's own purpose word at the thing
///         reviewed, pointing at the record. The record says what a review is; the statement says whose it is and
///         that it is current. Replacing it is the same statement pointing at another record; taking it back is a
///         RELEASE; "I say nothing here, and do not look further down the list" is an UNBIND.
/// @dev Nothing of EFS judges the statement (an app's word has no law in the validator), so a reader checks what
///      the statement points at: a record of this Type whose reference is the thing asked about (`ReviewGate`).
library Reviews {
    /// The app's purpose word: "this is my current review of the subject".
    bytes32 internal constant CURRENT = keccak256("example/reviews/purpose/current/1");
    /// One review per author and thing, so one fixed role.
    bytes32 internal constant ROLE = keccak256("example/reviews/role/review/1");

    function body(bytes32 thing, uint256 rating) internal pure returns (bytes memory) {
        return abi.encode(thing, rating);
    }

    /// Publish the review record and state it as current. `expected` is the revision of the reviewer's own
    /// statement (`EfsRead.own`): 0 the first time.
    function review(bytes32 reviewType, bytes32 thing, uint256 rating, uint64 expected)
        internal
        pure
        returns (Action[] memory a, bytes[] memory b, bytes32 record)
    {
        a = new Action[](2);
        b = new bytes[](2);
        b[0] = body(thing, rating);
        a[0] = EfsNative.publishAction(reviewType, b[0]);
        record = EfsTopics.recordId(reviewType, b[0]);
        a[1] = EfsFiles.bind(CURRENT, thing, ROLE, record, expected);
    }

    function takeBack(bytes32 thing, uint64 expected) internal pure returns (Action memory) {
        return EfsFiles.release(CURRENT, thing, ROLE, expected);
    }
}

/// @notice The rule of `review/1`: exactly two words, one declared reference, a rating of 1 to 5. Pure over calldata.
contract ReviewRule is IAcceptor {
    error BadReview(uint8 code);

    function accept(
        AcceptContext calldata ctx,
        bytes calldata body,
        bytes32[] calldata refs,
        RefHeader[] calldata
    ) external view returns (bytes4) {
        if (ctx.ledger != msg.sender) revert BadReview(1);
        if (body.length != 64 || refs.length != 1) revert BadReview(2);
        uint256 rating = uint256(bytes32(body[32:64]));
        if (rating == 0 || rating > 5) revert BadReview(3);
        return IAcceptor.accept.selector;
    }
}

/// @title ReviewGate — a contract that decides from reviews, under a fixed list of reviewers it trusts
/// @notice Two questions, both read inside a transaction:
///         `anyAtLeast`: does ANY listed reviewer currently state a review of the thing with at least this rating?
///         Every listed reviewer's own statement is read.
///         `firstAtLeast`: does the FIRST listed reviewer who has spoken state one? The list is an order of trust:
///         the first voice decides, and a later one is not asked.
///         A review counts only while its reviewer states it. A record somebody else published, or tagged, or
///         states under their own name, is nobody's review here unless that somebody is in the list.
contract ReviewGate {
    address internal immutable LEDGER;
    ILedgerReads internal immutable READS;
    ILensReader internal immutable LENS;
    bytes32 internal immutable REVIEW_TYPE;
    bytes32[] internal reviewers;

    constructor(EfsRead.Realm memory realm, bytes32 reviewType, bytes32[] memory reviewers_) {
        LEDGER = realm.ledger;
        READS = realm.reads;
        LENS = realm.lens;
        REVIEW_TYPE = reviewType;
        reviewers = reviewers_;
    }

    function anyAtLeast(bytes32 thing, uint256 min) external view returns (bool) {
        EfsRead.Realm memory r = _realm();
        uint256 n = reviewers.length;
        for (uint256 i; i < n; ++i) {
            (uint8 state,, bytes32 record) =
                EfsRead.own(r, reviewers[i], Reviews.CURRENT, thing, Reviews.ROLE);
            if (state == 1 && _rating(thing, record) >= min) return true;
        }
        return false;
    }

    function firstAtLeast(bytes32 thing, uint256 min) external view returns (bool) {
        (bool found,, bytes32 record, uint8 kind) =
            EfsRead.first(_realm(), Reviews.CURRENT, thing, Reviews.ROLE, reviewers);
        return found && kind == 1 && _rating(thing, record) >= min;
    }

    /// The rating of `record` as a review of `thing`; 0 when it is not one (another Type, or a review of something
    /// else). The Type's rule already refused every rating outside 1 to 5.
    function _rating(bytes32 thing, bytes32 record) private view returns (uint256) {
        (Status s, RecordHeader memory h) = READS.recordHeader(LEDGER, record);
        if (s != Status.PRESENT || h.typeId != REVIEW_TYPE || h.word0 != thing) return 0;
        (Status w, bytes32[] memory words) = READS.bodyWords(LEDGER, record, 1, 1);
        if (w != Status.PRESENT || words.length != 1) return 0;
        return uint256(words[0]);
    }

    function _realm() private view returns (EfsRead.Realm memory r) {
        r.ledger = LEDGER;
        r.reads = READS;
        r.lens = LENS;
    }
}

/// @notice A reviewer that is a contract (so the list can hold one): it writes its review as itself.
contract ContractReviewer {
    using EfsNative for ILedger;

    ILedger internal immutable LEDGER;
    bytes32 internal immutable REVIEW_TYPE;

    constructor(ILedger ledger_, bytes32 reviewType) {
        LEDGER = ledger_;
        REVIEW_TYPE = reviewType;
    }

    function review(bytes32 thing, uint256 rating) external {
        EfsRead.Realm memory r;
        r.ledger = address(LEDGER);
        (, uint64 revision,) =
            EfsRead.own(r, LEDGER.myPrincipal(), Reviews.CURRENT, thing, Reviews.ROLE);
        (Action[] memory a, bytes[] memory b,) =
            Reviews.review(REVIEW_TYPE, thing, rating, revision);
        LEDGER.execute(a, b, LEDGER.currentContext(a));
    }
}
