// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {Lock as LockTransient} from "../../compat/impl/LockTransient.sol";
import {Lock as LockStorage} from "../../compat/impl/LockStorage.sol";

// The kernel's lock slot (`Layout.LEDGER_LOCK_ROOT`).
bytes32 constant SLOT = 0x4c4f67d80a37938dcd47d00dc4f183f159d48fe29a94186c0984897509322c00;

/// One harness per implementation. Every sequence runs inside ONE external call, because Foundry clears transient
/// storage between a test's top-level calls (as a chain does between transactions); the reverted call is an inner
/// call of that one.
abstract contract LockHarness {
    function _store(uint256 word) internal virtual;
    function _load() internal view virtual returns (uint256);
    function _ext(bytes32 slot) internal view virtual returns (bytes32);
    function _sread(bytes32 slot) internal view virtual returns (bytes32);

    /// `sread` (the read behind `extsload`) at the lock's slot and at `other`, with the lock clear and set.
    function sreadAround(bytes32 other, uint256 word)
        external
        returns (bytes32 lockClear, bytes32 otherClear, bytes32 lockSet, bytes32 otherSet)
    {
        (lockClear, otherClear) = (_sread(SLOT), _sread(other));
        _store(word);
        (lockSet, otherSet) = (_sread(SLOT), _sread(other));
        _store(0);
    }

    /// The stored word read back, twice, and zero once cleared.
    function storeLoad(uint256 first, uint256 second)
        external
        returns (uint256 a, bytes32 extA, uint256 b, uint256 cleared)
    {
        _store(first);
        (a, extA) = (_load(), _ext(SLOT));
        _store(second);
        b = _load();
        _store(0);
        cleared = _load();
    }

    /// `held` stored, then an inner call that stores `attempted` and reverts: the word after it.
    function acrossRevert(uint256 held, uint256 attempted) external returns (uint256 after_) {
        _store(held);
        try this.storeThenRevert(attempted) {
            revert("the inner call did not revert");
        } catch {}
        after_ = _load();
        _store(0);
    }

    function storeThenRevert(uint256 word) external {
        require(msg.sender == address(this), "inner only");
        _store(word);
        revert("reverted after the store");
    }

    /// `ext` at `other` with the lock clear and set, and at the lock's slot while set.
    function extAround(bytes32 other, uint256 word)
        external
        returns (bytes32 clear, bytes32 set, bytes32 atLock)
    {
        clear = _ext(other);
        _store(word);
        (set, atLock) = (_ext(other), _ext(SLOT));
        _store(0);
    }

    function load() external view returns (uint256) {
        return _load();
    }
}

/// `compat/impl/LockTransient.sol`.
contract TransientLockHarness is LockHarness {
    function _store(uint256 word) internal override {
        LockTransient.store(SLOT, word);
    }

    function _load() internal view override returns (uint256) {
        return LockTransient.load(SLOT);
    }

    function _ext(bytes32 slot) internal view override returns (bytes32) {
        return LockTransient.ext(SLOT, slot);
    }

    function _sread(bytes32 slot) internal view override returns (bytes32) {
        return LockTransient.sread(SLOT, slot);
    }
}

/// `compat/impl/LockStorage.sol`.
contract StorageLockHarness is LockHarness {
    function _store(uint256 word) internal override {
        LockStorage.store(SLOT, word);
    }

    function _load() internal view override returns (uint256) {
        return LockStorage.load(SLOT);
    }

    function _ext(bytes32 slot) internal view override returns (bytes32) {
        return LockStorage.ext(SLOT, slot);
    }

    function _sread(bytes32 slot) internal view override returns (bytes32) {
        return LockStorage.sread(SLOT, slot);
    }
}

