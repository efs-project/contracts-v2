// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// K-1 (tools/RELEASE.md §15, "Found by the 2026-12-04 audit"; issue 36), FIXED: this file tests the required
// behaviour. It was a characterization test that pinned the wrong behaviour; the fix inverted it in the same change.
//
// The finding, at b2b7e21: with the signed lane (b1) enabled, the canary design §8.10 step 7 named (a pre-signed
// realm-notice/1 {kind: frozen}) was refused by the real `RealmNoticeRule`; the only notice a signed canary could
// publish was {kind: successor} by the final set's notice principal; and `_signedCanary` read word `a` of the first
// admission row without its kind, so a canary that published NO record (a BIND at a notice record) passed.
//
// The rule now (design §8.10 step 7, §12.1): a signed lane proves itself with ONE action, a PUBLISH of the lane
// notice of the terminal revision, `abi.encode(NOTICE_LANE, revision, "")`. A lane notice claims nothing and any
// principal may publish one; `frozen` and `migration` stay the controller's, `successor` the notice principal's.
// Every test here runs under the REAL `RealmNoticeRule` and the final execution set.
//
// The ERC-1271 lane (b2) cannot be enabled in this build (LedgerControl refuses the capability, E_RESERVED(33);
// test/control/RealmController.t.sol `testALaneWithoutAVerifierCannotBeEnabled`), so the signed lane tested with a
// real publication is secp256k1. The controller checks b2 with the same function and the lane's own proof kind.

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
import {E_CANARY, E_INTENT, E_REJECTED} from "../../src/interfaces/Errors.sol";
import {IRealmController} from "../../src/interfaces/IRealmController.sol";
import {LedgerReads} from "../../src/readers/LedgerReads.sol";
import {AdmissionRow, Evidence} from "../../src/interfaces/Views.sol";
import {Status} from "../../src/interfaces/Results.sol";
import {Native} from "../../src/interfaces/Actions.sol";
import {ProxyAdmin} from "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol";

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
    address internal constant STRANGER = address(0xBEEF);
    LedgerReads internal reads;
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
        reads = new LedgerReads();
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

    function _lane(uint256 revision) internal pure returns (bytes memory) {
        return _notice(ClosureConstants.NOTICE_LANE, revision);
    }

    /// A Realm at revision 2 with the secp256k1 lane enabled, and the terminal set of revision 3 that keeps it.
    function _laneRealm() internal returns (ActivationSet memory finalSet) {
        controller.activate(_withLane(_set(2)));
        finalSet = _withLane(_final(3));
    }

    function _one(bytes memory canary) internal pure returns (bytes[] memory canaries) {
        canaries = new bytes[](1);
        canaries[0] = canary;
    }

    /// A native publication of one notice by `who` (an account: a key principal).
    function _nativeNotice(address who, bytes memory body) internal returns (uint64 publication) {
        Action[] memory actions = new Action[](1);
        actions[0].kind = ActionKind.PUBLISH;
        actions[0].typeId = noticeType;
        actions[0].bodyHashOrRecordId = keccak256(body);
        bytes[] memory bodies = new bytes[](1);
        bodies[0] = body;
        Native memory ctx;
        (ctx.nonce,) = hot.nonceOf(Keys.principal(who));
        vm.prank(who, who); // sender and origin: an account, not a contract under construction
        (publication,) = ledger.execute(actions, bodies, ctx, "");
    }

    function _evidence(uint64 publication) internal view returns (Evidence memory e) {
        Status st;
        (st, e) = reads.evidence(k.proxy, publication);
        assertEq(uint8(st), uint8(Status.PRESENT), "evidence");
    }

    function _row(uint64 admission) internal view returns (AdmissionRow memory row) {
        Status st;
        (st, row) = reads.admission(k.proxy, admission);
        assertEq(uint8(st), uint8(Status.PRESENT), "admission");
    }

    struct Authority {
        address owner;
        address pendingOwner;
        address ledgerAdminOwner;
        address registryAdminOwner;
        bool controllerFrozen;
        bool ledgerFrozen;
        uint32 revision;
        bytes32 executionSet;
        uint64 admissions;
        uint64 records;
        uint64 publications;
    }

    function _authority() internal view returns (Authority memory a) {
        (address la, address ra) = controller.admins();
        a.owner = controller.owner();
        a.pendingOwner = controller.pendingOwner();
        a.ledgerAdminOwner = ProxyAdmin(la).owner();
        a.registryAdminOwner = ProxyAdmin(ra).owner();
        a.controllerFrozen = controller.frozen();
        (,,, a.ledgerFrozen) = hot.control();
        a.revision = hot.revision();
        a.executionSet = hot.executionSet();
        (a.admissions, a.records,, a.publications) = hot.counts();
    }

    function _refusedAndUntouched(ActivationSet memory finalSet, bytes[] memory canaries) internal {
        Authority memory before = _authority();
        vm.expectRevert(abi.encodeWithSelector(E_CANARY.selector, uint8(1)));
        controller.freeze(finalSet, canaries);
        assertEq(
            keccak256(abi.encode(_authority())),
            keccak256(abi.encode(before)),
            "a refused freeze changed something"
        );
        assertEq(before.owner, address(this), "the owner still holds the Realm");
        assertEq(before.ledgerAdminOwner, address(controller));
        assertEq(before.registryAdminOwner, address(controller));
        assertFalse(before.controllerFrozen);
        assertFalse(before.ledgerFrozen);
    }

    // ---- 1. control -------------------------------------------------------------------------------------------

    function test_control_native_only_freeze_passes_under_the_real_rule() public {
        controller.freeze(_final(2), new bytes[](0));
        assertTrue(controller.frozen());
        (,,, bool frozen) = hot.control();
        assertTrue(frozen);
    }

    // ---- 2. the announcement stays the controller's -----------------------------------------------------------

    function test_a_signed_frozen_or_migration_notice_is_refused() public {
        ActivationSet memory finalSet = _laneRealm();
        _refusedAndUntouched(
            finalSet, _one(_signedNotice(finalSet, _notice(ClosureConstants.NOTICE_FROZEN, 3)))
        );
        _refusedAndUntouched(
            finalSet, _one(_signedNotice(finalSet, _notice(ClosureConstants.NOTICE_MIGRATION, 3)))
        );
    }

    // ---- 3. a successor notice is not a lane canary (was: the only canary that passed) ------------------------

    function test_a_successor_notice_is_not_a_lane_canary() public {
        ActivationSet memory finalSet = _laneRealm();
        bytes[] memory canaries =
            _one(_signedNotice(finalSet, _notice(ClosureConstants.NOTICE_SUCCESSOR, 3)));
        // refused by the rule while the Realm names no notice principal
        _refusedAndUntouched(finalSet, canaries);
        // and refused by the controller when the rule admits it: the signer is the final set's notice principal
        // (noticePrincipal is not an execution-set input, so the signed plan is unchanged)
        finalSet.noticePrincipal = Keys.principal(key);
        _refusedAndUntouched(finalSet, canaries);
        bytes32 successor = Keys.record(noticeType, _notice(ClosureConstants.NOTICE_SUCCESSOR, 3));
        (bytes32 t,,,,) = hot.recordHeader(successor);
        assertEq(t, bytes32(0), "no successor evidence was left behind");
    }

    // ---- 4. a canary that publishes nothing is refused (was: it passed) ---------------------------------------

    function test_a_bind_only_signed_canary_is_refused() public {
        ActivationSet memory finalSet = _laneRealm();
        bytes32 role = keccak256("poc/role");
        Action[] memory actions = new Action[](1);
        actions[0].kind = ActionKind.BIND;
        actions[0].purpose = Purpose.FOLDER;
        actions[0].subject = keccak256("poc/subject");
        actions[0].role = role;
        bytes32 profile = _bindProfile(finalSet.expectedExecutionSet, Purpose.FOLDER, role);
        // the audit's canary: one BIND at the record the native canary writes first, in the same transaction
        actions[0].target = Keys.record(noticeType, _notice(ClosureConstants.NOTICE_FROZEN, 3));
        _refusedAndUntouched(finalSet, _one(_signed(finalSet, actions, new bytes[](1), profile)));
        // the same at the lane notice itself, already published by a stranger: word `a` of the row is then the
        // very record id the controller wants, and only the row's kind refuses it
        _nativeNotice(STRANGER, _lane(3));
        actions[0].target = Keys.record(noticeType, _lane(3));
        _refusedAndUntouched(finalSet, _one(_signed(finalSet, actions, new bytes[](1), profile)));
    }

    function test_a_reuse_of_the_lane_notice_is_refused() public {
        ActivationSet memory finalSet = _laneRealm();
        _nativeNotice(STRANGER, _lane(3));
        Action[] memory actions = new Action[](1);
        actions[0].kind = ActionKind.REUSE;
        actions[0].typeId = noticeType;
        actions[0].bodyHashOrRecordId = Keys.record(noticeType, _lane(3));
        _refusedAndUntouched(
            finalSet,
            _one(
                _signed(
                    finalSet,
                    actions,
                    new bytes[](1),
                    _publishProfile(finalSet.expectedExecutionSet)
                )
            )
        );
    }

    // ---- 5. the lane notice is the signed canary --------------------------------------------------------------

    /// The decisive case: a stranger has already published the terminal revision's lane notice. The freeze still
    /// lands, with one shared lane record and a new signed publication of it, beside the native `frozen` one.
    /// Each publication the event names is checked by its own author, proof kind, first row and execution set,
    /// not by the record's first publisher.
    function test_the_lane_notice_is_the_signed_canary_after_a_stranger_published_it() public {
        ActivationSet memory finalSet = _laneRealm();
        uint64 strangers = _nativeNotice(STRANGER, _lane(3));
        bytes32 laneRecord = Keys.record(noticeType, _lane(3));
        bytes32 frozenRecord = Keys.record(noticeType, _notice(ClosureConstants.NOTICE_FROZEN, 3));
        (uint64 admissionsBefore, uint64 recordsBefore,, uint64 before) = hot.counts();
        assertEq(strangers, before, "the stranger's publication is the latest");

        uint64[] memory expected = new uint64[](2);
        expected[0] = before + 1;
        expected[1] = before + 2;
        vm.expectEmit(true, false, false, true, address(controller));
        emit IRealmController.Frozen(
            3, finalSet.expectedExecutionSet, admissionsBefore + 2, expected
        );
        controller.freeze(finalSet, _one(_signedNotice(finalSet, _lane(3))));

        assertTrue(controller.frozen());
        (,,, bool frozen) = hot.control();
        assertTrue(frozen);
        (uint64 admissions, uint64 records,, uint64 publications) = hot.counts();
        assertEq(publications, before + 2, "the native canary and the lane canary");
        assertEq(admissions, admissionsBefore + 2, "one admission each");
        assertEq(records, recordsBefore + 1, "only the frozen notice is a new record");

        // the native canary: the controller's contract principal announces the freeze
        Evidence memory native = _evidence(before + 1);
        assertEq(native.proofKind, 1, "native");
        assertEq(native.principalId, Keys.contractPrincipal(hot.realmOrigin(), address(controller)));
        assertEq(native.leafCount, 1);
        assertEq(native.revision, 3);
        assertEq(native.executionSet, finalSet.expectedExecutionSet);
        AdmissionRow memory nativeRow = _row(native.firstAdmission);
        assertEq(nativeRow.kind, ActionKind.PUBLISH);
        assertEq(nativeRow.a, frozenRecord);

        // the lane canary: the key that pre-signed it, on the secp256k1 lane, one PUBLISH of the lane notice
        Evidence memory lane = _evidence(before + 2);
        assertEq(lane.proofKind, 2, "secp256k1");
        assertEq(lane.principalId, Keys.principal(key), "the signer, not the stranger");
        assertEq(lane.author, key);
        assertEq(lane.leafCount, 1);
        assertEq(lane.revision, 3);
        assertEq(lane.executionSet, finalSet.expectedExecutionSet);
        AdmissionRow memory laneRow = _row(lane.firstAdmission);
        assertEq(laneRow.kind, ActionKind.PUBLISH);
        assertEq(laneRow.publication, before + 2);
        assertEq(laneRow.a, laneRecord);

        // one shared lane record: first published by the stranger, now with two occurrences
        (bytes32 t, uint64 firstAdmission,, uint64 occurrences,) = hot.recordHeader(laneRecord);
        assertEq(t, noticeType);
        assertEq(firstAdmission, _evidence(strangers).firstAdmission, "the stranger's admission");
        assertEq(occurrences, 2);
        assertEq(_evidence(strangers).principalId, Keys.principal(STRANGER));
        assertEq(_evidence(strangers).revision, 2, "published before the freeze");
    }

    function test_the_lane_notice_is_the_signed_canary_on_a_quiet_realm() public {
        ActivationSet memory finalSet = _laneRealm();
        (, uint64 recordsBefore,, uint64 before) = hot.counts();
        controller.freeze(finalSet, _one(_signedNotice(finalSet, _lane(3))));
        assertTrue(controller.frozen());
        (, uint64 records,, uint64 publications) = hot.counts();
        assertEq(publications, before + 2);
        assertEq(records, recordsBefore + 2, "the frozen notice and the lane notice");
        assertEq(_proofKind(before + 2), 2, "secp256k1");
        (,,, uint64 occurrences,) = hot.recordHeader(Keys.record(noticeType, _lane(3)));
        assertEq(occurrences, 1);
    }

    // ---- 6. only this freeze's lane notice, and only it --------------------------------------------------------

    function test_another_revisions_lane_notice_is_refused() public {
        ActivationSet memory finalSet = _laneRealm();
        // the rule admits a lane notice of any revision; the controller wants the terminal one
        _refusedAndUntouched(finalSet, _one(_signedNotice(finalSet, _lane(2))));
        _refusedAndUntouched(finalSet, _one(_signedNotice(finalSet, _lane(4))));
    }

    function test_a_canary_of_two_actions_is_refused() public {
        ActivationSet memory finalSet = _laneRealm();
        Action[] memory actions = new Action[](2);
        bytes[] memory bodies = new bytes[](2);
        bodies[0] = _lane(3);
        bodies[1] = _lane(4);
        bytes32 profile = keccak256(abi.encode(Keys.DOM_PROFILE, finalSet.expectedExecutionSet));
        TypeInfo memory info = registry.typeInfo(noticeType);
        for (uint256 i; i < 2; ++i) {
            actions[i].kind = ActionKind.PUBLISH;
            actions[i].typeId = noticeType;
            actions[i].bodyHashOrRecordId = keccak256(bodies[i]);
            profile = keccak256(
                abi.encode(
                    profile,
                    noticeType,
                    info.mandatory,
                    info.ruleId,
                    info.policyRow,
                    info.policyCodehash,
                    ClosureConstants.ACCEPTOR_GAS_DEFAULT
                )
            );
        }
        assertEq(info.validationGas, 0, "the notice Type uses the default acceptor gas");
        // the first row is the right PUBLISH, so only the evidence count refuses this
        _refusedAndUntouched(finalSet, _one(_signed(finalSet, actions, bodies, profile)));
    }

    /// A pre-signed canary cannot be run early, by a stranger or by anyone: its intent names the terminal execution
    /// set, which is live only inside the freeze. Submitted straight to the ledger before the freeze it is refused
    /// (`E_INTENT(2)`), it lands nothing and it does not spend the signer's nonce; the freeze then passes with the
    /// same bytes.
    function test_a_canary_submitted_before_the_freeze_is_refused_and_the_freeze_still_passes()
        public
    {
        ActivationSet memory finalSet = _laneRealm();
        bytes memory canary = _signedNotice(finalSet, _lane(3));
        assertTrue(
            hot.executionSet() != finalSet.expectedExecutionSet, "the terminal set is not live yet"
        );
        (uint64 admissionsBefore,,, uint64 before) = hot.counts();
        (uint64 nonceBefore,) = hot.nonceOf(Keys.principal(key));

        vm.prank(STRANGER, STRANGER);
        (bool ok, bytes memory ret) = address(ledger).call(canary);
        assertFalse(ok, "the canary does not run before the freeze");
        assertEq(keccak256(ret), keccak256(abi.encodeWithSelector(E_INTENT.selector, uint8(2))));
        (uint64 admissions,,, uint64 publications) = hot.counts();
        assertEq(publications, before, "nothing landed");
        assertEq(admissions, admissionsBefore);
        (uint64 nonce,) = hot.nonceOf(Keys.principal(key));
        assertEq(nonce, nonceBefore, "the signer's nonce is not spent");
        (, uint64 first,,,) = hot.recordHeader(Keys.record(noticeType, _lane(3)));
        assertEq(first, 0, "the lane record does not exist");

        controller.freeze(finalSet, _one(canary));
        assertTrue(controller.frozen());
        assertEq(_proofKind(before + 2), 2, "the same bytes are the lane canary");
        assertEq(hot.executionSet(), finalSet.expectedExecutionSet);
    }

    /// A canary is a call that publishes now, on the signed lane, under the terminal set. A view that only names
    /// an earlier signed publication of the same lane notice is not one: here the key published the terminal
    /// revision's lane notice before the freeze, and `publicationAt` returns that publication's number in the
    /// shape the ledger's own answer has. The controller refuses any call that is not `executeSigned`.
    function test_a_view_that_names_an_earlier_lane_publication_is_refused() public {
        ActivationSet memory live = _withLane(_set(2));
        controller.activate(live);
        ActivationSet memory finalSet = _withLane(_final(3));
        (bool ok, bytes memory ret) = address(ledger).call(_signedNotice(live, _lane(3)));
        assertTrue(ok, "the lane notice lands under the live set");
        (uint64 earlier,) = abi.decode(ret, (uint64, uint64));
        assertEq(_proofKind(earlier), 2, "on the secp256k1 lane");
        assertEq(_evidence(earlier).leafCount, 1);
        assertEq(_row(_evidence(earlier).firstAdmission).a, Keys.record(noticeType, _lane(3)));
        (uint64 named,) = hot.publicationAt(Keys.principal(key), 0);
        assertEq(named, earlier, "the view names it");
        _refusedAndUntouched(
            finalSet, _one(abi.encodeCall(ILedgerHot.publicationAt, (Keys.principal(key), 0)))
        );
    }

    /// The publication must be recorded under its own lane's proof kind (2 for secp256k1). No lane in this build
    /// can record another kind through `executeSigned`, so the controller's read of the evidence word is
    /// answered here with the real word under another kind: 3, what the ERC-1271 lane would record, and 1, the
    /// native lane. Both are refused; with the real word the same canary freezes the Realm.
    function test_a_publication_recorded_under_another_proof_kind_is_refused() public {
        ActivationSet memory finalSet = _laneRealm();
        bytes[] memory canaries = _one(_signedNotice(finalSet, _lane(3)));
        (,,, uint64 before) = hot.counts();
        bytes32 slot = bytes32(Layout.publicationsEvidenceSlot(before + 2));
        // what the kernel records for this canary: run the freeze, read the word, undo
        uint256 snap = vm.snapshotState();
        controller.freeze(finalSet, canaries);
        bytes32 word = hot.extsload(slot);
        vm.revertToState(snap);
        assertEq(uint8(uint256(word) >> 160), 2, "recorded as secp256k1");
        uint8[2] memory others = [uint8(3), 1];
        for (uint256 i; i < 2; ++i) {
            bytes32 other =
                bytes32((uint256(word) & ~(uint256(0xff) << 160)) | (uint256(others[i]) << 160));
            vm.mockCall(
                address(ledger), abi.encodeCall(ILedgerHot.extsload, (slot)), abi.encode(other)
            );
            _refusedAndUntouched(finalSet, canaries);
            vm.clearMockedCalls();
        }
        controller.freeze(finalSet, canaries);
        assertTrue(controller.frozen());
        assertEq(_proofKind(before + 2), 2);
    }

    // ---- 7. a failed rehearsal leaves the Realm as it was, and the owner can still freeze it ------------------

    function test_a_failed_rehearsal_then_a_good_one() public {
        ActivationSet memory finalSet = _laneRealm();
        _refusedAndUntouched(finalSet, _one(_signedNotice(finalSet, _lane(2))));
        // writes still land under the live set, by anyone
        _nativeNotice(STRANGER, _lane(7));
        controller.freeze(finalSet, _one(_signedNotice(finalSet, _lane(3))));
        assertTrue(controller.frozen());
        assertEq(controller.owner(), address(0));
    }

    // ---- 8. the rule, through the ledger: a lane notice says nothing else --------------------------------------

    function test_a_lane_notice_with_a_note_is_refused_by_the_rule() public {
        bytes memory body = abi.encode(ClosureConstants.NOTICE_LANE, uint256(1), bytes("hello"));
        Action[] memory actions = new Action[](1);
        actions[0].kind = ActionKind.PUBLISH;
        actions[0].typeId = noticeType;
        actions[0].bodyHashOrRecordId = keccak256(body);
        bytes[] memory bodies = new bytes[](1);
        bodies[0] = body;
        Native memory ctx;
        vm.prank(STRANGER, STRANGER);
        vm.expectPartialRevert(E_REJECTED.selector);
        ledger.execute(actions, bodies, ctx, "");
    }
}
