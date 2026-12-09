// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title Lock (storage) — the publication lock's word on a target without transient storage
/// @notice One word of ordinary storage at a slot the caller names. A target picks this file or
///         `LockTransient.sol` through `compat/target/<target>/Lock.sol` (docs/design/compat-targets.md). The
///         caller's rules are the same for both: it clears the word before the call that set it returns, and it
///         never writes any other slot through this library.
/// @dev Nothing clears the word at the end of a transaction here. A call that returned with it set would leave
///      the Realm locked for good, so the clear in `LedgerCore._final` is load-bearing on this target
///      (`test/invariant/LockInvariant.t.sol`).
library Lock {
    function load(bytes32 slot) internal view returns (uint256 word) {
        assembly ("memory-safe") {
            word := sload(slot)
        }
    }

    function store(bytes32 slot, uint256 word) internal {
        assembly ("memory-safe") {
            sstore(slot, word)
        }
    }

    /// The raw read behind `ILedgerHot.exttload`: the lock's word at `lockSlot`, zero at every other slot, which
    /// is what the transient implementation answers (the lock is the only word it keeps there). It must not
    /// answer with storage for any other slot, or the two targets would disagree.
    function ext(bytes32 lockSlot, bytes32 slot) internal view returns (bytes32 w) {
        assembly ("memory-safe") {
            if eq(slot, lockSlot) { w := sload(slot) }
        }
    }

    /// The raw read behind `ILedgerHot.extsload` and `extsloadBatch`: ordinary storage at `slot`, and zero at
    /// `lockSlot`. On the transient implementation that slot of ordinary storage is reserved and never written,
    /// so it reads zero there; here it holds the lock's word during a publication, and answering with it would
    /// make the two targets disagree. The lock is read through `ext`, on every target.
    function sread(bytes32 lockSlot, bytes32 slot) internal view returns (bytes32 w) {
        assembly ("memory-safe") {
            if iszero(eq(slot, lockSlot)) { w := sload(slot) }
        }
    }
}
