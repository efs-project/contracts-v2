// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

// K-4: out-of-budget refusals must stay typed and independent of batch shape (tools/RELEASE.md §15).

import {KernelFixture} from "../harness/KernelFixture.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {Action} from "../../src/interfaces/Actions.sol";
import {Limits} from "../../src/interfaces/Limits.sol";
import {ILedger} from "../../src/interfaces/ILedger.sol";
import {TypeInfo} from "../../src/interfaces/ITypeRegistry.sol";
import {E_GAS, E_REF} from "../../src/interfaces/Errors.sol";

contract LimitsAndGasTest is KernelFixture {
    function test_low_gas_at_the_acceptor_is_E_GAS_with_zero_available() public {
        bytes memory body = "poc/body";
        Action[] memory a = _acts(_publish(TYPE_OK, body));
        bytes memory data = abi.encodeCall(
            ILedger.execute, (a, _bodies(1, 0, body), _native(_nonce(principal)), "")
        );

        // Sweep up through outright OOG into the rule's gas check. At least one point must
        // have reached the check with less than kernelTail left, without panicking.
        bytes memory zero =
            abi.encodeWithSelector(E_GAS.selector, uint8(0), uint32(300_000), uint32(0));
        bool seen;
        for (uint256 g = 50_000; g <= 3_000_000; g += 2_500) {
            (bool ok, bytes memory err) = k.proxy.call{gas: g}(data);
            assertFalse(ok);
            assertTrue(bytes4(err) != 0x4e487b71, "unexpected Panic");
            if (keccak256(err) == keccak256(zero)) {
                seen = true;
                break;
            }
        }
        assertTrue(seen, "missed the rule's low-gas check");
        assertEq(_nonce(principal), 0);
    }

    bytes32 internal constant TWO = keccak256("poc/type/two-refs");

    function _lowerLimit() internal returns (bytes memory body) {
        // two records to reference
        bytes[] memory targets = new bytes[](2);
        targets[0] = "poc/target/0";
        targets[1] = "poc/target/1";
        _exec(_acts(_publish(TYPE_OK, targets[0]), _publish(TYPE_OK, targets[1])), targets);
        // a Type whose bodies begin with two references of any Type
        TypeInfo memory info = _nativeType(address(acceptAll));
        info.refCount = 2;
        _registerType(TWO, info, new bytes32[](2));
        body = bytes.concat(_rid(TYPE_OK, targets[0]), _rid(TYPE_OK, targets[1]), "payload");

        _exec(_acts(_publish(TWO, body)), _bodies(1, 0, body));
        Limits memory l = KernelDeploy.s1Limits();
        l.maxRefs = 1;
        _activateNext(index, l);
    }

    function _tooMany(uint8 leaf) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(E_REF.selector, leaf, uint8(1), uint8(5));
    }

    function test_maxRefs_on_publish() public {
        bytes memory body = bytes.concat(_lowerLimit(), "fresh");
        _expectNoChange(_acts(_publish(TWO, body)), _bodies(1, 0, body), _tooMany(0));
    }

    function test_maxRefs_before_ref_resolution() public {
        _lowerLimit();
        _expectNoChange(_acts(_publish(TWO, "short")), _bodies(1, 0, "short"), _tooMany(0));
    }

    function test_maxRefs_on_reuse_of_existing_record() public {
        bytes32 id = _rid(TWO, _lowerLimit());
        _expectNoChange(_acts(_reuse(TWO, id)), _bodies(1), _tooMany(0));
        (bytes32 typeId,,,,) = hot.recordHeader(id);
        assertEq(typeId, TWO);
    }

    function test_maxRefs_cannot_borrow_another_leafs_capacity() public {
        bytes memory body = bytes.concat(_lowerLimit(), "fresh");
        _expectNoChange(
            _acts(_create(keccak256("poc/salt")), _publish(TWO, body)),
            _bodies(2, 1, body),
            _tooMany(1)
        );
    }
}
