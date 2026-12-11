// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Action, Purpose} from "../../src/interfaces/Actions.sol";
import {ITopicEveryoneReader, PlaceRow, TopicPageInfo} from "../../src/interfaces/Readers.sol";
import {Coverage, Status} from "../../src/interfaces/Results.sol";

/// @notice The everyone view of a place's sub-folders, paged: `TopicEveryoneReader.everyone` over more folder marks
///         than one page reads, followed through its continuations, with a sample of authors and raw.
///
///         The Realm has no validator, as a Realm of a release before the mark laws is: one of the rows is a mark
///         that names no child of the place. A build inherits such rows as admitted
///         (`test/integration/MarkLawsFromHistory.t.sol`), so they are what this view returns after an upgrade too,
///         and the caller's own check of each row is what drops them.
contract EveryoneMarksPagedTest is TopicReadersBase {
    bytes32 internal constant CHILD_MARK = Purpose.CHILD_MARK;
    uint256 internal constant KIDS = 20;
    uint32 internal constant PAGE = 8;

    bytes32 internal parent; // /p
    bytes32[] internal kids; // /p/c-0 .. /p/c-19
    bytes32 internal stranger; // /q/r: registered, no child of /p

    function setUp() public override {
        withoutValidator = true;
        super.setUp();
        // /p (a top-level place is its word's page), its twenty children, and /q/r
        bytes[] memory w = new bytes[](2);
        (w[0], w[1]) = (bytes("p"), bytes("c-0"));
        (Action[] memory acts, bytes[] memory bodies, bytes32 id) =
            EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), acts, bodies);
        parent = EfsTopics.wordPageId(_topicTypes().word, "p");
        kids.push(id);
        for (uint256 i = 1; i < KIDS; ++i) {
            kids.push(_child(parent, bytes(string.concat("c-", vm.toString(i))), true));
        }
        (w[0], w[1]) = (bytes("q"), bytes("r"));
        (acts, bodies, stranger) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), acts, bodies);

        // 27 filings at /p: alice marks every child (20 fresh positions), bob marks a path that is no child (one
        // more fresh position, which no law judged), then bob marks six of the children (six first yeses)
        for (uint256 i; i < KIDS; ++i) {
            _act(alice, EfsTopics.mark(parent, kids[i], 0, 0));
        }
        _act(bob, EfsTopics.mark(parent, stranger, 0, 0));
        for (uint256 i; i < 6; ++i) {
            _act(bob, EfsTopics.mark(parent, kids[i], 0, EfsTopics.PINNED));
        }
        // statements that file nothing: carol's first "not this" about child 3, and alice takes child 7 back, so
        // nobody says yes to it now
        _act(carol, EfsTopics.denyMark(parent, kids[3], 0, 0));
        _act(
            alice, EfsTopics.releaseMark(parent, kids[7], _rev(alice, CHILD_MARK, parent, kids[7]))
        );
    }

    struct Seen {
        uint256 pages;
        uint256 entries;
        uint256 rows;
        uint256 distinct;
        bool sawStranger;
        bool sawSeven;
    }

    mapping(bool raw => mapping(bytes32 position => bool)) internal seenAt;

    /// Every page of the view at /p, `PAGE` list entries a page, each row checked against the heads it summarizes.
    function _walk(bool raw, uint16 sample) internal returns (Seen memory z) {
        bytes memory cont;
        while (true) {
            (TopicPageInfo memory info, PlaceRow[] memory rows) = pager.everyone(
                ITopicEveryoneReader.PlaceQuery(CHILD_MARK, parent, false, raw, sample),
                new bytes32[](0),
                _unbound(),
                cont,
                PAGE,
                0,
                0
            );
            _ok(info);
            // about paging alone: COMPLETE only on a page that starts at the origin and finishes the list
            assertEq(
                uint8(info.listingCoverage),
                uint8(
                    info.startsAtOrigin && info.next.length == 0
                        ? Coverage.COMPLETE
                        : Coverage.PARTIAL
                ),
                "listing coverage"
            );
            assertEq(info.rawTotal, 27, "filings at /p, on every page");
            assertEq(info.positionsEver, 21, "children ever stated at /p, on every page");
            assertEq(info.startsAtOrigin, z.pages == 0);
            assertLe(info.scanned, PAGE, "a page reads at most its limit");
            ++z.pages;
            z.entries += info.scanned;
            z.rows += rows.length;
            for (uint256 i; i < rows.length; ++i) {
                _row(rows[i], raw, sample);
                for (uint256 j; j < i; ++j) {
                    assertTrue(rows[j].position != rows[i].position, "once per page");
                }
                if (rows[i].thing == stranger) z.sawStranger = true;
                if (rows[i].thing == kids[7]) z.sawSeven = true;
                if (!seenAt[raw][rows[i].position]) {
                    seenAt[raw][rows[i].position] = true;
                    ++z.distinct;
                }
            }
            if (info.next.length == 0) {
                assertEq(info.scanStatus, SCAN_EXHAUSTED, "the last page says the list is read");
                break;
            }
            assertEq(
                info.scanStatus, SCAN_LIMIT, "a page that stops at its limit says where to resume"
            );
            cont = info.next;
        }
    }

    function _index(bytes32 child) internal view returns (uint256) {
        for (uint256 i; i < KIDS; ++i) {
            if (kids[i] == child) return i;
        }
        return type(uint256).max;
    }

    function _row(PlaceRow memory row, bool raw, uint16 sample) internal view {
        assertEq(row.topic, parent, "the place");
        assertEq(row.position, Keys.position(CHILD_MARK, parent, row.thing));
        assertEq(row.decider, 255, "no lens: the public tier decides");
        uint256 i = _index(row.thing);
        // who stated what at each child: alice everywhere, bob at the first six and at the stranger, carol's no at 3
        uint64 statements = 1;
        uint64 yes = 1;
        if (i == type(uint256).max) {
            assertEq(row.thing, stranger, "the one row that is no child of /p");
        } else {
            if (i < 6) (statements, yes) = (2, 2);
            if (i == 3) statements = 3;
            if (i == 7) yes = 0;
        }
        assertEq(row.statements, statements, "authors who ever stated anything");
        assertEq(row.yes, yes, "authors who say yes now");
        if (!raw) assertGt(row.yes, 0, "a row is shown because someone says yes");
        // the sample: the newest `sample` authors of the position, never the basis of the row
        uint256 want = sample < statements ? sample : statements;
        assertEq(row.sampled, want, "sampled");
        assertEq(row.incomplete, sample < statements, "incomplete when authors were left out");
        assertEq(row.sampleYes + row.sampleNo <= row.sampled, true);
        if (i == 3 && sample >= 3) {
            assertEq(row.sampleYes, 2, "alice and bob");
            assertEq(row.sampleNo, 1, "carol");
        }
    }

    /// Shown rows: every position someone says yes to. 27 entries are read over four pages or more; a position
    /// filed twice (its fresh filing and a later author's first yes) can come back on a later page, and a consumer
    /// drops the repeat by position.
    function test_everyones_marks_paged_with_a_sample() public {
        Seen memory z = _walk(false, 4);
        assertEq(z.entries, 27, "every filing read once");
        assertGe(z.pages, 4);
        assertEq(z.distinct, 20, "19 children someone marks, and the mark that names no child");
        assertGe(z.rows, z.distinct);
        assertTrue(
            z.sawStranger, "a row from before the laws is listed: the caller checks each row"
        );
        assertFalse(z.sawSeven, "nobody says yes to child 7");
        // the caller's check: a child of /p is a topic record whose parent is /p
        assertTrue(
            EfsTopics.childId(
                _topicTypes().topic, parent, EfsTopics.wordPageId(_topicTypes().word, "c-0")
            ) == kids[0]
        );
        assertTrue(
            EfsTopics.childId(
                _topicTypes().topic, parent, EfsTopics.wordPageId(_topicTypes().word, "r")
            ) != stranger,
            "and /q/r is none"
        );
    }

    /// A sample smaller than a position's authors is said to be incomplete, and the row's counts stay exact.
    function test_everyones_marks_paged_with_a_short_sample() public {
        Seen memory z = _walk(false, 1);
        assertEq(z.entries, 27);
        assertEq(z.distinct, 20);
    }

    /// Raw: every position ever stated at the place, the one nobody says yes to included.
    function test_everyones_marks_paged_raw() public {
        Seen memory z = _walk(true, 4);
        assertEq(z.entries, 27, "every filing read once");
        assertEq(z.distinct, 21, "every position ever stated at /p");
        assertTrue(z.sawStranger);
        assertTrue(z.sawSeven, "raw lists a position nobody says yes to");
    }

    /// The same page from the same continuation is the same page.
    function test_a_continuation_is_stable() public view {
        (TopicPageInfo memory info, PlaceRow[] memory first) = pager.everyone(
            ITopicEveryoneReader.PlaceQuery(CHILD_MARK, parent, false, false, 2),
            new bytes32[](0),
            _unbound(),
            "",
            PAGE,
            0,
            0
        );
        assertGt(info.next.length, 0);
        (, PlaceRow[] memory x) = pager.everyone(
            ITopicEveryoneReader.PlaceQuery(CHILD_MARK, parent, false, false, 2),
            new bytes32[](0),
            _unbound(),
            info.next,
            PAGE,
            0,
            0
        );
        (, PlaceRow[] memory y) = pager.everyone(
            ITopicEveryoneReader.PlaceQuery(CHILD_MARK, parent, false, false, 2),
            new bytes32[](0),
            _unbound(),
            info.next,
            PAGE,
            0,
            0
        );
        assertEq(keccak256(abi.encode(x)), keccak256(abi.encode(y)));
        assertGt(first.length, 0);
        // a continuation of another query is refused
        (info,) = pager.everyone(
            ITopicEveryoneReader.PlaceQuery(CHILD_MARK, parent, false, true, 2),
            new bytes32[](0),
            _unbound(),
            info.next,
            PAGE,
            0,
            0
        );
        assertEq(uint8(info.q.status), uint8(Status.INVALID), "raw is another query");
    }
}
