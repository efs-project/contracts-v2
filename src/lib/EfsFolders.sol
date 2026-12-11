// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Action, Place, Purpose} from "../interfaces/Actions.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {Cursor, Entry, ILensReader, ITopicLookupReader, Page} from "../interfaces/Readers.sol";
import {BasisCommit, Coverage, Qualified, Status} from "../interfaces/Results.sol";
import {EfsFiles} from "./EfsFiles.sol";
import {EfsTopics} from "./EfsTopics.sol";
import {Keys} from "./Keys.sol";

/// `place` is neither the root nor a registered shared place (a `topic-word/1` or `topic/1` record).
error E_FOLDERS_NOT_A_PLACE(bytes32 place); // none
/// New folder was given no words.
error E_FOLDERS_NO_WORDS(); // none
/// The root has no parent and no mark of its own.
error E_FOLDERS_ROOT(); // none
/// Reaching the answer needs more levels than the caller allowed: nothing is returned in its place.
error E_FOLDERS_TOO_DEEP(bytes32 place, uint256 maxLevels); // none
/// The author's head at a mark position is in a state this library does not know (above 3): it writes nothing.
error E_FOLDERS_UNKNOWN_STATE(bytes32 position, uint8 state); // none
/// Unpin, unhide: the author's own head at the position is not what the act takes back (1 a yes, 2 "not this").
error E_FOLDERS_NOT_STATED(bytes32 position, uint8 state); // none
/// A list the caller pages has more entries than the caller's bound allowed (`maxPages` pages of `budget`).
error E_FOLDERS_TOO_MANY(bytes32 place, bytes32 purpose); // none
/// A reader refused a call the library needs (`status` its own): never turned into an answer.
error E_FOLDERS_READ(Status status); // none

