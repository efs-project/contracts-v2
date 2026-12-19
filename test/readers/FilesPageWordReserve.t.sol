// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {TopicReadersBase} from "./TopicReadersBase.sol";
import {FilesPageReader} from "../../src/readers/FilesPageReader.sol";
import {Action} from "../../src/interfaces/Actions.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {BasisCommit, Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";

/// @notice The reader's stop at a bitmap word (issue 53). `FilesPageReader` checks the caller's `gasReserve` before
///         every word of a list's live bitmap it reads, and (as before) before every live entry. A stop leaves the
///         cursor at the first unexamined position and counts in `scanned` only what the page passed.
///
///         The fixture is one folder and two authors, so two scopes:
///
///           author A: 700 entries, live at 100 and 600      (words 0, 1 and a short final word; word 1 is empty)
///           author B: 270 entries, live at 260              (word 0 empty, a short final word)
///
///         so the reader can stop at a word at A 0, 256, 512 and B 0, 256, and at a live entry at A 100, 600 and
///         B 260. The tests do not depend on gas figures: they sweep the reserve downward in small steps under a fixed
///         gas, which visits every stop in order, and check each page they meet.
///
///         A page that holds `limit` rows may answer LIMIT, GAS or EXHAUSTED; only LIMIT promises a full page
///         (issue 56, the last two tests before the sweep).
contract FilesPageWordReserveTest is TopicReadersBase {
    uint256 internal constant A_COUNT = 700;
    uint256 internal constant B_COUNT = 270;
    uint256 internal constant CALL_GAS = 3_000_000;
    uint256 internal constant STEP = 200; // far less than one word read, so no stop is stepped over

    FilesPageReader internal files;
    address internal a = makeAddr("word-a");
    address internal b = makeAddr("word-b");
    bytes32 internal folder;
    bytes32[] internal l;

    /// A decoded continuation's place.
    struct Place {
        uint256 lensIndex;
        uint256 entryIndex;
        uint256 liveSeen;
        uint256 selected;
    }

    function setUp() public override {
        super.setUp();
        files = new FilesPageReader(
            address(r.ledger),
            address(views),
            address(reads),
            typeIds[T_NAME],
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
        folder = bytes32(uint256(uint160(a)));
        l = _lens2(a, b);
        _fill(a, "a", A_COUNT, 100, 600);
        _fill(b, "b", B_COUNT, 260, 260);
    }

    // ---- every stop, from the start --------------------------------------------------------------------------

    /// Every place the reader can stop at, met by lowering the reserve: the page is what the rule says (status,
    /// cursor, `scanned`, rows), and the page joined to the rest of the listing is the uninterrupted listing.
    function test_every_stop_from_the_start_joins_to_the_whole_listing() public {
        uint256[] memory met = _sweep("");
        uint256[8] memory want = [uint256(0), 100, 256, 512, 600, 1000, 1256, 1260];
        assertEq(met.length, want.length, "the stops met");
        for (uint256 i; i < want.length; ++i) {
            assertEq(met[i], want[i], "stops, in scan order (scope * 1000 + position)");
        }
    }

    /// The example of the rule: resume at 250, pass the empty tail of word 0 and the empty word 1, stop before
    /// 512. `scanned` is 262, no row, the cursor is at 512, and the page is not the end.
    function test_resume_at_250_passes_262_places_and_stops_before_512() public {
        bytes memory from = _at(0, 250, 1, 1); // one live entry (100) is behind the cursor
        uint256[] memory met = _sweep(from);
        uint256[7] memory want = [uint256(250), 256, 512, 600, 1000, 1256, 1260];
        assertEq(met.length, want.length, "the stops met");
        for (uint256 i; i < want.length; ++i) {
            assertEq(met[i], want[i], "stops, in scan order");
        }
        // the page that stops before 512, by its reserve (the sweep already checked it in general)
        IFilesPageReader.DirectoryPage memory page = _stopAt(from, 512);
        assertEq(page.scanStatus, SCAN_GAS);
        assertEq(page.scanned, 262, "6 places of word 0 and the 256 of word 1");
        assertEq(page.rows.length, 0);
        Place memory c = _place(page.next);
        assertEq(c.lensIndex, 0);
        assertEq(c.entryIndex, 512, "the first unexamined position");
        assertEq(c.liveSeen, 1, "no new live entry");
        assertEq(c.selected, 1);
        // and the stop before the resumed partial word itself: nothing passed
        page = _stopAt(from, 250);
        assertEq(page.scanStatus, SCAN_GAS);
        assertEq(page.scanned, 0, "a word not read is not counted");
        assertEq(keccak256(page.next), keccak256(from), "the cursor did not move");
    }

    // ---- no progress, an advancing empty page, the end -------------------------------------------------------

    /// A reserve that can never be met stops the reader before its first word: no row and nothing passed. That is
    /// "no progress", which `EfsRead.listWithin` refuses. The same reserve one scope on is an advancing page when
    /// the page finished a scope first.
    function test_no_progress_is_scanned_zero_and_a_finished_scope_counts() public view {
        IFilesPageReader.DirectoryPage memory page = _page("", type(uint256).max);
        assertEq(page.scanStatus, SCAN_GAS);
        assertEq(page.rows.length, 0);
        assertEq(page.scanned, 0);
        Place memory c = _place(page.next);
        assertEq(c.lensIndex, 0);
        assertEq(c.entryIndex, 0);

        // from A's last word with nothing live left in it, a page under a reserve it meets only while it is in A:
        // it finishes A (99 places, no row) and stops before B's first word. Empty, and advancing.
        bytes memory from = _at(0, 601, 2, 2);
        page = _stopAt(from, 1000);
        assertEq(page.scanStatus, SCAN_GAS);
        assertEq(page.rows.length, 0);
        assertEq(
            page.scanned, A_COUNT - 601, "the rest of A, finished before B's first word is tested"
        );
        c = _place(page.next);
        assertEq(c.lensIndex, 1);
        assertEq(c.entryIndex, 0);
        assertEq(c.liveSeen, 0);
    }

    /// Exhaustion wins: where no word is left to read, the page is the end whatever the reserve. An author with
    /// no entries is never tested, and neither is a cursor that already stands at the end of the last scope.
    function test_the_end_needs_no_reserve() public {
        IFilesPageReader.DirectoryPage memory page =
            _pageOf(_lens1(makeAddr("word-nobody")), "", type(uint256).max);
        assertTrue(page.q.status == Status.PRESENT);
        assertEq(page.scanStatus, SCAN_EXHAUSTED, "nothing to read: the end");
        assertEq(page.next.length, 0);

        page = _page(_at(1, B_COUNT, 1, 3), type(uint256).max);
        assertEq(page.scanStatus, SCAN_EXHAUSTED, "at the end of the last scope: the end");
        assertEq(page.rows.length, 0);
        assertEq(page.scanned, 0);
        assertEq(page.next.length, 0);
        assertEq(page.selectedSoFar, 3);
    }

    /// A cursor left at a word is bound to the basis like any other: a write by a listed author refuses it.
    function test_a_word_stop_cursor_is_refused_after_a_write() public {
        IFilesPageReader.DirectoryPage memory page = _stopAt("", 256);
        assertEq(_place(page.next).entryIndex, 256);
        assertTrue(_page(page.next, 0).q.status == Status.PRESENT, "it resumes");
        _attach(b, folder, "later.txt");
        assertTrue(_page(page.next, 0).q.status == Status.BASIS_STALE);
    }

    // ---- a full page (issue 56) ------------------------------------------------------------------------------

    /// A page that holds `limit` rows is not always a LIMIT page. The reserve is tested before the next word,
    /// ahead of the live entry that would answer LIMIT, so a full page can answer GAS; LIMIT still means exactly
    /// `limit` rows. With `limit` 1 the stops from the start are, in order: before word 0 and before the entry at
    /// 100 (GAS, no row), before words 1 and 2 (GAS with the one row: a full page), then the entry at 600 (LIMIT).
    /// The resume of each, without a limit or a reserve, returns the rest and ends.
    function test_a_full_page_can_answer_gas() public view {
        IFilesPageReader.DirectoryPage memory tail = _page("", 0);
        assertEq(tail.rows.length, 3);
        uint256[5] memory wantKey = [uint256(0), 100, 256, 512, 600];
        uint8[5] memory wantStatus = [SCAN_GAS, SCAN_GAS, SCAN_GAS, SCAN_GAS, SCAN_LIMIT];
        uint256[5] memory wantRows = [uint256(0), 0, 1, 1, 1];
        uint256 n;
        uint256 lastKey = type(uint256).max;
        for (uint256 reserve = CALL_GAS;; reserve -= STEP) {
            IFilesPageReader.DirectoryPage memory page = _limited(l, "", 1, reserve);
            assertTrue(page.q.status == Status.PRESENT);
            Place memory c = _place(page.next);
            uint256 key = c.lensIndex * 1000 + c.entryIndex;
            if (key != lastKey) {
                lastKey = key;
                assertLt(n, 5, "one stop more than the rule has");
                assertEq(key, wantKey[n], "stops, in scan order");
                assertEq(page.scanStatus, wantStatus[n], "the answer at this stop");
                assertEq(page.rows.length, wantRows[n], "rows at this stop");
                assertEq(page.scanned, key, "scanned is what the page passed");
                assertEq(page.selectedSoFar, wantRows[n]);
                if (wantRows[n] == 1) assertEq(page.rows[0].name, tail.rows[0].name);
                IFilesPageReader.DirectoryPage memory rest = _page(page.next, 0);
                assertEq(rest.scanStatus, SCAN_EXHAUSTED, "the resume ends the listing");
                assertEq(rest.next.length, 0);
                assertEq(page.rows.length + rest.rows.length, 3, "the rest of the rows");
                assertEq(rest.rows[rest.rows.length - 1].name, tail.rows[2].name);
                assertEq(page.scanned + rest.scanned, tail.scanned, "scanned sums to the whole");
                assertEq(rest.selectedSoFar, 3);
                ++n;
            }
            if (page.scanStatus == SCAN_LIMIT) break;
        }
        assertEq(n, 5, "every stop was met");
    }

    /// The third answer of a full page: the end. One author with a live entry at 10 and then only released ones,
    /// past a word boundary (300 entries). With `limit` 1 the page that stops before the last word is full and
    /// answers GAS; its resume passes the released tail, returns no row and ends. With gas to spare the one page
    /// is full and answers EXHAUSTED. LIMIT is never the answer here: no live entry is left to stop at.
    function test_a_full_page_before_a_released_tail_ends_exhausted() public {
        address c3 = makeAddr("word-c");
        _fill(c3, "c", 300, 10, 10);
        bytes32[] memory only = _lens1(c3);
        uint256[3] memory wantKey = [uint256(0), 10, 256];
        uint256[3] memory wantRows = [uint256(0), 0, 1];
        uint256 n;
        uint256 lastKey = type(uint256).max;
        for (uint256 reserve = CALL_GAS;; reserve -= STEP) {
            IFilesPageReader.DirectoryPage memory page = _limited(only, "", 1, reserve);
            assertTrue(page.q.status == Status.PRESENT);
            if (page.scanStatus == SCAN_EXHAUSTED) {
                assertEq(page.rows.length, 1, "a full page that is the end");
                assertEq(page.scanned, 300);
                assertEq(page.next.length, 0);
                assertEq(page.selectedSoFar, 1);
                break;
            }
            assertEq(page.scanStatus, SCAN_GAS, "never LIMIT");
            uint256 key = _place(page.next).entryIndex;
            if (key == lastKey) continue;
            lastKey = key;
            assertLt(n, 3, "one stop more than the rule has");
            assertEq(key, wantKey[n], "stops, in scan order");
            assertEq(page.rows.length, wantRows[n], "rows at this stop");
            assertEq(page.scanned, key);
            // the resume, with the same limit and without one: the rest, and the end
            for (uint32 limit; limit < 2; ++limit) {
                IFilesPageReader.DirectoryPage memory rest = _limited(only, page.next, limit, 0);
                assertEq(rest.scanStatus, SCAN_EXHAUSTED, "the resume ends the listing");
                assertEq(rest.rows.length, 1 - wantRows[n], "no new row after a full page");
                assertEq(rest.scanned, 300 - key, "the released tail is passed");
                assertEq(rest.next.length, 0);
                assertEq(rest.selectedSoFar, 1);
            }
            ++n;
        }
        assertEq(n, 3, "every stop was met");
    }

    // ---- the sweep -------------------------------------------------------------------------------------------

    /// Pages from `from` under `CALL_GAS`, the reserve lowered by `STEP` each time until the listing ends. Returns
    /// the distinct stops met, in order, as scope * 1000 + position. Every page met is checked against the rule.
    function _sweep(bytes memory from) internal view returns (uint256[] memory met) {
        IFilesPageReader.DirectoryPage memory tail = _page(from, 0);
        assertEq(tail.scanStatus, SCAN_EXHAUSTED);
        Place memory start;
        if (from.length != 0) start = _place(from);
        met = new uint256[](16);
        uint256 n;
        uint256 lastKey = type(uint256).max;
        for (uint256 reserve = CALL_GAS;; reserve -= STEP) {
            IFilesPageReader.DirectoryPage memory page = _page(from, reserve);
            assertTrue(page.q.status == Status.PRESENT);
            if (page.scanStatus == SCAN_EXHAUSTED) break;
            assertEq(page.scanStatus, SCAN_GAS);
            Place memory c = _place(page.next);
            uint256 key = c.lensIndex * 1000 + c.entryIndex;
            if (key == lastKey) continue;
            assertTrue(
                lastKey == type(uint256).max || key > lastKey, "a lower reserve goes further"
            );
            lastKey = key;
            met[n++] = key;
            // the page: what it passed, what it found, where it stands
            assertEq(page.scanned, _distance(start, c), "scanned is what the page passed");
            assertEq(page.rows.length, _liveBetween(start, c), "the live entries it passed");
            assertEq(c.liveSeen, _liveBelow(c.lensIndex, c.entryIndex), "liveSeen");
            assertEq(
                c.selected, start.selected + page.rows.length, "selected moves only with a row"
            );
            assertEq(page.selectedSoFar, c.selected);
            // joined to the rest, it is the uninterrupted listing
            IFilesPageReader.DirectoryPage memory rest = _page(page.next, 0);
            assertEq(rest.scanStatus, SCAN_EXHAUSTED);
            assertEq(page.rows.length + rest.rows.length, tail.rows.length, "rows");
            for (uint256 i; i < tail.rows.length; ++i) {
                bytes memory name =
                    i < page.rows.length ? page.rows[i].name : rest.rows[i - page.rows.length].name;
                assertEq(name, tail.rows[i].name, "the same rows in the same order");
            }
            assertEq(page.scanned + rest.scanned, tail.scanned, "scanned sums to the whole");
            assertEq(rest.selectedSoFar, tail.selectedSoFar);
        }
        assembly {
            mstore(met, n)
        }
    }

    /// The page from `from` that stops at `key` (scope * 1000 + position), found by lowering the reserve.
    function _stopAt(bytes memory from, uint256 key)
        internal
        view
        returns (IFilesPageReader.DirectoryPage memory page)
    {
        for (uint256 reserve = CALL_GAS;; reserve -= STEP) {
            page = _page(from, reserve);
            require(page.scanStatus == SCAN_GAS, "the listing ended before that stop");
            Place memory c = _place(page.next);
            if (c.lensIndex * 1000 + c.entryIndex == key) return page;
        }
    }

    // ---- helpers ---------------------------------------------------------------------------------------------

    function _page(bytes memory from, uint256 reserve)
        internal
        view
        returns (IFilesPageReader.DirectoryPage memory)
    {
        return _pageOf(l, from, reserve);
    }

    function _pageOf(bytes32[] memory authors, bytes memory from, uint256 reserve)
        internal
        view
        returns (IFilesPageReader.DirectoryPage memory)
    {
        return _limited(authors, from, 0, reserve);
    }

    /// The same page with a row limit (0 = none).
    function _limited(bytes32[] memory authors, bytes memory from, uint32 limit, uint256 reserve)
        internal
        view
        returns (IFilesPageReader.DirectoryPage memory)
    {
        BasisCommit memory unpinned;
        return files.listDirectory{gas: CALL_GAS}(
            folder, authors, IFilesPageReader.Query(7, 0, 3), unpinned, from, limit, reserve
        );
    }

    function _place(bytes memory next) internal pure returns (Place memory c) {
        (,,,,, c.lensIndex, c.entryIndex, c.liveSeen, c.selected) = abi.decode(
            next, (uint256, bytes32, bytes32, uint256, uint256, uint256, uint256, uint256, uint256)
        );
    }

    /// A continuation of this listing at a chosen place: a real one (the stop before the first word) with its
    /// place rewritten. The reader binds a continuation to the query and the basis, not to where it stands.
    function _at(uint256 lensIndex, uint256 entryIndex, uint256 liveSeen, uint256 selected)
        internal
        view
        returns (bytes memory)
    {
        bytes memory real = _page("", type(uint256).max).next;
        (uint256 version, bytes32 query, bytes32 set, uint256 generation, uint256 origin,,,,) = abi.decode(
            real, (uint256, bytes32, bytes32, uint256, uint256, uint256, uint256, uint256, uint256)
        );
        return abi.encode(
            version, query, set, generation, origin, lensIndex, entryIndex, liveSeen, selected
        );
    }

    /// Is position `e` of scope `i` live in this fixture.
    function _live(uint256 i, uint256 e) internal pure returns (bool) {
        return i == 0 ? e == 100 || e == 600 : e == 260;
    }

    function _liveBelow(uint256 i, uint256 e) internal pure returns (uint256 n) {
        if (i == 0) return (e > 100 ? 1 : 0) + (e > 600 ? 1 : 0);
        return e > 260 ? 1 : 0;
    }

    /// The places between two cursors, and the live entries among them.
    function _distance(Place memory from, Place memory to) internal pure returns (uint256) {
        return
            (to.lensIndex * A_COUNT + to.entryIndex) - (from.lensIndex * A_COUNT + from.entryIndex);
    }

    function _liveBetween(Place memory from, Place memory to) internal pure returns (uint256) {
        uint256 upTo =
            to.lensIndex == 0 ? _liveBelow(0, to.entryIndex) : 2 + _liveBelow(1, to.entryIndex);
        uint256 behind = from.lensIndex == 0
            ? _liveBelow(0, from.entryIndex)
            : 2 + _liveBelow(1, from.entryIndex);
        return upTo - behind;
    }

    /// `who` states `count` files in the folder and releases all but `keep1` and `keep2`.
    function _fill(address who, string memory tag, uint256 count, uint256 keep1, uint256 keep2)
        internal
    {
        for (uint256 i; i < count; ++i) {
            _attach(who, folder, _name(tag, i));
        }
        for (uint256 base; base < count; base += 32) {
            uint256 m;
            Action[] memory release = new Action[](32);
            for (uint256 i = base; i < base + 32 && i < count; ++i) {
                if (i == keep1 || i == keep2) continue;
                (Action[] memory one,) = EfsFiles.remove(folder, _name(tag, i), 1);
                release[m++] = one[0];
            }
            assembly {
                mstore(release, m)
            }
            if (m != 0) _execAs(who, release, new bytes[](m));
        }
    }

    function _name(string memory tag, uint256 i) internal pure returns (bytes memory) {
        return bytes(string.concat(tag, "-", vm.toString(i), ".txt"));
    }
}
