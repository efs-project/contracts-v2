// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// K-2 (issue 37, tools/RELEASE.md "Found by the 2026-12-04 audit"), FIXED. This file tests the REQUIRED behaviour.
//
// The defect: a CUSTOM (grade 2) Type registered before a chain-id change could never be published or reused again
// after the Realm accepted the new chain id (design §8.9, "reopens writes after a fork or renumbering"). The registry
// stored a binding id that held `block.chainid`, the wrapper recomputed it with `block.chainid` at every acceptance,
// and a second registration returned the old row.
//
// The rule now (design §9.3, `src/types/BindingIds.sol`):
//   - the creator SIGNS an authorization id that names the chain id and the registry, as before;
//   - the registry checks that signature once, at the Type's first registration, and only while `block.chainid` is
//     the Realm's accepted chain id; while the two differ, no CUSTOM Type registers under either id;
//   - the registry STORES a binding id with no chain id in it, and the wrapper recomputes that one, so an inherited
//     row keeps accepting after the Realm accepts another chain id, with nothing from the creator;
//   - the row keeps the chain id the signature named (`bindingAuthorization`), as evidence only.
//
// Continuity is tested WITHOUT calling registration again. A second registration of an existing row checks no binding
// signature (it returns the row), so its success is not evidence of a new signature; one test below shows exactly that.
//
// "Two sides" below means two chain ids. Two registries at one address that both run under ONE chain id (a reused id)
// are not told apart by this signature; that is issue 28's subject and is not changed here.

import {DescribedRealm, Realm} from "../harness/doubles/DescribedRealm.sol";
import {
    WrapperBoundPredicate,
    ChainBoundPredicate
} from "../harness/doubles/DescribedPredicates.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {ExecutionSets} from "../harness/ExecutionSets.sol";
import {ILedgerControl, ActivationSet} from "../../src/interfaces/ILedgerControl.sol";
import {TypeInfo} from "../../src/interfaces/ITypeRegistry.sol";
import {Action, Native} from "../../src/interfaces/Actions.sol";
import {ILedger} from "../../src/interfaces/ILedger.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {E_BINDING, E_CHAIN, E_FROZEN} from "../../src/interfaces/Errors.sol";

