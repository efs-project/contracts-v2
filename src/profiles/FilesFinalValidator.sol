// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {ActionKind, Place, Purpose} from "../interfaces/Actions.sol";
import {Effect} from "../interfaces/Index.sol";
import {IIndexHook} from "../interfaces/IIndexHook.sol";
import {IIndexReads} from "../interfaces/IIndexReads.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {Keys} from "../lib/Keys.sol";
import {FilesProfile, E_FILES_FINAL} from "./FilesProfile.sol";

/// @title FilesFinalValidator — generation 1's one index unit: the profile's final hook (design §10.7, §12.2, §12.5)
/// @notice §12.2: "`FilesFinalValidator` (gen 1, `purposeFilter = FOLDER`): for every FOLDER bind, a valid
///         `files-name/3` record whose id is `recordFromHash(nameType, role)` is admitted at or before the terminal
///         admission, the parent is a validated directory record, the target (`Effect.target`/`targetKind`) is a
///         file subject or directory record, no self-link; it reads only `recordHeader`/`subjectCreatedAt` on the
///         ledger and the effects (write-once facts)." §12.5 adds the HEAD law, homes, and the subjects of tags and
///         of the two relations between topics.
///         Pinned in the manifest as `Unit{foldHook: 0, finalHook: this, finalCodehash, familyIds: [],
///         purposeFilter: FOLDER, hotAbiId, identity: identity()}`. The index STATICCALLs `validate` with every
///         effect of the publication at the final phase (the unit's `purposeFilter` selects fold hooks only), so the
///         purposes are told apart here.
///
///         What a validator may refuse. An author can always mask or release a binding of theirs that already
///         exists, and no validator may refuse that. A validator may refuse an action that asserts something (any
///         BIND) and an action that creates a new position for its author (a first statement of either sign). So
///         every check below runs on a BIND-kind effect (FIRST_BIND, REBIND, RESTORE) or on a first statement
///         (transition FIRST_BIND or FIRST_MASK), and never on a mask or a release of an existing binding (a MASK or
///         RELEASE transition): those are admitted whatever they name.
///
///         The laws, by purpose:
///         - HEAD (every BIND): the target is a revision of this profile naming the bind's own subject: a
///           `files-root/1` record whose body word 0 is `e.subject` or a `files-child/1` record whose body word 1 is
///           `e.subject`, admitted at or before the terminal admission (the Type is checked before any body word is
///           read, and a zero file word never matches). So a HEAD never points at a subject, a record of another Type or another file's revision,
///           and a HEAD whose subject is a folder's record id is always refused (no revision can name one: a root
///           names a created subject and a child inherits its parent's file). An ADDRESS target is refused first.
///           The readers still check the HEAD law themselves (defence in depth, and for Realms without this unit).
///           On a first "not this" (FIRST_MASK, which carries no target) the subject must be a file: a subject
///           created strictly before the statement (`subjectCreatedAt(subject) != 0` and below its admission), else
///           code 16, as code 15 does for TAG. Every subject a HEAD BIND can pass code 8 on already is one (a root
///           names a created subject and a child inherits its parent's file), so this never stops anyone saying "not
///           this" about something that can have a version. A mask or release of an existing HEAD is never judged.
///         - FOLDER: on every BIND the name, parent and target laws of §12.2 above; on a first mask (FIRST_MASK)
///           the name and parent laws only (a mask has no target), so a first "not this" can only be said about an
///           entry that could exist: a real name under a directory, a shared path or a home. A mask or release of
///           an existing binding is never judged, so anyone can still hide another author's real entry. The parent
///           is THE ROOT (`Place.ROOT`, "/": a constant, no record), a directory record, a SHARED PATH (below), or
///           a HOME: an address-shaped word
///           (top 96 bits zero), the left-padded address `bytes32(uint256(uint160(addr)))`, which equals
///           `Keys.principal(addr)` for a key account. Nothing about the address is checked (no code, balance or
///           history needed; a precompile 0x1..0xff is an ordinary unowned home). The zero address is never a home:
///           the kernel's shape law refuses a zero subject on every bind kind before this hook runs. A record id
///           and a minted subject id are keccak-256 outputs (`Keys.record*`, `Keys.subject`), so producing one that
///           is address-shaped (12 leading zero bytes) takes about 2^96 hash evaluations: a home cannot be confused
///           with a record. A SHARED PATH is a topic: a `topic/1` or `topic-word/1` record first admitted STRICTLY
///           BEFORE the statement's own admission, the law a tag's topic obeys (code 9). `/library/test.txt` is
///           the entry (FOLDER, the id of `/library`, keccak("test.txt")) → the file. An earlier action of the
///           same publication counts, so a file at a new path registers the path, then the entry, in one
///           publication. Strictly before (and not "by the terminal admission", as for a directory record): one
///           registration law for every statement placed at a topic, and the only one under which a list that walks
///           a topic's ancestors at the statement's own admission (as the tag lists do) could ever be kept for
///           named entries. Nothing is checked about who registered the topic or who else has entries there: a
///           shared path belongs to no one, and each author's entries at it are that author's own. A record of any
///           other Type is no place (code 2).
///         - TAG: position (topic, role = thing) → the thing. On a first statement (either sign) the subject is a
///           home or a registered topic: a `topic/1` or `topic-word/1` record first admitted STRICTLY BEFORE the
///           statement's own admission (`first != 0 && first < e.admission`). A topic registered later in the same
///           publication is refused: the index walks a topic's ancestors at the tag's own admission, so accepting
///           it would silently drop the tag's list entries. An earlier action of the same publication counts. A
///           withdrawal by a topic's first registrant lowers an occurrence count and keeps `firstAdmission`, so a
///           withdrawn registration still registers the topic. On every BIND (first bind, re-bind, restore) the
///           target equals the role: the role is what names the thing for both signs (an UNBIND carries no
///           target), the tag lists and the `Bound` filter find statements about a thing by role, and "what points
///           at this" uses the target, so a tag whose role and target differed would be about one thing by one read
///           and another by the other. The Type of the thing is not judged: any record or subject of any Type, or
///           an address (target kind 3, with the left-padded address as the role), may be the thing tagged. On a
///           first mask (FIRST_MASK, which carries no target) the role must name something that exists: nonzero, and
///           a record first admitted strictly before the statement, a subject created strictly before it, or an
///           address-shaped word (code 15; a first bind has the same through "target equals role" and the kernel's
///           target check). Code 9 runs first.
///         - SAME and BROADER: position (topic, role = other topic) → the other topic. On a first statement the
///           subject and the role are each a topic registered strictly before the statement, and differ. On every
///           BIND the target equals the role. Reading rule (design §12.5): `same` between two word pages is the
///           word-level synonym (it applies to every path that uses either word, and makes the two root places the
///           same); `same` between two path records joins those two places only; `same` between a word page and a
///           path record joins that root place and that one path and has no word-level effect. Cycles (in `same`
///           and in `broader`) cannot be prevented at admission and need not be: readers bound their hops.
///         - CHILD_MARK (a folder mark, docs/design/folder-marks.md): position (parent place, role = child place) →
///           the child place. On a first statement (either sign) the parent is the root or a topic registered
///           strictly before the statement (code 17), and the role is the parent's own child, registered strictly
///           before the statement: at the root a `topic-word/1` record, elsewhere a `topic/1` record whose body
///           word 0 (its parent) is the subject (code 18). So a mark can only ever say "this child shows in its own
///           parent": a mark that names a place somewhere else, a file, a home or anything unregistered is refused,
///           and a first "not this" can only be said about a real child. On every BIND the target equals the role
///           and is a record (code 19): a mark's yes always names a record, at a position older than the laws too. The number is not judged: bit 0 is the pin and the other bits are reserved,
///           written zero by convention only, so a later meaning needs no new law. A home has no marks: its
///           folders are named entries.
///         - PROPERTY and every other purpose: not judged (any subject, the root included; the value may be a
///           record, a file subject or an address).
///
///         The terminal admission is the last effect's; every fact read is write-once (a record header's Type and
///         first admission, a record's body words, a subject's creation admission), so replay re-validation agrees
///         with the live verdict.
/// @dev No caller pin: anyone may call; only the index's call matters. The ledger is the calling index's
///      `IIndexReads.ledger()` (an immutable of the generation), so one validator serves every Realm whose Types
///      are this profile's. The six Type ids are constructor STATE, not immutables (the profile immutables gate
///      keeps `immutableReferences` empty): the runtime has no `SSTORE`, the instance is CREATE2(factory, 0,
///      initcode ‖ ids) and the manifest pins its address and codehash, so the configuration is fixed by the
///      manifest hash. Each pair of ids is loaded (two cold `SLOAD`s) the first time a publication needs it.
///      Refusal codes (`E_FILES_FINAL(code, leaf)`):
///       1 FOLDER: no `files-name/3` record for the role at or before the terminal admission;
///       2 FOLDER: the parent is neither the root, nor a directory record admitted by then, nor a topic registered
///         strictly before the statement, nor an address-shaped home;
///       3 FOLDER: self-link (target == parent);
///       4 FOLDER: a subject target not created by then;
///       5 FOLDER: a record target that is not a directory record admitted by then;
///       6 FOLDER: any other target kind (an ADDRESS target among them: a folder entry cannot name an address);
///       7 HEAD: an ADDRESS target (it would confirm and never be readable);
///       8 HEAD: the target is not a `files-root/1` or `files-child/1` record naming the bind's subject;
///       9 TAG first statement: the subject is neither a home nor a topic registered strictly before it;
///      10 SAME/BROADER first statement: the subject is not a topic registered strictly before it;
///      11 SAME/BROADER first statement: the role is not a topic registered strictly before it;
///      12 SAME/BROADER first statement: the subject and the role are the same topic;
///      13 SAME/BROADER BIND: the target is not the role;
///      14 TAG BIND (first bind, re-bind or restore): the target is not the role;
///      15 TAG first mask: the role is zero, or neither a record first admitted nor a subject created strictly before
///         it, nor address-shaped.
///      16 HEAD first mask: the subject is not a subject created strictly before it.
///      17 CHILD_MARK first statement: the parent is neither the root nor a topic registered strictly before it;
///      18 CHILD_MARK first statement: the role is not the parent's child registered strictly before it (at the root
///         a `topic-word/1` record; elsewhere a `topic/1` record whose parent word is the subject);
///      19 CHILD_MARK BIND (first bind, re-bind or restore): the target is not the role, or is not a record.
///      Codes 1 and 2 also apply to a FOLDER first mask.
contract FilesFinalValidator is IIndexHook {
    /// The exact Type ids of the profile (constructor state, never rewritten).
    bytes32 public nameTypeId;
    bytes32 public directoryTypeId;
    bytes32 public rootTypeId;
    bytes32 public childTypeId;
    bytes32 public topicTypeId;
    bytes32 public topicWordTypeId;

    uint8 private constant T_FIRST_BIND = 1;
    uint8 private constant T_FIRST_MASK = 6;

    /// The ledger and the Type ids one `validate` call has loaded (zero until first needed).
    struct Loaded {
        ILedgerHot hot;
        bytes32 name;
        bytes32 directory;
        bytes32 root;
        bytes32 child;
        bytes32 topic;
        bytes32 word;
    }

    constructor(
        bytes32 nameTypeId_,
        bytes32 directoryTypeId_,
        bytes32 rootTypeId_,
        bytes32 childTypeId_,
        bytes32 topicTypeId_,
        bytes32 topicWordTypeId_
    ) {
        nameTypeId = nameTypeId_;
        directoryTypeId = directoryTypeId_;
        rootTypeId = rootTypeId_;
        childTypeId = childTypeId_;
        topicTypeId = topicTypeId_;
        topicWordTypeId = topicWordTypeId_;
    }

    /// The manifest `Unit.identity` of this validator: its unit name and the six Type ids it enforces, in
    /// constructor order.
    function identity() external view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("efs/unit/files-final/2"),
                nameTypeId,
                directoryTypeId,
                rootTypeId,
                childTypeId,
                topicTypeId,
                topicWordTypeId
            )
        );
    }

    /// @inheritdoc IIndexHook
    /// @dev No fold hook in generation 1 (`Unit.foldHook == 0`); acknowledges so a misconfigured unit still folds.
    function fold(Effect calldata, bytes32[] calldata, uint64) external pure returns (bytes4) {
        return IIndexHook.fold.selector;
    }

    /// @inheritdoc IIndexHook
    function validate(uint64, Effect[] calldata effects, bytes32[] calldata)
        external
        view
        returns (bytes4)
    {
        uint256 n = effects.length;
        if (n == 0) return IIndexHook.validate.selector;
        uint64 terminal = effects[n - 1].admission;
        Loaded memory l;
        for (uint256 i; i < n; ++i) {
            Effect calldata e = effects[i];
            bytes32 purpose = e.purpose;
            if (purpose == Purpose.TAG) {
                if (
                    _first(e) && uint256(e.subject) >> 160 != 0
                        && !_topic(l, e.subject, e.admission)
                ) {
                    revert E_FILES_FINAL(9, e.leaf);
                }
                if (e.kind == ActionKind.BIND && e.target != e.role) {
                    revert E_FILES_FINAL(14, e.leaf);
                }
                if (e.transitionKind == T_FIRST_MASK && !_thing(l, e.role, e.admission)) {
                    revert E_FILES_FINAL(15, e.leaf);
                }
            } else if (purpose == Purpose.SAME || purpose == Purpose.BROADER) {
                _relation(l, e);
            } else if (purpose == Purpose.FOLDER) {
                if (e.kind == ActionKind.BIND) {
                    _folderPlace(l, e, terminal);
                    _folderTarget(l, e, terminal);
                } else if (e.transitionKind == T_FIRST_MASK) {
                    _folderPlace(l, e, terminal);
                }
            } else if (purpose == Purpose.HEAD) {
                if (e.kind == ActionKind.BIND) {
                    _head(l, e, terminal);
                } else if (e.transitionKind == T_FIRST_MASK && !_file(l, e.subject, e.admission)) {
                    revert E_FILES_FINAL(16, e.leaf);
                }
            } else if (purpose == Purpose.CHILD_MARK) {
                _mark(l, e);
            }
        }
        return IIndexHook.validate.selector;
    }

    /// A first statement: FIRST_BIND or FIRST_MASK (a new position for its author, of either sign).
    function _first(Effect calldata e) private pure returns (bool) {
        uint8 tk = e.transitionKind;
        return tk == T_FIRST_BIND || tk == T_FIRST_MASK;
    }

    /// SAME / BROADER: (topic, role = other topic) → the other topic.
    function _relation(Loaded memory l, Effect calldata e) private view {
        if (_first(e)) {
            if (!_topic(l, e.subject, e.admission)) revert E_FILES_FINAL(10, e.leaf);
            if (!_topic(l, e.role, e.admission)) revert E_FILES_FINAL(11, e.leaf);
            if (e.subject == e.role) revert E_FILES_FINAL(12, e.leaf);
        }
        if (e.kind == ActionKind.BIND && e.target != e.role) revert E_FILES_FINAL(13, e.leaf);
    }

    /// CHILD_MARK: (parent place, role = child place) → the child place. The parent and the child are judged on a
    /// first statement of either sign, the target on every BIND; the number never.
    function _mark(Loaded memory l, Effect calldata e) private view {
        if (_first(e)) {
            bytes32 parent = e.subject;
            bool root = parent == Place.ROOT;
            // `_topic` loads the two topic Type ids; at the root they are loaded here
            if (root) {
                if (l.topic == 0) {
                    l.topic = topicTypeId;
                    l.word = topicWordTypeId;
                }
            } else if (!_topic(l, parent, e.admission)) {
                revert E_FILES_FINAL(17, e.leaf);
            }
            // the child: a top-level place under the root; elsewhere the path record whose parent word is the parent
            // (`bodyWord` answers zero for a missing record, and a parent is never zero)
            bytes32 child = e.role;
            ILedgerHot hot = _hot(l);
            (bytes32 t, uint64 first,,,) = hot.recordHeader(child);
            if (
                first == 0 || first >= e.admission
                    || (root ? t != l.word : t != l.topic || hot.bodyWord(child, 0) != parent)
            ) {
                revert E_FILES_FINAL(18, e.leaf);
            }
        }
        // every BIND: the target is the role, and it is a record. The kernel derives the kind from what the 32
        // bytes are (a record, else a created subject, else an address-shaped word), so under laws 17 and 18 it is
        // always a record; the check matters at a position older than the laws, whose role may be anything
        if (
            e.kind == ActionKind.BIND
                && (e.target != e.role || e.targetKind != FilesProfile.TARGET_RECORD)
        ) {
            revert E_FILES_FINAL(19, e.leaf);
        }
    }

    /// HEAD: the target is a revision record naming the bind's own subject. The Type is checked first (exactly
    /// `files-root/1` or `files-child/1`, first admitted at or before the terminal admission); only then is the file
    /// word read (word 0 of a root, word 1 of a child). `bodyWord` answers zero for a missing record and for a word
    /// beyond the body, so a zero file word is a mismatch whatever the subject.
    function _head(Loaded memory l, Effect calldata e, uint64 terminal) private view {
        if (e.targetKind == FilesProfile.TARGET_ADDRESS) revert E_FILES_FINAL(7, e.leaf);
        if (e.targetKind == FilesProfile.TARGET_RECORD) {
            ILedgerHot hot = _hot(l);
            if (l.root == 0) {
                l.root = rootTypeId;
                l.child = childTypeId;
            }
            bytes32 target = e.target;
            (bytes32 t, uint64 first,,,) = hot.recordHeader(target);
            if (first != 0 && first <= terminal && (t == l.root || t == l.child)) {
                // files-root/1: abi.encode(fileSubject, form) ‖ rest; files-child/1: abi.encode(parent, fileSubject,
                // form) ‖ rest
                bytes32 fileWord = hot.bodyWord(target, t == l.root ? 0 : 1);
                if (fileWord != 0 && fileWord == e.subject) return;
            }
        }
        revert E_FILES_FINAL(8, e.leaf);
    }

    /// A TAG first "not this" names something that exists: a nonzero role that is a record first admitted strictly
    /// before the statement, a subject created strictly before it, or an address-shaped word (top 96 bits zero).
    function _thing(Loaded memory l, bytes32 role, uint64 admission) private view returns (bool) {
        if (role == 0) return false;
        if (uint256(role) >> 160 == 0) return true;
        ILedgerHot hot = _hot(l);
        (, uint64 first,,,) = hot.recordHeader(role);
        if (first != 0 && first < admission) return true;
        uint64 created = hot.subjectCreatedAt(role);
        return created != 0 && created < admission;
    }

    /// A HEAD first "not this" names a file: a subject created strictly before the statement.
    function _file(Loaded memory l, bytes32 subject, uint64 admission) private view returns (bool) {
        uint64 created = _hot(l).subjectCreatedAt(subject);
        return created != 0 && created < admission;
    }

    /// FOLDER, on every BIND and on a first mask: the name and parent laws of §12.2, with a home or a shared path (a
    /// registered topic) as a valid parent.
    function _folderPlace(Loaded memory l, Effect calldata e, uint64 terminal) private view {
        ILedgerHot hot = _hot(l);
        if (l.name == 0) {
            l.name = nameTypeId;
            l.directory = directoryTypeId;
        }
        // the name: a files-name/3 record whose body hash is the role
        if (!_record(hot, Keys.recordFromHash(l.name, e.role), l.name, terminal)) {
            revert E_FILES_FINAL(1, e.leaf);
        }
        // the parent: the root (a constant, nothing to read), a home (an address-shaped word), a directory record,
        // or a shared path (a topic/1 or topic-word/1 record registered strictly before this statement, the TAG
        // law of code 9)
        if (uint256(e.subject) >> 160 != 0 && e.subject != Place.ROOT) {
            (bytes32 t, uint64 first,,,) = hot.recordHeader(e.subject);
            if (t == l.directory) {
                if (first == 0 || first > terminal) revert E_FILES_FINAL(2, e.leaf);
            } else {
                if (l.topic == 0) {
                    l.topic = topicTypeId;
                    l.word = topicWordTypeId;
                }
                if ((t != l.topic && t != l.word) || first == 0 || first >= e.admission) {
                    revert E_FILES_FINAL(2, e.leaf);
                }
            }
        }
    }

    /// FOLDER, on every BIND: the target laws of §12.2.
    function _folderTarget(Loaded memory l, Effect calldata e, uint64 terminal) private view {
        ILedgerHot hot = _hot(l);
        // the target: a file subject or another directory record, never the parent itself
        bytes32 target = e.target;
        if (target == e.subject) revert E_FILES_FINAL(3, e.leaf);
        if (e.targetKind == FilesProfile.TARGET_SUBJECT) {
            uint64 created = hot.subjectCreatedAt(target);
            if (created == 0 || created > terminal) revert E_FILES_FINAL(4, e.leaf);
        } else if (e.targetKind == FilesProfile.TARGET_RECORD) {
            if (!_record(hot, target, l.directory, terminal)) revert E_FILES_FINAL(5, e.leaf);
        } else {
            revert E_FILES_FINAL(6, e.leaf);
        }
    }

    /// A `topic/1` or `topic-word/1` record first admitted strictly before `admission`.
    function _topic(Loaded memory l, bytes32 id, uint64 admission) private view returns (bool) {
        ILedgerHot hot = _hot(l);
        if (l.topic == 0) {
            l.topic = topicTypeId;
            l.word = topicWordTypeId;
        }
        (bytes32 t, uint64 first,,,) = hot.recordHeader(id);
        return (t == l.topic || t == l.word) && first != 0 && first < admission;
    }

    function _hot(Loaded memory l) private view returns (ILedgerHot hot) {
        hot = l.hot;
        if (address(hot) == address(0)) {
            hot = ILedgerHot(IIndexReads(msg.sender).ledger());
            l.hot = hot;
        }
    }

    function _record(ILedgerHot hot, bytes32 recordId, bytes32 typeId, uint64 terminal)
        private
        view
        returns (bool)
    {
        (bytes32 t, uint64 first,,,) = hot.recordHeader(recordId);
        return t == typeId && first != 0 && first <= terminal;
    }
}
