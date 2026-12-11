// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Coordinate, Place, Purpose} from "../interfaces/Actions.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../interfaces/ILedgerReads.sol";
import {
    Cursor,
    Entry,
    IFilesPageReader,
    ILensReader,
    Page,
    Selection
} from "../interfaces/Readers.sol";
import {BasisCommit, Qualified, Status} from "../interfaces/Results.sol";
import {RecordHeader} from "../interfaces/Views.sol";
import {EfsTopics} from "./EfsTopics.sol";
import {Keys} from "./Keys.sol";

/// A reader did not answer the question: it refused the call or could not vouch for its answer. `what`: 1 a name
/// lookup, 2 a revision's header, 3 a revision's bytes, 4 a folder page, 5 a tag, 6 a list of marks, 7 a statement
/// under any other word. `status` is the
/// reader's own (UNKNOWN, INVALID for an empty list of authors or an entry that breaks a file law, LIMIT_EXCEEDED
/// past 64 authors, UNSUPPORTED). Never an answer: nothing is returned in its place.
error E_EFS_READ(uint8 what, Status status); // none
/// No author of the list has an entry of that name at the place.
error E_EFS_NO_ENTRY(bytes32 position); // none
/// The first author of the list who has spoken about the name says "not this".
error E_EFS_HIDDEN(bytes32 position); // none
/// The name is a folder (or anything that is not a file).
error E_EFS_NOT_A_FILE(bytes32 position, bytes32 target); // none
/// The name is a file, and no author of the list selects a revision of it.
error E_EFS_NO_REVISION(bytes32 file); // none
/// The revision's bytes are not in the record itself: `form` 1 names a content descriptor (chunks, or a location
/// outside the chain), read another way.
error E_EFS_NOT_INLINE(bytes32 revision, uint256 form); // none
/// The file is longer than the caller allowed.
error E_EFS_TOO_LONG(bytes32 revision, uint256 length, uint256 max); // none
/// The index does not vouch for the whole list (a generation still being built): a page of it is not the folder.
error E_EFS_NOT_WHOLE(bytes32 place); // none

