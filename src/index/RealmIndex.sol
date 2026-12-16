// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {GenerationStorage} from "./storage/GenerationStorage.sol";
import {IndexProfiles} from "./IndexProfiles.sol";
import {IndexReads} from "./IndexReads.sol";
import {Layout} from "../core/layout/Layout.sol";
import {Keys} from "../lib/Keys.sol";
import {ActionKind, FamilyId, PostingKey, Purpose, ScopeKey} from "../interfaces/Actions.sol";
import {Phase} from "../interfaces/Results.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {IRealmIndex} from "../interfaces/IRealmIndex.sol";
import {IIndexReads} from "../interfaces/IIndexReads.sol";
import {IIndexHook} from "../interfaces/IIndexHook.sol";
import {IPostingStore} from "../interfaces/IPostingStore.sol";
import {IBitmapStore} from "../interfaces/IBitmapStore.sol";
import {IIndexReplayDecoder} from "../interfaces/internal/IIndexReplayDecoder.sol";
import {DigestSpec, Effect, FamilyEntry, Readiness, Unit, WorkModel} from "../interfaces/Index.sol";
import {
    E_BACKFILL,
    E_BUILD,
    E_INDEX_FINAL,
    E_LEDGER,
    E_ORDER,
    E_PIN,
    E_REPLAY,
    E_STAGED,
    E_WRITER
} from "../interfaces/Errors.sol";

