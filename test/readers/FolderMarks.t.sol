// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Action, ActionKind, Coordinate} from "../../src/interfaces/Actions.sol";
import {BasisCommit, Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";
import {Cursor, Page, PlaceCount, Selection, TopicPageInfo} from "../../src/interfaces/Readers.sol";
import {E_INDEX_CALL} from "../../src/interfaces/Errors.sol";
import {E_FILES_FINAL} from "../../src/profiles/FilesProfile.sol";

/// @notice Folder marks (docs/design/folder-marks.md) on the CURRENT release, tests only. A mark is a statement of a
///         purpose of its own: position (SUBFOLDER, parent place, child place), target the child place. The kernel
///         accepts any purpose, `FilesFinalValidator` judges none it does not name, and the index keeps every author's
///         own list for every purpose, so a mark is written, listed through a lens and hidden with no new contract.
///         This suite puts on record: the vectors (`test/vectors/folder-marks.json`) against `Keys` and `EfsTopics`;
///         a walk written and listed at every level, the root included; an earlier lens author's "not this" hiding a
///         mark and a release showing it again; the pinned bit; what the release admits that a reader must ignore (a
///         path that is not a child, a made-up parent, a role that is not the target), with the reader's check; and
///         what counts exist today (the backlink list by target, an author's entries at a place) and which do not
///         (the all-authors lists of a place).
///         The first lasting release adds laws that refuse the junk admitted here; the tests named `current_release`
///         change with it.
contract FolderMarksTest is TopicReadersBase {
    bytes32 internal constant SUBFOLDER = keccak256("efs/purpose/subfolder/1");
    bytes32 internal constant ROOT = keccak256("efs/place/root/1");
    uint16 internal constant PINNED = 1;
    uint8 internal constant TARGET_RECORD = 1;
    uint8 internal constant POLICY_MASK_HIDES = 1;

    LensReader internal lens;
    bytes32 internal a; // /a
    bytes32 internal ab; // /a/b
    bytes32 internal abc; // /a/b/c
    bytes32 internal abcd; // /a/b/c/d
    bytes32 internal zq; // /z/q, registered, no child of /a
    bytes32 internal pageB; // the word page of "b", which is the top-level place /b

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        bytes[] memory w = new bytes[](4);
        (w[0], w[1], w[2], w[3]) = (bytes("a"), bytes("b"), bytes("c"), bytes("d"));
        (Action[] memory acts, bytes[] memory bodies, bytes32 id) =
            EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), acts, bodies);
        abcd = id;
        a = EfsTopics.wordPageId(_topicTypes().word, "a");
        pageB = EfsTopics.wordPageId(_topicTypes().word, "b");
        ab = EfsTopics.childId(_topicTypes().topic, a, pageB);
        abc = EfsTopics.childId(
            _topicTypes().topic, ab, EfsTopics.wordPageId(_topicTypes().word, "c")
        );
        w = new bytes[](2);
        (w[0], w[1]) = (bytes("z"), bytes("q"));
        (acts, bodies, zq) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), acts, bodies);
    }

    // ---- writers and readers --------------------------------------------------------------------------------------

    function _mark(bytes32 parent, bytes32 child, uint16 strength)
        internal
        pure
        returns (Action memory)
    {
        return EfsFiles.bindWithStrength(SUBFOLDER, parent, child, child, 0, strength);
    }

    /// The walk on a first save at /a/b/c/d/: one mark per level, the deepest first, in one publication.
    function _walk() internal view returns (Action[] memory w) {
        w = new Action[](4);
        w[0] = _mark(abc, abcd, 0);
        w[1] = _mark(ab, abc, 0);
        w[2] = _mark(a, ab, 0);
        w[3] = _mark(ROOT, a, 0);
    }

    function _list(bytes32[] memory l, bytes32 parent) internal view returns (Page memory page) {
        Cursor memory c;
        page = lens.list(l, SUBFOLDER, parent, c, 64, POLICY_MASK_HIDES, _unbound());
        assertEq(uint8(page.q.status), uint8(Status.PRESENT), "list status");
        assertTrue(page.completeFromOrigin, "the whole list in one page");
    }

    function _resolve(bytes32[] memory l, bytes32 parent, bytes32 child)
        internal
        view
        returns (Selection memory)
    {
        Coordinate[] memory cs = new Coordinate[](1);
        cs[0] = Coordinate(SUBFOLDER, parent, child);
        (uint64 nowAt,,,) = r.hot.counts();
        (Qualified memory q, Selection[] memory s) = lens.resolveManyAt(l, cs, nowAt, _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT), "resolve status");
        return s[0];
    }

    /// The reader's check (docs/design/folder-marks.md, "What every reader checks"): `role` is a sub-folder of
    /// `parent` only when it is that place's child by id. At the root: a `topic-word/1` record. Elsewhere: a
    /// `topic/1` record whose body word 0 (its parent) is `parent`.
    function _isChild(bytes32 parent, bytes32 role) internal view returns (bool) {
        (bytes32 t, uint64 first,,,) = r.hot.recordHeader(role);
        if (first == 0) return false;
        if (parent == ROOT) return t == _topicTypes().word;
        return t == _topicTypes().topic && r.hot.bodyWord(role, 0) == parent;
    }

    function _assertRow(Page memory page, uint256 i, bytes32 child, address who, uint16 strength)
        internal
        view
    {
        assertEq(page.rows[i].role, child, "the row's role is the child place");
        assertEq(page.rows[i].selection.target, child, "the target is the role");
        assertEq(page.rows[i].selection.targetKind, TARGET_RECORD, "a record target");
        assertEq(uint8(page.rows[i].selection.status), uint8(Status.PRESENT), "shown");
        assertEq(page.rows[i].selection.principalId, _pid(who), "who decided the row");
        assertEq(page.rows[i].selection.strength, strength, "the strength");
    }

    // ---- the vectors ------------------------------------------------------------------------------------------------

    /// `test/vectors/folder-marks.json` against `Keys` and `EfsTopics`: the two constants, every sample mark's ids and
    /// keys, the walk's actions, and the number values.
    function test_vectors_match_the_libraries() public view {
        string memory json = vm.readFile("test/vectors/folder-marks.json");
        EfsTopics.Types memory tt;
        tt.word = vm.parseJsonBytes32(json, '.typeIds["topic-word/1"]');
        tt.topic = vm.parseJsonBytes32(json, '.typeIds["topic/1"]');
        assertEq(vm.parseJsonBytes32(json, ".purpose.id"), SUBFOLDER, "the purpose word");
        assertEq(vm.parseJsonBytes32(json, ".root.id"), ROOT, "the root place");
        // the root is no home (an address-shaped word) and no zero subject
        assertTrue(uint256(ROOT) >> 160 != 0, "the root place is not address-shaped");
        assertEq(vm.parseJsonUint(json, ".number.pinnedBit"), PINNED, "the pinned bit");

        string[6] memory paths = ["humanode", "humanode/projects", "a", "a/b", "a/b/c", "a/b/c/d"];
        bytes32 author = vm.parseJsonBytes32(json, ".author");
        bytes32[] memory parents = vm.parseJsonBytes32Array(json, ".flat.marks.parent");
        bytes32[] memory children = vm.parseJsonBytes32Array(json, ".flat.marks.child");
        bytes32[] memory positions = vm.parseJsonBytes32Array(json, ".flat.marks.position");
        bytes32[] memory bindings = vm.parseJsonBytes32Array(json, ".flat.marks.authorBinding");
        bytes32[] memory scopes = vm.parseJsonBytes32Array(json, ".flat.marks.authorScope");
        assertEq(parents.length, paths.length, "the sample marks");
        for (uint256 i; i < paths.length; ++i) {
            bytes[] memory w = _split(paths[i]);
            bytes32 child = EfsTopics.pathId(tt, w);
            bytes[] memory up = new bytes[](w.length - 1);
            for (uint256 j; j < up.length; ++j) {
                up[j] = w[j];
            }
            bytes32 parent = up.length == 0 ? ROOT : EfsTopics.pathId(tt, up);
            assertEq(parents[i], parent, "a mark's parent place");
            assertEq(children[i], child, "a mark's child place");
            bytes32 position = Keys.position(SUBFOLDER, parent, child);
            assertEq(positions[i], position, "a mark's position");
            assertEq(bindings[i], Keys.binding(author, position), "the author's head key");
            assertEq(scopes[i], Keys.scope(author, SUBFOLDER, parent), "the author's list key");
        }
        // the walk for /a/b/c/d/: four BINDs, the deepest first, strength 0, target = role
        for (uint256 i; i < 4; ++i) {
            string memory at = string.concat(".walk.steps[", vm.toString(i), "].action");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".kind")), ActionKind.BIND, "a BIND");
            assertEq(vm.parseJsonBytes32(json, string.concat(at, ".purpose")), SUBFOLDER, "purpose");
            assertEq(
                vm.parseJsonBytes32(json, string.concat(at, ".subject")), parents[5 - i], "subject"
            );
            assertEq(vm.parseJsonBytes32(json, string.concat(at, ".role")), children[5 - i], "role");
            assertEq(
                vm.parseJsonBytes32(json, string.concat(at, ".target")), children[5 - i], "target"
            );
            assertEq(vm.parseJsonBytes32(json, string.concat(at, ".saltOrStrength")), 0, "strength");
        }
        // the number values: the walk's 0, the pin's 1, "not this" as an UNBIND of strength 0
        assertEq(vm.parseJsonUint(json, ".number.values[0].strength"), 0, "the walk writes 0");
        assertEq(vm.parseJsonUint(json, ".number.values[1].strength"), PINNED, "a pin writes 1");
        assertEq(vm.parseJsonUint(json, ".number.values[2].kind"), ActionKind.UNBIND, "not this");
        assertEq(vm.parseJsonUint(json, ".statements[0].action.kind"), ActionKind.BIND, "pin");
        assertEq(
            vm.parseJsonBytes32(json, ".statements[0].action.saltOrStrength"),
            bytes32(uint256(PINNED)),
            "pin strength"
        );
        assertEq(
            vm.parseJsonUint(json, ".statements[2].action.kind"), ActionKind.RELEASE, "release"
        );
        assertEq(vm.parseJsonUint(json, ".statements[3].action.kind"), ActionKind.UNBIND, "hide");
        assertEq(
            vm.parseJsonBytes32(json, ".statements[3].action.target"), 0, "a mask has no target"
        );
        assertEq(vm.parseJsonBytes32(json, ".statements[4].action.subject"), ROOT, "a root mark");
    }

    /// The vectors' child-check cases: each case's ids against `EfsTopics` under the vectors' Type ids, and its verdict
    /// against the chain, where the same paths are registered under this fixture's Type ids (`setUp`) and the reader's
    /// check reads the records.
    function test_vectors_child_check() public view {
        string memory json = vm.readFile("test/vectors/folder-marks.json");
        EfsTopics.Types memory tt;
        tt.word = vm.parseJsonBytes32(json, '.typeIds["topic-word/1"]');
        tt.topic = vm.parseJsonBytes32(json, '.typeIds["topic/1"]');
        string[] memory parentPaths = vm.parseJsonStringArray(json, ".flat.childCheck.parentPath");
        string[] memory rolePaths = vm.parseJsonStringArray(json, ".flat.childCheck.rolePath");
        bytes32[] memory parents = vm.parseJsonBytes32Array(json, ".flat.childCheck.parent");
        bytes32[] memory roles = vm.parseJsonBytes32Array(json, ".flat.childCheck.role");
        bool[] memory verdicts = vm.parseJsonBoolArray(json, ".flat.childCheck.isChild");
        assertEq(parents.length, 6, "the cases");
        uint256 yes;
        for (uint256 i; i < parents.length; ++i) {
            assertEq(parents[i], _placeOf(tt, parentPaths[i]), "a case's parent place");
            assertEq(roles[i], _placeOf(tt, rolePaths[i]), "a case's role");
            assertEq(
                _isChild(
                    _placeOf(_topicTypes(), parentPaths[i]), _placeOf(_topicTypes(), rolePaths[i])
                ),
                verdicts[i],
                "a child-check case on chain"
            );
            if (verdicts[i]) ++yes;
        }
        assertEq(yes, 2, "two of the cases are children");
    }

    /// The place of a path given as words joined by '/': the root place for the empty path.
    function _placeOf(EfsTopics.Types memory tt, string memory path)
        internal
        pure
        returns (bytes32)
    {
        if (bytes(path).length == 0) return ROOT;
        return EfsTopics.pathId(tt, _split(path));
    }

    function _split(string memory path) internal pure returns (bytes[] memory w) {
        bytes memory s = bytes(path);
        uint256 n = 1;
        for (uint256 i; i < s.length; ++i) {
            if (s[i] == "/") ++n;
        }
        w = new bytes[](n);
        uint256 k;
        uint256 from;
        for (uint256 i; i <= s.length; ++i) {
            if (i == s.length || s[i] == "/") {
                bytes memory x = new bytes(i - from);
                for (uint256 j; j < x.length; ++j) {
                    x[j] = s[from + j];
                }
                w[k++] = x;
                from = i + 1;
            }
        }
    }

    // ---- written, listed, hidden ------------------------------------------------------------------------------------

    /// Bob's walk for a first save at /a/b/c/d/ is one publication of four marks. Each level lists its one sub-folder
    /// through a lens that holds Bob, the root included, and nothing through a lens that does not.
    function test_a_walk_is_written_and_listed_at_every_level() public {
        _execAs(bob, _walk(), new bytes[](4));
        bytes32[4] memory parents = [ROOT, a, ab, abc];
        bytes32[4] memory children = [a, ab, abc, abcd];
        for (uint256 i; i < 4; ++i) {
            Page memory page = _list(_lens2(alice, bob), parents[i]);
            assertEq(page.rows.length, 1, "one sub-folder at the level");
            _assertRow(page, 0, children[i], bob, 0);
            assertTrue(_isChild(parents[i], page.rows[0].role), "and it is the place's child");
            assertEq(_list(_lens1(alice), parents[i]).rows.length, 0, "nothing without Bob");
        }
    }

    /// An earlier lens author's lone "not this" hides a later author's mark for that lens only; taking it back with a
    /// RELEASE shows the mark again.
    function test_an_earlier_lens_authors_not_this_hides_a_mark() public {
        _execAs(bob, _walk(), new bytes[](4));
        _act(alice, EfsFiles.loneNegative(SUBFOLDER, abc, abcd, 0));

        assertEq(_list(_lens2(alice, bob), abc).rows.length, 0, "hidden under Alice, then Bob");
        Selection memory s = _resolve(_lens2(alice, bob), abc, abcd);
        assertEq(uint8(s.status), uint8(Status.MASKED), "Alice's not-this decides");
        assertEq(s.principalId, _pid(alice), "who hid it");
        // Bob's own readers, and a lens that puts Bob first, still see it
        assertEq(_list(_lens1(bob), abc).rows.length, 1, "Bob's own view");
        _assertRow(_list(_lens2(bob, alice), abc), 0, abcd, bob, 0);
        // the other levels are untouched
        assertEq(_list(_lens2(alice, bob), ab).rows.length, 1, "the level above");

        _act(alice, EfsFiles.release(SUBFOLDER, abc, abcd, _rev(alice, SUBFOLDER, abc, abcd)));
        _assertRow(_list(_lens2(alice, bob), abc), 0, abcd, bob, 0);
    }

    /// The pinned bit: New folder writes strength 1, the walk writes 0, and unpinning a folder that still holds the
    /// author's data is a number change back to 0. A reader shows the row whatever the strength.
    function test_the_pinned_bit() public {
        _act(carol, _mark(a, ab, PINNED));
        _assertRow(_list(_lens1(carol), a), 0, ab, carol, PINNED);
        _act(
            carol, EfsFiles.bindWithStrength(SUBFOLDER, a, ab, ab, _rev(carol, SUBFOLDER, a, ab), 0)
        );
        _assertRow(_list(_lens1(carol), a), 0, ab, carol, 0);
        // a strength with reserved bits set is admitted today; the row still shows and bit 0 is read alone
        _act(
            carol,
            EfsFiles.bindWithStrength(SUBFOLDER, a, ab, ab, _rev(carol, SUBFOLDER, a, ab), 0x8001)
        );
        Page memory page = _list(_lens1(carol), a);
        assertEq(page.rows[0].selection.strength & PINNED, PINNED, "bit 0 alone says pinned");
    }

    // ---- what the current release admits, and the reader's check ----------------------------------------------------

    /// Nothing judges a mark today. A mark that names a path which is no child, a mark at a made-up parent, a mark
    /// whose role is not its target and a lone "not this" about a pair that never existed are all admitted and
    /// listed. So every reader checks each row (child by id, target = role) and ignores what fails.
    function test_current_release_admits_marks_a_reader_must_ignore() public {
        bytes32 nowhere = keccak256("no such place");
        Action[] memory junk = new Action[](4);
        junk[0] = _mark(a, ab, 0); // a real sub-folder
        junk[1] = _mark(a, zq, 0); // registered, not a child of /a
        junk[2] = EfsFiles.bind(SUBFOLDER, a, keccak256("not a record"), zq, 0); // role is not the target
        junk[3] = _mark(nowhere, ab, 0); // the parent is no place
        _execAs(bob, junk, new bytes[](4));
        _act(bob, EfsFiles.loneNegative(SUBFOLDER, nowhere, keccak256("nothing"), 0));

        Page memory page = _list(_lens1(bob), a);
        assertEq(page.rows.length, 3, "all three statements at /a are listed");
        uint256 shown;
        for (uint256 i; i < page.rows.length; ++i) {
            bool ok = page.rows[i].selection.target == page.rows[i].role
                && page.rows[i].selection.targetKind == TARGET_RECORD
                && _isChild(a, page.rows[i].role);
            if (ok) {
                ++shown;
                assertEq(page.rows[i].role, ab, "the one real sub-folder");
            }
        }
        assertEq(shown, 1, "the reader's check leaves one row");
        assertEq(_list(_lens1(bob), nowhere).rows.length, 1, "a mark at no place is listed too");
    }

    /// The tag law does not reach a mark: a TAG at the root place is refused (no root place in the release, code 9
    /// through the index), a mark there is admitted.
    function test_current_release_has_no_root_place_for_tags() public {
        Action[] memory t = _one(EfsTopics.tag(ROOT, a, 0, 0));
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(9), uint8(0))
            )
        );
        this.execFor(bob, t);
        _act(bob, _mark(ROOT, a, PINNED));
        _assertRow(_list(_lens1(bob), ROOT), 0, a, bob, PINNED);
    }

    function execFor(address who, Action[] calldata acts) external {
        require(msg.sender == address(this));
        _execAs(who, acts, new bytes[](acts.length));
    }

    // ---- the counts that exist today --------------------------------------------------------------------------------

    /// The everyone view today: `children` lists every registered child of a place, and the backlink list by
    /// (purpose, target) counts the marks that name a child, live ones apart. It counts marks from ANY parent, junk
    /// included, and the all-authors lists of a place (`place`, `position-authors`) are not kept for marks.
    function test_the_everyone_view_today_is_children_and_a_backlink_count() public {
        _act(bob, _mark(a, ab, 0));
        _act(carol, _mark(a, ab, PINNED));
        (uint64 count, uint64 live) = _head(F_BACKLINK, SUBFOLDER, ab);
        assertEq(count, 2, "two marks name /a/b");
        assertEq(live, 2, "both stand");
        _act(carol, EfsFiles.release(SUBFOLDER, a, ab, _rev(carol, SUBFOLDER, a, ab)));
        (count, live) = _head(F_BACKLINK, SUBFOLDER, ab);
        assertEq(count, 2, "the list is append-only");
        assertEq(live, 1, "one stands now");
        // a mark from a place that is not the parent counts too: the figure is an upper bound
        _act(alice, _mark(zq, ab, 0));
        (count, live) = _head(F_BACKLINK, SUBFOLDER, ab);
        assertEq(live, 2, "junk included");

        (TopicPageInfo memory info, PlaceCount[] memory kids) =
            lookup.children(a, _unbound(), "", 0);
        assertEq(uint8(info.q.status), uint8(Status.PRESENT), "children");
        assertEq(kids.length, 1, "/a has one registered child");
        assertEq(kids[0].place, ab, "/a/b");

        // no all-authors list of a place for marks in this release
        assertEq(_place(SUBFOLDER, a).length, 0, "no place filings for marks");
        assertEq(_authors(SUBFOLDER, a, ab).length, 0, "no position authors for marks");
    }

    /// "Does this author still have anything here" is three counts, one per purpose: the author's live entries at the
    /// place for named entries, tags and marks. The cascade on delete reads them (docs/design/folder-marks.md).
    function test_an_authors_live_entries_at_a_place() public {
        _execAs(bob, _walk(), new bytes[](4));
        (Qualified memory q, Coverage c, uint64 count, uint64 live) =
            lookup.entryCount(_pid(bob), SUBFOLDER, abc, false, _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT), "count status");
        assertEq(uint8(c), uint8(Coverage.COMPLETE), "count coverage");
        assertEq(count, 1, "one mark at /a/b/c");
        assertEq(live, 1, "and it stands");
        (,, count, live) = lookup.entryCount(_pid(bob), SUBFOLDER, abcd, false, _unbound());
        assertEq(live, 0, "nothing marked inside /a/b/c/d");
        (,, count, live) = lookup.entryCount(_pid(bob), Purpose_FOLDER, abcd, false, _unbound());
        assertEq(live, 0, "no named entry there yet");
        _attach(bob, abcd, "notes.txt");
        (,, count, live) = lookup.entryCount(_pid(bob), Purpose_FOLDER, abcd, false, _unbound());
        assertEq(live, 1, "one named entry after a save");
        _act(bob, EfsFiles.release(SUBFOLDER, abc, abcd, _rev(bob, SUBFOLDER, abc, abcd)));
        (,, count, live) = lookup.entryCount(_pid(bob), SUBFOLDER, abc, false, _unbound());
        assertEq(count, 1, "the entry stays");
        assertEq(live, 0, "and no longer stands");
    }
}
