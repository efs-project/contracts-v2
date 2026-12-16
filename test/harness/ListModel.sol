// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {
    Action,
    ActionKind,
    FamilyId,
    PostingKey,
    Purpose,
    ScopeKey
} from "../../src/interfaces/Actions.sol";
import {IPostingStore} from "../../src/interfaces/IPostingStore.sol";
import {IBitmapStore} from "../../src/interfaces/IBitmapStore.sol";

/// @notice A second account of what every index list must hold, written from the family table (design §10.2) and from
///         the actions that were SENT, so it shares nothing with the code it checks: no effect, no admission row, no
///         decoder, no index, no head of the ledger. It keeps a journal of every admitted action (`_journal`), and
///         `_evaluate` derives from it the entries of every list. A list's live count is never moved step by step as the
///         fold moves it: it is counted at the end from the state the journal ends in (which occurrences are withdrawn,
///         which heads are bound, and to what). Only the key derivation (`Keys`) is shared; its vectors are checked
///         elsewhere.
///
///         `_assertModel` compares both stores head by head, entry by entry and live bit by live bit.
///         `_assertOnlyListed` compares the other way round: every slot a build wrote belongs to a list the model has.
abstract contract ListModel is Test {
    struct Act {
        bytes32 who;
        uint8 kind;
        bytes32 typeId;
        bytes32 record;
        bytes body;
        bytes32 purpose;
        bytes32 subject;
        bytes32 role;
        bytes32 target;
    }

    /// How one Type's records are listed: the references its body leads with and the word its digest is in (0: none).
    struct Shape {
        uint8 refs;
        uint8 digestWord;
    }

    uint8 private constant BOUND = 1;
    uint8 private constant MASKED = 2;
    uint8 private constant RELEASED = 3;

    Act[] internal journal; // admission n is journal[n - 1]
    mapping(bytes32 typeId => Shape) internal shapes;
    bytes32 internal modelTopic;
    bytes32 internal modelWord;

    /// Everything one evaluation derives, under its own number so that a later one starts empty.
    struct Run {
        bytes32[] lists;
        mapping(bytes32 list => uint64[]) entries;
        mapping(bytes32 list => uint64) live;
        bytes32[] scopes;
        mapping(bytes32 scope => uint64[]) ordinals;
        mapping(bytes32 scope => bytes32[]) bindings;
        mapping(bytes32 scope => uint64) lastMutation;
        mapping(bytes32 record => uint64) first;
        mapping(bytes32 record => bytes32) typeOf;
        mapping(bytes32 record => bytes32) word0;
        mapping(bytes32 record => uint64[]) occurrences;
        bytes32[] records;
        mapping(uint64 admission => bool) withdrawn;
        bool anyWithdrawn;
        mapping(bytes32 binding => uint64) ordinalOf;
        mapping(bytes32 binding => uint8) state;
        mapping(bytes32 binding => bytes32) boundTo;
        bytes32[] allBindings;
        mapping(bytes32 binding => bytes32) purposeOf;
        mapping(bytes32 binding => bytes32) positionOf;
        mapping(bytes32 position => bool) stated;
        mapping(uint256 slot => bool) slots;
        uint64 nextOrdinal;
    }

    mapping(uint256 => Run) private runs;
    uint256 internal run;

    function _journal(bytes32 who, Action[] memory a, bytes[] memory b) internal {
        for (uint256 i; i < a.length; ++i) {
            Act storage x = journal.push();
            x.who = who;
            x.kind = a[i].kind;
            x.purpose = a[i].purpose;
            x.subject = a[i].subject;
            x.role = a[i].role;
            x.target = a[i].target;
            if (a[i].kind == ActionKind.PUBLISH) {
                x.typeId = a[i].typeId;
                x.record = Keys.recordFromHash(a[i].typeId, a[i].bodyHashOrRecordId);
                x.body = b[i];
            } else if (a[i].kind == ActionKind.REUSE) {
                x.record = a[i].bodyHashOrRecordId;
            }
        }
    }

    // ---- the definitions ----------------------------------------------------------------------------------------

    function _put(Run storage m, bytes32 list, uint64 entry) private {
        if (m.entries[list].length == 0) m.lists.push(list);
        m.entries[list].push(entry);
    }

    /// A list whose entries never leave it: each counts.
    function _keep(Run storage m, bytes32 list, uint64 entry) private {
        _put(m, list, entry);
        ++m.live[list];
    }

    function _evaluate() internal returns (Run storage m) {
        m = runs[++run];
        for (uint256 i; i < journal.length; ++i) {
            uint8 kind = journal[i].kind;
            uint64 admission = uint64(i + 1);
            if (kind == ActionKind.PUBLISH || kind == ActionKind.REUSE) {
                _record(m, i, admission);
            } else if (kind == ActionKind.WITHDRAW) {
                m.withdrawn[uint64(uint256(journal[i].target))] = true;
            } else if (kind != ActionKind.CREATE) {
                _statement(m, i, admission);
            }
        }
        _occurrencesNow(m);
        _headsNow(m);
    }

    /// Families 1, 4 (every occurrence) and 11, 13, 15 (the record's first occurrence only).
    function _record(Run storage m, uint256 i, uint64 admission) private {
        Act storage x = journal[i];
        bytes32 rec = x.record;
        if (m.first[rec] == 0) {
            m.first[rec] = admission;
            m.records.push(rec);
            m.typeOf[rec] = x.typeId;
            Shape memory s = shapes[x.typeId];
            m.word0[rec] = _word(x.body, 0);
            _keep(m, Keys.uniqueByTypeList(x.typeId), admission);
            for (uint8 j; j < s.refs; ++j) {
                _keep(m, Keys.referenceList(x.typeId, j, _word(x.body, j)), admission);
            }
            if (s.digestWord != 0) {
                bytes32 list = Keys.digestList(bytes32(uint256(1)), _word(x.body, s.digestWord));
                _keep(m, list, admission);
            }
        }
        _put(m, Keys.byTypeList(m.typeOf[rec]), admission);
        _put(m, Keys.byAuthorList(x.who), admission);
        m.occurrences[rec].push(admission);
    }

    function _word(bytes memory body, uint256 index) private pure returns (bytes32 w) {
        if (body.length < 32 * (index + 1)) return 0;
        assembly ("memory-safe") {
            w := mload(add(add(body, 32), mul(32, index)))
        }
    }

    /// Families 5, 8 and every list of an author's FIRST statement at a position: 10, 16, and by purpose 6, 7, 19, 20,
    /// 21, 22.
    function _statement(Run storage m, uint256 i, uint64 admission) private {
        Act storage x = journal[i];
        bytes32 position = Keys.position(x.purpose, x.subject, x.role);
        bytes32 binding = Keys.binding(x.who, position);
        bytes32 scope = Keys.scope(x.who, x.purpose, x.subject);
        bool yes = x.kind == ActionKind.BIND;
        _keep(m, Keys.historyList(binding), admission);
        if (m.ordinalOf[binding] == 0) {
            uint64 ordinal = ++m.nextOrdinal;
            m.ordinalOf[binding] = ordinal;
            m.purposeOf[binding] = x.purpose;
            m.positionOf[binding] = position;
            m.allBindings.push(binding);
            if (m.ordinals[scope].length == 0) m.scopes.push(scope);
            m.ordinals[scope].push(ordinal);
            m.bindings[scope].push(binding);
            _keep(m, Keys.posting(0, 16, 0, Keys.roleScope(x.who, x.purpose, x.role)), ordinal);
            _firstStatement(m, x, position, ordinal, admission, yes);
            m.stated[position] = true;
        }
        m.lastMutation[scope] = admission;
        if (yes) {
            // an assertion that keeps the asserted target adds nothing
            if (m.state[binding] != BOUND || m.boundTo[binding] != x.target) {
                _put(m, Keys.backlinkList(x.purpose, x.target), admission);
            }
            m.state[binding] = BOUND;
            m.boundTo[binding] = x.target;
        } else {
            m.state[binding] = x.kind == ActionKind.RELEASE ? RELEASED : MASKED;
        }
    }

    function _firstStatement(
        Run storage m,
        Act storage x,
        bytes32 position,
        uint64 ordinal,
        uint64 admission,
        bool yes
    ) private {
        if (x.purpose == Purpose.HEAD) {
            _put(m, Keys.headAuthorsList(position), admission);
        }
        bool tag = x.purpose == Purpose.TAG;
        if (!tag && x.purpose != Purpose.FOLDER && x.purpose != Purpose.CHILD_MARK) return;
        _put(m, Keys.positionAuthorsList(position), admission);
        bool fresh = !m.stated[position];
        bool files = fresh || yes;
        if (files) {
            bytes32 list = Keys.placeList(x.purpose, x.subject);
            _put(m, list, ordinal);
            if (fresh) ++m.live[list];
        }
        if (!tag) return;
        if (fresh && x.role != 0) _keep(m, Keys.rolePlacesList(x.purpose, x.role), ordinal);
        // every proper ancestor of the topic, if the subject was a topic when the statement was admitted
        bytes32 topic = x.subject;
        if (m.first[topic] == 0 || m.first[topic] >= admission) return;
        while (m.typeOf[topic] == modelTopic) {
            topic = m.word0[topic];
            _keep(m, Keys.scopeBelowList(x.who, x.purpose, topic), ordinal);
            if (files) {
                bytes32 list = Keys.placeBelowList(x.purpose, topic);
                _put(m, list, ordinal);
                if (fresh) ++m.live[list];
            }
        }
    }

    /// The occurrences not withdrawn at the end; and family 12, which exists only once a record has a second occurrence
    /// or a withdrawn one.
    function _occurrencesNow(Run storage m) private {
        for (uint256 i; i < journal.length; ++i) {
            uint8 kind = journal[i].kind;
            if (kind != ActionKind.PUBLISH && kind != ActionKind.REUSE) continue;
            if (m.withdrawn[uint64(i + 1)]) continue;
            ++m.live[Keys.byTypeList(m.typeOf[journal[i].record])];
            ++m.live[Keys.byAuthorList(journal[i].who)];
        }
        for (uint256 i; i < m.records.length; ++i) {
            uint64[] storage all = m.occurrences[m.records[i]];
            uint64 live;
            for (uint256 j; j < all.length; ++j) {
                if (!m.withdrawn[all[j]]) ++live;
            }
            if (all.length == 1 && live == 1) continue;
            bytes32 list = Keys.byRecordList(m.records[i]);
            for (uint256 j; j < all.length; ++j) {
                _put(m, list, all[j]);
            }
            m.live[list] = live;
        }
    }

    /// The heads bound at the end: family 5 by target, families 20 and 22 by position.
    function _headsNow(Run storage m) private {
        for (uint256 i; i < m.allBindings.length; ++i) {
            bytes32 binding = m.allBindings[i];
            if (m.state[binding] != BOUND) continue;
            bytes32 purpose = m.purposeOf[binding];
            ++m.live[Keys.backlinkList(purpose, m.boundTo[binding])];
            if (purpose == Purpose.HEAD) {
                ++m.live[Keys.headAuthorsList(m.positionOf[binding])];
            } else if (
                purpose == Purpose.TAG || purpose == Purpose.FOLDER || purpose == Purpose.CHILD_MARK
            ) {
                ++m.live[Keys.positionAuthorsList(m.positionOf[binding])];
            }
        }
    }

    // ---- the comparisons ----------------------------------------------------------------------------------------

    /// Every list of the last evaluation, compared with both stores. Returns the lists and entries compared.
    function _assertModel(IPostingStore ps, IBitmapStore bs, string memory what)
        internal
        view
        returns (uint256 lists, uint256 entries)
    {
        Run storage m = runs[run];
        for (uint256 i; i < m.lists.length; ++i) {
            bytes32 list = m.lists[i];
            uint64[] memory want = m.entries[list];
            string memory name = string.concat(what, ": list ", vm.toString(i));
            (uint64 count, uint64 live, uint64 last, uint16 flags) =
                ps.postingHead(PostingKey.wrap(list));
            assertEq(count, want.length, string.concat(name, " count"));
            assertEq(live, m.live[list], string.concat(name, " live"));
            assertEq(last, want[want.length - 1], string.concat(name, " last"));
            assertEq(flags, 0, string.concat(name, " flags"));
            assertEq(
                abi.encode(ps.postingSlice(PostingKey.wrap(list), 0, uint16(want.length))),
                abi.encode(want),
                string.concat(name, " entries")
            );
            entries += want.length;
        }
        lists = m.lists.length;
        FamilyId liveScope = FamilyId.wrap(Keys.familyId("live-scope"));
        for (uint256 i; i < m.scopes.length; ++i) {
            bytes32 scope = m.scopes[i];
            uint64[] memory want = m.ordinals[scope];
            string memory name = string.concat(what, ": scope ", vm.toString(i));
            uint256 bound;
            uint256[] memory bits = new uint256[](want.length / 256 + 1);
            for (uint256 j; j < want.length; ++j) {
                if (m.state[m.bindings[scope][j]] != BOUND) continue;
                ++bound;
                bits[j / 256] |= 1 << (j % 256);
            }
            (uint64 count, uint64 live, uint64 mutation,,, uint64 entry0) =
                bs.scopeHead(ScopeKey.wrap(scope));
            assertEq(
                abi.encode(count, live, mutation, entry0),
                abi.encode(want.length, bound, m.lastMutation[scope], want[0]),
                string.concat(name, " head")
            );
            assertEq(
                abi.encode(bs.scopeSlice(ScopeKey.wrap(scope), 0, uint16(want.length))),
                abi.encode(want),
                string.concat(name, " entries")
            );
            assertEq(
                abi.encode(bs.liveWords(ScopeKey.wrap(scope), liveScope, 0, uint16(bits.length))),
                abi.encode(bits),
                string.concat(name, " live bits")
            );
            entries += want.length;
        }
        lists += m.scopes.length;
    }

    /// Every slot of `written` (the slots a build wrote in one store, `vm.accesses`) belongs to a list of the last
    /// evaluation; `other` slots at most are the store's own bookkeeping (its writer ranges).
    function _assertOnlyListed(bytes32[] memory written, uint256 other, string memory what)
        internal
    {
        Run storage m = runs[run];
        for (uint256 i; i < m.lists.length; ++i) {
            m.slots[Layout.postingHeadsSlot(m.lists[i])] = true;
            for (uint256 w; w <= m.entries[m.lists[i]].length / 5; ++w) {
                m.slots[Layout.postingWordsSlot(m.lists[i], w)] = true;
            }
        }
        bytes32 liveScope = Keys.familyId("live-scope");
        for (uint256 i; i < m.scopes.length; ++i) {
            uint256 n = m.ordinals[m.scopes[i]].length;
            m.slots[Layout.bitmapScopeHeadsSlot(m.scopes[i])] = true;
            for (uint256 w; w <= n / 5; ++w) {
                m.slots[Layout.bitmapScopeEntriesSlot(m.scopes[i], w)] = true;
            }
            for (uint256 w; w <= n / 256; ++w) {
                m.slots[Layout.bitmapBitsSlot(m.scopes[i], liveScope, w)] = true;
            }
        }
        uint256 unlisted;
        for (uint256 i; i < written.length; ++i) {
            uint256 slot = uint256(written[i]);
            if (m.slots[slot]) continue;
            m.slots[slot] = true; // once
            ++unlisted;
        }
        assertLe(unlisted, other, string.concat(what, ": slots of no list"));
    }
}
