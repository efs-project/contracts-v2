// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {E_RESERVED} from "../interfaces/Errors.sol";

/// @title ChainIds — a Realm keeps chain ids in 64 bits, whole or not at all
/// @notice `block.chainid` is a full word; a Realm stores its genesis and accepted chain ids as `uint64` and
///         derives its origin from the genesis one (design §4.2, §8.2). A chain whose id does not fit is
///         refused where the id would first be kept, so no Realm ever holds a truncated id (issue 46).
/// @dev Pure. Every chain in use fits; the bound is the storage width, nothing else.
library ChainIds {
    /// `id` as `uint64`; reverts `E_RESERVED(36, id)` when it does not fit.
    function fit64(uint256 id) internal pure returns (uint64) {
        if (id > type(uint64).max) revert E_RESERVED(36, id);
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(id);
    }
}