/// @notice The two implementations of `efs-target/Lock.sol` against each other (docs/design/compat-targets.md §6): the
///         word stored is the word loaded, a reverted inner call that stored another word leaves the first one, and
///         `ext` answers the word at the lock's slot and zero at any other, on both; and `sread` (behind `extsload`)
///         answers zero at the lock's slot, while the storage lock holds a word there too, and the stored word at any
///         other slot, on both. The kernel's own use of the lock
///         (set and cleared inside every publication, zero after every call) is `test/invariant/LockInvariant.t.sol`,
///         on each target's implementation.
/// @dev Default target only: `LockTransient` does not compile for Shanghai, so `[profile.shanghai]` skips this file
///      (foundry.toml).
contract LockDifferentialTest is Test {
    LockHarness[2] internal h;

    function setUp() public {
        h[0] = new TransientLockHarness();
        h[1] = new StorageLockHarness();
    }

    function _name(uint256 i) internal pure returns (string memory) {
        return i == 0 ? "transient: " : "storage: ";
    }

    function testFuzz_store_then_load_returns_the_word(uint256 first, uint256 second) public {
        for (uint256 i; i < 2; ++i) {
            assertEq(h[i].load(), 0, string.concat(_name(i), "zero before any store"));
            (uint256 a, bytes32 extA, uint256 b, uint256 cleared) = h[i].storeLoad(first, second);
            assertEq(a, first, string.concat(_name(i), "the stored word"));
            assertEq(uint256(extA), first, string.concat(_name(i), "ext at the lock's slot"));
            assertEq(b, second, string.concat(_name(i), "the second word"));
            assertEq(cleared, 0, string.concat(_name(i), "cleared"));
            assertEq(h[i].load(), 0, string.concat(_name(i), "zero after the call"));
        }
    }

    function testFuzz_a_reverted_call_leaves_the_word(uint256 held, uint256 attempted) public {
        for (uint256 i; i < 2; ++i) {
            assertEq(
                h[i].acrossRevert(held, attempted),
                held,
                string.concat(_name(i), "the word before the reverted call")
            );
            assertEq(
                h[i].acrossRevert(0, attempted),
                0,
                string.concat(_name(i), "still zero after a reverted set")
            );
        }
    }

    /// `ext` answers zero at every slot but the lock's, while the lock is set and while it is clear, on both. Both
    /// harnesses also hold nonzero ordinary storage at `other`, which `ext` must not answer with.
    function testFuzz_ext_is_zero_at_every_other_slot(bytes32 other, uint256 word) public {
        vm.assume(other != SLOT);
        for (uint256 i; i < 2; ++i) {
            vm.store(address(h[i]), other, bytes32(uint256(0xdead)));
            (bytes32 clear, bytes32 set, bytes32 atLock) = h[i].extAround(other, word);
            assertEq(clear, 0, string.concat(_name(i), "another slot, lock clear"));
            assertEq(set, 0, string.concat(_name(i), "another slot, lock set"));
            assertEq(uint256(atLock), word, string.concat(_name(i), "the lock's slot"));
        }
    }

    /// `sread` agrees on both: zero at the lock's slot (the storage lock holds a nonzero word there mid-sequence),
    /// and the stored word at any other slot, lock clear or set.
    function testFuzz_sread_is_zero_at_the_lock_and_storage_elsewhere(
        bytes32 other,
        uint256 word,
        bytes32 stored
    ) public {
        vm.assume(other != SLOT);
        vm.assume(word != 0);
        for (uint256 i; i < 2; ++i) {
            vm.store(address(h[i]), other, stored);
            (bytes32 lockClear, bytes32 otherClear, bytes32 lockSet, bytes32 otherSet) =
                h[i].sreadAround(other, word);
            assertEq(lockClear, 0, string.concat(_name(i), "sread at the lock's slot, lock clear"));
            assertEq(lockSet, 0, string.concat(_name(i), "sread at the lock's slot, lock set"));
            assertEq(
                otherClear, stored, string.concat(_name(i), "sread at another slot, lock clear")
            );
            assertEq(otherSet, stored, string.concat(_name(i), "sread at another slot, lock set"));
        }
    }
}