/// @title EfsRead — reads for a contract: the bytes, or a revert that says why (the read half of the Solidity SDK)
/// @notice `EfsFiles`, `EfsTopics` and `EfsNative` build and send what a contract writes; this reads it back. Every
///         function takes the Realm's readers (`Realm`) and an explicit, ordered list of authors, and reads the
///         chain as it is now (an unpinned read: the readers' `expected` basis is all zero). A function returns its
///         answer or reverts with one of the errors above; a status the caller would have to interpret is never
///         returned, and "could not tell" is never turned into "no".
///
///         The list of authors is the caller's trust decision. Authors are principals, in rank order: the first one
///         who has spoken about a name decides it (an entry, or "not this", which hides the name whatever a later
///         author says); an author who has said nothing, or who took the statement back, is passed over. A key
///         account's principal is its left-padded address on every Realm. A contract's principal is qualified by
///         the Realm (`EfsNative.principalOf`): compute it on the Realm being read, once the contract has code.
///         Computed before the contract is deployed, or inside its constructor, the same address gives a key
///         principal, which is another author: a list built that way reads nothing the contract later writes, and
///         says so only as "no entry". A list copied from another Realm has the same fault.
///
///         A place is what `EfsFiles` calls one: a folder (`files-directory/1` record id), a home (a left-padded
///         address) or a shared path (a registered topic's id, `EfsTopics.pathId`; the root is `Place.ROOT`).
/// @dev Consumer closure: internal functions only, no storage, imports only `src/interfaces/`, `Keys` and the
///      Type-id structs of `EfsTopics` and `EfsFiles`. Each function is a few external calls to an immutable reader
///      or the ledger's hot getters; every loop is bounded by a number the caller passes (or the page it read).
library EfsRead {
    /// Where to read: one Realm's ledger, and readers bound to it (their addresses come from the deployment
    /// manifest, or the Realm's advisory `readerDirectory()`; check `IReader(reader).ledger()` when taking them
    /// from anywhere a stranger can write).
    struct Realm {
        address ledger;
        ILedgerReads reads;
        IFilesPageReader pages;
        ILensReader lens;
        bytes32 rootType; // files-root/1
        bytes32 childType; // files-child/1
    }

    /// One sub-folder of `children`: the child place, the author whose mark shows it, that mark's number and its
    /// bit 0 (pinned: made on purpose, shown even when empty; clear: added by a save's walk).
    struct SubFolder {
        bytes32 place;
        bytes32 author;
        uint16 strength;
        bool pinned;
    }

    uint8 internal constant WHAT_NAME = 1;
    uint8 internal constant WHAT_HEADER = 2;
    uint8 internal constant WHAT_BYTES = 3;
    uint8 internal constant WHAT_FOLDER = 4;
    uint8 internal constant WHAT_TAG = 5;
    uint8 internal constant WHAT_MARKS = 6;
    uint8 internal constant WHAT_STATEMENT = 7;

    uint8 private constant TARGET_RECORD = 1;
    uint8 private constant TARGET_SUBJECT = 2;
    /// Bit 0 of a folder mark's number (`EfsTopics.PINNED`).
    uint16 private constant PINNED = 1;
    uint8 private constant ROW_INVALID = 4;
    uint8 private constant SCAN_EXHAUSTED = 1;
    /// F_NAME | F_HEADER | F_KIND of `IFilesPageReader.Query`.
    uint32 private constant ALL_FIELDS = 7;
    /// MASK_BEATS_FALLTHROUGH of `ILensReader.list`: an author's "not this" hides the entry of every later author.
    uint8 private constant MASK_HIDES = 1;

    // ---- a name at a place ----------------------------------------------------------------------------------------

    /// Is there an entry called `name` at `place`, as the authors decide it? False when none of them has one and
    /// when the first who has spoken hides it.
    function exists(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        internal
        view
        returns (bool)
    {
        (Status st,) = _lookup(r, place, name, authors);
        return st == Status.PRESENT;
    }

    /// What `name` at `place` points at: `target` is a file (a subject id, `isFile`) or a folder (a
    /// `files-directory/1` record id). Reverts `E_EFS_NO_ENTRY` or `E_EFS_HIDDEN` when there is none to return.
    function entry(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        internal
        view
        returns (bytes32 target, bool isFile)
    {
        IFilesPageReader.Row memory row = _present(r, place, name, authors);
        return (row.target, row.targetKind == TARGET_SUBJECT);
    }

    /// The file called `name` at `place` and the revision the authors select for it (the first of them with a HEAD
    /// on the file decides, as for the name).
    function file(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        internal
        view
        returns (bytes32 fileId, bytes32 revision)
    {
        IFilesPageReader.Row memory row = _present(r, place, name, authors);
        if (row.targetKind != TARGET_SUBJECT) revert E_EFS_NOT_A_FILE(row.position, row.target);
        if (row.headRecord == 0) revert E_EFS_NO_REVISION(row.target);
        return (row.target, row.headRecord);
    }

    /// The bytes of the file called `name` at `place`, at most `maxBytes` of them (the caller's bound on its own
    /// gas and memory: a longer file reverts `E_EFS_TOO_LONG` before any of it is read).
    function read(
        Realm memory r,
        bytes32 place,
        bytes memory name,
        bytes32[] memory authors,
        uint32 maxBytes
    ) internal view returns (bytes memory document) {
        (, bytes32 revision) = file(r, place, name, authors);
        return readRevision(r, revision, maxBytes);
    }

    /// The bytes of one revision record (`files-root/1` or `files-child/1`) whose bytes are in the record. No author
    /// is asked: a revision is the same bytes whoever points at it.
    function readRevision(Realm memory r, bytes32 revision, uint32 maxBytes)
        internal
        view
        returns (bytes memory document)
    {
        (Status st, RecordHeader memory h) = r.reads.recordHeader(r.ledger, revision);
        if (st != Status.PRESENT) revert E_EFS_READ(WHAT_HEADER, st);
        // files-root/1: file ‖ form ‖ bytes. files-child/1: parent ‖ file ‖ form ‖ bytes.
        uint32 start;
        if (h.typeId == r.rootType) start = 32;
        else if (h.typeId == r.childType) start = 64;
        else revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        if (h.length < start + 32) revert E_EFS_READ(WHAT_HEADER, Status.INVALID);
        uint32 length = h.length - start - 32;
        // a descriptor is one word, so a longer body is inline bytes: refuse them unread when they are too many
        if (length > 32 && length > maxBytes) revert E_EFS_TOO_LONG(revision, length, maxBytes);
        (st, document) = r.reads.bodySlice(r.ledger, revision, start, length + 32);
        if (st != Status.PRESENT || document.length != uint256(length) + 32) {
            revert E_EFS_READ(WHAT_BYTES, st);
        }
        uint256 form;
        assembly ("memory-safe") {
            form := mload(add(document, 32))
        }
        if (form != 0) revert E_EFS_NOT_INLINE(revision, form);
        if (length > maxBytes) revert E_EFS_TOO_LONG(revision, length, maxBytes);
        // drop the form word in place: the bytes start one word later, and that word now holds their length
        assembly ("memory-safe") {
            document := add(document, 32)
            mstore(document, length)
        }
    }

    // ---- a folder's entries ---------------------------------------------------------------------------------------

    /// One page of the entries at `place` (files and folders with their names; a row hidden by a higher author is a
    /// WHITEOUT row, `rowKind` 3), at most `limit` rows. `next` is empty when the listing is done; otherwise pass it
    /// back as `continuation` for the following page (an empty `continuation` starts the listing). Reverts
    /// `E_EFS_NOT_WHOLE` when the index does not vouch for every author's list, so a finished listing is the folder.
    function list(
        Realm memory r,
        bytes32 place,
        bytes32[] memory authors,
        bytes memory continuation,
        uint32 limit
    ) internal view returns (IFilesPageReader.Row[] memory rows, bytes memory next) {
        BasisCommit memory unpinned;
        IFilesPageReader.DirectoryPage memory page = r.pages
            .listDirectory(
                place,
                authors,
                IFilesPageReader.Query(ALL_FIELDS, 0, 0),
                unpinned,
                continuation,
                limit,
                0
            );
        if (page.q.status != Status.PRESENT) revert E_EFS_READ(WHAT_FOLDER, page.q.status);
        if (!page.scopesComplete) revert E_EFS_NOT_WHOLE(place);
        if (page.scanStatus != SCAN_EXHAUSTED && page.next.length == 0) {
            revert E_EFS_READ(WHAT_FOLDER, Status.UNKNOWN);
        }
        return (page.rows, page.next);
    }

    /// One page of the sub-folders the authors show at `parent` (`Place.ROOT` or a shared place): the folder list.
    /// A row is a sub-folder only when every check of docs/design/folder-marks.md section 5 holds:
    ///   1. the authors decide yes: the first author with a yes or a "not this" at the position says yes (the
    ///      Lens reader's listing under MASK_BEATS_FALLTHROUGH gives only such rows, and only BOUND heads);
    ///   2. the target is a record (kind 1) and equals the role;
    ///   3. the role is the parent's own child: at the root a `topic-word/1` record, elsewhere a `topic/1` record
    ///      whose word 0 is `parent` (its word 1 is a `topic-word/1` page by that Type's own rule, so it is not read);
    ///   4. the parent is a place: the caller's, and implied by 3 below the root (a `topic/1` record's parent is a
    ///      topic).
    /// A row that fails is skipped without an error and counted in `skipped`. On a Realm whose marks were all made
    /// under the laws (`FilesFinalValidator` codes 17 to 19) nothing is ever skipped; a Realm upgraded from an
    /// earlier release can hold older marks that fail. `t` is the Topics Type ids (`word`, `topic`; `text` unused).
    /// `budget` bounds the marks scanned (1 to 256), so a page may hold fewer rows than it scanned, or none, while
    /// marks remain: `more` says the listing goes on; pass `next` back as `cursor` (an all-zero `cursor` starts it).
    /// Reverts `E_EFS_READ(WHAT_MARKS, status)` when the reader refuses and `E_EFS_NOT_WHOLE` when the index does
    /// not vouch for every author's list. The order is each author's first statement, author by author.
    function children(
        Realm memory r,
        EfsTopics.Types memory t,
        bytes32 parent,
        bytes32[] memory authors,
        Cursor memory cursor,
        uint32 budget
    )
        internal
        view
        returns (SubFolder[] memory out, Cursor memory next, bool more, uint256 skipped)
    {
        Page memory page = _marks(r, parent, authors, cursor, budget);
        out = new SubFolder[](page.rows.length);
        uint256 n;
        for (uint256 i; i < page.rows.length; ++i) {
            Entry memory e = page.rows[i];
            if (!isChildMark(r, t, parent, e.role, e.selection.target, e.selection.targetKind)) {
                continue;
            }
            out[n++] = SubFolder(
                e.role,
                e.selection.principalId,
                e.selection.strength,
                e.selection.strength & PINNED != 0
            );
        }
        skipped = page.rows.length - n;
        assembly ("memory-safe") {
            mstore(out, n)
        }
        return (out, page.next, page.scanStatus != SCAN_EXHAUSTED, skipped);
    }

    /// NOT the folder list: one page of the targets of the marks the authors decide yes at `parent`, unchecked
    /// (`children` is the folder list). Kept for a caller that inspects marks as stated: on a Realm upgraded from
    /// an earlier release a row here may name a place that is no child of `parent`, or a target that is not its
    /// role (`rows[i]` is the role; `isChildMark` tells the rows apart). Same paging and reverts as `children`.
    function rawMarks(
        Realm memory r,
        bytes32 parent,
        bytes32[] memory authors,
        Cursor memory cursor,
        uint32 budget
    ) internal view returns (bytes32[] memory rows, Cursor memory next, bool more) {
        Page memory page = _marks(r, parent, authors, cursor, budget);
        rows = new bytes32[](page.rows.length);
        for (uint256 i; i < rows.length; ++i) {
            rows[i] = page.rows[i].role;
        }
        return (rows, page.next, page.scanStatus != SCAN_EXHAUSTED);
    }

    /// Checks 2 and 3 of `children` for one mark: its target is the record `role`, and `role` is `parent`'s own
    /// child (two hot reads of the ledger: the role's record header and, below the root, its word 0).
    function isChildMark(
        Realm memory r,
        EfsTopics.Types memory t,
        bytes32 parent,
        bytes32 role,
        bytes32 target,
        uint8 targetKind
    ) internal view returns (bool) {
        if (targetKind != TARGET_RECORD || target != role) return false;
        return isChildOf(r, t, parent, role);
    }

    /// Is `child` the shared place one word below `parent` (by id): at the root a `topic-word/1` record, elsewhere a
    /// `topic/1` record whose word 0 is `parent`.
    function isChildOf(Realm memory r, EfsTopics.Types memory t, bytes32 parent, bytes32 child)
        internal
        view
        returns (bool)
    {
        (bytes32 typeId,,,,) = ILedgerHot(r.ledger).recordHeader(child);
        if (parent == Place.ROOT) return typeId == t.word && typeId != 0;
        return typeId == t.topic && typeId != 0 && ILedgerHot(r.ledger).bodyWord(child, 0) == parent;
    }

    // ---- tags -----------------------------------------------------------------------------------------------------

    /// Does any author of the list tag `thing` with `topic` now? Every listed author's own statement is read; an
    /// author's "not this" counts for nothing here (it neither tags nor stops another author's tag).
    function taggedByAny(Realm memory r, bytes32 topic, bytes32 thing, bytes32[] memory authors)
        internal
        view
        returns (bool)
    {
        BasisCommit memory unpinned;
        (Qualified memory q, Selection[] memory live) =
            r.lens.resolveNoTiebreak(authors, Coordinate(Purpose.TAG, topic, thing), unpinned);
        if (q.status == Status.PRESENT || q.status == Status.CONFLICT) return live.length != 0;
        if (q.status == Status.ABSENT_PROVEN || q.status == Status.MASKED) return false;
        revert E_EFS_READ(WHAT_TAG, q.status);
    }

    /// Is `thing` tagged `topic` as the list decides it: the first author who has spoken tags it. That author's "not
    /// this" makes it false whatever a later author says.
    function tagged(Realm memory r, bytes32 topic, bytes32 thing, bytes32[] memory authors)
        internal
        view
        returns (bool)
    {
        BasisCommit memory unpinned;
        (Qualified memory q,) =
            r.lens.resolve(authors, Coordinate(Purpose.TAG, topic, thing), unpinned);
        if (q.status == Status.PRESENT) return true;
        if (q.status == Status.ABSENT_PROVEN || q.status == Status.MASKED) return false;
        revert E_EFS_READ(WHAT_TAG, q.status);
    }

    // ---- a statement under any purpose word ------------------------------------------------------------------------

    /// The statement at (purpose, subject, role) as the list decides it: the first author who has spoken. `found` is
    /// false when nobody of the list has, or when that author said "not this"; otherwise `author` is who spoke and
    /// `target` what they point at (`targetKind` 1 a record, 2 a created subject, 3 an address). Any purpose word,
    /// an app's own included: nothing has judged the statement, so the caller checks what the target is.
    function first(
        Realm memory r,
        bytes32 purpose,
        bytes32 subject,
        bytes32 role,
        bytes32[] memory authors
    ) internal view returns (bool found, bytes32 author, bytes32 target, uint8 targetKind) {
        BasisCommit memory unpinned;
        (Qualified memory q, Selection memory sel) =
            r.lens.resolve(authors, Coordinate(purpose, subject, role), unpinned);
        if (q.status == Status.PRESENT) return (true, sel.principalId, sel.target, sel.targetKind);
        if (q.status == Status.ABSENT_PROVEN || q.status == Status.MASKED) return (false, 0, 0, 0);
        revert E_EFS_READ(WHAT_STATEMENT, q.status);
    }

    // ---- an author's own statement (what a write needs to know first) ---------------------------------------------

    /// `author`'s own statement at (purpose, subject, role): `state` 0 never made, 1 stands, 2 "not this", 3 taken
    /// back; `revision` is the number the next write there must expect (`expected` of the `EfsFiles` and `EfsTopics`
    /// builders); `target` is what it points at while it stands. One call to the ledger, no reader.
    function own(Realm memory r, bytes32 author, bytes32 purpose, bytes32 subject, bytes32 role)
        internal
        view
        returns (uint8 state, uint64 revision, bytes32 target)
    {
        (state, revision,,,,, target,) =
            ILedgerHot(r.ledger).head(Keys.binding(author, Keys.position(purpose, subject, role)));
    }

    /// `own` for the entry called `name` at `place`.
    function ownEntry(Realm memory r, bytes32 author, bytes32 place, bytes memory name)
        internal
        view
        returns (uint8 state, uint64 revision, bytes32 target)
    {
        return own(r, author, Purpose.FOLDER, place, keccak256(name));
    }

    // ---- private --------------------------------------------------------------------------------------------------

    function _marks(
        Realm memory r,
        bytes32 parent,
        bytes32[] memory authors,
        Cursor memory cursor,
        uint32 budget
    ) private view returns (Page memory page) {
        BasisCommit memory unpinned;
        page =
            r.lens.list(authors, Purpose.CHILD_MARK, parent, cursor, budget, MASK_HIDES, unpinned);
        if (page.q.status != Status.PRESENT) revert E_EFS_READ(WHAT_MARKS, page.q.status);
        if (!page.scopesComplete) revert E_EFS_NOT_WHOLE(parent);
    }

    function _lookup(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        private
        view
        returns (Status st, IFilesPageReader.Row memory row)
    {
        BasisCommit memory unpinned;
        Qualified memory q;
        (q, row) = r.pages.lookupName(place, keccak256(name), authors, unpinned);
        st = q.status;
        if (st != Status.PRESENT && st != Status.ABSENT_PROVEN && st != Status.MASKED) {
            revert E_EFS_READ(WHAT_NAME, st);
        }
        if (row.rowKind == ROW_INVALID) revert E_EFS_READ(WHAT_NAME, Status.INVALID);
    }

    function _present(Realm memory r, bytes32 place, bytes memory name, bytes32[] memory authors)
        private
        view
        returns (IFilesPageReader.Row memory row)
    {
        Status st;
        (st, row) = _lookup(r, place, name, authors);
        if (st == Status.ABSENT_PROVEN) revert E_EFS_NO_ENTRY(row.position);
        if (st == Status.MASKED) revert E_EFS_HIDDEN(row.position);
    }
}
