// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {LedgerStorage} from "./storage/LedgerStorage.sol";
import {Layout} from "./layout/Layout.sol";
import {Keys} from "../lib/Keys.sol";
import {ChainIds} from "../lib/ChainIds.sol";
import {CodePins} from "../lib/CodePins.sol";
import {CodeScan} from "../lib/CodeScan.sol";
import {Capability} from "../interfaces/Actions.sol";
import {Phase} from "../interfaces/Results.sol";
import {Limits} from "../interfaces/Limits.sol";
import {ILedgerHot} from "../interfaces/ILedgerHot.sol";
import {
    ILedgerControl,
    RealmInit,
    ComponentSet,
    ActivationSet
} from "../interfaces/ILedgerControl.sol";
import {ITypeRegistry} from "../interfaces/ITypeRegistry.sol";
import {IRealmIndex} from "../interfaces/IRealmIndex.sol";
import {IIndexReads} from "../interfaces/IIndexReads.sol";
import {IPostingStore} from "../interfaces/IPostingStore.sol";
import {FamilyEntry, Readiness, Unit, WORK_MODEL_WORDS} from "../interfaces/Index.sol";
import {ILedgerIngress} from "../interfaces/internal/ILedgerIngress.sol";
import {ILedgerControlDelegate} from "../interfaces/internal/ILedgerControlDelegate.sol";
import {
    E_DEADLINE_BOUND,
    E_RESERVED,
    E_DELEGATE_ONLY,
    E_EXPECTED_SET,
    E_FREEZE_PRECHECK,
    E_HOT_ABI,
    E_IMPLEMENTATION,
    E_INDEX_NOT_READY,
    E_LAYOUT,
    E_MIGRATION_SCOPE,
    E_NOT_CONTROLLER,
    E_PIN,
    E_REGISTRY,
    E_REVISION,
    E_TRANSITION,
    E_TRANSITION_COOLDOWN,
    E_TRANSITION_TARGET
} from "../interfaces/Errors.sol";

interface IOwnable {
    function owner() external view returns (address);
}

