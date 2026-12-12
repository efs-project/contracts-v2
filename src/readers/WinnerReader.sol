// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Purpose} from "../interfaces/Actions.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {ILedgerViews} from "../interfaces/ILedgerViews.sol";
import {
    IWinnerReader,
    WinnerBounds,
    WinnerBy,
    WinnerInfo,
    WinnerPick,
    WinnerQuery
} from "../interfaces/IWinnerReader.sol";
import {TopicPageInfo} from "../interfaces/Readers.sol";
import {BasisCommit, Coverage, Status} from "../interfaces/Results.sol";
import {Head} from "../interfaces/Views.sol";
import {FamilyRecipe} from "../lib/FamilyRecipe.sol";
import {Keys} from "../lib/Keys.sol";
import {E_TOPIC_INCONSISTENT, E_TOPIC_STATUS, TopicReaderBase} from "./TopicReaderBase.sol";

// Narrowing casts are head fields the facets already range-checked (`_authors`, `_lens`) and continuation words
// checked against the admission count; the loops make a bounded set of calls per list entry, stopped by the budget,
// the page and the gas reserve.
// forge-lint: disable-start(unsafe-typecast)
// forge-lint: disable-start(calls-loop)
// forge-lint: disable-start(require-revert-in-loop)

/// @title WinnerReader/1 — the winner at a position (docs/design/winner-reader.md)
/// @notice Which file or folder a name shows, and which version of a file, under a Lens that may end with everyone.
///         The rule is on `IWinnerReader`. Immutable and stateless, built on `TopicReaderBase`: the same gate, the
///         same list reads with the index's coverage, the same named faults.
///
///         What it reads. The listed authors' heads at the name and at a file through `LedgerViews.headsAt`. Under
///         everyone, the name's authors from `position-authors` (family 20, key the name's FOLDER position) and a
///         file's savers from `head-authors` (family 22, key the file's HEAD position): the list's head, slices from
///         its end, and `LedgerViews.authorHeads` for each slice. Both lists are in first-statement order, which is
///         not the order of the newest save, so a list is read until the BOUND authors found equal its live count
///         (or to its start); a list whose live count is 0 is opened and not read.
///
///         One pass, no memory between calls. The newest save is a running maximum over every BOUND head of every
///         candidate file, so the reader keeps one best save, the newest entry that names its file, and the newest
///         entry of each kind for rule 5 and rule 6. A second entry naming the file that leads costs nothing; a
///         second entry naming a file this call already read to its end is skipped (at most 64 files remembered per
///         call); across calls such a file is read again, which costs reads and never changes the answer.
///
///         The well-formed check (rule 7) runs only on a head or entry that would otherwise take the lead, so a call
///         makes at most one check per BOUND statement it reads: for a save, the two reads `FilesFinalValidator`
///         makes (`recordHeader`, then the record's file word through `bodyWord`); for a folder entry, the header.
///         A file entry needs no read: the kernel gives target kind SUBJECT only to a created subject.
///
///         The work of one call (budget B, 0 = none; page P): at most `P * P + 3 * P + 3` reads, and at most B when
///         B is not 0. Behind its reads the reader makes at most 10 calls of fixed work (the gate 5; the lists'
///         recipes at most 3; then either the listed authors' heads at the name, or the heads of the two lists a
///         continuation left open) and at most 4 calls a read (its share of a slice and of `authorHeads`, and one
///         check of two calls). `test/readers/WinnerReader.t.sol` counts both; the design note has the gas.
///
///         Lists. Answers that need a list are given only when the index reports that list COMPLETE and the live
///         generation keeps it for the purpose (`_keeps`): otherwise the call is refused, UNKNOWN or UNSUPPORTED, as
///         the topic readers refuse. An answer the listed authors give alone needs no list and is always served.
/// @dev Faults are the named reverts of `TopicReaderBase`. `E_TOPIC_INCONSISTENT(1)` here also covers a list whose
///      start is reached with fewer BOUND heads than its live count, and `E_TOPIC_INCONSISTENT(4)` a `headsAt` reply
///      that contradicts itself.
contract WinnerReader is TopicReaderBase, IWinnerReader {
    bytes32 internal constant DOM_QUERY = keccak256("efs/winner/query/1");
    uint256 internal constant PAGE_MAX = 64;
    /// Files a call remembers having read to the end (the in-call de-duplication).
    uint256 internal constant SEEN_MAX = 64;
    uint8 internal constant VIEW_PATH = 1;
    uint8 internal constant VIEW_FILE = 2;
    /// Reading the name's authors, and each candidate file's savers.
    uint256 internal constant PHASE_NAME = 1;
    /// The entry is chosen and its newest save known; the listed authors' heads at the file are still to read.
    uint256 internal constant PHASE_LENS = 2;
    /// The entry is chosen (or the read is `versionAt`); reading the file's savers.
    uint256 internal constant PHASE_FILE = 3;
    uint256 internal constant LIST_NONE = 0;
    /// A file whose list is still to open.
    uint256 internal constant LIST_PENDING = 1;
    uint256 internal constant LIST_OPEN = 2;
    uint8 internal constant TARGET_RECORD = 1;
    uint8 internal constant TARGET_SUBJECT = 2;
    /// version, queryHash, executionSet, indexGeneration, origin, then the 28 words of `State`.
    uint256 internal constant CONTINUATION_BYTES = 33 * 32;

    bytes32 public immutable ROOT_TYPE;
    bytes32 public immutable CHILD_TYPE;
    bytes32 public immutable DIRECTORY_TYPE;

    /// One statement kept between reads: who, what it names, its head's admission and revision. `admission` 0: none.
    struct Slot {
        bytes32 principalId;
        bytes32 target;
        uint256 admission;
        uint256 revision;
    }

    /// Where a read is: everything a continuation carries. Every field is a full word, so any 32 bytes decode;
    /// `_resume` checks the ranges.
    struct State {
        uint256 phase;
        /// The name's list: opened, the entries `[0, nameHi)` unread, the BOUND authors found.
        uint256 nameOpen;
        uint256 nameHi;
        uint256 nameFound;
        /// The file whose savers are being read (`cand.target`): LIST_*, its unread entries and BOUND authors found.
        uint256 fileList;
        uint256 fileHi;
        uint256 fileFound;
        /// How the entry was chosen (a `WinnerBy` value; set once the entry is chosen).
        uint256 entryBy;
        /// The name entry that named the file being read (PHASE_NAME); in PHASE_FILE only its target, the file.
        Slot cand;
        /// The chosen entry; while the name is read, the newest entry naming the file of `save`.
        Slot entry;
        /// The newest save found so far: the saver, the revision record.
        Slot save;
        /// The newest well-formed folder entry, and the newest file entry (rule 5 and rule 6).
        Slot dir;
        Slot placed;
    }

    /// One call's bounds and progress.
    struct Work {
        uint256 left;
        uint256 reads;
        uint256 page;
        uint256 gasReserve;
        uint256 nameRead;
        uint8 stop;
        Status refuse;
        bool asked;
        bool done;
        bool folderStep;
        bool everyone;
        bytes32[] seen;
        uint256 seenCount;
    }

    /// @param rootType_ the `files-root/1` Type id; @param childType_ `files-child/1`; @param directoryType_
    ///        `files-directory/1`
    constructor(
        address ledger_,
        address views_,
        address reads_,
        bytes32 rootType_,
        bytes32 childType_,
        bytes32 directoryType_
    ) TopicReaderBase(ledger_, views_, reads_) {
        ROOT_TYPE = rootType_;
        CHILD_TYPE = childType_;
        DIRECTORY_TYPE = directoryType_;
    }

    // =============================================================================================
    // Paged and single-call reads
    // =============================================================================================

    /// @inheritdoc IWinnerReader
    function winnerAtOnce(
        WinnerQuery calldata query,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        WinnerBounds calldata bounds
    )
        external
        view
        returns (WinnerInfo memory info, WinnerPick memory entry, WinnerPick memory version)
    {
        (info, entry, version) = winnerAt(query, lens, expected, msg.data[0:0], bounds);
        _requireComplete(info);
    }

    /// @inheritdoc IWinnerReader
    function versionAtOnce(
        bytes32 file,
        bool everyone,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        WinnerBounds calldata bounds
    ) external view returns (WinnerInfo memory info, WinnerPick memory version) {
        (info, version) = versionAt(file, everyone, lens, expected, msg.data[0:0], bounds);
        _requireComplete(info);
    }

    function _requireComplete(WinnerInfo memory info) private pure {
        if (info.q.status != Status.PRESENT || info.scanStatus != SCAN_EXHAUSTED) {
            revert E_WINNER_INCOMPLETE(info.q.status, info.scanStatus);
        }
    }

    /// @inheritdoc IWinnerReader
    function winnerAt(
        WinnerQuery calldata query,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        bytes calldata trustedSameTxContinuation,
        WinnerBounds calldata bounds
    )
        public
        view
        returns (WinnerInfo memory info, WinnerPick memory entry, WinnerPick memory version)
    {
        Run memory r;
        State memory s;
        Work memory w;
        r.place = query.place;
        w.folderStep = query.folderStep;
        w.everyone = query.everyone;
        r.queryHash = keccak256(
            abi.encode(
                DOM_QUERY,
                LEDGER,
                VIEW_PATH,
                query.place,
                query.nameRole,
                query.folderStep,
                query.everyone,
                lens
            )
        );
        _begin(r, s, w, expected, lens.length, trustedSameTxContinuation, bounds, info);
        bytes32 position = Keys.position(Purpose.FOLDER, query.place, query.nameRole);
        if (w.refuse == Status.UNSET && s.phase == 0) {
            _listed(r, s, w, lens, position, entry, version);
        }
        if (w.refuse == Status.UNSET && !w.done && s.phase == PHASE_NAME) {
            _name(r, s, w, position, entry, version);
        }
        // a file entry is chosen (by a listed author, or from everyone): its version
        if (w.refuse == Status.UNSET && !w.done && w.stop == 0 && s.phase != PHASE_NAME) {
            _version(r, s, w, lens, version);
            if (w.done) {
                entry.status = Status.PRESENT;
                entry.by = uint8(s.entryBy);
                entry.fromEveryone = s.entryBy != WinnerBy.LENS;
                entry.targetKind = TARGET_SUBJECT;
                _fill(entry, s.entry);
            }
        }
        _end(r, s, w, info);
        if (!w.done) (entry, version) = (_unknown(), _unknown());
    }

    /// @inheritdoc IWinnerReader
    function versionAt(
        bytes32 file,
        bool everyone,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        bytes calldata trustedSameTxContinuation,
        WinnerBounds calldata bounds
    ) public view returns (WinnerInfo memory info, WinnerPick memory version) {
        Run memory r;
        State memory s;
        Work memory w;
        w.everyone = everyone;
        r.queryHash = keccak256(abi.encode(DOM_QUERY, LEDGER, VIEW_FILE, file, everyone, lens));
        _begin(r, s, w, expected, lens.length, trustedSameTxContinuation, bounds, info);
        if (w.refuse == Status.UNSET) {
            // a continuation of this read is always in PHASE_FILE, and names this file
            if (s.phase != 0 && (s.phase != PHASE_FILE || s.cand.target != file)) {
                w.refuse = Status.INVALID;
            } else {
                if (s.phase == 0) s.entry = Slot(0, file, 0, 0);
                _version(r, s, w, lens, version);
            }
        }
        _end(r, s, w, info);
        if (!w.done) version = _unknown();
    }

    // =============================================================================================
    // Opening and closing a call
    // =============================================================================================

    /// The gate of `TopicReaderBase` (the basis, the layout, the Lens bound, the expected basis, the index profile),
    /// then the bounds and the continuation. An empty Lens is INVALID unless the Lens ends with everyone.
    function _begin(
        Run memory r,
        State memory s,
        Work memory w,
        BasisCommit calldata expected,
        uint256 listed,
        bytes calldata continuation,
        WinnerBounds calldata bounds,
        WinnerInfo memory info
    ) private view {
        TopicPageInfo memory scratch;
        (Status st,) = _open(r, expected, listed, !w.everyone, continuation[0:0], 0, scratch);
        info.q.observed = r.observed;
        info.startsAtOrigin = continuation.length == 0;
        w.left = bounds.budget == 0 ? type(uint256).max : bounds.budget;
        w.page = bounds.page == 0 || bounds.page > PAGE_MAX ? PAGE_MAX : bounds.page;
        w.gasReserve = bounds.gasReserve;
        if (st == Status.PRESENT && continuation.length != 0) st = _resume(r, s, w, continuation);
        if (st != Status.PRESENT) w.refuse = st;
    }

    /// A continuation is `abi.encode(1, queryHash, executionSet, indexGeneration, origin, State)`: INVALID when
    /// malformed, for another query, or holding a state this query cannot be in; BASIS_STALE when made under another
    /// index generation or execution set, or when anything was admitted since (every call of one read sees one
    /// state of the chain: a winner is never put together from two).
    function _resume(Run memory r, State memory s, Work memory w, bytes calldata c)
        private
        pure
        returns (Status)
    {
        if (c.length != CONTINUATION_BYTES) return Status.INVALID;
        (
            uint256 version,
            bytes32 queryHash,
            bytes32 executionSet,
            uint256 indexGeneration,
            uint256 origin
        ) = abi.decode(c[:160], (uint256, bytes32, bytes32, uint256, uint256));
        if (version != CONTINUATION_VERSION || queryHash != r.queryHash) return Status.INVALID;
        if (
            executionSet != r.observed.executionSet || indexGeneration != r.observed.indexGeneration
                || origin != r.observed.admissionHighWater
        ) return Status.BASIS_STALE;
        State memory got = abi.decode(c[160:], (State));
        uint256 hw = r.observed.admissionHighWater;
        // only an everyone read is ever unfinished; a folder step never reads a file's savers; a list's cursor and
        // every admission are within what the chain has admitted (the lists' own counts are checked when read); the
        // file phase reads the savers of the chosen entry's file
        if (
            !w.everyone || got.phase == 0 || got.phase > PHASE_FILE
                || (w.folderStep && got.phase != PHASE_NAME) || got.nameOpen > 1
                || got.fileList > LIST_OPEN || got.entryBy > WinnerBy.PLACEMENT || got.nameHi > hw
                || got.nameFound > hw || got.fileHi > hw || got.fileFound > hw
                || _wide(got.cand, hw) || _wide(got.entry, hw) || _wide(got.save, hw)
                || _wide(got.dir, hw) || _wide(got.placed, hw)
                || (got.phase == PHASE_FILE
                    && (got.fileList == LIST_NONE || got.cand.target != got.entry.target))
                || (got.phase == PHASE_LENS && got.entry.admission == 0)
        ) return Status.INVALID;
        _set(s, got);
        return Status.PRESENT;
    }

    function _wide(Slot memory x, uint256 hw) private pure returns (bool) {
        return x.admission > hw || x.revision > type(uint64).max;
    }

    /// `s := got`, field by field (`s` is the caller's struct).
    function _set(State memory s, State memory got) private pure {
        s.phase = got.phase;
        s.nameOpen = got.nameOpen;
        s.nameHi = got.nameHi;
        s.nameFound = got.nameFound;
        s.fileList = got.fileList;
        s.fileHi = got.fileHi;
        s.fileFound = got.fileFound;
        s.entryBy = got.entryBy;
        s.cand = got.cand;
        s.entry = got.entry;
        s.save = got.save;
        s.dir = got.dir;
        s.placed = got.placed;
    }

    /// The call's status, its reads and, when it is not finished, the continuation.
    function _end(Run memory r, State memory s, Work memory w, WinnerInfo memory info)
        private
        pure
    {
        if (w.refuse != Status.UNSET) {
            info.q.status = w.refuse;
            w.done = false;
            return;
        }
        info.q.status = Status.PRESENT;
        info.reads = uint32(w.reads);
        if (w.done) {
            info.scanStatus = SCAN_EXHAUSTED;
            return;
        }
        info.scanStatus = w.stop;
        info.next = abi.encode(
            CONTINUATION_VERSION,
            r.queryHash,
            r.observed.executionSet,
            r.observed.indexGeneration,
            r.observed.admissionHighWater,
            s
        );
    }

    /// Charges `n` reads (n >= 1), or stops the call: 2 LIMIT when the budget cannot pay for them, 3 GAS when the
    /// reserve is reached. The first read of a call is never stopped by the reserve.
    function _take(Work memory w, uint256 n) private view returns (bool) {
        if (w.left < n) {
            w.stop = SCAN_LIMIT;
            return false;
        }
        if (w.reads != 0 && gasleft() < w.gasReserve) {
            w.stop = SCAN_GAS;
            return false;
        }
        w.left -= n;
        w.reads += n;
        return true;
    }

    /// The lists a call is about to read, as the live generation keeps them (`_keeps`), asked once per call: the
    /// name's authors (`names`) and a file's savers (`savers`). Anything but PRESENT refuses the call.
    function _need(Run memory r, Work memory w, bool names, bool savers) private view {
        if (w.asked) return;
        w.asked = true;
        Kept[] memory asks = new Kept[](names && savers ? 2 : 1);
        if (names) {
            asks[0] = Kept(F_POSITION_AUTHORS, FamilyRecipe.KIND_POSITION_AUTHORS, Purpose.FOLDER);
        }
        if (savers) {
            asks[asks.length - 1] =
                Kept(F_HEAD_AUTHORS, FamilyRecipe.KIND_HEAD_AUTHORS, Purpose.HEAD);
        }
        Status st = _keeps(r, asks);
        if (st != Status.PRESENT) w.refuse = st;
    }

    // =============================================================================================
    // Rule 1 and 2: the listed authors
    // =============================================================================================

    /// The listed authors at the name. Sets `w.done` with the answer when they decide it alone; otherwise leaves the
    /// read at the name's list (PHASE_NAME) or at a listed author's file (`s.entry`, `s.entryBy` LENS).
    function _listed(
        Run memory r,
        State memory s,
        Work memory w,
        bytes32[] calldata lens,
        bytes32 position,
        WinnerPick memory entry,
        WinnerPick memory version
    ) private view {
        version.status = Status.NOT_APPLICABLE;
        (Status st, Head memory h, uint256 i) = _lens(r, lens, position);
        if (st == Status.ABSENT_PROVEN) {
            if (w.everyone) {
                s.phase = PHASE_NAME;
            } else {
                entry.status = Status.ABSENT_PROVEN;
                w.done = true;
            }
            return;
        }
        bool file = h.targetKind == TARGET_SUBJECT && h.target != r.place;
        if (st == Status.PRESENT && file && !w.folderStep) {
            s.entryBy = WinnerBy.LENS;
            s.entry = Slot(lens[i], h.target, h.admission, h.revision);
            return;
        }
        // hidden by a listed author; or a listed author's folder, a file at a folder step, or an address
        entry.status = st == Status.MASKED
            ? Status.MASKED
            : h.targetKind == TARGET_RECORD && h.target != r.place && _isDirectory(h.target)
                ? Status.PRESENT
                : file ? Status.NOT_APPLICABLE : Status.INVALID;
        entry.by = WinnerBy.LENS;
        if (st != Status.MASKED) entry.targetKind = h.targetKind;
        _fill(entry, Slot(lens[i], h.target, h.admission, h.revision));
        w.done = true;
    }

    /// The first listed author with a stance at `position` (`LedgerViews.headsAt`: BOUND or MASKED wins, UNSET and
    /// RELEASED fall through): PRESENT or MASKED with that author's head and Lens index, or ABSENT_PROVEN. An empty
    /// Lens reads nothing.
    function _lens(Run memory r, bytes32[] calldata lens, bytes32 position)
        private
        view
        returns (Status st, Head memory h, uint256 index)
    {
        if (lens.length == 0) return (Status.ABSENT_PROVEN, h, 0);
        BasisCommit memory b;
        Head[] memory all;
        (st, h, index, all, b) = abi.decode(
            _sc(VIEWS, abi.encodeCall(ILedgerViews.headsAt, (LEDGER, lens, position)), 608),
            (Status, Head, uint8, Head[], BasisCommit)
        );
        _echo(r, b);
        if (st == Status.ABSENT_PROVEN) {
            if (index != SELECTED_NONE) revert E_TOPIC_INCONSISTENT(4);
            return (st, h, 0);
        }
        if (st != Status.PRESENT && st != Status.MASKED) revert E_TOPIC_STATUS(uint8(st));
        if (index >= lens.length || all.length != lens.length) revert E_TOPIC_INCONSISTENT(4);
        _headState(r, st, h);
    }

    // =============================================================================================
    // Rule 3, 5 and 6: the name's authors
    // =============================================================================================

    /// Reads the name's list from where the state is, to its end or to a stop. At the end it sets the answer of a
    /// folder step or of a name that shows a folder or nothing (`w.done`), or leaves the chosen file entry in
    /// `s.entry` (`s.entryBy` SAVE or PLACEMENT) for `_version`.
    function _name(
        Run memory r,
        State memory s,
        Work memory w,
        bytes32 position,
        WinnerPick memory entry,
        WinnerPick memory version
    ) private view {
        _need(r, w, true, !w.folderStep);
        if (w.refuse != Status.UNSET) return;
        version.status = Status.NOT_APPLICABLE;
        if (!w.folderStep) w.seen = new bytes32[](SEEN_MAX);
        // a file left unfinished by the call before
        if (s.fileList != LIST_NONE && !_savers(r, s, w, true)) return;
        List memory l = List(F_POSITION_AUTHORS, 0, 0, position, 0, 0, 0, 0);
        if (s.nameOpen == 0) {
            if (!_take(w, 1)) return;
            if (_listHead(r, l) != Coverage.COMPLETE) {
                w.refuse = Status.UNKNOWN;
                return;
            }
            s.nameOpen = 1;
            s.nameHi = l.count;
        } else {
            if (_listHead(r, l) != Coverage.COMPLETE) {
                w.refuse = Status.UNKNOWN;
                return;
            }
            if (s.nameHi > l.count || s.nameFound > l.live || s.nameFound > l.count - s.nameHi) {
                w.refuse = Status.INVALID;
                return;
            }
        }
        while (s.nameFound < l.live) {
            if (s.nameHi == 0) revert E_TOPIC_INCONSISTENT(1);
            // one page of the name's list per call; a name entry costs about three reads (itself, its file's list
            // and one saver), so a bounded call reads ahead a third of what it has left
            uint256 n = w.page - w.nameRead;
            if (n > s.nameHi) n = s.nameHi;
            if (w.left != type(uint256).max) {
                uint256 ahead = w.left < 3 ? (w.left == 0 ? 0 : 1) : w.left / 3;
                if (n > ahead) n = ahead;
            }
            if (n == 0) {
                w.stop = SCAN_LIMIT;
                return;
            }
            if (!_take(w, n)) return;
            w.nameRead += n;
            uint64[] memory adm = _below(r, l, uint64(s.nameHi), uint64(n));
            (Status[] memory st, bytes32[] memory who, Head[] memory hs) =
                _authors(r, position, adm);
            for (uint256 i; i < n && s.nameFound < l.live; ++i) {
                uint256 k = n - 1 - i; // newest first-stated first
                --s.nameHi;
                if (st[k] != Status.PRESENT) continue;
                ++s.nameFound;
                if (!_named(
                        r,
                        s,
                        w,
                        Slot(who[k], hs[k].target, hs[k].admission, hs[k].revision),
                        hs[k].targetKind
                    )) {
                    return;
                }
            }
        }
        // the name is read to its end
        Slot memory d = s.dir;
        Slot memory p = s.placed;
        if (w.folderStep ? d.admission != 0 : s.save.admission == 0 && d.admission > p.admission) {
            entry.status = Status.PRESENT;
            entry.targetKind = TARGET_RECORD;
            _fill(entry, d);
        } else if (w.folderStep) {
            if (p.admission != 0) {
                entry.status = Status.NOT_APPLICABLE;
                entry.targetKind = TARGET_SUBJECT;
                _fill(entry, p);
            } else {
                entry.status = Status.ABSENT_PROVEN;
            }
        } else if (s.save.admission != 0) {
            s.phase = PHASE_LENS;
            s.entryBy = WinnerBy.SAVE;
            return;
        } else if (p.admission != 0) {
            s.phase = PHASE_LENS;
            s.entryBy = WinnerBy.PLACEMENT;
            s.entry = p;
            return;
        } else {
            entry.status = Status.ABSENT_PROVEN;
        }
        if (entry.status != Status.ABSENT_PROVEN) {
            entry.by = WinnerBy.PLACEMENT;
            entry.fromEveryone = true;
        }
        w.done = true;
    }

    /// One BOUND entry at the name: `e` (its author, its target, its head's admission and revision) of target
    /// `kind`. False when the call stopped while reading the file it names.
    function _named(Run memory r, State memory s, Work memory w, Slot memory e, uint8 kind)
        private
        view
        returns (bool)
    {
        if (e.target == r.place) return true; // FilesFinalValidator code 3: never name the parent itself
        // rule 5 and rule 6 need the newest entry only while no save is known (a folder step: always)
        bool placing = w.folderStep || s.save.admission == 0;
        if (kind == TARGET_RECORD) {
            if (
                placing && e.admission > s.dir.admission
                    && (w.folderStep || e.admission > s.placed.admission) && _isDirectory(e.target)
            ) s.dir = e;
            return true;
        }
        if (kind != TARGET_SUBJECT) return true; // rule 7: an address is no entry
        if (placing && e.admission > s.placed.admission) s.placed = e;
        if (w.folderStep) return true;
        if (s.save.admission != 0 && e.target == s.entry.target) {
            // one more entry naming the file that leads: its entry is the newest of them
            if (e.admission > s.entry.admission) s.entry = e;
            return true;
        }
        for (uint256 i; i < w.seenCount; ++i) {
            if (w.seen[i] == e.target) return true; // read to its end in this call already
        }
        s.cand = e;
        s.fileList = LIST_PENDING;
        return _savers(r, s, w, true);
    }

    // =============================================================================================
    // Rule 4: a file's version
    // =============================================================================================

    /// The version of the file `s.entry.target`: the listed authors' heads first, then the newest save from anyone,
    /// which is known already after a name was read (PHASE_LENS) and read here otherwise.
    function _version(
        Run memory r,
        State memory s,
        Work memory w,
        bytes32[] calldata lens,
        WinnerPick memory version
    ) private view {
        bytes32 file = s.entry.target;
        if (s.phase != PHASE_FILE) {
            if (lens.length != 0) {
                if (!_take(w, 1)) return;
                (Status st, Head memory h, uint256 i) =
                    _lens(r, lens, Keys.position(Purpose.HEAD, file, 0));
                if (st != Status.ABSENT_PROVEN) {
                    version.status = st == Status.MASKED
                        ? Status.MASKED
                        : _isSave(h, file) ? Status.PRESENT : Status.INVALID;
                    version.by = WinnerBy.LENS;
                    if (st != Status.MASKED) version.targetKind = h.targetKind;
                    _fill(version, Slot(lens[i], h.target, h.admission, h.revision));
                    w.done = true;
                    return;
                }
            }
            if (s.phase == 0) {
                if (!w.everyone) {
                    version.status = Status.ABSENT_PROVEN;
                    w.done = true;
                    return;
                }
                s.phase = PHASE_FILE;
                s.cand = Slot(0, file, 0, 0);
                s.fileList = LIST_PENDING;
            }
        }
        if (s.phase == PHASE_FILE) {
            _need(r, w, false, true);
            if (w.refuse != Status.UNSET || !_savers(r, s, w, false)) return;
        }
        if (s.save.admission == 0) {
            version.status = Status.ABSENT_PROVEN;
        } else {
            version.status = Status.PRESENT;
            version.by = WinnerBy.SAVE;
            version.fromEveryone = true;
            version.targetKind = TARGET_RECORD;
            _fill(version, s.save);
        }
        w.done = true;
    }

    /// Reads the savers of the file `s.cand.target` from where the state is: true when its list is read to its end
    /// (every BOUND author found), false when the call stopped or was refused. A BOUND head newer than the newest
    /// save so far, and well-formed, becomes the newest save; while a name is read (`naming`) its file's entry
    /// becomes the entry.
    function _savers(Run memory r, State memory s, Work memory w, bool naming)
        private
        view
        returns (bool)
    {
        bytes32 file = s.cand.target;
        bytes32 position = Keys.position(Purpose.HEAD, file, 0);
        List memory l = List(F_HEAD_AUTHORS, 0, 0, position, 0, 0, 0, 0);
        bool fresh = s.fileList == LIST_PENDING;
        if (fresh && !_take(w, 1)) return false;
        if (_listHead(r, l) != Coverage.COMPLETE) {
            w.refuse = Status.UNKNOWN;
            return false;
        }
        if (fresh) {
            s.fileList = LIST_OPEN;
            s.fileHi = l.count;
            s.fileFound = 0;
        } else if (s.fileHi > l.count || s.fileFound > l.live || s.fileFound > l.count - s.fileHi) {
            w.refuse = Status.INVALID;
            return false;
        }
        uint256 read; // one page of this list per call
        while (s.fileFound < l.live) {
            if (s.fileHi == 0) revert E_TOPIC_INCONSISTENT(1);
            uint256 n = w.page - read;
            if (n > s.fileHi) n = s.fileHi;
            if (n > w.left) n = w.left;
            if (n == 0) {
                w.stop = SCAN_LIMIT;
                return false;
            }
            if (!_take(w, n)) return false;
            read += n;
            uint64[] memory adm = _below(r, l, uint64(s.fileHi), uint64(n));
            (Status[] memory st, bytes32[] memory who, Head[] memory hs) =
                _authors(r, position, adm);
            for (uint256 i; i < n && s.fileFound < l.live; ++i) {
                uint256 k = n - 1 - i; // newest first-stated first
                --s.fileHi;
                if (st[k] != Status.PRESENT) continue;
                ++s.fileFound;
                Head memory h = hs[k];
                if (h.admission > s.save.admission && _isSave(h, file)) {
                    s.save = Slot(who[k], h.target, h.admission, h.revision);
                    if (naming) s.entry = s.cand;
                }
            }
        }
        s.fileList = LIST_NONE;
        if (naming && w.seenCount < SEEN_MAX) w.seen[w.seenCount++] = file;
        return true;
    }

    // =============================================================================================
    // Rule 7: well-formed statements
    // =============================================================================================

    /// A save of `file`: a BOUND head whose target is a `files-root/1` record with file word 0, or a `files-child/1`
    /// record with file word 1, equal to `file` (the two reads of `FilesFinalValidator`'s HEAD law, code 8; the
    /// Type is checked before any body word is read, and a zero file word never matches).
    function _isSave(Head memory h, bytes32 file) internal view virtual returns (bool) {
        if (h.targetKind != TARGET_RECORD) return false;
        (bytes32 t, uint64 first) = _header(h.target);
        if (first == 0 || (t != ROOT_TYPE && t != CHILD_TYPE)) return false;
        bytes32 word = abi.decode(
            _sc(
                LEDGER, abi.encodeCall(ILedgerHot.bodyWord, (h.target, t == ROOT_TYPE ? 0 : 1)), 32
            ),
            (bytes32)
        );
        return word != 0 && word == file;
    }

    /// A folder entry's target: a `files-directory/1` record (the validator's FOLDER target law, code 5).
    function _isDirectory(bytes32 target) internal view virtual returns (bool) {
        (bytes32 t, uint64 first) = _header(target);
        return first != 0 && t == DIRECTORY_TYPE;
    }

    function _header(bytes32 id) private view returns (bytes32 t, uint64 first) {
        (t, first) = abi.decode(
            _sc(LEDGER, abi.encodeCall(ILedgerHot.recordHeader, (id)), 160), (bytes32, uint64)
        );
    }

    // ---- picks ----------------------------------------------------------------------------------------------

    function _fill(WinnerPick memory p, Slot memory x) private pure {
        p.target = x.target;
        p.principalId = x.principalId;
        p.revision = uint64(x.revision);
        p.admission = uint64(x.admission);
    }

    function _unknown() private pure returns (WinnerPick memory p) {
        p.status = Status.UNKNOWN;
    }
}

// forge-lint: disable-end(require-revert-in-loop)
// forge-lint: disable-end(calls-loop)
// forge-lint: disable-end(unsafe-typecast)
