// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// K-5: upgrades must preserve every supported hot ABI (tools/RELEASE.md §15).

import {ControlFixture} from "../harness/ControlFixture.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {PrefixAgreement} from "../harness/doubles/IndexDoubles.sol";
import {LedgerCore} from "../../src/core/LedgerCore.sol";
import {ActivationSet} from "../../src/interfaces/ILedgerControl.sol";
import {Readiness} from "../../src/interfaces/Index.sol";
import {E_HOT_ABI, E_INDEX_NOT_READY, E_PIN} from "../../src/interfaces/Errors.sol";

contract HotAbiContinuityTest is ControlFixture {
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

    function test_kept_index_cannot_lose_the_previous_hot_abi() public {
        publishMarker("before");
        address old = liveImplementation();
        expectActivateRevert(
            _upgradeToAnotherHotAbi(), abi.encodeWithSelector(E_HOT_ABI.selector, old)
        );
        assertEq(hot.revision(), 1);
    }

    function test_even_a_new_index_matching_the_upgrade_cannot_drop_the_previous_hot_abi() public {
        publishMarker("before");
        address old = liveImplementation();
        ActivationSet memory set = _upgradeToAnotherHotAbi();
        PrefixAgreement candidate = newIndexDouble(keccak256("poc/manifest"));
        Readiness memory r = liveReadiness(candidate);
        r.hotAbiId = ANOTHER_HOT_ABI;
        candidate.setReadiness(r);
        expectActivateRevert(
            withIndex(set, address(candidate)), abi.encodeWithSelector(E_HOT_ABI.selector, old)
        );
    }

    function test_previous_implementation_is_codehash_pinned() public {
        address old = liveImplementation();
        ActivationSet memory set = _upgradeToAnotherHotAbi();
        // The substitute would claim to support only the new ID.
        vm.etch(old, set.components.ledgerImpl.code);
        expectActivateRevert(set, abi.encodeWithSelector(E_PIN.selector, old, uint8(14)));
    }

    function test_even_a_nonprimary_hot_abi_must_survive() public {
        address old = liveImplementation();
        ActivationSet memory set = nextSet();
        address impl2 = deploySecondImplementation();
        upgradeProxy(impl2);
        set.components.ledgerImpl = impl2;
        set.components.ledgerImplCodehash = impl2.codehash;
        // Model a future predecessor that served more than one ID.
        bytes32[] memory ids = new bytes32[](2);
        ids[0] = KernelDeploy.HOT_ABI_ID;
        ids[1] = ANOTHER_HOT_ABI;
        vm.mockCall(old, abi.encodeCall(LedgerCore.supportedHotAbiIds, ()), abi.encode(ids));
        expectActivateRevert(seal(set), abi.encodeWithSelector(E_HOT_ABI.selector, old));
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
