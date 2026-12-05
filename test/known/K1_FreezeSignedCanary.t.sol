// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// KNOWN DEFECT K-1 (tools/RELEASE.md §15, "Found by the 2026-12-04 audit"). A CHARACTERIZATION test: it PINS THE
// CURRENT, WRONG BEHAVIOUR so the defect stays visible and its fix is noticed. A pass here is NOT a passing gate.
// When the finding is fixed, this test MUST be inverted (or replaced by the test of the right behaviour) in the same
// change: a fix that leaves it passing has not fixed the finding.
//
// Written by the auditor as a proof of concept and run unmodified by an independent verifier at main b2b7e21.
//
// What it shows, at b2b7e21:
//   1. test_control_native_only_freeze_passes_under_the_real_rule: the harness is sound; a Realm without the secp256k1
//      lane freezes with the REAL `RealmNoticeRule` as the notice Type's rule (the suite's own controller tests use
//      `AcceptAll` for the notice Type, test/control/RealmController.t.sol:85-88).
//   2. test_frozen_kind_signed_canary_is_refused: with capability b1 enabled, the lane canary design §8.10 step 7
//      asks for (a pre-signed intent publishing realm-notice/1 {kind: frozen}) is refused by the real rule, because
//      the rule admits `frozen` only from the controller's CONTRACT principal and a secp256k1 author is always a KEY
//      principal. The whole ceremony reverts E_CANARY(1).
//   3. test_only_a_successor_notice_can_be_the_signed_canary: the only record a signed canary can publish is a
//      {kind: successor} notice by `finalSet.noticePrincipal`: the freeze has to publish successor evidence to pass.
//   4. test_a_bind_only_signed_canary_passes_the_notice_check: `_signedCanary` reads word `a` of the first admission
//      row without looking at the row's kind, so a canary that publishes NO record (one BIND whose target is the
//      notice record the native canary wrote a moment earlier) satisfies "must have published a realm-notice record".
//
// All four are expected to PASS at b2b7e21 (they assert the behaviour the report describes).

import {Test} from "forge-std/Test.sol";
import {
    TransparentUpgradeableProxy
} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {IndexDeploy} from "../harness/IndexDeploy.sol";
import {ExecutionSets} from "../harness/ExecutionSets.sol";
import {Factory} from "../harness/doubles/Factory.sol";
import {RealmController} from "../../src/control/RealmController.sol";
import {RealmGenesis} from "../../src/control/RealmGenesis.sol";
import {TypeRegistry} from "../../src/types/TypeRegistry.sol";
import {DescriptorStore} from "../../src/types/DescriptorStore.sol";
import {RealmNoticeRule} from "../../src/profiles/RealmNoticeRule.sol";
import {FilesTypes} from "../../src/profiles/FilesTypes.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {Action, ActionKind, Capability, Intent, Purpose} from "../../src/interfaces/Actions.sol";
import {ClosureConstants, Limits} from "../../src/interfaces/Limits.sol";
import {ILedger} from "../../src/interfaces/ILedger.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {ILedgerCommitments} from "../../src/interfaces/ILedgerCommitments.sol";
import {ActivationSet} from "../../src/interfaces/ILedgerControl.sol";
import {TypeInfo} from "../../src/interfaces/ITypeRegistry.sol";
import {E_CANARY} from "../../src/interfaces/Errors.sol";

