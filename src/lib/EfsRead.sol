// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Coordinate, Purpose} from "../interfaces/Actions.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {ILedgerReads} from "../interfaces/ILedgerReads.sol";
import {Cursor, IFilesPageReader, ILensReader, Page, Selection} from "../interfaces/Readers.sol";
import {BasisCommit, Qualified, Status} from "../interfaces/Results.sol";
import {RecordHeader} from "../interfaces/Views.sol";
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
/// @dev Consumer closure: internal functions only, no storage, imports only `src/interfaces/` and `Keys`. Each
///      function is one or two external calls to an immutable reader; none loops over a list it does not bound.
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

    uint8 internal constant WHAT_NAME = 1;
    uint8 internal constant WHAT_HEADER = 2;
    uint8 internal constant WHAT_BYTES = 3;
    uint8 internal constant WHAT_FOLDER = 4;
    uint8 internal constant WHAT_TAG = 5;
    uint8 internal constant WHAT_MARKS = 6;
    uint8 internal constant WHAT_STATEMENT = 7;

    uint8 private constant TARGET_SUBJECT = 2;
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

    /// One page of the child places the authors show at the shared place `parent` (their marks, `EfsTopics.mark`):
    /// `children[i]` is a child place's id. `budget` bounds the marks scanned (1 to 256). `more` says the listing
    /// goes on: pass `next` back as `cursor` (an all-zero `cursor` starts it). A Realm that began with this release
    /// admits only a mark of the place's own child; one upgraded from an earlier release may hold older marks, which
    /// `isChild` tells apart.
    function children(
        Realm memory r,
        bytes32 parent,
        bytes32[] memory authors,
        Cursor memory cursor,
        uint32 budget
    ) internal view returns (bytes32[] memory out, Cursor memory next, bool more) {
        BasisCommit memory unpinned;
        Page memory page =
            r.lens.list(authors, Purpose.CHILD_MARK, parent, cursor, budget, MASK_HIDES, unpinned);
        if (page.q.status != Status.PRESENT) revert E_EFS_READ(WHAT_MARKS, page.q.status);
        if (!page.scopesComplete) revert E_EFS_NOT_WHOLE(parent);
        out = new bytes32[](page.rows.length);
        for (uint256 i; i < out.length; ++i) {
            out[i] = page.rows[i].role;
        }
        return (out, page.next, page.scanStatus != SCAN_EXHAUSTED);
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
