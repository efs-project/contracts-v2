// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title Mem (loop) — the memory copy for a target without `MCOPY`
/// @notice `copy(dst, src, length)` copies `length` bytes of memory from `src` to `dst` with `MLOAD` and `MSTORE`
///         only, so the bytes run on a chain that stops before Cancun (EIP-5656). A target picks this file or
///         `MemMcopy.sol` through `compat/target/<target>/Mem.sol` (docs/design/compat-targets.md).
/// @dev What a caller must know:
///      - **It copies forward.** `MCOPY` is a memmove; this is not. The result is right when the regions do not
///        overlap and when `dst <= src`. It is wrong when `dst` lies inside `(src, src + length)`. Every call
///        site says in one line why that cannot happen there.
///      - **It writes exactly `[dst, dst + length)`.** Whole words first, then the last partial word under a
///        mask, so the bytes at and after `dst + length` keep their values.
///      - **It may read up to 31 bytes past `src + length`, and it reads the word at the last partial `dst`
///        word.** Both only read. Either can grow memory by at most one word more than `MCOPY` would, which
///        changes nothing a caller here relies on (no caller uses `MSIZE`).
///      - It allocates nothing and does not move the free memory pointer.
///      Cost: about 60 gas a word against `MCOPY`'s 3. `test/unit/Mem.t.sol` compares it with a byte-at-a-time
///      reference for every length from 0 to 96 and for 10,000 bytes, at several alignments, with canaries on
///      both sides of the destination, and with `MemMcopy` where both compile.
library Mem {
    function copy(uint256 dst, uint256 src, uint256 length) internal pure {
        assembly ("memory-safe") {
            // whole words
            let end := add(src, and(length, not(0x1f)))
            for {} lt(src, end) {
                src := add(src, 0x20)
                dst := add(dst, 0x20)
            } { mstore(dst, mload(src)) }
            // the last partial word: the first `rest` bytes from `src`, the other bytes as `dst` has them
            let rest := and(length, 0x1f)
            if rest {
                let keep := shr(shl(3, rest), not(0))
                mstore(dst, or(and(mload(src), not(keep)), and(mload(dst), keep)))
            }
        }
    }
}
