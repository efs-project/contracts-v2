// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {GatedPoll} from "../src/GatedPoll.sol";
import {BiomapperGate} from "../src/gates/BiomapperGate.sol";
import {GatedPollTest} from "./GatedPoll.t.sol";
import {GatesTest} from "./Gates.t.sol";
import {Vm} from "forge-std/Vm.sol";

/// The bytes a deployment sends are the committed ones in artifacts/poll-artifacts.json, not what this compiler run
/// produces. These suites run every test of GatedPoll.t.sol and Gates.t.sol against contracts deployed from that
/// committed creation code, and check that the runtime each one leaves is the runtime code hash the file publishes.
library Published {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    string private constant FILE = "artifacts/poll-artifacts.json";

    function creation(string memory name) internal view returns (bytes memory) {
        return VM.parseJsonBytes(VM.readFile(FILE), string.concat(".contracts.", name, ".creation"));
    }

    function runtimeCodeHash(string memory name) internal view returns (bytes32) {
        return VM.parseJsonBytes32(VM.readFile(FILE), string.concat(".contracts.", name, ".runtimeCodeHash"));
    }

    function create(bytes memory initcode) internal returns (address a) {
        assembly {
            a := create(0, add(initcode, 0x20), mload(initcode))
        }
        require(a != address(0) && a.code.length != 0, "the published creation code did not deploy");
    }
}

contract PublishedGatedPollTest is GatedPollTest {
    function _newPoll() internal override returns (GatedPoll p) {
        p = GatedPoll(Published.create(Published.creation("GatedPoll")));
        require(address(p).codehash == Published.runtimeCodeHash("GatedPoll"), "GatedPoll: not the published runtime");
    }

    function test_published_theCounterIsThePublishedBytes() public view {
        assertEq(address(poll).codehash, Published.runtimeCodeHash("GatedPoll"));
        assertTrue(keccak256(type(GatedPoll).runtimeCode) == address(poll).codehash, "the build and the file differ");
    }
}

contract PublishedGatesTest is GatesTest {
    function _newPoll() internal override returns (GatedPoll p) {
        p = GatedPoll(Published.create(Published.creation("GatedPoll")));
        require(address(p).codehash == Published.runtimeCodeHash("GatedPoll"), "GatedPoll: not the published runtime");
    }

    function _newGate(address log) internal override returns (BiomapperGate g) {
        g = BiomapperGate(Published.create(abi.encodePacked(Published.creation("BiomapperGate"), abi.encode(log))));
    }

    /// One immutable reference, as the artifact file lists them (JSON keys decode in alphabetical order).
    struct Ref {
        uint256 length;
        uint256 start;
    }

    function test_published_theGateIsThePublishedBytes() public view {
        // the published template has the immutable as zeros; with this log's address written at each of the
        // published references it must be, byte for byte, the runtime the published creation code left
        string memory json = vm.readFile("artifacts/poll-artifacts.json");
        bytes memory code = vm.parseJsonBytes(json, ".contracts.BiomapperGate.runtimeTemplate");
        Ref[] memory refs = abi.decode(vm.parseJson(json, ".contracts.BiomapperGate.immutables.BIOMAPPER_LOG"), (Ref[]));
        assertGt(refs.length, 0);
        bytes32 word = bytes32(uint256(uint160(address(biomapperLog))));
        for (uint256 r = 0; r < refs.length; ++r) {
            assertEq(refs[r].length, 32);
            for (uint256 i = 0; i < 32; ++i) {
                code[refs[r].start + i] = word[i];
            }
        }
        assertEq(keccak256(code), address(gate).codehash);
        assertEq(gate.BIOMAPPER_LOG(), address(biomapperLog));
    }
}
