// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// KNOWN DEFECT K-2 (tools/RELEASE.md §15, "Found by the 2026-12-04 audit"). A CHARACTERIZATION test: it PINS THE
// CURRENT, WRONG BEHAVIOUR so the defect stays visible and its fix is noticed. A pass here is NOT a passing gate.
// When the finding is fixed, this test MUST be inverted (or replaced by the test of the right behaviour) in the same
// change: a fix that leaves it passing has not fixed the finding.
//
// Written by the auditor as a proof of concept and run unmodified by an independent verifier at main b2b7e21.
//
// What it shows, at b2b7e21: a CUSTOM (grade 2) Type registered before a chain-id change can never be published or
// reused again after the Realm accepts the new chain id (design §8.9, "reopens writes after a fork or renumbering").
//   - TypeRegistry._bindingId folds `block.chainid` at REGISTRATION (src/types/TypeRegistry.sol:319-331) and stores
//     the result in the write-once binding row;
//   - DescribedTypeRule.check recomputes the binding id with `block.chainid` at EVERY acceptance and refuses a
//     difference with E_BINDING(10) (src/types/DescribedTypeRule.sol:132-146);
//   - registerDescribed returns early for an existing row and never rewrites the binding
//     (src/types/TypeRegistry.sol:219-222), so no fresh signature can repair it.
// A STRUCTURAL (grade 1) Type in the same Realm keeps working, which isolates the cause.
//
// Expected to PASS at b2b7e21 (it asserts the behaviour the report describes).

import {DescribedRealm} from "../harness/doubles/DescribedRealm.sol";
import {WrapperBoundPredicate} from "../harness/doubles/DescribedPredicates.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {ExecutionSets} from "../harness/ExecutionSets.sol";
import {ILedgerControl, ActivationSet} from "../../src/interfaces/ILedgerControl.sol";
import {E_BINDING} from "../../src/interfaces/Errors.sol";

contract CustomTypeDeadAfterChainChangePoC is DescribedRealm {
    bytes internal constant HI = hex"00026869"; // one TEXT_LF field: u16 length 2, "hi"
    bytes internal constant OK = hex"00026f6b"; // "ok"
    bytes32[] internal none;

    bytes32 internal structural;
    bytes32 internal custom;
    bytes internal customDescriptor;
    WrapperBoundPredicate internal predicate;

    function setUp() public override {
        super.setUp();
        structural = _register(_structural(_textFields(), 1));
        predicate = new WrapperBoundPredicate(address(rule).codehash, a.k.proxy);
        customDescriptor = _custom(address(predicate), _textFields(), 1);
        custom = _registerCustom(a, customDescriptor, address(predicate));
    }

    function test_custom_type_is_dead_after_an_accepted_chain_id_change() public {
        // both Types work on the genesis chain
        _publish(structural, HI);
        bytes32 customRecord = _publish(custom, HI);

        // the chain is renumbered (or this is the fork side); the controller accepts the new id (design §8.9)
        uint64 fork = uint64(vm.getChainId()) + 1_000;
        vm.chainId(fork);
        a.registry.activate(2);
        ActivationSet memory set = KernelDeploy.genesisSet(
            a.k, address(this), address(a.impl), address(a.g.index), a.g.index.manifestHash()
        );
        set.revision = 2;
        set.acceptedChainId = fork;
        set.expectedExecutionSet = ExecutionSets.executionSet(set, a.k.proxy);
        ILedgerControl(a.k.proxy).activate(set);
        (, uint64 accepted,,) = hot().control();
        assertEq(accepted, fork, "the Realm accepted the new chain id");

        // writes are open again: the structural Type publishes
        _publish(structural, OK);

        // the custom Type is refused, for a new record and for a REUSE of the one it already holds
        _refuse(custom, OK);
        _refused(_one(_reuse(custom, customRecord)), _bodies(""), _rejected(0, custom));
        // the reason, read as the SDK reads it: the wrapper recomputes the binding id under the new chain id
        _expectWrapper(custom, OK, none, abi.encodeWithSelector(E_BINDING.selector, uint8(10)));

        // the creator signs a binding for the new chain id and registers again: the call succeeds and changes nothing
        bytes memory declarationSig = _sign(PK, a.registry.declarationDigest(custom));
        bytes32 newBindingId = _bindingIdAt(fork);
        bytes memory bindingSig = _sign(PK, a.registry.bindingDigest(newBindingId));
        (bytes32 got,) = a.registry
            .registerDescribed(customDescriptor, declarationSig, address(predicate), bindingSig);
        assertEq(got, custom, "re-registration is the idempotent return");
        (,, bytes32 stored) = a.registry.binding(custom);
        assertTrue(stored != newBindingId, "the binding row still names the genesis chain id");
        _refuse(custom, OK);

        // back on the genesis chain id the wrapper would accept again: the chain id is the only cause
        vm.chainId(fork - 1_000);
        _expectWrapper(custom, OK, none, "");
    }

    /// The registry's binding preimage hash for the custom Type under `chainId` (TypeRegistry._bindingId).
    function _bindingIdAt(uint256 chainId) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("efs/described-binding/1"),
                address(rule).codehash,
                chainId,
                address(a.registry),
                custom,
                address(predicate),
                address(predicate).codehash,
                uint256(1),
                key
            )
        );
    }
}
