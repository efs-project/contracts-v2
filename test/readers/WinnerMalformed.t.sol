// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {WinnerBase} from "./WinnerBase.sol";
import {
    WinnerBy,
    WinnerInfo,
    WinnerPick,
    WinnerQuery
} from "../../src/interfaces/IWinnerReader.sol";
import {Purpose} from "../../src/interfaces/Actions.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// @notice Rule 7 of `IWinnerReader`: only a well-formed statement is a candidate under everyone. The rows here are
///         statements `FilesFinalValidator` refuses, so they are written on a Realm WITHOUT the validator unit
///         (`withoutValidator`: the kernel alone admits them; the same means `FilesPageInvalidHeadsTest` uses), where
///         a chain that never had the validator, or had another, would hold them:
///
///           1. a HEAD whose target is a record of another Type (a folder record, a name record);
///           2. a HEAD whose target is a files record that names another file (a root, a child);
///           3. a HEAD whose target is no record (a subject, an address);
///           4. a name entry whose target is no created subject (an address: the kernel itself refuses a target
///              that is neither a record, a created subject nor address-shaped, so this is the only such row a
///              chain can hold);
///           5. a folder-step candidate whose record is no directory Type (a revision record, a name record);
///           6. a direct self-link: an entry naming its own parent.
///
///         Each is written as the NEWEST statement, where it would win if it counted, and the answer must be the
///         answer without it: no rank, never shown, never a fault (the call is served and finished), under every
///         bound. A listed author's own malformed statement is reported INVALID, as the other Lens readers report
///         it, and never shown as content.
contract WinnerMalformedTest is WinnerBase {
    address internal dave = makeAddr("winner/dave");
    address internal erin = makeAddr("winner/erin");
    bytes32 internal place;
    bytes32 internal f1;
    bytes32 internal f2;
    bytes32 internal r1;
    bytes32 internal r2;
    bytes32 internal dir;
    bytes32 internal nameRecord;
    bytes32 internal someone = bytes32(uint256(uint160(address(0xBEEF))));

    function setUp() public override {
        withoutValidator = true;
        super.setUp();
        place = _place("malformed");
        f1 = _file("f1");
        f2 = _file("f2");
        r1 = _revision(f1, "r1");
        r2 = _revision(f2, "r2");
        dir = _directory("dir");
        nameRecord = Keys.recordFromHash(typeIds[T_NAME], ROLE);
    }

    /// The answer at `at`, checked to be the same under small bounds.
    function _answer(bytes32 at, bool folderStep, bytes32[] memory lens, bool everyone)
        internal
        view
        returns (Paged memory got)
    {
        got = _winnerAt(at, folderStep, lens, everyone, 0, 0);
        assertEq(got.calls, 1, "served and finished in one call");
        uint32[2][3] memory bounds = [[uint32(1), 1], [uint32(2), 2], [uint32(0), 1]];
        for (uint256 i; i < bounds.length; ++i) {
            Paged memory again =
                _winnerAt(at, folderStep, lens, everyone, bounds[i][0], uint16(bounds[i][1]));
            _samePick(again.entry, got.entry, "the same entry under other bounds");
            _samePick(again.version, got.version, "the same version under other bounds");
        }
    }

    function _version(bytes32 file, bytes32[] memory lens)
        internal
        view
        returns (WinnerPick memory v)
    {
        Paged memory got = _versionAt(file, lens, true, 0, 0);
        assertEq(got.calls, 1, "served and finished in one call");
        _samePick(
            _versionAt(file, lens, true, 1, 1).version, got.version, "the same under other bounds"
        );
        return got.version;
    }

    function _unchanged(Paged memory before, bytes32 at, bool folderStep, string memory what)
        internal
        view
    {
        Paged memory now_ = _answer(at, folderStep, _none(), true);
        _samePick(now_.entry, before.entry, string.concat(what, ": the same entry"));
        _samePick(now_.version, before.version, string.concat(what, ": the same version"));
    }

    /// The scene of the HEAD rows: bob names F1 and saves r1 on it; carol names F2 and saves r2 on it, the newest
    /// save. So the name shows F2 at r2, and F1's version is r1.
    function _twoFiles() internal returns (Paged memory before, WinnerPick memory f1Before) {
        _enter(bob, place, f1);
        _save(bob, f1, r1);
        _enter(carol, place, f2);
        _save(carol, f2, r2);
        before = _answer(place, false, _none(), true);
        assertEq(before.entry.target, f2);
        assertEq(before.version.target, r2);
        f1Before = _version(f1, _none());
        assertEq(f1Before.target, r1);
        assertEq(f1Before.principalId, _pid(bob));
    }

    /// A HEAD on F1 by `who`, the newest statement on the chain, that is no save of F1: F1 gets no rank from it
    /// (the name still shows F2) and it is never F1's version.
    function _notASave(address who, bytes32 target, string memory what) internal {
        (Paged memory before, WinnerPick memory f1Before) = _twoFiles();
        _save(who, f1, target);
        assertGt(
            _admission(who, Purpose.HEAD, f1, 0),
            _admission(carol, Purpose.HEAD, f2, 0),
            "the malformed head is the newest"
        );
        _unchanged(before, place, false, what);
        _samePick(_version(f1, _none()), f1Before, string.concat(what, ": F1's version"));
        // the same author then saves properly: now it counts
        _save(who, f1, r1);
        Paged memory after_ = _answer(place, false, _none(), true);
        assertEq(after_.entry.target, f1, string.concat(what, ": a real save counts"));
        assertEq(after_.version.principalId, _pid(who));
    }

    // ---- 1: a HEAD on a record of another Type --------------------------------------------------------------

    function test_row_1_a_head_on_a_folder_record_is_no_save() public {
        _notASave(dave, dir, "a folder record");
    }

    function test_row_1_a_head_on_a_name_record_is_no_save() public {
        _notASave(dave, nameRecord, "a name record");
    }

    /// The Type is checked before the file word: a folder record made with the file's id as its salt has that id
    /// as its second word, where a child revision names its file, and is still no save.
    function test_row_1_a_folder_record_whose_salt_is_the_file_is_no_save() public {
        bytes32 lookalike = _directory(f1);
        assertEq(r.hot.bodyWord(lookalike, 1), f1, "its second word is the file");
        _notASave(dave, lookalike, "a folder record whose salt is the file");
    }

    // ---- 2: a HEAD on a files record naming another file -----------------------------------------------------

    function test_row_2_a_head_on_another_files_root_is_no_save() public {
        _notASave(dave, r2, "another file's root record");
    }

    function test_row_2_a_head_on_another_files_child_is_no_save() public {
        bytes32 child2 = _record(T_CHILD, EfsFiles.childBody(r2, f2, "second"));
        _notASave(dave, child2, "another file's child record");
    }

    /// The other half of the same check: a child record that names the file is a save, as a root is.
    function test_a_child_record_naming_the_file_is_a_save() public {
        (Paged memory before,) = _twoFiles();
        assertEq(before.entry.target, f2);
        bytes32 child1 = _record(T_CHILD, EfsFiles.childBody(r1, f1, "second"));
        _save(dave, f1, child1);
        Paged memory got = _answer(place, false, _none(), true);
        assertEq(got.entry.target, f1, "the child record is the newest save");
        assertEq(got.version.target, child1);
        assertEq(got.version.principalId, _pid(dave));
        assertEq(_version(f1, _lens1(dave)).target, child1);
        assertEq(uint8(_version(f1, _lens1(dave)).status), uint8(Status.PRESENT));
    }

    // ---- 3: a HEAD on no record -------------------------------------------------------------------------------

    function test_row_3_a_head_on_a_subject_is_no_save() public {
        _notASave(dave, f1, "the file subject itself");
    }

    function test_row_3_a_head_on_an_address_is_no_save() public {
        _notASave(dave, someone, "an address");
    }

    /// A file whose only heads are malformed has no save at all: it answers by its entry, with no content, and its
    /// own version read is ABSENT_PROVEN; a malformed head read before or after a good one changes nothing.
    function test_a_file_with_only_malformed_heads_has_no_content() public {
        _enter(bob, place, f1);
        _save(dave, f1, dir);
        _save(erin, f1, r2);
        _save(carol, f1, someone);
        Paged memory got = _answer(place, false, _none(), true);
        assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
        assertEq(got.entry.target, f1);
        assertEq(got.entry.by, WinnerBy.PLACEMENT, "no save anywhere: by the newest entry");
        assertEq(uint8(got.version.status), uint8(Status.ABSENT_PROVEN), "no content");
        assertEq(uint8(_version(f1, _none()).status), uint8(Status.ABSENT_PROVEN));
        // a good save between them in the list, older than one malformed head and newer than another
        _save(dave, f1, r1); // dave: second in the list's order, the newest statement
        _save(carol, f1, f1); // carol's malformed head is newer still, and read first
        WinnerPick memory v = _version(f1, _none());
        assertEq(v.target, r1);
        assertEq(v.principalId, _pid(dave));
        got = _answer(place, false, _none(), true);
        assertEq(got.entry.by, WinnerBy.SAVE);
        assertEq(got.version.target, r1);
    }

    // ---- 4: a name entry on no created subject ---------------------------------------------------------------

    /// The kernel admits a target that is a record, a created subject or address-shaped, and nothing else: a word
    /// that would be a subject but was never created cannot be a head's target on any Realm.
    function enterOutside(bytes32 target) external {
        _enter(dave, place, target);
    }

    function test_row_4_the_kernel_refuses_a_target_that_is_nothing() public {
        bytes32 never = Keys.subject(p, "never created");
        try this.enterOutside(never) {
            fail();
        } catch {}
        assertEq(_rev(dave, Purpose.FOLDER, place, ROLE), 0, "nothing was stated");
    }

    function test_row_4_a_name_entry_on_an_address_is_no_candidate() public {
        // alone at the name: nothing is there, on either step
        _enter(dave, place, someone);
        for (uint256 step; step < 2; ++step) {
            Paged memory alone = _answer(place, step == 1, _none(), true);
            assertEq(
                uint8(alone.entry.status), uint8(Status.ABSENT_PROVEN), "an address is no entry"
            );
            assertEq(alone.entry.target, bytes32(0));
            assertEq(uint8(alone.version.status), uint8(Status.NOT_APPLICABLE));
        }
        _sayRelease(dave, Purpose.FOLDER, place, ROLE);

        // with a file that has no save: the file answers by placement, before and after
        _enter(bob, place, f1);
        Paged memory before = _answer(place, false, _none(), true);
        assertEq(before.entry.target, f1);
        assertEq(before.entry.by, WinnerBy.PLACEMENT);
        Paged memory beforeFolder = _answer(place, true, _none(), true);
        assertEq(uint8(beforeFolder.entry.status), uint8(Status.NOT_APPLICABLE));
        _enter(dave, place, someone); // the newest entry
        assertGt(
            _admission(dave, Purpose.FOLDER, place, ROLE),
            _admission(bob, Purpose.FOLDER, place, ROLE)
        );
        _unchanged(before, place, false, "an address entry, no saves");
        _unchanged(beforeFolder, place, true, "an address entry, a folder step");

        // with saves: unchanged again
        _save(bob, f1, r1);
        before = _answer(place, false, _none(), true);
        assertEq(before.entry.by, WinnerBy.SAVE);
        _enter(erin, place, someone);
        _unchanged(before, place, false, "an address entry, with saves");
    }

    // ---- 5: a folder-step candidate on a record that is no directory -----------------------------------------

    function test_row_5_a_folder_candidate_on_another_record_is_no_candidate() public {
        // alone at the name: no folder, and nothing on a file step either
        _enter(dave, place, r1);
        for (uint256 step; step < 2; ++step) {
            Paged memory alone = _answer(place, step == 1, _none(), true);
            assertEq(
                uint8(alone.entry.status), uint8(Status.ABSENT_PROVEN), "a revision is no folder"
            );
        }
        _sayRelease(dave, Purpose.FOLDER, place, ROLE);

        _enter(bob, place, dir);
        Paged memory before = _answer(place, true, _none(), true);
        assertEq(uint8(before.entry.status), uint8(Status.PRESENT));
        assertEq(before.entry.target, dir);
        assertEq(before.entry.principalId, _pid(bob));
        Paged memory beforeFile = _answer(place, false, _none(), true);
        assertEq(beforeFile.entry.target, dir, "no save anywhere: the newest entry, a folder");
        _enter(dave, place, r1); // newer than bob's folder
        _enter(erin, place, nameRecord); // and newer still
        _unchanged(before, place, true, "records that are no folder, a folder step");
        _unchanged(beforeFile, place, false, "records that are no folder, a file step");

        // a file entry older than the malformed ones: the folder step says "not a folder" by the file
        _sayRelease(bob, Purpose.FOLDER, place, ROLE);
        _enter(carol, place, f1);
        _enter(dave, place, r2); // dave again, the newest
        Paged memory got = _answer(place, true, _none(), true);
        assertEq(uint8(got.entry.status), uint8(Status.NOT_APPLICABLE));
        assertEq(got.entry.target, f1);
        assertEq(got.entry.principalId, _pid(carol));
        // and a real folder entry, older than the malformed ones, still wins the folder step
        _enter(bob, place, dir);
        _enter(dave, place, r1);
        got = _answer(place, true, _none(), true);
        assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
        assertEq(got.entry.target, dir);
        assertEq(got.entry.principalId, _pid(bob));
    }

    // ---- a listed author's own malformed statement -----------------------------------------------------------

    function test_everyone_excludes_self_link_no_rank_even_if_it_is_the_newest() public {
        bytes32 other = _directory("other");
        _enter(bob, dir, other);
        _enter(dave, dir, dir);
        for (uint256 step; step < 2; ++step) {
            Paged memory got = _answer(dir, step == 1, _none(), true);
            assertEq(got.entry.target, other, "self-link must not outrank a directory");
            assertEq(got.entry.principalId, _pid(bob));
            assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
        }
    }

    function test_listed_self_link_invalid_with_evidence_and_no_fallback() public {
        _enter(bob, dir, _directory("other"));
        _enter(dave, dir, dir);
        for (uint256 step; step < 2; ++step) {
            Paged memory got = _answer(dir, step == 1, _lens2(dave, bob), true);
            assertEq(
                uint8(got.entry.status), uint8(Status.INVALID), "self-link cannot be a usable pick"
            );
            assertEq(got.entry.target, dir);
            assertEq(got.entry.targetKind, 1);
            assertEq(got.entry.principalId, _pid(dave));
            assertEq(got.entry.by, WinnerBy.LENS);
            assertEq(got.entry.admission, _admission(dave, Purpose.FOLDER, dir, ROLE));
            assertFalse(got.entry.fromEveryone);
            assertEq(uint8(got.version.status), uint8(Status.NOT_APPLICABLE));
        }
    }

    function test_self_link_sole_directory_is_absent_under_everyone() public {
        _enter(dave, dir, dir);
        for (uint256 step; step < 2; ++step) {
            Paged memory got = _answer(dir, step == 1, _none(), true);
            assertEq(uint8(got.entry.status), uint8(Status.ABSENT_PROVEN));
        }
    }

    function test_listed_record_must_be_a_directory_and_invalid_stops_fallback() public {
        _enter(bob, place, dir);
        _enter(dave, place, r1);
        for (uint256 step; step < 2; ++step) {
            Paged memory got = _answer(place, step == 1, _lens2(dave, bob), true);
            assertEq(
                uint8(got.entry.status), uint8(Status.INVALID), "a revision is not a directory"
            );
            assertEq(got.entry.target, r1);
            assertEq(got.entry.targetKind, 1);
            assertEq(got.entry.principalId, _pid(dave));
            assertEq(got.entry.by, WinnerBy.LENS);
            assertFalse(got.entry.fromEveryone);
            assertEq(uint8(got.version.status), uint8(Status.NOT_APPLICABLE));
            (WinnerInfo memory info, WinnerPick memory invalid,) = winner.winnerAtOnce(
                WinnerQuery(place, ROLE, step == 1, true), _lens1(dave), _unbound(), _bounds(0, 0)
            );
            assertEq(info.scanStatus, SCAN_EXHAUSTED);
            assertEq(uint8(invalid.status), uint8(Status.INVALID));
            assertEq(invalid.target, r1);
            got = _answer(place, step == 1, _lens1(bob), false);
            assertEq(uint8(got.entry.status), uint8(Status.PRESENT));
            assertEq(got.entry.target, dir);
        }
    }

    /// A listed author's malformed statement is theirs to answer for: the read reports it INVALID with its
    /// fields, never as content, and does not fall through to everyone (the other Lens readers' rule).
    function test_a_listed_authors_malformed_statement_is_invalid_never_shown() public {
        _enter(bob, place, f1);
        _save(bob, f1, r1);
        _save(dave, f1, dir); // dave's head on F1 is a folder record
        Paged memory got = _answer(place, false, _lens1(dave), true);
        assertEq(got.entry.target, f1, "the entry is everyone's");
        assertEq(got.entry.principalId, _pid(bob));
        assertEq(got.entry.by, WinnerBy.SAVE);
        assertEq(uint8(got.version.status), uint8(Status.INVALID), "dave's head is not a save");
        assertEq(got.version.target, dir, "reported with its fields");
        assertEq(got.version.principalId, _pid(dave));
        assertEq(got.version.by, WinnerBy.LENS);
        assertFalse(got.version.fromEveryone);
        WinnerPick memory v = _version(f1, _lens1(dave));
        assertEq(uint8(v.status), uint8(Status.INVALID));
        assertEq(v.target, dir);
        // listed after an author with a real save, dave's head is not asked
        v = _version(f1, _lens2(bob, dave));
        assertEq(uint8(v.status), uint8(Status.PRESENT));
        assertEq(v.target, r1);

        // an entry on an address
        bytes32 at = _place("listed");
        _enter(carol, at, f2);
        _enter(dave, at, someone);
        for (uint256 step; step < 2; ++step) {
            got = _answer(at, step == 1, _lens1(dave), true);
            assertEq(uint8(got.entry.status), uint8(Status.INVALID), "an address is no entry");
            assertEq(got.entry.target, someone);
            assertEq(got.entry.targetKind, 3);
            assertEq(got.entry.principalId, _pid(dave));
            assertEq(got.entry.by, WinnerBy.LENS);
            assertEq(uint8(got.version.status), uint8(Status.NOT_APPLICABLE));
        }
        // the calls are served: INVALID is a pick's status, not the call's
        (WinnerInfo memory info,,) = winner.winnerAt(
            WinnerQuery(at, ROLE, false, true), _lens1(dave), _unbound(), "", _bounds(0, 0)
        );
        assertEq(uint8(info.q.status), uint8(Status.PRESENT));
        assertEq(info.scanStatus, SCAN_EXHAUSTED);
    }
}
