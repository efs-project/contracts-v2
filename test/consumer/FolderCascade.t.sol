// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {OnchainFoldersBase} from "./OnchainFolders.t.sol";
import {Action, ActionKind, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {E_CAS} from "../../src/interfaces/Errors.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {Cursor, ILensReader, ITopicLookupReader, Page} from "../../src/interfaces/Readers.sol";
import {Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {
    E_FOLDERS_HAS_DATA,
    E_FOLDERS_NO_PAGES,
    E_FOLDERS_NOT_A_PLACE,
    E_FOLDERS_NOT_STATED,
    E_FOLDERS_READ,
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
///           - Remove what is mine: a long list is more calls, never a revert; its reader refusals; the folder's
///             own mark last, and never while the author's data is inside;
///           - at a home or a folder made by name there is no mark to tidy: nothing, and no revert;
///           - the count's cost for a large removal.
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
        // the folder's own mark is kept on unknown too, and the caller is told the reader failed, not that the
        // folder holds data
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_READ.selector, Status.UNKNOWN));
        writer.removeOwnMark(g, MAX);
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

    function test_remove_what_is_mine_pages_the_list_and_a_long_list_is_more_calls() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        writer.save(b, "g", "data", MAX);
        writer.save(b, "h", "data", MAX);
        assertEq(writer.remove(b, "g", MAX), 0, "two files remain");
        // three entries ever stated (f, g, h), two live. Read to the end first, one entry a call: no bound of the
        // caller's is a revert, each call says whether there is more and where to go on
        Cursor memory cursor;
        Cursor memory afterFirst;
        bool more = true;
        uint256 calls;
        uint256 found;
        while (more) {
            Action[] memory part;
            (part, cursor, more) = writer.readMine(b, FOLDER, cursor, 1, 1);
            if (calls == 0) {
                assertEq(part.length, 1, "f");
                assertTrue(more, "one entry read of three");
                afterFirst = cursor;
            }
            found += part.length;
            ++calls;
        }
        assertEq(found, 2, "f and h; g, released, is read and gives nothing");
        assertGe(calls, 3);
        // sent a part at a time instead: the first call's release is admitted...
        assertEq(writer.releaseMine(b, FOLDER, 1, 1), 1, "f");
        assertTrue(writer.more());
        // ...and the cursor read before it is refused, never served from a list that moved
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_READ.selector, Status.BASIS_STALE));
        writer.readMine(b, FOLDER, afterFirst, 1, 1);
        // no pages asked for: a revert, never "more" with the same cursor
        vm.expectRevert(E_FOLDERS_NO_PAGES.selector);
        writer.readMine(b, FOLDER, cursor, 1, 0);
        // starting again with the same small bound reads the released f again and finds nothing
        assertEq(writer.releaseMine(b, FOLDER, 1, 1), 0);
        assertTrue(writer.more(), "and says the list goes on");
        // a call that reaches past what was released finds the rest
        assertEq(writer.releaseMine(b, FOLDER, 2, 4), 1, "h");
        assertFalse(writer.more());
        (bool known, uint256 live) = writer.liveAt(b);
        assertTrue(known);
        assertEq(live, 0);
        assertEq(_entryState(b, "f"), 3);
        assertEq(_entryState(b, "h"), 3);
        assertEq(writer.releaseMine(b, FOLDER, 2, 4), 0, "run again: nothing");
        assertFalse(writer.more());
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

    /// The folder's own mark is never released over the author's data. /a/b holds the file f and the marked
    /// sub-folder c (with a file in it). Removing f and b's own mark in one publication would leave c's mark in a
    /// folder that no longer shows: refused, by name. With c emptied and gone, the same publication goes through.
    function test_the_folders_own_mark_stays_while_the_authors_data_is_inside() public {
        (bytes32 a, bytes32 b) = _fileAt("a", "b");
        (bytes32 c,,) = writer.newFolder(b, _w("c"), MAX);
        writer.save(c, "x", "data", MAX);
        bytes memory hasData = abi.encodeWithSelector(E_FOLDERS_HAS_DATA.selector, b);
        // nothing else in the publication: f and c's mark are data
        vm.expectRevert(hasData);
        writer.removeOwnMark(b, MAX);
        // the publication removes f: c's mark is still data at b
        vm.expectRevert(hasData);
        writer.removeWithMark(b, "f", MAX);
        _shownOne(Place.ROOT, a, false);
        // a full folder goes out of sight with Hide, and comes back whole
        writer.hide(b);
        writer.unhide(b);
        assertEq(_state(a, b), 3, "unhide is a release: the walk marks it again");
        assertEq(writer.walk(b, MAX), 1);
        // empty c and let it go; b still holds f
        assertEq(writer.remove(c, "x", MAX), 0, "c is pinned");
        (bool released, uint256 sent) = writer.unpin(c, MAX);
        assertTrue(released);
        assertEq(sent, 1, "b holds f: the cascade stops");
        vm.expectRevert(hasData);
        writer.removeOwnMark(b, MAX);
        // f and the folder's own mark in one publication: the removal is counted, the cascade follows
        assertEq(writer.removeWithMark(b, "f", MAX), 3, "f, /a/b, /a");
        assertEq(writer.next(), bytes32(0));
        assertEq(_entryState(b, "f"), 3);
        _shownNone(Place.ROOT);
    }

    /// Unpin in a publication that also removes a file: "does the folder still hold data" is answered for after
    /// the removal.
    function test_unpin_counts_the_publications_other_actions() public {
        (bytes32 p, bytes32 q) = _fileAt("p", "q");
        writer.save(q, "g", "data", MAX);
        writer.newFolder(p, _w("q"), MAX); // pinned again
        (,, uint16 strength) = _markHead(p, q);
        assertEq(strength, 1);
        // f goes, g stays: a change of number, the folder shows
        (bool released, uint256 sent) = writer.removeAndUnpin(q, "f", MAX);
        assertFalse(released);
        assertEq(sent, 2, "the removal and the change of number");
        (,, strength) = _markHead(p, q);
        assertEq(strength, 0);
        _shownOne(p, q, false);
        // pinned once more; the last file goes in the same publication as the unpin: the mark is released, not kept
        // for a file the publication itself removes
        writer.newFolder(p, _w("q"), MAX);
        (released, sent) = writer.removeAndUnpin(q, "g", MAX);
        assertTrue(released);
        assertEq(sent, 3, "g, /p/q, /p");
        assertEq(writer.next(), bytes32(0));
        _shownNone(Place.ROOT);
    }

    /// `others` must not state the very mark an unpin is about: the two statements expect one revision, and the
    /// kernel refuses the publication whole.
    function test_a_publication_that_states_the_unpinned_mark_itself_is_refused_by_the_kernel()
        public
    {
        (bytes32 n,,) = writer.newFolder(Place.ROOT, _w("m", "n"), MAX);
        bytes32 m = _page("m");
        (, uint64 revision,) = _markHead(m, n);
        Action[] memory others = _acts(EfsTopics.mark(m, n, revision, 3));
        Action[] memory plan = writer.planUnpin(n, others, MAX);
        assertGe(plan.length, 1);
        assertEq(
            plan[0].expectedRevision,
            revision,
            "the head's revision on the chain, as the other statement"
        );
        Action[] memory all = new Action[](1 + plan.length);
        all[0] = others[0];
        for (uint256 i; i < plan.length; ++i) {
            all[i + 1] = plan[i];
        }
        vm.expectRevert(
            abi.encodeWithSelector(
                E_CAS.selector,
                Keys.binding(writerId, Keys.position(Purpose.CHILD_MARK, m, n)),
                revision,
                revision + 1
            )
        );
        writer.say(all);
        _shownOne(m, n, true);
    }

    // ---- a home, a folder made by name ----------------------------------------------------------------------------

    /// "Remove, then cascade" is one sequence a writer runs at any place. At its home, and in a folder made by name,
    /// there is no mark to tidy: the cascade returns nothing and `next` 0. The parent of such a place is still a
    /// question with no answer.
    function test_the_cascade_at_a_home_or_a_made_folder_releases_nothing() public {
        bytes32 home = bytes32(uint256(uint160(address(writer))));
        writer.saveAt(home, "f", "data");
        assertEq(writer.remove(home, "f", MAX), 0, "the last entry at the home");
        assertEq(writer.next(), bytes32(0));
        assertEq(_entryState(home, "f"), 3);
        bytes32 d = writer.makeFolder(home, "d");
        writer.saveAt(d, "g", "data");
        assertEq(writer.remove(d, "g", MAX), 0, "the last entry in a folder made by name");
        assertEq(writer.next(), bytes32(0));
        assertEq(_entryState(d, "g"), 3);
        // on its own, with a bound of none, and for a place that is nothing at all
        (Action[] memory releases, bytes32 next) = writer.planCascade(home, new Action[](0), 0);
        assertEq(releases.length, 0);
        assertEq(next, bytes32(0), "not a place a later step starts from");
        assertEq(writer.sweep(d, MAX), 0);
        (releases, next) = writer.planCascade(keccak256("nowhere"), new Action[](0), MAX);
        assertEq(releases.length, 0);
        assertEq(next, bytes32(0));
        // a file's record is no place either: the same answer, which is why it proves nothing about the id
        writer.saveAt(home, "h", "data");
        (,, bytes32 file) = EfsRead.ownEntry(_realm(), writerId, home, "h");
        (releases, next) = writer.planCascade(file, new Action[](0), MAX);
        assertEq(releases.length, 0);
        assertEq(next, bytes32(0));
        // the functions that are about a place's own mark still refuse
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_NOT_A_PLACE.selector, d));
        writer.unpin(d, MAX);
        vm.expectRevert(abi.encodeWithSelector(E_FOLDERS_NOT_A_PLACE.selector, home));
        writer.removeOwnMark(home, MAX);
    }

    // ---- the count's cost ------------------------------------------------------------------------------------------

    /// The dearest publication the kernel admits for a cascade of eight levels: 56 names leave one place eight
    /// levels down, with the cascade's 8 releases (64 actions, the kernel's ceiling on a publication). The count
    /// reads each position's head once and finds an earlier action at the same position in one step, so its cost
    /// grows with the actions and not with their square: 256 actions (more than a publication holds) cost under four
    /// times what 56 do.
    function test_the_count_stays_a_small_share_of_a_large_removal() public {
        (bytes32 deep, Action[] memory others) = _full("c", 56);
        uint256 before = gasleft();
        (Action[] memory releases, bytes32 next) = writer.planCascade(deep, others, MAX);
        uint256 used = before - gasleft();
        assertEq(releases.length, 8, "every level");
        assertEq(next, bytes32(0));
        emit log_named_uint("cascade over 56 removals, 8 levels (gas)", used);
        before = gasleft();
        writer.hasData(deep, others);
        emit log_named_uint("  the count at the place itself (gas)", before - gasleft());
        before = gasleft();
        writer.hasData(deep, new Action[](0));
        emit log_named_uint("  the three counts of one level, no actions (gas)", before - gasleft());
        assertLt(used, CASCADE_CEILING, "the cascade's own cost for the largest publication");
        // one name fewer leaves data: the whole count again, and nothing released
        Action[] memory fewer = new Action[](55);
        for (uint256 i; i < 55; ++i) {
            fewer[i] = others[i];
        }
        (Action[] memory none,) = writer.planCascade(deep, fewer, MAX);
        assertEq(none.length, 0);
        // the publication itself
        Action[] memory all = new Action[](64);
        for (uint256 i; i < 64; ++i) {
            all[i] = i < 56 ? others[i] : releases[i - 56];
        }
        before = gasleft();
        writer.say(all);
        uint256 sent = before - gasleft();
        emit log_named_uint("the publication: 56 removals and 8 releases (gas)", sent);
        assertLt(used * 4, sent, "under a quarter of the publication it plans");
        _shownNone(Place.ROOT);

        // growth: 256 actions at one place
        (bytes32 wide, Action[] memory many) = _full("w", 256);
        before = gasleft();
        (releases,) = writer.planCascade(wide, many, MAX);
        uint256 usedMany = before - gasleft();
        assertEq(releases.length, 8);
        emit log_named_uint("cascade over 256 removals, 8 levels (gas)", usedMany);
        assertLt(usedMany, used * 4, "with the square it was nine times");
    }

    /// Measured on prague: 2,192,673 (the same call was 3,320,536 when every counted action looked back through
    /// all the earlier ones). Of it about 1,410,000 is the three counts read at each of the eight levels.
    uint256 internal constant CASCADE_CEILING = 2_600_000;

    /// A place eight levels down (words `prefix`1 to `prefix`8) holding `names` files of the writer's, not pinned,
    /// and the removal of every one of them.
    function _full(string memory prefix, uint256 names)
        internal
        returns (bytes32 deep, Action[] memory others)
    {
        bytes[] memory w = new bytes[](8);
        for (uint256 i; i < 8; ++i) {
            w[i] = abi.encodePacked(prefix, vm.toString(i + 1));
        }
        (deep,,) = writer.newFolder(Place.ROOT, w, MAX);
        others = new Action[](names);
        for (uint256 i; i < names; ++i) {
            bytes memory name = abi.encodePacked("n", vm.toString(i));
            writer.save(deep, name, "data", MAX);
            (, uint64 revision,) = EfsRead.ownEntry(_realm(), writerId, deep, name);
            others[i] = EfsFiles.release(FOLDER, deep, keccak256(name), revision);
        }
        (bool released,) = writer.unpin(deep, MAX);
        assertFalse(released, "files inside");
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
