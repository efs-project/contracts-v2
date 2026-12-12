// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {BasisCommit, Qualified, Status} from "./Results.sol";
import {IReader} from "./Readers.sol";

// The winner reader: which file (or folder) a name shows, and which version of a file, when the caller's Lens ends
// with "everyone" (docs/design/winner-reader.md). The rule, in the order it is applied:
//   1. Listed authors first, as the Lens readers decide: the first listed author, in order, whose head is BOUND or
//      MASKED. Everyone is asked only where every listed author is silent (UNSET or RELEASED).
//   2. A listed author's MASKED head stops the read: the name (or the file's version) is hidden by that author, and
//      everyone is never asked. A stranger's mask or release hides nothing and wins nothing.
//   3. At a name, the candidates are the files that anyone's BOUND entry at the name names, each once. The winner is
//      the file with the newest save: the highest admission among its BOUND heads from anyone. A head's admission
//      moves on every bind, so a second save of the same revision counts as a new save. Admissions never tie.
//   4. The version shown of a file: listed authors' heads first (rule 1 and 2 at the file), then the newest save
//      from anyone.
//   5. Only when no candidate has a save does the newest BOUND entry at the name answer, and it may be a folder. A
//      file found this way has no content from anyone.
//   6. A folder step picks among folder entries only, by the newest entry. A file never takes a folder step.
//   7. Only a well-formed statement counts under everyone: a save is a BOUND head whose target is a `files-root/1`
//      or `files-child/1` record that names the file; a file entry names a created subject; a folder entry names a
//      `files-directory/1` record. An entry must not name its own parent. Anything else gives no rank,
//      is never shown, and is never a fault.

/// How a statement was chosen (`WinnerPick.by`).
library WinnerBy {
    /// Not chosen (no statement: the pick's status says why).
    uint8 internal constant NONE = 0;
    /// A listed author's own statement (rule 1).
    uint8 internal constant LENS = 1;
    /// From everyone, by the newest save (rule 3 for an entry, rule 4 for a version).
    uint8 internal constant SAVE = 2;
    /// From everyone, by the newest entry at the name (rule 5 and rule 6).
    uint8 internal constant PLACEMENT = 3;
}

/// One chosen statement: a name's entry, or a file's version.
///
/// As an ENTRY (`winnerAt`), `status` is:
///   - PRESENT: `target` is the file subject (`targetKind` 2) or the directory record (`targetKind` 1) the name
///     shows, stated by `principalId` at `admission` (the head's own `revision`);
///   - NOT_APPLICABLE: a folder step whose answer is a file ("not a folder"); the other fields are the file entry;
///   - MASKED: a listed author (`principalId`) hides the name; no target;
///   - ABSENT_PROVEN: nothing at the name for this Lens;
///   - INVALID: a listed author's BOUND entry is a self-link or has an invalid target; fields are evidence;
///   - UNKNOWN: the call did not finish (see `WinnerInfo.scanStatus`) or was refused; no other field is set.
/// As a VERSION (`winnerAt`, `versionAt`), `status` is:
///   - PRESENT: `target` is the revision record, saved by `principalId` at `admission`;
///   - MASKED: a listed author (`principalId`) hides the file's version;
///   - ABSENT_PROVEN: a file with no content for this Lens (nobody's well-formed BOUND head);
///   - NOT_APPLICABLE: no file was chosen (a folder, a hidden or absent name, "not a folder");
///   - INVALID: the first listed author with a stance has a BOUND head that is not a save of this file (rule 7);
///     the fields are that head, which is never shown as content;
///   - UNKNOWN: as above.
/// `by` is a `WinnerBy` value and `fromEveryone` is true exactly when it is SAVE or PLACEMENT.
struct WinnerPick {
    Status status;
    uint8 by;
    bool fromEveryone;
    uint8 targetKind;
    bytes32 target;
    bytes32 principalId;
    uint64 revision;
    uint64 admission;
}

