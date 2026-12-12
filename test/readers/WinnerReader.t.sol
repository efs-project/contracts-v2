// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {Vm, VmSafe} from "forge-std/Vm.sol";
import {WinnerBase} from "./WinnerBase.sol";
import {FaultyReads} from "../harness/doubles/FaultyReads.sol";
import {WinnerReader} from "../../src/readers/WinnerReader.sol";
import {E_TOPIC_INCONSISTENT} from "../../src/readers/TopicReaderBase.sol";
import {
    IWinnerReader,
    WinnerBounds,
    WinnerBy,
    WinnerInfo,
    WinnerPick,
    WinnerQuery
} from "../../src/interfaces/IWinnerReader.sol";
import {Purpose} from "../../src/interfaces/Actions.sol";
import {BasisCommit, Coverage, Status} from "../../src/interfaces/Results.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {ILedgerViews} from "../../src/interfaces/ILedgerViews.sol";
import {IIndexReads} from "../../src/interfaces/IIndexReads.sol";

/// @notice `WinnerReader` beyond the table: what it refuses, what a continuation is bound to, how the bounds stop a
///         call, that two entries naming one file are one candidate, the listed authors in Lens order, names and
///         files with more than 64 authors, and the bound on the work of one call.
///
///         The scene of most tests, at `place`: bob names F1 and saves r1 on it, carol names F2 and saves r2 on it,
///         then dave saves r1b on F1. So F1 has the newest save: the name shows F1 through bob's entry, at dave's
///         version.
contract WinnerReaderTest is WinnerBase {
    /// The words of a continuation: five head words, then the state.
    uint256 internal constant W_VERSION = 0;
    uint256 internal constant W_QUERY = 1;
    uint256 internal constant W_EXECUTION_SET = 2;
    uint256 internal constant W_GENERATION = 3;
    uint256 internal constant W_ORIGIN = 4;
    uint256 internal constant W_PHASE = 5;
    uint256 internal constant W_NAME_OPEN = 6;
    uint256 internal constant W_NAME_HI = 7;
    uint256 internal constant W_NAME_FOUND = 8;
    uint256 internal constant W_FILE_LIST = 9;
    uint256 internal constant W_FILE_HI = 10;
    uint256 internal constant W_FILE_FOUND = 11;
    uint256 internal constant W_ENTRY_BY = 12;
    uint256 internal constant W_CAND_ADMISSION = 15;
    uint256 internal constant W_SAVE_REVISION = 24;
    uint256 internal constant WORDS = 33;

    /// The fixed calls of one call (the gate 5, the lists' recipes at most 3, then the listed authors at the name
    /// 1 or the heads of the two lists a continuation left open 2) and the most calls one read makes.
    uint256 internal constant FIXED_CALLS = 10;
    uint256 internal constant CALLS_PER_READ = 4;

    address internal dave = makeAddr("winner/dave");
    address internal erin = makeAddr("winner/erin");
    bytes32 internal place;
    bytes32 internal f1;
    bytes32 internal f2;
    bytes32 internal r1;
    bytes32 internal r1b;
    bytes32 internal r2;

    function setUp() public override {
        super.setUp();
        place = _place("scene");
        f1 = _file("f1");
        f2 = _file("f2");
        r1 = _revision(f1, "r1");
        r1b = _revision(f1, "r1b");
        r2 = _revision(f2, "r2");
        _enter(bob, place, f1);
        _save(bob, f1, r1);
        _enter(carol, place, f2);
        _save(carol, f2, r2);
        _save(dave, f1, r1b);
    }

    function _q(bytes32 at, bool folderStep, bool everyone)
        internal
        pure
        returns (WinnerQuery memory)
    {
        return WinnerQuery(at, ROLE, folderStep, everyone);
    }

    function _call(WinnerQuery memory q, bytes32[] memory lens, bytes memory cont, uint32 budget)
        internal
        view
        returns (WinnerInfo memory info, WinnerPick memory e, WinnerPick memory v)
    {
        return winner.winnerAt(q, lens, _unbound(), cont, _bounds(budget, 0));
    }

    /// A refusal: the status as data, nothing read, nothing to continue, no pick.
    function _refusal(WinnerInfo memory info, Status want, string memory what) internal pure {
        assertEq(uint8(info.q.status), uint8(want), what);
        assertEq(info.scanStatus, 0, string.concat(what, ": no scan status"));
        assertEq(info.reads, 0, string.concat(what, ": no reads"));
        assertEq(info.next.length, 0, string.concat(what, ": no continuation"));
    }

    function _refused(
        WinnerQuery memory q,
        bytes32[] memory lens,
        bytes memory cont,
        Status want,
        string memory what
    ) internal view {
        (WinnerInfo memory info, WinnerPick memory e, WinnerPick memory v) = _call(q, lens, cont, 0);
        _refusal(info, want, what);
        assertEq(uint8(e.status), uint8(Status.UNKNOWN), string.concat(what, ": no entry"));
        assertEq(uint8(v.status), uint8(Status.UNKNOWN), string.concat(what, ": no version"));
        assertEq(e.target, bytes32(0), string.concat(what, ": no entry target"));
    }

    function _refusedFile(
        bytes32 file,
        bool everyone,
        bytes32[] memory lens,
        bytes memory cont,
        Status want,
        string memory what
    ) internal view {
        (WinnerInfo memory info, WinnerPick memory v) =
            winner.versionAt(file, everyone, lens, _unbound(), cont, _bounds(0, 0));
        _refusal(info, want, what);
        assertEq(uint8(v.status), uint8(Status.UNKNOWN), string.concat(what, ": no version"));
    }

    function _poke(bytes memory c, uint256 word, uint256 value)
        internal
        pure
        returns (bytes memory out)
    {
        out = bytes.concat(c);
        assembly ("memory-safe") {
            mstore(add(add(out, 32), mul(word, 32)), value)
        }
    }

    function _peek(bytes memory c, uint256 word) internal pure returns (uint256 v) {
        assembly ("memory-safe") {
            v := mload(add(add(c, 32), mul(word, 32)))
        }
    }

    function _cut(bytes memory c, uint256 length) internal pure returns (bytes memory out) {
        out = new bytes(length);
        for (uint256 i; i < length && i < c.length; ++i) {
            out[i] = c[i];
        }
    }

    /// The scene's answer.
    function _scene(Paged memory got) internal view {
        assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
        assertEq(got.entry.target, f1, "F1 has the newest save");
        assertEq(got.entry.principalId, _pid(bob), "bob's entry names it");
        assertEq(got.entry.by, WinnerBy.SAVE);
        assertTrue(got.entry.fromEveryone);
        assertEq(uint8(got.version.status), uint8(Status.PRESENT));
        assertEq(got.version.target, r1b, "dave's save is the newest");
        assertEq(got.version.principalId, _pid(dave));
        assertEq(got.version.by, WinnerBy.SAVE);
    }

    function test_once_exhausted_picks_ignore_appended_continuation() public view {
        WinnerQuery memory q = _q(place, false, true);
        bytes32[] memory lens = _none();
        (WinnerInfo memory first,,) = _call(q, lens, "", 2);
        (WinnerInfo memory vFirst,) =
            winner.versionAt(f1, true, lens, _unbound(), "", _bounds(1, 0));
        assertGt(first.next.length, 0);
        assertGt(vFirst.next.length, 0);
        // Even a genuine same-query continuation appended to calldata must not resume the read.
        bytes memory input =
            abi.encodeCall(IWinnerReader.winnerAtOnce, (q, lens, _unbound(), _bounds(0, 0)));
        (bool ok, bytes memory out) = address(winner).staticcall(bytes.concat(input, first.next));
        assertTrue(ok, "a name read from origin");
        (WinnerInfo memory i, WinnerPick memory e, WinnerPick memory v) =
            abi.decode(out, (WinnerInfo, WinnerPick, WinnerPick));
        assertTrue(i.startsAtOrigin);
        assertEq(i.scanStatus, SCAN_EXHAUSTED);
        assertEq(i.next.length, 0);
        assertEq(e.target, f1);
        assertEq(v.target, r1b);
        input = abi.encodeCall(
            IWinnerReader.versionAtOnce, (f1, true, lens, _unbound(), _bounds(0, 0))
        );
        (ok, out) = address(winner).staticcall(bytes.concat(input, vFirst.next));
        assertTrue(ok, "a file read from origin");
        (i, v) = abi.decode(out, (WinnerInfo, WinnerPick));
        assertTrue(i.startsAtOrigin);
        assertEq(i.scanStatus, SCAN_EXHAUSTED);
        assertEq(i.next.length, 0);
        assertEq(v.target, r1b);
    }

    function test_once_reverts_instead_of_returning_a_refused_or_partial_pick() public {
        WinnerQuery memory q = _q(place, false, true);
        bytes32[] memory lens = _none();
        for (uint256 i; i < 3; ++i) {
            WinnerBounds memory b = i == 0
                ? _bounds(1, 0)
                : i == 1 ? _bounds(0, 1) : WinnerBounds(0, 0, type(uint256).max);
            bytes memory reason = abi.encodeWithSelector(
                IWinnerReader.E_WINNER_INCOMPLETE.selector,
                Status.PRESENT,
                i == 2 ? SCAN_GAS : SCAN_LIMIT
            );
            vm.expectRevert(reason);
            winner.winnerAtOnce(q, lens, _unbound(), b);
            vm.expectRevert(reason);
            winner.versionAtOnce(f1, true, lens, _unbound(), b);
        }
        q.everyone = false;
        bytes memory refused = abi.encodeWithSelector(
            IWinnerReader.E_WINNER_INCOMPLETE.selector, Status.INVALID, uint8(0)
        );
        vm.expectRevert(refused);
        winner.winnerAtOnce(q, lens, _unbound(), _bounds(0, 0));
        vm.expectRevert(refused);
        winner.versionAtOnce(f1, false, lens, _unbound(), _bounds(0, 0));
    }

    function test_once_absent_is_exhausted_and_distinct_from_unfinished() public {
        (WinnerInfo memory i, WinnerPick memory e,) = winner.winnerAtOnce(
            _q(_place("silent"), false, true), _none(), _unbound(), _bounds(0, 0)
        );
        assertEq(i.scanStatus, SCAN_EXHAUSTED);
        assertEq(uint8(e.status), uint8(Status.ABSENT_PROVEN));
    }

    function test_once_cold_gas_within_the_read_bound() public {
        WinnerQuery memory q = _q(place, false, true);
        bytes32[] memory lens = _none();
        BasisCommit memory expected = _unbound();
        WinnerBounds memory b = _bounds(0, 0);
        _cool();
        vm.cool(address(winner));
        uint256 g = gasleft();
        (WinnerInfo memory i,,) = winner.winnerAtOnce(q, lens, expected, b);
        g -= gasleft();
        assertEq(i.reads, 8);
        assertLe(g, GAS_FIXED + GAS_PER_READ * i.reads);
        console2.log("winnerAtOnce cold (two files, three savers)", g);
        _cool();
        vm.cool(address(winner));
        g = gasleft();
        (i,) = winner.versionAtOnce(f1, true, lens, expected, b);
        g -= gasleft();
        assertEq(i.reads, 3);
        assertLe(g, GAS_FIXED + GAS_PER_READ * i.reads);
        console2.log("versionAtOnce cold (two savers)", g);
    }

    function test_the_scene() public view {
        Paged memory got = _winnerAt(place, false, _none(), true, 0, 0);
        _scene(got);
        assertEq(got.calls, 1);
        // the name's list and its 2 entries; F2's list and its 1 saver; F1's list and its 2 savers
        assertEq(got.reads, 8, "reads");
        assertEq(got.entry.admission, _admission(bob, Purpose.FOLDER, place, ROLE));
        assertEq(got.version.admission, _admission(dave, Purpose.HEAD, f1, 0));
        assertEq(got.version.revision, 1);
    }

    // ---- refusals --------------------------------------------------------------------------------------------

    function test_an_empty_lens_without_everyone_is_invalid() public view {
        _refused(_q(place, false, false), _none(), "", Status.INVALID, "winnerAt");
        _refusedFile(f1, false, _none(), "", Status.INVALID, "versionAt");
        // with everyone, an empty Lens is a read
        _scene(_winnerAt(place, false, _none(), true, 0, 0));
    }

    function test_more_than_64_listed_authors_is_refused() public {
        bytes32[] memory lens = _lensOf(_authorsN("many", 65));
        _refused(_q(place, false, true), lens, "", Status.LIMIT_EXCEEDED, "winnerAt");
        _refusedFile(f1, true, lens, "", Status.LIMIT_EXCEEDED, "versionAt");
        bytes32[] memory most = _lensOf(_authorsN("many", 64));
        _scene(_winnerAt(place, false, most, true, 0, 0));
    }

    function test_an_expected_basis_of_another_execution_set_is_stale() public view {
        (WinnerInfo memory info,,) = _call(_q(place, false, true), _none(), "", 0);
        BasisCommit memory pin = info.q.observed;
        (info,,) = winner.winnerAt(_q(place, false, true), _none(), pin, "", _bounds(0, 0));
        assertEq(uint8(info.q.status), uint8(Status.PRESENT), "the observed basis is accepted");
        assertEq(info.scanStatus, SCAN_EXHAUSTED);
        pin.executionSet = ~pin.executionSet;
        WinnerPick memory e;
        (info, e,) = winner.winnerAt(_q(place, false, true), _none(), pin, "", _bounds(0, 0));
        _refusal(info, Status.BASIS_STALE, "another execution set");
        assertEq(uint8(e.status), uint8(Status.UNKNOWN));
        WinnerPick memory v;
        (info, v) = winner.versionAt(f1, true, _none(), pin, "", _bounds(0, 0));
        _refusal(info, Status.BASIS_STALE, "another execution set, a file");
        assertEq(uint8(v.status), uint8(Status.UNKNOWN));
    }

    // ---- continuations ---------------------------------------------------------------------------------------

    /// A continuation is good for its own query only: the place, the name, the step's kind, everyone, the Lens in
    /// order and the read are all part of it.
    function test_a_continuation_of_another_query_is_refused() public {
        bytes32[] memory lens = _lens2(alice, erin);
        (WinnerInfo memory info,,) = _call(_q(place, false, true), lens, "", 1);
        assertEq(info.scanStatus, SCAN_LIMIT, "one read does not finish the scene");
        bytes memory next = info.next;
        assertEq(next.length, WORDS * 32, "a continuation's length");

        _refused(_q(_place("other"), false, true), lens, next, Status.INVALID, "another place");
        _refused(
            WinnerQuery(place, keccak256("other"), false, true),
            lens,
            next,
            Status.INVALID,
            "another name"
        );
        _refused(_q(place, true, true), lens, next, Status.INVALID, "a folder step");
        _refused(_q(place, false, false), lens, next, Status.INVALID, "without everyone");
        _refused(
            _q(place, false, true), _lens2(erin, alice), next, Status.INVALID, "the Lens reordered"
        );
        _refused(_q(place, false, true), _lens1(alice), next, Status.INVALID, "a shorter Lens");
        _refused(_q(place, false, true), _none(), next, Status.INVALID, "no Lens");
        _refusedFile(f1, true, lens, next, Status.INVALID, "the other read");

        // and a file's continuation
        (WinnerInfo memory fileInfo,) =
            winner.versionAt(f1, true, lens, _unbound(), "", _bounds(2, 0));
        assertEq(fileInfo.scanStatus, SCAN_LIMIT, "two reads do not finish F1");
        _refusedFile(f2, true, lens, fileInfo.next, Status.INVALID, "another file");
        _refusedFile(f1, true, _lens1(alice), fileInfo.next, Status.INVALID, "a file, another Lens");
        _refused(_q(place, false, true), lens, fileInfo.next, Status.INVALID, "a file's, at a name");

        // the query it was made for reads on to the scene's answer
        (info,,) = _call(_q(place, false, true), lens, next, 0);
        assertEq(uint8(info.q.status), uint8(Status.PRESENT));
        assertEq(info.scanStatus, SCAN_EXHAUSTED);
        assertFalse(info.startsAtOrigin, "a continued call does not start at the origin");
        _scene(_winnerAt(place, false, lens, true, 1, 0));
    }

    /// A continuation that is not one, or that holds a state its lists cannot be in, is refused as data.
    function test_a_malformed_continuation_is_refused() public view {
        WinnerQuery memory q = _q(place, false, true);
        (WinnerInfo memory info,,) = _call(q, _none(), "", 1);
        bytes memory next = info.next; // the name's list is open, nothing of it read
        assertEq(_peek(next, W_PHASE), 1);
        assertEq(_peek(next, W_NAME_OPEN), 1);
        assertEq(_peek(next, W_NAME_HI), 2, "the name's two authors are unread");

        _refused(q, _none(), _cut(next, 1), Status.INVALID, "one byte");
        _refused(q, _none(), _cut(next, 32), Status.INVALID, "one word");
        _refused(q, _none(), _cut(next, next.length - 1), Status.INVALID, "a byte short");
        _refused(q, _none(), _cut(next, next.length - 32), Status.INVALID, "a word short");
        _refused(q, _none(), _cut(next, next.length + 32), Status.INVALID, "a word long");
        _refused(q, _none(), _poke(next, W_VERSION, 2), Status.INVALID, "another version");
        _refused(q, _none(), _poke(next, W_QUERY, 7), Status.INVALID, "another query hash");
        _refused(q, _none(), _poke(next, W_PHASE, 0), Status.INVALID, "phase 0");
        _refused(q, _none(), _poke(next, W_PHASE, 4), Status.INVALID, "phase 4");
        _refused(q, _none(), _poke(next, W_NAME_OPEN, 2), Status.INVALID, "name open 2");
        _refused(q, _none(), _poke(next, W_NAME_HI, 3), Status.INVALID, "a cursor past the list");
        _refused(
            q,
            _none(),
            _poke(next, W_NAME_HI, type(uint256).max),
            Status.INVALID,
            "a cursor past every list"
        );
        _refused(q, _none(), _poke(next, W_NAME_FOUND, 3), Status.INVALID, "more found than BOUND");
        _refused(q, _none(), _poke(next, W_NAME_FOUND, 1), Status.INVALID, "found in nothing read");
        _refused(q, _none(), _poke(next, W_FILE_LIST, 3), Status.INVALID, "file list 3");
        _refused(q, _none(), _poke(next, W_ENTRY_BY, 4), Status.INVALID, "chosen in no known way");
        _refused(
            q,
            _none(),
            _poke(next, W_CAND_ADMISSION, type(uint64).max),
            Status.INVALID,
            "an admission the chain has not made"
        );
        _refused(
            q,
            _none(),
            _poke(next, W_SAVE_REVISION, uint256(type(uint64).max) + 1),
            Status.INVALID,
            "a revision too wide"
        );
        // a state another phase needs: no file list in the file phase, no entry in the lens phase
        _refused(q, _none(), _poke(next, W_PHASE, 3), Status.INVALID, "the file phase, no file");
        _refused(q, _none(), _poke(next, W_PHASE, 2), Status.INVALID, "the lens phase, no entry");
        _refusedFile(f1, true, _none(), _cut(next, 31), Status.INVALID, "a file, 31 bytes");

        // a file's list: the third one-read call has opened F2's list (1 saver)
        (info,,) = _call(q, _none(), next, 1);
        (info,,) = _call(q, _none(), info.next, 1);
        bytes memory mid = info.next;
        assertEq(_peek(mid, W_FILE_LIST), 2, "a file's list is open");
        assertEq(_peek(mid, W_FILE_HI), 1);
        _refused(
            q, _none(), _poke(mid, W_FILE_HI, 2), Status.INVALID, "a file cursor past the list"
        );
        _refused(q, _none(), _poke(mid, W_FILE_FOUND, 2), Status.INVALID, "more savers than BOUND");
        _refused(q, _none(), _poke(mid, W_FILE_FOUND, 1), Status.INVALID, "a saver in nothing read");
        // the head words say which chain state it was made in
        _refused(
            q, _none(), _poke(next, W_EXECUTION_SET, 7), Status.BASIS_STALE, "another execution set"
        );
        _refused(
            q,
            _none(),
            _poke(next, W_GENERATION, _peek(next, W_GENERATION) + 1),
            Status.BASIS_STALE,
            "another generation"
        );
        _refused(
            q,
            _none(),
            _poke(next, W_ORIGIN, _peek(next, W_ORIGIN) - 1),
            Status.BASIS_STALE,
            "an older state"
        );
        _refused(
            q,
            _none(),
            _poke(_poke(mid, W_PHASE, 3), 14, 7),
            Status.INVALID,
            "the file phase, another file"
        );
        // untouched, both read on
        (info,,) = _call(q, _none(), mid, 0);
        assertEq(info.scanStatus, SCAN_EXHAUSTED);
    }

    /// Every call of one read sees one state of the chain: anything admitted in between refuses the continuation.
    function test_a_continuation_goes_stale_when_the_chain_moves() public {
        WinnerQuery memory q = _q(place, false, true);
        (WinnerInfo memory info,,) = _call(q, _none(), "", 3);
        assertEq(info.scanStatus, SCAN_LIMIT);
        (WinnerInfo memory fileInfo,) =
            winner.versionAt(f1, true, _none(), _unbound(), "", _bounds(1, 0));
        assertEq(fileInfo.scanStatus, SCAN_LIMIT);
        _file("an unrelated subject"); // one admission, about nothing the read touches
        _refused(q, _none(), info.next, Status.BASIS_STALE, "the chain moved");
        _refusedFile(
            f1, true, _none(), fileInfo.next, Status.BASIS_STALE, "the chain moved, a file"
        );
        // a new read from the origin answers
        _scene(_winnerAt(place, false, _none(), true, 3, 0));
    }

    // ---- the bounds ------------------------------------------------------------------------------------------

    /// The gas reserve stops a call exactly as the budget does: after the first read, with the continuation a
    /// budget of one read leaves, and the read goes on to the same answer.
    function test_the_gas_reserve_stops_a_call_with_the_same_continuation() public view {
        WinnerQuery memory q = _q(place, false, true);
        (WinnerInfo memory byBudget,,) = _call(q, _none(), "", 1);
        (WinnerInfo memory byGas, WinnerPick memory e, WinnerPick memory v) =
            winner.winnerAt(q, _none(), _unbound(), "", WinnerBounds(0, 0, type(uint256).max));
        assertEq(uint8(byGas.q.status), uint8(Status.PRESENT));
        assertEq(byGas.scanStatus, SCAN_GAS, "stopped by the reserve");
        assertEq(byBudget.scanStatus, SCAN_LIMIT, "stopped by the budget");
        assertEq(byGas.reads, 1, "a call always makes its first read");
        assertEq(keccak256(byGas.next), keccak256(byBudget.next), "the same continuation");
        _unfinished(byGas, e);
        _unfinished(byGas, v);
        // read on with the reserve only: one read a call, to the scene's answer
        bytes memory next = byGas.next;
        uint256 calls = 1;
        uint256 reads = 1;
        while (true) {
            WinnerInfo memory info;
            (info, e, v) = winner.winnerAt(
                q, _none(), _unbound(), next, WinnerBounds(0, 0, type(uint256).max)
            );
            ++calls;
            reads += info.reads;
            if (info.scanStatus == SCAN_EXHAUSTED) break;
            assertEq(info.scanStatus, SCAN_GAS);
            assertGt(info.reads, 0, "progress");
            next = info.next;
        }
        Paged memory got;
        (got.entry, got.version) = (e, v);
        _scene(got);
        assertGe(calls, 4, "several calls");
        assertGe(reads, 8, "never fewer reads than the one-call read");
    }

    function test_a_page_above_64_is_64_and_the_answer_never_depends_on_the_bounds() public view {
        Paged memory got = _winnerAt(place, false, _none(), true, 0, 0);
        uint16[5] memory pages = [uint16(1), 2, 64, 65, type(uint16).max];
        uint32[6] memory budgets = [uint32(0), 1, 2, 3, 7, type(uint32).max];
        for (uint256 i; i < pages.length; ++i) {
            for (uint256 j; j < budgets.length; ++j) {
                Paged memory again = _winnerAt(place, false, _none(), true, budgets[j], pages[i]);
                _samePick(again.entry, got.entry, "the same entry");
                _samePick(again.version, got.version, "the same version");
                if (pages[i] >= 64 && (budgets[j] == 0 || budgets[j] > 8)) {
                    assertEq(again.calls, 1, "one call when nothing stops it");
                    assertEq(again.reads, 8);
                }
            }
        }
    }

    // ---- one candidate per file ------------------------------------------------------------------------------

    /// Rule 5 in both orders: when no candidate has a save, the newest BOUND entry answers, a file or a folder,
    /// wherever the list's order puts it.
    function test_with_no_save_the_newest_entry_answers_file_or_folder() public {
        bytes32 at = _place("no-save");
        bytes32 bare = _file("bare");
        bytes32 dir = _directory("no-save/dir");
        _enter(carol, at, bare);
        _enter(bob, at, dir);
        Paged memory got = _winnerAt(at, false, _none(), true, 0, 0);
        assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
        assertEq(got.entry.target, dir, "the folder entry is the newer");
        assertEq(got.entry.targetKind, 1);
        assertEq(got.entry.by, WinnerBy.PLACEMENT);
        assertEq(got.entry.principalId, _pid(bob));
        assertEq(uint8(got.version.status), uint8(Status.NOT_APPLICABLE));

        _enter(carol, at, bare); // a re-bind: the file entry is now the newer, and it is read after the folder
        got = _winnerAt(at, false, _none(), true, 0, 0);
        assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
        assertEq(got.entry.target, bare, "the file entry is the newer");
        assertEq(got.entry.targetKind, 2);
        assertEq(got.entry.by, WinnerBy.PLACEMENT);
        assertEq(got.entry.principalId, _pid(carol));
        assertEq(uint8(got.version.status), uint8(Status.ABSENT_PROVEN), "a file nobody saved");
        // the same in pieces
        for (uint32 budget = 1; budget < 5; ++budget) {
            Paged memory again = _winnerAt(at, false, _none(), true, budget, 1);
            _samePick(again.entry, got.entry, "in pieces: the same entry");
            _samePick(again.version, got.version, "in pieces: the same version");
        }
    }

    /// Two entries naming one file are one candidate: its savers are read once, and its entry is the newest of the
    /// entries naming it, also when that one is read after the other.
    function test_two_entries_naming_one_file_are_one_candidate() public {
        bytes32 at = _place("twice");
        _enter(bob, at, f1);
        _enter(carol, at, f1);
        Paged memory got = _winnerAt(at, false, _none(), true, 0, 0);
        assertEq(got.entry.target, f1);
        assertEq(got.entry.principalId, _pid(carol), "carol's entry is the newer");
        assertEq(got.entry.by, WinnerBy.SAVE);
        assertEq(got.version.target, r1b);
        // the name's list 1, its 2 entries, F1's list 1, its 2 savers: F1's list is read once
        assertEq(got.reads, 6, "one candidate, read once");

        _enter(bob, at, f1); // a re-bind: bob's entry is now the newest, and the list's order is unchanged
        got = _winnerAt(at, false, _none(), true, 0, 0);
        assertEq(got.entry.principalId, _pid(bob), "the newest entry naming the winner, read last");
        assertEq(got.entry.revision, 2);
        assertEq(got.entry.admission, _admission(bob, Purpose.FOLDER, at, ROLE));
        assertEq(got.reads, 6);
        // the same in pieces
        for (uint32 budget = 1; budget < 7; ++budget) {
            Paged memory again = _winnerAt(at, false, _none(), true, budget, 1);
            _samePick(again.entry, got.entry, "in pieces: the same entry");
            _samePick(again.version, got.version, "in pieces: the same version");
        }
    }

    /// A file a call has read to its end is not read again in that call, whichever file leads by then.
    function test_a_file_read_once_is_not_read_again_in_the_call() public {
        bytes32 at = _place("thrice");
        _enter(bob, at, f2); // read last
        _enter(carol, at, f1);
        _enter(erin, at, f2); // read first: F2 leads, then F1 takes the lead, then F2 comes again
        Paged memory got = _winnerAt(at, false, _none(), true, 0, 0);
        assertEq(got.entry.target, f1);
        assertEq(got.entry.principalId, _pid(carol));
        assertEq(got.version.target, r1b);
        // the name's list 1, its 3 entries; F2's list 1 and 1 saver; F1's list 1 and 2 savers; F2 not again
        assertEq(got.reads, 9, "F2 is read once");
    }

    // ---- the listed authors ----------------------------------------------------------------------------------

    function test_the_listed_authors_answer_in_lens_order_and_read_no_list() public {
        // bob named F1 before carol named F2; on F1 bob saved r1 before dave saved r1b
        Paged memory got = _winnerAt(place, false, _lens2(bob, carol), true, 0, 0);
        assertEq(got.entry.target, f1, "the first listed author's entry");
        assertEq(got.entry.principalId, _pid(bob));
        assertEq(got.entry.by, WinnerBy.LENS);
        assertFalse(got.entry.fromEveryone);
        assertEq(got.version.target, r1, "bob's own save, not the newest");
        assertEq(got.version.by, WinnerBy.LENS);
        assertEq(got.reads, 1, "only the listed authors' heads at the file");

        got = _winnerAt(place, false, _lens2(carol, bob), false, 0, 0);
        assertEq(got.entry.target, f2);
        assertEq(got.entry.principalId, _pid(carol));
        assertEq(got.version.target, r2);
        assertEq(got.version.principalId, _pid(carol));

        // dave listed first has no entry; his head on bob's file is the version
        got = _winnerAt(place, false, _lens2(dave, bob), false, 0, 0);
        assertEq(got.entry.principalId, _pid(bob));
        assertEq(got.version.target, r1b);
        assertEq(got.version.principalId, _pid(dave));
        assertEq(got.version.by, WinnerBy.LENS);

        // a file's version in Lens order
        assertEq(_versionAt(f1, _lens2(bob, dave), true, 0, 0).version.target, r1);
        assertEq(_versionAt(f1, _lens2(dave, bob), true, 0, 0).version.target, r1b);
        // a listed author with an entry and nobody listed with a version: nothing without everyone, the newest
        // save with it
        got = _winnerAt(place, false, _lens2(alice, carol), false, 0, 0);
        assertEq(got.entry.target, f2);
        _save(erin, f2, r2);
        got = _winnerAt(place, false, _lens1(carol), true, 0, 0);
        assertEq(got.version.principalId, _pid(carol), "carol's own save first");
        _sayRelease(carol, Purpose.HEAD, f2, 0);
        got = _winnerAt(place, false, _lens1(carol), false, 0, 0);
        assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
        assertEq(uint8(got.version.status), uint8(Status.ABSENT_PROVEN), "no listed version");
        assertEq(got.reads, 1);
        got = _winnerAt(place, false, _lens1(carol), true, 0, 0);
        assertEq(got.entry.by, WinnerBy.LENS);
        assertEq(got.version.principalId, _pid(erin), "the newest save from anyone");
        assertEq(got.version.by, WinnerBy.SAVE);
        assertTrue(got.version.fromEveryone);
        // the listed heads at the file 1, F2's list 1, and its 2 authors in one slice
        assertEq(got.reads, 4, "reads");
    }

    function test_a_listed_authors_folder_is_the_answer_of_either_step() public {
        bytes32 at = _place("folder");
        bytes32 dir = _directory("dir");
        _enter(bob, at, dir);
        _enter(carol, at, f1);
        for (uint256 step; step < 2; ++step) {
            Paged memory got = _winnerAt(at, step == 1, _lens1(bob), true, 0, 0);
            assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
            assertEq(got.entry.target, dir);
            assertEq(got.entry.targetKind, 1, "a record");
            assertEq(got.entry.by, WinnerBy.LENS);
            assertEq(
                uint8(got.version.status), uint8(Status.NOT_APPLICABLE), "a folder has no version"
            );
            assertEq(got.reads, 0, "no list is read");
        }
    }

    // ---- more than 64 authors --------------------------------------------------------------------------------

    /// Seventy authors each name a file of their own and save it once. A call reads at most 64 of the name's
    /// authors, so the first call is unfinished and names no winner; the second ends the read. The answer is exact:
    /// when the author the reader reaches last makes the newest save, that file wins.
    function test_a_name_with_more_than_64_authors_is_paged_to_the_exact_winner() public {
        uint256 n = 70;
        bytes32 at = _place("crowd");
        address[] memory a = _authorsN("crowd", n);
        bytes32[] memory files = new bytes32[](n);
        bytes32[] memory revisions = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            files[i] = _file(keccak256(abi.encode("crowd", i)));
            revisions[i] = _revision(files[i], "v");
            _enter(a[i], at, files[i]);
            _save(a[i], files[i], revisions[i]);
        }
        Paged memory got = _winnerAt(at, false, _none(), true, 0, 0);
        assertEq(got.first, SCAN_LIMIT, "64 authors a call: the first call is not the answer");
        assertEq(got.calls, 2);
        // call 1: the list, 64 entries, and for each its file's list and one saver; call 2: the other 6
        assertEq(got.reads, 1 + 64 * 3 + 6 * 3, "reads");
        assertEq(got.entry.target, files[n - 1], "the last author's save is the newest");
        assertEq(got.entry.principalId, _pid(a[n - 1]));
        assertEq(got.version.target, revisions[n - 1]);

        _save(a[0], files[0], revisions[0]); // the first author saves again: read last, and the newest
        got = _winnerAt(at, false, _none(), true, 0, 0);
        assertEq(got.calls, 2);
        assertEq(got.entry.target, files[0], "exact past 64 authors");
        assertEq(got.entry.principalId, _pid(a[0]));
        assertEq(got.version.revision, 2);
        // other pages and budgets: the same answer
        uint16[4] memory pages = [uint16(7), 63, 64, 1000];
        uint32[3] memory budgets = [uint32(0), 50, 200];
        for (uint256 i; i < pages.length; ++i) {
            for (uint256 j; j < budgets.length; ++j) {
                Paged memory again = _winnerAt(at, false, _none(), true, budgets[j], pages[i]);
                _samePick(again.entry, got.entry, "crowd: the same entry");
                _samePick(again.version, got.version, "crowd: the same version");
                if (pages[i] >= 64 && budgets[j] == 0) {
                    assertEq(again.calls, 2, "a page above 64 is 64");
                }
            }
        }
        // a folder step over the same crowd: files only, so "not a folder", by the newest entry
        got = _winnerAt(at, true, _none(), true, 0, 0);
        assertEq(got.calls, 2);
        assertEq(uint8(got.entry.status), uint8(Status.NOT_APPLICABLE));
        assertEq(got.entry.target, files[n - 1]);
        assertEq(got.reads, 1 + n, "a folder step reads the name's list only");
    }

    function test_a_file_with_more_than_64_savers_is_paged_to_the_exact_version() public {
        uint256 n = 70;
        bytes32 file = _file("popular");
        bytes32 revision = _revision(file, "v");
        address[] memory a = _authorsN("savers", n);
        for (uint256 i; i < n; ++i) {
            _save(a[i], file, revision);
        }
        Paged memory got = _versionAt(file, _none(), true, 0, 0);
        assertEq(got.first, SCAN_LIMIT);
        assertEq(got.calls, 2);
        assertEq(got.reads, 1 + n);
        assertEq(got.version.principalId, _pid(a[n - 1]));
        _save(a[0], file, revision);
        got = _versionAt(file, _none(), true, 0, 0);
        assertEq(got.calls, 2);
        assertEq(got.version.principalId, _pid(a[0]), "exact past 64 savers");
        assertEq(got.version.revision, 2);
        // as a name's file: the name's call carries the file's unfinished list to the next call
        bytes32 at = _place("popular");
        _enter(bob, at, file);
        Paged memory named = _winnerAt(at, false, _none(), true, 0, 0);
        assertEq(named.calls, 2);
        assertEq(named.entry.target, file);
        _samePick(named.version, _versionAt(file, _none(), true, 0, 0).version, "the same version");
        named = _winnerAt(at, false, _lens1(erin), true, 30, 16);
        assertEq(named.entry.principalId, _pid(bob));
        assertEq(named.version.principalId, _pid(a[0]));
    }

    // ---- the work of one call --------------------------------------------------------------------------------

    struct Calls {
        uint256 all;
        uint256 heads; // postingHeadOf
        uint256 sliced; // the entries asked of postingSliceOf, added up
        uint256 slices;
        uint256 authors; // authorHeads
        uint256 lens; // headsAt
        uint256 checks; // recordHeader and bodyWord
    }

    /// The calls the reader itself made in one call, from the recorded accesses.
    function _calls(Vm.AccountAccess[] memory acc) internal view returns (Calls memory c) {
        for (uint256 i; i < acc.length; ++i) {
            if (acc[i].accessor != address(winner)) continue;
            // a proxy's forward to its implementation is recorded as a DelegateCall of the proxy's caller
            if (acc[i].kind != VmSafe.AccountAccessKind.StaticCall) {
                assertTrue(
                    acc[i].kind != VmSafe.AccountAccessKind.Call
                        && acc[i].kind != VmSafe.AccountAccessKind.Create,
                    "the reader only reads"
                );
                continue;
            }
            ++c.all;
            bytes memory data = acc[i].data;
            bytes4 sel = bytes4(data);
            if (sel == IIndexReads.postingHeadOf.selector) {
                ++c.heads;
            } else if (sel == IIndexReads.postingSliceOf.selector) {
                ++c.slices;
                uint256 n;
                assembly ("memory-safe") {
                    n := mload(add(data, 196)) // the sixth argument
                }
                c.sliced += n;
            } else if (sel == ILedgerViews.authorHeads.selector) {
                ++c.authors;
            } else if (sel == ILedgerViews.headsAt.selector) {
                ++c.lens;
            } else if (
                sel == ILedgerHot.recordHeader.selector || sel == ILedgerHot.bodyWord.selector
            ) {
                ++c.checks;
            }
        }
    }

    /// A busier name than the scene: four entries, three files, one of them with four savers.
    function _busier() internal {
        bytes32 f3 = _file("f3");
        bytes32 r3 = _revision(f3, "r3");
        _enter(dave, place, f3);
        _enter(erin, place, f1);
        _save(erin, f3, r3);
        _save(alice, f3, r3);
        _save(bob, f3, r3);
        _save(carol, f3, r3);
    }

    /// The bound of the contract comment, counted: a call makes at most `budget` reads; a read is exactly one list
    /// opened, one list entry asked for, or one read of the listed authors at a file; and behind its reads the
    /// reader makes at most FIXED_CALLS + CALLS_PER_READ * reads calls. Without a budget a call makes at most
    /// page * page + 3 * page + 3 reads.
    function test_the_work_of_one_call_is_bounded_by_its_reads() public {
        _busier();
        uint32[8] memory budgets = [uint32(0), 1, 2, 3, 5, 8, 13, 40];
        uint16[4] memory pages = [uint16(1), 2, 3, 64];
        uint256 most;
        for (uint256 i; i < budgets.length; ++i) {
            for (uint256 j; j < pages.length; ++j) {
                // a call of its own, so the recorded accesses of one read do not pile up in this test's memory
                uint256 above = this.workOfOneRead(budgets[i], pages[j]);
                if (above > most) most = above;
            }
        }
        console2.log("most calls of a call above 4 a read:", most);
        assertLe(most, FIXED_CALLS);
    }

    /// One read of the busier name paged to its end under one budget and page, every call checked against the
    /// bound; returns the most calls any call made above CALLS_PER_READ a read.
    function workOfOneRead(uint32 budget, uint16 page) external returns (uint256 most) {
        bytes32[] memory lens = _lens1(makeAddr("winner/nobody"));
        bytes memory next;
        for (uint256 calls;; ++calls) {
            vm.startStateDiffRecording();
            (WinnerInfo memory info,,) = winner.winnerAt(
                _q(place, false, true), lens, _unbound(), next, _bounds(budget, page)
            );
            Calls memory c = _calls(vm.stopAndReturnStateDiff());
            assertEq(uint8(info.q.status), uint8(Status.PRESENT));
            if (budget != 0) assertLe(info.reads, budget, "reads within the budget");
            uint256 p_ = page;
            assertLe(info.reads, p_ * p_ + 3 * p_ + 3, "reads within the page bound");
            assertLe(c.all, FIXED_CALLS + CALLS_PER_READ * info.reads, "calls within the bound");
            // what a read is: the listed authors at the name are not one, nor are the heads of the lists a
            // continuation left open (at most two)
            uint256 counted = c.heads + c.sliced + c.lens - (calls == 0 ? 1 : 0);
            assertGe(counted, info.reads, "every read is a list, an entry or the listed heads");
            assertLe(counted, info.reads + (calls == 0 ? 0 : 2), "and nothing else is");
            assertEq(c.slices, c.authors, "one authorHeads per slice");
            assertLe(c.checks, 2 * (c.sliced + c.lens), "at most one check per statement read");
            if (c.all > most + CALLS_PER_READ * info.reads) {
                most = c.all - CALLS_PER_READ * info.reads;
            }
            if (info.scanStatus == SCAN_EXHAUSTED) break;
            next = info.next;
            require(calls < 500, "the read never ends");
        }
    }

    /// The gas of one call against its reads, each call from cold accounts (a call of its own): at most
    /// GAS_FIXED + GAS_PER_READ * reads + GAS_PER_LISTED * listed authors, under every budget and page tried, a
    /// page of one entry included (each read then pays a slice, an `authorHeads` and a check of its own). A call
    /// reads the listed authors' heads at most twice (at the name, at the file), about 9,600 gas an author each
    /// time. The constants are ceilings with room above what the suite measures on both targets; the figures are
    /// logged.
    uint256 internal constant GAS_FIXED = 260_000;
    uint256 internal constant GAS_PER_READ = 60_000;
    uint256 internal constant GAS_PER_LISTED = 20_000;

    function test_the_gas_of_one_call_is_bounded_by_its_reads() public {
        _busier();
        uint32[7] memory budgets = [uint32(0), 1, 2, 3, 5, 8, 13];
        uint16[3] memory pages = [uint16(1), 2, 64];
        uint256[2] memory listed = [uint256(1), 64];
        for (uint256 l; l < listed.length; ++l) {
            bytes32[] memory lens = _lensOf(_authorsN("winner/silent", listed[l]));
            uint256 most; // of gas - GAS_PER_READ * reads
            uint256 whole;
            uint256 wholeReads;
            for (uint256 i; i < budgets.length; ++i) {
                for (uint256 j; j < pages.length; ++j) {
                    bytes memory next;
                    for (uint256 calls;; ++calls) {
                        _cool();
                        vm.cool(address(winner));
                        uint256 g = gasleft();
                        (WinnerInfo memory info,,) = winner.winnerAt(
                            _q(place, false, true),
                            lens,
                            _unbound(),
                            next,
                            _bounds(budgets[i], pages[j])
                        );
                        g -= gasleft();
                        assertLe(
                            g,
                            GAS_FIXED + GAS_PER_READ * info.reads + GAS_PER_LISTED * listed[l],
                            "gas within the bound"
                        );
                        if (g > GAS_PER_READ * info.reads && g - GAS_PER_READ * info.reads > most) {
                            most = g - GAS_PER_READ * info.reads;
                        }
                        if (budgets[i] == 0 && pages[j] == 64) {
                            (whole, wholeReads) = (g, info.reads);
                        }
                        if (info.scanStatus == SCAN_EXHAUSTED) break;
                        next = info.next;
                        require(calls < 500, "the read never ends");
                    }
                }
            }
            console2.log("listed authors:", listed[l]);
            console2.log("- the whole read in one call, gas:", whole);
            console2.log("- its reads:", wholeReads);
            console2.log("- most gas of a call above 60,000 a read:", most);
        }
    }
}

