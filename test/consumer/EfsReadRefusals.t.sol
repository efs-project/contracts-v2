// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {FaultyReads} from "../harness/doubles/FaultyReads.sol";
import {FilesPageReader} from "../../src/readers/FilesPageReader.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action, Place, Purpose} from "../../src/interfaces/Actions.sol";
import {IIndexReads} from "../../src/interfaces/IIndexReads.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {Cursor, Entry, IFilesPageReader, ILensReader} from "../../src/interfaces/Readers.sol";
import {BasisCommit, Coverage, Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsProperties} from "../../src/lib/EfsProperties.sol";
import {
    EfsRead,
    E_EFS_NOT_A_FOLDER,
    E_EFS_NOT_A_PLACE,
    E_EFS_NOT_EXTERNAL,
    E_EFS_NOT_WHOLE,
    E_EFS_NO_TYPES,
    E_EFS_READ
} from "../../src/lib/EfsRead.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// The library's reads behind external calls, so a revert can be expected.
contract RefusalProbe {
    function list(EfsRead.Realm memory r, bytes32 place, bytes32[] memory l, uint32 maxRows)
        external
        view
        returns (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped)
    {
        return EfsRead.list(r, place, l, "", maxRows);
    }

    function children(
        EfsRead.Realm memory r,
        EfsTopics.Types memory t,
        bytes32 parent,
        bytes32[] memory l,
        Cursor memory c,
        uint32 budget
    )
        external
        view
        returns (EfsRead.SubFolder[] memory out, Cursor memory next, bool more, uint256 skipped)
    {
        return EfsRead.children(r, t, parent, l, c, budget);
    }

    function isChildOf(
        EfsRead.Realm memory r,
        EfsTopics.Types memory t,
        bytes32 parent,
        bytes32 child
    ) external view returns (bool) {
        return EfsRead.isChildOf(r, t, parent, child);
    }

    function properties(
        EfsRead.Realm memory r,
        bytes32 subject,
        bytes32[] memory l,
        Cursor memory c,
        uint32 budget
    ) external view returns (Entry[] memory rows, Cursor memory next, bool more) {
        return EfsProperties.list(r, subject, l, c, budget);
    }

    function resolvePath(
        EfsRead.Realm memory r,
        bytes32 place,
        bytes[] memory names,
        bytes32[] memory l
    ) external view returns (bytes32, bool) {
        return EfsRead.resolvePath(r, place, names, l, 8);
    }

    function content(EfsRead.Realm memory r, EfsFiles.Types memory t, bytes32 revision)
        external
        view
        returns (EfsRead.Content memory)
    {
        return EfsRead.content(r, t, revision);
    }

    function location(EfsRead.Realm memory r, EfsFiles.Types memory t, bytes32 revision)
        external
        view
        returns (bytes memory)
    {
        return EfsRead.location(r, t, revision, 2048);
    }
}

/// A Files page reader that serves one fixed page: an ENTRY, an INVALID row (a law the reader checks is broken)
/// and another ENTRY. It refuses (reverts) a query that asks for WHITEOUT rows or for any kind but directories and
/// files, so a test through it also shows what `EfsRead.list` asks for.
contract CannedPages {
    function listDirectory(
        bytes32,
        bytes32[] calldata,
        IFilesPageReader.Query calldata q,
        BasisCommit calldata,
        bytes calldata,
        uint32,
        uint256
    ) external pure returns (IFilesPageReader.DirectoryPage memory p) {
        require(q.kinds == 3, "asked for rows other than directories and files");
        p.q.status = Status.PRESENT;
        p.rows = new IFilesPageReader.Row[](3);
        p.rows[0].name = "a.txt";
        p.rows[0].rowKind = 1;
        p.rows[1].name = "broken";
        p.rows[1].rowKind = 4;
        p.rows[2].name = "b.txt";
        p.rows[2].rowKind = 1;
        p.listingCoverage = Coverage.COMPLETE;
        p.scanStatus = 1;
        p.startsAtOrigin = true;
        p.completeFromOrigin = true;
        p.scopesComplete = true;
    }
}

