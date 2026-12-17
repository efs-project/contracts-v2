// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {LedgerStorage} from "./storage/LedgerStorage.sol";
import {Layout} from "./layout/Layout.sol";
import {Keys} from "../lib/Keys.sol";
import {CodePins} from "../lib/CodePins.sol";
import {
    Action,
    ActionKind,
    Capability,
    FamilyId,
    Intent,
    Native,
    PostingKey,
    ReadSet,
    TypeId
} from "../interfaces/Actions.sol";
import {Phase} from "../interfaces/Results.sol";
import {ClosureConstants, Limits} from "../interfaces/Limits.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {ILedgerCommitments} from "../interfaces/ILedgerCommitments.sol";
import {ITypeRegistry, TypeInfo} from "../interfaces/ITypeRegistry.sol";
import {IAcceptor, AcceptContext, RefHeader, EXHAUSTED} from "../interfaces/IAcceptor.sol";
import {IRealmIndex} from "../interfaces/IRealmIndex.sol";
import {WORK_MODEL_WORDS, FORMULA_VERSION} from "../interfaces/Index.sol";
import {ILedgerIngress, LeafVerdict, Prepared} from "../interfaces/internal/ILedgerIngress.sol";
import {
    E_ACCEPTOR_CODE,
    E_BODY,
    E_MISSING_RECORD,
    E_TYPE_MISMATCH,
    E_INDEX_FINAL,
    E_ACCEPTOR_GAS,
    E_ACCEPTANCE_PROFILE,
    E_DELEGATE_ONLY,
    E_EXECUTION_SET,
    E_EXPIRED,
    E_GAS,
    E_INDEX_ACK,
    E_INDEX_CALL,
    E_INDEX_GAS,
    E_INDEX_RETURNDATA,
    E_WORK_MODEL,
    E_INTENT,
    E_POLICY_REJECTED,
    E_READSET_SHAPE,
    E_READSET_STALE,
    E_REF,
    E_REJECTED,
    E_RESERVED,
    E_SIGNATURE,
    E_UNKNOWN_TYPE,
    E_UNSUPPORTED_GUARD,
    E_VERIFIER_PROFILE
} from "../interfaces/Errors.sol";