/// @title RealmIndex — generation 1: an immutable dispatcher over the per-Realm family stores (design §10)
/// @notice Holds no posting storage: it folds every Effect/3 into `PostingStore`/`BitmapStore` under the
///         stores' writer rule and keeps only its progress word. Its manifest (families, units, digest specs, work
///         model, profiles) is held by its `IndexReads` contract, deployed first: the constructor copies the
///         units, digest specs and work model the fold needs from there, and folds the manifest with the reads
///         contract's address and codehash into `MANIFEST_HASH`. Every read this contract does not answer itself
///         is forwarded to that contract by `STATICCALL` from the fallback (design §10.1), so the manifest,
///         readiness and coverage reads keep their selectors at this address and no forwarded call can change
///         state. The build (design §10.6) runs in this contract's own code: `buildUnits` moves the frontier of a generation that carries both stores (docs INDEX-BUILD §3.5) and
///         walks history into the fresh stores of one that does not, folding only the families those stores hold
///         (§3.2–3.4, §4.3); `backfill` reverts, because generation 1 has no later family to build (the `IndexBuild`
///         delegate is withdrawn: an index may not DELEGATECALL; design §10.6).
contract RealmIndex is IRealmIndex, GenerationStorage {
    address public immutable LEDGER;
    address public immutable DECODER;
    address public immutable POSTING;
    address public immutable BITMAP;
    /// The reads contract and its codehash at construction (design §10.1); both are folded into `MANIFEST_HASH`.
    address public immutable READS;
    bytes32 public immutable READS_CODEHASH;
    bytes32 public immutable MANIFEST_HASH;
    /// Bit i set: unit i's fold hook is built from history by this generation (docs INDEX-BUILD §3.6, Option A's
    /// opt-out), read from READS (`IndexReads.builtHooks`) at construction so the reads contract's carried check and
    /// this contract's `_hookRuns` answer from the one value.
    uint256 public immutable BUILT_HOOKS;
    bytes32 public constant PHYSICAL_PROFILE = IndexProfiles.PHYSICAL;
    bytes32 public constant CALLBACK_PROFILE = IndexProfiles.CALLBACK;
    bytes32 public constant MANIFEST_HEADER = IndexProfiles.MANIFEST_HEADER;
    uint8 private constant T_FIRST_BIND = 1;
    uint8 private constant T_REBIND = 2;
    uint8 private constant T_MASK = 3;
    uint8 private constant T_RELEASE = 4;
    uint8 private constant T_RESTORE = 5;
    uint8 private constant T_FIRST_MASK = 6;
    /// The store's UNCOUNTED tag (`IPostingStore.append`): an entry appended without raising `live`.
    uint64 private constant UNCOUNTED = uint64(1) << 63;
    /// The carried-store mask a fold runs under (docs INDEX-BUILD §4.3): a set bit names a store the fold must not
    /// write, because this generation carries it (the live index folds it). 0 on the live path and in
    /// a build into two fresh stores; one bit in a build that heals one store; both bits when nothing is fresh.
    uint256 internal constant CARRIED_POSTING = 1;
    uint256 internal constant CARRIED_BITMAP = 2;

    bytes32 private immutable F_BY_TYPE;
    bytes32 private immutable F_BY_AUTHOR;
    bytes32 private immutable F_BACKLINK;
    bytes32 private immutable F_HISTORY;
    bytes32 private immutable F_SCOPE;
    bytes32 private immutable F_REFERENCE_POSITION;
    bytes32 private immutable F_BY_RECORD;
    bytes32 private immutable F_UNIQUE_BY_TYPE;
    bytes32 private immutable F_DIGEST;
    bytes32 private immutable F_ROLE_SCOPE;
    bytes32 private immutable F_LIVE_SCOPE;
    bytes32 private immutable F_PLACE;
    bytes32 private immutable F_PLACE_BELOW;
    bytes32 private immutable F_SCOPE_BELOW;
    bytes32 private immutable F_POSITION_AUTHORS;
    bytes32 private immutable F_ROLE_PLACES;
    bytes32 private immutable F_HEAD_AUTHORS;
    /// The Topics Type ids the ancestor walk follows (`topic/1`: parent = body word 0; `topic-word/1`: a root),
    /// copied from READS; both zero when the generation keeps no topic lists (no walk happens).
    bytes32 private immutable TOPIC_T;
    bytes32 private immutable WORD_T;

    Unit[] private _units;
    DigestSpec[] private _specs;
    /// The work model, held as the code of a data contract this constructor created: one STOP byte, then
    /// `abi.encode(work)` (the 32 words `IIndexReads.workModel()` returns), bound by address and codehash as
    /// `IndexReads` holds the live manifest copy. The ingress reads it on every publication's quote, so it is served
    /// with one EXTCODECOPY instead of storage reads. The code can never change (it starts with STOP, so it never runs).
    address private immutable WORK;
    bytes32 private immutable WORK_CODEHASH;

    /// @param reads the generation's `IndexReads`, built for `ledger_` over the manifest of this generation; its
    ///        units, digest specs and work model are copied here, and its manifest must name this build's header
    ///        and profiles (`E_PIN(reads, 10)` otherwise).
    constructor(address ledger_, address decoder, address reads) {
        LEDGER = ledger_;
        DECODER = decoder;
        READS = reads;
        READS_CODEHASH = reads.codehash;
        IIndexReads r = IIndexReads(reads);
        (
            bytes32 header,
            FamilyEntry[] memory families,
            Unit[] memory units,
            DigestSpec[] memory specs,
            WorkModel memory work,
            bytes32 physical,
            bytes32 callback
        ) = r.manifest();
        if (
            header != IndexProfiles.MANIFEST_HEADER || physical != IndexProfiles.PHYSICAL
                || callback != IndexProfiles.CALLBACK || r.ledger() != ledger_
        ) revert E_PIN(reads, 10);
        POSTING = r.postingStore();
        BITMAP = r.bitmapStore();
        F_BY_TYPE = Keys.familyId("by-type");
        F_BY_AUTHOR = Keys.familyId("by-author");
        F_BACKLINK = Keys.familyId("backlink");
        F_HISTORY = Keys.familyId("history");
        F_SCOPE = Keys.familyId("scope");
        F_REFERENCE_POSITION = Keys.familyId("reference-position");
        F_BY_RECORD = Keys.familyId("by-record");
        F_UNIQUE_BY_TYPE = Keys.familyId("unique-by-type");
        F_DIGEST = Keys.familyId("digest");
        F_ROLE_SCOPE = Keys.familyId("role-scope");
        F_LIVE_SCOPE = Keys.familyId("live-scope");
        F_PLACE = Keys.familyId("place");
        F_PLACE_BELOW = Keys.familyId("place-below");
        F_SCOPE_BELOW = Keys.familyId("scope-below");
        F_POSITION_AUTHORS = Keys.familyId("position-authors");
        F_ROLE_PLACES = Keys.familyId("role-places");
        F_HEAD_AUTHORS = Keys.familyId("head-authors");
        // the topic lists only beside the final hook that refuses, live, a first tag under a topic not registered
        // strictly before it (so no live tag silently misses its roll-up); re-checked here over the units this
        // generation copies, so no reads contract can switch it on. A fold from history does not rely on it: it
        // reads as of the admission (`_walk`)
        (bytes32 topic, bytes32 word) = r.topicTypes();
        IndexProfiles.requireTopicUnit(units, topic, word);
        TOPIC_T = topic;
        WORD_T = word;
        for (uint256 i; i < units.length; ++i) {
            _units.push(units[i]);
        }
        for (uint256 i; i < specs.length; ++i) {
            _specs.push(specs[i]);
        }
        (WORK, WORK_CODEHASH) = _holdWork(abi.encode(work));
        BUILT_HOOKS = IndexReads(reads).builtHooks();
        MANIFEST_HASH = keccak256(
            abi.encode(
                header, families, units, specs, work, physical, callback, reads, reads.codehash
            )
        );
        _gen().progress.replayStage = 1; // FRESH
    }

    /// Creates the data contract that holds `w` after one STOP byte (initcode `PUSH2 len DUP1 PUSH1 12 PUSH1 0 CODECOPY
    /// PUSH1 0 RETURN`, the holder `IndexReads._holdCopy` uses) and checks that its code is exactly that, so its
    /// codehash commits to the words the manifest hash folds. `E_PIN(this, 13)` if it cannot be created.
    function _holdWork(bytes memory w) private returns (address data, bytes32 codehash) {
        bytes memory init =
            abi.encodePacked(hex"61", uint16(w.length + 1), hex"80600c6000396000f3", hex"00", w);
        assembly ("memory-safe") {
            data := create(0, add(init, 32), mload(init))
        }
        codehash = keccak256(abi.encodePacked(hex"00", w));
        if (data == address(0) || data.codehash != codehash) revert E_PIN(address(this), 13);
    }

    // =============================================================================================
    // Callbacks (design §10.3)
    // =============================================================================================

    function _requireLedger() private view {
        if (msg.sender != LEDGER) revert E_LEDGER();
    }

    /// @inheritdoc IRealmIndex
    function onAdmission(uint64 publication, Effect[] calldata effects, bytes32[] calldata refs)
        external
        returns (bytes4)
    {
        _requireLedger();
        (uint8 phase, uint64 staged,,) = ILedgerHot(LEDGER).phase();
        if (phase != Phase.APPLYING || publication != staged) revert E_STAGED(staged, publication);
        _gen().progress.liveStarted = 1; // read by nothing the fold or its hooks reach before the hooks run
        _foldPublication(publication, effects, refs, 0);
        return IRealmIndex.onAdmission.selector;
    }

    /// The effects of one live callback folded in order: they must continue the progress word exactly, and the word
    /// moves to the last of them. History is folded by `_foldSome`, one leaf at a time, through the same `_fold` and
    /// `_foldHooks`.
    function _foldPublication(
        uint64 publication,
        Effect[] calldata effects,
        bytes32[] calldata refs,
        uint256 carried
    ) private {
        Progress storage p = _gen().progress;
        uint256 done = p.lastProcessed;
        uint256 refIndex;
        for (uint256 i; i < effects.length; ++i) {
            Effect calldata e = effects[i];
            uint256 refEnd;
            unchecked {
                ++done; // from a uint48
                refEnd = refIndex + e.refCount; // at most 255 a leaf
            }
            if (e.admission != done) revert E_ORDER(uint64(done), e.admission);
            if (e.publication != publication) revert E_STAGED(publication, e.publication);
            _fold(e, refs[refIndex:refEnd], carried);
            refIndex = refEnd;
        }
        p.lastProcessed = uint48(done);
        p.lastPublication = uint48(publication);
        _foldHooks(effects, refs, publication, carried);
    }

    /// Folds publication `publication` from history for at most `left` units, from where the last call stopped, and
    /// returns the units not used. A leaf takes one unit per ancestor level of its topic walk, then one for the rest of
    /// it and its hooks, so a call that runs out stops between two leaves or between two levels of one leaf's walk. The
    /// frontier (`lastProcessed`, `lastPublication`) moves only when the publication's last leaf is folded.
    function _foldSome(
        uint64 publication,
        uint64 last,
        Effect[] calldata effects,
        bytes32[] calldata refs,
        uint256 carried,
        uint256 left
    ) private returns (uint256) {
        Progress storage p = _gen().progress;
        uint64 expected = (p.partThrough != 0 ? p.partThrough : p.lastProcessed) + 1;
        for (uint256 i; i < effects.length && left != 0; ++i) {
            Effect calldata e = effects[i];
            if (e.admission != expected) revert E_ORDER(expected, e.admission);
            if (e.publication != publication) revert E_STAGED(publication, e.publication);
            if (carried & CARRIED_POSTING == 0) left = _walkSome(e, left);
            if (left == 0) break;
            _fold(e, refs[:e.refCount], carried);
            _foldHooks(effects[i:i + 1], refs[:e.refCount], publication, carried);
            refs = refs[e.refCount:];
            ++expected;
            --left;
        }
        if (expected <= last) {
            p.partThrough = uint48(expected - 1);
            return 0;
        }
        p.lastProcessed = uint48(last);
        p.lastPublication = uint48(publication);
        p.partThrough = 0;
        return left;
    }

    /// The roll-up lists of one tag from history (`_walk`'s entries), at most `left` ancestor levels from where the last
    /// call stopped (`walkAt`; 0: from the subject's parent as of the admission). Returns the units left; 0 leaves the
    /// next ancestor in `walkAt` (1: every level is filed), and anything else leaves it 0. The roll-up lists are filed
    /// before the rest of the leaf's lists, so `_filing` answers the same in every call: the position's own list, which
    /// it reads, changes only when the leaf is folded whole.
    function _walkSome(Effect calldata e, uint256 left) private returns (uint256) {
        uint8 tk = e.transitionKind;
        if (e.purpose != Purpose.TAG || TOPIC_T == 0 || (tk != T_FIRST_BIND && tk != T_FIRST_MASK))
        {
            return left;
        }
        GenStorage storage g = _gen();
        bytes32 next = g.walkAt;
        if (next == 0) next = _parentAsOf(ILedgerHot(LEDGER), e);
        else g.walkAt = 0;
        if (uint256(next) < 2) return left; // no ancestor, or every level is already filed
        (uint64 filing,) = _filing(_pk(0, 20, 0, e.position), e.bindingOrdinal, tk == T_FIRST_BIND);
        Appends memory b = _appends(16);
        (left, next) = _walk(e, b, filing, next, left);
        _flush(b);
        if (left == 0) g.walkAt = next;
        return left;
    }

    /// @inheritdoc IRealmIndex
    function afterPublication(
        uint64 publication,
        Effect[] calldata effects,
        bytes32[] calldata refs
    ) external view returns (bytes4) {
        _requireLedger();
        (uint8 phase, uint64 staged,,) = ILedgerHot(LEDGER).phase();
        if (phase != Phase.FINAL || publication != staged) revert E_STAGED(staged, publication);
        if (
            effects.length != 0
                && effects[effects.length - 1].admission != _gen().progress.lastProcessed
        ) {
            revert E_ORDER(_gen().progress.lastProcessed, effects[effects.length - 1].admission);
        }
        for (uint256 i; i < _units.length; ++i) {
            Unit storage u = _units[i];
            if (u.finalHook == address(0)) continue;
            bytes4 ack = IIndexHook(u.finalHook).validate(publication, effects, refs);
            if (ack != IIndexHook.validate.selector) revert E_INDEX_FINAL();
        }
        return IRealmIndex.afterPublication.selector;
    }

    function _foldHooks(
        Effect[] calldata effects,
        bytes32[] calldata refs,
        uint64 publication,
        uint256 carried
    ) private {
        for (uint256 i; i < _units.length; ++i) {
            Unit storage u = _units[i];
            if (u.foldHook == address(0) || !_hookRuns(i, carried)) continue;
            uint256 refIndex;
            for (uint256 j; j < effects.length; ++j) {
                Effect calldata e = effects[j];
                if (u.purposeFilter == 0 || u.purposeFilter == e.purpose) {
                    bytes4 ack = IIndexHook(u.foldHook)
                        .fold(e, refs[refIndex:refIndex + e.refCount], publication);
                    if (ack != IIndexHook.fold.selector) revert E_INDEX_FINAL();
                }
                refIndex += e.refCount;
            }
        }
    }

    // ---- the generic fold (design §10.2) -------------------------------------------------------------

    /// The fold of one effect. A record or a withdrawal writes only the posting store; a bind writes both stores, each
    /// part only from the effect, write-once ledger facts and the state of its own store (docs INDEX-BUILD §4.3), so
    /// skipping a carried store's part changes nothing the other part writes.
    function _fold(Effect calldata e, bytes32[] calldata refs, uint256 carried) private {
        uint8 kind = e.kind;
        bool posting = carried & CARRIED_POSTING == 0;
        if (kind == ActionKind.PUBLISH || kind == ActionKind.REUSE) {
            if (posting) _foldRecord(e, refs);
        } else if (
            kind == ActionKind.BIND || kind == ActionKind.UNBIND || kind == ActionKind.RELEASE
        ) {
            _foldBind(e, posting, carried & CARRIED_BITMAP == 0);
        } else if (kind == ActionKind.WITHDRAW) {
            if (posting) _foldWithdraw(e);
        }
        // CREATE touches no family
        _foldMore(e, refs, carried);
    }

    /// Whether unit `unit`'s fold hook runs in a fold under the carried mask `carried`: live and in an all-fresh build
    /// (mask 0), and, in a build that carries a store, only for a unit `BUILT_HOOKS` names (docs
    /// INDEX-BUILD §3.6: a unit this generation builds from history; a carried unit's hook folded live already). Not
    /// virtual: a later generation opts in through its reads contract's `_builtHooks`, which the carried check reads
    /// too, so the hooks a build calls and the hooks the check accepts as built cannot differ.
    function _hookRuns(uint256 unit, uint256 carried) private view returns (bool) {
        return carried == 0 || (BUILT_HOOKS >> unit) & 1 != 0;
    }

    /// Extension point for a later generation's families in further stores (docs INDEX-BUILD step 3): called after
    /// every effect's fold, live and from history, with the same carried mask. Empty here, so it costs no code. A
    /// later family's fold keeps the as-of rule of docs INDEX-BUILD §4.3 on the history path (`_fromHistory`).
    function _foldMore(Effect calldata, bytes32[] calldata, uint256) internal virtual {}

    // ---- the posting appends of one effect, written by one appendBatch (design §4.6) --------------------------

    /// The posting appends of one effect, in fold order, written by one `appendBatch` CALL at the end of the
    /// effect instead of one `append` CALL each. The store checks every entry's family and order law exactly as
    /// `append` does and asks the writer rule once (its inputs cannot change within the call), so the stored
    /// result is the per-append result. Reordering against the effect's other store calls is safe because none
    /// of them touches a buffered key before the flush: the bitmap calls are another store; the by-record read
    /// precedes every append of its key; the digest de-duplication reads the buffer itself (a key appended
    /// earlier in this effect is exactly a key whose last entry is this admission); a bind's `release` of the
    /// old target precedes the new target's append in both orders. A WITHDRAW, which releases a key it may
    /// first append, does not buffer.
    struct Appends {
        FamilyId[] families;
        PostingKey[] keys;
        uint64[] ordinals;
        uint256 n;
    }

    function _appends(uint256 capacity) private pure returns (Appends memory b) {
        b.families = new FamilyId[](capacity);
        b.keys = new PostingKey[](capacity);
        b.ordinals = new uint64[](capacity);
    }

    function _add(Appends memory b, bytes32 family, PostingKey key, uint64 ordinal) private pure {
        uint256 n = b.n;
        if (n == b.keys.length) {
            // a topic's ancestor walk has no depth cap: double the buffer
            Appends memory g = _appends(2 * n);
            for (uint256 i; i < n; ++i) {
                g.families[i] = b.families[i];
                g.keys[i] = b.keys[i];
                g.ordinals[i] = b.ordinals[i];
            }
            (b.families, b.keys, b.ordinals) = (g.families, g.keys, g.ordinals);
        }
        b.families[n] = FamilyId.wrap(family);
        b.keys[n] = key;
        b.ordinals[n] = ordinal;
        b.n = n + 1;
    }

    function _buffered(Appends memory b, PostingKey key) private pure returns (bool) {
        for (uint256 i; i < b.n; ++i) {
            if (PostingKey.unwrap(b.keys[i]) == PostingKey.unwrap(key)) return true;
        }
        return false;
    }

    function _flush(Appends memory b) private {
        uint256 n = b.n;
        if (n == 0) return;
        FamilyId[] memory f = b.families;
        PostingKey[] memory k = b.keys;
        uint64[] memory o = b.ordinals;
        assembly ("memory-safe") {
            mstore(f, n)
            mstore(k, n)
            mstore(o, n)
        }
        IPostingStore(POSTING).appendBatch(f, k, o);
    }

    function _foldRecord(Effect calldata e, bytes32[] calldata refs) private {
        IPostingStore ps = IPostingStore(POSTING);
        uint64 admission = e.admission;
        bytes32 t = e.typeId;
        Appends memory b = _appends(4 + refs.length + _specs.length);
        _add(b, F_BY_TYPE, _pk(t, 1, 0, 0), admission);
        _add(b, F_BY_AUTHOR, _pk(0, 4, 0, e.principalId), admission);
        if (e.freshRecord) {
            _add(b, F_UNIQUE_BY_TYPE, _pk(t, 13, 0, 0), admission);
            for (uint256 i; i < refs.length; ++i) {
                _add(b, F_REFERENCE_POSITION, _pk(t, 11, uint8(i), refs[i]), admission);
            }
            for (uint256 i; i < _specs.length; ++i) {
                DigestSpec storage spec = _specs[i];
                if (spec.typeId != t) continue;
                bytes32 word = ILedgerHot(LEDGER)
                    .extsload(bytes32(Layout.recordsBodyWordsSlot(e.recordId, spec.wordIndex)));
                PostingKey dk =
                    PostingKey.wrap(Keys.digestList(bytes32(uint256(spec.algorithm)), word));
                if (_buffered(b, dk)) continue; // two specs resolving to one key fold once
                _add(b, F_DIGEST, dk, admission);
            }
        } else {
            // by-record is virtual until the second occurrence: materialize the first entry then
            PostingKey key = _pk(0, 12, 0, e.recordId);
            (uint64 count,,,) = ps.postingHead(key);
            if (count == 0) {
                (, uint64 firstAdmission,,,) = ILedgerHot(LEDGER).recordHeader(e.recordId);
                _add(b, F_BY_RECORD, key, firstAdmission);
            }
            _add(b, F_BY_RECORD, key, admission);
        }
        _flush(b);
    }

    /// A bind's fold. The bitmap part (`_foldScope`) and the posting part read nothing of each other's store: the
    /// scope entry index the bitmap part takes from its own store feeds only its own `setBit`, and the posting part
    /// reads only its own heads (`_firstStatementLists`). So a build that heals one store runs one part alone, and
    /// the order of the two parts, which touch different stores, changes neither store.
    function _foldBind(Effect calldata e, bool posting, bool bitmap) private {
        uint8 tk = e.transitionKind;
        if (bitmap) _foldScope(e, tk);
        if (!posting) return;
        IPostingStore ps = IPostingStore(POSTING);
        uint64 admission = e.admission;
        Appends memory b = _appends(8);
        _add(b, F_HISTORY, _pk(0, 8, 0, Keys.binding(e.principalId, e.position)), admission);
        // a BIND that keeps its asserted target (a number-only re-bind) leaves the backlink list alone: releasing
        // and re-appending the same key would change no live count and only grow the list
        bool sameTarget = e.kind == ActionKind.BIND && e.oldTarget != 0 && e.oldTarget == e.target;
        if (e.oldTarget != 0 && !sameTarget) {
            ps.release(FamilyId.wrap(F_BACKLINK), _pk(e.purpose, 5, 0, e.oldTarget), 1);
        }
        if (tk == T_FIRST_BIND || tk == T_FIRST_MASK) {
            // a first statement of either sign appends the role-scope entry and the first-statement lists
            _add(
                b,
                F_ROLE_SCOPE,
                _pk(0, 16, 0, Keys.roleScope(e.principalId, e.purpose, e.role)),
                e.bindingOrdinal
            );
            _firstStatementLists(e, b);
        } else if (tk == T_RESTORE) {
            // a head returns to BOUND: one more author says yes at the position
            (bytes32 family, uint8 kind) = _authorsList(e.purpose);
            if (family != 0) ps.retain(FamilyId.wrap(family), _pk(0, kind, 0, e.position), 1);
        } else if (tk != T_REBIND) {
            // MASK (from BOUND, MASKED or RELEASED) or RELEASE: a head leaves BOUND (the kernel sets `oldTarget` only
            // from a BOUND head, and a BIND's target is never zero): one fewer author says yes at the position; a
            // mask or release of a masked or released head changes nothing
            (bytes32 family, uint8 kind) = _authorsList(e.purpose);
            if (e.oldTarget != 0 && family != 0) {
                ps.release(FamilyId.wrap(family), _pk(0, kind, 0, e.position), 1);
            }
        }
        if (e.kind == ActionKind.BIND && !sameTarget) {
            _add(b, F_BACKLINK, _pk(e.purpose, 5, 0, e.target), admission);
        }
        _flush(b);
    }

    /// A bind's bitmap part: the scope list (family 10) and its live bits (family 18), from the effect and the scope
    /// list in this generation's own bitmap store.
    function _foldScope(Effect calldata e, uint8 tk) private {
        IBitmapStore bs = IBitmapStore(BITMAP);
        uint64 admission = e.admission;
        ScopeKey scope = ScopeKey.wrap(Keys.scope(e.principalId, e.purpose, e.subject));
        if (tk == T_FIRST_BIND || tk == T_FIRST_MASK) {
            // a first statement of either sign appends the scope entry; the store appends live entries, so a first
            // mask clears the entry's live bit at once
            uint64 entry =
                bs.appendScopeEntry(FamilyId.wrap(F_SCOPE), scope, e.bindingOrdinal, admission);
            if (tk == T_FIRST_MASK) {
                bs.setBit(FamilyId.wrap(F_LIVE_SCOPE), scope, entry, false, admission);
            }
        } else if (tk == T_REBIND) {
            bs.stamp(scope, admission);
        } else {
            // RESTORE sets the entry's live bit; MASK (from BOUND, MASKED or RELEASED) or RELEASE clears it, and
            // clearing a clear bit changes no count
            bs.setBit(
                FamilyId.wrap(F_LIVE_SCOPE),
                scope,
                _entryIndex(bs, scope, e.bindingOrdinal),
                tk == T_RESTORE,
                admission
            );
        }
    }

    /// The list of a position's authors that the purpose keeps, by family id and key kind (design §10.2):
    /// `position-authors` (kind 20) for TAG, FOLDER and CHILD_MARK (a folder mark), `head-authors` (kind 22) for HEAD,
    /// none (family 0) for every other purpose. Both lists have one entry per author's first statement at the position and the same yes-count.
    function _authorsList(bytes32 purpose) private view returns (bytes32 family, uint8 kind) {
        if (purpose == Purpose.TAG || purpose == Purpose.FOLDER || purpose == Purpose.CHILD_MARK) {
            return (F_POSITION_AUTHORS, 20);
        }
        if (purpose == Purpose.HEAD) return (F_HEAD_AUTHORS, 22);
    }

    /// The six first-statement lists (design §10.2 kinds 6, 7, 19, 20, 21, 22), appended only at an author's FIRST
    /// statement on a position (FIRST_BIND or FIRST_MASK). A binding's ordinal is allocated once and a head never
    /// returns to UNSET, so no later re-bind, mask, release or restore of the author's appends to them, and no author
    /// adds more than one entry per position to any of them. Readers take the state and the number from the head.
    ///   - `head-authors` (HEAD): key = the file's HEAD position; entry = this admission ordinal, for either sign:
    ///     everyone's versions of the file. `count` = the authors who ever made a HEAD statement on it; `live` = the
    ///     authors whose HEAD there is BOUND now, moved exactly as `position-authors`' (`_foldBind`). It is a family of
    ///     its own so that a later generation can stop keeping it (declare and fold it no more: its readers then answer
    ///     UNKNOWN). HEAD keeps none of the other five.
    ///   - `position-authors` (TAG, FOLDER, CHILD_MARK): key = the position; entry = this admission ordinal, for either sign.
    ///     Its head, read before the append, says whether the position is fresh (no author has stated anything
    ///     there). `count` = the authors who ever made a statement there; `live` = the authors whose head there is
    ///     BOUND now: a first yes raises it, a first no is appended UNCOUNTED, and `_foldBind` lowers it when a BOUND
    ///     head is masked or released and raises it on a restore (a counter, never an entry).
    ///   - `place` (TAG, FOLDER, CHILD_MARK): key = (purpose, subject); entry = this binding ordinal, when the position is fresh
    ///     (either sign) or the statement is a first yes. In order of filing, so a position may appear more than once
    ///     (readers remove duplicates by position); `count` = filings, `live` = distinct positions ever stated at the
    ///     place (an "about" count: raised only by the fresh append, so it includes positions nobody says yes to now).
    ///   - `role-places` (TAG; fresh positions with a nonzero role): key = (TAG, role); entry = this binding
    ///     ordinal. The role of a tag is the thing tagged, so every statement of either sign is reachable from its
    ///     thing (`role-places` → position → `position-authors`), a lone negative included.
    ///   - `scope-below` (TAG, topic lists kept): key = (author, TAG, ancestor) for every PROPER ancestor of the
    ///     subject (the subject itself is the exact scope list, family 10); entry = this binding ordinal.
    ///   - `place-below` (TAG, topic lists kept): key = (TAG, ancestor) per proper ancestor; entry = this binding
    ///     ordinal, under the rule of `place`, with the same `count` and `live`.
    /// A folder mark (CHILD_MARK) keeps the two lists a named entry keeps, under the same rules: everyone's marks at a
    /// place (`place`, key (CHILD_MARK, parent)) and everyone who marked or refused one child there
    /// (`position-authors`). It keeps no `role-places` list (the backlink list by target already lists the marks
    /// that name a child, and only its own parent can hold one) and no roll-up (a mark shows a child in its parent
    /// and nowhere above).
    /// A publication has one principal, who makes at most one first statement per position, and every earlier effect
    /// of the publication is flushed before this one folds, so the head read sees every earlier statement.
    function _firstStatementLists(Effect calldata e, Appends memory b) private {
        bytes32 purpose = e.purpose;
        bool yes = e.transitionKind == T_FIRST_BIND;
        uint64 entry = yes ? e.admission : e.admission | UNCOUNTED;
        if (purpose == Purpose.HEAD) {
            _add(b, F_HEAD_AUTHORS, _pk(0, 22, 0, e.position), entry);
            return;
        }
        bool tag = purpose == Purpose.TAG;
        if (!tag && purpose != Purpose.FOLDER && purpose != Purpose.CHILD_MARK) return;
        PostingKey authors = _pk(0, 20, 0, e.position);
        (uint64 filing, bool fresh) = _filing(authors, e.bindingOrdinal, yes);
        _add(b, F_POSITION_AUTHORS, authors, entry);
        // a filing: the position's first statement (counted: a new distinct position) or a later author's first yes
        if (filing != 0) _add(b, F_PLACE, _pk(purpose, 6, 0, e.subject), filing);
        if (fresh && tag && e.role != 0) {
            _add(b, F_ROLE_PLACES, _pk(purpose, 21, 0, e.role), e.bindingOrdinal);
        }
        // from history the roll-up lists are already filed (`_walkSome`)
        if (tag && TOPIC_T != 0 && !_fromHistory()) {
            _walk(e, b, filing, e.subject, type(uint256).max);
        }
    }

    /// Whether the statement is the position's first, and the entry it files at the place and below (0: none).
    function _filing(PostingKey authors, uint64 ordinal, bool yes)
        private
        view
        returns (uint64 filing, bool fresh)
    {
        (uint64 count,,,) = IPostingStore(POSTING).postingHead(authors);
        fresh = count == 0;
        if (fresh) filing = ordinal;
        else if (yes) filing = ordinal | UNCOUNTED;
    }

    /// Walks the proper ancestors of a tag's subject, from `next` up, at most `left` levels: a `topic/1` record's parent
    /// is its body word 0, a `topic-word/1` record is a root and ends the walk, anything else (an address-shaped home)
    /// has no ancestors. One batched ledger read per level (the record's Type word and its body word 0). There is no
    /// depth cap. Live, the whole walk is one call's work: it starts at the subject, which files nothing for itself, and
    /// `left` never runs out. From history (`_walkSome`) it starts at the subject's parent, or where the last build call
    /// stopped. Returns the levels not used and the next ancestor, 1 when there is none.
    /// The as-of rule (docs INDEX-BUILD §4.3): the walk reads what the live fold read at the statement's admission,
    /// whatever validator is installed. Live, that is free: the kernel applies a publication's leaves one at a time and
    /// calls the index after each, so the fold of this leaf sees records registered by earlier leaves and earlier
    /// publications and none registered later. From history the subject's own level is `_parentAsOf`, which judges it as
    /// of the statement. Ancestors need no check: the kernel's reference law (`LedgerIngress._resolveRefs`, `E_REF`)
    /// admits a `topic/1` record only after its parent (body word 0), and record cells and bodies are write-once, so
    /// every ancestor of a subject registered before the statement was registered before it too, and the path up from it
    /// is the same whenever it is read. So a walk that stops and goes on in a later call meets the same ancestors.
    /// `filing` is the `place-below` entry (the binding ordinal, tagged UNCOUNTED unless the position is fresh), or 0
    /// when the statement files nothing there (a later author's first no).
    function _walk(Effect calldata e, Appends memory b, uint64 filing, bytes32 next, uint256 left)
        private
        view
        returns (uint256, bytes32)
    {
        ILedgerHot hot = ILedgerHot(LEDGER);
        bytes32[] memory slots = new bytes32[](2);
        while (left != 0) {
            slots[0] = bytes32(Layout.recordsCellsSlot(next));
            slots[1] = bytes32(Layout.recordsBodyWordsSlot(next, 0));
            bytes32[] memory w = hot.extsloadBatch(slots);
            // a proper ancestor is a topic/1 or topic-word/1 record by the topic Type's reference law; anything else
            // (unreachable for a sound topic/1 record) files nothing and ends the walk, as a root word does
            if (next != e.subject && (w[0] == TOPIC_T || w[0] == WORD_T)) {
                _below(e, b, filing, next);
            }
            unchecked {
                --left; // the loop runs only while it is above 0
            }
            if (w[0] != TOPIC_T) return (left, bytes32(uint256(1)));
            next = w[1];
        }
        return (0, next);
    }

    /// The roll-up entries of one tag at one proper ancestor.
    function _below(Effect calldata e, Appends memory b, uint64 filing, bytes32 cur) private view {
        _add(
            b,
            F_SCOPE_BELOW,
            _pk(0, 19, 0, Keys.scopeBelow(e.principalId, Purpose.TAG, cur)),
            e.bindingOrdinal
        );
        if (filing != 0) _add(b, F_PLACE_BELOW, _pk(Purpose.TAG, 7, 0, cur), filing);
    }

    /// The history path's subject level: the subject's Type word, body word 0 and first admission (record cell word 1)
    /// in one batch; the subject's parent when the subject is a `topic/1` record first admitted strictly before the
    /// statement, else 0 (no proper ancestor to walk, as of the admission). Live the same reads see no later record;
    /// from history they see today's, so a subject registered later is no topic for this statement. No validator law is
    /// a source of facts here (`FilesFinalValidator` code 9 refuses such a tag live, but a build may fold history that
    /// was never judged under it).
    function _parentAsOf(ILedgerHot hot, Effect calldata e) private view returns (bytes32) {
        bytes32[] memory s = new bytes32[](3);
        s[0] = bytes32(Layout.recordsCellsSlot(e.subject));
        s[1] = bytes32(Layout.recordsBodyWordsSlot(e.subject, 0));
        s[2] = bytes32(uint256(s[0]) + 1);
        bytes32[] memory v = hot.extsloadBatch(s);
        (uint48 first,,,) = Layout.unpackRecordCellWord1(v[2]);
        if (first == 0 || first >= e.admission || v[0] != TOPIC_T) return 0;
        return v[1];
    }

    /// Whether this fold is from history (a build): the only entry point that folds history is
    /// `replayFold`, which only this contract can call (from `_replayOne`), and the live fold enters through
    /// `onAdmission`; so the call's own selector carries the flag, and the live path tests it only where a fold
    /// needs it (one comparison of `msg.sig`, in `_walk`), with nothing threaded through the other folds.
    function _fromHistory() internal pure returns (bool) {
        return msg.sig == this.replayFold.selector;
    }

    function _foldWithdraw(Effect calldata e) private {
        IPostingStore ps = IPostingStore(POSTING);
        ps.release(FamilyId.wrap(F_BY_TYPE), _pk(e.typeId, 1, 0, 0), 1);
        ps.release(FamilyId.wrap(F_BY_AUTHOR), _pk(0, 4, 0, e.withdrawnPrincipal), 1);
        PostingKey key = _pk(0, 12, 0, e.recordId);
        (uint64 count,,,) = ps.postingHead(key);
        // a withdrawn virtual first occurrence is materialized as a dead entry, so the list and the
        // ledger's occurrence count never drift and replay folds the same stream (review finding)
        if (count == 0) ps.append(FamilyId.wrap(F_BY_RECORD), key, e.withdrawnAdmission, 0);
        ps.release(FamilyId.wrap(F_BY_RECORD), key, 1);
    }

    /// Bisection over the scope list (strictly increasing binding ordinals).
    function _entryIndex(IBitmapStore bs, ScopeKey scope, uint64 bindingOrdinal)
        private
        view
        returns (uint64)
    {
        (uint64 count,,,,,) = bs.scopeHead(scope);
        uint64 lo;
        uint64 hi = count;
        while (lo < hi) {
            uint64 mid = (lo + hi) / 2;
            uint64 v = bs.scopeEntry(scope, mid);
            if (v == bindingOrdinal) return mid;
            if (v < bindingOrdinal) lo = mid + 1;
            else hi = mid;
        }
        revert E_ORDER(count, bindingOrdinal);
    }

    function _pk(bytes32 typeId, uint8 kind, uint8 ordinal, bytes32 value)
        private
        pure
        returns (PostingKey)
    {
        return PostingKey.wrap(Keys.posting(typeId, kind, ordinal, value));
    }

    // =============================================================================================
    // Readiness, replay, build, backfill (design §10.5, §10.6)
    // =============================================================================================

    /// Part of publication `n` from history: the leaves after the last one folded, at most `left` of them, decoded by
    /// the pinned decoder (STATICCALL), then folded by this contract calling its own `replayFold`, so the effects are
    /// in calldata as the live fold expects. The units left and the carried mask ride as one word after the ABI payload
    /// (the ABI decoder ignores trailing calldata), so they are chosen here, by this code, and never by a caller.
    /// Returns the units not used: 0 when the budget ran out, inside the publication or exactly at its end.
    function _replayOne(uint64 n, uint256 carried, uint256 left) private returns (uint256) {
        (bool ok, bytes memory ret) = DECODER.staticcall(
            abi.encodeCall(
                IIndexReplayDecoder.payload, (LEDGER, n, _gen().progress.partThrough, left)
            )
        );
        if (!ok) _bubble(ret);
        bytes memory encoded = abi.decode(ret, (bytes));
        (ok, ret) = address(this)
            .call(bytes.concat(this.replayFold.selector, encoded, bytes32(left << 8 | carried)));
        if (!ok) _bubble(ret);
        return abi.decode(ret, (uint256));
    }

    /// The fold from history: the decoder's payload, each leaf applied exactly as a live `onAdmission` would, by this
    /// contract calling itself (the stores see the generation as INITIAL_WRITER before attachment). The units left and
    /// the carried mask are NOT arguments: `_replayOne` appends them as one word after the ABI-encoded arguments, the
    /// ABI decoder ignores trailing calldata, and the word is read here as the last of `msg.data`. That is safe only
    /// because nothing but this contract can call this function (the first line), so it is always `_replayOne`'s own.
    function replayFold(
        uint64 publication,
        uint64 last,
        Effect[] calldata effects,
        bytes32[] calldata refs
    ) external returns (uint256) {
        if (msg.sender != address(this)) revert E_WRITER(msg.sender);
        uint256 word = uint256(bytes32(msg.data[msg.data.length - 32:]));
        return _foldSome(publication, last, effects, refs, word & 0xff, word >> 8);
    }

    /// The carried mask of this generation's stores (`CARRIED_POSTING`, `CARRIED_BITMAP`). A store is fresh for this
    /// generation when it names this generation as `INITIAL_WRITER` and no live write has attached it; every other
    /// store this generation names is carried (re-pinned: the live index folded its history). Virtual so that a
    /// later generation with more stores (docs INDEX-BUILD step 3) can add its own bits.
    function _carried() internal view virtual returns (uint256 mask) {
        if (!_isFresh(POSTING)) mask |= CARRIED_POSTING;
        if (!_isFresh(BITMAP)) mask |= CARRIED_BITMAP;
    }

    /// The mask with every store of this generation carried: nothing to walk.
    function _allCarried() internal pure virtual returns (uint256) {
        return CARRIED_POSTING | CARRIED_BITMAP;
    }

    /// Whether a store that names this generation as `INITIAL_WRITER` has been attached by a live write: it is
    /// neither fresh (a build may not write it) nor carried (the live index did not fold it for this generation).
    /// Only a live write attaches, so an attached store of this generation's own means some live index wrote it
    /// (kernel reason 13 refuses the same).
    function _spoiled() internal view virtual returns (bool) {
        return _isSpoiled(POSTING) || _isSpoiled(BITMAP);
    }

    /// The posting and bitmap stores answer the same two getters.
    function _isFresh(address store) internal view returns (bool) {
        return
            IPostingStore(store).initialWriter() == address(this)
                && !IPostingStore(store).attached();
    }

    function _isSpoiled(address store) internal view returns (bool) {
        return
            IPostingStore(store).initialWriter() == address(this) && IPostingStore(store).attached();
    }

    function _bubble(bytes memory ret) private pure {
        assembly ("memory-safe") {
            revert(add(ret, 32), mload(ret))
        }
    }

    function decoder() external view returns (address) {
        return DECODER;
    }

    /// @inheritdoc IRealmIndex
    /// @dev Docs INDEX-BUILD §3.2–3.5. Permissionless and idle-gated. Refused: once this generation is the live index
    ///      or has folded live (1); inside a publication, or while a build call of this generation is in flight (3);
    ///      when a store names this generation as INITIAL_WRITER but is attached (2); when the carried check fails (7);
    ///      with a fresh store and no decoder pinned (5); with a budget of 0 while a publication is pending (6).
    ///
    ///      With no fresh store (a re-pin) nothing is folded: the live index keeps every carried family in the very
    ///      store this generation names and folds every admission synchronously, so the frontier moves straight to
    ///      `counts()` and moves again on the next call after more publications; `maxUnits` bounds nothing.
    ///
    ///      With a fresh store (both fresh: the full rebuild; one fresh: a build that heals that store), the call
    ///      walks history in order from where the last call stopped, folds only the families of the fresh stores (the
    ///      carried mask; §4.3: no family's fold reads the other store), and stops after `maxUnits` units: one per
    ///      leaf and one per ancestor level of a tag's topic walk. It may stop inside a publication, between two
    ///      leaves or between two levels of one walk. The frontier it returns (`progress()`) moves only over whole
    ///      publications; inside one, `progress()` says `gapped`, the fresh stores' lists claim no range
    ///      (`IndexReads._coverage`) and the kernel refuses an activation (reason 8: both frontiers are behind). One
    ///      unit's work is bounded by protocol constants and never by history (§3.4), so any budget above 0 moves.
    function buildUnits(uint32 maxUnits) external returns (uint64 through) {
        Progress storage p = _gen().progress;
        ILedgerHot hot = ILedgerHot(LEDGER);
        if (p.liveStarted != 0 || hot.index() == address(this)) revert E_BUILD(1);
        (uint8 phase,,,) = hot.phase();
        if (phase != Phase.IDLE || p.replayStage == 4) revert E_BUILD(3);
        if (_spoiled()) revert E_BUILD(2);
        if (!IndexReads(READS).carriedCheck()) revert E_BUILD(7);
        (uint64 admissions,,, uint64 publications) = hot.counts();
        uint256 carried = _carried();
        if (carried == _allCarried()) {
            p.lastProcessed = uint48(admissions);
            p.lastPublication = uint48(publications);
            p.replayStage = 3; // CAUGHT_UP
            return admissions;
        }
        if (DECODER == address(0)) revert E_BUILD(5);
        uint64 n = p.lastPublication + 1;
        uint256 left = maxUnits;
        if (left == 0 && n <= publications) revert E_BUILD(6);
        p.replayStage = 4; // IN_FLIGHT
        while (left != 0 && n <= publications) {
            left = _replayOne(n, carried, left);
            n = p.lastPublication + 1;
        }
        p.replayStage = n > publications ? 3 : 2; // CAUGHT_UP : BUILDING
        return p.lastProcessed;
    }

    /// @inheritdoc IRealmIndex
    function backfill(bytes32, ScopeKey, uint64, uint16) external pure returns (uint64) {
        revert E_BACKFILL(0);
    }

    // =============================================================================================
    // Reads answered here (design §5.11); every other read is forwarded to READS
    // =============================================================================================

    function manifestHash() external view returns (bytes32) {
        return MANIFEST_HASH;
    }

    /// Read by the ingress on every publication's quote, so it is answered here (no forwarding hop on a write).
    /// The reply is the data contract's code after its STOP byte: exactly `abi.encode(work)` of the manifest this index
    /// hashed (`MANIFEST_HASH` folds the same `work`). Empty if the contract at `WORK` is not the one the constructor
    /// created, which the ingress refuses (`E_WORK_MODEL` 2). It never returns to Solidity.
    function workModel() external view returns (WorkModel memory) {
        address data = WORK;
        bytes32 codehash = WORK_CODEHASH;
        assembly {
            if iszero(eq(extcodehash(data), codehash)) { return(0, 0) }
            let size := sub(extcodesize(data), 1)
            extcodecopy(data, 0, 1, size)
            return(0, size)
        }
    }

    /// Read by the ingress per fresh record of a Type, so it is answered here.
    function digestSpecCount(bytes32 typeId) external view returns (uint256 n) {
        for (uint256 i; i < _specs.length; ++i) {
            if (_specs[i].typeId == typeId) ++n;
        }
    }

    /// Also the reads contract's source for coverage and readiness (it asks its caller).
    function progress()
        external
        view
        returns (uint64 lastProcessed, uint64 lastPublication, bool gapped)
    {
        Progress storage p = _gen().progress;
        return (p.lastProcessed, p.lastPublication, p.partThrough != 0);
    }

    /// The progress word with its live flag, for the reads contract's coverage (`IndexReads._coverage`): a generation
    /// that has folded live answers coverage with no carried check.
    function generationProgress()
        external
        view
        returns (uint64 lastProcessed, uint64 lastPublication, bool gapped, bool liveStarted)
    {
        Progress storage p = _gen().progress;
        return (p.lastProcessed, p.lastPublication, p.partThrough != 0, p.liveStarted != 0);
    }

    /// Read by final hooks during a publication (`FilesFinalValidator`), so it is answered here.
    function ledger() external view returns (address) {
        return LEDGER;
    }

    function postingStore() external view returns (address) {
        return POSTING;
    }

    function bitmapStore() external view returns (address) {
        return BITMAP;
    }

    function readsContract() external view returns (address, bytes32) {
        return (READS, READS_CODEHASH);
    }

    /// @inheritdoc IRealmIndex
    /// @dev Answered by READS (it encodes the unit and family tables), returned unchanged.
    function replayReadiness() external view returns (Readiness memory) {
        _forward();
    }

    /// Forwards the reads this contract does not answer (manifest, coverage, postings) to READS.
    fallback() external {
        _forward();
    }

    /// `STATICCALL`s READS with the calldata unchanged and returns or reverts with its returndata: no state can
    /// change through it, and an unknown selector reverts in READS. It never returns to Solidity, so it may use
    /// memory from offset 0.
    function _forward() private view {
        address reads = READS;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := staticcall(gas(), reads, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }
}