/// @notice What `WinnerReader` answers when a list it needs is not complete: nothing. The index is wrapped in
///         `FaultyReads` (as `TopicPartialCoverage.t.sol` does) and made to report one family UNKNOWN or PARTIAL; the
///         call that needs that list is refused UNKNOWN as data, on every call of a read, while a read the listed
///         authors answer alone, or one that does not touch the list, is served.
contract WinnerCoverageTest is WinnerBase {
    uint8 internal constant M_SET_WORD = 4;
    uint8 internal constant M_ADD_WORD = 5;
    uint8 internal constant M_UNDECLARED = 11;
    bytes32 internal constant F_POSITION = keccak256("efs/family/position-authors/1");
    bytes32 internal constant F_HEADS = keccak256("efs/family/head-authors/1");

    address internal erin = makeAddr("winner/erin");
    FaultyReads internal fl;
    FaultyReads internal fi;
    WinnerReader internal faulty;
    bytes32 internal place;
    bytes32 internal f1;
    bytes32 internal r1;
    bytes32 internal dir;

    function setUp() public override {
        super.setUp();
        place = _place("coverage");
        f1 = _file("f1");
        r1 = _revision(f1, "r1");
        dir = _directory("dir");
        _enter(bob, place, f1);
        _save(bob, f1, r1);
        _enter(carol, place, dir);
        _sayMask(alice, Purpose.HEAD, f1, 0); // a saver that is not BOUND: the list's count is above its live
        _sayMask(alice, Purpose.FOLDER, place, ROLE);
        fl = new FaultyReads(address(r.ledger));
        fi = new FaultyReads(address(r.g.index));
        fi.setBasis(address(r.ledger));
        fl.setFault(
            ILedgerHot.index.selector,
            FaultyReads.Fault(M_SET_WORD, 0, false, bytes32(0), uint160(address(fi)))
        );
        faulty = new WinnerReader(
            address(fl),
            address(views),
            address(reads),
            typeIds[T_ROOT],
            typeIds[T_CHILD],
            typeIds[T_DIRECTORY]
        );
    }

    function _arm(bytes32 family, Coverage c) internal {
        FaultyReads.Fault memory f = FaultyReads.Fault(M_SET_WORD, 0, true, family, uint8(c));
        fi.setFault(IIndexReads.coverage.selector, f);
        fi.setFault(IIndexReads.postingHeadOf.selector, f);
        fi.setFault(IIndexReads.postingSliceOf.selector, f);
    }

    function _disarm() internal {
        fi.clear(IIndexReads.coverage.selector);
        fi.clear(IIndexReads.postingHeadOf.selector);
        fi.clear(IIndexReads.postingSliceOf.selector);
    }

    function _step(
        bool folderStep,
        bytes32[] memory lens,
        bool everyone,
        bytes memory cont,
        uint32 budget
    ) internal view returns (WinnerInfo memory info, WinnerPick memory e, WinnerPick memory v) {
        return faulty.winnerAt(
            WinnerQuery(place, ROLE, folderStep, everyone),
            lens,
            _unbound(),
            cont,
            _bounds(budget, 0)
        );
    }

    function _unknown(WinnerInfo memory info, WinnerPick memory x, string memory what)
        internal
        pure
    {
        assertEq(uint8(info.q.status), uint8(Status.UNKNOWN), what);
        assertEq(info.scanStatus, 0, string.concat(what, ": no scan status"));
        assertEq(info.reads, 0, string.concat(what, ": no reads"));
        assertEq(info.next.length, 0, string.concat(what, ": no continuation"));
        assertEq(uint8(x.status), uint8(Status.UNKNOWN), string.concat(what, ": no pick"));
        assertEq(x.target, bytes32(0), string.concat(what, ": no target"));
    }

    function test_through_the_wrapper_untouched_the_answers_are_the_readers() public view {
        (WinnerInfo memory info, WinnerPick memory e, WinnerPick memory v) =
            _step(false, _none(), true, "", 0);
        assertEq(uint8(info.q.status), uint8(Status.PRESENT));
        Paged memory real = _winnerAt(place, false, _none(), true, 0, 0);
        _samePick(e, real.entry, "entry");
        _samePick(v, real.version, "version");
        assertEq(e.target, f1);
        assertEq(v.target, r1);
    }

    /// The name's authors not complete: every read of the name through everyone is refused; a file's version and
    /// what the listed authors answer alone are served.
    function test_the_names_list_not_complete_refuses_the_step() public {
        for (uint8 c = uint8(Coverage.UNKNOWN); c <= uint8(Coverage.PARTIAL); ++c) {
            _arm(F_POSITION, Coverage(c));
            for (uint256 step; step < 2; ++step) {
                (WinnerInfo memory info, WinnerPick memory e, WinnerPick memory v) =
                    _step(step == 1, _none(), true, "", 0);
                _unknown(info, e, "the name, through everyone");
                _unknown(info, v, "the name's version");
                (info, e, v) = _step(step == 1, _lens1(erin), true, "", 1);
                _unknown(info, e, "the name, a silent Lens then everyone");
            }
            // a listed author answers alone: no list is asked for
            (WinnerInfo memory i2, WinnerPick memory e2, WinnerPick memory v2) =
                _step(false, _lens1(bob), true, "", 0);
            assertEq(
                uint8(i2.q.status), uint8(Status.PRESENT), "a listed author's answer is served"
            );
            assertEq(i2.scanStatus, SCAN_EXHAUSTED);
            assertEq(e2.target, f1);
            assertEq(v2.target, r1);
            (i2, e2,) = _step(true, _lens1(carol), true, "", 0);
            assertEq(uint8(i2.q.status), uint8(Status.PRESENT));
            assertEq(e2.target, dir);
            // a file's version does not read the name's list
            (i2, v2) = faulty.versionAt(f1, true, _none(), _unbound(), "", _bounds(0, 0));
            assertEq(uint8(i2.q.status), uint8(Status.PRESENT), "a file's version is served");
            assertEq(v2.target, r1);
        }
    }

    /// A file's savers not complete: a file's version through everyone is refused, and so is a file step at the
    /// name; a folder step, which never reads savers, is served.
    function test_a_files_list_not_complete_refuses_its_version() public {
        for (uint8 c = uint8(Coverage.UNKNOWN); c <= uint8(Coverage.PARTIAL); ++c) {
            _arm(F_HEADS, Coverage(c));
            (WinnerInfo memory info, WinnerPick memory v) =
                faulty.versionAt(f1, true, _none(), _unbound(), "", _bounds(0, 0));
            _unknown(info, v, "a file's version, through everyone");
            (info, v) = faulty.versionAt(f1, true, _lens1(erin), _unbound(), "", _bounds(0, 0));
            _unknown(info, v, "a file's version, a silent Lens then everyone");
            WinnerPick memory e;
            (info, e, v) = _step(false, _none(), true, "", 0);
            _unknown(info, e, "a file step at the name");
            _unknown(info, v, "a file step's version");
            // a listed author's entry whose version nobody listed gives
            (info, e, v) = _step(false, _lens1(carol), true, "", 0);
            assertEq(uint8(info.q.status), uint8(Status.PRESENT), "a listed folder is served");
            _sayRelease(bob, Purpose.HEAD, f1, 0);
            (info, e, v) = _step(false, _lens1(bob), true, "", 0);
            _unknown(info, e, "a listed entry whose version would come from everyone");
            _unknown(info, v, "that version");
            (info, e, v) = _step(false, _lens1(bob), false, "", 0);
            assertEq(
                uint8(info.q.status), uint8(Status.PRESENT), "without everyone no list is needed"
            );
            assertEq(uint8(v.status), uint8(Status.ABSENT_PROVEN));
            _save(bob, f1, r1);
            // a folder step
            (info, e, v) = _step(true, _none(), true, "", 0);
            assertEq(uint8(info.q.status), uint8(Status.PRESENT), "a folder step is served");
            assertEq(info.scanStatus, SCAN_EXHAUSTED);
            assertEq(e.target, dir);
            (info, v) = faulty.versionAt(f1, false, _lens1(bob), _unbound(), "", _bounds(0, 0));
            assertEq(uint8(info.q.status), uint8(Status.PRESENT), "a listed version is served");
            assertEq(v.target, r1);
        }
    }

    /// A list that stops being complete between two calls of one read refuses the second call.
    function test_a_list_that_is_no_longer_complete_refuses_the_continuation() public {
        (WinnerInfo memory info,,) = _step(false, _none(), true, "", 2);
        assertEq(info.scanStatus, SCAN_LIMIT);
        bytes memory next = info.next;
        (WinnerInfo memory fileInfo,) =
            faulty.versionAt(f1, true, _none(), _unbound(), "", _bounds(1, 0));
        assertEq(fileInfo.scanStatus, SCAN_LIMIT);
        _arm(F_POSITION, Coverage.PARTIAL);
        WinnerPick memory e;
        WinnerPick memory v;
        (info, e, v) = _step(false, _none(), true, next, 0);
        _unknown(info, e, "the name's list went partial");
        _arm(F_HEADS, Coverage.PARTIAL);
        (info, e, v) = _step(false, _none(), true, next, 0);
        _unknown(info, e, "a file's list went partial");
        (info, v) = faulty.versionAt(f1, true, _none(), _unbound(), fileInfo.next, _bounds(0, 0));
        _unknown(info, v, "a file's list went partial, a file's read");
        _disarm();
        (info, e, v) = _step(false, _none(), true, next, 0);
        assertEq(info.scanStatus, SCAN_EXHAUSTED, "complete again: the read goes on");
        assertEq(e.target, f1);
    }

    /// A family the index does not declare answers UNKNOWN with an empty list: refused, never "nobody".
    function test_an_undeclared_list_is_unknown_never_empty() public {
        FaultyReads.Fault memory f = FaultyReads.Fault(M_UNDECLARED, 0, true, F_POSITION, 0);
        fi.setFault(IIndexReads.coverage.selector, f);
        fi.setFault(IIndexReads.postingHeadOf.selector, f);
        fi.setFault(IIndexReads.postingSliceOf.selector, f);
        (WinnerInfo memory info, WinnerPick memory e,) = _step(false, _none(), true, "", 0);
        _unknown(info, e, "an undeclared list");
    }

    /// A recipe this reader cannot name for a list it needs: UNKNOWN (`TopicReaderBase._keeps`).
    function test_a_recipe_the_reader_cannot_name_is_unknown() public {
        fi.setFault(
            IIndexReads.familyRecipe.selector,
            FaultyReads.Fault(M_SET_WORD, 0, true, F_HEADS, uint256(keccak256("a later release")))
        );
        (WinnerInfo memory info, WinnerPick memory e,) = _step(false, _none(), true, "", 0);
        _unknown(info, e, "a file step under an unknown recipe");
        WinnerPick memory v;
        (info, v) = faulty.versionAt(f1, true, _none(), _unbound(), "", _bounds(0, 0));
        _unknown(info, v, "a file's version under an unknown recipe");
        (info, e,) = _step(true, _none(), true, "", 0);
        assertEq(
            uint8(info.q.status), uint8(Status.PRESENT), "a folder step does not need that list"
        );
    }

    /// A list whose live count is above the BOUND heads it holds is a fault of the index, and a named revert.
    function test_a_list_short_of_its_live_count_is_a_fault() public {
        // live + 1 on the file's list: two authors (bob BOUND, alice MASKED), reported live 2
        fi.setFault(
            IIndexReads.postingHeadOf.selector, FaultyReads.Fault(M_ADD_WORD, 2, true, F_HEADS, 1)
        );
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_INCONSISTENT.selector, uint8(1)));
        faulty.versionAt(f1, true, _none(), _unbound(), "", _bounds(0, 0));
        fi.setFault(
            IIndexReads.postingHeadOf.selector,
            FaultyReads.Fault(M_ADD_WORD, 2, true, F_POSITION, 1)
        );
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_INCONSISTENT.selector, uint8(1)));
        faulty.winnerAt(
            WinnerQuery(place, ROLE, true, true), _none(), _unbound(), "", _bounds(0, 0)
        );
    }
}