/// @title LedgerIngress — the zero-write preparation, validation and dispatch delegate (design §3.1 row 3)
/// @notice Runs by DELEGATECALL in the kernel's context for `prepare`, `validateLeaf`, `dispatchIndex` and
///         `checkActivation` (every one reverts E_DELEGATE_ONLY when called directly), and serves the
///         `ILedgerCommitments` views on its own address. It never writes ledger storage (invariant I3, proven
///         by the opcode lint and the state-diff test); it reads it through `Layout` so the same code serves
///         the in-context path (sload) and the commitment views (`extsload` on a named ledger).
contract LedgerIngress is ILedgerIngress, ILedgerCommitments, LedgerStorage {
    address private immutable SELF = address(this);
    /// The pinned witness store of the STATE retention profile; 0 until the S2b build.
    address public immutable SIGNATURE_STORE;

    uint8 private constant FLAG_GUARDED = 1 << 1;
    uint8 private constant FLAG_EXECUTION_BOUND = 1 << 3;
    uint8 private constant FLAG_ACCEPTANCE_BOUND = 1 << 4;
    uint256 private constant RETURNDATA_BOUND = 4_096;
    uint256 private constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;
    bytes32 private constant ADMIN_SLOT =
        0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;

    bytes32 private constant INTENT_TYPEHASH = keccak256(
        "Intent(bytes32 realmId,bytes32 realmOrigin,bytes32 executionSet,bytes32 principalId,address author,uint64 nonce,uint64 deadline,bytes32 acceptanceProfile,bytes32 indexObligations,bytes32 readSetHash,uint16 verifierProfile,bytes32 authorityId,uint64 authEpoch)"
    );
    bytes32 private constant INTENT_WITH_ACTIONS_TYPEHASH = keccak256(
        "IntentWithActions(Intent intent,bytes32 actionsHash)Intent(bytes32 realmId,bytes32 realmOrigin,bytes32 executionSet,bytes32 principalId,address author,uint64 nonce,uint64 deadline,bytes32 acceptanceProfile,bytes32 indexObligations,bytes32 readSetHash,uint16 verifierProfile,bytes32 authorityId,uint64 authEpoch)"
    );

    constructor(address signatureStore_) {
        SIGNATURE_STORE = signatureStore_;
    }

    modifier delegateOnly() {
        if (address(this) == SELF) revert E_DELEGATE_ONLY();
        _;
    }

    function signatureStore() external view returns (address) {
        return SIGNATURE_STORE;
    }

    // =============================================================================================
    // Storage access that serves both the delegate path (sload) and the views (extsload on `ledger`)
    // =============================================================================================

    function _load(address ledger, uint256 slot) private view returns (bytes32 w) {
        if (ledger == address(this)) {
            assembly ("memory-safe") {
                w := sload(slot)
            }
        } else {
            w = ILedgerHot(ledger).extsload(bytes32(slot));
        }
    }

    function _realmWord(address ledger, uint256 offset) private view returns (bytes32) {
        return _load(ledger, uint256(Layout.LEDGER_REALM_ROOT) + offset);
    }

    function _registryOf(address ledger) private view returns (address) {
        return Layout.unpackRealmStorageWord5(_realmWord(ledger, 5));
    }

    function _indexOf(address ledger) private view returns (address index) {
        (index,) = Layout.unpackRealmStorageWord6(_realmWord(ledger, 6));
    }

    function _floorConstants(address ledger)
        private
        view
        returns (uint32 floorFresh, uint32 floorRewrite, uint32 kernelTail)
    {
        (, floorFresh, floorRewrite, kernelTail) =
            Layout.unpackRealmStorageWord14(_realmWord(ledger, 14));
    }

    function _recordExists(address ledger, bytes32 id) private view returns (bool) {
        return _load(ledger, Layout.recordsCellsSlot(id)) != 0;
    }

    function _headState(address ledger, bytes32 key)
        private
        view
        returns (uint8 state, uint48 revision, uint48 admission, bytes32 target)
    {
        uint256 s = Layout.bindingsHeadsSlot(key);
        (state, revision, admission,,,,,) = Layout.unpackHeadRowWord0(_load(ledger, s));
        if (state == 1) target = _load(ledger, s + 1);
    }

    // =============================================================================================
    // prepare (design §6.2)
    // =============================================================================================

    /// @inheritdoc ILedgerIngress
    function prepareNative(
        Action[] calldata actions,
        bytes[] calldata,
        Native calldata ctx,
        bytes calldata guard
    ) external delegateOnly returns (Prepared memory p) {
        RealmStorage storage $ = _realm();
        p.actionsHash = keccak256(abi.encode(actions));
        p.leafCount = uint8(actions.length);
        bytes32 guardHash = keccak256(guard);
        p.proofKind = 1;
        p.author = msg.sender;
        // the kernel checked the named identity (`LedgerCore._entitled`) on this same calldata
        p.principalId = ctx.expectedPrincipal;
        p.principalKind = p.principalId == Keys.principal(msg.sender) ? 1 : 2;
        p.nonce = ctx.nonce;
        p.deadline = ctx.deadline;
        p.intentDigest = nativeIntentDigest($.realmId, ctx, p.actionsHash, guardHash);
        if (ctx.deadline != 0 && block.timestamp > ctx.deadline) {
            revert E_EXPIRED(ctx.deadline, uint64(block.timestamp));
        }
        if (ctx.expectedExecutionSet != 0) {
            if (ctx.expectedExecutionSet != $.executionSet) {
                revert E_EXECUTION_SET(ctx.expectedExecutionSet, $.executionSet);
            }
            p.flags |= FLAG_EXECUTION_BOUND;
        }
        bool bound = ctx.expectedAcceptanceProfile != 0;
        (bytes32 profile, uint32 prefixFloor, uint32 finalReserve, uint32 fresh, uint32 rw) =
            _foldAndQuote(address(this), actions, p.principalId, bound);
        if (bound) {
            if (ctx.expectedAcceptanceProfile != profile) {
                revert E_ACCEPTANCE_PROFILE(ctx.expectedAcceptanceProfile, profile);
            }
            p.flags |= FLAG_ACCEPTANCE_BOUND;
        }
        (p.prefixFloor, p.finalReserve, p.freshSlots, p.rewrites) =
        (prefixFloor, finalReserve, fresh, rw);
        if (guard.length != 0) {
            p.readSetHash = _checkGuard($, guard);
            p.flags |= FLAG_GUARDED;
        }
    }

    /// @inheritdoc ILedgerIngress
    function prepareSigned(
        Intent calldata it,
        Action[] calldata actions,
        bytes[] calldata,
        bytes calldata guard,
        bytes calldata witness
    ) external delegateOnly returns (Prepared memory p) {
        RealmStorage storage $ = _realm();
        p.actionsHash = keccak256(abi.encode(actions));
        p.leafCount = uint8(actions.length);
        p.verifierProfile = it.verifierProfile;
        p.principalId = it.principalId;
        p.nonce = it.nonce;
        p.deadline = it.deadline;
        p.intentDigest = intentDigest(it, p.actionsHash);
        _checkCapabilityForProfile($.capabilities, it.verifierProfile);
        if (it.deadline == 0 || block.timestamp > it.deadline) {
            revert E_EXPIRED(it.deadline, uint64(block.timestamp));
        }
        if (it.realmId != $.realmId || it.realmOrigin != $.realmOrigin) revert E_INTENT(1);
        if (it.executionSet != $.executionSet) revert E_INTENT(2);
        (bytes32 profile, uint32 prefixFloor, uint32 finalReserve, uint32 fresh, uint32 rw) =
            _foldAndQuote(address(this), actions, it.principalId, it.verifierProfile != 0);
        if (it.acceptanceProfile != profile) revert E_INTENT(3);
        if (it.indexObligations != $.indexObligations) revert E_INTENT(4);
        if (it.readSetHash != keccak256(guard)) revert E_INTENT(5);
        if (
            (it.authorityId != 0 || it.authEpoch != 0)
                && $.capabilities & Capability.KEL_AUTHORITY == 0
        ) {
            revert E_RESERVED(11, uint256(it.authorityId) | it.authEpoch);
        }
        (p.prefixFloor, p.finalReserve, p.freshSlots, p.rewrites) =
        (prefixFloor, finalReserve, fresh, rw);
        p.acceptanceProfile = it.acceptanceProfile;
        p.indexObligations = it.indexObligations;
        if (guard.length != 0) {
            p.readSetHash = _checkGuard($, guard);
            p.flags |= FLAG_GUARDED;
        }
        _verifyWitness($, it, p, witness);
    }

    /// This build verifies profile 1 (secp256k1) only. The ERC-1271 lane (profile 2) arrives with the S2
    /// ingress build; activation refuses its capability bit until then (`LedgerControl._checkCapabilities`).
    function _checkCapabilityForProfile(uint16 capabilities, uint16 profile) private pure {
        if (profile != 1 || capabilities & Capability.SIGNED_SECP256K1 == 0) {
            revert E_VERIFIER_PROFILE(profile);
        }
    }

    /// Decodes and checks a non-empty guard; returns its hash (= the canonical read-set hash).
    /// Shape reasons in the order checked: 1 principals (0 or over `maxReadSetPrincipals`), 2 positions (0 or over
    /// `maxReadSetPositions`), 3 `expectedHeads` is not n·m long, 5 n·m over `maxReadCount`, 4 the bytes are not
    /// the canonical encoding. Every head is compared as it stood BEFORE this publication's own actions.
    function _checkGuard(RealmStorage storage $, bytes calldata guard)
        private
        view
        returns (bytes32)
    {
        if ($.capabilities & Capability.NATIVE_GUARD == 0) revert E_UNSUPPORTED_GUARD();
        ReadSet memory rs = abi.decode(guard, (ReadSet));
        uint256 n = rs.principals.length;
        uint256 m = rs.positions.length;
        if (n == 0 || n > $.limits.maxReadSetPrincipals) revert E_READSET_SHAPE(1);
        if (m == 0 || m > $.limits.maxReadSetPositions) revert E_READSET_SHAPE(2);
        if (rs.expectedHeads.length != n * m) revert E_READSET_SHAPE(3);
        if (n * m > $.limits.maxReadCount) revert E_READSET_SHAPE(5);
        if (keccak256(abi.encode(rs)) != keccak256(guard)) revert E_READSET_SHAPE(4); // canonical encoding only
        for (uint256 j; j < m; ++j) {
            for (uint256 i; i < n; ++i) {
                uint256 s =
                    Layout.bindingsHeadsSlot(Keys.binding(rs.principals[i], rs.positions[j]));
                (uint8 state, uint48 revision, uint48 admission, uint8 targetKind,,,,) =
                    Layout.unpackHeadRowWord0(_load(address(this), s));
                // head-snapshot profile 2: the STORED target word of a head that was ever bound, so a MASKED
                // or RELEASED head is compared with its last bound target (what a restore brings back). The word
                // is 0 exactly when `targetKind` is 0 (a BIND's target is never 0; a first mask writes neither)
                bytes32 target;
                if (targetKind != 0) target = _load(address(this), s + 1);
                if (
                    headSnapshotHash(state, revision, admission, target)
                        != rs.expectedHeads[j * n + i]
                ) {
                    revert E_READSET_STALE(rs.positions[j], rs.principals[i]);
                }
            }
        }
        return keccak256(guard);
    }

    function _verifyWitness(
        RealmStorage storage $,
        Intent calldata it,
        Prepared memory p,
        bytes calldata witness
    ) private view {
        bytes32 digest = signingDigest($.domainSeparator, it, p.actionsHash);
        // profile 1 only: `_checkCapabilityForProfile` refused every other profile before this point
        if (witness.length != 65) revert E_SIGNATURE(1);
        bytes32 r = bytes32(witness[0:32]);
        bytes32 s = bytes32(witness[32:64]);
        uint8 v = uint8(witness[64]);
        if (uint256(s) > SECP256K1N_HALF) revert E_SIGNATURE(2);
        if (v != 27 && v != 28) revert E_SIGNATURE(2);
        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || Keys.principal(recovered) != it.principalId) {
            revert E_SIGNATURE(3);
        }
        if (it.author != address(0) && it.author != recovered) revert E_SIGNATURE(6);
        // the same authority as on the direct lane (design §7.6): the key counts only while nothing but a key can act
        // for the account here, and an address has one author per Realm
        if (!Keys.isKeyAccount(recovered)) revert E_SIGNATURE(7);
        PrincipalsStorage storage ps = _principals();
        if (
            ps.rows[it.principalId].identityBasis == 0
                && ps.rows[Keys.contractPrincipal($.realmOrigin, recovered)].identityBasis != 0
        ) revert E_SIGNATURE(8);
        p.proofKind = 2;
        p.author = recovered;
        p.principalKind = 1;
        p.witness0 = r;
        p.witness1 = s;
        p.v = v;
    }

    // =============================================================================================
    // Acceptance-profile fold and index-floor quote (design §6.2, §10.4)
    // =============================================================================================

    struct Quote {
        bytes32 h;
        uint256 fresh10;
        uint256 rw10;
        uint256 compute;
        uint256 binds;
        uint256 publishes;
        uint32 floorFresh;
        uint32 floorRewrite;
        uint256 withdraws;
    }

    /// One pass over the actions: the acceptance profile (when wanted) and the index floor quote (`WorkModel` formula 3,
    /// design §10.4, docs/WORK-MODEL-V3.md).
    function _foldAndQuote(
        address ledger,
        Action[] calldata actions,
        bytes32 principalId,
        bool wantProfile
    )
        private
        view
        returns (
            bytes32 profile,
            uint32 prefixFloor,
            uint32 finalReserve,
            uint32 freshSlots,
            uint32 rewrites
        )
    {
        ITypeRegistry registry = ITypeRegistry(_registryOf(ledger));
        uint256 wm = _workModel(ledger);
        Quote memory q;
        (q.floorFresh, q.floorRewrite,) = _floorConstants(ledger);
        if (wantProfile) q.h = keccak256(abi.encode(Keys.DOM_PROFILE, _realmWord(ledger, 7)));
        // slot counts are stored x10 in the work model
        q.fresh10 = _w(wm, W_FRESH_PER_PUBLICATION);
        q.rw10 = _w(wm, W_RW_PER_PUBLICATION);
        q.compute = _w(wm, W_COMPUTE_BASE) + _w(wm, W_COMPUTE_PER_ACTION) * actions.length;
        for (uint256 i; i < actions.length; ++i) {
            _foldOne(ledger, registry, wm, q, actions[i], uint8(i), principalId, wantProfile);
        }
        profile = q.h;
        freshSlots = uint32((q.fresh10 + 9) / 10);
        rewrites = uint32((q.rw10 + 9) / 10);
        prefixFloor = uint32(
            q.compute + uint256(freshSlots) * q.floorFresh + uint256(rewrites) * q.floorRewrite
        );
        finalReserve = uint32(
            _w(wm, W_FINAL_COMPUTE_BASE) + _w(wm, W_FINAL_COMPUTE_PER_BIND) * q.binds
                + _w(wm, W_FINAL_COMPUTE_PER_PUBLISH) * q.publishes
        );
    }

    // the work model's ABI words (`WorkModel`, formula 3) the quote reads by index
    uint256 private constant W_FRESH_PER_PUBLICATION = 1;
    uint256 private constant W_RW_PER_PUBLICATION = 2;
    uint256 private constant W_FRESH_PER_PUBLISH_FRESH = 3;
    uint256 private constant W_FRESH_PER_PUBLISH_EXISTING = 4;
    uint256 private constant W_RW_PER_PUBLISH = 5;
    uint256 private constant W_FRESH_PER_REF = 6;
    uint256 private constant W_FRESH_PER_DIGEST_SPEC = 7;
    uint256 private constant W_COMPUTE_BASE = 8;
    uint256 private constant W_COMPUTE_PER_ACTION = 9;
    uint256 private constant W_FINAL_COMPUTE_BASE = 10;
    uint256 private constant W_FINAL_COMPUTE_PER_BIND = 11;
    uint256 private constant W_FINAL_COMPUTE_PER_PUBLISH = 12;
    /// The row classes and the byte offsets of their rows: first statement (words 13-15), re-bind (16-18), other later
    /// statement (19-21), and the surcharge's rows ten words after each (23-25, 26-28, 29-31; word 22 is the surcharged
    /// purpose).
    uint256 private constant ROW_FIRST_CLASS = 0;
    uint256 private constant ROW_REBIND_CLASS = 1;
    uint256 private constant ROW_LATER_CLASS = 2;
    uint256 private constant ROW_FIRST = 13 * 32;
    uint256 private constant ROW_STEP = 3 * 32;
    uint256 private constant ROW_SURCHARGE_STEP = 10 * 32;
    uint256 private constant W_SURCHARGE_PURPOSE = 22;

    /// The live index's work model, read as raw ABI words. What it assumes: `IIndexReads.workModel()` returns the
    /// static struct `WorkModel`, whose ABI encoding is its 32 fields as 32 words in declaration order, each field
    /// right-aligned in its word (an index's own `abi.encode` of a struct it holds). A reply of any other length is
    /// refused (`E_WORK_MODEL` 2), and so is a word 0 that is not `FORMULA_VERSION` (`E_WORK_MODEL` 3): a wrong shape is
    /// a refusal, never a mis-read. Words are used whole (no masking); the index is pinned by codehash and its work
    /// model by the manifest hash, so the words are the ones the Realm committed to. Returns the memory offset of
    /// word 0 of a fresh copy.
    function _workModel(address ledger) private view returns (uint256 wm) {
        address index = _indexOf(ledger);
        uint256 size = WORK_MODEL_WORDS * 32;
        bool ok;
        uint256 got;
        assembly ("memory-safe") {
            wm := mload(0x40)
            mstore(0x40, add(wm, size))
            mstore(0, 0x82b564f200000000000000000000000000000000000000000000000000000000) // workModel()
            // two statements: in one expression Yul would evaluate returndatasize() before the call
            ok := staticcall(gas(), index, 0, 4, wm, size)
            got := returndatasize()
        }
        if (!ok) revert E_WORK_MODEL(1, got);
        if (got != size) revert E_WORK_MODEL(2, got);
        uint256 version = _w(wm, 0);
        if (version != FORMULA_VERSION) revert E_WORK_MODEL(3, version);
    }

    function _w(uint256 wm, uint256 i) private pure returns (uint256 v) {
        assembly ("memory-safe") {
            v := mload(add(wm, shl(5, i)))
        }
    }

    /// Adds one row of the work model to the quote: the row of class `cls` (first statement, re-bind or other later
    /// statement: fresh ×10, rewrites ×10, compute) and, when `surcharged`, the surcharge's row of the same class; when
    /// `bound` (no principal), the largest of the three rows in each field, so the quote is at or above any
    /// statement's whatever the work model's values and the Realm's prices (design §10.4). `Quote` words 1-3 are
    /// fresh10, rw10 and compute. Activation range-checks the words (`E_INDEX_NOT_READY` 16: at most 2^32), and a
    /// publication has at most 2^8 actions, so the sums cannot overflow.
    function _addRow(Quote memory q, uint256 wm, uint256 cls, bool surcharged, bool bound)
        private
        pure
    {
        assembly ("memory-safe") {
            function rowOf(base, s) -> f, w, c {
                f := mload(base)
                w := mload(add(base, 32))
                c := mload(add(base, 64))
                if s {
                    let t := add(base, ROW_SURCHARGE_STEP)
                    f := add(f, mload(t))
                    w := add(w, mload(add(t, 32)))
                    c := add(c, mload(add(t, 64)))
                }
            }
            let first := add(wm, ROW_FIRST)
            let f, w, c := rowOf(add(first, mul(cls, ROW_STEP)), surcharged)
            if bound {
                for { let i := 0 } lt(i, 3) { i := add(i, 1) } {
                    let f2, w2, c2 := rowOf(add(first, mul(i, ROW_STEP)), surcharged)
                    if gt(f2, f) { f := f2 }
                    if gt(w2, w) { w := w2 }
                    if gt(c2, c) { c := c2 }
                }
            }
            mstore(add(q, 32), add(mload(add(q, 32)), f))
            mstore(add(q, 64), add(mload(add(q, 64)), w))
            mstore(add(q, 96), add(mload(add(q, 96)), c))
        }
    }

    /// @inheritdoc ILedgerIngress
    function formulaVersion() external pure returns (uint8) {
        return FORMULA_VERSION;
    }

    function _foldOne(
        address ledger,
        ITypeRegistry registry,
        uint256 wm,
        Quote memory q,
        Action calldata a,
        uint8 leaf,
        bytes32 principalId,
        bool wantProfile
    ) private view {
        uint8 kind = a.kind;
        if (kind == ActionKind.PUBLISH || kind == ActionKind.REUSE) {
            TypeInfo memory info = registry.typeInfo(a.typeId);
            if (info.mandatory == address(0)) revert E_UNKNOWN_TYPE(leaf, a.typeId);
            if (wantProfile) {
                q.h = keccak256(
                    abi.encode(
                        q.h,
                        a.typeId,
                        info.mandatory,
                        info.ruleId,
                        info.policyRow,
                        info.policyCodehash,
                        _effectiveGas(info.validationGas)
                    )
                );
            }
            bytes32 rid = kind == ActionKind.PUBLISH
                ? Keys.recordFromHash(a.typeId, a.bodyHashOrRecordId)
                : a.bodyHashOrRecordId;
            if (!_recordExists(ledger, rid)) {
                unchecked {
                    q.fresh10 += _w(wm, W_FRESH_PER_PUBLISH_FRESH) + _w(wm, W_FRESH_PER_DIGEST_SPEC)
                    * _digestSpecs(ledger, a.typeId);
                }
            } else {
                q.fresh10 += _w(wm, W_FRESH_PER_PUBLISH_EXISTING);
            }
            q.rw10 += _w(wm, W_RW_PER_PUBLISH);
            ++q.publishes;
            q.fresh10 += _w(wm, W_FRESH_PER_REF) * info.refCount;
        } else if (
            kind == ActionKind.BIND || kind == ActionKind.UNBIND || kind == ActionKind.RELEASE
        ) {
            ++q.binds;
            if (kind == ActionKind.BIND) {
                (bytes32 expectedType, uint16 row) = registry.roleExpectation(a.purpose, a.role);
                if (wantProfile) {
                    q.h = keccak256(abi.encode(q.h, a.purpose, a.role, row, expectedType));
                }
            }
            // a first statement of either sign (BIND or UNBIND on an UNSET head) allocates the binding and
            // its position, so a first mask is priced like a first bind; every other statement is a later one
            // (RELEASE never stands on an UNSET head) and moves the lists a first statement only appends to
            uint8 state = 1;
            if (kind != ActionKind.RELEASE) {
                (state,,,) = _headState(
                    ledger, Keys.binding(principalId, Keys.position(a.purpose, a.subject, a.role))
                );
            }
            // the row class: first (UNSET), re-bind (a BIND on a BOUND head: it never searches the scope list), or another
            // later statement (a mask, release or restore; a RELEASE is never read and counts as BOUND). With no
            // principal (`indexFloor`, `acceptanceProfileOf`) every head reads UNSET, so the quote takes the largest of
            // the three rows, field by field: an upper bound on any statement at any prices
            uint256 cls = state == 0
                ? ROW_FIRST_CLASS
                : kind == ActionKind.BIND && state == 1 ? ROW_REBIND_CLASS : ROW_LATER_CLASS;
            _addRow(q, wm, cls, a.purpose == bytes32(_w(wm, W_SURCHARGE_PURPOSE)), principalId == 0);
        } else if (kind == ActionKind.WITHDRAW) {
            // a withdraw files like a later statement (a fresh posting slot, list counters, compute); the first of a
            // publication is covered by the per-publication terms (measured 1.41 / 1.03 alone)
            if (q.withdraws++ != 0) _addRow(q, wm, ROW_LATER_CLASS, false, false);
        }
    }

    /// How many of the index manifest's digest specs name `typeId` (a fresh record of that Type feeds the
    /// digest family once per spec, design §10.4); zero when the generation does not answer.
    function _digestSpecs(address ledger, bytes32 typeId) private view returns (uint256 specs) {
        address index = _indexOf(ledger);
        assembly ("memory-safe") {
            mstore(0, 0x56d017e500000000000000000000000000000000000000000000000000000000)
            mstore(4, typeId)
            let ok := staticcall(gas(), index, 0, 0x24, 0, 0x20)
            specs := mul(mload(0), and(ok, eq(returndatasize(), 0x20)))
        }
    }

    function _effectiveGas(uint32 declared) private pure returns (uint32) {
        return declared == 0 ? ClosureConstants.ACCEPTOR_GAS_DEFAULT : declared;
    }

    // =============================================================================================
    // validateLeaf (design §6.4)
    // =============================================================================================

    /// @inheritdoc ILedgerIngress
    function validateLeaf(
        uint8 leaf,
        Action calldata a,
        bytes calldata body,
        uint64 admission,
        bytes32 principalId
    ) external view delegateOnly returns (LeafVerdict memory v) {
        RealmStorage storage $ = _realm();
        TypeInfo memory info = ITypeRegistry($.registry).typeInfo(a.typeId);
        if (info.mandatory == address(0)) revert E_UNKNOWN_TYPE(leaf, a.typeId);
        bytes memory bodyMem;
        if (a.kind == ActionKind.PUBLISH) {
            if (body.length > $.limits.maxBody) revert E_BODY(leaf, 1);
            if (keccak256(body) != a.bodyHashOrRecordId) revert E_BODY(leaf, 2);
            bodyMem = body;
        } else {
            bytes32 rid = a.bodyHashOrRecordId;
            bytes32 have = _records().cells[rid].typeId;
            if (have == 0) revert E_MISSING_RECORD(leaf, rid);
            if (have != a.typeId) revert E_TYPE_MISMATCH(leaf, a.typeId, have);
            bodyMem = _loadBody(rid);
        }
        uint8 limit = $.limits.maxRefs;
        if (info.refCount > limit) revert E_REF(leaf, limit, 5);
        v.refCount = info.refCount;
        v.policyRow = info.policyRow;
        v.typeFlags = info.flags;
        _validateRecord(leaf, a.typeId, info, bodyMem, admission, principalId, $);
    }

    function _validateRecord(
        uint8 leaf,
        bytes32 typeId,
        TypeInfo memory info,
        bytes memory bodyMem,
        uint64 admission,
        bytes32 principalId,
        RealmStorage storage $
    ) private view {
        RefHeader[] memory headers;
        bytes32[] memory refs;
        (refs, headers) = _resolveRefs(leaf, typeId, info, bodyMem);
        AcceptContext memory ctx = AcceptContext({
            typeId: typeId,
            realmId: $.realmId,
            principalId: principalId,
            admission: admission,
            revision: $.revision,
            grade: info.grade,
            leaf: leaf,
            ledger: address(this),
            index: $.index,
            registry: $.registry,
            descriptorBlob: info.descriptorBlob,
            customPredicate: info.custom,
            bindingId: info.bindingId
        });
        if (info.mandatory.codehash != info.ruleId) revert E_ACCEPTOR_CODE(leaf, info.mandatory);
        uint32 need = _effectiveGas(info.validationGas);
        _accept(
            leaf,
            ctx,
            bodyMem,
            refs,
            headers,
            info.mandatory,
            need,
            $.limits.kernelTail,
            0,
            info.policyRow
        );
        if (info.policy != address(0)) {
            if (info.policy.codehash != info.policyCodehash) {
                revert E_ACCEPTOR_CODE(leaf, info.policy);
            }
            _accept(
                leaf,
                ctx,
                bodyMem,
                refs,
                headers,
                info.policy,
                need,
                $.limits.kernelTail,
                1,
                info.policyRow
            );
        }
    }

    function _loadBody(bytes32 rid) private view returns (bytes memory out) {
        RecordCell storage cell = _records().cells[rid];
        uint256 len = cell.length;
        out = new bytes(len);
        mapping(uint256 => bytes32) storage words = _records().bodyWords[rid];
        for (uint256 i; i * 32 < len; ++i) {
            bytes32 w = words[i];
            assembly ("memory-safe") {
                mstore(add(add(out, 32), mul(i, 32)), w)
            }
        }
    }

    function _resolveRefs(uint8 leaf, bytes32 typeId, TypeInfo memory info, bytes memory body)
        private
        view
        returns (bytes32[] memory refs, RefHeader[] memory headers)
    {
        uint256 count = info.refCount;
        refs = new bytes32[](count);
        headers = new RefHeader[](count);
        if (count == 0) return (refs, headers);
        bytes32[] memory expected = ITypeRegistry(_realm().registry).refTypes(typeId);
        for (uint256 i; i < count; ++i) {
            if (body.length < (i + 1) * 32) revert E_REF(leaf, uint8(i), 1);
            bytes32 r;
            assembly ("memory-safe") {
                r := mload(add(add(body, 32), mul(i, 32)))
            }
            if (uint256(r) < 1 << 16) revert E_REF(leaf, uint8(i), 3); // sentinel values never appear as body words
            RecordCell storage cell = _records().cells[r];
            if (cell.typeId == 0) revert E_REF(leaf, uint8(i), 1);
            bytes32 want = i < expected.length ? expected[i] : bytes32(0);
            if (want == bytes32(uint256(1))) want = typeId; // SELF
            else if (uint256(want) != 0 && uint256(want) < 1 << 16) revert E_REF(leaf, uint8(i), 4); // reserved sentinels
            if (want != 0 && cell.typeId != want) revert E_REF(leaf, uint8(i), 2);
            refs[i] = r;
            mapping(uint256 => bytes32) storage words = _records().bodyWords[r];
            headers[i] = RefHeader({
                typeId: cell.typeId,
                firstAdmission: cell.firstAdmission,
                length: cell.length,
                word0: words[0],
                word1: info.refHeaderWords >= 2 ? words[1] : bytes32(0),
                word2: info.refHeaderWords >= 3 ? words[2] : bytes32(0)
            });
        }
    }

    function _accept(
        uint8 leaf,
        AcceptContext memory ctx,
        bytes memory body,
        bytes32[] memory refs,
        RefHeader[] memory headers,
        address acceptor,
        uint32 need,
        uint32 kernelTail,
        uint8 which,
        uint16 policyRow
    ) private view {
        uint256 g = gasleft();
        uint256 available = g > kernelTail ? (g - kernelTail) * 63 / 64 : 0;
        if (available < need) revert E_GAS(leaf, need, uint32(available));
        bytes memory data = abi.encodeCall(IAcceptor.accept, (ctx, body, refs, headers));
        bool ok;
        uint256 size;
        bytes32 word;
        uint256 before = gasleft();
        assembly ("memory-safe") {
            let out := mload(0x40)
            ok := staticcall(available, acceptor, add(data, 32), mload(data), out, 32)
            size := returndatasize()
            word := mload(out)
        }
        uint256 used = before - gasleft();
        if (ok && size == 32 && word == bytes32(IAcceptor.accept.selector)) return;
        if (
            (!ok && size == 0 && used + 2_000 >= available)
                || (ok && size == 32 && word == EXHAUSTED)
        ) {
            revert E_ACCEPTOR_GAS(leaf, ctx.typeId, uint32(available));
        }
        if (which == 0) revert E_REJECTED(leaf, ctx.typeId);
        revert E_POLICY_REJECTED(leaf, ctx.typeId, policyRow);
    }

    // =============================================================================================
    // dispatchIndex / dispatchFinal (design §6.4, §6.5, §10.3): the callbacks under the availability floor
    // =============================================================================================

    /// @inheritdoc ILedgerIngress
    function dispatchIndex(uint64 publication, bytes calldata leafBlob, uint32 remainingPrefixFloor)
        external
        delegateOnly
        returns (uint32 spent)
    {
        address index = _realm().index;
        uint256 g = gasleft();
        uint256 available = g * 63 / 64;
        if (available < remainingPrefixFloor) {
            revert E_INDEX_GAS(remainingPrefixFloor, uint32(available));
        }
        // onAdmission(uint64, Effect[1], bytes32[refCount]) assembled from the blob: head = 3 words,
        // effects at 0x60 (length 1 + 24 words = 800 B), refs at 0x380 (length + words)
        uint256 refCount = uint256(bytes32(leafBlob[24 * 32:25 * 32]));
        bytes memory data = abi.encodePacked(
            IRealmIndex.onAdmission.selector,
            uint256(publication),
            uint256(0x60),
            uint256(0x380),
            uint256(1),
            leafBlob[0:24 * 32],
            refCount,
            leafBlob[25 * 32:(25 + refCount) * 32]
        );
        bool ok;
        uint256 size;
        bytes32 word;
        assembly ("memory-safe") {
            let out := mload(0x40)
            ok := call(gas(), index, 0, add(data, 32), mload(data), out, 32)
            size := returndatasize()
            word := mload(out)
        }
        spent = uint32(g - gasleft());
        _ack(
            ok,
            size,
            word,
            IRealmIndex.onAdmission.selector,
            remainingPrefixFloor,
            uint32(available),
            Phase.APPLYING
        );
    }

    /// @inheritdoc ILedgerIngress
    function dispatchFinal(uint64 publication, bytes calldata effects, bytes32[] calldata refs)
        external
        view
        delegateOnly
    {
        address index = _realm().index;
        uint256 n = effects.length / (24 * 32);
        bytes memory data = abi.encodePacked(
            IRealmIndex.afterPublication.selector,
            uint256(publication),
            uint256(0x60),
            uint256(0x60 + 32 + effects.length),
            n,
            effects,
            uint256(refs.length),
            abi.encodePacked(refs)
        );
        bool ok;
        uint256 size;
        bytes32 word;
        assembly ("memory-safe") {
            let out := mload(0x40)
            ok := staticcall(gas(), index, add(data, 32), mload(data), out, 32)
            size := returndatasize()
            word := mload(out)
        }
        _ack(ok, size, word, IRealmIndex.afterPublication.selector, 0, 0, Phase.FINAL);
    }

    function _ack(
        bool ok,
        uint256 size,
        bytes32 word,
        bytes4 selector,
        uint32 quoted,
        uint32 available,
        uint8 phase
    ) private pure {
        if (!ok) {
            if (size == 0) revert E_INDEX_GAS(quoted, available);
            if (size > RETURNDATA_BOUND) revert E_INDEX_RETURNDATA(size);
            bytes memory inner = new bytes(size);
            assembly ("memory-safe") {
                returndatacopy(add(inner, 32), 0, size)
            }
            revert E_INDEX_CALL(inner);
        }
        if (size != 32) revert E_INDEX_RETURNDATA(size);
        if (word != bytes32(selector)) revert E_INDEX_ACK(phase);
    }

    // =============================================================================================
    // ILedgerCommitments (callable directly on the ingress address)
    // =============================================================================================

    function actionsHash(Action[] calldata actions) external pure returns (bytes32) {
        return keccak256(abi.encode(actions));
    }

    function intentDigest(Intent calldata it, bytes32 actionsHash_) public pure returns (bytes32) {
        return keccak256(abi.encode(Keys.DOM_SIGNED_INTENT, _hashIntent(it), actionsHash_));
    }

    function signingDigest(bytes32 domainSeparator, Intent calldata it, bytes32 actionsHash_)
        public
        pure
        returns (bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(INTENT_WITH_ACTIONS_TYPEHASH, _hashIntent(it), actionsHash_)
        );
        return keccak256(abi.encodePacked(hex"1901", domainSeparator, structHash));
    }

    function _hashIntent(Intent calldata it) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                INTENT_TYPEHASH,
                it.realmId,
                it.realmOrigin,
                it.executionSet,
                it.principalId,
                it.author,
                it.nonce,
                it.deadline,
                it.acceptanceProfile,
                it.indexObligations,
                it.readSetHash,
                it.verifierProfile,
                it.authorityId,
                it.authEpoch
            )
        );
    }

    function nativeIntentDigest(
        bytes32 realmId,
        Native calldata ctx,
        bytes32 actionsHash_,
        bytes32 guardHash
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(
                Keys.DOM_NATIVE_INTENT,
                realmId,
                ctx.expectedPrincipal,
                ctx.nonce,
                ctx.deadline,
                ctx.expectedExecutionSet,
                ctx.expectedAcceptanceProfile,
                guardHash,
                actionsHash_
            )
        );
    }

    function publicationIdOf(bytes32 principalId, bytes32 intentDigest_)
        external
        pure
        returns (bytes32)
    {
        return Keys.publicationId(principalId, intentDigest_);
    }

    function readSetHash(ReadSet calldata rs) external pure returns (bytes32) {
        return keccak256(abi.encode(rs));
    }

    function headSnapshotHash(uint8 state, uint64 revision, uint64 admission, bytes32 target)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(state, revision, admission, target));
    }

    function acceptanceProfileOf(address ledger, Action[] calldata actions)
        external
        view
        returns (bytes32 profile)
    {
        (profile,,,,) = _foldAndQuote(
            ledger, actions, bytes32(0), msg.sig == this.acceptanceProfileOf.selector
        );
    }

    function indexObligationsOf(address ledger) external view returns (bytes32) {
        return _realmWord(ledger, 10);
    }

    function indexFloor(address ledger, Action[] calldata actions)
        external
        view
        returns (uint32 prefixFloor, uint32 finalReserve, uint32 freshSlots, uint32 rewrites)
    {
        (, prefixFloor, finalReserve, freshSlots, rewrites) =
            _foldAndQuote(ledger, actions, bytes32(0), false);
    }
}
