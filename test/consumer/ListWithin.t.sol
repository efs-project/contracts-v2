// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {FaultyReads} from "../harness/doubles/FaultyReads.sol";
import {FilesPageReader, E_FILES_READ} from "../../src/readers/FilesPageReader.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action} from "../../src/interfaces/Actions.sol";
import {IIndexReads} from "../../src/interfaces/IIndexReads.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {BasisCommit, Coverage, Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsRead, E_EFS_HIDDEN, E_EFS_NOT_WHOLE, E_EFS_READ} from "../../src/lib/EfsRead.sol";

/// The library's listing calls behind external functions, so a test can cap their gas and expect their reverts.
contract ListProbe {
    function list(
        EfsRead.Realm memory r,
        bytes32 place,
        bytes32[] memory l,
        bytes memory continuation,
        uint32 maxRows
    )
        external
        view
        returns (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped)
    {
        return EfsRead.list(r, place, l, continuation, maxRows);
    }

    function listWithin(
        EfsRead.Realm memory r,
        bytes32 place,
        bytes32[] memory l,
        bytes memory continuation,
        uint32 maxRows,
        uint256 gasReserve
    )
        external
        view
        returns (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped, bool done)
    {
        return EfsRead.listWithin(r, place, l, continuation, maxRows, gasReserve);
    }

    function entry(EfsRead.Realm memory r, bytes32 place, bytes memory name, bytes32[] memory l)
        external
        view
        returns (bytes32 target, bool isFile)
    {
        return EfsRead.entry(r, place, name, l);
    }
}

/// A Files page reader that serves the page a test sets, whatever it is asked: the library's own checks, apart from
/// any gas. It records the reserve it was handed.
contract SetPages {
    IFilesPageReader.DirectoryPage internal page;

    function set(IFilesPageReader.DirectoryPage memory p) external {
        delete page;
        page.q = p.q;
        for (uint256 i; i < p.rows.length; ++i) {
            page.rows.push(p.rows[i]);
        }
        page.next = p.next;
        page.scanned = p.scanned;
        page.scanStatus = p.scanStatus;
        page.scopesComplete = p.scopesComplete;
    }

    function listDirectory(
        bytes32,
        bytes32[] calldata,
        IFilesPageReader.Query calldata q,
        BasisCommit calldata,
        bytes calldata,
        uint32,
        uint256 gasReserve
    ) external view returns (IFilesPageReader.DirectoryPage memory p) {
        require(q.kinds == 3, "asked for rows other than directories and files");
        require(gasReserve == 777, "the caller's reserve was not passed through");
        return page;
    }
}

