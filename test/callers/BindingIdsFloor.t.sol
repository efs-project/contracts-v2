// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {Test} from "forge-std/Test.sol";
import {Calls_authorizationId, Calls_bindingId} from "./BindingIdsCallers.sol";

/// @notice test/vectors/bindings.json against `BindingIds` as a consumer calls it (issue 54): through the
///         one-function callers, at whatever compiler and code generator this file is built with. The `callers`
///         profile builds and runs it at the pragma floor without via-IR; the ordinary test run builds and runs the
///         same file at the release compiler with via-IR. `test/unit/registry/BindingVectors.t.sol` holds the
///         registry's own use of the library to the same file.
contract BindingIdsFloorTest is Test {
    /// One case of the file. A struct, because this test is itself built without via-IR and the eight values do
    /// not fit beside a test's own locals on the stack.
    struct Case {
        bytes32 wrapperCodehash;
        uint256 chainId;
        address registry;
        bytes32 typeId;
        address custom;
        bytes32 customHash;
        uint256 customAbi;
        address key;
    }

    string internal json;

    function setUp() public {
        json = vm.readFile(string.concat(vm.projectRoot(), "/test/vectors/bindings.json"));
    }

    function test_the_nine_vectors_from_a_consumer_call() public {
        assertEq(vm.parseJsonString(json, ".schema"), "efs/vectors/bindings/1");
        Calls_authorizationId signed = new Calls_authorizationId();
        Calls_bindingId stored = new Calls_bindingId();
        uint256 n;
        while (vm.keyExistsJson(json, _at(n, "label"))) ++n;
        assertEq(n, 9);
        for (uint256 i; i < n; ++i) {
            Case memory c = _case(i);
            assertEq(
                signed.call(
                    c.wrapperCodehash,
                    c.chainId,
                    c.registry,
                    c.typeId,
                    c.custom,
                    c.customHash,
                    c.customAbi,
                    c.key
                ),
                vm.parseJsonBytes32(json, _at(i, "authorizationId")),
                "what the creator signs"
            );
            assertEq(
                stored.call(
                    c.wrapperCodehash,
                    c.registry,
                    c.typeId,
                    c.custom,
                    c.customHash,
                    c.customAbi,
                    c.key
                ),
                vm.parseJsonBytes32(json, _at(i, "bindingId")),
                "what the registry stores"
            );
        }
    }

    function _at(uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(".cases[", vm.toString(i), "].", field);
    }

    function _case(uint256 i) internal view returns (Case memory c) {
        c.wrapperCodehash = vm.parseJsonBytes32(json, _at(i, "wrapperCodehash"));
        c.chainId = vm.parseJsonUint(json, _at(i, "chainId"));
        c.registry = vm.parseJsonAddress(json, _at(i, "registry"));
        c.typeId = vm.parseJsonBytes32(json, _at(i, "typeId"));
        c.custom = vm.parseJsonAddress(json, _at(i, "custom"));
        c.customHash = vm.parseJsonBytes32(json, _at(i, "customHash"));
        c.customAbi = vm.parseJsonUint(json, _at(i, "customAbi"));
        c.key = vm.parseJsonAddress(json, _at(i, "key"));
    }
}
