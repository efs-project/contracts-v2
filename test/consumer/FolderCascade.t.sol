// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {OnchainFoldersBase} from "./OnchainFolders.t.sol";
import {Action, ActionKind, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {ILensReader, ITopicLookupReader, Page} from "../../src/interfaces/Readers.sol";
import {Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {
    E_FOLDERS_NOT_STATED,
    E_FOLDERS_READ,
    E_FOLDERS_TOO_MANY,
    E_FOLDERS_UNKNOWN_STATE
} from "../../src/lib/EfsFolders.sol";
import {EfsRead} from "../../src/lib/EfsRead.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// @notice The cascade (docs/design/folder-marks.md section 7.5) from a contract, on what it must not get wrong:
///           - "the author has data at X" counts the publication's own actions, what it adds as well as what it
///             takes away. A move of the author's only file to a sibling, into a sub-folder and up one level each
///             leave every folder on the file's way shown; so does a tag added where the last file is removed;
///           - the arithmetic itself, action by action (`hasData`);
///           - a bound on levels is a step, never a refusal: the deepest levels go, `next` says where a later step
///             starts, and that step is the same function from a fresh read;
///           - a mark the publication itself states is left to the publication;
///           - unknown counts stop it; an unknown head state reverts;
///           - Remove what is mine, its bounds and its reader refusals; the folder's own mark last.
contract FolderCascadeTest is OnchainFoldersBase {
    bytes32 internal constant FOLDER = Purpose.FOLDER;

    /// /`top`/`sub`, holding the writer's file "f", both levels marked with number 0 (nobody pinned them).
    function _fileAt(string memory top, string memory sub) internal returns (bytes32 a, bytes32 b) {
        (b,,) = writer.newFolder(Place.ROOT, _w(top, sub), MAX);
        writer.save(b, "f", "data", MAX);
        (bool released,) = writer.unpin(b, MAX);
        assertFalse(released, "data inside: a change of number");
        a = _page(top);
        (,, uint16 strength) = _markHead(a, b);
        assertEq(strength, 0);
    }

    /// A registered place `word` below `parent` that the writer does not mark (made, then unpinned while empty).
    function _emptyBelow(bytes32 parent, string memory word) internal returns (bytes32 x) {
        (x,,) = writer.newFolder(parent, _w(word), MAX);
        (bool released, uint256 sent) = writer.unpin(x, MAX);
        assertTrue(released);
        assertEq(sent, 1, "the parent holds something else: the cascade stops there");
    }

    function _state(bytes32 parent, bytes32 child) internal view returns (uint8 state) {
        (state,,) = _markHead(parent, child);
    }

    function _entryState(bytes32 place, bytes memory name) internal view returns (uint8 state) {
        (state,,) = EfsRead.ownEntry(_realm(), writerId, place, name);
    }

    // ---- moves: what shows afterwards ------------------------------------------------------------------------------

    /// The author's only file moves from /a/b to /a/x in one publication. /a/b empties and goes; /a keeps showing,
    /// because the same publication marks /a/x there. (Counting removals only, /a went too: its one live mark was
    /// the one just released, and the new mark was not on the chain yet.)
    function test_a_move_to_a_sibling_keeps_the_parent_shown() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        bytes32 x = _emptyBelow(a, "x");
        (uint256 marks, uint256 released) = writer.move(b, "f", x, MAX);
        assertEq(marks, 1, "the walk marks /a/x");
        assertEq(released, 1, "/a/b, and nothing above it");
        assertEq(writer.next(), bytes32(0));
        _shownOne(Place.ROOT, a, false);
        _shownOne(a, x, false);
        assertEq(_state(a, b), 3, "/a/b released");
        assertEq(_state(Place.ROOT, a), 1, "/a still marked");
        assertEq(_entryState(x, "f"), 1, "the file stands at /a/x");
        assertEq(_entryState(b, "f"), 3);
    }

    /// The file moves from /a/b into /a/b/c: nothing empties. /a/b holds the new mark of /a/b/c in place of the file.
    function test_a_move_into_a_sub_folder_releases_nothing() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        bytes32 c = _emptyBelow(b, "c");
        (uint256 marks, uint256 released) = writer.move(b, "f", c, MAX);
        assertEq(marks, 1, "the walk marks /a/b/c");
        assertEq(released, 0);
        _shownOne(Place.ROOT, a, false);
        _shownOne(a, b, false);
        _shownOne(b, c, false);
        assertEq(_entryState(c, "f"), 1);
    }

    /// The file moves from /a/b up to /a: /a/b empties and goes, /a holds the file now.
    function test_a_move_up_one_level_keeps_the_new_home_shown() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        (uint256 marks, uint256 released) = writer.move(b, "f", a, MAX);
        assertEq(marks, 0, "/a is marked already");
        assertEq(released, 1, "/a/b alone");
        _shownOne(Place.ROOT, a, false);
        _shownNone(a);
        assertEq(_entryState(a, "f"), 1);
    }

    /// A tag added at X in the publication that removes X's last file: X still holds the author's data.
    function test_a_tag_added_where_the_last_file_goes_keeps_the_folder() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        assertEq(writer.tagAndRemove(b, a, "f", MAX), 0, "the tag is data");
        _shownOne(a, b, false);
        (bool known, uint256 live) = writer.liveAt(b);
        assertTrue(known);
        assertEq(live, 1, "the tag");
    }

    // ---- the arithmetic --------------------------------------------------------------------------------------------

    function _acts(Action memory x) internal pure returns (Action[] memory a) {
        a = new Action[](1);
        a[0] = x;
    }

    function _acts(Action memory x, Action memory y) internal pure returns (Action[] memory a) {
        a = new Action[](2);
        (a[0], a[1]) = (x, y);
    }

    function _acts(Action memory x, Action memory y, Action memory z)
        internal
        pure
        returns (Action[] memory a)
    {
        a = new Action[](3);
        (a[0], a[1], a[2]) = (x, y, z);
    }

    function _unbind(bytes32 purpose, bytes32 subject, bytes32 role)
        internal
        pure
        returns (Action memory x)
    {
        x = EfsFiles.release(purpose, subject, role, 0);
        x.kind = ActionKind.UNBIND;
    }

    /// `hasData` action by action. The revisions are not read by the count, so they are left 0 here.
    function test_the_publications_own_actions_are_counted_one_by_one() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        bytes32 f = keccak256("f");
        bytes32 h = keccak256("h");
        Action memory releaseF = EfsFiles.release(FOLDER, b, f, 0);
        Action memory bindF = EfsFiles.bind(FOLDER, b, f, a, 0);
        Action memory bindH = EfsFiles.bind(FOLDER, b, h, a, 0);
        Action memory releaseH = EfsFiles.release(FOLDER, b, h, 0);

        assertTrue(writer.hasData(b, new Action[](0)), "one live file");
        assertFalse(writer.hasData(b, _acts(releaseF)), "a release of a yes: one fewer");
        assertFalse(
            writer.hasData(b, _acts(_unbind(FOLDER, b, f))), "a 'not this' over a yes: one fewer"
        );
        assertTrue(writer.hasData(b, _acts(bindF)), "a bind over a yes: no change");
        assertFalse(
            writer.hasData(b, _acts(bindF, releaseF)), "a re-bind adds nothing to take away twice"
        );
        assertTrue(
            writer.hasData(b, _acts(releaseF, bindF)), "released, then bound again: it stands"
        );
        assertFalse(writer.hasData(b, _acts(releaseF, releaseF)), "nothing below none");
        assertTrue(writer.hasData(b, _acts(releaseF, bindH)), "one goes, one comes");
        assertFalse(
            writer.hasData(b, _acts(releaseF, bindH, releaseH)), "the new one is taken back too"
        );
        assertTrue(
            writer.hasData(b, _acts(bindH, bindH, releaseF)),
            "a second bind of the new one adds nothing more"
        );
        assertFalse(
            writer.hasData(b, _acts(releaseH, releaseF)),
            "a release of what was never a yes: no change"
        );
        // not the author's live entries at b: another place, and a purpose that is not one of the three
        assertFalse(
            writer.hasData(b, _acts(releaseF, EfsFiles.bind(FOLDER, a, h, a, 0))),
            "a bind elsewhere"
        );
        assertFalse(
            writer.hasData(
                b, _acts(releaseF, EfsTopics.property(b, EfsTopics.propertyKey("k"), a, 0))
            ),
            "a property is not data inside"
        );
        // a tag and a mark are
        assertTrue(writer.hasData(b, _acts(releaseF, EfsTopics.tag(b, a, 0, 1))), "a tag");
        // two files: the second release of the same one takes nothing more
        writer.save(b, "g", "data", MAX);
        assertTrue(writer.hasData(b, _acts(releaseF, releaseF)), "g still stands");
        assertFalse(
            writer.hasData(b, _acts(releaseF, EfsFiles.release(FOLDER, b, keccak256("g"), 0))),
            "both go"
        );
    }

    // ---- the bound: a step, not a refusal --------------------------------------------------------------------------

    function test_a_bounded_cascade_releases_the_deepest_and_says_where_to_go_on() public {
        (bytes32 k3,,) = writer.newFolder(Place.ROOT, _w("k1", "k2", "k3"), MAX);
        bytes32 k1 = _page("k1");
        bytes32 k2 = _under(k1, "k2");
        // the folder's own mark, then one level of the cascade: /k1/k2 goes, /k1 is not examined
        (bool released, uint256 sent) = writer.unpin(k3, 1);
        assertTrue(released);
        assertEq(sent, 2, "/k1/k2/k3 and /k1/k2");
        assertEq(writer.next(), k1, "where a later step starts");
        assertEq(_state(k1, k2), 3);
        // an empty folder that still shows hides nothing
        _shownOne(Place.ROOT, k1, false);
        _shownNone(k1);
        // a later step, from a fresh read, with no bound in its way
        assertEq(writer.sweep(k1, MAX), 1);
        assertEq(writer.next(), bytes32(0), "ended by its own rule");
        _shownNone(Place.ROOT);

        // a bound of zero levels: the removal alone, and the place itself is where to go on
        (bytes32 j2,,) = writer.newFolder(Place.ROOT, _w("j1", "j2"), MAX);
        bytes32 j1 = _page("j1");
        (released, sent) = writer.unpin(j2, 0);
        assertTrue(released);
        assertEq(sent, 1);
        assertEq(writer.next(), j1);
        assertEq(writer.sweep(j1, 0), 0, "a step of no levels does nothing");
        assertEq(writer.next(), j1, "and still says so");
        assertEq(writer.sweep(j1, 1), 1);
        assertEq(writer.next(), bytes32(0), "the root is reached: nothing is left");
    }

    /// A step on its own releases nothing it should not: not a folder with data, not a pinned one, not the root.
    function test_a_step_on_its_own_is_safe_anywhere() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        assertEq(writer.sweep(b, MAX), 0, "data inside");
        assertEq(writer.sweep(a, MAX), 0, "a marked sub-folder inside");
        assertEq(writer.sweep(Place.ROOT, MAX), 0, "the root has no mark");
        (bytes32 p,,) = writer.newFolder(Place.ROOT, _w("p"), MAX);
        assertEq(writer.sweep(p, MAX), 0, "pinned: it stays although empty");
        assertEq(writer.next(), bytes32(0));
        _shownOne(a, b, false);
    }

    // ---- what stops it ---------------------------------------------------------------------------------------------

    /// /e/g, both marked with number 0, emptied without a cascade (as another writer might leave it).
    function _emptyShown() internal returns (bytes32 e, bytes32 g) {
        (e, g) = _fileAt("e", "g");
        (, uint64 revision,) = EfsRead.ownEntry(_realm(), writerId, g, "f");
        writer.say(_acts(EfsFiles.release(FOLDER, g, keccak256("f"), revision)));
        (bool known, uint256 live) = writer.liveAt(g);
        assertTrue(known);
        assertEq(live, 0);
    }

    function test_a_mark_the_publication_states_is_left_to_it() public {
        (bytes32 e, bytes32 g) = _emptyShown();
        (Action[] memory up, bytes32 next) = writer.planCascade(g, new Action[](0), MAX);
        assertEq(up.length, 2, "on its own: /e/g, then /e");
        assertEq(next, bytes32(0));
        assertEq(up[0].subject, e, "deepest first: the mark of /e/g in /e");
        assertEq(up[0].role, g);
        assertEq(up[1].subject, Place.ROOT);
        // the same publication pins /e/g: the cascade does not release under it
        (, uint64 revision,) = _markHead(e, g);
        (up, next) =
            writer.planCascade(g, _acts(EfsTopics.mark(e, g, revision, EfsTopics.PINNED)), MAX);
        assertEq(up.length, 0);
        assertEq(next, bytes32(0));
    }

    function test_unknown_counts_stop_the_cascade() public {
        (, bytes32 g) = _emptyShown();
        Qualified memory q;
        q.status = Status.UNKNOWN;
        vm.mockCall(
            address(lookup),
            abi.encodeWithSelector(ITopicLookupReader.entryCount.selector),
            abi.encode(q, Coverage.UNKNOWN, uint64(0), uint64(0))
        );
        (bool known, uint256 live) = writer.liveAt(g);
        assertFalse(known);
        assertEq(live, 0);
        assertTrue(writer.hasData(g, new Action[](0)), "unknown counts as data");
        assertEq(writer.sweep(g, MAX), 0, "never release on unknown");
        // a count that is PRESENT under a coverage that is not COMPLETE is unknown too
        q.status = Status.PRESENT;
        vm.mockCall(
            address(lookup),
            abi.encodeWithSelector(ITopicLookupReader.entryCount.selector),
            abi.encode(q, Coverage.PARTIAL, uint64(0), uint64(0))
        );
        (known,) = writer.liveAt(g);
        assertFalse(known);
        assertEq(writer.sweep(g, MAX), 0);
        vm.clearMockedCalls();
        assertEq(writer.sweep(g, MAX), 2, "the counts are back");
    }

    function test_a_head_state_the_library_does_not_know_reverts() public {
        (bytes32 e, bytes32 g) = _emptyShown();
        bytes32 position = Keys.position(Purpose.CHILD_MARK, e, g);
        vm.mockCall(
            address(r.ledger),
            abi.encodeCall(ILedgerHot.head, (Keys.binding(writerId, position))),
            abi.encode(
                uint8(4),
                uint64(1),
                uint64(0),
                uint8(0),
                uint64(0),
                uint64(0),
                bytes32(0),
                uint16(0)
            )
        );
        bytes memory unknown =
            abi.encodeWithSelector(E_FOLDERS_UNKNOWN_STATE.selector, position, uint8(4));
        vm.expectRevert(unknown);
        writer.sweep(g, MAX);
        vm.expectRevert(unknown);
        writer.unpin(g, MAX);
        vm.expectRevert(unknown);
        writer.planWalk(g, MAX);
        vm.expectRevert(unknown);
        writer.hide(g);
        vm.expectRevert(unknown);
        writer.removeOwnMark(g, MAX);
        // and where the count itself meets it: a planned action at that position asks for the head before it
        vm.expectRevert(unknown);
        writer.hasData(e, _acts(EfsTopics.releaseMark(e, g, 0)));
    }

    // ---- Remove what is mine ---------------------------------------------------------------------------------------

    function test_remove_what_is_mine_pages_the_list_within_the_callers_bounds() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        writer.save(b, "g", "data", MAX);
        writer.save(b, "h", "data", MAX);
        assertEq(writer.remove(b, "g", MAX), 0, "two files remain");
        // three entries ever stated, two live. Pages of one entry, two pages allowed: too many
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_TOO_MANY.selector, b, FOLDER));
        writer.releaseMine(b, FOLDER, 1, 2);
        // pages of two entries: the live ones are released, the released one is not stated again
        assertEq(writer.releaseMine(b, FOLDER, 2, 4), 2, "f and h");
        (bool known, uint256 live) = writer.liveAt(b);
        assertTrue(known);
        assertEq(live, 0);
        assertEq(_entryState(b, "f"), 3);
        assertEq(_entryState(b, "h"), 3);
        assertEq(writer.releaseMine(b, FOLDER, 2, 4), 0, "run again: nothing");
        // the folder's own mark goes last, whatever its number, and the cascade follows
        writer.newFolder(a, _w("b"), MAX); // pinned now
        assertEq(writer.removeOwnMark(b, MAX), 2, "its own mark although pinned, then /a");
        assertEq(writer.next(), bytes32(0));
        _shownNone(Place.ROOT);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_FOLDERS_NOT_STATED.selector, Keys.position(Purpose.CHILD_MARK, a, b), uint8(3)
            )
        );
        writer.removeOwnMark(b, MAX);
    }

    function test_the_folders_own_mark_goes_with_a_bounded_cascade() public {
        (bytes32 s,,) = writer.newFolder(Place.ROOT, _w("r", "s"), MAX);
        assertEq(writer.removeOwnMark(s, 0), 1, "its own mark; no level of the cascade");
        assertEq(writer.next(), _page("r"));
        assertEq(writer.sweep(_page("r"), MAX), 1);
        _shownNone(Place.ROOT);
    }

    function test_a_reader_that_refuses_is_never_an_answer() public {
        (, bytes32 b) = _fileAt("a", "b");
        Page memory page;
        page.q.status = Status.UNKNOWN;
        vm.mockCall(
            address(lens), abi.encodeWithSelector(ILensReader.list.selector), abi.encode(page)
        );
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_READ.selector, Status.UNKNOWN));
        writer.releaseMine(b, FOLDER, 8, 4);
        // a page the index does not vouch for is not a list of what is mine
        page.q.status = Status.PRESENT;
        page.scanStatus = 1;
        page.scopesComplete = false;
        vm.mockCall(
            address(lens), abi.encodeWithSelector(ILensReader.list.selector), abi.encode(page)
        );
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_READ.selector, Status.UNKNOWN));
        writer.releaseMine(b, FOLDER, 8, 4);
        vm.clearMockedCalls();
        assertEq(writer.releaseMine(b, FOLDER, 8, 4), 1);
    }

    // ---- Hide twice ------------------------------------------------------------------------------------------------

    /// A second Hide of a folder already hidden is admitted: a "not this" over a "not this". It changes nothing a
    /// reader sees and moves the head's revision; Unhide takes the folder back as after one.
    function test_hiding_twice_is_admitted_and_changes_nothing() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        writer.hide(b);
        (uint8 state, uint64 first,) = _markHead(a, b);
        assertEq(state, 2);
        _shownNone(a);
        writer.hide(b);
        uint64 second;
        (state, second,) = _markHead(a, b);
        assertEq(state, 2, "still 'not this'");
        assertGt(second, first, "a statement was admitted");
        _shownNone(a);
        writer.unhide(b);
        assertEq(_state(a, b), 3, "taken back");
    }
}
