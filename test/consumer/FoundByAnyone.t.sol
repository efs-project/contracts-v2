// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {Action, Purpose} from "../../src/interfaces/Actions.sol";
import {PlaceCount, PlaceRow, TopicPageInfo} from "../../src/interfaces/Readers.sol";
import {Coverage} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";

/// @notice What it costs for a thing to be found at a place by a reader who names no author, the three ways the chain
///         has or could have (docs/design/layer-check.md section 3). Twenty authors each put one thing at `/games`:
///         (a) by typed reference: a record whose reference is the place (here a `topic/1` child, the one Type of
///             the release whose first reference is a place), found through the `reference-position` list;
///         (b) by tag: the thing tagged at the place, found through the `place` list;
///         (c) by a statement under another purpose word: the same statement with and without the two all-authors
///             lists (a mark, which has them, beside a setting, which has not), so the difference is what a general
///             list would add to every first statement.
///         Each write is the twentieth author's, from cold accounts; each read is one page of the twenty. The figures
///         are logged, not asserted.
contract FoundByAnyoneTest is TopicReadersBase {
    uint256 internal constant N = 20;
    bytes32 internal games;
    address[] internal authors;

    function setUp() public override {
        super.setUp();
        bytes[] memory w = new bytes[](1);
        w[0] = "games";
        (Action[] memory a, bytes[] memory b, bytes32 id) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), a, b);
        games = id;
        authors = _authorsN("found", N);
        // every author has published once before, so no measured write pays for an author's first publication
        for (uint256 i; i < N; ++i) {
            (a, b,) = EfsTopics.registerWord(
                _topicTypes(), bytes(string.concat("hello-", vm.toString(i)))
            );
            _execAs(authors[i], a, b);
        }
    }

    /// The page is the whole list only when the reader served it (PRESENT) and it began at the origin and read to
    /// the end (`completeFromOrigin`, coverage COMPLETE): a count of its rows is "all of them" only then, so
    /// anything else fails here.
    function _whole(TopicPageInfo memory info) internal pure {
        _ok(info);
        assertTrue(info.completeFromOrigin, "the page is the whole list");
        assertEq(uint8(info.listingCoverage), uint8(Coverage.COMPLETE));
    }

    function _word(uint256 i) internal view returns (bytes memory) {
        return bytes(string.concat("game-", vm.toString(i)));
    }

    function test_a_typed_reference_to_the_place() public {
        uint256 g;
        for (uint256 i; i < N; ++i) {
            // the word's page first, so the measured write is the one record that references the place
            (Action[] memory a, bytes[] memory b,) = EfsTopics.registerWord(_topicTypes(), _word(i));
            _execAs(authors[i], a, b);
            (a, b,) = EfsTopics.registerChild(_topicTypes(), games, _word(i), false);
            _cool();
            g = gasleft();
            _execAs(authors[i], a, b);
            g -= gasleft();
        }
        console2.log("write: publish a record whose reference is the place (20th author)", g);

        _cool();
        g = gasleft();
        (TopicPageInfo memory info, PlaceCount[] memory rows) =
            lookup.children(games, _unbound(), "", uint16(N));
        g -= gasleft();
        console2.log("read: one page of 20 records that reference the place", g);
        _whole(info);
        assertEq(rows.length, N);
    }

    function test_a_tag_at_the_place() public {
        bytes32[] memory xs = _things(N);
        uint256 g;
        for (uint256 i; i < N; ++i) {
            Action[] memory a = new Action[](1);
            a[0] = EfsTopics.tag(games, xs[i], 0, 0);
            _cool();
            g = gasleft();
            _execAs(authors[i], a, new bytes[](1));
            g -= gasleft();
        }
        console2.log("write: tag a thing at the place (20th author, a first tag)", g);

        _cool();
        g = gasleft();
        (TopicPageInfo memory info, PlaceRow[] memory rows) =
            _everyone(games, false, _lens1(alice), false, 0, "", uint32(N));
        g -= gasleft();
        console2.log("read: one page of 20 things tagged at the place by anyone", g);
        _whole(info);
        assertEq(rows.length, N);
    }

    function test_a_statement_with_and_without_the_all_authors_lists() public {
        // twenty child places, registered by this contract, so the measured statements are first statements only
        bytes32[] memory kids = new bytes32[](N);
        for (uint256 i; i < N; ++i) {
            kids[i] = _child(games, _word(i), true);
        }
        uint256 listed;
        uint256 unlisted;
        for (uint256 i; i < N; ++i) {
            Action[] memory a = new Action[](1);
            // with the two lists: a mark of the place's child (its laws read two records, about 20,000 gas)
            a[0] = EfsTopics.mark(games, kids[i], 0, 0);
            _cool();
            listed = gasleft();
            _execAs(authors[i], a, new bytes[](1));
            listed -= gasleft();
            // without: a setting at the same place pointing at the same record, judged by no law
            a[0] = EfsFiles.bind(Purpose.PROPERTY, games, keccak256(_word(i)), kids[i], 0);
            _cool();
            unlisted = gasleft();
            _execAs(authors[i], a, new bytes[](1));
            unlisted -= gasleft();
        }
        console2.log("write: a first statement filed in the two all-authors lists (a mark)", listed);
        console2.log("write: a first statement filed in neither (a setting)", unlisted);
    }
}
