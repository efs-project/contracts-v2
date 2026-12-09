// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {Mem as MemMcopy} from "../../compat/impl/MemMcopy.sol";
import {Mem as MemLoop} from "../../compat/impl/MemLoop.sol";

/// @notice The two implementations of `efs-target/Mem.sol` against each other (docs/design/compat-targets.md §6):
///         `compat/impl/MemMcopy.sol` (one `MCOPY`) and `compat/impl/MemLoop.sol` (`MLOAD`/`MSTORE` words and a
///         masked last word) must leave memory the same for every case a call site may use: regions that do not
///         overlap, and overlapping regions with the destination at or below the source. Each case copies into two
///         arenas filled alike, with canaries on both sides of the destination, and asserts the two arenas are
///         equal, the canaries intact and the free memory pointer unmoved.
/// @dev Default target only: `MemMcopy` does not compile for Shanghai, so `[profile.shanghai]` skips this file
///      (foundry.toml). `test/unit/Mem.t.sol` checks the target's own implementation against a byte-at-a-time
///      reference on both targets.
contract MemDifferentialTest is Test {
    uint256 internal constant PAD = 64; // canary bytes before and after the destination
    uint256 internal constant MAX = 4_096;

    function _fill(uint256 n, bytes32 seed) internal pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i; i < n; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i));
            for (uint256 j; j < 32 && i + j < n; ++j) {
                out[i + j] = w[j];
            }
        }
    }

    function _ptr(bytes memory b, uint256 offset) internal pure returns (uint256 p) {
        assembly ("memory-safe") {
            p := add(add(b, 32), offset)
        }
    }

    function _free() internal pure returns (uint256 f) {
        assembly ("memory-safe") {
            f := mload(0x40)
        }
    }

    /// Two arenas filled alike from `seed`; `length` bytes from `source[from:]` copied into each at `PAD + offset`, one by
    /// each implementation.
    function _apart(uint256 length, uint256 offset, uint256 from, bytes32 seed) internal pure {
        bytes memory source = _fill(from + length, seed);
        bytes memory a = _fill(PAD + offset + length + PAD, ~seed);
        bytes memory b = _fill(PAD + offset + length + PAD, ~seed);
        bytes memory before = bytes.concat(a);
        bytes32 sourceBefore = keccak256(source);
        // read the pointer around each copy before asserting: an assertion's message is itself allocated
        uint256 f0 = _free();
        MemMcopy.copy(_ptr(a, PAD + offset), _ptr(source, from), length);
        uint256 f1 = _free();
        MemLoop.copy(_ptr(b, PAD + offset), _ptr(source, from), length);
        uint256 f2 = _free();
        assertEq(f1, f0, "MemMcopy moved the free memory pointer");
        assertEq(f2, f0, "MemLoop moved the free memory pointer");
        _same(a, b, before, PAD + offset, length);
        assertEq(keccak256(source), sourceBefore, "the source is intact");
    }

    /// One buffer, copied in place twice (once per implementation, each from the same starting bytes), with the
    /// destination `gap` bytes below the source: `dst <= src`, the regions overlapping when `gap < length`.
    function _down(uint256 length, uint256 offset, uint256 gap, bytes32 seed) internal pure {
        bytes memory a = _fill(PAD + offset + gap + length + PAD, seed);
        bytes memory b = bytes.concat(a);
        bytes memory before = bytes.concat(a);
        uint256 f0 = _free();
        MemMcopy.copy(_ptr(a, PAD + offset), _ptr(a, PAD + offset + gap), length);
        uint256 f1 = _free();
        MemLoop.copy(_ptr(b, PAD + offset), _ptr(b, PAD + offset + gap), length);
        uint256 f2 = _free();
        assertEq(f1, f0, "MemMcopy moved the free memory pointer");
        assertEq(f2, f0, "MemLoop moved the free memory pointer");
        _same(a, b, before, PAD + offset, length);
    }

    /// The two arenas are equal, and outside `[dst, dst + length)` each is what it was before.
    function _same(bytes memory a, bytes memory b, bytes memory before, uint256 dst, uint256 length)
        internal
        pure
    {
        assertEq(a.length, before.length, "the arena's length word is intact");
        assertEq(b.length, before.length, "the arena's length word is intact");
        assertEq(keccak256(a), keccak256(b), "MemMcopy and MemLoop leave the same bytes");
        for (uint256 i; i < dst; ++i) {
            assertEq(b[i], before[i], "a byte before the destination changed");
        }
        for (uint256 i = dst + length; i < b.length; ++i) {
            assertEq(b[i], before[i], "a byte at or past dst + length changed");
        }
    }

    function testFuzz_apart_the_two_copies_agree(
        uint256 length,
        uint256 offset,
        uint256 from,
        bytes32 seed
    ) public pure {
        _apart(bound(length, 0, MAX), bound(offset, 0, 95), bound(from, 0, 95), seed);
    }

    function testFuzz_destination_at_or_below_the_source_the_two_copies_agree(
        uint256 length,
        uint256 offset,
        uint256 gap,
        bytes32 seed
    ) public pure {
        length = bound(length, 0, MAX);
        _down(length, bound(offset, 0, 95), bound(gap, 0, length + 64), seed);
    }

    /// The edges the fuzzer may miss: lengths 0, 1, 31, 32, 33 and 4,096 at the word boundaries, and the overlap
    /// with the destination exactly at the source (gap 0) and one byte below it.
    function test_edges_the_two_copies_agree() public pure {
        uint16[7] memory lengths = [0, 1, 31, 32, 33, 4_095, 4_096];
        uint8[3] memory aligns = [0, 1, 31];
        for (uint256 l; l < lengths.length; ++l) {
            for (uint256 x; x < aligns.length; ++x) {
                for (uint256 y; y < aligns.length; ++y) {
                    uint256 m = _free();
                    _apart(lengths[l], aligns[x], aligns[y], bytes32(l << 16 | x << 8 | y));
                    _down(lengths[l], aligns[x], aligns[y], bytes32(l << 16 | x << 8 | y));
                    _down(lengths[l], aligns[x], 0, bytes32(l << 16 | x << 8 | y));
                    assembly ("memory-safe") {
                        mstore(0x40, m)
                    }
                }
            }
        }
    }
}