contract FreezeSignedCanaryRealRulePoC is Test {
    KernelDeploy.Kernel internal k;
    IndexDeploy.Gen1 internal g;
    DescriptorStore internal store;
    TypeRegistry internal registryImpl;
    TypeRegistry internal registry;
    RealmGenesis internal genesis;
    RealmController internal controller;
    ILedger internal ledger;
    ILedgerHot internal hot;
    Limits internal limits;
    uint256 internal constant PK = 0xA11CE;
    address internal key;
    address internal instance;
    bytes32 internal noticeType;
    bytes internal noticeDescriptor;

    function setUp() public {
        k = KernelDeploy.deployImplementations();
        store = new DescriptorStore();
        registryImpl = new TypeRegistry(address(store));
        limits = KernelDeploy.s1Limits();
        key = vm.addr(PK);
        // the REAL notice rule at its deterministic instance, under the release's own descriptor
        bytes memory initcode = type(RealmNoticeRule).creationCode;
        instance = Factory.deploy(initcode);
        noticeDescriptor = FilesTypes.realmNotice(key, instance, keccak256(initcode));
        noticeType = FilesTypes.typeIdOf(noticeDescriptor);
        genesis = new RealmGenesis(
            address(this),
            address(k.implementation),
            address(registryImpl),
            keccak256("poc/realm-salt"),
            1,
            keccak256(abi.encode(limits)),
            address(0),
            address(0),
            noticeType,
            keccak256(type(RealmController).creationCode),
            keccak256(type(TransparentUpgradeableProxy).creationCode)
        );
        genesis.run(
            limits,
            type(RealmController).creationCode,
            type(TransparentUpgradeableProxy).creationCode
        );
        controller = RealmController(genesis.controller());
        registry = TypeRegistry(genesis.registryProxy());
        k.proxy = genesis.ledgerProxy();
        ledger = ILedger(k.proxy);
        hot = ILedgerHot(k.proxy);
        g = IndexDeploy.deploy(k.proxy, KernelDeploy.HOT_ABI_ID);
        controller.activate(_set(1));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PK, registry.declarationDigest(noticeType));
        bytes memory sig = abi.encodePacked(r, s, v);
        store.put(noticeDescriptor, sig);
        (bytes32 got,) = registry.registerDescribed(noticeDescriptor, sig, instance, "");
        assertEq(got, noticeType, "the notice Type is registered under the real rule");
        assertEq(registry.typeInfo(noticeType).mandatory, instance);
    }

    // ---- sets -----------------------------------------------------------------------------------------------

    function _set(uint32 revision) internal view returns (ActivationSet memory set) {
        set = KernelDeploy.genesisSet(
            k,
            address(controller),
            address(this),
            address(registryImpl),
            address(g.index),
            g.index.manifestHash()
        );
        set.revision = revision;
        set.expectedExecutionSet = ExecutionSets.executionSet(set, k.proxy);
    }

    function _withLane(ActivationSet memory set) internal view returns (ActivationSet memory) {
        set.capabilities = Capability.SIGNED_SECP256K1;
        set.expectedExecutionSet = ExecutionSets.executionSet(set, k.proxy);
        return set;
    }

    function _final(uint32 revision) internal view returns (ActivationSet memory set) {
        set = _set(revision);
        set.dependencyRoot = keccak256("poc/dependency-root");
        set.expectedExecutionSet = ExecutionSets.executionSet(set, k.proxy);
    }

    function _obligations(ActivationSet memory set) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                set.components.index, set.components.indexCodehash, set.components.indexManifestHash
            )
        );
    }

    // ---- signed plans ---------------------------------------------------------------------------------------

    function _notice(bytes32 kind, uint256 revision) internal pure returns (bytes memory) {
        return abi.encode(kind, revision, bytes(""));
    }

    /// The acceptance profile of one PUBLISH of the notice Type under `executionSet` (LedgerIngress._foldOne).
    function _publishProfile(bytes32 executionSet) internal view returns (bytes32 h) {
        h = keccak256(abi.encode(Keys.DOM_PROFILE, executionSet));
        TypeInfo memory info = registry.typeInfo(noticeType);
        uint32 gas_ =
            info.validationGas == 0 ? ClosureConstants.ACCEPTOR_GAS_DEFAULT : info.validationGas;
        h = keccak256(
            abi.encode(
                h,
                noticeType,
                info.mandatory,
                info.ruleId,
                info.policyRow,
                info.policyCodehash,
                gas_
            )
        );
    }

    /// The acceptance profile of one BIND at (purpose, role) under `executionSet` (no role expectation declared).
    function _bindProfile(bytes32 executionSet, bytes32 purpose, bytes32 role)
        internal
        pure
        returns (bytes32 h)
    {
        h = keccak256(abi.encode(Keys.DOM_PROFILE, executionSet));
        h = keccak256(abi.encode(h, purpose, role, uint16(0), bytes32(0)));
    }

    function _signed(
        ActivationSet memory finalSet,
        Action[] memory actions,
        bytes[] memory bodies,
        bytes32 profile
    ) internal view returns (bytes memory) {
        Intent memory it;
        it.realmId = hot.realmId();
        it.realmOrigin = hot.realmOrigin();
        it.executionSet = finalSet.expectedExecutionSet;
        it.principalId = Keys.principal(key);
        it.author = key;
        it.nonce = 0;
        it.deadline = uint64(block.timestamp + 1 days);
        it.acceptanceProfile = profile;
        it.indexObligations = _obligations(finalSet);
        it.readSetHash = keccak256("");
        it.verifierProfile = 1;
        bytes32 domain = hot.extsload(bytes32(Layout.LEDGER_REALM_DOMAINSEPARATOR_SLOT));
        bytes32 digest = ILedgerCommitments(hot.ingress())
            .signingDigest(domain, it, keccak256(abi.encode(actions)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PK, digest);
        return
            abi.encodeCall(
                ILedger.executeSigned, (it, actions, bodies, "", abi.encodePacked(r, s, v))
            );
    }

    function _signedNotice(ActivationSet memory finalSet, bytes memory body)
        internal
        view
        returns (bytes memory)
    {
        Action[] memory actions = new Action[](1);
        actions[0].kind = ActionKind.PUBLISH;
        actions[0].typeId = noticeType;
        actions[0].bodyHashOrRecordId = keccak256(body);
        bytes[] memory bodies = new bytes[](1);
        bodies[0] = body;
        return _signed(finalSet, actions, bodies, _publishProfile(finalSet.expectedExecutionSet));
    }

    function _proofKind(uint64 publication) internal view returns (uint8 proofKind) {
        (, proofKind,,,,,) = Layout.unpackEvidenceCellWord0(
            hot.extsload(bytes32(Layout.publicationsEvidenceSlot(publication)))
        );
    }

    // ---- 1. control -------------------------------------------------------------------------------------------

    function test_control_native_only_freeze_passes_under_the_real_rule() public {
        controller.freeze(_final(2), new bytes[](0));
        assertTrue(controller.frozen());
        (,,, bool frozen) = hot.control();
        assertTrue(frozen);
    }

    // ---- 2. the canary the design names is refused ------------------------------------------------------------

    function test_frozen_kind_signed_canary_is_refused() public {
        controller.activate(_withLane(_set(2)));
        ActivationSet memory finalSet = _withLane(_final(3));
        bytes[] memory canaries = new bytes[](1);
        canaries[0] = _signedNotice(finalSet, _notice(ClosureConstants.NOTICE_FROZEN, 3));
        vm.expectRevert(abi.encodeWithSelector(E_CANARY.selector, uint8(1)));
        controller.freeze(finalSet, canaries);
        // a note on the kind does not help: migration is the controller's too
        canaries[0] = _signedNotice(finalSet, _notice(ClosureConstants.NOTICE_MIGRATION, 3));
        vm.expectRevert(abi.encodeWithSelector(E_CANARY.selector, uint8(1)));
        controller.freeze(finalSet, canaries);
        assertFalse(controller.frozen(), "the Realm with the signed lane is not frozen");
    }

    // ---- 3. the only publishing canary is successor evidence ---------------------------------------------------

    function test_only_a_successor_notice_can_be_the_signed_canary() public {
        controller.activate(_withLane(_set(2)));
        ActivationSet memory finalSet = _withLane(_final(3));
        bytes[] memory canaries = new bytes[](1);
        canaries[0] = _signedNotice(finalSet, _notice(ClosureConstants.NOTICE_SUCCESSOR, 3));
        // without a notice principal the successor kind is refused too
        vm.expectRevert(abi.encodeWithSelector(E_CANARY.selector, uint8(1)));
        controller.freeze(finalSet, canaries);
        // naming the canary signer as the Realm's notice principal makes the same bytes land
        // (noticePrincipal is not an execution-set input, so the signed plan is unchanged)
        finalSet.noticePrincipal = Keys.principal(key);
        (,,, uint64 before) = hot.counts();
        controller.freeze(finalSet, canaries);
        assertTrue(controller.frozen());
        (,,, uint64 after_) = hot.counts();
        assertEq(after_, before + 2, "native canary + a successor notice");
        assertEq(_proofKind(before + 2), 2, "secp256k1");
        bytes32 successor = Keys.record(noticeType, _notice(ClosureConstants.NOTICE_SUCCESSOR, 3));
        (bytes32 t,,,,) = hot.recordHeader(successor);
        assertEq(t, noticeType, "the frozen Realm now carries successor evidence it never meant");
    }

    // ---- 4. a canary that publishes nothing passes the "published a realm notice" check ------------------------

    function test_a_bind_only_signed_canary_passes_the_notice_check() public {
        controller.activate(_withLane(_set(2)));
        ActivationSet memory finalSet = _withLane(_final(3));
        // the record the native canary writes first, inside the same freeze transaction
        bytes32 nativeRecord = Keys.record(noticeType, _notice(ClosureConstants.NOTICE_FROZEN, 3));
        bytes32 role = keccak256("poc/role");
        Action[] memory actions = new Action[](1);
        actions[0].kind = ActionKind.BIND;
        actions[0].purpose = Purpose.FOLDER;
        actions[0].subject = keccak256("poc/subject");
        actions[0].role = role;
        actions[0].target = nativeRecord;
        bytes[] memory canaries = new bytes[](1);
        canaries[0] = _signed(
            finalSet,
            actions,
            new bytes[](1),
            _bindProfile(finalSet.expectedExecutionSet, Purpose.FOLDER, role)
        );
        (, uint64 recordsBefore,, uint64 before) = hot.counts();
        controller.freeze(finalSet, canaries);
        assertTrue(controller.frozen());
        (, uint64 recordsAfter,, uint64 after_) = hot.counts();
        assertEq(after_, before + 2, "both canaries landed");
        assertEq(_proofKind(before + 2), 2, "the lane canary is a secp256k1 publication");
        assertEq(recordsAfter, recordsBefore + 1, "only the native canary published a record");
    }
}
