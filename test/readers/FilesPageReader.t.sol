// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FilesPageHarness} from "../harness/doubles/FilesPageHarness.sol";
import {FilesPageReader} from "../../src/readers/FilesPageReader.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Action, ActionKind, Purpose} from "../../src/interfaces/Actions.sol";
import {E_CAS, E_INDEX_CALL} from "../../src/interfaces/Errors.sol";
import {E_FILES_FINAL} from "../../src/profiles/FilesProfile.sol";
import {BasisCommit, Coverage, Qualified, Status} from "../../src/interfaces/Results.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {RecordHeader} from "../../src/interfaces/Views.sol";

/// @notice `FilesPageReader/1` on the Files fixture history (design §11, §5.13, §12.3 "read verified contents"):
///         root, a folder, files, an edit, a rename + move, a removal, a restore and a removal that stays; one
///         page lists exactly the live entries with names and HEAD records, and a file read after the page is one
///         `record()` call; masks from a higher principal; INVALID heads; `limit` and `gasReserve` paging without
///         duplicates or gaps; the listing-coverage law and the §5.13 flags; continuation binding; `lookupName`.
contract FilesPageReaderTest is FilesPageHarness {
    bytes32 internal docs;
    bytes32 internal readme;
    bytes32 internal readmeRoot;
    bytes32 internal readmeChild;
    bytes32 internal fileA;
    bytes32 internal aRoot;
    bytes32 internal fileB;
    bytes32 internal bRoot;
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    bytes32 internal pa;
    bytes32 internal pb;

    function setUp() public {
        _setUpFiles(keccak256("files-page/realm"));
        pa = Keys.principal(alice);
        pb = Keys.principal(bob);
        docs = _folder(rootDir, "docs");
        (readme, readmeRoot) = _file(address(this), docs, "readme.txt", "Meeting at 10:00.\n", true);
        (fileA, aRoot) = _file(address(this), rootDir, "a.txt", "alpha", true);
        (fileB, bRoot) = _file(address(this), rootDir, "b.txt", "beta", true);
        _file(address(this), rootDir, "c.txt", "gamma", true);
        Action[] memory a;
        bytes[] memory b;
        (a, b, readmeChild) = EfsFiles.edit(t, readme, readmeRoot, "Meeting at 11:00.\n", 1);
        _exec(a, b);
        (a, b) = EfsFiles.move(t, readme, docs, "readme.txt", 1, rootDir, "notes.txt", 0, true);
        _exec(a, b);
        (a, b) = EfsFiles.remove(rootDir, "b.txt", 1);
        _exec(a, b);
        (a, b) = EfsFiles.restore(rootDir, "b.txt", fileB, 2);
        _exec(a, b);
        (a, b) = EfsFiles.remove(rootDir, "c.txt", 1);
        _exec(a, b);
    }

    function _assertRow(
        IFilesPageReader.Row memory row,
        string memory name,
        bytes32 target,
        uint8 targetKind,
        bytes32 headRecord,
        uint64 headRevision,
        bytes32 word0
    ) internal view {
        assertEq(row.name, bytes(name), "name");
        assertEq(row.position, EfsFiles.folderPosition(rootDir, bytes(name)), "position");
        assertEq(row.target, target, string.concat(name, " target"));
        assertEq(row.targetKind, targetKind, string.concat(name, " target kind"));
        assertEq(row.headRecord, headRecord, string.concat(name, " head record"));
        assertEq(row.headRevision, headRevision, string.concat(name, " head revision"));
        assertEq(row.headerWord0, word0, string.concat(name, " header word 0"));
        assertEq(row.rowKind, ROW_ENTRY, string.concat(name, " row kind"));
        assertTrue(row.admission != 0, "admission");
    }

    // ---- one page lists exactly the live entries ------------------------------------------------------------

    function test_page_lists_exactly_the_live_entries_with_names_and_heads() public {
        // the moved file left docs: its entry is dead there and docs lists empty, COMPLETE
        IFilesPageReader.DirectoryPage memory d = _list(docs, _lens(p), F_ALL);
        assertEq(d.rows.length, 0);
        assertEq(d.rawTotal, 1);
        assertEq(uint8(d.listingCoverage), uint8(Coverage.COMPLETE));
        // 1 call per directory page
        vm.expectCall(address(reader), abi.encodeWithSelector(reader.listDirectory.selector), 1);
        IFilesPageReader.DirectoryPage memory page = _list(rootDir, _lens(p), F_ALL);
        assertEq(uint8(page.q.status), uint8(Status.PRESENT));
        assertEq(page.rows.length, 4, "docs, a.txt, b.txt (restored), notes.txt; c.txt removed");
        _assertRow(page.rows[0], "docs", docs, 1, 0, 0, 0);
        _assertRow(page.rows[1], "a.txt", fileA, 2, aRoot, 1, fileA);
        _assertRow(page.rows[2], "b.txt", fileB, 2, bRoot, 1, fileB);
        _assertRow(page.rows[3], "notes.txt", readme, 2, readmeChild, 2, readmeRoot);
        assertEq(uint8(page.listingCoverage), uint8(Coverage.COMPLETE));
        // 1 call per file read after a page: the HEAD record id is in the row
        vm.expectCall(address(reads), abi.encodeWithSelector(ILedgerReads.record.selector), 1);
        (Status st, RecordHeader memory h, bytes memory body,) =
            reads.record(address(r.ledger), page.rows[3].headRecord);
        assertEq(uint8(st), uint8(Status.PRESENT));
        assertEq(h.typeId, typeIds[T_CHILD]);
        assertEq(h.word0, page.rows[3].headerWord0);
        assertEq(body, EfsFiles.childBody(readmeRoot, readme, "Meeting at 11:00.\n"));
    }

    function test_rows_carry_only_the_requested_fields() public view {
        IFilesPageReader.DirectoryPage memory page = _list(rootDir, _lens(p), 0);
        assertEq(page.rows.length, 4);
        for (uint256 i; i < 4; ++i) {
            IFilesPageReader.Row memory row = page.rows[i];
            assertEq(row.name.length, 0);
            assertEq(row.targetKind, 0);
            assertEq(row.headRecord, 0);
            assertEq(row.headRevision, 0);
            assertEq(row.headerWord0, 0);
            assertTrue(row.position != 0 && row.target != 0 && row.admission != 0);
            assertEq(row.rowKind, ROW_ENTRY);
        }
        page = _list(rootDir, _lens(p), F_NAME);
        assertEq(page.rows[1].name, "a.txt");
        assertEq(page.rows[1].headRecord, 0, "no header without F_HEADER");
    }

    function test_kinds_filter() public view {
        IFilesPageReader.DirectoryPage memory page =
            reader.listDirectory(rootDir, _lens(p), _q(F_NAME, 1), _unbound(), "", 0, 0);
        assertEq(page.rows.length, 1);
        assertEq(page.rows[0].name, "docs");
        page = reader.listDirectory(rootDir, _lens(p), _q(F_NAME, 2), _unbound(), "", 0, 0);
        assertEq(page.rows.length, 3);
        assertEq(page.scanned, 5, "filtered entries are scanned");
        assertEq(uint8(page.listingCoverage), uint8(Coverage.COMPLETE));
    }

    // ---- masks from a higher principal ---------------------------------------------------------------------

    function test_a_higher_principal_bind_is_listed_once_as_its_own() public {
        (bytes32 aliceFile, bytes32 aliceRoot) = _file(alice, rootDir, "a.txt", "alice's a", false);
        IFilesPageReader.DirectoryPage memory page = _list(rootDir, _lens(pa, p), F_ALL);
        assertEq(page.rows.length, 4, "a.txt once");
        assertEq(page.rows[0].name, "a.txt");
        assertEq(page.rows[0].target, aliceFile, "the higher principal's target");
        assertEq(page.rows[0].headRecord, aliceRoot);
        for (uint256 i = 1; i < 4; ++i) {
            assertTrue(page.rows[i].target != fileA, "not listed as the lower's");
        }
        assertEq(page.rawTotal, 6);
        // the other order: the lower principal now wins, alice's entry is skipped
        page = _list(rootDir, _lens(p, pa), F_NAME);
        assertEq(page.rows.length, 4);
        assertEq(page.rows[1].target, fileA);
    }

    function test_a_higher_principal_mask_is_reported_masked_not_listed_as_the_lower() public {
        _file(alice, rootDir, "a.txt", "alice's a", false);
        _file(bob, rootDir, "a.txt", "bob's a", false);
        (Action[] memory a, bytes[] memory b) = EfsFiles.hide(rootDir, "a.txt", 1);
        _execAs(alice, a, b);
        IFilesPageReader.DirectoryPage memory page = _list(rootDir, _lens(pa, pb, p), F_ALL);
        // docs, b.txt, notes.txt and one whiteout (reported by bob, the first lower principal BOUND there)
        assertEq(page.rows.length, 4);
        IFilesPageReader.Row memory w = page.rows[0];
        assertEq(w.rowKind, ROW_WHITEOUT);
        assertEq(w.name, "a.txt");
        assertEq(w.target, 0);
        assertEq(w.position, EfsFiles.folderPosition(rootDir, "a.txt"));
        for (uint256 i = 1; i < 4; ++i) {
            assertEq(page.rows[i].rowKind, ROW_ENTRY);
            assertTrue(keccak256(page.rows[i].name) != keccak256("a.txt"));
        }
        // a files-only filter drops the whiteout; lookupName reports it MASKED
        page = reader.listDirectory(rootDir, _lens(pa, p), _q(F_NAME, 2), _unbound(), "", 0, 0);
        assertEq(page.rows.length, 2);
        (Qualified memory q, IFilesPageReader.Row memory row) =
            reader.lookupName(rootDir, keccak256("a.txt"), _lens(pa, p), _unbound());
        assertEq(uint8(q.status), uint8(Status.MASKED));
        assertEq(row.rowKind, ROW_WHITEOUT);
        // removing (RELEASE) the hidden entry falls through: the lower principal's entry is listed again
        (a, b) = EfsFiles.remove(rootDir, "a.txt", 2);
        _execAs(alice, a, b);
        (q, row) = reader.lookupName(rootDir, keccak256("a.txt"), _lens(pa, p), _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, fileA);
        assertEq(row.headRecord, aRoot);
    }

    // ---- remove releases, hide masks, move is atomic ----------------------------------------------------------

    /// Alice and Bob each place their own `pet.jpg` at the same place; a reader ranks Alice first.
    function _pets() internal returns (bytes32 aliceFile, bytes32 bobFile, bytes32 bobRoot) {
        (aliceFile,) = _file(alice, rootDir, "pet.jpg", "alice's pet", true);
        (bobFile, bobRoot) = _file(bob, rootDir, "pet.jpg", "bob's pet", false);
        (Qualified memory q, IFilesPageReader.Row memory row) =
            reader.lookupName(rootDir, keccak256("pet.jpg"), _lens(pa, pb), _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, aliceFile, "alice ranks first");
    }

    function _petRows(bytes32[] memory lens)
        internal
        view
        returns (uint256 n, IFilesPageReader.Row memory pet)
    {
        IFilesPageReader.DirectoryPage memory page = _list(rootDir, lens, F_ALL);
        for (uint256 i; i < page.rows.length; ++i) {
            if (keccak256(page.rows[i].name) == keccak256("pet.jpg")) {
                ++n;
                pet = page.rows[i];
            }
        }
    }

    /// `EfsFiles.remove` RELEASEs: Alice's claim stops and Bob's same-named entry shows through for a reader that
    /// ranks Alice first. Removing my `pet.jpg` never hides anyone else's.
    function test_remove_releases_and_a_lower_authors_entry_shows_through() public {
        (, bytes32 bobFile, bytes32 bobRoot) = _pets();
        (Action[] memory a, bytes[] memory b) = EfsFiles.remove(rootDir, "pet.jpg", 1);
        assertEq(a[0].kind, ActionKind.RELEASE);
        _execAs(alice, a, b);
        (uint8 state,,,,,,,) =
            r.hot.head(Keys.binding(pa, EfsFiles.folderPosition(rootDir, "pet.jpg")));
        assertEq(state, 3, "alice's head is RELEASED");
        (Qualified memory q, IFilesPageReader.Row memory row) =
            reader.lookupName(rootDir, keccak256("pet.jpg"), _lens(pa, pb), _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, bobFile, "bob's entry shows through");
        assertEq(row.headRecord, bobRoot);
        (uint256 n, IFilesPageReader.Row memory pet) = _petRows(_lens(pa, pb));
        assertEq(n, 1, "listed once");
        assertEq(pet.rowKind, ROW_ENTRY);
        assertEq(pet.target, bobFile);
    }

    /// `EfsFiles.hide` UNBINDs: Alice's head is MASKED, which stops the lens search, so Bob's entry is not shown to
    /// a reader that ranks Alice first (a whiteout row), and is shown to a reader that ranks Bob first.
    function test_hide_masks_and_a_lower_authors_entry_does_not_show() public {
        (, bytes32 bobFile,) = _pets();
        (Action[] memory a, bytes[] memory b) = EfsFiles.hide(rootDir, "pet.jpg", 1);
        assertEq(a[0].kind, ActionKind.UNBIND);
        _execAs(alice, a, b);
        (Qualified memory q, IFilesPageReader.Row memory row) =
            reader.lookupName(rootDir, keccak256("pet.jpg"), _lens(pa, pb), _unbound());
        assertEq(uint8(q.status), uint8(Status.MASKED));
        assertEq(row.rowKind, ROW_WHITEOUT);
        (uint256 n, IFilesPageReader.Row memory pet) = _petRows(_lens(pa, pb));
        assertEq(n, 1);
        assertEq(pet.rowKind, ROW_WHITEOUT, "bob's entry does not show");
        assertEq(pet.target, 0);
        (n, pet) = _petRows(_lens(pb, pa));
        assertEq(pet.target, bobFile, "a reader ranking bob first still sees his");
    }

    /// `EfsFiles.move` is RELEASE(from) + BIND(to) in one publication: the source falls through to Bob's entry and
    /// the file appears at its new name; a move whose BIND is refused lands nothing (the RELEASE rolls back with it).
    function test_move_releases_the_source_atomically() public {
        (bytes32 aliceFile, bytes32 bobFile,) = _pets();
        bytes32 key = Keys.binding(pa, EfsFiles.folderPosition(rootDir, "pet.jpg"));
        // a stale CAS on the destination: refused whole, the source is still bound
        (Action[] memory a, bytes[] memory b) =
            EfsFiles.move(t, aliceFile, rootDir, "pet.jpg", 1, docs, "cat.jpg", 5, true);
        assertEq(a[1].kind, ActionKind.RELEASE);
        bytes32 dest = Keys.binding(pa, EfsFiles.folderPosition(docs, "cat.jpg"));
        vm.expectRevert(abi.encodeWithSelector(E_CAS.selector, dest, uint64(5), uint64(0)));
        this.execAsExternal(alice, a, b);
        (uint8 state, uint64 rev,,,,, bytes32 target,) = r.hot.head(key);
        assertEq(state, 1, "the RELEASE rolled back with the refused BIND");
        assertEq(rev, 1);
        assertEq(target, aliceFile);
        (bytes32 nameType,,,,) =
            r.hot.recordHeader(EfsFiles.nameRecord(t.name, keccak256("cat.jpg")));
        assertEq(nameType, 0, "the name did not leak");
        // the move lands
        (a, b) = EfsFiles.move(t, aliceFile, rootDir, "pet.jpg", 1, docs, "cat.jpg", 0, true);
        _execAs(alice, a, b);
        (state,,,,,,,) = r.hot.head(key);
        assertEq(state, 3, "the source is RELEASED, not masked");
        (Qualified memory q, IFilesPageReader.Row memory row) =
            reader.lookupName(rootDir, keccak256("pet.jpg"), _lens(pa, pb), _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, bobFile, "bob's pet.jpg shows through at the old place");
        (q, row) = reader.lookupName(docs, keccak256("cat.jpg"), _lens(pa, pb), _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.target, aliceFile, "alice's file at its new place");
    }

    /// `_execAs` through an external call, so `vm.expectRevert` sees the ledger's revert at this depth.
    function execAsExternal(address author, Action[] memory a, bytes[] memory b) external {
        _execAs(author, a, b);
    }

    // ---- INVALID heads: refused at admission (the validator's HEAD law, code 8) ------------------------------

    function _headPlacement(string memory name, bytes32 headTarget)
        internal
        view
        returns (Action[] memory a, bytes[] memory b)
    {
        bytes32 salt = keccak256(bytes(name));
        bytes32 file = EfsFiles.subjectId(p, salt);
        a = new Action[](4);
        b = new bytes[](4);
        a[0] = EfsFiles.create(salt);
        b[1] = bytes(name);
        a[1] = EfsFiles.publish(t.name, b[1]);
        a[2] = EfsFiles.bind(Purpose.HEAD, file, 0, headTarget == 0 ? file : headTarget, 0);
        a[3] = EfsFiles.bind(Purpose.FOLDER, rootDir, keccak256(bytes(name)), file, 0);
    }

    /// The three bad HEADs the reader reports INVALID (`FilesPageInvalidHeadsTest`) cannot be written here: a name
    /// record, another file's root and a subject as the HEAD target are refused by `FilesFinalValidator` code 8.
    function test_invalid_heads_are_refused_at_admission() public {
        bytes32 nameRec = Keys.recordFromHash(t.name, keccak256("bad.txt"));
        bytes32[3] memory targets = [nameRec, aRoot, bytes32(0)];
        string[3] memory names = ["bad.txt", "wrong.txt", "self.txt"];
        for (uint256 i; i < 3; ++i) {
            (Action[] memory a, bytes[] memory b) = _headPlacement(names[i], targets[i]);
            vm.expectRevert(
                abi.encodeWithSelector(
                    E_INDEX_CALL.selector,
                    abi.encodeWithSelector(E_FILES_FINAL.selector, uint8(8), uint8(2))
                )
            );
            this.execAsExternal(address(this), a, b);
        }
    }

    // ---- paging: limit, gasReserve, continuation, flags ---------------------------------------------------

    function _assertSameRows(
        IFilesPageReader.DirectoryPage[] memory pages,
        uint256 n,
        IFilesPageReader.Row[] memory all
    ) internal pure {
        uint256 k;
        for (uint256 i; i < n; ++i) {
            for (uint256 j; j < pages[i].rows.length; ++j) {
                assertLt(k, all.length, "no extra rows");
                assertEq(pages[i].rows[j].position, all[k].position, "no duplicate, no gap");
                assertEq(pages[i].rows[j].name, all[k].name);
                ++k;
            }
        }
        assertEq(k, all.length, "every row");
    }

    function test_limit_pages_resume_without_duplicates_or_gaps_and_flags() public view {
        IFilesPageReader.DirectoryPage memory full = _list(rootDir, _lens(p), F_ALL);
        assertTrue(full.startsAtOrigin && full.completeFromOrigin);
        assertEq(full.scanStatus, SCAN_EXHAUSTED);
        assertEq(full.next.length, 0);
        assertEq(full.selectedSoFar, 4);
        assertEq(full.scanned, full.rawTotal);
        (uint64 admissions,,,) = r.hot.counts();
        assertEq(full.observedCurrent, admissions);
        assertEq(full.frontier, admissions);
        (IFilesPageReader.DirectoryPage[] memory pages, uint256 n) =
            _drain(rootDir, _lens(p), _q(F_ALL, 0), 1, 30_000_000, 0, 10);
        assertEq(n, 4);
        _assertSameRows(pages, n, full.rows);
        uint256 scanned;
        for (uint256 i; i < n; ++i) {
            IFilesPageReader.DirectoryPage memory pg = pages[i];
            scanned += pg.scanned;
            assertEq(pg.inventoryPin, full.inventoryPin, "one inventory");
            assertEq(pg.startsAtOrigin, i == 0);
            assertFalse(pg.completeFromOrigin);
            assertEq(uint8(pg.listingCoverage), uint8(Coverage.PARTIAL), "never COMPLETE in pieces");
            assertTrue(pg.scopesComplete, "every page says the index vouches for the list");
            assertEq(pg.selectedSoFar, i + 1);
            assertEq(pg.scanStatus, i + 1 == n ? SCAN_EXHAUSTED : SCAN_LIMIT);
            assertEq(uint8(pg.q.status), uint8(Status.PRESENT));
        }
        assertEq(scanned, full.rawTotal, "the pages cover the scope list once");
        assertEq(pages[n - 1].next.length, 0);
    }

    function test_gas_reserve_stops_early_and_the_continuation_resumes() public {
        bytes32 dir = _folder(rootDir, "many");
        for (uint256 i; i < 6; ++i) {
            _file(address(this), dir, string.concat("f", vm.toString(i)), "x", true);
        }
        IFilesPageReader.DirectoryPage memory full = _list(dir, _lens(p), F_ALL);
        assertEq(full.rows.length, 6);
        // measure one row, then reserve all but about two rows of a 10M call
        uint256 g0 = gasleft();
        reader.listDirectory(dir, _lens(p), _q(F_ALL, 0), _unbound(), "", 1, 0);
        uint256 one = g0 - gasleft();
        g0 = gasleft();
        reader.listDirectory(dir, _lens(p), _q(F_ALL, 0), _unbound(), "", 2, 0);
        uint256 perRow = g0 - gasleft() - one;
        uint256 callGas = 10_000_000;
        uint256 reserve = callGas - one - perRow;
        (IFilesPageReader.DirectoryPage[] memory pages, uint256 n) =
            _drain(dir, _lens(p), _q(F_ALL, 0), 0, callGas, reserve, 12);
        assertGt(n, 1, "stopped early");
        _assertSameRows(pages, n, full.rows);
        for (uint256 i; i < n; ++i) {
            assertGt(pages[i].rows.length, 0, "progress on every page");
            assertEq(pages[i].scanStatus, i + 1 == n ? SCAN_EXHAUSTED : SCAN_GAS);
            assertFalse(pages[i].completeFromOrigin);
            assertEq(uint8(pages[i].listingCoverage), uint8(Coverage.PARTIAL));
            assertTrue(pages[i].scopesComplete);
        }
        assertEq(pages[0].next.length, 9 * 32);
        emit log_named_uint("gas-reserve pages over 6 rows", n);
    }

    function test_continuation_binding() public {
        IFilesPageReader.DirectoryPage memory first =
            reader.listDirectory(rootDir, _lens(p), _q(F_NAME, 0), _unbound(), "", 2, 0);
        bytes memory next = first.next;
        // another query: INVALID; a malformed continuation: INVALID
        IFilesPageReader.DirectoryPage memory pg =
            reader.listDirectory(rootDir, _lens(p), _q(F_ALL, 0), _unbound(), next, 2, 0);
        assertEq(uint8(pg.q.status), uint8(Status.INVALID));
        assertEq(pg.rows.length, 0);
        assertEq(uint8(pg.listingCoverage), uint8(Coverage.UNKNOWN));
        pg = reader.listDirectory(rootDir, _lens(p), _q(F_NAME, 0), _unbound(), hex"01", 2, 0);
        assertEq(uint8(pg.q.status), uint8(Status.INVALID));
        // a HEAD edit outside the selected scopes leaves the continuation valid
        (Action[] memory a, bytes[] memory b,) = EfsFiles.edit(t, fileA, aRoot, "alpha 2", 1);
        _exec(a, b);
        pg = reader.listDirectory(rootDir, _lens(p), _q(F_NAME, 0), _unbound(), next, 2, 0);
        assertEq(uint8(pg.q.status), uint8(Status.PRESENT));
        assertEq(pg.rows[0].name, "b.txt");
        assertLt(first.observedCurrent, pg.observedCurrent);
        // a mutation of a selected scope after the origin (a rename): BASIS_STALE
        (a, b) = EfsFiles.move(t, fileA, rootDir, "a.txt", 1, rootDir, "a2.txt", 0, true);
        _exec(a, b);
        pg = reader.listDirectory(rootDir, _lens(p), _q(F_NAME, 0), _unbound(), next, 2, 0);
        assertEq(uint8(pg.q.status), uint8(Status.BASIS_STALE));
        assertEq(pg.rows.length, 0);
        assertEq(pg.scanStatus, 0, "no scan ran");
    }

    function test_expected_basis_and_refusals() public view {
        BasisCommit memory b = reads.basis(address(r.ledger));
        IFilesPageReader.DirectoryPage memory pg =
            reader.listDirectory(rootDir, _lens(p), _q(F_NAME, 0), b, "", 0, 0);
        assertEq(uint8(pg.q.status), uint8(Status.PRESENT));
        assertEq(keccak256(abi.encode(pg.q.observed)), keccak256(abi.encode(b)), "basis echoed");
        b.indexGeneration += 1;
        pg = reader.listDirectory(rootDir, _lens(p), _q(F_NAME, 0), b, "", 0, 0);
        assertEq(uint8(pg.q.status), uint8(Status.BASIS_STALE));
        // tags are S3
        IFilesPageReader.Query memory q = _q(8, 0);
        pg = reader.listDirectory(rootDir, _lens(p), q, _unbound(), "", 0, 0);
        assertEq(uint8(pg.q.status), uint8(Status.UNSUPPORTED));
        q = _q(0, 0);
        q.tagConcept = keccak256("tag");
        pg = reader.listDirectory(rootDir, _lens(p), q, _unbound(), "", 0, 0);
        assertEq(uint8(pg.q.status), uint8(Status.UNSUPPORTED));
        // the lens bound
        pg = reader.listDirectory(rootDir, new bytes32[](0), _q(0, 0), _unbound(), "", 0, 0);
        assertEq(uint8(pg.q.status), uint8(Status.INVALID));
        pg = reader.listDirectory(rootDir, new bytes32[](65), _q(0, 0), _unbound(), "", 0, 0);
        assertEq(uint8(pg.q.status), uint8(Status.LIMIT_EXCEEDED));
        // 64 principals is one headsAt per candidate
        bytes32[] memory lens = new bytes32[](64);
        lens[63] = p;
        pg = reader.listDirectory(rootDir, lens, _q(F_ALL, 0), _unbound(), "", 0, 0);
        assertEq(pg.rows.length, 4);
        assertEq(pg.rows[3].headRecord, readmeChild);
    }

    function test_lookup_name_and_reader_identity() public view {
        (Qualified memory q, IFilesPageReader.Row memory row) =
            reader.lookupName(rootDir, keccak256("notes.txt"), _lens(p), _unbound());
        assertEq(uint8(q.status), uint8(Status.PRESENT));
        assertEq(row.name, "notes.txt");
        assertEq(row.headRecord, readmeChild);
        assertEq(row.targetKind, 2);
        (q, row) = reader.lookupName(rootDir, keccak256("c.txt"), _lens(p), _unbound());
        // removed (RELEASED) and nobody else's entry: the place is empty, proven
        assertEq(uint8(q.status), uint8(Status.ABSENT_PROVEN), "removed");
        (q, row) = reader.lookupName(rootDir, keccak256("zzz"), _lens(p), _unbound());
        assertEq(uint8(q.status), uint8(Status.ABSENT_PROVEN));
        assertEq(row.position, EfsFiles.folderPosition(rootDir, "zzz"));
        assertEq(reader.ledger(), address(r.ledger));
        assertEq(reader.layoutId(), r.hot.layoutId());
        (bytes32[] memory cb, bytes32[] memory ph) = reader.supportedProfiles();
        assertEq(cb[0], r.g.index.CALLBACK_PROFILE());
        assertEq(ph[0], r.g.index.PHYSICAL_PROFILE());
    }

    // ---- a file at an external location lists unchanged ------------------------------------------------

    /// docs/LARGE-FILES.md: a `files-external/1` record whose locator is a `web3://` URL, named by a form-1
    /// `files-root/1` revision and bound into a folder, lists like any file (the reader never reads the form).
    function test_an_external_location_file_lists_unchanged() public {
        bytes memory payload = "hello over web3";
        bytes memory locator =
            "web3://0x5a985f13345e820aa9618826b85f74c3986e1463:11155111/hello.txt";
        Action[] memory a = new Action[](2);
        bytes[] memory b = new bytes[](2);
        b[0] = EfsFiles.bytesBody("");
        a[0] = EfsFiles.publish(t.bytes_, b[0]);
        bytes32 sentinel = EfsFiles.recordId(t.bytes_, b[0]);
        b[1] = EfsFiles.externalBody(sentinel, payload.length, sha256(payload), locator, "");
        a[1] = EfsFiles.publish(t.external_, b[1]);
        bytes32 ext = EfsFiles.recordId(t.external_, b[1]);
        (Action[] memory fa, bytes[] memory fb, bytes32 file, bytes32 rev) =
            EfsFiles.createFileRef(t, p, docs, "web3 file", "hello.txt", ext, true);
        (a, b) = EfsFiles.concat(a, b, fa, fb);
        _exec(a, b);
        IFilesPageReader.DirectoryPage memory page = _list(docs, _lens(p), F_ALL);
        assertEq(page.rows.length, 1);
        IFilesPageReader.Row memory row = page.rows[0];
        assertEq(row.name, bytes("hello.txt"));
        assertEq(row.position, EfsFiles.folderPosition(docs, "hello.txt"));
        assertEq(row.target, file);
        assertEq(row.targetKind, 2);
        assertEq(row.headRecord, rev);
        assertEq(row.headRevision, 1);
        assertEq(row.headerWord0, file);
        assertEq(row.rowKind, ROW_ENTRY);
        assertEq(uint8(page.listingCoverage), uint8(Coverage.COMPLETE));
        // the file read after the page: the revision names the descriptor, which carries the locator
        (Status st,, bytes memory body,) = reads.record(address(r.ledger), row.headRecord);
        assertEq(uint8(st), uint8(Status.PRESENT));
        assertEq(body, EfsFiles.rootRefBody(file, ext));
        (, RecordHeader memory h, bytes memory d,) = reads.record(address(r.ledger), ext);
        assertEq(h.typeId, typeIds[T_EXTERNAL]);
        assertEq(d, b[1]);
    }

    // ---- EfsFiles ids agree with Keys ---------------------------------------------------------------------

    function test_efs_files_ids_match_keys() public view {
        bytes32 salt = keccak256("s");
        assertEq(EfsFiles.subjectId(p, salt), Keys.subject(p, salt));
        assertEq(EfsFiles.recordId(t.root, "body"), Keys.record(t.root, "body"));
        assertEq(
            EfsFiles.nameRecord(t.name, keccak256("n")), Keys.recordFromHash(t.name, keccak256("n"))
        );
        assertEq(
            EfsFiles.folderPosition(rootDir, "n"),
            Keys.position(Purpose.FOLDER, rootDir, keccak256("n"))
        );
        assertEq(EfsFiles.headPosition(fileA), Keys.position(Purpose.HEAD, fileA, 0));
        assertEq(EfsFiles.folderScope(p, rootDir), Keys.scope(p, Purpose.FOLDER, rootDir));
        assertEq(EfsFiles.directoryRecord(t.directory, p, keccak256("docs")), docs);
        assertEq(
            EfsFiles.directoryRecord(t.directory, p, keccak256("docs")),
            Keys.record(t.directory, abi.encode(p, keccak256("docs")))
        );
        assertEq(EfsFiles.directoryBody(p, keccak256("docs")), abi.encode(p, keccak256("docs")));
        assertEq(EfsFiles.bytesBody("x"), bytes.concat(sha256("x"), "x"));
        EfsFiles.Content memory c;
        assertEq(EfsFiles.contentBody(c).length, 320);
        c.media = "image/png";
        c.cipher = 1;
        assertEq(EfsFiles.contentBody(c).length, 320 + 9, "the media type is the rest of the body");
        assertEq(uint256(bytes32(_slice(EfsFiles.contentBody(c), 192))), 1, "word 6 is the cipher");
        assertEq(EfsFiles.externalBody(0, 1, 0, "ar://x", "").length, 7 * 32 + 6);
        bytes memory x = EfsFiles.externalBody(0, 1, 0, "ar://x", "image/png");
        assertEq(x.length, 7 * 32 + 6 + 9);
        assertEq(uint256(bytes32(_slice(x, 192))), 6, "word 6 is the locator length");
    }

    function test_efs_files_revision_and_span_encoders() public view {
        assertEq(EfsFiles.contentBody(0, 2, 5, 0, "").length, 320);
        assertEq(EfsFiles.contentBody(0, 2, 5, 0, "text/plain").length, 330);
        assertEq(EfsFiles.rootBody(fileA, "d"), bytes.concat(abi.encode(fileA, uint256(0)), "d"));
        assertEq(EfsFiles.rootRefBody(fileA, docs), abi.encode(fileA, uint256(1), docs));
        assertEq(
            EfsFiles.childRefBody(docs, fileA, docs), abi.encode(docs, fileA, uint256(1), docs)
        );
        assertEq(EfsFiles.spanBody(docs, docs, 9), abi.encode(docs, docs, uint256(9)));
    }

    /// The 32 bytes of `b` at `at`.
    function _slice(bytes memory b, uint256 at) internal pure returns (bytes32 w) {
        assembly ("memory-safe") {
            w := mload(add(add(b, 32), at))
        }
    }
}

