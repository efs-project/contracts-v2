// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title Mem (MCOPY) — the memory copy for a target with `MCOPY` (EIP-5656, Cancun)
/// @notice `copy(dst, src, length)` copies `length` bytes of memory from `src` to `dst`. A target picks this file
///         or `MemLoop.sol` through `compat/target/<target>/Mem.sol` (docs/design/compat-targets.md).
/// @dev `MCOPY` is a memmove and `MemLoop` is not, so a caller may rely only on what both give: the result is
///      right when the regions do not overlap and when `dst <= src`. Every call site says in one line why
///      `dst` cannot lie inside `(src, src + length)`. It writes exactly `[dst, dst + length)`, allocates
///      nothing and does not move the free memory pointer.
library Mem {
    function copy(uint256 dst, uint256 src, uint256 length) internal pure {
        assembly ("memory-safe") {
            mcopy(dst, src, length)
        }
    }
}
