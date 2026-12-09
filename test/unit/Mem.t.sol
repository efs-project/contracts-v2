// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {Mem} from "efs-target/Mem.sol";
import {Target} from "efs-target/Target.sol";

/// @notice The build target's `Mem.copy` (`efs-target/Mem.sol`: `compat/impl/MemMcopy.sol` on prague,
///         `compat/impl/MemLoop.sol` on shanghai) against a byte-at-a-time reference: every length from 0 to 96 and
///         a 10,000-byte buffer, at several alignments of source and destination, with canaries on both sides of
///         the destination; a fuzz test over length, alignments and contents; and the two overlap cases, the one
///         it handles (the destination at or below the source) and the one it does not (the destination inside the
///         source, which is why every call site says its regions do not overlap). The two implementations against
///         each other: `test/compat/MemDifferential.t.sol` (default target only).
contract MemTest is Test {
    uint256 internal constant PAD = 96; // canary bytes before and after the destination

    /// `n` bytes from a keccak stream.
    function _fill(uint256 n, bytes32 seed) internal pure returns (bytes memory out) {
        out = new bytes(n);
        for (uint256 i; i < n; i += 32) {
            bytes32 w = keccak256(abi.encode(seed, i));
            for (uint256 j; j < 32 && i + j < n; ++j) {
                out[i + j] = w[j];
            }
        }
    }

    function _copy(bytes memory to, uint256 at, bytes memory from_, uint256 from, uint256 length)
        internal
        pure
    {
        uint256 dst;
        uint256 src;
        assembly ("memory-safe") {
            dst := add(add(to, 32), at)
            src := add(add(from_, 32), from)
        }
        Mem.copy(dst, src, length);
    }

    /// One case: `length` bytes from `source[from:]` into an arena of canaries at `PAD + at`.
    function _case(uint256 length, uint256 at, uint256 from, bytes32 seed) internal pure {
        bytes memory source = _fill(from + length, seed);
        bytes memory arena = _fill(PAD + at + length + PAD, ~seed);
        // the reference: the arena as it was, with the range replaced one byte at a time
        bytes memory expected = bytes.concat(arena);
        for (uint256 i; i < length; ++i) {
            expected[PAD + at + i] = source[from + i];
        }
        bytes32 sourceBefore = keccak256(source);
        uint256 free;
        assembly ("memory-safe") {
            free := mload(0x40)
        }
        _copy(arena, PAD + at, source, from, length);
        uint256 freeAfter;
        assembly ("memory-safe") {
            freeAfter := mload(0x40)
        }
        assertEq(freeAfter, free, "the free memory pointer did not move");
        assertEq(arena.length, expected.length, "the arena's length word is intact");
        assertEq(
            keccak256(arena), keccak256(expected), "the copy equals the byte-at-a-time reference"
        );
        // the canaries, byte by byte: nothing before the destination, nothing at or after dst + length
        for (uint256 i; i < PAD + at; ++i) {
            assertEq(arena[i], expected[i], "a byte before the destination changed");
        }
        for (uint256 i = PAD + at + length; i < arena.length; ++i) {
            assertEq(arena[i], expected[i], "a byte at or past dst + length changed");
        }
        assertEq(keccak256(source), sourceBefore, "the source is intact");
    }

    /// `_case` with its memory given back afterwards: 2,425 cases each allocate their buffers, and without this the
    /// quadratic memory cost of all of them together runs the test out of gas.
    function _scoped(uint256 length, uint256 at, uint256 from, bytes32 seed) internal pure {
        uint256 m;
        assembly ("memory-safe") {
            m := mload(0x40)
        }
        _case(length, at, from, seed);
        assembly ("memory-safe") {
            mstore(0x40, m)
        }
    }

    /// Every length from `lo` to `hi` at five alignments of the destination and five of the source.
    function _lengths(uint256 lo, uint256 hi) internal pure {
        uint8[5] memory aligns = [0, 1, 7, 16, 31];
        for (uint256 length = lo; length <= hi; ++length) {
            for (uint256 a; a < aligns.length; ++a) {
                for (uint256 b; b < aligns.length; ++b) {
                    _scoped(length, aligns[a], aligns[b], bytes32(length << 16 | a << 8 | b));
                }
            }
        }
    }

    // every length from 0 to 96, in three tests so that each stays well inside the test gas limit
    function test_every_length_from_0_to_32_at_several_alignments() public pure {
        _lengths(0, 32);
    }

    function test_every_length_from_33_to_64_at_several_alignments() public pure {
        _lengths(33, 64);
    }

    function test_every_length_from_65_to_96_at_several_alignments() public pure {
        _lengths(65, 96);
    }

    function test_a_10000_byte_buffer_at_several_alignments() public pure {
        uint8[4] memory aligns = [0, 1, 13, 31];
        for (uint256 a; a < aligns.length; ++a) {
            for (uint256 b; b < aligns.length; ++b) {
                _scoped(10_000, aligns[a], aligns[b], bytes32(uint256(0xbeef00) | a << 4 | b));
            }
        }
        _case(9_984, 0, 0, "whole words only"); // 312 words, no partial word
        _case(9_985, 3, 5, "one byte over");
        _case(10_015, 5, 3, "one byte short of a word");
    }

    function testFuzz_copy_equals_the_reference(
        uint256 length,
        uint256 at,
        uint256 from,
        bytes32 seed
    ) public pure {
        _case(bound(length, 0, 2_048), bound(at, 0, 63), bound(from, 0, 63), seed);
    }

    /// The destination's own length word and the word after an unpadded destination are outside the range and
    /// keep their values: the last partial word is written under a mask.
    function test_the_last_partial_word_is_masked() public pure {
        bytes memory source = _fill(64, "mask/source");
        for (uint256 length = 1; length < 32; ++length) {
            bytes memory arena = new bytes(64);
            for (uint256 i; i < 64; ++i) {
                arena[i] = 0xAA;
            }
            _copy(arena, 0, source, 0, length);
            for (uint256 i; i < 64; ++i) {
                assertEq(arena[i], i < length ? source[i] : bytes1(0xAA));
            }
        }
    }

    /// Overlap with the destination below the source is a correct move: each word is read before the write that
    /// could reach it.
    function test_overlap_with_the_destination_below_the_source_is_a_correct_move() public pure {
        uint8[6] memory gaps = [0, 1, 3, 31, 32, 33];
        for (uint256 g; g < gaps.length; ++g) {
            for (uint256 length = 0; length <= 130; length += 13) {
                bytes memory buf = _fill(260, bytes32(g << 8 | length));
                bytes memory expected = bytes.concat(buf);
                bytes memory snapshot = bytes.concat(buf);
                uint256 gap = gaps[g];
                for (uint256 i; i < length; ++i) {
                    expected[40 + i] = snapshot[40 + gap + i];
                }
                _copy(buf, 40, buf, 40 + gap, length);
                assertEq(keccak256(buf), keccak256(expected), "a move down, overlapping");
            }
        }
    }

    /// The case the loop does NOT handle, shown so that nobody takes `Mem.copy` for a memmove: with the destination
    /// inside `(src, src + length)` the forward copy reads bytes it has already overwritten. `MCOPY` (the prague
    /// target's implementation) moves the bytes correctly, so on that target this asserts the move; a caller may rely
    /// on neither, and no call site of this library has such a pair (each says why).
    function test_overlap_with_the_destination_inside_the_source_is_not_a_move() public pure {
        bytes memory buf = _fill(260, "overlap/up");
        bytes memory memmove = bytes.concat(buf);
        bytes memory snapshot = bytes.concat(buf);
        for (uint256 i; i < 100; ++i) {
            memmove[80 + i] = snapshot[40 + i];
        }
        _copy(buf, 80, buf, 40, 100);
        if (Target.HAS_MCOPY) {
            assertEq(keccak256(buf), keccak256(memmove), "MCOPY is a memmove");
            return;
        }
        assertTrue(keccak256(buf) != keccak256(memmove), "a forward copy is not a memmove");
        // what it does instead: the first 40 bytes repeat, word by word
        for (uint256 i; i < 100; ++i) {
            assertEq(buf[80 + i], snapshot[40 + (i % 40)]);
        }
    }

    /// Zero length touches nothing, whatever the pointers.
    function test_zero_length_writes_nothing() public pure {
        bytes memory arena = _fill(64, "zero");
        bytes32 before = keccak256(arena);
        _copy(arena, 7, arena, 3, 0);
        assertEq(keccak256(arena), before);
        Mem.copy(type(uint256).max - 31, type(uint256).max - 63, 0); // no read, no write, no memory growth
    }

    /// The cost on this target: gas per word of a long copy and of the kernel's 24-word Effect.
    function test_cost_per_word() public {
        bytes memory source = _fill(32 * 1_000, "cost/source");
        bytes memory arena = new bytes(32 * 1_000);
        uint256 g = gasleft();
        _copy(arena, 0, source, 0, 32 * 1_000);
        uint256 long = g - gasleft();
        g = gasleft();
        _copy(arena, 0, source, 0, 768);
        uint256 effect = g - gasleft();
        emit log_named_uint("Mem.copy 1,000 words, gas", long);
        emit log_named_uint("Mem.copy 1,000 words, gas per word", long / 1_000);
        emit log_named_uint("Mem.copy 24 words (one Effect), gas", effect);
        assertLt(long / 1_000, 80, "a word costs well under 80 gas");
    }
}
