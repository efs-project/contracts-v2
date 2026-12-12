// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {console2} from "forge-std/Test.sol";
import {WinnerBase} from "./WinnerBase.sol";
import {WinnerBy, WinnerPick} from "../../src/interfaces/IWinnerReader.sol";
import {Purpose} from "../../src/interfaces/Actions.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {Keys} from "../../src/lib/Keys.sol";

/// @notice `WinnerReader` paged to the end equals an oracle that has no bounds, over seeded random worlds.
///
///         A world is one name at a fresh place, three files and two folders, and six authors who make a random
///         run of statements, each a publication of its own: entries at the name (a file, a folder, a record that
///         is no folder, an address), saves on the files (a root or a child revision of the file, a revision of
///         another file, a folder record, the file subject, an address), masks, releases and re-binds. The Realm
///         has no validator, so the malformed statements land.
///
///         The oracle does not read a list. It reads every author's head at the name and at each file straight
///         from the ledger (`head`), knows from the world which targets are well-formed, and applies the rule of
///         `IWinnerReader` in the plainest way: all candidates at once, no budget, no page, no continuation.
///
///         The reader is asked the same questions under random Lenses (none to three listed authors, with and
///         without everyone), both step kinds, and random budgets and page sizes, read to the end; every field of
///         its answer must equal the oracle's.
contract WinnerPropertyTest is WinnerBase {
    uint256 internal constant AUTHORS = 6;
    uint256 internal constant FILES = 3;

    address[] internal who;
    bytes32 internal someone = bytes32(uint256(uint160(address(0xBEEF))));
    bytes32 internal nameRecord;
    uint256 internal rng;

    mapping(bytes32 => bool) internal isFile;
    mapping(bytes32 => bool) internal isFolder;
    mapping(bytes32 => bytes32) internal savesOf; // a well-formed revision → its file

    struct World {
        bytes32 place;
        bytes32[] files;
        bytes32[][] revisions; // per file: two roots and a child
        bytes32[] folders;
    }

    struct Hd {
        uint8 state;
        uint64 revision;
        uint64 admission;
        uint8 kind;
        bytes32 target;
    }

    /// What the scenarios covered, so a run that never reaches a branch of the rule fails loudly.
    struct Seen {
        uint256 bySave;
        uint256 byPlacement;
        uint256 byLens;
        uint256 masked;
        uint256 absent;
        uint256 notAFolder;
        uint256 invalid;
        uint256 paged;
        uint256 folders;
    }

    Seen internal seen;

    function setUp() public override {
        withoutValidator = true;
        super.setUp();
        who = _authorsN("property", AUTHORS);
        nameRecord = Keys.recordFromHash(typeIds[T_NAME], ROLE);
    }

    function _r(uint256 n) internal returns (uint256) {
        rng = uint256(keccak256(abi.encode(rng)));
        return rng % n;
    }

    // ---- a world ---------------------------------------------------------------------------------------------

    function _world(uint256 seed) internal returns (World memory w) {
        w.place = bytes32(uint256(uint160(uint256(keccak256(abi.encode("property/place", seed))))));
        w.files = new bytes32[](FILES);
        w.revisions = new bytes32[][](FILES);
        for (uint256 f; f < FILES; ++f) {
            w.files[f] = _file(keccak256(abi.encode("property/file", seed, f)));
            isFile[w.files[f]] = true;
            w.revisions[f] = new bytes32[](3);
            w.revisions[f][0] = _revision(w.files[f], "one");
            w.revisions[f][1] = _revision(w.files[f], "two");
            w.revisions[f][2] =
                _record(T_CHILD, EfsFiles.childBody(w.revisions[f][0], w.files[f], "three"));
            for (uint256 k; k < 3; ++k) {
                savesOf[w.revisions[f][k]] = w.files[f];
            }
        }
        w.folders = new bytes32[](2);
        for (uint256 d; d < 2; ++d) {
            w.folders[d] = _directory(keccak256(abi.encode("property/folder", seed, d)));
            isFolder[w.folders[d]] = true;
        }
    }

    function _hd(bytes32 principal, bytes32 position) internal view returns (Hd memory h) {
        (h.state, h.revision, h.admission, h.kind,,, h.target,) =
            r.hot.head(Keys.binding(principal, position));
    }

    /// A random run of statements about the world's name and files.
    function _statements(World memory w, uint256 count) internal {
        for (uint256 i; i < count; ++i) {
            address a = who[_r(AUTHORS)];
            bool atName = _r(5) < 2;
            uint256 f = _r(FILES);
            bytes32 purpose = atName ? Purpose.FOLDER : Purpose.HEAD;
            bytes32 subject = atName ? w.place : w.files[f];
            bytes32 role = atName ? ROLE : bytes32(0);
            uint256 act = _r(10);
            uint8 state = _hd(_pid(a), Keys.position(purpose, subject, role)).state;
            if (act >= 8 && (state == 1 || state == 2)) {
                _sayRelease(a, purpose, subject, role);
            } else if (act >= 6) {
                _sayMask(a, purpose, subject, role);
            } else {
                uint256 t = _r(10);
                bytes32 target;
                if (atName) {
                    target = t < 6
                        ? w.files[_r(FILES)]
                        : t < 8
                            ? w.folders[_r(2)]
                            : t == 8 ? (_r(2) == 0 ? w.revisions[f][0] : nameRecord) : someone;
                } else {
                    target = t < 6
                        ? w.revisions[f][_r(3)]
                        : t == 6
                            ? w.revisions[(f + 1) % FILES][_r(3)]
                            : t == 7 ? w.folders[_r(2)] : t == 8 ? w.files[f] : someone;
                }
                _sayBind(a, purpose, subject, role, target);
            }
        }
    }

    // ---- the oracle ------------------------------------------------------------------------------------------

    function _pick(uint8 by, bytes32 principal, Hd memory h, Status status)
        internal
        pure
        returns (WinnerPick memory x)
    {
        x.status = status;
        x.by = by;
        x.fromEveryone = by != WinnerBy.LENS;
        x.principalId = principal;
        x.revision = h.revision;
        x.admission = h.admission;
        if (h.state == 1) {
            x.targetKind = h.kind;
            x.target = h.target;
        }
    }

    /// The newest well-formed save of `file` from any author.
    function _newestSave(bytes32 file) internal view returns (bytes32 principal, Hd memory best) {
        bytes32 position = Keys.position(Purpose.HEAD, file, 0);
        for (uint256 i; i < AUTHORS; ++i) {
            Hd memory h = _hd(_pid(who[i]), position);
            if (h.state == 1 && savesOf[h.target] == file && h.admission > best.admission) {
                (principal, best) = (_pid(who[i]), h);
            }
        }
    }

    function _oracleVersion(bytes32 file, bytes32[] memory lens, bool everyone)
        internal
        view
        returns (WinnerPick memory v)
    {
        bytes32 position = Keys.position(Purpose.HEAD, file, 0);
        for (uint256 i; i < lens.length; ++i) {
            Hd memory h = _hd(lens[i], position);
            if (h.state == 1) {
                return _pick(
                    WinnerBy.LENS,
                    lens[i],
                    h,
                    savesOf[h.target] == file ? Status.PRESENT : Status.INVALID
                );
            }
            if (h.state == 2) return _pick(WinnerBy.LENS, lens[i], h, Status.MASKED);
        }
        v.status = Status.ABSENT_PROVEN;
        if (!everyone) return v;
        (bytes32 principal, Hd memory best) = _newestSave(file);
        if (best.admission != 0) return _pick(WinnerBy.SAVE, principal, best, Status.PRESENT);
    }

    function _oracle(World memory w, bool folderStep, bytes32[] memory lens, bool everyone)
        internal
        view
        returns (WinnerPick memory e, WinnerPick memory v)
    {
        v.status = Status.NOT_APPLICABLE;
        bytes32 position = Keys.position(Purpose.FOLDER, w.place, ROLE);
        for (uint256 i; i < lens.length; ++i) {
            Hd memory h = _hd(lens[i], position);
            if (h.state == 2) return (_pick(WinnerBy.LENS, lens[i], h, Status.MASKED), v);
            if (h.state != 1) continue;
            if (h.target == w.place) return (_pick(WinnerBy.LENS, lens[i], h, Status.INVALID), v);
            if (h.kind == 2 && !folderStep) {
                return (
                    _pick(WinnerBy.LENS, lens[i], h, Status.PRESENT),
                    _oracleVersion(h.target, lens, everyone)
                );
            }
            Status s = isFolder[h.target]
                ? Status.PRESENT
                : h.kind == 2 ? Status.NOT_APPLICABLE : Status.INVALID;
            return (_pick(WinnerBy.LENS, lens[i], h, s), v);
        }
        e.status = Status.ABSENT_PROVEN;
        if (!everyone) return (e, v);

        // everyone: every author's BOUND, well-formed entry
        bytes32 folderBy;
        Hd memory folder; // the newest folder entry
        bytes32 fileBy;
        Hd memory file; // the newest file entry
        bytes32 winner_;
        uint64 newest; // the newest save of any named file
        for (uint256 i; i < AUTHORS; ++i) {
            Hd memory h = _hd(_pid(who[i]), position);
            if (h.state != 1 || h.target == w.place) continue;
            if (isFolder[h.target]) {
                if (h.admission > folder.admission) (folderBy, folder) = (_pid(who[i]), h);
            } else if (isFile[h.target]) {
                if (h.admission > file.admission) (fileBy, file) = (_pid(who[i]), h);
                (, Hd memory save) = _newestSave(h.target);
                if (save.admission > newest) (winner_, newest) = (h.target, save.admission);
            }
        }
        if (folderStep) {
            if (folder.admission != 0) {
                return (_pick(WinnerBy.PLACEMENT, folderBy, folder, Status.PRESENT), v);
            }
            if (file.admission != 0) {
                return (_pick(WinnerBy.PLACEMENT, fileBy, file, Status.NOT_APPLICABLE), v);
            }
            return (e, v);
        }
        if (newest != 0) {
            // the newest entry naming the winner
            bytes32 by;
            Hd memory entry;
            for (uint256 i; i < AUTHORS; ++i) {
                Hd memory h = _hd(_pid(who[i]), position);
                if (h.state == 1 && h.target == winner_ && h.admission > entry.admission) {
                    (by, entry) = (_pid(who[i]), h);
                }
            }
            return
                (
                    _pick(WinnerBy.SAVE, by, entry, Status.PRESENT),
                    _oracleVersion(winner_, lens, true)
                );
        }
        if (folder.admission > file.admission) {
            return (_pick(WinnerBy.PLACEMENT, folderBy, folder, Status.PRESENT), v);
        }
        if (file.admission != 0) {
            return (
                _pick(WinnerBy.PLACEMENT, fileBy, file, Status.PRESENT),
                _oracleVersion(file.target, lens, true)
            );
        }
        return (e, v);
    }

    // ---- the questions ---------------------------------------------------------------------------------------

    function _randomLens() internal returns (bytes32[] memory lens, bool everyone) {
        uint256 n = _r(6); // half the Lenses are everyone alone
        n = n < 3 ? 0 : n - 2;
        lens = new bytes32[](n);
        uint256 start = _r(AUTHORS);
        uint256 stride = _r(2) == 0 ? 1 : AUTHORS - 1; // forwards or backwards: no author twice
        for (uint256 i; i < n; ++i) {
            lens[i] = _pid(who[(start + i * stride) % AUTHORS]);
        }
        everyone = n == 0 || _r(6) != 0;
    }

    function _randomBounds() internal returns (uint32 budget, uint16 page) {
        uint32[8] memory budgets = [uint32(0), 1, 2, 3, 4, 6, 9, 15];
        uint16[5] memory pages = [uint16(0), 1, 2, 3, 5];
        return (budgets[_r(8)], pages[_r(5)]);
    }

    function _note(WinnerPick memory e, Paged memory got) internal {
        if (e.by == WinnerBy.SAVE) ++seen.bySave;
        if (e.by == WinnerBy.PLACEMENT) ++seen.byPlacement;
        if (e.by == WinnerBy.LENS) ++seen.byLens;
        if (e.status == Status.MASKED || got.version.status == Status.MASKED) ++seen.masked;
        if (e.status == Status.ABSENT_PROVEN || got.version.status == Status.ABSENT_PROVEN) {
            ++seen.absent;
        }
        if (e.status == Status.NOT_APPLICABLE) ++seen.notAFolder;
        if (e.status == Status.INVALID || got.version.status == Status.INVALID) ++seen.invalid;
        if (e.status == Status.PRESENT && e.targetKind == 1) ++seen.folders;
        if (got.calls > 1) ++seen.paged;
    }

    /// One world: its statements, then questions at the name and at each file, against the oracle.
    function _scenario(uint256 seed) internal {
        rng = seed;
        World memory w = _world(seed);
        _statements(w, 10 + _r(36));
        for (uint256 q; q < 6; ++q) {
            (bytes32[] memory lens, bool everyone) = _randomLens();
            bool folderStep = _r(4) == 0;
            (uint32 budget, uint16 page) = _randomBounds();
            (WinnerPick memory e, WinnerPick memory v) = _oracle(w, folderStep, lens, everyone);
            Paged memory got = _winnerAt(w.place, folderStep, lens, everyone, budget, page);
            _samePick(got.entry, e, "the entry is the oracle's");
            _samePick(got.version, v, "the version is the oracle's");
            _note(e, got);
            if (q == 0) {
                // and in one call
                Paged memory whole = _winnerAt(w.place, folderStep, lens, everyone, 0, 0);
                assertEq(whole.calls, 1);
                _samePick(whole.entry, e, "in one call: the entry");
                _samePick(whole.version, v, "in one call: the version");
            }
        }
        for (uint256 f; f < FILES; ++f) {
            (bytes32[] memory lens, bool everyone) = _randomLens();
            (uint32 budget, uint16 page) = _randomBounds();
            Paged memory got = _versionAt(w.files[f], lens, everyone, budget, page);
            _samePick(got.version, _oracleVersion(w.files[f], lens, everyone), "a file's version");
        }
    }

    /// Twenty worlds from fixed seeds (what fits one test's gas with room), and a check that between them they
    /// reach every branch of the rule.
    function test_seeded_worlds_equal_the_oracle() public {
        for (uint256 i; i < 20; ++i) {
            _scenario(uint256(keccak256(abi.encode("winner/property", i))));
        }
        console2.log(
            "- by save, by placement, by lens:", seen.bySave, seen.byPlacement, seen.byLens
        );
        console2.log("- masked, absent, not a folder:", seen.masked, seen.absent, seen.notAFolder);
        console2.log("- invalid, folders, paged:", seen.invalid, seen.folders, seen.paged);
        assertGt(seen.bySave, 15, "entries by the newest save");
        assertGt(seen.byPlacement, 8, "entries by the newest entry");
        assertGt(seen.byLens, 20, "entries by a listed author");
        assertGt(seen.masked, 10, "hidden names or versions");
        assertGt(seen.absent, 5, "absent names or versions");
        assertGt(seen.notAFolder, 5, "folder steps that are files");
        assertGt(seen.invalid, 3, "a listed author's malformed statement");
        assertGt(seen.folders, 5, "folders");
        assertGt(seen.paged, 20, "reads of more than one call");
    }

    /// The same for any seed.
    function testFuzz_a_seeded_world_equals_the_oracle(uint256 seed) public {
        _scenario(seed);
    }
}
