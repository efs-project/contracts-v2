// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Action, ActionKind, Coordinate, Purpose} from "../interfaces/Actions.sol";
import {Cursor, Entry, Page, Selection} from "../interfaces/Readers.sol";
import {BasisCommit, Qualified, Status} from "../interfaces/Results.sol";
import {RecordHeader} from "../interfaces/Views.sol";
import {EfsRead, E_EFS_NOT_WHOLE, E_EFS_READ, E_EFS_TOO_LONG} from "./EfsRead.sol";
import {EfsTopics} from "./EfsTopics.sol";
import {Keys} from "./Keys.sol";

/// No author of the list has a value for the key at the subject (none has spoken, or each who did took it back).
/// `position` is `Keys.position(Purpose.PROPERTY, subject, key)`.
error E_EFS_NO_PROPERTY(bytes32 position); // none
/// The first author of the list who has spoken about the key says "not this".
error E_EFS_PROPERTY_HIDDEN(bytes32 position); // none
/// The value is not a `text/1` record: `kind` is its target kind (1 a record, 2 a created subject, 3 an address);
/// `typeId` is the record's Type when it is a record of another Type, else 0. `author` is the author the list
/// decided for (0 from `readText`, which asks no author): the value is theirs, and no later author's text is read
/// in its place, so a caller that wants a fallback asks again with its own shorter list.
error E_EFS_NOT_TEXT(bytes32 position, bytes32 author, bytes32 value, uint8 kind, bytes32 typeId); // none
/// The value is not a created subject (target kind 2).
error E_EFS_NOT_A_SUBJECT(bytes32 position, bytes32 value, uint8 kind); // none
/// The value is not an address (target kind 3).
error E_EFS_NOT_AN_ADDRESS(bytes32 position, bytes32 value, uint8 kind); // none