/// What one call did. `q.status` is PRESENT for a served call, finished or not; a refusal is UNKNOWN (a list the
/// read needs is not reported COMPLETE by the index, or its recipe cannot be named), UNSUPPORTED (a foreign layout
/// or index profile, or a list the live generation does not keep), INVALID (an empty Lens without everyone, or a
/// continuation that is malformed or belongs to another query), LIMIT_EXCEEDED (more than 64 listed authors) or
/// BASIS_STALE (the expected basis differs, or the chain has admitted anything since the continuation was made). A
/// refusal carries `scanStatus` 0, `reads` 0, no `next`, and picks of status UNKNOWN.
/// `scanStatus` of a served call: 1 EXHAUSTED, the picks are the answer; 2 LIMIT (the budget, or a page of one
/// list) or 3 GAS (the gas reserve), the read is not finished: the picks are UNKNOWN and `next` continues it. A
/// winner is never returned from lists that were not read to their end.
/// `reads` is what this call read, in the unit of `WinnerBounds.budget`.
struct WinnerInfo {
    Qualified q;
    uint8 scanStatus;
    bool startsAtOrigin;
    uint32 reads;
    bytes next;
}

/// One path step: the name `nameRole` (keccak256 of the name's bytes) at `place` (a directory record, a home, a
/// shared path or the root, exactly as a FOLDER statement's subject). `folderStep`: the step must be a folder (a
/// walk's step that is not the last, or a last step the caller wants as a folder). `everyone`: the Lens ends with
/// everyone.
struct WinnerQuery {
    bytes32 place;
    bytes32 nameRole;
    bool folderStep;
    bool everyone;
}

/// The bounds of one call.
/// `budget`: the most reads the call makes; 0 means only the two other bounds. A read is one list entry (one
/// author of a name or of a file), one list opened for the first time in the read, or one read of the listed
/// authors' heads at a file. Every read is charged and none starts once the budget is spent.
/// `page`: the most entries the call reads of any one list (1 to 64; 0 and anything above 64 mean 64). A list
/// longer than a page needs another call.
/// `gasReserve`: the call stops before a read when less gas than this is left (0: no such stop). It must cover
/// one read and the return. A call that is not refused makes at least one read whatever its bounds, so a caller
/// always makes progress.
struct WinnerBounds {
    uint32 budget;
    uint16 page;
    uint256 gasReserve;
}

/// @title IWinnerReader — the winner at a position: a name's entry and a file's version under a Lens that may end
///        with everyone
/// @notice Immutable and stateless. The paged reads take the listed authors in order (`lens`, at most 64; empty only
///         with everyone), an expected basis (a zero `executionSet` is unpinned) and a continuation (empty for a new
///         read). A continuation is data, bound to the query (the ledger, the read, the place and name or the file,
///         `folderStep`, `everyone` and the Lens in order), to the index generation and to the exact admission count
///         it was made at: every call of one read sees one state of the chain, so an off-chain caller pins the block
///         of the first call.
/// @dev WARNING: trustedSameTxContinuation is NOT authenticated. It carries the best candidate so far;
///      a caller can forge a winner. Contracts must start empty and only pass back unmodified bytes this reader
///      returned to them in the same transaction. Never accept them from a user or storage. Prefer the Once
///      methods when a contract must decide in one bounded call.
interface IWinnerReader is IReader {
    /// A single-call read was refused (status) or unfinished (scanStatus). It proved no absence.
    error E_WINNER_INCOMPLETE(Status status, uint8 scanStatus);

    /// A path step: the entry the name shows and, for a file, its version.
    function winnerAt(
        WinnerQuery calldata query,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        bytes calldata trustedSameTxContinuation,
        WinnerBounds calldata bounds
    )
        external
        view
        returns (WinnerInfo memory info, WinnerPick memory entry, WinnerPick memory version);

    /// One file's version (rule 4): `file` is the file subject.
    function versionAt(
        bytes32 file,
        bool everyone,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        bytes calldata trustedSameTxContinuation,
        WinnerBounds calldata bounds
    ) external view returns (WinnerInfo memory info, WinnerPick memory version);

    /// One path step from origin, no resumption. Reverts E_WINNER_INCOMPLETE unless served and exhausted.
    /// A completed INVALID pick is not content. Check each pick's status before using its target.
    function winnerAtOnce(
        WinnerQuery calldata query,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        WinnerBounds calldata bounds
    )
        external
        view
        returns (WinnerInfo memory info, WinnerPick memory entry, WinnerPick memory version);

    /// One file from origin. Same completion and pick rules as winnerAtOnce.
    function versionAtOnce(
        bytes32 file,
        bool everyone,
        bytes32[] calldata lens,
        BasisCommit calldata expected,
        WinnerBounds calldata bounds
    ) external view returns (WinnerInfo memory info, WinnerPick memory version);
}