/// @title EfsFolders — the folder-mark rules as Solidity: the walk on save, New folder, Unpin, the cascade, Hide
///        (docs/design/folder-marks.md section 7), and the parent of a shared place
/// @notice A folder mark is `BIND(CHILD_MARK, parent, role = child → child)` (`EfsTopics.mark`): "show the shared
///         place `child` in its parent `parent`". Its number's bit 0 is the pin. These functions read the author's
///         own heads (raw, at the ledger: `ILedgerHot.head`, never through a lens) and return the actions to send
///         with `EfsNative.execute`: they never send. Everything they read is read at the call, so build and send in
///         the same transaction (section 7.5: never from counts read earlier).
///
///         A place is given by its id (`EfsTopics.pathId`, `Place.ROOT`), never by words: the words a client folds
///         are folded off the chain. A place's chain is found on the chain itself: the parent of a `topic/1` record
///         is its word 0, the parent of a `topic-word/1` record is the root (`parentOf`). So no function can be
///         handed a chain whose levels are not each other's children.
///
///         Every function that walks levels takes `maxLevels`, the caller's bound, and reverts `E_FOLDERS_TOO_DEEP`
///         when the walk would need more; nothing loops without a bound the caller chose. A path's depth has no
///         limit on the chain, so no default is assumed here.
///
///         "The author has data at X" (section 7.1) is three counts of the author's own lists at X, one each for
///         named entries (`FOLDER`), tags (`TAG`) and marks (`CHILD_MARK`), from
///         `ITopicLookupReader.entryCount(author, purpose, X, false)`, field `live` (BOUND heads only). Each is one
///         list head, so the check costs the same whatever the folder holds: no listing, no bound of its own. A
///         count that is not PRESENT and COMPLETE is unknown, and unknown counts as data. A tag counts (the ruling
///         is with James; the document says it does).
/// @dev Consumer closure: internal functions only, no storage, imports only `src/interfaces/` and `src/lib/`.
library EfsFolders {
    /// What the folder rules read: the ledger (raw heads, record headers), the Lens reader (an author's own lists,
    /// for Remove), the topic lookup reader (the live counts) and the Topics Type ids.
    struct Realm {
        address ledger;
        ILensReader lens;
        ITopicLookupReader lookup;
        bytes32 wordType;
        bytes32 topicType;
    }

    /// What the walk found at one level it left alone because the author says "not this" there.
    struct Hidden {
        bytes32 parent;
        bytes32 child;
    }

    uint8 internal constant UNSET = 0;
    uint8 internal constant BOUND = 1;
    uint8 internal constant MASKED = 2;
    uint8 internal constant RELEASED = 3;
    /// Bit 0 of a mark's number: made on purpose, shown even when empty.
    uint16 internal constant PINNED = 1;

    uint8 private constant TARGET_RECORD = 1;

    // =============================================================================================
    // Places
    // =============================================================================================

    /// The parent of the shared place `place`: the root for a top-level place (a `topic-word/1` record), word 0 of
    /// a `topic/1` record. Reverts `E_FOLDERS_ROOT` for the root and `E_FOLDERS_NOT_A_PLACE` for anything else.
    function parentOf(Realm memory f, bytes32 place) internal view returns (bytes32) {
        if (place == Place.ROOT) revert E_FOLDERS_ROOT();
        (bytes32 typeId,,,,) = ILedgerHot(f.ledger).recordHeader(place);
        if (typeId != 0 && typeId == f.wordType) return Place.ROOT;
        if (typeId != 0 && typeId == f.topicType) return ILedgerHot(f.ledger).bodyWord(place, 0);
        revert E_FOLDERS_NOT_A_PLACE(place);
    }

    /// Is `place` strictly below `ancestor` (`ancestor` the root, or a shared place on `place`'s way up)? False for
    /// `place == ancestor`. Reads at most `maxLevels` parents, else reverts `E_FOLDERS_TOO_DEEP`.
    function isUnder(Realm memory f, bytes32 place, bytes32 ancestor, uint256 maxLevels)
        internal
        view
        returns (bool)
    {
        bytes32 at = place;
        for (uint256 i; at != Place.ROOT; ++i) {
            if (i == maxLevels) revert E_FOLDERS_TOO_DEEP(place, maxLevels);
            at = parentOf(f, at);
            if (at == ancestor) return true;
        }
        return false;
    }

    /// The levels of `place` from the top down: `ids[0]` is its top-level place, `ids[n - 1]` the place itself
    /// (empty for the root). `n` is the place's depth; more than `maxLevels` reverts `E_FOLDERS_TOO_DEEP`.
    function chainOf(Realm memory f, bytes32 place, uint256 maxLevels)
        internal
        view
        returns (bytes32[] memory ids)
    {
        uint256 n;
        for (bytes32 at = place; at != Place.ROOT; at = parentOf(f, at)) {
            if (n == maxLevels) revert E_FOLDERS_TOO_DEEP(place, maxLevels);
            ++n;
        }
        ids = new bytes32[](n);
        bytes32 at = place;
        for (uint256 i = n; i != 0; --i) {
            ids[i - 1] = at;
            at = parentOf(f, at);
        }
    }

    /// The author's own head at the mark (parent, child), read raw at the ledger: state (0 never set, 1 yes, 2 "not
    /// this", 3 released), the revision the next write there expects, its number and, while yes, its target.
    function markHead(Realm memory f, bytes32 author, bytes32 parent, bytes32 child)
        internal
        view
        returns (uint8 state, uint64 revision, uint16 strength, bytes32 target, uint8 targetKind)
    {
        (state, revision,, targetKind,,, target, strength) = ILedgerHot(f.ledger)
            .head(Keys.binding(author, Keys.position(Purpose.CHILD_MARK, parent, child)));
    }

    // =============================================================================================
    // Data inside (section 7.1)
    // =============================================================================================

    /// The author's live entries at `place`: named entries, tags and marks (`live` of each of the three lists).
    /// `known` is false when any count is not PRESENT and COMPLETE; `live` is then 0 and means nothing.
    function liveAt(Realm memory f, bytes32 author, bytes32 place)
        internal
        view
        returns (bool known, uint256 live)
    {
        bytes32[3] memory purposes = [Purpose.FOLDER, Purpose.TAG, Purpose.CHILD_MARK];
        BasisCommit memory unpinned;
        for (uint256 i; i < 3; ++i) {
            (Qualified memory q, Coverage c,, uint64 n) =
                f.lookup.entryCount(author, purposes[i], place, false, unpinned);
            if (q.status != Status.PRESENT || c != Coverage.COMPLETE) return (false, 0);
            live += n;
        }
        return (true, live);
    }

    /// Does the author have data at `place`, `removedHere` of their live entries there not counted (the ones the
    /// caller's own publication takes back)? Unknown is yes.
    function hasData(Realm memory f, bytes32 author, bytes32 place, uint256 removedHere)
        internal
        view
        returns (bool)
    {
        (bool known, uint256 live) = liveAt(f, author, place);
        return !known || live > removedHere;
    }

    // =============================================================================================
    // The walk on save (section 7.2)
    // =============================================================================================

    /// The marks a save of the author's data at `place` adds: for every level of `place`'s chain, the place itself
    /// included and the top-level place's mark at the root last read, from the top down:
    ///   - never set or released: a mark of number 0, expecting the head's revision;
    ///   - a yes whose target is the child (a record): nothing, whatever its number;
    ///   - a yes whose target is not the child (a mark from before law 19): bound again at the head's revision,
    ///     keeping its number, since every reader hides that row;
    ///   - the author's own "not this": nothing, and the level is in `hidden` (only the person may unhide);
    ///   - any other state: `E_FOLDERS_UNKNOWN_STATE`, nothing returned.
    /// Put the marks after the place's registration, in the save's own publication; when they do not fit one, send
    /// them first, top down, and the data last (section 7.2 step 6). `marks` is empty when every level shows. Run
    /// again with nothing changed, it returns nothing. Also the repair: a contract that finds its own data at a
    /// place whose chain has an unmarked level runs this for that place. `place` the root: nothing to mark.
    function walk(Realm memory f, bytes32 author, bytes32 place, uint256 maxLevels)
        internal
        view
        returns (Action[] memory marks, Hidden[] memory hidden)
    {
        bytes32[] memory ids = chainOf(f, place, maxLevels);
        return _walk(f, author, ids, ids.length);
    }

    // =============================================================================================
    // New folder (section 7.3)
    // =============================================================================================

    /// New folder: the place `words` below `base` (the root or a registered place), made on purpose. Returns, in
    /// order, the registrations the path is missing (each level's word page when it has none, then its `topic/1`
    /// record when it has none: parents first), then the walk's marks of every level above the new folder (number
    /// 0, rules of `walk`, top down), then the folder's own mark with bit 0 set (a yes found there keeps its other
    /// bits; an equal pinned yes adds nothing; the author's own "not this" is replaced by the pin, the person's own
    /// act). `bodies` is aligned with `actions` (empty for marks). The words are the record bodies as given: no fold.
    /// `maxLevels` bounds the new folder's depth.
    function newFolder(
        Realm memory f,
        bytes32 author,
        bytes32 base,
        bytes[] memory words,
        uint256 maxLevels
    )
        internal
        view
        returns (Action[] memory a, bytes[] memory b, bytes32 place, Hidden[] memory hidden)
    {
        if (words.length == 0) revert E_FOLDERS_NO_WORDS();
        bytes32[] memory above = chainOf(f, base, maxLevels);
        uint256 depth = above.length + words.length;
        if (depth > maxLevels) revert E_FOLDERS_TOO_DEEP(base, maxLevels);
        bytes32[] memory ids = new bytes32[](depth);
        for (uint256 i; i < above.length; ++i) {
            ids[i] = above[i];
        }
        (Action[] memory reg, bytes[] memory regBodies) =
            _register(f, base, words, ids, above.length);
        place = ids[depth - 1];
        Action[] memory marks;
        (marks, hidden) = _walk(f, author, ids, depth - 1);
        Action[] memory own = _pin(f, author, depth == 1 ? Place.ROOT : ids[depth - 2], place);
        (a, b) = EfsFiles.concat(reg, regBodies, marks, new bytes[](marks.length));
        (a, b) = EfsFiles.concat(a, b, own, new bytes[](own.length));
    }

    // =============================================================================================
    // Unpin (section 7.4) and the cascade (section 7.5)
    // =============================================================================================

    /// Unpin the author's mark of `place` in its parent. With `s` its number with bit 0 cleared: when the author has
    /// data at `place` (unknown counts as data) or `s` is not 0, a change of number to `s` (nothing when the number
    /// is `s` already) and the folder stays shown; otherwise a RELEASE, followed by the cascade from the parent
    /// (`cascade` with that one release counted). `released` says which. Reverts `E_FOLDERS_NOT_STATED` when the
    /// author's head there is not a yes. `maxLevels` bounds the cascade's levels (and the place's own lookup).
    function unpin(Realm memory f, bytes32 author, bytes32 place, uint256 maxLevels)
        internal
        view
        returns (Action[] memory a, bool released)
    {
        bytes32 parent = parentOf(f, place);
        (uint8 state, uint64 revision, uint16 strength,,) = markHead(f, author, parent, place);
        _known(parent, place, state);
        if (state != BOUND) {
            revert E_FOLDERS_NOT_STATED(Keys.position(Purpose.CHILD_MARK, parent, place), state);
        }
        uint16 s = strength & ~PINNED;
        if (s != 0 || hasData(f, author, place, 0)) {
            if (s == strength) return (new Action[](0), false);
            a = new Action[](1);
            a[0] = EfsTopics.mark(parent, place, revision, s);
            return (a, false);
        }
        Action[] memory up = cascade(f, author, parent, 1, maxLevels);
        a = new Action[](up.length + 1);
        a[0] = EfsTopics.releaseMark(parent, place, revision);
        for (uint256 i; i < up.length; ++i) {
            a[i + 1] = up[i];
        }
        return (a, true);
    }

    /// The cascade (section 7.5), to put in the same publication as a removal: from X = `place` up, while X is not
    /// the root and the author has no data at X (`removedHere` of their live entries at `place` not counted: what
    /// the caller's publication takes back there; one at each level above, the mark this cascade releases), and the
    /// author's mark of X in its parent is a yes of number exactly 0: RELEASE it and go up. Any other number, a "not
    /// this", released, never set or data at X (unknown included) stops it. A state above 3 reverts
    /// `E_FOLDERS_UNKNOWN_STATE`. More than `maxLevels` levels reverts `E_FOLDERS_TOO_DEEP`: a contract that
    /// cannot afford the whole cascade sends none rather than half of one computed from a bound it chose.
    function cascade(
        Realm memory f,
        bytes32 author,
        bytes32 place,
        uint256 removedHere,
        uint256 maxLevels
    ) internal view returns (Action[] memory releases) {
        uint256 n;
        bytes32 x = place;
        uint256 removed = removedHere;
        for (uint256 i; x != Place.ROOT; ++i) {
            if (hasData(f, author, x, removed)) break;
            if (i == maxLevels) revert E_FOLDERS_TOO_DEEP(place, maxLevels);
            bytes32 parent = parentOf(f, x);
            (uint8 state, uint64 revision, uint16 strength,,) = markHead(f, author, parent, x);
            _known(parent, x, state);
            if (state != BOUND || strength != 0) break;
            releases = _append(releases, n++, EfsTopics.releaseMark(parent, x, revision));
            x = parent;
            removed = 1;
        }
        releases = _trim(releases, n);
    }

    // =============================================================================================
    // Hide, unhide, remove what is mine (section 7.6)
    // =============================================================================================

    /// Hide `place` in its parent for the author's readers: "not this" (UNBIND, number -1) at the author's head,
    /// whatever it was. Nothing inside is touched; `unhide` takes it back.
    function hide(Realm memory f, bytes32 author, bytes32 place)
        internal
        view
        returns (Action memory)
    {
        bytes32 parent = parentOf(f, place);
        (uint8 state, uint64 revision,,,) = markHead(f, author, parent, place);
        _known(parent, place, state);
        return EfsTopics.denyMark(parent, place, revision, 0);
    }

    /// Take back the author's own "not this" about `place` (a RELEASE). Reverts `E_FOLDERS_NOT_STATED` when the
    /// author's head there is not a "not this".
    function unhide(Realm memory f, bytes32 author, bytes32 place)
        internal
        view
        returns (Action memory)
    {
        bytes32 parent = parentOf(f, place);
        (uint8 state, uint64 revision,,,) = markHead(f, author, parent, place);
        _known(parent, place, state);
        if (state != MASKED) {
            revert E_FOLDERS_NOT_STATED(Keys.position(Purpose.CHILD_MARK, parent, place), state);
        }
        return EfsTopics.releaseMark(parent, place, revision);
    }

    /// Remove what is mine, one list at one place: a RELEASE of every live entry of the author's own list at
    /// (`purpose`, `place`): named entries (`FOLDER`), tags (`TAG`) or the marks of `place`'s sub-folders
    /// (`CHILD_MARK`). The list is paged in this call, at most `maxPages` pages of `budget` entries (1 to 256 each:
    /// entries ever stated, the released ones included, since the list only grows); a longer list reverts
    /// `E_FOLDERS_TOO_MANY`. The whole of section 7.6 is the caller's loop over places and lists: deepest first,
    /// the folder's own mark last (`removeOwnMark`), and every publication sent before the next is read. See the
    /// library notice for why it cannot be one bounded call.
    function releaseMine(
        Realm memory f,
        bytes32 author,
        bytes32 place,
        bytes32 purpose,
        uint32 budget,
        uint256 maxPages
    ) internal view returns (Action[] memory releases) {
        bytes32[] memory lens = new bytes32[](1);
        lens[0] = author;
        Cursor memory cursor;
        BasisCommit memory unpinned;
        uint256 n;
        for (uint256 p;; ++p) {
            if (p == maxPages) revert E_FOLDERS_TOO_MANY(place, purpose);
            // MASK_BEATS_FALLTHROUGH over one author: exactly that author's yes heads
            Page memory page = f.lens.list(lens, purpose, place, cursor, budget, 1, unpinned);
            if (page.q.status != Status.PRESENT) revert E_FOLDERS_READ(page.q.status);
            if (!page.scopesComplete) revert E_FOLDERS_READ(Status.UNKNOWN);
            for (uint256 i; i < page.rows.length; ++i) {
                Entry memory e = page.rows[i];
                releases = _append(
                    releases, n++, EfsFiles.release(purpose, place, e.role, e.selection.revision)
                );
            }
            if (page.scanStatus == 1) return _trim(releases, n);
            cursor = page.next;
        }
    }

    /// The last step of removing a folder: RELEASE the author's own mark of `place`, whatever its number (the
    /// person's own act), then the cascade from the parent. Reverts `E_FOLDERS_NOT_STATED` unless the author's head
    /// there is a yes. Call it after the author's data inside is gone (it does not check).
    function removeOwnMark(Realm memory f, bytes32 author, bytes32 place, uint256 maxLevels)
        internal
        view
        returns (Action[] memory a)
    {
        bytes32 parent = parentOf(f, place);
        (uint8 state, uint64 revision,,,) = markHead(f, author, parent, place);
        _known(parent, place, state);
        if (state != BOUND) {
            revert E_FOLDERS_NOT_STATED(Keys.position(Purpose.CHILD_MARK, parent, place), state);
        }
        Action[] memory up = cascade(f, author, parent, 1, maxLevels);
        a = new Action[](up.length + 1);
        a[0] = EfsTopics.releaseMark(parent, place, revision);
        for (uint256 i; i < up.length; ++i) {
            a[i + 1] = up[i];
        }
    }

    // =============================================================================================
    // Internals
    // =============================================================================================

    /// The walk over the first `upTo` levels of `ids` (level k: `ids[k]` in `ids[k - 1]`, the root for k = 0).
    function _walk(Realm memory f, bytes32 author, bytes32[] memory ids, uint256 upTo)
        private
        view
        returns (Action[] memory marks, Hidden[] memory hidden)
    {
        marks = new Action[](upTo);
        hidden = new Hidden[](upTo);
        uint256 m;
        uint256 h;
        for (uint256 k; k < upTo; ++k) {
            bytes32 parent = k == 0 ? Place.ROOT : ids[k - 1];
            bytes32 child = ids[k];
            (uint8 state, uint64 revision, uint16 strength, bytes32 target, uint8 kind) =
                markHead(f, author, parent, child);
            _known(parent, child, state);
            if (state == UNSET || state == RELEASED) {
                marks[m++] = EfsTopics.mark(parent, child, revision, 0);
            } else if (state == BOUND) {
                if (target != child || kind != TARGET_RECORD) {
                    marks[m++] = EfsTopics.mark(parent, child, revision, strength);
                }
            } else {
                hidden[h++] = Hidden(parent, child);
            }
        }
        assembly ("memory-safe") {
            mstore(marks, m)
            mstore(hidden, h)
        }
    }

    /// The folder's own mark with bit 0 set (section 7.3 step 2).
    function _pin(Realm memory f, bytes32 author, bytes32 parent, bytes32 child)
        private
        view
        returns (Action[] memory own)
    {
        (uint8 state, uint64 revision, uint16 strength, bytes32 target, uint8 kind) =
            markHead(f, author, parent, child);
        _known(parent, child, state);
        uint16 pinned = state == BOUND ? strength | PINNED : PINNED;
        if (state == BOUND && pinned == strength && target == child && kind == TARGET_RECORD) {
            return new Action[](0);
        }
        own = new Action[](1);
        own[0] = EfsTopics.mark(parent, child, revision, pinned);
    }

    /// The registrations of `words` below `base`, filling `ids[from..]` with the new levels' ids. A word page or a
    /// path record that exists (or that an earlier action of this list publishes) is not published again.
    function _register(
        Realm memory f,
        bytes32 base,
        bytes[] memory words,
        bytes32[] memory ids,
        uint256 from
    ) private view returns (Action[] memory a, bytes[] memory b) {
        a = new Action[](2 * words.length);
        b = new bytes[](2 * words.length);
        uint256 n;
        bytes32 parent = base;
        bool fresh; // the parent is published by this list: its children cannot exist yet
        for (uint256 i; i < words.length; ++i) {
            bytes32 page = EfsTopics.wordPageId(f.wordType, words[i]);
            bool newPage = !_exists(f, page) && !_earlier(words, i, page, f.wordType);
            if (newPage) {
                b[n] = words[i];
                a[n++] = EfsFiles.publish(f.wordType, words[i]);
            }
            bytes32 child = page;
            if (parent == Place.ROOT) {
                fresh = newPage;
            } else {
                bytes memory body = EfsTopics.pathBody(parent, page);
                child = EfsTopics.recordId(f.topicType, body);
                fresh = fresh || !_exists(f, child);
                if (fresh) {
                    b[n] = body;
                    a[n++] = EfsFiles.publish(f.topicType, body);
                }
            }
            ids[from + i] = child;
            parent = child;
        }
        assembly ("memory-safe") {
            mstore(a, n)
            mstore(b, n)
        }
    }

    /// `xs` with `x` at index `n`, grown (doubled) when full: memory follows what is found, never a caller's bound.
    function _append(Action[] memory xs, uint256 n, Action memory x)
        private
        pure
        returns (Action[] memory out)
    {
        out = xs;
        if (n == xs.length) {
            out = new Action[](n == 0 ? 4 : 2 * n);
            for (uint256 i; i < n; ++i) {
                out[i] = xs[i];
            }
        }
        out[n] = x;
    }

    function _trim(Action[] memory xs, uint256 n) private pure returns (Action[] memory) {
        if (n == 0) return new Action[](0);
        assembly ("memory-safe") {
            mstore(xs, n)
        }
        return xs;
    }

    function _exists(Realm memory f, bytes32 id) private view returns (bool) {
        (, uint64 first,,,) = ILedgerHot(f.ledger).recordHeader(id);
        return first != 0;
    }

    /// Does a word before `i` have the page `page` (so this list publishes it already)?
    function _earlier(bytes[] memory words, uint256 i, bytes32 page, bytes32 wordType)
        private
        pure
        returns (bool)
    {
        for (uint256 j; j < i; ++j) {
            if (EfsTopics.wordPageId(wordType, words[j]) == page) return true;
        }
        return false;
    }

    function _known(bytes32 parent, bytes32 child, uint8 state) private pure {
        if (state > RELEASED) {
            revert E_FOLDERS_UNKNOWN_STATE(Keys.position(Purpose.CHILD_MARK, parent, child), state);
        }
    }
}