/// @notice The reader-side HEAD law (§12.1) on a Realm WITHOUT `FilesFinalValidator`: a bad HEAD can only be on chain
///         where nothing judged it at admission (the validator refuses all three since §12.5), and the page reader
///         still reports each such file INVALID rather than dropping it (defence in depth).
contract FilesPageInvalidHeadsTest is FilesPageHarness {
    bytes32 internal fileA;
    bytes32 internal aRoot;

    function setUp() public {
        withoutValidator = true;
        _setUpFiles(keccak256("files-page/no-validator"));
        (fileA, aRoot) = _file(address(this), rootDir, "a.txt", "alpha", true);
    }

    /// CREATE, PUBLISH name, BIND(HEAD → `headTarget`, or the file subject itself when 0) unless `!withHead`,
    /// BIND(FOLDER, root, name → file): no unit judges the binds of this Realm, so any HEAD target lands.
    function _placeWithHead(string memory name, bytes32 headTarget, bool withHead)
        internal
        returns (bytes32 file)
    {
        bytes32 salt = keccak256(bytes(name));
        file = EfsFiles.subjectId(p, salt);
        uint256 n = withHead ? 4 : 3;
        Action[] memory a = new Action[](n);
        bytes[] memory b = new bytes[](n);
        a[0] = EfsFiles.create(salt);
        b[1] = bytes(name);
        a[1] = EfsFiles.publish(t.name, b[1]);
        if (withHead) {
            a[2] = EfsFiles.bind(Purpose.HEAD, file, 0, headTarget == 0 ? file : headTarget, 0);
        }
        a[n - 1] = EfsFiles.bind(Purpose.FOLDER, rootDir, keccak256(bytes(name)), file, 0);
        _exec(a, b);
    }

    function test_invalid_heads_are_reported_invalid_never_dropped() public {
        bytes32 nameRec = Keys.recordFromHash(t.name, keccak256("bad.txt"));
        bytes32 bad = _placeWithHead("bad.txt", nameRec, true); // a files-name/3 record as the HEAD target
        bytes32 wrong = _placeWithHead("wrong.txt", aRoot, true); // another file's root record
        bytes32 self = _placeWithHead("self.txt", 0, true); // a subject (itself) as the HEAD target
        bytes32 none = _placeWithHead("none.txt", 0, false); // no HEAD bound
        IFilesPageReader.DirectoryPage memory page = _list(rootDir, _lens(p), F_ALL);
        assertEq(page.rows.length, 5);
        assertEq(page.rows[0].target, fileA);
        assertEq(page.rows[0].rowKind, ROW_ENTRY);
        assertEq(page.rows[1].target, bad);
        assertEq(page.rows[1].rowKind, ROW_INVALID, "a name record is not a revision");
        assertEq(page.rows[1].headRecord, nameRec);
        assertEq(page.rows[2].target, wrong);
        assertEq(page.rows[2].rowKind, ROW_INVALID, "a root record of another file");
        assertEq(page.rows[2].headerWord0, fileA);
        assertEq(page.rows[3].target, self);
        assertEq(page.rows[3].rowKind, ROW_INVALID, "a subject HEAD target");
        assertEq(page.rows[4].target, none);
        assertEq(page.rows[4].rowKind, ROW_ENTRY, "no HEAD is not invalid");
        assertEq(page.rows[4].headRecord, 0);
        assertEq(page.rows[4].headRevision, 0);
        // the kinds filter never hides an INVALID file row behind a files filter
        page = reader.listDirectory(rootDir, _lens(p), _q(F_HEADER, 2), _unbound(), "", 0, 0);
        assertEq(page.rows.length, 5);
        (Qualified memory q, IFilesPageReader.Row memory row) =
            reader.lookupName(rootDir, keccak256("bad.txt"), _lens(p), _unbound());
        assertEq(uint8(q.status), uint8(Status.INVALID));
        assertEq(row.rowKind, ROW_INVALID);
    }
}
