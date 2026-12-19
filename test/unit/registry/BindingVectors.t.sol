// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {BindingIds} from "../../../src/types/BindingIds.sol";
import {TypeRegistry} from "../../../src/types/TypeRegistry.sol";

/// @notice Asserts test/vectors/bindings.json (`efs/vectors/bindings/1`, written in JS by tools/binding-vectors.mjs)
///         against the contracts: for every case the id a creator signs (`BindingIds.authorizationId`), the digest of
///         it (`TypeRegistry.bindingDigest`) and the id a registry stores (`BindingIds.bindingId`), and the domains.
///         The SDK reproduces the same file. `DescribedTypeRule` recomputes the stored id through the same library
///         (`test/security/WrapperContext.t.sol`, `test/known/K2_CustomTypeAfterChainChange.t.sol`).
contract BindingVectorsTest is Test {
    string internal json;
    TypeRegistry internal registry;

    function setUp() public {
        json = vm.readFile(string.concat(vm.projectRoot(), "/test/vectors/bindings.json"));
        registry = new TypeRegistry(address(1)); // the implementation: its pure functions and constants are enough
    }

    function _at(uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(".cases[", vm.toString(i), "].", field);
    }

    function test_header_and_domains() public view {
        assertEq(vm.parseJsonString(json, ".schema"), "efs/vectors/bindings/1");
        bytes32 authorization = vm.parseJsonBytes32(json, ".domains.authorization.id");
        bytes32 stored = vm.parseJsonBytes32(json, ".domains.bindingId.id");
        assertEq(authorization, BindingIds.AUTHORIZATION_DOMAIN);
        assertEq(stored, BindingIds.BINDING_ID_DOMAIN);
        // the registry's one getter is the domain of what a creator signs, under its old name
        assertEq(authorization, registry.BINDING_DOMAIN());
        assertEq(
            authorization,
            keccak256(bytes(vm.parseJsonString(json, ".domains.authorization.preimage")))
        );
        assertEq(stored, keccak256(bytes(vm.parseJsonString(json, ".domains.bindingId.preimage"))));
        assertTrue(authorization != stored, "two domains");
        assertEq(
            vm.parseJsonBytes32(json, ".domains.bindingTypehash.id"), registry.BINDING_TYPEHASH()
        );
        assertEq(
            vm.parseJsonBytes32(json, ".domains.declarationDomainSeparator"),
            registry.DECLARATION_DOMAIN_SEPARATOR()
        );
    }

    function test_every_case() public view {
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(".cases[", vm.toString(n), "]"))) ++n;
        assertEq(n, 9);
        for (uint256 i; i < n; ++i) {
            bytes32 wrapperCodehash = vm.parseJsonBytes32(json, _at(i, "wrapperCodehash"));
            uint256 chainId = vm.parseJsonUint(json, _at(i, "chainId"));
            address registryAddress = vm.parseJsonAddress(json, _at(i, "registry"));
            bytes32 typeId = vm.parseJsonBytes32(json, _at(i, "typeId"));
            address custom = vm.parseJsonAddress(json, _at(i, "custom"));
            bytes32 customHash = vm.parseJsonBytes32(json, _at(i, "customHash"));
            uint256 customAbi = vm.parseJsonUint(json, _at(i, "customAbi"));
            address key = vm.parseJsonAddress(json, _at(i, "key"));
            bytes32 authorizationId = BindingIds.authorizationId(
                wrapperCodehash,
                chainId,
                registryAddress,
                typeId,
                custom,
                customHash,
                customAbi,
                key
            );
            bytes32 bindingId = BindingIds.bindingId(
                wrapperCodehash, registryAddress, typeId, custom, customHash, customAbi, key
            );
            string memory label = vm.parseJsonString(json, _at(i, "label"));
            assertEq(authorizationId, vm.parseJsonBytes32(json, _at(i, "authorizationId")), label);
            assertEq(
                registry.bindingDigest(authorizationId),
                vm.parseJsonBytes32(json, _at(i, "digest")),
                label
            );
            assertEq(bindingId, vm.parseJsonBytes32(json, _at(i, "bindingId")), label);
            assertTrue(authorizationId != bindingId, label);
        }
        // cases 0 to 2 differ in the chain id alone: three signed messages, one stored id
        bytes32 stored0 = vm.parseJsonBytes32(json, _at(0, "bindingId"));
        assertEq(vm.parseJsonBytes32(json, _at(1, "bindingId")), stored0);
        assertEq(vm.parseJsonBytes32(json, _at(2, "bindingId")), stored0);
        assertTrue(
            vm.parseJsonBytes32(json, _at(0, "authorizationId"))
                != vm.parseJsonBytes32(json, _at(1, "authorizationId"))
        );
        // every other case changes one input and both ids move
        for (uint256 i = 3; i < 8; ++i) {
            assertTrue(vm.parseJsonBytes32(json, _at(i, "bindingId")) != stored0, "stored id moves");
        }
    }
}
