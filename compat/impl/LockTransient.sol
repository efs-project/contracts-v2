// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @title Lock (transient) — the publication lock's word on a target with transient storage (EIP-1153, Cancun)
/// @notice One word at a slot the caller names. A target picks this file or `LockStorage.sol` through
///         `compat/target/<target>/Lock.sol` (docs/design/compat-targets.md). The caller's rules are the same
///         for both: it clears the word before the call that set it returns, and it never writes any other
///         slot through this library.
/// @dev The word lives in transient storage, so the chain also clears it at the end of the transaction. The
///      same slot of ordinary storage is reserved and never written on this target (`vectors/layout.json`), so
///      a Realm can move between the two implementations by an ordinary upgrade: the word is zero between
///      calls on both.
library Lock {
    function load(bytes32 slot) internal view returns (uint256 word) {
        assembly ("memory-safe") {
            word := tload(slot)
        }
    }

    function store(bytes32 slot, uint256 word) internal {
        assembly ("memory-safe") {
            tstore(slot, word)
        }
    }

    /// The raw read behind `ILedgerHot.exttload`: the lock's word at the lock's slot (the first argument, unused
    /// here), zero at every other slot: the lock is the only word the ledger keeps in transient storage.
    function ext(bytes32, bytes32 slot) internal view returns (bytes32 w) {
        assembly ("memory-safe") {
            w := tload(slot)
        }
    }

    /// The raw read behind `ILedgerHot.extsload` and `extsloadBatch`: ordinary storage at `slot`. The lock's
    /// slot (the first argument, unused here) is reserved in ordinary storage and never written on this target,
    /// so it reads zero, which is what the storage implementation answers for it.
    function sread(bytes32, bytes32 slot) internal view returns (bytes32 w) {
        assembly ("memory-safe") {
            w := sload(slot)
        }
    }
}