/// @title LedgerControl — the genesis, activation, freeze and transition writer (design §8)
/// @notice Runs only by DELEGATECALL in the kernel's context after the kernel's wrappers applied the
///         controller, idle, initializer and frozen gates; carries the same selectors as `ILedgerControl`
///         so the kernel forwards `msg.data` verbatim. Writes `efs.ledger.{realm,revisions}` and the
///         transition word. Pinned by the kernel implementation's CONTROL / CONTROL_CODEHASH immutables.
contract LedgerControl is ILedgerControlDelegate, LedgerStorage {
    address private immutable SELF = address(this);
    address public immutable INGRESS;
    bytes32 public immutable INGRESS_CODEHASH;
    address public immutable APPLY;
    bytes32 public immutable APPLY_CODEHASH;
    bytes32 public immutable PREDECESSOR_LAYOUT_ID;
    bytes32 public constant LAYOUT_ID = Layout.LAYOUT_ID;

    bytes32 private constant IMPLEMENTATION_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    bytes32 private constant ADMIN_SLOT =
        0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103;
    bytes32 private constant DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 private constant DOMAIN_NAME = keccak256("EFS");
    bytes32 private constant DOMAIN_VERSION = keccak256("1");
    uint64 private constant NOT_MAINTAINED = type(uint64).max;
    uint8 private constant SHAPE_APPEND = 1;
    uint16 private constant REV_FROZEN = 1 << 0;
    uint16 private constant REV_SAME_CODE = 1 << 1;
    uint16 private constant REV_CHAIN = 1 << 2;
    uint16 private constant REV_CONTROLLER = 1 << 3;
    uint16 private constant REV_OWNER = 1 << 4;
    uint16 private constant REV_INDEX = 1 << 5;
    uint16 private constant REV_LAYOUT = 1 << 6;
    uint16 private constant REV_LIMITS = 1 << 7;

    constructor(address ingress_, address apply_, bytes32 predecessorLayoutId) {
        INGRESS = ingress_;
        INGRESS_CODEHASH = ingress_.codehash;
        APPLY = apply_;
        APPLY_CODEHASH = apply_.codehash;
        PREDECESSOR_LAYOUT_ID = predecessorLayoutId;
    }

    modifier delegateOnly() {
        if (address(this) == SELF) revert E_DELEGATE_ONLY();
        _;
    }

    // ---- genesis (design §8.2 step G18.3) -------------------------------------------------------------

    /// @inheritdoc ILedgerControl
    function initialize(RealmInit calldata init) external delegateOnly {
        RealmStorage storage $ = _realm();
        $.realmSalt = init.realmSalt;
        $.controller = init.controller;
        $.registry = init.registry;
        $.readerDirectory = init.readerDirectory;
        $.executionProfileId = init.executionProfileId;
        $.genesisExecutionProfileId = init.executionProfileId;
        // the chain id is kept whole or genesis is refused: never truncated (issue 46)
        uint64 chain = ChainIds.fit64(block.chainid);
        $.genesisChainId = chain;
        $.acceptedChainId = chain;
        $.realmOrigin = Keys.realmOrigin(chain, address(this), init.realmSalt);
        $.realmId = Keys.realmId($.realmOrigin, init.executionProfileId);
        $.layoutId = LAYOUT_ID;
        _checkLimits(init.limits);
        $.limits = init.limits;
        $.limitsProfileId = keccak256(abi.encode(init.limits));
        // writes are disabled until the genesis activation clears this transition
        $.transitionTarget = 1;
        $.transitionDeadline = type(uint48).max;
    }

    // ---- activation and freeze (design §8.3, §8.10) ---------------------------------------------------

    /// @inheritdoc ILedgerControl
    function activate(ActivationSet calldata set) external delegateOnly {
        _activate(set);
    }

    /// @inheritdoc ILedgerControl
    function freeze(ActivationSet calldata set) external delegateOnly {
        RealmStorage storage $ = _realm();
        if (set.acceptedChainId != block.chainid) revert E_FREEZE_PRECHECK(1);
        if ($.transitionTarget != 0 && $.transitionDeadline >= block.number) {
            revert E_FREEZE_PRECHECK(4);
        }
        if (set.components.steward != address(0)) revert E_FREEZE_PRECHECK(5);
        if (set.dependencyRoot == 0) revert E_FREEZE_PRECHECK(6);
        if (set.capabilities & $.capabilities != $.capabilities) revert E_FREEZE_PRECHECK(7);
        if (!_limitsSuperset(set.limits, $.limits)) revert E_FREEZE_PRECHECK(8);
        _activate(set);
        $.frozen = 1;
    }

    function _limitsSuperset(Limits calldata a, Limits storage b) private view returns (bool) {
        return a.maxActions >= b.maxActions && a.maxBody >= b.maxBody && a.maxRefs >= b.maxRefs
            && a.maxReadSetPrincipals >= b.maxReadSetPrincipals
            && a.maxReadSetPositions >= b.maxReadSetPositions && a.maxWitness >= b.maxWitness
            && a.inlineWordMax >= b.inlineWordMax
            && a.maxBindsPerPublication >= b.maxBindsPerPublication
            && a.maxBodyBytesPerPublication >= b.maxBodyBytesPerPublication
            && a.maxReadIds >= b.maxReadIds && a.maxReadCount >= b.maxReadCount;
    }

    /// The replay ceilings: a publication has at most 64 leaves (the evidence cell's uint8 leaf count, the
    /// decoder's one extsloadBatch of two slots per leaf), so a Realm limit above it would admit publications no
    /// later generation could replay.
    function _checkLimits(Limits calldata l) private pure {
        if (l.maxActions == 0 || l.maxActions > 64) revert E_RESERVED(32, l.maxActions);
        if (l.maxRefs == 0 || l.maxRefs > 8) revert E_RESERVED(34, l.maxRefs);
        if (l.witnessRetention != 1 && l.witnessRetention != 2) {
            revert E_RESERVED(35, l.witnessRetention);
        }
    }

    /// A capability is enabled only when this build implements it: the native guard (b0) and the secp256k1
    /// signed lane (b1). Enabling a lane whose verifier is a stub would block the freeze, whose canary must be
    /// a real publication on every enabled lane.
    function _checkCapabilities(uint16 capabilities) private pure {
        if (capabilities & ~(Capability.NATIVE_GUARD | Capability.SIGNED_SECP256K1) != 0) {
            revert E_RESERVED(33, capabilities);
        }
    }

    function _activate(ActivationSet calldata set) private {
        _checkLimits(set.limits);
        _checkCapabilities(set.capabilities);
        RealmStorage storage $ = _realm();
        uint32 current = $.revision;
        uint16 flags = msg.sig == ILedgerControl.freeze.selector ? REV_FROZEN : 0; // derived, never a literal argument
        // a. ordinal
        if (set.revision != current + 1) revert E_REVISION(current + 1, set.revision);
        // b. migration (none at S1: a nonempty routine or scope is refused until one exists)
        if (set.migration.length != 0 || set.migrationScope.length != 0) {
            revert E_MIGRATION_SCOPE(0);
        }
        // c. implementation
        address live = _implementation();
        if (live != set.components.ledgerImpl || live.codehash != set.components.ledgerImplCodehash)
        {
            revert E_IMPLEMENTATION(set.components.ledgerImpl, live);
        }
        // d. layout
        if (
            set.layoutId != LAYOUT_ID
                || ($.layoutId != LAYOUT_ID && $.layoutId != PREDECESSOR_LAYOUT_ID)
        ) {
            revert E_LAYOUT(LAYOUT_ID, set.layoutId);
        }
        // e. registry
        ITypeRegistry reg = ITypeRegistry($.registry);
        if (reg.activeRevision() != set.revision) revert E_REGISTRY(1);
        if (reg.ledger() != address(this)) revert E_REGISTRY(2);
        address regImpl = reg.implementation();
        if (regImpl != set.components.registryImpl) revert E_REGISTRY(3);
        if (regImpl.codehash != set.components.registryImplCodehash) revert E_REGISTRY(4);
        // f. the helpers the implementation carries
        if (set.components.ingress != INGRESS || set.components.ingressCodehash != INGRESS_CODEHASH)
        {
            revert E_PIN(set.components.ingress, 1);
        }
        if (set.components.applyDelegate != APPLY || set.components.applyCodehash != APPLY_CODEHASH)
        {
            revert E_PIN(set.components.applyDelegate, 2);
        }
        if (set.components.controller.codehash != set.components.controllerCodehash) {
            revert E_PIN(set.components.controller, 4);
        }
        // g–h. index readiness, pins and scans, the admin ownership
        _checkIndex(set, $);
        RevisionRow storage prev = _revisions().rows[current];
        if (current != 0) _checkHotContinuity(prev, live);
        _checkAdmin();
        // i. the revision row and the flags
        RevisionRow storage row = _revisions().rows[set.revision];
        flags |= _flags(set, prev, $);
        _writeRevision(row, set, flags);
        // j. the realm
        _closeTransition($, set.revision); // expiry uses the outgoing revision's limits
        if (set.components.index != $.index) $.indexGeneration = set.revision;
        $.index = set.components.index;
        $.controller = set.components.controller;
        $.steward = set.components.steward;
        $.capabilities = set.capabilities;
        $.acceptedChainId = set.acceptedChainId;
        $.executionProfileId = set.executionProfileId;
        $.layoutId = set.layoutId;
        $.limits = set.limits;
        $.limitsProfileId = keccak256(abi.encode(set.limits));
        $.noticePrincipal = set.noticePrincipal;
        $.revision = set.revision;
        $.domainSeparator = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                DOMAIN_NAME,
                DOMAIN_VERSION,
                uint256(set.acceptedChainId),
                address(this)
            )
        );
        $.indexObligations = keccak256(
            abi.encode(
                set.components.index, set.components.indexCodehash, set.components.indexManifestHash
            )
        );
        bytes32 es = keccak256(
            abi.encode(
                Keys.DOM_EXECUTION_SET,
                set.layoutId,
                $.domainSeparator,
                set.components,
                uint256(set.revision),
                set.executionProfileId,
                set.capabilities,
                set.acceptedChainId,
                $.limitsProfileId
            )
        );
        $.executionSet = es;
        row.executionSet = es;
        if (set.expectedExecutionSet != es) revert E_EXPECTED_SET(set.expectedExecutionSet, es);
        // k.
        emit Activated(set.revision, es, uint64(block.number), _counters().admissions, flags);
    }

    /// §8.3 step 5g, for both index paths. The proxy already points at the candidate;
    /// the previous implementation's immutable list covers the kept index and its units.
    function _checkHotContinuity(RevisionRow storage prev, address live) private view {
        address old = prev.ledgerImpl;
        if (old.codehash != prev.ledgerImplCodehash) revert E_PIN(old, 14);
        if (old == live) return;
        bytes32[] memory required = ILedgerHot(old).supportedHotAbiIds();
        bytes32[] memory supported = ILedgerHot(live).supportedHotAbiIds();
        for (uint256 i; i < required.length; ++i) {
            if (!_contains(supported, required[i])) revert E_HOT_ABI(old);
        }
    }

    /// Design §8.3 steps 5g–5h: the index's readiness and every pin it enumerates.
    function _checkIndex(ActivationSet calldata set, RealmStorage storage $) private view {
        address index = set.components.index;
        CodePins.requireRealCode(index);
        if (index.codehash != set.components.indexCodehash) revert E_PIN(index, 3);
        if (set.components.steward != address(0)) {
            CodePins.requireRealCode(set.components.steward);
            CodeScan.requirePlainRuntime(set.components.steward);
        }
        if (index == $.index) {
            // keeping the live index never asks its readiness: it is pinned by the code and manifest it was
            // activated with, and the phase its readiness would echo is this ledger's own (docs INDEX-BUILD §5.3)
            RevisionRow storage current = _revisions().rows[$.revision];
            if (
                current.indexCodehash != set.components.indexCodehash
                    || current.indexManifestHash != set.components.indexManifestHash
            ) revert E_INDEX_NOT_READY(1);
            (uint8 phase,,,) = _unpackLock(_lockWord());
            if (phase != Phase.IDLE) revert E_INDEX_NOT_READY(2);
            // the one read of a kept index: its work model, the read every publication makes, so an ingress of
            // another formula is refused here and not at the first publication (reasons 15 and 16)
            _checkWorkModel(index);
            return;
        }
        CodeScan.requirePlainRuntime(index);
        // the reads contract answers the index's forwarded reads (design §10.1): the index's own codehash pins its
        // address and the codehash it recorded, and the manifest hash folds both; here its code must still be that
        // code and plain
        (address reads, bytes32 readsCodehash) = IIndexReads(index).readsContract();
        CodePins.requireRealCode(reads);
        if (reads.codehash != readsCodehash) revert E_PIN(reads, 10);
        CodeScan.requirePlainRuntime(reads);
        _checkWorkModel(index); // after the code scans: never call an index's code before it is scanned
        Readiness memory r = IRealmIndex(index).replayReadiness();
        if (r.ledger != address(this)) revert E_INDEX_NOT_READY(3);
        if (r.layoutId != set.layoutId) revert E_INDEX_NOT_READY(4);
        bytes32[] memory supported = ILedgerHot(address(this)).supportedHotAbiIds();
        if (!_contains(supported, r.hotAbiId)) revert E_INDEX_NOT_READY(5);
        if (r.manifestHash != set.components.indexManifestHash) revert E_INDEX_NOT_READY(6);
        if (r.phase != Phase.IDLE) revert E_INDEX_NOT_READY(7); // the tuple must echo an idle ledger
        if (r.build != address(0)) {
            CodePins.requireRealCode(r.build);
            if (r.build.codehash != r.buildCodehash) revert E_PIN(r.build, 7);
            CodeScan.requirePlainRuntime(r.build);
        }
        for (uint256 i; i < r.units.length; ++i) {
            Unit memory u = r.units[i];
            if (!_contains(supported, u.hotAbiId)) {
                revert E_HOT_ABI(u.finalHook != address(0) ? u.finalHook : u.foldHook);
            }
            _pinUnit(u.foldHook, u.foldCodehash);
            _pinUnit(u.finalHook, u.finalCodehash);
        }
        CountersStorage storage c = _counters();
        FamilyEntry[] memory liveFamilies;
        bool liveRead;
        for (uint256 i; i < r.families.length; ++i) {
            FamilyEntry memory f = r.families[i];
            if (f.fromAdmission == NOT_MAINTAINED) continue;
            if (f.shape == SHAPE_APPEND && f.fromAdmission != 1) revert E_INDEX_NOT_READY(9);
            CodePins.requireRealCode(f.store);
            if (f.store.codehash != f.storeCodehash) revert E_PIN(f.store, 6);
            CodeScan.requirePlainRuntime(f.store);
            if (!_contains(IPostingStore(f.store).familyIds(), f.familyId)) {
                revert E_INDEX_NOT_READY(10);
            }
            uint256 ranges = _requireContiguousWriters(f.store);
            if (c.admissions == 0) {
                // the base case of "every store of the live index holds only what pinned generation code wrote":
                // an empty Realm gives an honest build nothing to fold, and every build-mode or live write records a
                // writer range, so every store must be unwritten (genesis: new stores); and until a live write
                // attaches it, its INITIAL_WRITER may still write it in build mode, so that must be nobody (0) or
                // the candidate's own pinned code
                if (ranges != 0) revert E_INDEX_NOT_READY(12);
                address iw = IPostingStore(f.store).initialWriter();
                if (iw != address(0) && iw != index) revert E_INDEX_NOT_READY(12);
            } else if (IPostingStore(f.store).initialWriter() == index) {
                // a fresh store is the candidate's own: no live write has attached it
                if (IPostingStore(f.store).attached()) revert E_INDEX_NOT_READY(13);
            } else {
                // a carried family is the live index's: the same id in the same store from admission 1, read from
                // the live index's manifest as recorded here when it was activated (the candidate carries the
                // preimage; it is trusted only for bytes that hash to the record), never from the live index
                // itself, so replacing it never depends on its answering (docs INDEX-BUILD §3.5, §5.3, §10)
                if (!liveRead) {
                    liveFamilies = _liveFamilies(index, $);
                    liveRead = true;
                }
                if (!_declaresFromOne(liveFamilies, f)) revert E_INDEX_NOT_READY(12);
            }
        }
        // checked after the families, so a candidate that can never be ready (12, 13) is named as such, not as behind
        if (r.completedAdmission != c.admissions || r.completedPublication != c.publications) {
            revert E_INDEX_NOT_READY(8);
        }
    }

    /// The words of `WorkModel` that are `uint32` (the rest of words 1-31 are `uint16`, word 22 a purpose word).
    uint256 private constant WORK_U32_WORDS = (1 << 8) | (1 << 9) | (1 << 10) | (1 << 11)
        | (1 << 12) | (1 << 15) | (1 << 18) | (1 << 21) | (1 << 25) | (1 << 28) | (1 << 31);
    uint256 private constant WORK_PURPOSE_WORD = 22;

    /// The index's work model must be the formula this activation's ingress implements (reason 15), for a kept index
    /// too, so an implementation never runs its ingress under an index of another formula: the reply of
    /// `IIndexReads.workModel()` must be `WORK_MODEL_WORDS` words and its word 0 the ingress's `formulaVersion()`.
    /// Read as raw words, as the ingress reads it, so a formula-2 index (17 words) is refused here by name. Then every
    /// word must fit its field (reason 16): the ingress reads the words whole on every quote without the ABI
    /// decoder's range checks, so they are checked once, here.
    function _checkWorkModel(address index) private view {
        uint256 version = ILedgerIngress(INGRESS).formulaVersion();
        uint256 size = WORK_MODEL_WORDS * 32;
        bool ok;
        uint256 got;
        uint256 wm;
        assembly ("memory-safe") {
            wm := mload(0x40)
            mstore(0x40, add(wm, size))
            mstore(0, 0x82b564f200000000000000000000000000000000000000000000000000000000) // workModel()
            ok := staticcall(gas(), index, 0, 4, wm, size)
            got := returndatasize()
        }
        uint256 word0;
        assembly ("memory-safe") {
            word0 := mload(wm)
        }
        if (!ok || got != size || word0 != version) revert E_INDEX_NOT_READY(15);
        for (uint256 i = 1; i < WORK_MODEL_WORDS; ++i) {
            if (i == WORK_PURPOSE_WORD) continue;
            uint256 v;
            assembly ("memory-safe") {
                v := mload(add(wm, shl(5, i)))
            }
            if (v >> ((WORK_U32_WORDS >> i) & 1 == 1 ? 32 : 16) != 0) revert E_INDEX_NOT_READY(16);
        }
    }

    /// The live index's families from the candidate's copy of its manifest preimage (`IIndexReads.liveManifestCopy`):
    /// the copy must hash to the `indexManifestHash` of the current revision row, the one that activated (or kept) the
    /// live index (reason 14 otherwise: empty, altered, another index's, or stale). Hash-checked, it is the canonical
    /// `abi.encode` the live index hashed, so its two leading values decode exactly; the rest is covered by the hash.
    function _liveFamilies(address candidate, RealmStorage storage $)
        private
        view
        returns (FamilyEntry[] memory families)
    {
        bytes memory copy = IIndexReads(candidate).liveManifestCopy();
        if (keccak256(copy) != _revisions().rows[$.revision].indexManifestHash) {
            revert E_INDEX_NOT_READY(14);
        }
        (, families) = abi.decode(copy, (bytes32, FamilyEntry[]));
    }

    function _declaresFromOne(FamilyEntry[] memory list, FamilyEntry memory f)
        private
        pure
        returns (bool)
    {
        for (uint256 i; i < list.length; ++i) {
            if (
                list[i].familyId == f.familyId && list[i].store == f.store
                    && list[i].fromAdmission == 1
            ) {
                return true;
            }
        }
        return false;
    }

    /// The proxy's admin is a ProxyAdmin owned by the executing controller (S7). The admin is not taken from
    /// the ERC-1967 slot alone, which an implementation could rewrite: an OZ 5 transparent proxy creates its
    /// ProxyAdmin as its first creation and keeps it as an immutable, so the true admin is CREATE(proxy, 1).
    /// The slot must agree (reason 8) and the controller must own that contract (reason 9).
    function _checkAdmin() private view {
        address admin = address(
            uint160(uint256(keccak256(abi.encodePacked(hex"d694", address(this), hex"01"))))
        );
        address slot;
        assembly ("memory-safe") {
            slot := sload(ADMIN_SLOT)
        }
        if (slot != admin) revert E_PIN(slot, 8);
        if (admin.code.length == 0 || IOwnable(admin).owner() != msg.sender) {
            revert E_PIN(admin, 9);
        }
    }

    function _pinUnit(address hook, bytes32 expected) private view {
        if (hook == address(0)) return;
        CodePins.requireRealCode(hook);
        if (hook.codehash != expected) revert E_PIN(hook, 5);
        CodeScan.requirePlainRuntime(hook);
    }

    /// Returns the number of writer ranges.
    function _requireContiguousWriters(address store) private view returns (uint256) {
        (, uint64[] memory from, uint64[] memory to) = IPostingStore(store).writers();
        for (uint256 i = 1; i < from.length; ++i) {
            if (to[i - 1] == 0 || from[i] != to[i - 1] + 1) revert E_INDEX_NOT_READY(11);
        }
        return from.length;
    }

    function _contains(bytes32[] memory list, bytes32 x) private pure returns (bool) {
        for (uint256 i; i < list.length; ++i) {
            if (list[i] == x) return true;
        }
        return false;
    }

    function _flags(ActivationSet calldata set, RevisionRow storage prev, RealmStorage storage $)
        private
        view
        returns (uint16 f)
    {
        if ($.revision != 0) {
            ComponentSet calldata c = set.components;
            if (
                c.ledgerImpl == prev.ledgerImpl && c.registryImpl == prev.registryImpl
                    && c.index == prev.index && c.ingress == prev.ingress
                    && c.applyDelegate == prev.applyDelegate && c.controller == prev.controller
                    && c.controllerOwner == prev.controllerOwner && c.steward == prev.steward
                    && c.indexManifestHash == prev.indexManifestHash
            ) f |= REV_SAME_CODE;
            if (c.controller != prev.controller) f |= REV_CONTROLLER;
            if (c.controllerOwner != prev.controllerOwner) f |= REV_OWNER;
            if (c.index != prev.index) f |= REV_INDEX;
            if (set.layoutId != prev.layoutId) f |= REV_LAYOUT;
            if (keccak256(abi.encode(set.limits)) != prev.limitsProfileId) f |= REV_LIMITS;
        }
        if (set.acceptedChainId != $.acceptedChainId) f |= REV_CHAIN;
    }

    function _writeRevision(RevisionRow storage row, ActivationSet calldata set, uint16 flags)
        private
    {
        CountersStorage storage c = _counters();
        ComponentSet calldata cs = set.components;
        row.activationBlock = uint48(block.number);
        row.admissionHigh = c.admissions;
        row.publicationHigh = c.publications;
        row.activationTimestamp = uint40(block.timestamp);
        row.flags = flags;
        row.executionProfileId = set.executionProfileId;
        row.capabilities = set.capabilities;
        row.ledgerImpl = cs.ledgerImpl;
        row.acceptedChainId = set.acceptedChainId;
        row.ledgerImplCodehash = cs.ledgerImplCodehash;
        row.registryImpl = cs.registryImpl;
        row.registryImplCodehash = cs.registryImplCodehash;
        row.index = cs.index;
        row.indexGeneration = cs.index != _realm().index ? set.revision : _realm().indexGeneration;
        row.indexCodehash = cs.indexCodehash;
        row.indexManifestHash = cs.indexManifestHash;
        row.ingress = cs.ingress;
        row.ingressCodehash = cs.ingressCodehash;
        row.applyDelegate = cs.applyDelegate;
        row.applyCodehash = cs.applyCodehash;
        row.controller = cs.controller;
        row.controllerCodehash = cs.controllerCodehash;
        row.controllerOwner = cs.controllerOwner;
        row.steward = cs.steward;
        row.layoutId = set.layoutId;
        row.verifierProfilesRoot = cs.verifierProfilesRoot;
        row.migrationHash = set.migration.length == 0 ? bytes32(0) : keccak256(set.migration);
        row.dependencyRoot = set.dependencyRoot;
        row.limitsProfileId = keccak256(abi.encode(set.limits));
        row.limits = set.limits;
        row.noticePrincipal = set.noticePrincipal;
    }

    function _closeTransition(RealmStorage storage $, uint32 activated) private {
        uint32 target = $.transitionTarget;
        if (target == 0) return;
        // An expiry nobody observed ends the transition by expiry, with its cooldown, even when this
        // activation is the one the transition announced (every transition targets revision + 1).
        if ($.transitionDeadline < block.number) {
            emit TransitionEnded(target, 3);
            $.transitionCooldownUntil = $.transitionDeadline + $.limits.maxTransitionBlocks;
        } else if (target == activated) {
            emit TransitionEnded(target, 1);
        }
        $.transitionTarget = 0;
        $.transitionDeadline = 0;
    }

    function _implementation() private view returns (address impl) {
        assembly ("memory-safe") {
            impl := sload(IMPLEMENTATION_SLOT)
        }
    }

    // ---- transition (design §8.8) --------------------------------------------------------------------

    /// @inheritdoc ILedgerControl
    function beginTransition(uint32 targetRevision, uint48 deadlineBlock) external delegateOnly {
        RealmStorage storage $ = _realm();
        if (targetRevision != $.revision + 1) revert E_REVISION($.revision + 1, targetRevision);
        if (targetRevision == $.transitionLastTarget) revert E_TRANSITION_TARGET(targetRevision);
        if ($.transitionTarget != 0) {
            if ($.transitionDeadline >= block.number) {
                revert E_TRANSITION($.transitionTarget, $.transitionDeadline);
            }
            emit TransitionEnded($.transitionTarget, 3); // expired unobserved
            $.transitionCooldownUntil = $.transitionDeadline + $.limits.maxTransitionBlocks;
        }
        if (block.number < $.transitionCooldownUntil) {
            revert E_TRANSITION_COOLDOWN($.transitionCooldownUntil);
        }
        if (
            deadlineBlock < block.number
                || deadlineBlock - block.number > $.limits.maxTransitionBlocks
        ) {
            revert E_DEADLINE_BOUND(deadlineBlock, $.limits.maxTransitionBlocks);
        }
        $.transitionLastTarget = targetRevision;
        $.transitionTarget = targetRevision;
        $.transitionDeadline = deadlineBlock;
        emit TransitionBegun(targetRevision, deadlineBlock);
    }

    /// @inheritdoc ILedgerControl
    function abortTransition() external delegateOnly {
        RealmStorage storage $ = _realm();
        uint32 target = $.transitionTarget;
        if (target == 0) revert E_TRANSITION_TARGET(0);
        uint48 deadline = $.transitionDeadline;
        if (deadline >= block.number && msg.sender != $.controller) {
            revert E_NOT_CONTROLLER(msg.sender);
        }
        emit TransitionEnded(target, 2);
        uint48 end = deadline < block.number ? deadline : uint48(block.number);
        $.transitionCooldownUntil = end + $.limits.maxTransitionBlocks;
        $.transitionTarget = 0;
        $.transitionDeadline = 0;
    }
}
