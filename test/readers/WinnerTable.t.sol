// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {WinnerBase} from "./WinnerBase.sol";
import {WinnerBy, WinnerPick} from "../../src/interfaces/IWinnerReader.sol";
import {FamilyId, Purpose, TypeId} from "../../src/interfaces/Actions.sol";
import {Coverage, Status} from "../../src/interfaces/Results.sol";
import {Head} from "../../src/interfaces/Views.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// @notice The everyone-picker table (`test/vectors/everyone-winner.json`, a byte copy of the SDK's) against
///         `WinnerReader`, from chain state: every row's statements are written through the kernel on a Realm with
///         `FilesFinalValidator`, each as a publication of its own, and the reader's answer is compared field by
///         field with the row's `expect`.
///
///         How a row becomes chain state. Authors are addresses named by their label; the place is a fresh home;
///         a file label is a subject this contract creates; a revision label is a `files-root/1` record of its file
///         (this contract publishes it, any author saves it); a folder label is a `files-directory/1` record. A
///         row's lists are in first-statement order and its admissions say which statement is newer, so the rows
///         are written in two passes: where a list's order differs from its admissions' order (or a head has a
///         second revision), every author of that list first states a placeholder in list order (a mask, or the
///         save itself where the row asks for a re-bind); then every head is brought to the row's state in the order
///         of the row's admissions. `_built` checks the result against the row: each list's authors in order, each
///         head's state and target, and the order of all admissions.
///
///         How a row's fields map to the answer:
///           status PRESENT / MASKED / ABSENT_PROVEN   entry.status
///           status NOT_A_FOLDER                       entry.status NOT_APPLICABLE, the entry fields filled
///           hiddenBy                                  entry.principalId (the version's, for a version MASKED)
///           entry.target / author                     entry.target (subject or directory record) / entry.principalId
///           entry.by, version.by                      WinnerBy: lens 1, save 2, placement 3
///           fromEveryone                              the pick's fromEveryone
///           version.status / revision / author        version.status / version.target (the record) / principalId
///           version null or absent                    version.status NOT_APPLICABLE
///           firstCall UNFINISHED                      the first call's scanStatus is 2 and its picks are UNKNOWN
///           budget, page                              WinnerBounds.budget, WinnerBounds.page (absent: 0 = none, 64)
///           reads                                     the sum of WinnerInfo.reads over the calls
///         Every row is also read under six other bounds (down to one read and one entry a call): the same answer.
contract WinnerTableTest is WinnerBase {
    bytes32 internal constant F_POSITION = keccak256("efs/family/position-authors/1");
    bytes32 internal constant F_HEADS = keccak256("efs/family/head-authors/1");
    uint8 internal constant BOUND = 1;
    uint8 internal constant MASKED = 2;
    uint8 internal constant RELEASED = 3;

    string internal json;
    bytes32 internal place;
    mapping(bytes32 => bytes32) internal fileOf; // keccak(label) → the file subject
    mapping(bytes32 => bytes32) internal thingOf; // keccak(label) → a folder record, or a file's revision record

    /// One head of a row.
    struct H {
        address author;
        uint8 state;
        bytes32 purpose;
        bytes32 subject;
        bytes32 role;
        bytes32 target; // of a BOUND head
        uint256 admission; // the row's
        uint256 revision; // the row's, 0 when it gives none
        uint256 list; // which list of the row
    }

    H[] internal heads;
    uint256 internal lists;

    function setUp() public override {
        super.setUp();
        json = vm.readFile("test/vectors/everyone-winner.json");
        assertEq(_s(".schema"), "efs-sdk/vectors/everyone-winner/1");
        place = _place("table");
    }

    // ---- json ------------------------------------------------------------------------------------------------

    function _s(string memory path) internal view returns (string memory) {
        return vm.parseJsonString(json, path);
    }

    function _u(string memory path) internal view returns (uint256) {
        return vm.parseJsonUint(json, path);
    }

    function _has(string memory path) internal view returns (bool) {
        return vm.keyExistsJson(json, path);
    }

    function _at(string memory path, uint256 i) internal pure returns (string memory) {
        return string.concat(path, "[", vm.toString(i), "]");
    }

    function _is(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }

    function _who(string memory label) internal returns (address) {
        return makeAddr(string.concat("table/", label));
    }

    // ---- a row's state ---------------------------------------------------------------------------------------

    function _fileFor(string memory label) internal returns (bytes32 file) {
        bytes32 k = keccak256(bytes(label));
        file = fileOf[k];
        if (file == 0) fileOf[k] = file = _file(k);
    }

    /// What a name's target label is on chain: `F…` a file, `D…` a folder.
    function _targetFor(string memory label) internal returns (bytes32 id) {
        if (bytes(label)[0] == "F") return _fileFor(label);
        bytes32 k = keccak256(bytes(label));
        id = thingOf[k];
        if (id == 0) thingOf[k] = id = _directory(k);
    }

    function _revisionFor(string memory fileLabel, string memory label)
        internal
        returns (bytes32 id)
    {
        bytes32 k = keccak256(abi.encode(fileLabel, label));
        id = thingOf[k];
        if (id == 0) thingOf[k] = id = _revision(_fileFor(fileLabel), bytes(label));
    }

    /// Reads one list of a row (`path` is its `heads` array) into `heads`.
    function _list(string memory path, bytes32 purpose, bytes32 subject, string memory fileLabel)
        internal
    {
        for (uint256 k; _has(_at(path, k)); ++k) {
            string memory at = _at(path, k);
            H memory h;
            h.author = _who(_s(string.concat(at, ".author")));
            string memory state = _s(string.concat(at, ".state"));
            h.state = _is(state, "BOUND") ? BOUND : _is(state, "MASKED") ? MASKED : RELEASED;
            if (h.state == RELEASED) assertTrue(_is(state, "RELEASED"), "a state the test knows");
            h.purpose = purpose;
            h.subject = subject;
            h.role = purpose == Purpose.FOLDER ? ROLE : bytes32(0);
            if (h.state == BOUND) {
                string memory target = _s(string.concat(at, ".target"));
                h.target = purpose == Purpose.FOLDER
                    ? _targetFor(target)
                    : _revisionFor(fileLabel, target);
            }
            h.admission = _u(string.concat(at, ".admission"));
            if (_has(string.concat(at, ".revision"))) {
                h.revision = _u(string.concat(at, ".revision"));
            }
            h.list = lists;
            heads.push(h);
        }
        ++lists;
    }

    /// Writes the row's statements (the two passes of the contract comment) and checks the result.
    function _write() internal {
        uint256 n = heads.length;
        // pass 1: placeholders in list order, for every list whose order is not its admissions' order
        for (uint256 l; l < lists; ++l) {
            bool need;
            uint256 last;
            for (uint256 i; i < n; ++i) {
                if (heads[i].list != l) continue;
                if (heads[i].admission < last || heads[i].revision > 1) need = true;
                last = heads[i].admission;
            }
            for (uint256 i; need && i < n; ++i) {
                H memory h = heads[i];
                if (h.list != l) continue;
                if (h.state == BOUND && h.revision > 1) {
                    _sayBind(h.author, h.purpose, h.subject, h.role, h.target);
                } else {
                    _sayMask(h.author, h.purpose, h.subject, h.role);
                }
            }
        }
        // pass 2: every head to its state, oldest admission first
        bool[] memory done = new bool[](n);
        for (uint256 step; step < n; ++step) {
            uint256 pick = type(uint256).max;
            for (uint256 i; i < n; ++i) {
                if (
                    !done[i]
                        && (pick == type(uint256).max || heads[i].admission < heads[pick].admission)
                ) {
                    pick = i;
                }
            }
            done[pick] = true;
            H memory h = heads[pick];
            if (h.state == BOUND) {
                _sayBind(h.author, h.purpose, h.subject, h.role, h.target);
            } else {
                if (h.state == MASKED || _rev(h.author, h.purpose, h.subject, h.role) == 0) {
                    _sayMask(h.author, h.purpose, h.subject, h.role);
                }
                if (h.state == RELEASED) _sayRelease(h.author, h.purpose, h.subject, h.role);
            }
        }
        _built();
    }

    /// The chain holds the row: each list's authors in the row's order with the row's states and targets, and all
    /// admissions in the order of the row's.
    function _built() internal view {
        uint256 n = heads.length;
        uint64[] memory adm = new uint64[](n);
        for (uint256 l; l < lists; ++l) {
            uint256 first = type(uint256).max;
            uint256 count;
            uint256 live;
            for (uint256 i; i < n; ++i) {
                if (heads[i].list != l) continue;
                if (first == type(uint256).max) first = i;
                ++count;
                if (heads[i].state == BOUND) ++live;
            }
            if (count == 0) continue;
            H memory h0 = heads[first];
            bytes32 position = Keys.position(h0.purpose, h0.subject, h0.role);
            FamilyId family = FamilyId.wrap(h0.purpose == Purpose.FOLDER ? F_POSITION : F_HEADS);
            (Coverage c, uint64 gotCount, uint64 gotLive,,) =
                r.g.index.postingHeadOf(family, TypeId.wrap(0), 0, position);
            assertEq(uint8(c), uint8(Coverage.COMPLETE), "built: the list is complete");
            assertEq(gotCount, count, "built: the list's count");
            assertEq(gotLive, live, "built: the list's live count");
            (, uint64[] memory entries,) =
                r.g.index.postingSliceOf(family, TypeId.wrap(0), 0, position, 0, uint16(count));
            (, bytes32[] memory authors, Head[] memory hs,) =
                views.authorHeads(address(r.ledger), position, entries);
            for (uint256 k; k < count; ++k) {
                H memory h = heads[first + k];
                assertEq(authors[k], _pid(h.author), "built: the list's order");
                assertEq(hs[k].state, h.state, "built: a head's state");
                assertEq(hs[k].target, h.target, "built: a head's target");
                if (h.revision != 0) {
                    assertEq(hs[k].revision, h.revision, "built: a head's revision");
                }
                adm[first + k] = hs[k].admission;
            }
        }
        for (uint256 i; i < n; ++i) {
            for (uint256 j; j < n; ++j) {
                if (heads[i].admission < heads[j].admission) {
                    assertLt(adm[i], adm[j], "built: the order of the admissions");
                }
            }
        }
    }

    function _lens(string memory base) internal returns (bytes32[] memory lens, bool everyone) {
        string[] memory labels = vm.parseJsonStringArray(json, string.concat(base, ".lens"));
        uint256 n = labels.length;
        everyone = n != 0 && _is(labels[n - 1], "everyone");
        lens = new bytes32[](everyone ? n - 1 : n);
        for (uint256 i; i < lens.length; ++i) {
            assertFalse(_is(labels[i], "everyone"), "everyone is last");
            lens[i] = _pid(_who(labels[i]));
        }
    }

    function _by(string memory path) internal view returns (uint8) {
        string memory by = _s(path);
        if (_is(by, "lens")) return WinnerBy.LENS;
        if (_is(by, "save")) return WinnerBy.SAVE;
        assertTrue(_is(by, "placement"), "a way of choosing the test knows");
        return WinnerBy.PLACEMENT;
    }

    // ---- a row's expectation ---------------------------------------------------------------------------------

    /// `expect` of a file row, or `expect.version` of a name row, against a version pick. `at` has no status key
    /// when the row's version is null or absent.
    function _expectVersion(string memory at, string memory fileLabel, WinnerPick memory v)
        internal
    {
        if (!_has(string.concat(at, ".status"))) {
            assertEq(uint8(v.status), uint8(Status.NOT_APPLICABLE), "version: none");
            assertEq(v.target, bytes32(0), "version: none names nothing");
            assertEq(v.by, WinnerBy.NONE, "version: none is not chosen");
            return;
        }
        string memory status = _s(string.concat(at, ".status"));
        if (_is(status, "PRESENT")) {
            assertEq(uint8(v.status), uint8(Status.PRESENT), "version: PRESENT");
            assertEq(
                v.target,
                _revisionFor(fileLabel, _s(string.concat(at, ".revision"))),
                "version: revision"
            );
            assertEq(v.targetKind, 1, "version: a record");
            assertEq(v.principalId, _pid(_who(_s(string.concat(at, ".author")))), "version: author");
            assertEq(v.by, _by(string.concat(at, ".by")), "version: by");
            assertEq(
                v.fromEveryone,
                vm.parseJsonBool(json, string.concat(at, ".fromEveryone")),
                "version: fromEveryone"
            );
            assertGt(v.admission, 0, "version: admission");
        } else if (_is(status, "MASKED")) {
            assertEq(uint8(v.status), uint8(Status.MASKED), "version: MASKED");
            assertEq(
                v.principalId, _pid(_who(_s(string.concat(at, ".hiddenBy")))), "version: hiddenBy"
            );
            assertEq(v.target, bytes32(0), "version: a hidden version names nothing");
            assertEq(v.by, WinnerBy.LENS, "version: hidden by a listed author");
            assertFalse(v.fromEveryone, "version: hidden by a listed author");
        } else {
            assertTrue(_is(status, "ABSENT_PROVEN"), "a version status the test knows");
            assertEq(uint8(v.status), uint8(Status.ABSENT_PROVEN), "version: ABSENT_PROVEN");
            assertEq(v.target, bytes32(0), "version: absent names nothing");
            assertEq(v.by, WinnerBy.NONE, "version: absent is not chosen");
        }
    }

    function _expectName(string memory base, Paged memory got) internal {
        string memory x = string.concat(base, ".expect");
        string memory status = _s(string.concat(x, ".status"));
        WinnerPick memory e = got.entry;
        if (_is(status, "PRESENT") || _is(status, "NOT_A_FOLDER")) {
            string memory target = _s(string.concat(x, ".entry.target"));
            bool folder = bytes(target)[0] == "D";
            assertEq(
                uint8(e.status),
                uint8(_is(status, "PRESENT") ? Status.PRESENT : Status.NOT_APPLICABLE),
                "entry: status"
            );
            assertEq(e.target, _targetFor(target), "entry: target");
            assertEq(e.targetKind, folder ? 1 : 2, "entry: target kind");
            assertEq(
                e.principalId, _pid(_who(_s(string.concat(x, ".entry.author")))), "entry: author"
            );
            assertEq(e.by, _by(string.concat(x, ".entry.by")), "entry: by");
            assertEq(
                e.fromEveryone,
                vm.parseJsonBool(json, string.concat(x, ".entry.fromEveryone")),
                "entry: fromEveryone"
            );
            assertGt(e.admission, 0, "entry: admission");
            _expectVersion(string.concat(x, ".version"), target, got.version);
            return;
        }
        if (_is(status, "MASKED")) {
            assertEq(uint8(e.status), uint8(Status.MASKED), "entry: MASKED");
            assertEq(
                e.principalId, _pid(_who(_s(string.concat(x, ".hiddenBy")))), "entry: hiddenBy"
            );
            assertEq(e.by, WinnerBy.LENS, "entry: hidden by a listed author");
            assertFalse(e.fromEveryone, "entry: hidden by a listed author");
        } else {
            assertTrue(_is(status, "ABSENT_PROVEN"), "a status the test knows");
            assertEq(uint8(e.status), uint8(Status.ABSENT_PROVEN), "entry: ABSENT_PROVEN");
            assertEq(e.principalId, bytes32(0), "entry: absent names nobody");
            assertEq(e.by, WinnerBy.NONE, "entry: absent is not chosen");
        }
        assertEq(e.target, bytes32(0), "entry: names nothing");
        assertEq(uint8(got.version.status), uint8(Status.NOT_APPLICABLE), "version: none");
    }

    /// The row's `firstCall` and `reads`, of the read made with the row's own bounds.
    function _expectCalls(string memory base, Paged memory got) internal view {
        bool unfinished = _has(string.concat(base, ".firstCall"))
            && _is(_s(string.concat(base, ".firstCall")), "UNFINISHED");
        if (unfinished) {
            assertEq(got.first, SCAN_LIMIT, "firstCall: UNFINISHED");
            assertGt(got.calls, 1, "firstCall: UNFINISHED, then read on");
        } else {
            assertEq(got.first, SCAN_EXHAUSTED, "firstCall: the answer");
            assertEq(got.calls, 1, "one call");
        }
        if (_has(string.concat(base, ".reads"))) {
            assertEq(got.reads, _u(string.concat(base, ".reads")), "reads");
        }
    }

    function _bound(string memory base, string memory key) internal view returns (uint256) {
        string memory path = string.concat(base, ".", key);
        return _has(path) ? _u(path) : 0;
    }

    /// The other bounds every row is read under: (budget, page).
    function _others() internal pure returns (uint32[2][6] memory) {
        return [
            [uint32(1), 1],
            [uint32(2), 1],
            [uint32(3), 2],
            [uint32(5), 64],
            [uint32(0), 1],
            [uint32(0), 2]
        ];
    }

    // ---- the rows --------------------------------------------------------------------------------------------

    function _case(uint256 i) internal {
        string memory base = _at(".cases", i);
        _list(string.concat(base, ".name.heads"), Purpose.FOLDER, place, "");
        string[] memory files = vm.parseJsonKeys(json, string.concat(base, ".files"));
        for (uint256 f; f < files.length; ++f) {
            _list(
                string.concat(base, ".files.", files[f], ".heads"),
                Purpose.HEAD,
                _fileFor(files[f]),
                files[f]
            );
        }
        _write();
        (bytes32[] memory lens, bool everyone) = _lens(base);
        bool folderStep = vm.parseJsonBool(json, string.concat(base, ".folderStep"));
        Paged memory got = _winnerAt(
            place,
            folderStep,
            lens,
            everyone,
            uint32(_bound(base, "budget")),
            uint16(_bound(base, "page"))
        );
        _expectCalls(base, got);
        _expectName(base, got);
        uint32[2][6] memory others = _others();
        for (uint256 k; k < others.length; ++k) {
            Paged memory again =
                _winnerAt(place, folderStep, lens, everyone, others[k][0], uint16(others[k][1]));
            _samePick(again.entry, got.entry, "other bounds: the same entry");
            _samePick(again.version, got.version, "other bounds: the same version");
        }
    }

    function _fileCase(uint256 i) internal {
        string memory base = _at(".fileCases", i);
        string memory label = _s(string.concat(base, ".file"));
        bytes32 file = _fileFor(label);
        _list(string.concat(base, ".heads"), Purpose.HEAD, file, label);
        _write();
        (bytes32[] memory lens, bool everyone) = _lens(base);
        Paged memory got = _versionAt(
            file, lens, everyone, uint32(_bound(base, "budget")), uint16(_bound(base, "page"))
        );
        _expectCalls(base, got);
        _expectVersion(string.concat(base, ".expect"), label, got.version);
        uint32[2][6] memory others = _others();
        for (uint256 k; k < others.length; ++k) {
            Paged memory again =
                _versionAt(file, lens, everyone, others[k][0], uint16(others[k][1]));
            _samePick(again.version, got.version, "other bounds: the same version");
        }
    }

    /// The table has the rows the tests below name: 27 name rows and 7 file rows, none left out.
    function test_the_table_has_27_name_rows_and_7_file_rows() public view {
        assertTrue(_has(_at(".cases", 26)) && !_has(_at(".cases", 27)), "27 name rows");
        assertTrue(_has(_at(".fileCases", 6)) && !_has(_at(".fileCases", 7)), "7 file rows");
    }

    function test_case_00_a_listed_authors_entry_decides() public {
        _case(0);
    }

    function test_case_01_a_listed_authors_mask_hides_the_name() public {
        _case(1);
    }

    function test_case_02_a_strangers_mask_hides_nothing() public {
        _case(2);
    }

    function test_case_03_the_newest_save_beats_the_newest_placement() public {
        _case(3);
    }

    function test_case_04_a_rebind_bumps_a_file() public {
        _case(4);
    }

    function test_case_05_masked_and_released_heads_are_skipped() public {
        _case(5);
    }

    function test_case_06_a_listed_authors_head_wins_the_version() public {
        _case(6);
    }

    function test_case_07_no_extra_rank_for_a_listed_authors_head() public {
        _case(7);
    }

    function test_case_08_a_listed_mask_on_the_chosen_file_hides_its_version() public {
        _case(8);
    }

    function test_case_09_a_listed_entry_without_a_listed_version() public {
        _case(9);
    }

    function test_case_10_two_authors_name_one_file() public {
        _case(10);
    }

    function test_case_11_a_file_with_a_save_beats_a_newer_folder() public {
        _case(11);
    }

    function test_case_12_no_save_anywhere_the_newest_entry_a_folder() public {
        _case(12);
    }

    function test_case_13_a_file_whose_saves_were_all_taken_back() public {
        _case(13);
    }

    function test_case_14_a_folder_step_picks_among_folders() public {
        _case(14);
    }

    function test_case_15_a_folder_step_with_only_files() public {
        _case(15);
    }

    function test_case_16_a_folder_step_a_listed_authors_file() public {
        _case(16);
    }

    function test_case_17_nothing_at_the_name() public {
        _case(17);
    }

    function test_case_18_a_lens_without_everyone() public {
        _case(18);
    }

    function test_case_19_unfinished_after_one_read() public {
        _case(19);
    }

    function test_case_20_the_early_stop() public {
        _case(20);
    }

    function test_case_21_the_winners_entry_is_its_newest() public {
        _case(21);
    }

    function test_case_22_a_partial_scan_is_never_a_winner() public {
        _case(22);
    }

    function test_case_23_a_listed_release_falls_through() public {
        _case(23);
    }

    function test_case_24_a_folder_step_a_listed_mask() public {
        _case(24);
    }

    function test_case_25_a_folder_step_two_files() public {
        _case(25);
    }

    function test_case_26_a_listed_authors_head_counts_as_anyones() public {
        _case(26);
    }

    function test_file_case_0() public {
        _fileCase(0);
    }

    function test_file_case_1() public {
        _fileCase(1);
    }

    function test_file_case_2() public {
        _fileCase(2);
    }

    function test_file_case_3() public {
        _fileCase(3);
    }

    function test_file_case_4() public {
        _fileCase(4);
    }

    function test_file_case_5() public {
        _fileCase(5);
    }

    function test_file_case_6() public {
        _fileCase(6);
    }
}
