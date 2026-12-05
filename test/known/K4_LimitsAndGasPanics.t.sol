// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// KNOWN DEFECT K-4 (tools/RELEASE.md §15, "Found by the 2026-12-04 audit"). A CHARACTERIZATION test: it PINS THE
// CURRENT, WRONG BEHAVIOUR so the defect stays visible and its fix is noticed. A pass here is NOT a passing gate.
// When the finding is fixed, this test MUST be inverted (or replaced by the test of the right behaviour) in the same
// change: a fix that leaves it passing has not fixed the finding.
//
// Written by the auditor as a proof of concept and run unmodified by an independent verifier at main b2b7e21.
//
// What it shows, at b2b7e21:
//   1. test_low_gas_at_the_acceptor_is_Panic_0x11_not_E_GAS: `LedgerIngress._accept` computes
//      `(gasleft() - kernelTail) * 63 / 64` with a checked subtraction (src/core/LedgerIngress.sol:724). A
//      publication that reaches its first acceptor with less than `limits.kernelTail` (20,000) gas left is refused
//      with `Panic(0x11)`, not with `E_GAS(leaf, needed, available)`. The kernel guards the same subtraction in
//      `_notifyIndex` (LedgerCore.sol:561) and `_final` (LedgerCore.sol:591); `_accept` is the one place it does
//      not. The test finds the lowest gas at which the refusal is E_GAS and then looks just below it.
//   2. test_maxRefs_is_a_buffer_size_not_a_limit: `limits.maxRefs` is read once, to size the publication's refs
//      buffer `n * maxRefs` (LedgerCore.sol:262); no check compares a Type's reference count with it. Under an
//      activated `maxRefs = 1`, a lone PUBLISH of a two-reference Type reverts `Panic(0x32)` (LedgerCore.sol:437),
//      and the same leaf behind one CREATE is admitted, because the buffer is then two words.
//
// Both are expected to PASS at b2b7e21 (they assert the behaviour the report describes).

import {stdError} from "forge-std/StdError.sol";
import {KernelFixture} from "../harness/KernelFixture.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {Action} from "../../src/interfaces/Actions.sol";
import {Limits} from "../../src/interfaces/Limits.sol";
import {ILedger} from "../../src/interfaces/ILedger.sol";
import {TypeInfo} from "../../src/interfaces/ITypeRegistry.sol";
import {E_GAS} from "../../src/interfaces/Errors.sol";

contract LimitsAndGasPanicsPoC is KernelFixture {
    bytes4 internal constant PANIC = 0x4e487b71; // Panic(uint256)

    function _try(bytes memory data, uint256 gas_)
        internal
        returns (bool ok, bytes4 selector, uint256 word)
    {
        bytes memory err;
        (ok, err) = k.proxy.call{gas: gas_}(data);
        if (!ok && err.length >= 4) selector = bytes4(err);
        if (!ok && err.length >= 36) {
            assembly ("memory-safe") {
                word := mload(add(err, 36))
            }
        }
    }

    function test_low_gas_at_the_acceptor_is_Panic_0x11_not_E_GAS() public {
        bytes memory body = "poc/body";
        Action[] memory a = _acts(_publish(TYPE_OK, body));
        bytes memory data = abi.encodeCall(
            ILedger.execute, (a, _bodies(1, 0, body), _native(_nonce(principal)), "")
        );

        // 1. the lowest gas, to 5,000, at which the acceptor's floor answers E_GAS
        uint256 floorGas;
        for (uint256 g = 50_000; g <= 3_000_000; g += 5_000) {
            (bool ok, bytes4 selector,) = _try(data, g);
            if (selector == E_GAS.selector) {
                floorGas = g;
                break;
            }
            assertFalse(ok, "the publication landed before any E_GAS: the sweep is too coarse");
        }
        assertGt(floorGas, 0, "no E_GAS seen below 3M gas");

        // 2. the 40,000 gas below it, in steps of 250: Panic(0x11) from the checked, unguarded subtraction
        uint256 panics;
        uint256 lowest;
        uint256 highest;
        for (uint256 g = floorGas; g > floorGas - 40_000; g -= 250) {
            (bool ok, bytes4 selector, uint256 code) = _try(data, g);
            assertFalse(ok);
            if (selector == PANIC && code == 0x11) {
                ++panics;
                if (highest == 0) highest = g;
                lowest = g;
            }
        }
        emit log_named_uint("lowest gas answering E_GAS (to 5,000)", floorGas);
        emit log_named_uint("gas points answering Panic(0x11)", panics);
        emit log_named_uint("lowest such gas", lowest);
        emit log_named_uint("highest such gas", highest);
        assertGt(
            panics, 0, "a publication short of gas at the acceptor was refused with Panic(0x11)"
        );
        // nothing landed
        assertEq(_nonce(principal), 0);
    }

    function test_maxRefs_is_a_buffer_size_not_a_limit() public {
        // two records to reference
        bytes[] memory targets = new bytes[](2);
        targets[0] = "poc/target/0";
        targets[1] = "poc/target/1";
        _exec(_acts(_publish(TYPE_OK, targets[0]), _publish(TYPE_OK, targets[1])), targets);
        // a Type whose bodies begin with two references of any Type
        bytes32 two = keccak256("poc/type/two-refs");
        TypeInfo memory info = _nativeType(address(acceptAll));
        info.refCount = 2;
        _registerType(two, info, new bytes32[](2));
        bytes memory body =
            bytes.concat(_rid(TYPE_OK, targets[0]), _rid(TYPE_OK, targets[1]), "payload");

        // an activation lowers maxRefs to 1: nothing refuses it (LedgerControl._checkLimits checks maxActions only)
        Limits memory l = KernelDeploy.s1Limits();
        l.maxRefs = 1;
        _activateNext(index, l);

        // alone, the leaf overruns the one-word refs buffer: an untyped Panic(0x32), no E_REF, no E_BATCH_SHAPE
        _expectNoChange(_acts(_publish(two, body)), _bodies(1, 0, body), stdError.indexOOBError);

        // behind one CREATE the buffer is 2 x 1 words and the same leaf is admitted: maxRefs limits nothing
        _exec(_acts(_create(keccak256("poc/salt")), _publish(two, body)), _bodies(2, 1, body));
        (bytes32 typeId,,,,) = hot.recordHeader(_rid(two, body));
        assertEq(typeId, two, "the two-reference record was admitted under maxRefs = 1");
    }
}
