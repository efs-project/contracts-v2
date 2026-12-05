// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// KNOWN DEFECT K-5 (tools/RELEASE.md §15, "Found by the 2026-12-04 audit"). A CHARACTERIZATION test: it PINS THE
// CURRENT, WRONG BEHAVIOUR so the defect stays visible and its fix is noticed. A pass here is NOT a passing gate.
// When the finding is fixed, this test MUST be inverted (or replaced by the test of the right behaviour) in the same
// change: a fix that leaves it passing has not fixed the finding.
//
// Written by the auditor as a proof of concept and run unmodified by an independent verifier at main b2b7e21.
//
// What it shows, at b2b7e21: design §8.3 step 5g requires, at every activation, that every index unit's `hotAbiId` is
// in the new implementation's `SUPPORTED_HOT_ABI_IDS` "and that list ⊇ the current implementation's list"
// (E_HOT_ABI). `LedgerControl._checkIndex` checks hot-ABI membership only on the NEW-index branch
// (src/core/LedgerControl.sol:305-321); the kept-index branch returns before it (LedgerControl.sol:278-292) and the
// superset rule is not implemented anywhere. So the controller can activate an implementation whose hot ABI id is
// another one while keeping the live index (and every reader) that was built and pinned against the old id.
//   - test_another_hot_abi_is_activated_over_the_kept_index: the activation succeeds and writes continue.
//   - test_the_same_pair_is_refused_when_the_index_is_new: the identical (implementation, index hot ABI) pair is
//     refused E_INDEX_NOT_READY(5) when the index is a candidate, which is the check the kept path skips.
//
// Both are expected to PASS at b2b7e21 (they assert the behaviour the report describes).

import {ControlFixture} from "../harness/ControlFixture.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {PrefixAgreement} from "../harness/doubles/IndexDoubles.sol";
import {LedgerCore} from "../../src/core/LedgerCore.sol";
import {ActivationSet} from "../../src/interfaces/ILedgerControl.sol";
import {Readiness} from "../../src/interfaces/Index.sol";
import {E_INDEX_NOT_READY} from "../../src/interfaces/Errors.sol";

contract KeptIndexHotAbiDriftPoC is ControlFixture {
    bytes32 internal constant ANOTHER_HOT_ABI = keccak256("poc/another-hot-abi");

    /// An implementation over the same three delegates that serves another hot ABI id.
    function _upgradeToAnotherHotAbi() internal returns (ActivationSet memory set) {
        address impl2 = address(
            new LedgerCore(
                address(k.ingress), address(k.applyDelegate), address(k.control), ANOTHER_HOT_ABI
            )
        );
        upgradeProxy(impl2);
        set = nextSet();
        set.components.ledgerImpl = impl2;
        set.components.ledgerImplCodehash = impl2.codehash;
        set = seal(set);
    }

    function test_another_hot_abi_is_activated_over_the_kept_index() public {
        publishMarker("before");
        activate(_upgradeToAnotherHotAbi());
        assertEq(hot.revision(), 2, "activated");
        assertEq(hot.hotAbiId(), ANOTHER_HOT_ABI);
        // the live index was built against the old id, and the new implementation no longer lists it
        Readiness memory r = index.replayReadiness();
        assertEq(r.hotAbiId, KernelDeploy.HOT_ABI_ID);
        bytes32[] memory supported = hot.supportedHotAbiIds();
        for (uint256 i; i < supported.length; ++i) {
            assertTrue(supported[i] != r.hotAbiId, "the index's hot ABI is not supported any more");
        }
        assertEq(hot.index(), address(index), "and it is still the live index");
        publishMarker("after"); // writes run through the mismatched pair
    }

    function test_the_same_pair_is_refused_when_the_index_is_new() public {
        publishMarker("before");
        ActivationSet memory set = _upgradeToAnotherHotAbi();
        // a candidate index with the SAME hot ABI id as the live one
        PrefixAgreement candidate = newIndexDouble(keccak256("poc/manifest"));
        expectActivateRevert(
            withIndex(set, address(candidate)),
            abi.encodeWithSelector(E_INDEX_NOT_READY.selector, uint8(5))
        );
    }
}
