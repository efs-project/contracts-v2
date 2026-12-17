// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {
    Action,
    ActionKind,
    Coordinate,
    Native,
    Place,
    Purpose
} from "../../src/interfaces/Actions.sol";
import {BasisCommit, Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";
import {
    AuthorRow,
    Cursor,
    ITopicEveryoneReader,
    Page,
    PlaceCount,
    PlaceRow,
    Selection,
    TopicPageInfo
} from "../../src/interfaces/Readers.sol";
import {E_CAS, E_INDEX_CALL, E_NOT_LIVE, E_TARGET_MISSING} from "../../src/interfaces/Errors.sol";
import {ILedgerCommitments} from "../../src/interfaces/ILedgerCommitments.sol";
import {Head} from "../../src/interfaces/Views.sol";
import {E_FILES_FINAL} from "../../src/profiles/FilesProfile.sol";

/// @notice Folder marks (docs/design/folder-marks.md). A mark is a statement of a purpose of its own: position
///         (CHILD_MARK, parent place, child place), target the child place. `FilesFinalValidator` admits only a child
///         in its own parent (codes 17, 18, 19), and the index keeps every author's own list for every purpose, so a
///         mark is written, listed through a lens and hidden like any statement. This suite puts on record:
///         - the vectors (`test/vectors/folder-marks.json`) against `Keys` and `EfsTopics`;
///         - a walk written and listed at every level, the root (`/`) included; an earlier lens author's "not this"
///           hiding a mark and a release showing it again; the pinned bit;
///         - the walk's read: the author's raw heads. A released level is re-marked expecting its real revision, and
///           the same BIND expecting revision 0 (what a lens read would give) is refused `E_CAS`; the author's own
///           "not this" is left alone and undone only by the author's BIND;
///         - the laws through the real kernel: a path that is no child, a made-up parent, a home as parent and a
///           role that is not the target are refused, a new path and its marks fit one publication (the path first),
///           and later statements on a mark are not judged; the root takes a named file and a setting and no tag;
///         - the counts (the backlink list by target, an author's live entries at a place for named entries, tags
///           and marks, which a "not this" does not raise) and everyone's marks at a place (the `place` and
///           `position-authors` lists, kept as for named entries);
///         - cost: each mark statement against the same statement at PROPERTY, a purpose nothing judges.
///         The same laws over a history they never judged: `test/integration/MarkLawsFromHistory.t.sol`.
contract FolderMarksTest is TopicReadersBase {
    bytes32 internal constant CHILD_MARK = Purpose.CHILD_MARK;
    bytes32 internal constant ROOT = Place.ROOT;
    uint16 internal constant PINNED = EfsTopics.PINNED;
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
        return EfsFiles.bindWithStrength(CHILD_MARK, parent, child, child, 0, strength);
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
        page = lens.list(l, CHILD_MARK, parent, c, 64, POLICY_MASK_HIDES, _unbound());
        assertEq(uint8(page.q.status), uint8(Status.PRESENT), "list status");
        assertTrue(page.completeFromOrigin, "the whole list in one page");
    }

    function _resolve(bytes32[] memory l, bytes32 parent, bytes32 child)
        internal
        view
        returns (Selection memory)
    {
        Coordinate[] memory cs = new Coordinate[](1);
        cs[0] = Coordinate(CHILD_MARK, parent, child);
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
        assertEq(vm.parseJsonBytes32(json, ".purpose.id"), CHILD_MARK, "the purpose word");
        assertEq(vm.parseJsonBytes32(json, ".root.id"), ROOT, "the root");
        // the root is no home (an address-shaped word) and no zero subject
        assertTrue(uint256(ROOT) >> 160 != 0, "the root is not address-shaped");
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
            bytes32 position = Keys.position(CHILD_MARK, parent, child);
            assertEq(positions[i], position, "a mark's position");
            assertEq(bindings[i], Keys.binding(author, position), "the author's head key");
            assertEq(scopes[i], Keys.scope(author, CHILD_MARK, parent), "the author's list key");
        }
        // the walk for /a/b/c/d/: four BINDs, the deepest first, strength 0, target = role
        for (uint256 i; i < 4; ++i) {
            string memory at = string.concat(".walk.steps[", vm.toString(i), "].action");
            assertEq(vm.parseJsonUint(json, string.concat(at, ".kind")), ActionKind.BIND, "a BIND");
            assertEq(
                vm.parseJsonBytes32(json, string.concat(at, ".purpose")), CHILD_MARK, "purpose"
            );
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

    /// The place of a path given as words joined by '/': the root for the empty path.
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
        _act(alice, EfsFiles.loneNegative(CHILD_MARK, abc, abcd, 0));

        assertEq(_list(_lens2(alice, bob), abc).rows.length, 0, "hidden under Alice, then Bob");
        Selection memory s = _resolve(_lens2(alice, bob), abc, abcd);
        assertEq(uint8(s.status), uint8(Status.MASKED), "Alice's not-this decides");
        assertEq(s.principalId, _pid(alice), "who hid it");
        // Bob's own readers, and a lens that puts Bob first, still see it
        assertEq(_list(_lens1(bob), abc).rows.length, 1, "Bob's own view");
        _assertRow(_list(_lens2(bob, alice), abc), 0, abcd, bob, 0);
        // the other levels are untouched
        assertEq(_list(_lens2(alice, bob), ab).rows.length, 1, "the level above");

        _act(alice, EfsFiles.release(CHILD_MARK, abc, abcd, _rev(alice, CHILD_MARK, abc, abcd)));
        _assertRow(_list(_lens2(alice, bob), abc), 0, abcd, bob, 0);
    }

    /// The pinned bit: New folder writes strength 1, the walk writes 0, and unpinning a folder that still holds the
    /// author's data is a number change back to 0. A reader shows the row whatever the strength.
    function test_the_pinned_bit() public {
        _act(carol, _mark(a, ab, PINNED));
        _assertRow(_list(_lens1(carol), a), 0, ab, carol, PINNED);
        _act(
            carol,
            EfsFiles.bindWithStrength(CHILD_MARK, a, ab, ab, _rev(carol, CHILD_MARK, a, ab), 0)
        );
        _assertRow(_list(_lens1(carol), a), 0, ab, carol, 0);
        // a strength with reserved bits set is admitted today; the row still shows and bit 0 is read alone
        _act(
            carol,
            EfsFiles.bindWithStrength(CHILD_MARK, a, ab, ab, _rev(carol, CHILD_MARK, a, ab), 0x8001)
        );
        Page memory page = _list(_lens1(carol), a);
        assertEq(page.rows[0].selection.strength & PINNED, PINNED, "bit 0 alone says pinned");
    }

    // ---- the laws (codes 17, 18, 19), through the real kernel ---------------------------------------------------------

    function _refused(address who, Action memory x, uint8 code) internal {
        Action[] memory acts = _one(x);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, code, uint8(0))
            )
        );
        this.execFor(who, acts);
    }

    /// A mark can only say "this child shows in its own parent". A path that is no child, a made-up parent, a role
    /// that is not the target and a first "not this" about a pair that is no parent and child are refused, and
    /// nothing of the publication is admitted. So a reader's list holds only real children; the reader's own check
    /// (child by id, target = role) stays, for a Realm without this validator.
    function test_a_mark_that_names_no_child_is_refused() public {
        bytes32 nowhere = keccak256("no such place");
        _refused(bob, _mark(a, zq, 0), 18); // registered, not a child of /a
        _refused(bob, _mark(a, abc, 0), 18); // a grandchild
        _refused(bob, _mark(ROOT, ab, 0), 18); // not a top-level place
        _refused(bob, _mark(a, a, 0), 18); // itself
        _refused(bob, _mark(nowhere, ab, 0), 17); // the parent is no place
        _refused(bob, _mark(_pid(bob), ab, 0), 17); // a home has no marks
        _refused(bob, EfsFiles.bind(CHILD_MARK, a, ab, zq, 0), 19); // role is not the target
        _refused(bob, EfsFiles.loneNegative(CHILD_MARK, a, zq, 0), 18);
        _refused(bob, EfsFiles.loneNegative(CHILD_MARK, nowhere, keccak256("nothing"), 0), 17);
        assertEq(_list(_lens1(bob), a).rows.length, 0, "nothing was admitted");

        // one bad leaf refuses the whole publication, and the code names the leaf
        Action[] memory two = new Action[](2);
        two[0] = _mark(a, ab, 0);
        two[1] = _mark(a, zq, 0);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(18), uint8(1))
            )
        );
        this.execFor(bob, two);

        // the real ones are admitted: under the root, under a top-level place, under a path
        Action[] memory ok = new Action[](3);
        ok[0] = _mark(ROOT, a, PINNED);
        ok[1] = _mark(a, ab, 0);
        ok[2] = _mark(ab, abc, 0);
        _execAs(bob, ok, new bytes[](3));
        Page memory page = _list(_lens1(bob), a);
        assertEq(page.rows.length, 1, "one row at /a");
        assertTrue(
            page.rows[0].selection.target == page.rows[0].role
                && page.rows[0].selection.targetKind == TARGET_RECORD
                && _isChild(a, page.rows[0].role),
            "and it passes the reader's check"
        );
    }

    /// The child must be registered strictly before the mark, in an earlier publication or an earlier action of the
    /// same one: a new path and its marks are one publication, the path first. For a yes the kernel already says so
    /// (a BIND's target must exist, `E_TARGET_MISSING`); for a first "not this", which has no target, law 18 does.
    function test_a_new_path_and_its_marks_in_one_publication() public {
        bytes[] memory w = new bytes[](2);
        (w[0], w[1]) = (bytes("new"), bytes("deep"));
        (Action[] memory reg, bytes[] memory regBodies, bytes32 deep) =
            EfsTopics.registerPath(_topicTypes(), w);
        bytes32 top = EfsTopics.wordPageId(_topicTypes().word, "new");
        uint256 n = reg.length;
        // marks first: the children are not registered yet
        Action[] memory acts = new Action[](n + 2);
        bytes[] memory bodies = new bytes[](n + 2);
        acts[0] = _mark(ROOT, top, 0);
        acts[1] = _mark(top, deep, 0);
        for (uint256 i; i < n; ++i) {
            (acts[2 + i], bodies[2 + i]) = (reg[i], regBodies[i]);
        }
        vm.expectRevert(abi.encodeWithSelector(E_TARGET_MISSING.selector, uint8(0), top));
        this.execWith(bob, acts, bodies);
        // a "not this" first: no target for the kernel to miss, so the law refuses it
        acts[0] = EfsTopics.denyMark(ROOT, top, 0, 0);
        acts[1] = EfsTopics.denyMark(top, deep, 0, 0);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_INDEX_CALL.selector,
                abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(18), uint8(0))
            )
        );
        this.execWith(bob, acts, bodies);
        // the path first, then its marks
        for (uint256 i; i < n; ++i) {
            (acts[i], bodies[i]) = (reg[i], regBodies[i]);
        }
        delete bodies[n];
        delete bodies[n + 1];
        acts[n] = _mark(top, deep, 0);
        acts[n + 1] = _mark(ROOT, top, 0);
        _execAs(bob, acts, bodies);
        _assertRow(_list(_lens1(bob), top), 0, deep, bob, 0);
        _assertRow(_list(_lens1(bob), ROOT), 0, top, bob, 0);
    }

    /// An author can always hide, change or take back a mark of theirs: the laws judge a first statement and a
    /// BIND's target, nothing else. And the number is never judged: reserved bits are admitted.
    function test_later_statements_on_a_mark_are_not_judged() public {
        _act(bob, _mark(a, ab, 0));
        _act(
            bob,
            EfsFiles.bindWithStrength(CHILD_MARK, a, ab, ab, _rev(bob, CHILD_MARK, a, ab), 0x8001)
        );
        _act(bob, EfsFiles.unbind(CHILD_MARK, a, ab, _rev(bob, CHILD_MARK, a, ab)));
        _act(bob, EfsFiles.release(CHILD_MARK, a, ab, _rev(bob, CHILD_MARK, a, ab)));
        _act(bob, _markAt(a, ab, PINNED, _rev(bob, CHILD_MARK, a, ab)));
        _assertRow(_list(_lens1(bob), a), 0, ab, bob, PINNED);
        // a re-bind to another target is still refused: code 19 is on every BIND
        _refused(bob, EfsFiles.bind(CHILD_MARK, a, ab, zq, _rev(bob, CHILD_MARK, a, ab)), 19);
    }

    function _markAt(bytes32 parent, bytes32 child, uint16 strength, uint64 expected)
        internal
        pure
        returns (Action memory)
    {
        return EfsTopics.mark(parent, child, expected, strength);
    }

    /// The root is no topic: a tag there is refused (code 9). A mark, a setting and a named entry are admitted.
    function test_the_root_takes_no_tag() public {
        _refused(bob, EfsTopics.tag(ROOT, a, 0, 0), 9);
        _act(bob, _mark(ROOT, a, PINNED));
        _assertRow(_list(_lens1(bob), ROOT), 0, a, bob, PINNED);
        _act(bob, EfsTopics.property(ROOT, EfsTopics.propertyKey("sort"), a, 0));
    }

    function execFor(address who, Action[] calldata acts) external {
        require(msg.sender == address(this));
        _execAs(who, acts, new bytes[](acts.length));
    }

    // ---- the counts that exist today --------------------------------------------------------------------------------

    /// `children` lists every registered child of a place, and the backlink list by (purpose, target) counts the
    /// marks that name a child, live ones apart. With the mark laws only a child's own parent can hold a mark that
    /// names it, so the live figure is exact: it is the number of authors who mark the child now, the same as the
    /// `live` of the child's `position-authors` head. The two `count`s are different figures: a backlink entry is
    /// appended at every bind that names the child (a restore appends another), `position-authors` once per author.
    function test_the_everyone_view_today_is_children_and_a_backlink_count() public {
        _act(bob, _mark(a, ab, 0));
        _act(carol, _mark(a, ab, PINNED));
        (uint64 count, uint64 live) = _head(F_BACKLINK, CHILD_MARK, ab);
        assertEq(count, 2, "two marks name /a/b");
        assertEq(live, 2, "both stand");
        _act(carol, EfsFiles.release(CHILD_MARK, a, ab, _rev(carol, CHILD_MARK, a, ab)));
        (count, live) = _head(F_BACKLINK, CHILD_MARK, ab);
        assertEq(count, 2, "the list is append-only");
        assertEq(live, 1, "one stands now");
        // a mark from a place that is not the parent is refused, so nothing else can raise the count
        _refused(alice, _mark(zq, ab, 0), 18);
        (count, live) = _head(F_BACKLINK, CHILD_MARK, ab);
        assertEq(live, 1, "only the parent's marks count");

        (TopicPageInfo memory info, PlaceCount[] memory kids) =
            lookup.children(a, _unbound(), "", 0);
        assertEq(uint8(info.q.status), uint8(Status.PRESENT), "children");
        assertEq(kids.length, 1, "/a has one registered child");
        assertEq(kids[0].place, ab, "/a/b");
    }

    /// Everyone's marks at a place, kept as for named entries: `place` (key (CHILD_MARK, parent)) lists the marks at
    /// the parent, every child once and again for each later author's first yes; `position-authors` lists everyone
    /// who marked or refused one child. Each author files once per child, whatever they say later. No roll-up above
    /// the parent and no `role-places` list.
    function test_everyones_marks_at_a_place() public {
        _act(bob, _mark(a, ab, 0)); // the child's first statement: a counted filing
        _act(carol, _mark(a, ab, PINNED)); // a later author's first yes: filed, not counted as a new child
        _act(alice, EfsFiles.loneNegative(CHILD_MARK, a, ab, 0)); // a later author's first no: no filing
        (uint64 count, uint64 live) = _head(F_PLACE, CHILD_MARK, a);
        assertEq(count, 2, "two filings at /a");
        assertEq(live, 1, "one child");
        (count, live) = _head(F_POSITION_AUTHORS, 0, Keys.position(CHILD_MARK, a, ab));
        assertEq(count, 3, "three authors said something about /a/b");
        assertEq(live, 2, "two say yes");

        // later statements move the yes-count and file nothing
        _act(carol, EfsFiles.release(CHILD_MARK, a, ab, _rev(carol, CHILD_MARK, a, ab)));
        _act(bob, EfsFiles.unbind(CHILD_MARK, a, ab, _rev(bob, CHILD_MARK, a, ab)));
        _act(alice, _markAt(a, ab, 0, _rev(alice, CHILD_MARK, a, ab)));
        (count, live) = _head(F_PLACE, CHILD_MARK, a);
        assertEq(count, 2, "no new filing");
        (count, live) = _head(F_POSITION_AUTHORS, 0, Keys.position(CHILD_MARK, a, ab));
        assertEq(count, 3, "the same three authors");
        assertEq(live, 1, "alice alone says yes now");

        // a first "not this" about a child nobody marked is a filing: the child was stated at the place
        _act(bob, EfsFiles.loneNegative(CHILD_MARK, ab, abc, 0));
        (count, live) = _head(F_PLACE, CHILD_MARK, ab);
        assertEq(count, 1, "filed");
        assertEq(live, 1, "one child stated at /a/b");
        (count, live) = _head(F_POSITION_AUTHORS, 0, Keys.position(CHILD_MARK, ab, abc));
        assertEq(count, 1);
        assertEq(live, 0, "nobody says yes");

        // the root: everyone's top-level marks are one list, which no read gave before
        _act(bob, _mark(ROOT, a, 0));
        _act(carol, _mark(ROOT, EfsTopics.wordPageId(_topicTypes().word, "z"), PINNED));
        (count, live) = _head(F_PLACE, CHILD_MARK, ROOT);
        assertEq(count, 2, "two top-level places marked");
        assertEq(live, 2);

        // nothing above the parent, nothing by role
        assertEq(_placeBelow(a).length, 0, "no roll-up");
        assertEq(_rolePlaces(CHILD_MARK, ab).length, 0, "no role-places list for marks");
        // and the lists of other purposes at the same place are untouched
        assertEq(_place(Purpose.FOLDER, a).length, 0);
        assertEq(_place(Purpose.TAG, a).length, 0);
    }

    // ---- every transition of a mark's head, one at a time ------------------------------------------------------------

    /// The three lists every author's marks are found through, for the mark of `child` at `parent`:
    /// `position-authors` (authors who ever stated anything there, authors who say yes now), `place` at the parent
    /// (filings, distinct children ever stated) and the backlink by the child (binds that named it, those that
    /// stand).
    function _figures(bytes32 parent, bytes32 child) internal view returns (uint64[6] memory f) {
        (f[0], f[1]) = _head(F_POSITION_AUTHORS, 0, Keys.position(CHILD_MARK, parent, child));
        (f[2], f[3]) = _head(F_PLACE, CHILD_MARK, parent);
        (f[4], f[5]) = _head(F_BACKLINK, CHILD_MARK, child);
    }

    function _assertFigures(uint64[6] memory got, uint64[6] memory want, string memory what)
        internal
        pure
    {
        assertEq(got[0], want[0], string.concat(what, ": position-authors count"));
        assertEq(got[1], want[1], string.concat(what, ": position-authors live"));
        assertEq(got[2], want[2], string.concat(what, ": place count"));
        assertEq(got[3], want[3], string.concat(what, ": place live"));
        assertEq(got[4], want[4], string.concat(what, ": backlink count"));
        assertEq(got[5], want[5], string.concat(what, ": backlink live"));
    }

    /// Bob's head at (/a, /a/b) brought to one of five starts: 0 UNSET, 1 BOUND, 2 MASKED (a mark, then hidden),
    /// 3 RELEASED (a mark, then taken back), 4 MASKED by a first "not this" (never bound).
    function _start(uint256 state) internal {
        if (state == 0) return;
        if (state == 4) {
            _act(bob, EfsTopics.denyMark(a, ab, 0, 0));
            return;
        }
        _act(bob, _mark(a, ab, 0));
        if (state == 2) _act(bob, EfsTopics.denyMark(a, ab, _rev(bob, CHILD_MARK, a, ab), 0));
        if (state == 3) _act(bob, EfsTopics.releaseMark(a, ab, _rev(bob, CHILD_MARK, a, ab)));
    }

    /// One action on bob's head under its current revision: 0 BIND (with another number: from BOUND a number-only
    /// re-bind, since law 19 fixes a mark's target), 1 UNBIND ("not this", with another number), 2 RELEASE.
    function _move(uint256 action) internal view returns (Action memory) {
        uint64 rev = _rev(bob, CHILD_MARK, a, ab);
        if (action == 0) return EfsTopics.mark(a, ab, rev, PINNED);
        if (action == 1) return EfsTopics.denyMark(a, ab, rev, 3);
        return EfsTopics.releaseMark(a, ab, rev);
    }

    /// Each of the twelve (state, action) pairs of a head, applied alone to a mark, with the three all-authors lists
    /// read after it: four states (UNSET, BOUND, MASKED, RELEASED) by three actions (BIND, UNBIND, RELEASE). Two of
    /// the twelve are refused by the kernel (RELEASE from UNSET and from RELEASED) and move nothing. A head MASKED
    /// by a first "not this" is three more rows, because it was never bound and so has no backlink entry.
    ///   - `position-authors`: one entry per author, at the first statement of either sign; its live figure is the
    ///     authors BOUND now, and only a head entering or leaving BOUND moves it.
    ///   - `place`: one filing for the fresh position, of either sign; no later statement of this author files
    ///     again.
    ///   - backlink: one entry per BIND that names the child, except a re-bind that keeps the target; live while
    ///     that bind stands. A restore appends another entry.
    function test_each_transition_of_a_marks_head_moves_the_lists_exactly() public {
        // [state][action] -> the six figures after it; REFUSED marks the two pairs the kernel refuses
        uint64[6] memory none = [uint64(0), 0, 0, 0, 0, 0];
        uint64[6] memory yes = [uint64(1), 1, 1, 1, 1, 1]; // bound, by a first bind or a number-only re-bind
        uint64[6] memory no = [uint64(1), 0, 1, 1, 1, 0]; // was bound, now masked or released
        uint64[6] memory again = [uint64(1), 1, 1, 1, 2, 1]; // restored: a second backlink entry, one live
        uint64[6] memory neverBound = [uint64(1), 0, 1, 1, 0, 0]; // a first "not this" and whatever follows but a bind

        uint64[6][3][5] memory want;
        want[0] = [yes, neverBound, none]; // UNSET: first bind, first mask, RELEASE refused
        want[1] = [yes, no, no]; // BOUND: number-only re-bind, mask, release
        want[2] = [again, no, no]; // MASKED: restore, mask from masked, release from masked
        want[3] = [again, no, no]; // RELEASED: restore from released, mask from released, RELEASE refused
        want[4] = [yes, neverBound, neverBound]; // MASKED by a first no: its first bind is a restore
        uint64[6][5] memory before = [none, yes, no, no, neverBound];
        string[5] memory states = ["UNSET", "BOUND", "MASKED", "RELEASED", "MASKED by a first no"];
        string[3] memory actions = [" + BIND", " + UNBIND", " + RELEASE"];

        bytes32 key = Keys.binding(_pid(bob), Keys.position(CHILD_MARK, a, ab));
        uint256 clean = vm.snapshotState();
        for (uint256 s; s < 5; ++s) {
            for (uint256 x; x < 3; ++x) {
                string memory what = string.concat(states[s], actions[x]);
                _start(s);
                _assertFigures(_figures(a, ab), before[s], string.concat(what, ", before"));
                Action[] memory acts = _one(_move(x));
                if (x == 2 && (s == 0 || s == 3)) {
                    vm.expectRevert(
                        abi.encodeWithSelector(
                            E_NOT_LIVE.selector, uint8(0), key, uint8(s == 0 ? 0 : 3)
                        )
                    );
                    this.execFor(bob, acts);
                    _assertFigures(_figures(a, ab), before[s], string.concat(what, ", refused"));
                } else {
                    this.execFor(bob, acts);
                    _assertFigures(_figures(a, ab), want[s][x], what);
                    (uint8 state,,,,,,,) = r.hot.head(key);
                    assertEq(state, x == 0 ? 1 : x == 1 ? 2 : 3, string.concat(what, ": the head"));
                }
                assertTrue(vm.revertToState(clean), "back to the clean Realm");
            }
        }
    }

    /// The same at a position another author already stated (alice's mark stands at /a/b): a later author's first
    /// yes is filed at the place without counting a new child, a later author's first no files nothing, and every
    /// later statement moves the yes-count alone.
    function test_a_second_authors_transitions_at_a_stated_position() public {
        _act(alice, _mark(a, ab, 0));
        _assertFigures(_figures(a, ab), [uint64(1), 1, 1, 1, 1, 1], "alice alone");
        uint256 stated = vm.snapshotState();

        _act(bob, _mark(a, ab, 0)); // a first yes
        _assertFigures(_figures(a, ab), [uint64(2), 2, 2, 1, 2, 2], "first yes");
        _act(bob, _move(0)); // number only
        _assertFigures(_figures(a, ab), [uint64(2), 2, 2, 1, 2, 2], "number-only re-bind");
        _act(bob, _move(1)); // mask from BOUND
        _assertFigures(_figures(a, ab), [uint64(2), 1, 2, 1, 2, 1], "mask");
        _act(bob, _move(1)); // mask from MASKED
        _assertFigures(_figures(a, ab), [uint64(2), 1, 2, 1, 2, 1], "mask from masked");
        _act(bob, _move(2)); // release from MASKED
        _assertFigures(_figures(a, ab), [uint64(2), 1, 2, 1, 2, 1], "release from masked");
        _act(bob, _move(1)); // mask from RELEASED
        _assertFigures(_figures(a, ab), [uint64(2), 1, 2, 1, 2, 1], "mask from released");
        _act(bob, _move(2));
        _act(bob, _move(0)); // restore from RELEASED
        _assertFigures(_figures(a, ab), [uint64(2), 2, 2, 1, 3, 2], "restore from released");
        _act(bob, _move(2)); // release from BOUND
        _assertFigures(_figures(a, ab), [uint64(2), 1, 2, 1, 3, 1], "release");

        assertTrue(vm.revertToState(stated));
        _act(bob, EfsTopics.denyMark(a, ab, 0, 0)); // a first no at a stated position
        _assertFigures(
            _figures(a, ab), [uint64(2), 1, 1, 1, 1, 1], "first no: an author, no filing"
        );
        _act(bob, _move(0)); // its first bind is a restore: no filing either, one more yes, a backlink entry
        _assertFigures(_figures(a, ab), [uint64(2), 2, 1, 1, 2, 2], "bind after a first no");
    }

    /// The everyone view of a place's sub-folders: `TopicEveryoneReader.everyone` over the marks at a parent, one row
    /// a child, with who marked it (`statements`) and who says yes now (`yes`); the lens decides a row as it does
    /// for a named entry. `placeCount` and `authorCount` give the same figures without a page, and `byName` the
    /// authors of one child's marks. At the root it lists every top-level place anyone marked. No roll-up: `below`
    /// is INVALID, as for named entries.
    function test_the_everyone_view_of_a_places_sub_folders() public {
        _act(bob, _mark(a, ab, 0));
        _act(carol, _mark(a, ab, PINNED));
        _act(alice, EfsFiles.loneNegative(CHILD_MARK, a, ab, 0));
        _act(bob, _mark(ab, abc, 0));
        _act(bob, _mark(ROOT, a, 0));
        _act(carol, _mark(ROOT, EfsTopics.wordPageId(_topicTypes().word, "z"), 0));

        (TopicPageInfo memory info, PlaceRow[] memory rows) =
            _marksOfEveryone(a, false, new bytes32[](0));
        _ok(info);
        assertEq(rows.length, 1, "one child of /a is marked");
        assertEq(rows[0].position, Keys.position(CHILD_MARK, a, ab));
        assertEq(rows[0].thing, ab, "the child");
        assertEq(rows[0].statements, 3, "three authors said something");
        assertEq(rows[0].yes, 2, "two say yes");
        assertEq(rows[0].decider, 255, "no lens: someone's yes shows it");

        // alice's "not this" first in the lens hides the row; bob first shows it, decided by bob
        (info, rows) = _marksOfEveryone(a, false, _lens2(alice, bob));
        _ok(info);
        assertEq(rows.length, 0, "an earlier lens author's 'not this' hides the child");
        (info, rows) = _marksOfEveryone(a, false, _lens2(bob, alice));
        assertEq(rows.length, 1);
        assertEq(rows[0].decider, 0, "bob decides");

        // the root: every top-level place anyone marked
        (info, rows) = _marksOfEveryone(ROOT, false, new bytes32[](0));
        _ok(info);
        assertEq(rows.length, 2, "two top-level places");
        assertEq(rows[1].thing, a, "newest first: /z, then /a");

        // the counts without a page, and the authors of one child's marks
        (Qualified memory q,, uint64 positionsEver, uint64 filings) =
            lookup.placeCount(CHILD_MARK, a, false, _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(positionsEver, 1, "one child ever stated at /a");
        assertEq(filings, 2, "bob's first statement and carol's first yes");
        uint64 statements;
        uint64 yes;
        (q,, statements, yes) = lookup.authorCount(Keys.position(CHILD_MARK, a, ab), _unbound());
        assertEq(statements, 3);
        assertEq(yes, 2);
        AuthorRow[] memory who;
        (info, who) = lookup.byName(Keys.position(CHILD_MARK, a, ab), _unbound(), "", 0);
        _ok(info);
        assertEq(who.length, 3, "everyone who marked or refused /a/b, newest first");
        assertEq(who[0].principalId, _pid(alice));
        assertEq(uint8(who[0].status), uint8(Status.MASKED), "alice's 'not this'");
        assertEq(who[1].principalId, _pid(carol));
        assertEq(who[2].principalId, _pid(bob));
        assertEq(who[2].target, ab);

        // no roll-up for marks
        (info,) = _marksOfEveryone(a, true, new bytes32[](0));
        assertEq(uint8(info.q.status), uint8(Status.INVALID), "below is for tags only");
        // and a purpose with no all-authors list is still refused
        (info,) = pager.everyone(
            ITopicEveryoneReader.PlaceQuery(Purpose.PROPERTY, a, false, false, 0),
            new bytes32[](0),
            _unbound(),
            "",
            0,
            0,
            0
        );
        assertEq(uint8(info.q.status), uint8(Status.INVALID), "no everyone view of settings");
    }

    function _marksOfEveryone(bytes32 parent, bool below, bytes32[] memory l)
        internal
        view
        returns (TopicPageInfo memory, PlaceRow[] memory)
    {
        return pager.everyone(
            ITopicEveryoneReader.PlaceQuery(CHILD_MARK, parent, below, false, 0),
            l,
            _unbound(),
            "",
            0,
            0,
            0
        );
    }

    /// The files page and the lens listing say on every page whether the index vouches for every author's list, so a
    /// listing paged to its end needs no other read to be known whole (the mark listing here; the same field is on
    /// `FilesPageReader`'s page).
    function test_a_paged_mark_listing_says_whether_the_index_vouches() public {
        _act(bob, _mark(a, ab, 0));
        (Action[] memory x, bytes[] memory y, bytes32 ax) =
            EfsTopics.registerChild(_topicTypes(), a, "x", true);
        _execAs(address(this), x, y);
        _act(bob, _mark(a, ax, 0));
        Cursor memory c;
        Page memory p1 = lens.list(_lens1(bob), CHILD_MARK, a, c, 1, POLICY_MASK_HIDES, _unbound());
        assertEq(p1.rows.length, 1);
        assertFalse(p1.completeFromOrigin, "stopped at its limit");
        assertTrue(p1.scopesComplete, "the index vouches for bob's list");
        Page memory p2 =
            lens.list(_lens1(bob), CHILD_MARK, a, p1.next, 8, POLICY_MASK_HIDES, _unbound());
        assertEq(uint8(p2.q.status), uint8(Status.PRESENT));
        assertEq(p2.rows.length, 1);
        assertEq(p2.scanStatus, 1, "EXHAUSTED");
        assertFalse(p2.completeFromOrigin, "a continued page never says COMPLETE");
        assertTrue(p2.scopesComplete, "and still says the index vouches: the listing is whole");
    }

    /// "Does this author still have anything here" is three counts, one per purpose: the author's live entries at the
    /// place for named entries, tags and marks. The cascade on delete reads them (docs/design/folder-marks.md).
    function test_an_authors_live_entries_at_a_place() public {
        _execAs(bob, _walk(), new bytes[](4));
        (Qualified memory q, Coverage c, uint64 count, uint64 live) =
            lookup.entryCount(_pid(bob), CHILD_MARK, abc, false, _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT), "count status");
        assertEq(uint8(c), uint8(Coverage.COMPLETE), "count coverage");
        assertEq(count, 1, "one mark at /a/b/c");
        assertEq(live, 1, "and it stands");
        (,, count, live) = lookup.entryCount(_pid(bob), CHILD_MARK, abcd, false, _unbound());
        assertEq(live, 0, "nothing marked inside /a/b/c/d");
        (,, count, live) = lookup.entryCount(_pid(bob), Purpose_FOLDER, abcd, false, _unbound());
        assertEq(live, 0, "no named entry there yet");
        _attach(bob, abcd, "notes.txt");
        (,, count, live) = lookup.entryCount(_pid(bob), Purpose_FOLDER, abcd, false, _unbound());
        assertEq(live, 1, "one named entry after a save");
        _act(bob, EfsFiles.release(CHILD_MARK, abc, abcd, _rev(bob, CHILD_MARK, abc, abcd)));
        (,, count, live) = lookup.entryCount(_pid(bob), CHILD_MARK, abc, false, _unbound());
        assertEq(count, 1, "the entry stays");
        assertEq(live, 0, "and no longer stands");
    }

    // ---- the walk reads raw heads -----------------------------------------------------------------------------------

    /// The author's own heads over the chain of /a/b/c/d/, the folder first: the raw rows (state and revision), which
    /// is what the walk on save decides from (docs/design/folder-marks.md 7.2).
    function _chainHeads(address who) internal view returns (Head[] memory hs) {
        bytes32[4] memory parents = [abc, ab, a, ROOT];
        bytes32[4] memory children = [abcd, abc, ab, a];
        bytes32[] memory keys = new bytes32[](4);
        for (uint256 i; i < 4; ++i) {
            keys[i] = Keys.binding(_pid(who), Keys.position(CHILD_MARK, parents[i], children[i]));
        }
        (hs,) = views.heads(address(r.ledger), keys);
    }

    /// The walk on a save at /a/b/c/d/, from the author's raw heads: a BIND of strength 0 at every level whose head
    /// was never set (state 0) or is released (state 3), expecting the head's revision; nothing where the head is
    /// yes (1) or the author's own "not this" (2).
    function _walkFrom(Head[] memory hs) internal view returns (Action[] memory w) {
        bytes32[4] memory parents = [abc, ab, a, ROOT];
        bytes32[4] memory children = [abcd, abc, ab, a];
        uint256 n;
        for (uint256 i; i < 4; ++i) {
            if (hs[i].state == 0 || hs[i].state == 3) ++n;
        }
        w = new Action[](n);
        uint256 k;
        for (uint256 i; i < 4; ++i) {
            if (hs[i].state == 0 || hs[i].state == 3) {
                w[k++] = EfsFiles.bindWithStrength(
                    CHILD_MARK, parents[i], children[i], children[i], hs[i].revision, 0
                );
            }
        }
    }

    /// A save after a release. The lens reader passes over a RELEASED head as it does one never set and gives no
    /// revision, so a walk that read it there would expect revision 0 and the whole save would revert `E_CAS`. The
    /// walk reads the raw heads: the released level is re-marked expecting its real revision, the other levels are
    /// left alone.
    function test_the_walk_re_marks_a_released_level_from_raw_heads() public {
        _execAs(bob, _walkFrom(_chainHeads(bob)), new bytes[](4));
        _act(bob, EfsFiles.release(CHILD_MARK, a, ab, _rev(bob, CHILD_MARK, a, ab)));
        assertEq(_list(_lens1(bob), a).rows.length, 0, "released: /a/b no longer shows in /a");

        // through the lens the released head reads as nothing said, with no revision
        Selection memory viaLens = _resolve(_lens1(bob), a, ab);
        assertEq(uint8(viaLens.status), uint8(Status.ABSENT_PROVEN), "the lens passes over it");
        // the raw head says released, at a revision above zero
        Head[] memory hs = _chainHeads(bob);
        assertEq(hs[2].state, 3, "RELEASED");
        assertEq(hs[2].revision, 2, "after a yes and a release");
        assertEq(hs[0].state, 1, "the other levels still stand");
        assertEq(hs[1].state, 1);
        assertEq(hs[3].state, 1);

        // the walk as a lens read would write it: expected revision 0, refused
        Action[] memory wrong = _one(_mark(a, ab, 0));
        vm.expectRevert(
            abi.encodeWithSelector(
                E_CAS.selector,
                Keys.binding(_pid(bob), Keys.position(CHILD_MARK, a, ab)),
                uint64(0),
                uint64(2)
            )
        );
        this.execFor(bob, wrong);

        // the walk from raw heads: one BIND, at the released level, expecting revision 2
        Action[] memory w = _walkFrom(hs);
        assertEq(w.length, 1, "one level to re-mark");
        assertEq(w[0].subject, a);
        assertEq(w[0].role, ab);
        assertEq(w[0].expectedRevision, 2);
        _execAs(bob, w, new bytes[](1));
        _assertRow(_list(_lens1(bob), a), 0, ab, bob, 0);
        assertEq(_walkFrom(_chainHeads(bob)).length, 0, "nothing left to mark");
    }

    /// The author's own "not this" is not the walk's to undo: the walk writes nothing at that level. Showing the
    /// folder again is the author's BIND at the same position, expecting the head's revision.
    function test_showing_again_after_the_authors_own_not_this() public {
        _execAs(carol, _walkFrom(_chainHeads(carol)), new bytes[](4));
        _act(carol, EfsFiles.unbind(CHILD_MARK, a, ab, _rev(carol, CHILD_MARK, a, ab)));
        assertEq(_list(_lens1(carol), a).rows.length, 0, "hidden for her own readers");
        Head[] memory hs = _chainHeads(carol);
        assertEq(hs[2].state, 2, "MASKED");
        assertEq(_walkFrom(hs).length, 0, "the walk leaves her not-this alone");

        _act(carol, EfsFiles.bindWithStrength(CHILD_MARK, a, ab, ab, hs[2].revision, PINNED));
        _assertRow(_list(_lens1(carol), a), 0, ab, carol, PINNED);
    }

    // ---- the root, and counts ----------------------------------------------------------------------------------------

    /// A file may sit at the root: `(FOLDER, the root, keccak(name)) → file`, listed for its author like an entry at
    /// any shared path. The name and target laws are the ones every named entry obeys.
    function test_a_named_file_at_the_root() public {
        (Action[] memory fa, bytes[] memory fb, bytes32 file,) = EfsFiles.createFile(
            ft, _pid(bob), ROOT, keccak256("folder-marks/root-file"), "hello.txt", "doc", true
        );
        _execAs(bob, fa, fb);
        Cursor memory c;
        Page memory page =
            lens.list(_lens1(bob), Purpose.FOLDER, ROOT, c, 64, POLICY_MASK_HIDES, _unbound());
        assertEq(page.rows.length, 1, "one entry at the root");
        assertEq(page.rows[0].role, keccak256("hello.txt"), "by its name");
        assertEq(page.rows[0].selection.target, file, "the file");
        (uint64 count, uint64 live) = _live(bob, Purpose.FOLDER, ROOT);
        assertEq(count, 1);
        assertEq(live, 1, "and it counts as bob's data at the root");
    }

    function execWith(address who, Action[] calldata acts, bytes[] calldata bodies) external {
        require(msg.sender == address(this));
        _execAs(who, acts, bodies);
    }

    function _live(address who, bytes32 purpose, bytes32 place)
        internal
        view
        returns (uint64 count, uint64 live)
    {
        Qualified memory q;
        Coverage c;
        (q, c, count, live) = lookup.entryCount(_pid(who), purpose, place, false, _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT), "count status");
        assertEq(uint8(c), uint8(Coverage.COMPLETE), "count coverage");
    }

    /// The tag count of "data at a place", and what a "not this" does to a count: a lone "not this" adds an entry
    /// and leaves `live` alone; a "not this" on the author's own yes lowers it. The same for marks.
    function test_live_counts_tags_and_ignores_not_this() public {
        bytes32[] memory xs = _things(2);
        _act(bob, EfsTopics.tag(abcd, xs[0], 0, 0));
        (uint64 count, uint64 live) = _live(bob, Purpose.TAG, abcd);
        assertEq(count, 1, "one tag at /a/b/c/d");
        assertEq(live, 1, "and it stands");
        _act(bob, EfsFiles.loneNegative(Purpose.TAG, abcd, xs[1], 0));
        (count, live) = _live(bob, Purpose.TAG, abcd);
        assertEq(count, 2, "a lone not-this is an entry");
        assertEq(live, 1, "and no data");
        _act(bob, EfsFiles.unbind(Purpose.TAG, abcd, xs[0], _rev(bob, Purpose.TAG, abcd, xs[0])));
        (count, live) = _live(bob, Purpose.TAG, abcd);
        assertEq(live, 0, "a not-this on his own tag: nothing stands");

        _act(bob, EfsFiles.loneNegative(CHILD_MARK, abc, abcd, 0));
        (count, live) = _live(bob, CHILD_MARK, abc);
        assertEq(count, 1, "a lone not-this mark is an entry");
        assertEq(live, 0, "and no data");
    }

    // ---- cost -------------------------------------------------------------------------------------------------------

    /// One statement of each kind at (purpose, /a, /a/b), measured from the same state with the accounts cooled:
    /// 0 a first yes, 1 a change of number, 2 a "not this" on a yes, 3 a release of a yes, 4 a yes again after a
    /// release, 5 a yes again after a "not this", 6 a lone "not this", 7 a yes after a lone "not this", 8 a release
    /// of a lone "not this".
    /// Returns the gas of the `execute` frame (no intrinsic gas and no calldata charge, which differs by the zero
    /// bytes of the purpose word) and the kernel's index floor for the statement.
    function _cost(bytes32 purpose, uint8 which) internal returns (uint256 gasUsed, uint32 floor) {
        uint256 snap = vm.snapshotState();
        bytes32 principal = _pid(carol);
        if (which >= 1 && which <= 5) {
            _act(carol, EfsFiles.bindWithStrength(purpose, a, ab, ab, 0, 0));
        }
        if (which == 4) _act(carol, EfsFiles.release(purpose, a, ab, 1));
        if (which == 5) _act(carol, EfsFiles.unbind(purpose, a, ab, 1));
        if (which >= 7) _act(carol, EfsFiles.loneNegative(purpose, a, ab, 0));
        Action memory x;
        if (which == 0) x = EfsFiles.bindWithStrength(purpose, a, ab, ab, 0, 0);
        else if (which == 1) x = EfsFiles.bindWithStrength(purpose, a, ab, ab, 1, PINNED);
        else if (which == 2) x = EfsFiles.unbind(purpose, a, ab, 1);
        else if (which == 3) x = EfsFiles.release(purpose, a, ab, 1);
        else if (which == 4 || which == 5) x = EfsFiles.bindWithStrength(purpose, a, ab, ab, 2, 0);
        else if (which == 6) x = EfsFiles.loneNegative(purpose, a, ab, 0);
        else if (which == 7) x = EfsFiles.bindWithStrength(purpose, a, ab, ab, 1, 0);
        else x = EfsFiles.release(purpose, a, ab, 1);
        Action[] memory acts = _one(x);
        Native memory c;
        (c.nonce,) = r.hot.nonceOf(principal);
        c.expectedPrincipal = principal;
        c.expectedExecutionSet = r.hot.executionSet();
        ILedgerCommitments ingress = ILedgerCommitments(r.hot.ingress());
        c.expectedAcceptanceProfile = ingress.acceptanceProfileOf(address(r.ledger), acts);
        uint32 reserve;
        (floor, reserve,,) = ingress.indexFloor(address(r.ledger), acts);
        floor += reserve;
        _cool();
        vm.prank(carol, carol);
        r.ledger.execute(acts, new bytes[](1), c, "");
        gasUsed = vm.lastFrameGas().gasTotalUsed;
        vm.revertToState(snap);
    }

    /// A mark statement against the same statement at PROPERTY, a purpose nothing judges and no all-authors list is
    /// kept for: the same kernel floor for each of the nine statements. Of the seven that are no first statement, the
    /// two that leave the yes-count alone cost the same within 500, and the five that move it (a "not this" or a
    /// release of a yes, and every yes again) cost about 14,500 more: one counter of the child's authors list. The two
    /// first statements (a first yes, a lone "not this") cost more by what laws 17 and 18 read (the parent's record,
    /// the child's record and parent word: about 20,000) and by the two all-authors lists a mark files in, as a
    /// named entry does (about 52,000 here, where the child's list is new and the place's list is new). The gas
    /// model's rows for marks are measured from these (docs/design/folder-marks.md section 8).
    function test_a_mark_statement_against_a_property_statement() public {
        string[9] memory names = [
            "first yes",
            "change of number",
            "not this on a yes",
            "release of a yes",
            "yes again after a release",
            "yes again after a not-this",
            "lone not-this",
            "yes after a lone not-this",
            "release of a lone not-this"
        ];
        uint256[9] memory gasOf;
        uint32[9] memory floorOf;
        for (uint8 i; i < 9; ++i) {
            (gasOf[i], floorOf[i]) = _cost(CHILD_MARK, i);
            (uint256 g, uint32 f) = _cost(Purpose.PROPERTY, i);
            emit log_named_uint(string.concat("mark ", names[i], " gas"), gasOf[i]);
            emit log_named_uint(string.concat("mark ", names[i], " floor"), floorOf[i]);
            emit log_named_uint(string.concat("same at PROPERTY ", names[i], " gas"), g);
            if (i == 0 || i == 6) {
                assertGt(
                    gasOf[i],
                    g + 40_000,
                    string.concat("the laws' reads and the two lists: ", names[i])
                );
                assertLt(gasOf[i], g + 110_000, string.concat("and no more: ", names[i]));
            } else if (i == 1 || i == 8) {
                // the yes-count does not move: the validator's own branch and, on a BIND, the target check
                assertApproxEqAbs(gasOf[i], g, 500, string.concat("gas as PROPERTY: ", names[i]));
            } else {
                // the yes-count of the child's authors list moves: one counter
                assertGt(gasOf[i], g + 5_000, string.concat("the yes-count: ", names[i]));
                assertLt(gasOf[i], g + 25_000, string.concat("and no more: ", names[i]));
            }
            assertEq(floorOf[i], f, string.concat("floor as PROPERTY: ", names[i]));
        }
        assertLt(gasOf[6], gasOf[0], "a lone not-this costs less than a first yes");
        assertLe(floorOf[6], floorOf[0], "and its floor is no higher");
        assertLt(gasOf[8], gasOf[3], "a release of a not-this costs less than a release of a yes");
    }
}