contract CustomTypeAcrossAChainChange is DescribedRealm {
    bytes internal constant HI = hex"00026869"; // one TEXT_LF field: u16 length 2, "hi"
    bytes internal constant OK = hex"00026f6b"; // "ok"
    bytes internal constant YO = hex"0002796f"; // "yo"
    bytes internal constant NO = hex"00026e6f"; // "no": never admitted in these tests
    uint64 internal constant JUMP = 1_000;
    bytes32[] internal none;

    bytes32 internal structural;
    bytes32 internal custom; // registered on chain X, in setUp
    bytes internal customDescriptor;
    WrapperBoundPredicate internal predicate;

    uint64 internal chainX;
    uint64 internal chainY;

    /// What one side of a split ends with (kept in memory across `vm.revertToState`).
    struct Side {
        address registry;
        bytes32 typeId;
        address custom;
        bytes32 storedBindingId;
        uint64 authorizedChainId;
        bytes32 authorizationId;
    }

    function setUp() public override {
        super.setUp();
        chainX = uint64(vm.getChainId());
        chainY = chainX + JUMP;
        structural = _register(_structural(_textFields(), 1));
        predicate = new WrapperBoundPredicate(address(rule).codehash, a.k.proxy);
        customDescriptor = _custom(address(predicate), _textFields(), 1);
        custom = _registerCustom(a, customDescriptor, address(predicate));
    }

    // ---- the inherited row -------------------------------------------------------------------------------------

    /// X, then a gap where the chain says Y and the Realm still accepts X, then the Realm accepts Y. The Type that
    /// was registered on X keeps its ids and its reads, and publishes, reuses and refuses as before, and nobody signs
    /// or registers anything after the change.
    function test_an_inherited_custom_type_keeps_working_after_the_realm_accepts_another_chain_id()
        public
    {
        TypeInfo memory before = a.registry.typeInfo(custom);
        (address c0, uint8 abi0, bytes32 id0) = a.registry.binding(custom);
        (uint64 on0, bytes32 auth0) = a.registry.bindingAuthorization(custom);
        assertEq(
            id0, _storedBindingId(a, custom, address(predicate)), "the stored id names no chain"
        );
        assertEq(on0, chainX, "the row keeps the chain the signature named");
        assertEq(
            auth0, _authorizationIdAt(a, custom, address(predicate), chainX), "and what was signed"
        );
        assertTrue(id0 != auth0, "the stored id is not what was signed");
        uint64 catalog = a.registry.catalogCount();
        uint64 mutations = a.registry.mutations();

        _publish(structural, HI);
        bytes32 customRecord = _publish(custom, HI);

        // the gap: the chain's id is Y and the Realm has not accepted it. The kernel refuses every write, for every
        // Type; the wrapper, asked directly, still accepts (its compare has no chain in it)
        vm.chainId(chainY);
        _refusedByChain(custom, OK, chainX, chainY);
        _refusedByChain(structural, OK, chainX, chainY);
        _expectWrapper(custom, OK, none, "");

        _acceptChain(a, chainY, 2);

        // nothing in the registry moved: same ids, same reads, no new row, no creator
        TypeInfo memory afterwards = a.registry.typeInfo(custom);
        assertEq(keccak256(abi.encode(afterwards)), keccak256(abi.encode(before)), "typeInfo");
        (address c1, uint8 abi1, bytes32 id1) = a.registry.binding(custom);
        assertEq(c1, c0);
        assertEq(abi1, abi0);
        assertEq(id1, id0, "the stored binding id");
        (uint64 on1, bytes32 auth1) = a.registry.bindingAuthorization(custom);
        assertEq(on1, chainX, "still says it was authorized on X");
        assertEq(auth1, auth0);
        assertEq(a.registry.catalogCount(), catalog);
        assertEq(a.registry.mutations(), mutations + 1, "only activate(2) moved the registry");

        // it publishes a new record, reuses the one it held, and its predicate still refuses what it refuses
        _publish(structural, OK);
        bytes32 second = _publish(custom, OK);
        assertTrue(second != customRecord);
        _exec(a, _one(_reuse(custom, customRecord)), _bodies(""));
        (,,, uint64 occurrences,) = hot().recordHeader(customRecord);
        assertEq(occurrences, 2, "the held record was reused");
        predicate.setMode(predicate.REFUSE());
        _refuse(custom, YO);
        predicate.setMode(predicate.ACCEPT());
        _publish(custom, YO);

        // the old side is closed for this Realm: under chain id X the kernel refuses, for every Type
        vm.chainId(chainX);
        _refusedByChain(custom, NO, chainY, chainX);
        _refusedByChain(structural, NO, chainY, chainX);
    }

    /// A predicate that reads the chain id itself is a different thing from the wrapper's binding compare: its Type
    /// stops after the change because ITS rule says so, as a rejection, and the wrapper's own checks all pass.
    function test_a_chain_sensitive_predicate_refuses_by_its_own_rule() public {
        ChainBoundPredicate bound = new ChainBoundPredicate();
        bytes32 t = _registerCustom(a, _custom(address(bound), _textFields(), 1), address(bound));
        _publish(t, HI);
        vm.chainId(chainY);
        _acceptChain(a, chainY, 2);
        _publish(custom, OK); // the wrapper and a chain-blind predicate carry on
        _refuse(t, OK); // E_REJECTED: the predicate said no
        _expectWrapper(t, OK, none, _rejected(0, t)); // and it is not E_BINDING(10)
        assertEq(bound.homeChainId(), chainX);
    }

    // ---- first registrations -----------------------------------------------------------------------------------

    /// In the gap a first CUSTOM registration is refused whichever chain id the creator signed for, and leaves
    /// nothing. After the Realm accepts Y, the signature for X is refused and the signature for Y registers.
    function test_a_first_custom_registration_waits_for_the_accepted_chain_id() public {
        WrapperBoundPredicate fresh = new WrapperBoundPredicate(address(rule).codehash, a.k.proxy);
        bytes memory d = _custom(address(fresh), _textFields(), 1);
        (bytes32 t, bytes memory declarationSig) = _declare(a, d); // the descriptor blob is in the store
        bytes memory forX =
            _sign(PK, a.registry.bindingDigest(_authorizationIdAt(a, t, address(fresh), chainX)));
        bytes memory forY =
            _sign(PK, a.registry.bindingDigest(_authorizationIdAt(a, t, address(fresh), chainY)));

        vm.chainId(chainY);
        bytes32 untouched = _registryState(a, t);
        bytes memory wrongChain = abi.encodeWithSelector(E_CHAIN.selector, chainX, chainY);
        vm.expectRevert(wrongChain);
        a.registry.registerDescribed(d, declarationSig, address(fresh), forX);
        vm.expectRevert(wrongChain);
        a.registry.registerDescribed(d, declarationSig, address(fresh), forY);
        assertEq(_registryState(a, t), untouched, "neither attempt left anything");
        // the gate is this one case: the other grades register in the gap as they always did
        _register(_structural(_textFields(), 1));
        // and an existing CUSTOM row still answers its idempotent return
        a.registry
            .registerDescribed(
                customDescriptor,
                _sign(PK, a.registry.declarationDigest(custom)),
                address(predicate),
                ""
            );

        _acceptChain(a, chainY, 2);
        untouched = _registryState(a, t);
        vm.expectRevert(abi.encodeWithSelector(E_BINDING.selector, uint8(5)));
        a.registry.registerDescribed(d, declarationSig, address(fresh), forX);
        assertEq(_registryState(a, t), untouched, "the signature for X registers nothing on Y");
        (bytes32 got,) = a.registry.registerDescribed(d, declarationSig, address(fresh), forY);
        assertEq(got, t);
        (uint64 on, bytes32 auth) = a.registry.bindingAuthorization(t);
        assertEq(on, chainY, "authorized on Y");
        assertEq(auth, _authorizationIdAt(a, t, address(fresh), chainY));
        (,, bytes32 stored) = a.registry.binding(t);
        assertEq(stored, _storedBindingId(a, t, address(fresh)));
        _publish(t, HI);
    }

    /// A second registration of an existing row returns it and checks no binding signature. So a retry that
    /// succeeds, on any chain and with any bytes in the signature argument, is not evidence that the creator signed
    /// again: the row still says where its one signature was made.
    function test_a_successful_retry_is_not_a_new_signature() public {
        vm.chainId(chainY);
        _acceptChain(a, chainY, 2);
        bytes32 untouched = _registryState(a, custom);
        bytes memory declarationSig = _sign(PK, a.registry.declarationDigest(custom));
        bytes[3] memory sigs = [
            _sign(
                PK,
                a.registry.bindingDigest(_authorizationIdAt(a, custom, address(predicate), chainY))
            ),
            _sign(0xB0B, keccak256("not the creator, not a binding")),
            bytes("")
        ];
        for (uint256 i; i < sigs.length; ++i) {
            (bytes32 got,) = a.registry
                .registerDescribed(customDescriptor, declarationSig, address(predicate), sigs[i]);
            assertEq(got, custom, "the idempotent return");
            assertEq(_registryState(a, custom), untouched, "and nothing was written");
        }
        (uint64 on,) = a.registry.bindingAuthorization(custom);
        assertEq(on, chainX, "the row was authorized on X, once");
    }

    // ---- two sides of a split ----------------------------------------------------------------------------------

    /// One registry address, two histories: the chain splits before a creator registers a Type. On side X the
    /// creator registers with a signature for X; on side Y, after that side's Realm accepts Y, the signature for X
    /// is refused and the creator registers with a signature for Y. Each side has its own consent. The stored
    /// binding id is the same word on both, which is why it is documented as describing the binding and proving
    /// neither consent nor which history a row belongs to: the authorized chain id tells the sides apart.
    function test_two_sides_of_a_split_each_need_their_own_signature() public {
        WrapperBoundPredicate fresh = new WrapperBoundPredicate(address(rule).codehash, a.k.proxy);
        bytes memory d = _custom(address(fresh), _textFields(), 1);
        (bytes32 t, bytes memory declarationSig) = _declare(a, d); // the descriptor blob is in the store
        bytes memory forX =
            _sign(PK, a.registry.bindingDigest(_authorizationIdAt(a, t, address(fresh), chainX)));
        bytes memory forY =
            _sign(PK, a.registry.bindingDigest(_authorizationIdAt(a, t, address(fresh), chainY)));
        uint256 split = vm.snapshotState();

        // side X: nothing changes
        a.registry.registerDescribed(d, declarationSig, address(fresh), forX);
        _publish(t, HI);
        Side memory x = _side(t);

        // side Y: the same contracts at the same addresses, with none of side X's history
        assertTrue(vm.revertToState(split));
        assertEq(a.registry.typeInfo(t).grade, 0, "side Y never saw side X's registration");
        vm.chainId(chainY);
        _acceptChain(a, chainY, 2);
        vm.expectRevert(abi.encodeWithSelector(E_BINDING.selector, uint8(5)));
        a.registry.registerDescribed(d, declarationSig, address(fresh), forX);
        a.registry.registerDescribed(d, declarationSig, address(fresh), forY);
        _publish(t, HI);
        Side memory y = _side(t);

        assertEq(x.registry, y.registry, "one registry address");
        assertEq(x.typeId, y.typeId, "one Type id");
        assertEq(x.custom, y.custom, "one predicate address");
        assertEq(x.storedBindingId, y.storedBindingId, "one stored binding id: it names no chain");
        assertEq(x.authorizedChainId, chainX);
        assertEq(y.authorizedChainId, chainY);
        assertTrue(x.authorizationId != y.authorizationId, "two signed messages");
    }

    // ---- a frozen Realm -----------------------------------------------------------------------------------------

    /// A frozen Realm cannot accept another chain id, so after the chain's id changes it never takes a first
    /// CUSTOM registration again: the gate has no later. The row registered before keeps its ids and its reads.
    /// The registry's own activation is refused first (it needs an unfrozen Realm); the kernel's would be too.
    function test_a_frozen_realm_never_accepts_another_chain_id() public {
        WrapperBoundPredicate fresh = new WrapperBoundPredicate(address(rule).codehash, a.k.proxy);
        bytes memory d = _custom(address(fresh), _textFields(), 1);
        (bytes32 t, bytes memory declarationSig) = _declare(a, d);
        bytes memory forX =
            _sign(PK, a.registry.bindingDigest(_authorizationIdAt(a, t, address(fresh), chainX)));
        bytes memory forY =
            _sign(PK, a.registry.bindingDigest(_authorizationIdAt(a, t, address(fresh), chainY)));
        Side memory before = _side(custom);

        // freeze on X: the terminal set of revision 2
        a.registry.activate(2);
        ActivationSet memory terminal = _setFor(a, chainX, 2);
        terminal.dependencyRoot = keccak256("frozen/dependencies");
        terminal.expectedExecutionSet = ExecutionSets.executionSet(terminal, a.k.proxy);
        ILedgerControl(a.k.proxy).freeze(terminal);
        (,,, bool frozen) = hot().control();
        assertTrue(frozen);

        vm.chainId(chainY);
        // the Realm cannot follow: neither the registry nor the kernel activates again
        vm.expectRevert(E_FROZEN.selector);
        a.registry.activate(3);
        ActivationSet memory next = _setFor(a, chainY, 3);
        next.expectedExecutionSet = ExecutionSets.executionSet(next, a.k.proxy);
        vm.expectRevert(E_FROZEN.selector);
        ILedgerControl(a.k.proxy).activate(next);
        (, uint64 accepted,,) = hot().control();
        assertEq(accepted, chainX, "still accepts X");

        // so a first CUSTOM registration is refused for good, whichever chain id was signed
        bytes32 untouched = _registryState(a, t);
        bytes memory wrongChain = abi.encodeWithSelector(E_CHAIN.selector, chainX, chainY);
        vm.expectRevert(wrongChain);
        a.registry.registerDescribed(d, declarationSig, address(fresh), forX);
        vm.expectRevert(wrongChain);
        a.registry.registerDescribed(d, declarationSig, address(fresh), forY);
        assertEq(_registryState(a, t), untouched);

        // the row made before the freeze is as it was, and no write lands under the old domain
        Side memory after_ = _side(custom);
        assertEq(keccak256(abi.encode(after_)), keccak256(abi.encode(before)));
        _refusedByChain(custom, OK, chainX, chainY);
    }

    // ---- helpers -----------------------------------------------------------------------------------------------

    function _side(bytes32 t) internal view returns (Side memory s) {
        s.registry = address(a.registry);
        s.typeId = t;
        (s.custom,, s.storedBindingId) = a.registry.binding(t);
        (s.authorizedChainId, s.authorizationId) = a.registry.bindingAuthorization(t);
    }

    /// Everything the registry holds that a registration of `t` could move.
    function _registryState(Realm memory x, bytes32 t) internal view returns (bytes32) {
        (address c, uint8 abi_, bytes32 id) = x.registry.binding(t);
        (uint64 on, bytes32 auth) = x.registry.bindingAuthorization(t);
        (address dk, bool installed, bytes32 dsig) = x.registry.declaration(t);
        return keccak256(
            abi.encode(
                x.registry.typeInfo(t),
                c,
                abi_,
                id,
                on,
                auth,
                dk,
                installed,
                dsig,
                x.registry.catalogCount(),
                x.registry.mutations()
            )
        );
    }

    /// The controller accepts `chainId` at `revision` (design §8.9): the registry and the kernel move together.
    function _setFor(Realm memory x, uint64 chainId, uint32 revision)
        internal
        view
        returns (ActivationSet memory set)
    {
        set = KernelDeploy.genesisSet(
            x.k, address(this), address(x.impl), address(x.g.index), x.g.index.manifestHash()
        );
        set.revision = revision;
        set.acceptedChainId = chainId;
    }

    function _acceptChain(Realm memory x, uint64 chainId, uint32 revision) internal {
        x.registry.activate(revision);
        ActivationSet memory set = _setFor(x, chainId, revision);
        set.expectedExecutionSet = ExecutionSets.executionSet(set, x.k.proxy);
        ILedgerControl(x.k.proxy).activate(set);
        (, uint64 accepted,,) = hot().control();
        assertEq(accepted, chainId, "the Realm accepted the chain id");
    }

    /// One PUBLISH refused by the kernel's chain gate, before any Type is asked.
    function _refusedByChain(bytes32 typeId, bytes memory body, uint64 accepted, uint64 actual)
        internal
    {
        Action[] memory acts = _one(_pub(typeId, body));
        bytes[] memory bodies = _bodies(body);
        Native memory n = _native(a);
        vm.expectRevert(abi.encodeWithSelector(E_CHAIN.selector, accepted, actual));
        ILedger(a.k.proxy).execute(acts, bodies, n, "");
        (, uint64 first,,,) = hot().recordHeader(Keys.recordFromHash(typeId, keccak256(body)));
        assertEq(first, 0, "nothing landed");
    }
}