/// @notice The refusals of `EfsRead` and `EfsProperties` that the example suites do not reach, each from the real
///         readers where the chain can produce the case, and through `FaultyReads` (or a canned reader) where only
///         an index that does not vouch, an upgraded Realm or a broken law could:
///         - `E_EFS_NOT_WHOLE` from `list`, `children` and `EfsProperties.list` when the index reports a list
///           PARTIAL (the readers serve the page, but `scopesComplete` is false);
///         - a continuation refused BASIS_STALE after a listed author's list changed, in `children` and in
///           `EfsProperties.list`;
///         - `list` skips and counts a row the reader marks INVALID, and asks for no WHITEOUT rows;
///         - `resolvePath` where a name is a folder for one author and a file for another: the list decides;
///         - `children` and `isChildOf` refuse a parent that is not a place and zero Type ids;
///         - `location` of a revision that names no location; a descriptor version and a record carrier the library
///           does not read.
contract EfsReadRefusalsTest is TopicReadersBase {
    LensReader internal lens;
    FilesPageReader internal files;
    RefusalProbe internal probe;
    bytes32 internal games; // the shared place /games
    bytes32 internal chess; // /games/chess

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        files = _filesReader(address(r.ledger));
        probe = new RefusalProbe();
        bytes[] memory w = new bytes[](2);
        (w[0], w[1]) = (bytes("games"), bytes("chess"));
        (Action[] memory a, bytes[] memory b, bytes32 id) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), a, b);
        chess = id;
        games = EfsTopics.wordPageId(_topicTypes().word, "games");
    }

    function _filesReader(address ledger) internal returns (FilesPageReader) {
        return new FilesPageReader(
            ledger,
            address(views),
            address(reads),
            typeIds[T_NAME],
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
    }

    function _realm() internal view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            address(r.ledger),
            ILedgerReads(address(reads)),
            files,
            lens,
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
    }

    function _home(address who) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(who)));
    }

    function _mark(address who, bytes32 parent, bytes32 child) internal {
        Action[] memory a = new Action[](1);
        a[0] = EfsTopics.mark(parent, child, 0, 0);
        _execAs(who, a, new bytes[](1));
    }

    function _setProperty(address who, bytes32 subject, bytes memory key) internal {
        Action[] memory a = new Action[](1);
        a[0] = EfsProperties.setAddress(subject, EfsTopics.propertyKey(key), who, 0);
        _execAs(who, a, new bytes[](1));
    }

    function _arm(FaultyReads f, bytes4 selector, uint16 word, uint256 value) internal {
        f.setFault(selector, FaultyReads.Fault(f.SET_WORD(), word, false, bytes32(0), value));
    }

    function _armFor(FaultyReads f, bytes4 selector, bytes32 arg0, uint16 word, uint256 value)
        internal
    {
        f.setFault(selector, FaultyReads.Fault(f.SET_WORD(), word, true, arg0, value));
    }

    // ---- E_EFS_NOT_WHOLE ----------------------------------------------------------------------------------------

    /// The Realm's ledger behind a wrapper whose `index()` is a wrapper of the live index that reports every list's
    /// coverage PARTIAL: the readers bound to it serve pages that say `scopesComplete` false.
    function _partialRealm() internal returns (EfsRead.Realm memory rm) {
        FaultyReads fi = new FaultyReads(ILedgerHot(address(r.ledger)).index());
        FaultyReads fl = new FaultyReads(address(r.ledger));
        _arm(fl, ILedgerHot.index.selector, 0, uint256(uint160(address(fi))));
        _arm(fi, IIndexReads.coverage.selector, 0, uint256(Coverage.PARTIAL));
        rm = _realm();
        rm.lens = new LensReader(address(fl), address(views), address(reads));
        rm.pages = _filesReader(address(fl));
    }

    function test_a_list_the_index_does_not_vouch_for_is_not_whole() public {
        bytes32 home = _home(alice);
        _attach(alice, home, "doc.txt");
        _mark(alice, games, chess);
        _setProperty(alice, games, "owner");
        bytes32[] memory l = _lens1(alice);
        Cursor memory start;
        // faithful readers: every listing answers
        (IFilesPageReader.Row[] memory rows,,) = probe.list(_realm(), home, l, 10);
        assertEq(rows.length, 1);
        (EfsRead.SubFolder[] memory kids,,,) =
            probe.children(_realm(), _topicTypes(), games, l, start, 16);
        assertEq(kids.length, 1);
        (Entry[] memory props,,) = probe.properties(_realm(), games, l, start, 16);
        assertEq(props.length, 1);

        EfsRead.Realm memory rm = _partialRealm();
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_WHOLE.selector, home));
        probe.list(rm, home, l, 10);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_WHOLE.selector, games));
        probe.children(rm, _topicTypes(), games, l, start, 16);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_WHOLE.selector, games));
        probe.properties(rm, games, l, start, 16);
    }

    // ---- BASIS_STALE on a continuation --------------------------------------------------------------------------

    function test_a_continuation_after_an_authors_list_changed_is_refused() public {
        bytes32 go = _child(games, "go", true);
        bytes32 shogi = _child(games, "shogi", true);
        _mark(alice, games, chess);
        _mark(alice, games, go);
        bytes32[] memory l = _lens1(alice);
        Cursor memory start;
        (EfsRead.SubFolder[] memory kids, Cursor memory next, bool more,) =
            probe.children(_realm(), _topicTypes(), games, l, start, 1);
        assertEq(kids.length, 1);
        assertTrue(more);
        // the continuation still reads while nothing changed
        (kids,, more,) = probe.children(_realm(), _topicTypes(), games, l, next, 1);
        assertEq(kids.length, 1);
        // a new mark of the listed author at the parent: the first page's continuation is refused
        _mark(alice, games, shogi);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_MARKS, Status.BASIS_STALE)
        );
        probe.children(_realm(), _topicTypes(), games, l, next, 1);

        // the same for a subject's properties
        _setProperty(alice, games, "owner");
        _setProperty(alice, games, "admin");
        Entry[] memory props;
        (props, next, more) = probe.properties(_realm(), games, l, start, 1);
        assertEq(props.length, 1);
        assertTrue(more);
        _setProperty(alice, games, "payee");
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_STATEMENT, Status.BASIS_STALE)
        );
        probe.properties(_realm(), games, l, next, 1);
    }

    // ---- list: what it asks for, what it skips ------------------------------------------------------------------

    function test_list_skips_and_counts_a_row_the_reader_marks_invalid() public {
        EfsRead.Realm memory rm = _realm();
        rm.pages = IFilesPageReader(address(new CannedPages()));
        (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped) =
            probe.list(rm, _home(alice), _lens1(alice), 10);
        assertEq(rows.length, 2, "the two ENTRY rows");
        assertEq(string(rows[0].name), "a.txt");
        assertEq(string(rows[1].name), "b.txt");
        assertEq(skipped, 1, "the INVALID row is counted");
        assertEq(next.length, 0);
    }

    // ---- resolvePath: each name decided by the list -------------------------------------------------------------

    function test_resolve_path_where_a_name_is_a_folder_for_one_author_and_a_file_for_another()
        public
    {
        // alice: games/a is a folder holding b.txt; bob: games/a is a file
        (Action[] memory a, bytes[] memory b, bytes32 dir) =
            EfsFiles.createFolder(ft, _pid(alice), games, "salt-a", "a", true);
        _execAs(alice, a, b);
        bytes32 doc;
        (a, b, doc,) = EfsFiles.createFile(ft, _pid(alice), dir, "salt-b", "b.txt", "hers", true);
        _execAs(alice, a, b);
        bytes32 bobs;
        (a, b, bobs,) = EfsFiles.createFile(ft, _pid(bob), games, "salt-c", "a", "his", true);
        _execAs(bob, a, b);

        bytes[] memory path = new bytes[](2);
        (path[0], path[1]) = (bytes("a"), bytes("b.txt"));
        (bytes32 target, bool isFile) = probe.resolvePath(_realm(), games, path, _lens2(alice, bob));
        assertEq(target, doc, "alice decides a: a folder, and b.txt in it");
        assertTrue(isFile);
        vm.expectRevert(
            abi.encodeWithSelector(
                E_EFS_NOT_A_FOLDER.selector,
                Keys.position(Purpose.FOLDER, games, keccak256("a")),
                bobs
            )
        );
        probe.resolvePath(_realm(), games, path, _lens2(bob, alice));
        // the one-name path is bob's file under bob first, alice's folder under alice first
        bytes[] memory one = new bytes[](1);
        one[0] = "a";
        (target, isFile) = probe.resolvePath(_realm(), games, one, _lens2(bob, alice));
        assertEq(target, bobs);
        assertTrue(isFile);
        (target, isFile) = probe.resolvePath(_realm(), games, one, _lens2(alice, bob));
        assertEq(target, dir);
        assertFalse(isFile);
    }

    // ---- children / isChildOf: a place, and Type ids ------------------------------------------------------------

    function test_the_folder_list_refuses_a_parent_that_is_not_a_place_and_zero_type_ids() public {
        (Action[] memory a, bytes[] memory b, bytes32 dir) =
            EfsFiles.createFolder(ft, _pid(alice), _home(alice), "salt-d", "docs", true);
        _execAs(alice, a, b);
        bytes32[] memory l = _lens1(alice);
        Cursor memory start;
        EfsTopics.Types memory t = _topicTypes();
        assertTrue(probe.isChildOf(_realm(), t, Place.ROOT, games));
        assertTrue(probe.isChildOf(_realm(), t, games, chess));
        assertFalse(probe.isChildOf(_realm(), t, chess, games), "a place is no child of its child");

        bytes32[3] memory notPlaces = [_home(alice), dir, keccak256("no record")];
        for (uint256 i; i < 3; ++i) {
            bytes memory err = abi.encodeWithSelector(E_EFS_NOT_A_PLACE.selector, notPlaces[i]);
            vm.expectRevert(err);
            probe.children(_realm(), t, notPlaces[i], l, start, 16);
            vm.expectRevert(err);
            probe.isChildOf(_realm(), t, notPlaces[i], chess);
        }

        EfsTopics.Types memory none;
        vm.expectRevert(E_EFS_NO_TYPES.selector);
        probe.children(_realm(), none, Place.ROOT, l, start, 16);
        vm.expectRevert(E_EFS_NO_TYPES.selector);
        probe.isChildOf(_realm(), none, Place.ROOT, games);
        EfsTopics.Types memory half = t;
        half.topic = 0;
        vm.expectRevert(E_EFS_NO_TYPES.selector);
        probe.isChildOf(_realm(), half, games, chess);
    }

    // ---- location, descriptor versions, carriers ----------------------------------------------------------------

    /// Alice's file `name` at her home whose first revision names `descriptor`; returns the revision.
    function _refFile(bytes memory name, bytes32 descriptor) internal returns (bytes32 revision) {
        (Action[] memory a, bytes[] memory b,, bytes32 rec) = EfsFiles.createFileRef(
            ft, _pid(alice), _home(alice), keccak256(name), name, descriptor, true
        );
        _execAs(alice, a, b);
        return rec;
    }

    function _externalFile() internal returns (bytes32 rev, bytes32 ext) {
        bytes memory sentinel = EfsFiles.bytesBody("");
        bytes32 empty = Keys.record(ft.bytes_, sentinel);
        Action[] memory a = new Action[](2);
        bytes[] memory b = new bytes[](2);
        b[0] = sentinel;
        a[0] = EfsFiles.publish(ft.bytes_, sentinel);
        b[1] = EfsFiles.externalBody(empty, 4, sha256("away"), "ipfs://bafy", "");
        a[1] = EfsFiles.publish(ft.external_, b[1]);
        _execAs(alice, a, b);
        ext = Keys.record(ft.external_, b[1]);
        rev = _refFile("ext.bin", ext);
    }

    function test_location_of_a_revision_with_no_location_has_its_own_error() public {
        (Action[] memory a, bytes[] memory b,, bytes32 small) =
            EfsFiles.createFile(ft, _pid(alice), _home(alice), "salt-i", "small", "inline", true);
        _execAs(alice, a, b);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_EXTERNAL.selector, small));
        probe.location(_realm(), ft, small);
        bytes32 d;
        (a, b, d) = EfsFiles.storeContent(ft, new bytes(100), 64, "");
        _execAs(alice, a, b);
        bytes32 chunked = _refFile("big.bin", d);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_EXTERNAL.selector, chunked));
        probe.location(_realm(), ft, chunked);
        (bytes32 rev,) = _externalFile();
        assertEq(probe.location(_realm(), ft, rev), bytes("ipfs://bafy"));
    }

    function test_a_descriptor_version_the_library_does_not_read_is_refused() public {
        (Action[] memory a, bytes[] memory b, bytes32 d) =
            EfsFiles.storeContent(ft, new bytes(100), 64, "");
        _execAs(alice, a, b);
        bytes32 chunked = _refFile("big.bin", d);
        assertEq(probe.content(_realm(), ft, chunked).kind, 1, "faithful: chunks");
        // files-content/1 word 1 (the version) read as 2: reply word 4 of bodyWords (status, offset, length, w0, w1)
        FaultyReads fr = new FaultyReads(address(reads));
        _arm(fr, ILedgerReads.bodyWords.selector, 4, 2);
        EfsRead.Realm memory rm = _realm();
        rm.reads = ILedgerReads(address(fr));
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_HEADER, Status.UNSUPPORTED)
        );
        probe.content(rm, ft, chunked);

        // files-external/1 word 1 read as 1 (the content layout's version) at the ledger
        (bytes32 rev, bytes32 ext) = _externalFile();
        FaultyReads fl = new FaultyReads(address(r.ledger));
        rm = _realm();
        rm.ledger = address(fl);
        assertEq(probe.location(rm, ft, rev), bytes("ipfs://bafy"), "faithful through the wrapper");
        _armFor(fl, ILedgerHot.bodyWord.selector, ext, 0, 1);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_HEADER, Status.UNSUPPORTED)
        );
        probe.location(rm, ft, rev);
        // and through the read facet, as `content` reads it
        assertEq(probe.content(_realm(), ft, rev).kind, 3, "faithful: a location");
        _arm(fr, ILedgerReads.bodyWords.selector, 4, 1);
        rm = _realm();
        rm.reads = ILedgerReads(address(fr));
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_HEADER, Status.UNSUPPORTED)
        );
        probe.content(rm, ft, rev);
    }

    /// No path of the kernel writes a record carrier other than 0 (inline words); one reported anyway is refused
    /// where the library reads body words at the ledger, never read as words it does not hold.
    function test_a_record_carrier_the_library_does_not_read_is_refused() public {
        (Action[] memory a, bytes[] memory b,, bytes32 small) =
            EfsFiles.createFile(ft, _pid(alice), _home(alice), "salt-i", "small", "inline", true);
        _execAs(alice, a, b);
        FaultyReads fl = new FaultyReads(address(r.ledger));
        EfsRead.Realm memory rm = _realm();
        rm.ledger = address(fl);
        assertEq(probe.content(rm, ft, small).length, 6, "faithful");
        // recordHeader's reply: typeId, firstAdmission, length, occurrences, carrierKind
        _armFor(fl, ILedgerHot.recordHeader.selector, small, 4, 1);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_HEADER, Status.UNSUPPORTED)
        );
        probe.content(rm, ft, small);
        _armFor(fl, ILedgerHot.recordHeader.selector, chess, 4, 1);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_HEADER, Status.UNSUPPORTED)
        );
        probe.isChildOf(rm, _topicTypes(), games, chess);
    }
}