/// @notice `EfsRead.listWithin` (issue 32): a folder page for a caller with a gas budget.
///
///         The folder of the issue: 64 authors are listed. The first hides 32 names. The last has a file behind each
///         of those names and one more, which is the only entry the authors show. The other 62 say nothing. To find
///         the one visible entry the reader must examine the 32 entries behind the hidden names, each of which
///         costs a look at every earlier author's word on that name, and none of which gives a row.
///
///         `EfsRead.list` keeps no gas back, so under a cap smaller than the whole walk it runs out and reverts with
///         nothing. `listWithin` under the same cap returns pages: empty ones that move on, then the entry.
///         The caps here are fractions of the walk's own measured cost, so the suite does not depend on a gas
///         schedule. The figures it logs are for this folder on this build, cold (every account a read touches is
///         cooled before each call), one run.
///
///         Controls: the same folder after the first author RELEASES the 32 names instead of hiding them (the
///         entries behind show, and `list` with one row answers under the cap), and a lookup of one name, which
///         never walks the folder.
contract ListWithinTest is TopicReadersBase {
    uint256 internal constant AUTHORS = 64;
    uint256 internal constant HIDDEN = 32;
    bytes internal constant VISIBLE = "visible.txt";

    LensReader internal lens;
    FilesPageReader internal files;
    ListProbe internal probe;
    address[] internal who;
    bytes32[] internal l;
    bytes32 internal folder;
    bytes32 internal visibleFile;

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        files = _filesReader(address(r.ledger));
        probe = new ListProbe();
        who = _authorsN("list-within", AUTHORS);
        l = _lensOf(who);
        folder = bytes32(uint256(uint160(who[0])));

        // the last author has a file under each of 32 names, and one more
        for (uint256 i; i < HIDDEN; ++i) {
            _attach(who[AUTHORS - 1], folder, _name(i));
        }
        visibleFile = _attach(who[AUTHORS - 1], folder, VISIBLE);
        // the first author hides those 32 names: a "not this" where they never had an entry (the name records
        // exist by now, which a first "not this" needs)
        Action[] memory hide = new Action[](HIDDEN);
        for (uint256 i; i < HIDDEN; ++i) {
            (Action[] memory one,) = EfsFiles.hide(folder, _name(i), 0);
            hide[i] = one[0];
        }
        _execAs(who[0], hide, new bytes[](HIDDEN));
    }

    // ---- the issue's folder ------------------------------------------------------------------------------------

    function test_list_runs_out_where_listWithin_pages_to_the_entry() public {
        EfsRead.Realm memory rm = _realm();
        uint256 whole = _wholeWalk(rm);
        uint256 cap = whole / 2;
        uint256 reserve = cap / 4;
        emit log_named_uint("gas of the whole walk, one call, cold", whole);
        emit log_named_uint("gas cap of each paged call", cap);
        emit log_named_uint("gas reserve handed to the reader", reserve);

        // `list` with one row under the cap: out of gas, no reason, no continuation
        _coolAll();
        (bool ok, bytes memory ret) = address(probe).staticcall{gas: cap}(
            abi.encodeCall(ListProbe.list, (rm, folder, l, "", 1))
        );
        assertFalse(ok, "list runs out of gas under the cap");
        // what comes back is not a page: nothing at all, or the reader's error for the read that ran out
        assertTrue(
            ret.length == 0 || bytes4(ret) == E_FILES_READ.selector, "no page and no continuation"
        );
        // the same with the reserve at zero through the new function: the reserve is what makes the difference
        _coolAll();
        (ok, ret) = address(probe).staticcall{gas: cap}(
            abi.encodeCall(ListProbe.listWithin, (rm, folder, l, "", 1, 0))
        );
        assertFalse(ok, "no reserve, no page");
        assertTrue(ret.length == 0 || bytes4(ret) == E_FILES_READ.selector);

        // `listWithin` under the same cap: pages
        bytes memory next;
        uint256 pages;
        uint256 emptyPages;
        IFilesPageReader.Row[] memory rows;
        bool done;
        while (!done) {
            assertLt(pages, 16, "the walk ends");
            _coolAll();
            uint256 g = gasleft();
            (ok, ret) = address(probe).staticcall{gas: cap}(
                abi.encodeCall(ListProbe.listWithin, (rm, folder, l, next, 1, reserve))
            );
            emit log_named_uint("gas of a paged call", g - gasleft());
            assertTrue(ok, "a page comes back under the cap");
            uint256 skipped;
            IFilesPageReader.Row[] memory got;
            bytes memory was = next;
            (got, next, skipped, done) =
                abi.decode(ret, (IFilesPageReader.Row[], bytes, uint256, bool));
            ++pages;
            assertEq(skipped, 0);
            assertEq(done, next.length == 0, "done exactly when there is nowhere to go on");
            if (got.length == 0) {
                // empty but advancing: not done, and a continuation that moved
                assertFalse(done, "an empty page of this folder is never the last word");
                assertTrue(keccak256(next) != keccak256(was), "the continuation moved");
                assertEq(rows.length, 0, "the empty pages come before the entry");
                ++emptyPages;
            } else {
                assertEq(rows.length, 0, "one entry in all");
                rows = got;
            }
        }
        emit log_named_uint("pages", pages);
        emit log_named_uint("pages with no row", emptyPages);
        assertGt(emptyPages, 0, "at least one page had no row and moved on");
        assertEq(rows.length, 1, "the walk found the one entry the authors show");
        assertEq(rows[0].name, VISIBLE);
        assertEq(rows[0].target, visibleFile);

        // the exact-name lookup never walks: under the same cap it answers for the visible name and for a hidden one
        _coolAll();
        (bytes32 target, bool isFile) = probe.entry{gas: cap}(rm, folder, VISIBLE, l);
        assertEq(target, visibleFile);
        assertTrue(isFile);
        _coolAll();
        vm.expectPartialRevert(E_EFS_HIDDEN.selector); // the first author hides it
        probe.entry{gas: cap}(rm, folder, _name(3), l);
    }

    /// The control: the first author releases the 32 names. A released head is no entry of their list and hides
    /// nothing, so the 33 files behind all show and `list` with one row answers under the cap that defeated it.
    function test_control_released_names_do_not_cost_a_walk() public {
        EfsRead.Realm memory rm = _realm();
        uint256 cap = _wholeWalk(rm) / 2;
        Action[] memory release = new Action[](HIDDEN);
        for (uint256 i; i < HIDDEN; ++i) {
            (Action[] memory one,) = EfsFiles.remove(folder, _name(i), 1);
            release[i] = one[0];
        }
        _execAs(who[0], release, new bytes[](HIDDEN));

        _coolAll();
        (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped) =
            probe.list{gas: cap}(rm, folder, l, "", 1);
        assertEq(rows.length, 1, "the first entry behind");
        assertEq(rows[0].name, _name(0));
        assertGt(next.length, 0, "and there are more");
        assertEq(skipped, 0);
        // the lookup of a name that was hidden now gives the file behind it
        _coolAll();
        (bytes32 target, bool isFile) = probe.entry{gas: cap}(rm, folder, _name(3), l);
        assertTrue(isFile);
        assertTrue(target != bytes32(0));
        // and the whole folder, in pages of the new function, is the 33 files
        uint256 total;
        bool done;
        next = "";
        while (!done) {
            assertLt(total, 40);
            (rows, next, skipped, done) = probe.listWithin(rm, folder, l, next, 8, 1_000_000);
            total += rows.length;
        }
        assertEq(total, HIDDEN + 1);
    }

    /// What an entry costs is mostly what the authors listed before its own say about its name: the same walk with
    /// only the first and the last author listed (the same 32 hidden names, the same one row) is several times
    /// cheaper. So a reserve is sized for the caller's own list of authors, not for the folder.
    function test_the_walk_costs_by_the_authors_listed_before_the_entry() public {
        EfsRead.Realm memory rm = _realm();
        uint256 all = _wholeWalk(rm);
        bytes32[] memory two = new bytes32[](2);
        (two[0], two[1]) = (l[0], l[AUTHORS - 1]);
        _coolAll();
        uint256 g = gasleft();
        (IFilesPageReader.Row[] memory rows,,, bool done) =
            probe.listWithin(rm, folder, two, "", 1, 0);
        uint256 few = g - gasleft();
        assertEq(rows.length, 1);
        assertEq(rows[0].name, VISIBLE);
        assertTrue(done);
        emit log_named_uint("whole walk, 64 authors listed, cold", all);
        emit log_named_uint("whole walk, 2 authors listed, cold", few);
        emit log_named_uint("per entry behind a hidden name, 64 listed", all / (HIDDEN + 1));
        emit log_named_uint("per entry behind a hidden name, 2 listed", few / (HIDDEN + 1));
        emit log_named_uint(
            "per entry, per author listed in between", (all - few) / ((HIDDEN + 1) * (AUTHORS - 2))
        );
        assertGt(all, 4 * few, "the authors in between are most of the cost");
    }

    /// With gas to spare and no reserve the two functions give the same page.
    function test_the_same_page_as_list() public view {
        EfsRead.Realm memory rm = _realm();
        (IFilesPageReader.Row[] memory a, bytes memory an, uint256 ask) =
            probe.list(rm, folder, l, "", 0);
        (IFilesPageReader.Row[] memory b, bytes memory bn, uint256 bsk, bool done) =
            probe.listWithin(rm, folder, l, "", 0, 0);
        assertEq(keccak256(abi.encode(a, an, ask)), keccak256(abi.encode(b, bn, bsk)));
        assertEq(b.length, 1);
        assertTrue(done);
        assertEq(bn.length, 0);
    }

    // ---- the named cases ---------------------------------------------------------------------------------------

    /// Exhausted: a folder nobody wrote to is one page, done, with no rows. That, and only that, is an empty folder.
    function test_exhausted_an_empty_folder_is_done_with_no_rows() public {
        bytes32 empty = bytes32(uint256(uint160(makeAddr("nobody wrote here"))));
        (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped, bool done) =
            probe.listWithin(_realm(), empty, l, "", 1, 1_000_000);
        assertEq(rows.length, 0);
        assertEq(next.length, 0);
        assertEq(skipped, 0);
        assertTrue(done);
    }

    /// No progress: a reserve the reader can never have left stops it before the first thing it would read. The page
    /// would hand back the place it started from, so it is refused, at the start of the folder and from a
    /// continuation. (Before issue 53 the reader tested the reserve only at a live entry, so from the start it
    /// first passed the first author's 32 places, which hold no entry, and came back with an empty page that had
    /// moved. It now tests before every word of a list, and stops at once.)
    function test_no_progress_is_refused() public {
        EfsRead.Realm memory rm = _realm();
        bytes memory stuck =
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_FOLDER, Status.LIMIT_EXCEEDED);
        vm.expectRevert(stuck);
        probe.listWithin(rm, folder, l, "", 1, type(uint256).max);

        bytes memory next = _firstPage(rm);
        vm.expectRevert(stuck);
        probe.listWithin(rm, folder, l, next, 1, type(uint256).max);
        // the same continuation with a reserve the call can meet goes on
        (,,, bool done) = probe.listWithin(rm, folder, l, next, 1, 1_000_000);
        assertTrue(done, "the rest of the walk, with gas to spare");
    }

    /// Stale continuation: a listed author's list changes between two pages. The second page is refused; it is not
    /// an empty page and not the end.
    function test_a_stale_continuation_is_refused() public {
        EfsRead.Realm memory rm = _realm();
        bytes memory next = _firstPage(rm);
        _attach(who[AUTHORS - 1], folder, "later.txt");
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_FOLDER, Status.BASIS_STALE)
        );
        probe.listWithin(rm, folder, l, next, 1, 1_000_000);
    }

    /// An index that does not vouch for every author's list: refused, whatever the reserve would have made of it.
    function test_an_incomplete_list_is_never_an_empty_page() public {
        FaultyReads fi = new FaultyReads(ILedgerHot(address(r.ledger)).index());
        FaultyReads fl = new FaultyReads(address(r.ledger));
        _arm(fl, ILedgerHot.index.selector, 0, uint256(uint160(address(fi))));
        _arm(fi, IIndexReads.coverage.selector, 0, uint256(Coverage.PARTIAL));
        EfsRead.Realm memory rm = _realm();
        rm.lens = new LensReader(address(fl), address(views), address(reads));
        rm.pages = _filesReader(address(fl));
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_WHOLE.selector, folder));
        probe.listWithin(rm, folder, l, "", 1, 1_000_000);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_WHOLE.selector, folder));
        probe.listWithin(rm, folder, l, "", 1, 0);
    }

    /// The library's own reading of a page, with a reader that serves what the test sets: skipped rows, an empty
    /// page that moved, a page that did not, a reader's refusal, and the two answers that contradict themselves.
    function test_what_the_library_makes_of_each_page() public {
        SetPages canned = new SetPages();
        EfsRead.Realm memory rm = _realm();
        rm.pages = IFilesPageReader(address(canned));
        IFilesPageReader.DirectoryPage memory p;
        p.q.status = Status.PRESENT;
        p.scopesComplete = true;

        // skipped: an ENTRY, a row the reader marks INVALID, an ENTRY; the listing is done
        p.rows = new IFilesPageReader.Row[](3);
        (p.rows[0].name, p.rows[0].rowKind) = (bytes("a.txt"), 1);
        (p.rows[1].name, p.rows[1].rowKind) = (bytes("broken"), 4);
        (p.rows[2].name, p.rows[2].rowKind) = (bytes("b.txt"), 1);
        p.scanStatus = SCAN_EXHAUSTED;
        p.scanned = 3;
        canned.set(p);
        (IFilesPageReader.Row[] memory rows, bytes memory next, uint256 skipped, bool done) =
            probe.listWithin(rm, folder, l, "", 0, 777);
        assertEq(rows.length, 2);
        assertEq(rows[0].name, "a.txt");
        assertEq(rows[1].name, "b.txt");
        assertEq(skipped, 1);
        assertTrue(done);
        assertEq(next.length, 0);

        // the folder's only row is one the library skips: done, no rows, and NOT an empty folder
        p.rows = new IFilesPageReader.Row[](1);
        (p.rows[0].name, p.rows[0].rowKind) = (bytes("broken"), 4);
        p.scanned = 1;
        canned.set(p);
        (rows, next, skipped, done) = probe.listWithin(rm, folder, l, "", 0, 777);
        assertEq(rows.length, 0);
        assertTrue(done);
        assertEq(skipped, 1, "a caller that reads rows alone would call this folder empty");

        // a page of nothing but a skipped row that stopped for gas: no rows, one skipped, not done
        p.rows = new IFilesPageReader.Row[](1);
        (p.rows[0].name, p.rows[0].rowKind) = (bytes("broken"), 4);
        p.scanStatus = SCAN_GAS;
        p.scanned = 1;
        p.next = hex"01";
        canned.set(p);
        (rows, next, skipped, done) = probe.listWithin(rm, folder, l, "", 0, 777);
        assertEq(rows.length, 0);
        assertEq(skipped, 1);
        assertFalse(done);
        assertEq(next, hex"01");

        // empty but advancing: no row, five entries passed, a continuation
        p.rows = new IFilesPageReader.Row[](0);
        p.scanned = 5;
        canned.set(p);
        (rows, next, skipped, done) = probe.listWithin(rm, folder, l, "", 0, 777);
        assertEq(rows.length, 0);
        assertEq(skipped, 0);
        assertFalse(done);
        assertEq(next, hex"01");

        // no progress: no row, nothing passed
        p.scanned = 0;
        canned.set(p);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_FOLDER, Status.LIMIT_EXCEEDED)
        );
        probe.listWithin(rm, folder, l, "", 0, 777);
        // the same stop for the row limit is no progress either
        p.scanStatus = SCAN_LIMIT;
        canned.set(p);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_FOLDER, Status.LIMIT_EXCEEDED)
        );
        probe.listWithin(rm, folder, l, "", 0, 777);

        // a reader that stopped early and gives nowhere to go on, and one that finished and gives somewhere
        bytes memory unknown =
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_FOLDER, Status.UNKNOWN);
        p.scanStatus = SCAN_GAS;
        p.scanned = 5;
        p.next = "";
        canned.set(p);
        vm.expectRevert(unknown);
        probe.listWithin(rm, folder, l, "", 0, 777);
        p.scanStatus = SCAN_EXHAUSTED;
        p.next = hex"01";
        canned.set(p);
        vm.expectRevert(unknown);
        probe.listWithin(rm, folder, l, "", 0, 777);

        // a refusal is the reader's status, never a page
        p.q.status = Status.BASIS_STALE;
        p.next = "";
        canned.set(p);
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_FOLDER, Status.BASIS_STALE)
        );
        probe.listWithin(rm, folder, l, "", 0, 777);
        // and a page the index does not vouch for is not whole
        p.q.status = Status.PRESENT;
        p.scopesComplete = false;
        canned.set(p);
        vm.expectRevert(abi.encodeWithSelector(E_EFS_NOT_WHOLE.selector, folder));
        probe.listWithin(rm, folder, l, "", 0, 777);
    }

    // ---- A released stretch (issues 32 and 53) ----------------------------------------------------------------

    uint256 internal constant RELEASED = 1024; // four words of the list's live bitmap
    /// Measured on prague: 6,269 gas a word averaged over these four (the first word boundary costs about 7,900,
    /// each further word about 5,730, of which 24 is the reserve test). The ceiling is loose on purpose.
    uint256 internal constant EMPTY_WORD_CEILING = 12_000;
    uint256 internal constant STRETCH_GAS = 2_000_000;

    /// The sparse control. One author states 1,024 files and releases them, then keeps one. The reader passes the
    /// released places a word of 256 at a time and tests the caller's reserve before each word, so:
    ///   - the walk costs by the released entries (about 5,730 gas for each further word, 22 an entry);
    ///   - a reserve the call can never meet stops the reader before the first word: nothing passed, refused;
    ///   - a reserve it meets for a while stops it INSIDE the stretch, at a word, with an empty page that moved on,
    ///     and the pages after it reach the live file. No page walks the whole stretch on a reserve it has not got.
    /// Before issue 53 the reader tested the reserve only at a live entry: the second case passed all 1,024 places
    /// and the third could not happen.
    function test_a_released_stretch_stops_at_the_reserve() public {
        EfsRead.Realm memory rm = _realm();
        (bytes32 dense, bytes32[] memory denseAuthor) = _stretch("dense", 0);
        (bytes32 sparse, bytes32[] memory sparseAuthor) = _stretch("sparse", RELEASED);

        // what the stretch costs: the same one row, with and without 1,024 released places before it
        uint256 without = _oneRow(rm, dense, denseAuthor);
        uint256 with_ = _oneRow(rm, sparse, sparseAuthor);
        uint256 perWord = (with_ - without) / (RELEASED / 256);
        emit log_named_uint("list, one row, nothing released before it (gas)", without);
        emit log_named_uint("list, one row, 1,024 released before it (gas)", with_);
        emit log_named_uint("  for each empty word of 256 released entries (gas)", perWord);
        assertGt(with_, without, "a released stretch is not free to pass");
        assertLt(perWord, EMPTY_WORD_CEILING);

        // a reserve never met (50,000,000 against a call given 2,000,000): the reader passes nothing
        IFilesPageReader.DirectoryPage memory page = _stretchPage(sparse, sparseAuthor, 50_000_000);
        assertEq(page.scanStatus, SCAN_GAS);
        assertEq(page.rows.length, 0);
        assertEq(page.scanned, 0, "stopped before the first word of the stretch");
        _coolAll();
        vm.expectRevert(
            abi.encodeWithSelector(E_EFS_READ.selector, EfsRead.WHAT_FOLDER, Status.LIMIT_EXCEEDED)
        );
        probe.listWithin{gas: STRETCH_GAS}(rm, sparse, sparseAuthor, "", 1, 50_000_000);

        // lower the reserve until a page moves: it stops inside the stretch, at a word, and has no row
        uint256 reserve = STRETCH_GAS;
        do {
            reserve -= 2_000;
            page = _stretchPage(sparse, sparseAuthor, reserve);
        } while (page.scanned == 0);
        assertEq(page.scanStatus, SCAN_GAS);
        assertEq(page.rows.length, 0);
        assertLt(page.scanned, RELEASED, "the page stopped inside the stretch");
        assertEq(page.scanned % 256, 0, "at a word");
        emit log_named_uint("places passed by the first page that moves", page.scanned);

        // the same through the library (it spends some gas before the reader starts, so its threshold is lower):
        // lower the reserve until the first page is not refused. That page is empty and has moved on.
        bytes memory next;
        IFilesPageReader.Row[] memory rows;
        bool done;
        bool moved;
        while (!moved) {
            reserve -= 2_000;
            _coolAll();
            try probe.listWithin{gas: STRETCH_GAS}(
                rm, sparse, sparseAuthor, "", 1, reserve
            ) returns (
                IFilesPageReader.Row[] memory r0, bytes memory n0, uint256, bool d0
            ) {
                (rows, next, done, moved) = (r0, n0, d0, true);
            } catch (bytes memory why) {
                assertEq(
                    why,
                    abi.encodeWithSelector(
                        E_EFS_READ.selector, EfsRead.WHAT_FOLDER, Status.LIMIT_EXCEEDED
                    )
                );
            }
        }
        assertEq(rows.length, 0, "an empty page");
        assertFalse(done, "that is not the end");
        assertGt(next.length, 0);
        // the pages after it, with room for a few more words each, reach the live file
        reserve -= 20_000;
        uint256 pages = 1;
        uint256 found;
        while (!done) {
            assertLt(pages, 12);
            _coolAll();
            (rows, next,, done) =
                probe.listWithin{gas: STRETCH_GAS}(rm, sparse, sparseAuthor, next, 1, reserve);
            ++pages;
            for (uint256 i; i < rows.length; ++i) {
                assertEq(rows[i].name, bytes("live.txt"));
                ++found;
            }
        }
        assertEq(found, 1, "the one live file, once");
        emit log_named_uint("pages to cross the stretch and finish", pages);
    }

    /// One page of the reader over `home`, every account cold, under `STRETCH_GAS`.
    function _stretchPage(bytes32 home, bytes32[] memory author, uint256 reserve)
        internal
        returns (IFilesPageReader.DirectoryPage memory)
    {
        _coolAll();
        BasisCommit memory unpinned;
        return files.listDirectory{gas: STRETCH_GAS}(
            home, author, IFilesPageReader.Query(7, 0, 3), unpinned, "", 1, reserve
        );
    }

    /// One author's own folder: `released` files stated and released, then one live file. Returns the folder and
    /// the author as a list of one.
    function _stretch(string memory label, uint256 released)
        internal
        returns (bytes32 home, bytes32[] memory author)
    {
        address a = makeAddr(string.concat("stretch-", label));
        home = bytes32(uint256(uint160(a)));
        for (uint256 i; i < released; ++i) {
            _attach(a, home, _name(i));
        }
        _attach(a, home, "live.txt");
        for (uint256 at; at < released; at += 32) {
            Action[] memory release = new Action[](32);
            for (uint256 i; i < 32; ++i) {
                (Action[] memory one,) = EfsFiles.remove(home, _name(at + i), 1);
                release[i] = one[0];
            }
            _execAs(a, release, new bytes[](32));
        }
        author = _lens1(a);
    }

    /// The gas of `list` for one row, every account cold; the row is the live file.
    function _oneRow(EfsRead.Realm memory rm, bytes32 home, bytes32[] memory author)
        internal
        returns (uint256 used)
    {
        _coolAll();
        uint256 g = gasleft();
        (IFilesPageReader.Row[] memory rows,,) = probe.list(rm, home, author, "", 1);
        used = g - gasleft();
        assertEq(rows.length, 1);
        assertEq(rows[0].name, bytes("live.txt"));
    }

    // ---- helpers -----------------------------------------------------------------------------------------------

    function _name(uint256 i) internal pure returns (bytes memory) {
        return bytes(string.concat("h-", vm.toString(i), ".txt"));
    }

    /// The gas of the whole walk in one call with no cap: the reader passes every entry and returns the one row.
    function _wholeWalk(EfsRead.Realm memory rm) internal returns (uint256 used) {
        _coolAll();
        uint256 g = gasleft();
        (IFilesPageReader.Row[] memory rows,,, bool done) =
            probe.listWithin(rm, folder, l, "", 1, 0);
        used = g - gasleft();
        assertEq(rows.length, 1);
        assertEq(rows[0].name, VISIBLE);
        assertTrue(done);
    }

    /// A first page that stops part of the way, and its continuation.
    function _firstPage(EfsRead.Realm memory rm) internal returns (bytes memory next) {
        uint256 cap = _wholeWalk(rm) / 2;
        _coolAll();
        IFilesPageReader.Row[] memory rows;
        bool done;
        (rows, next,, done) = probe.listWithin{gas: cap}(rm, folder, l, "", 1, cap / 4);
        assertEq(rows.length, 0);
        assertFalse(done);
        assertGt(next.length, 0);
    }

    function _arm(FaultyReads f, bytes4 selector, uint16 word, uint256 value) internal {
        f.setFault(selector, FaultyReads.Fault(f.SET_WORD(), word, false, bytes32(0), value));
    }

    function _coolAll() internal {
        _cool();
        vm.cool(address(files));
        vm.cool(address(lens));
        vm.cool(address(probe));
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
}