/// @title EfsProperties — properties for a contract: write builders and reads that answer or revert
/// @notice A property is the statement `BIND(Purpose.PROPERTY, subject, role = key -> value)`: one value per author
///         per key. `subject` is any id (a shared place: a topic record id or `Place.ROOT`; a home: a left-padded
///         address; a file's subject id; a folder). `key` is `EfsTopics.propertyKey(bytes)` (a label's key is
///         `EfsTopics.labelKey(language)`). The value is a record (a `text/1` record for a display name), a created
///         subject (a file) or an address: the ledger's target kinds 1, 2 and 3. The chain does not judge a
///         property: nothing checks the key, the subject or what the value is, so every read here checks the kind
///         it returns.
///
///         Reads follow `EfsRead`: the Realm's readers, an explicit ordered list of authors, the chain as it is now
///         (an unpinned read), and an answer or a revert with a named error, never a status for the caller to
///         interpret. The list decides: the first author who has spoken about the key gives the value; that
///         author's "not this" (`deny`) hides the key whatever a later author says; an author who said nothing or
///         took the value back (`release`) is passed over. `anyOf` is the other question: every listed author's
///         value, "not this" counting for nothing.
///
///         Keys are hashes. A listing (`list`) returns each row's key hash (`Entry.role`), never the key's text: the
///         chain keeps no preimage, so a contract compares a row's key with the hashes of keys it knows.
///
///         Before a write, `own` gives the revision the write must expect (0 for a first statement).
/// @dev Consumer closure: internal functions only, no storage, imports only `src/interfaces/`, `EfsRead`, `EfsTopics` and `Keys`. Every
///      read is one or two external calls to an immutable reader or to the ledger's read facet.
library EfsProperties {
    uint8 internal constant KIND_RECORD = 1;
    uint8 internal constant KIND_SUBJECT = 2;
    uint8 internal constant KIND_ADDRESS = 3;

    /// MASK_BEATS_FALLTHROUGH of `ILensReader.list`: an author's "not this" hides the key from every later author.
    uint8 private constant MASK_HIDES = 1;
    uint8 private constant SCAN_EXHAUSTED = 1;

    // ---- write builders (the BIND is `EfsTopics.property`; a label is `EfsTopics.label`) ------------------------

    /// `BIND(PROPERTY, subject, key -> the address)`: an address-valued property (target kind 3).
    function setAddress(bytes32 subject, bytes32 key, address value, uint64 expected)
        internal
        pure
        returns (Action memory)
    {
        return EfsTopics.property(subject, key, bytes32(uint256(uint160(value))), expected);
    }

    /// "Not this": `UNBIND(PROPERTY, subject, key)`. For a reader whose list ranks this author first it hides the
    /// key, whatever a later author says. With `expected` 0 it is a first statement (no earlier value needed).
    function deny(bytes32 subject, bytes32 key, uint64 expected)
        internal
        pure
        returns (Action memory a)
    {
        a = EfsTopics.property(subject, key, 0, expected);
        a.kind = ActionKind.UNBIND;
    }

    /// Takes the author's own value or "not this" back: `RELEASE(PROPERTY, subject, key)`. The author then says
    /// nothing about the key, and a reader's list falls through to its next author.
    function release(bytes32 subject, bytes32 key, uint64 expected)
        internal
        pure
        returns (Action memory a)
    {
        a = EfsTopics.property(subject, key, 0, expected);
        a.kind = ActionKind.RELEASE;
    }

    /// `author`'s own statement at (subject, key): `state` 0 never made, 1 a value, 2 "not this", 3 taken back;
    /// `revision` is what the next write there must expect; `value` while it stands. One call to the ledger.
    function own(EfsRead.Realm memory r, bytes32 author, bytes32 subject, bytes32 key)
        internal
        view
        returns (uint8 state, uint64 revision, bytes32 value)
    {
        return EfsRead.own(r, author, Coordinate(Purpose.PROPERTY, subject, key));
    }

    // ---- one key, as the list decides it ---------------------------------------------------------------------------

    /// The value of `key` at `subject` as the list decides it. `found` is false when no listed author has a value
    /// and when the first who has spoken said "not this". `kind` is 1 a record, 2 a created subject, 3 an address.
    function value(EfsRead.Realm memory r, bytes32 subject, bytes32 key, bytes32[] memory authors)
        internal
        view
        returns (bool found, bytes32 author, bytes32 target, uint8 kind)
    {
        return EfsRead.first(r, Purpose.PROPERTY, subject, key, authors);
    }

    /// The address `key` names at `subject`. Reverts `E_EFS_NO_PROPERTY`, `E_EFS_PROPERTY_HIDDEN`, or
    /// `E_EFS_NOT_AN_ADDRESS` when the value is a record or a subject.
    function addressOf(
        EfsRead.Realm memory r,
        bytes32 subject,
        bytes32 key,
        bytes32[] memory authors
    ) internal view returns (address) {
        (bytes32 position, Selection memory s) = _decided(r, subject, key, authors);
        if (s.targetKind != KIND_ADDRESS) {
            revert E_EFS_NOT_AN_ADDRESS(position, s.target, s.targetKind);
        }
        return address(uint160(uint256(s.target)));
    }

    /// The created subject `key` names at `subject` (a file's subject id, for a file-valued property). The kind says
    /// only that it is a created subject: whether it is a file (one with a HEAD) is the caller's check. Reverts
    /// `E_EFS_NO_PROPERTY`, `E_EFS_PROPERTY_HIDDEN`, or `E_EFS_NOT_A_SUBJECT`.
    function subjectOf(
        EfsRead.Realm memory r,
        bytes32 subject,
        bytes32 key,
        bytes32[] memory authors
    ) internal view returns (bytes32) {
        (bytes32 position, Selection memory s) = _decided(r, subject, key, authors);
        if (s.targetKind != KIND_SUBJECT) {
            revert E_EFS_NOT_A_SUBJECT(position, s.target, s.targetKind);
        }
        return s.target;
    }

    /// The bytes of the `text/1` record `key` names at `subject`, at most `maxBytes` of them. `textType` is the
    /// Realm's `text/1` Type id (`EfsTopics.Types.text`). Reverts `E_EFS_NO_PROPERTY`, `E_EFS_PROPERTY_HIDDEN`,
    /// `E_EFS_NOT_TEXT` (a subject, an address, or a record of another Type), `E_EFS_TOO_LONG` (with the text
    /// record's id) before any byte is read when the text is longer than `maxBytes`.
    function text(
        EfsRead.Realm memory r,
        bytes32 textType,
        bytes32 subject,
        bytes32 key,
        bytes32[] memory authors,
        uint32 maxBytes
    ) internal view returns (bytes memory) {
        (bytes32 position, Selection memory s) = _decided(r, subject, key, authors);
        if (s.targetKind != KIND_RECORD) {
            revert E_EFS_NOT_TEXT(position, s.principalId, s.target, s.targetKind, 0);
        }
        return _text(r, textType, position, s.principalId, s.target, maxBytes);
    }

    /// The display name of `subject` in `language` (`EfsTopics.labelKey`: the tag is lowercased, so "EN" and "en"
    /// read the same key): `text` at the label key. The label is the value of the author the list decides for;
    /// where that value is not a text there is no usable label (`E_EFS_NOT_TEXT`, with that author), and a later
    /// author's label is never shown in its place.
    function label(
        EfsRead.Realm memory r,
        bytes32 textType,
        bytes32 subject,
        bytes memory language,
        bytes32[] memory authors,
        uint32 maxBytes
    ) internal view returns (bytes memory) {
        return text(r, textType, subject, EfsTopics.labelKey(language), authors, maxBytes);
    }

    /// The bytes of one `text/1` record, at most `maxBytes` (for a value `anyOf` or `list` returned). No author is
    /// asked: a record is the same bytes whoever points at it. Reverts as `text` (with `position` 0).
    function readText(EfsRead.Realm memory r, bytes32 textType, bytes32 record, uint32 maxBytes)
        internal
        view
        returns (bytes memory)
    {
        return _text(r, textType, 0, 0, record, maxBytes);
    }

    // ---- every listed author ---------------------------------------------------------------------------------------

    /// Every listed author's value of `key` at `subject`, in list order (one `Selection` per author who has a value
    /// now: `principalId`, `target`, `targetKind`). An author's "not this" counts for nothing here: it neither gives
    /// a value nor hides another author's. Empty when none has a value.
    function anyOf(EfsRead.Realm memory r, bytes32 subject, bytes32 key, bytes32[] memory authors)
        internal
        view
        returns (Selection[] memory values)
    {
        BasisCommit memory unpinned;
        Qualified memory q;
        (q, values) =
            r.lens.resolveNoTiebreak(authors, Coordinate(Purpose.PROPERTY, subject, key), unpinned);
        if (q.status == Status.PRESENT || q.status == Status.CONFLICT) return values;
        if (q.status == Status.ABSENT_PROVEN || q.status == Status.MASKED) {
            return new Selection[](0);
        }
        revert E_EFS_READ(EfsRead.WHAT_STATEMENT, q.status);
    }

    // ---- a subject's properties ------------------------------------------------------------------------------------

    /// One page of the properties the authors give `subject`, as the list decides each key: a row per key whose
    /// first speaker gives a value (a key hidden by "not this" has no row). `rows[i].role` is the key hash (its
    /// text is not recoverable), `rows[i].selection` the author and the value. `budget` (1 to 256; the reader
    /// clamps a larger one) bounds the entries this page reads from the authors' own property lists at `subject`,
    /// summed over the authors: every entry read counts, whether it becomes a row or is decided by a higher author
    /// or hidden. So a page may hold fewer rows than `budget`, or none, while entries remain. `more` says the
    /// listing goes on: pass `next` back as `cursor` (an all-zero `cursor` starts it). Reverts `E_EFS_NOT_WHOLE`
    /// when the index does not vouch for every author's list, and `E_EFS_READ(WHAT_STATEMENT, status)` when the
    /// reader refuses the page (BASIS_STALE for a continuation after a listed author's properties at `subject`
    /// changed: start again).
    function list(
        EfsRead.Realm memory r,
        bytes32 subject,
        bytes32[] memory authors,
        Cursor memory cursor,
        uint32 budget
    ) internal view returns (Entry[] memory rows, Cursor memory next, bool more) {
        BasisCommit memory unpinned;
        Page memory page =
            r.lens.list(authors, Purpose.PROPERTY, subject, cursor, budget, MASK_HIDES, unpinned);
        if (page.q.status != Status.PRESENT) {
            revert E_EFS_READ(EfsRead.WHAT_STATEMENT, page.q.status);
        }
        if (!page.scopesComplete) revert E_EFS_NOT_WHOLE(subject);
        return (page.rows, page.next, page.scanStatus != SCAN_EXHAUSTED);
    }

    // ---- private --------------------------------------------------------------------------------------------------

    /// The list's verdict on (subject, key), or the revert that says why there is none.
    function _decided(
        EfsRead.Realm memory r,
        bytes32 subject,
        bytes32 key,
        bytes32[] memory authors
    ) private view returns (bytes32 position, Selection memory s) {
        position = Keys.position(Purpose.PROPERTY, subject, key);
        BasisCommit memory unpinned;
        Qualified memory q;
        (q, s) = r.lens.resolve(authors, Coordinate(Purpose.PROPERTY, subject, key), unpinned);
        if (q.status == Status.PRESENT) return (position, s);
        if (q.status == Status.ABSENT_PROVEN) revert E_EFS_NO_PROPERTY(position);
        if (q.status == Status.MASKED) revert E_EFS_PROPERTY_HIDDEN(position);
        revert E_EFS_READ(EfsRead.WHAT_STATEMENT, q.status);
    }

    /// A `text/1` record's bytes: its header (one call), the Type and length checked, then the bytes: from the
    /// header's first body word when the text fits in it (no second call), else one `bodySlice`.
    function _text(
        EfsRead.Realm memory r,
        bytes32 textType,
        bytes32 position,
        bytes32 author,
        bytes32 record,
        uint32 maxBytes
    ) private view returns (bytes memory out) {
        (Status st, RecordHeader memory h) = r.reads.recordHeader(r.ledger, record);
        if (st != Status.PRESENT) revert E_EFS_READ(EfsRead.WHAT_HEADER, st);
        if (h.typeId != textType) {
            revert E_EFS_NOT_TEXT(position, author, record, KIND_RECORD, h.typeId);
        }
        uint32 length = h.length;
        if (length > maxBytes) revert E_EFS_TOO_LONG(record, length, maxBytes);
        if (h.carrierKind != 0) revert E_EFS_READ(EfsRead.WHAT_BYTES, Status.UNSUPPORTED);
        if (length <= 32) {
            bytes32 word = h.word0;
            if (length < 32) word &= ~bytes32(type(uint256).max >> (8 * length));
            out = new bytes(length);
            assembly ("memory-safe") {
                mstore(add(out, 32), word)
            }
            return out;
        }
        (st, out) = r.reads.bodySlice(r.ledger, record, 0, length);
        if (st != Status.PRESENT || out.length != length) {
            revert E_EFS_READ(EfsRead.WHAT_BYTES, st);
        }
    }
}
