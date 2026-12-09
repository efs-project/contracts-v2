// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FloorBase} from "./FloorBase.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {LockCheck} from "../harness/LockCheck.sol";
import {Action, Native} from "../../src/interfaces/Actions.sol";
import {IRealmIndex} from "../../src/interfaces/IRealmIndex.sol";

/// @notice The kernel tail, measured on the running build target: the gas the kernel spends after the index's
///         final callback returns, which is what `Limits.kernelTail` (20,000) keeps back for it. After the callback
///         the kernel re-checks the registry and its own implementation, writes the publication counter, clears the
///         publication lock and emits `Published` with the hash of every Effect.
///
///         On a target that keeps the lock in storage (`compat/impl/LockStorage.sol`) its clear is a write of a slot
///         this transaction already wrote, back to its original zero: 100 gas, what `TSTORE` costs, plus a refund. So
///         the storage lock adds nothing to the tail. Its cost is at the head of the publication, where the slot is
///         first read (2,100, cold) and set (20,000): in the kernel's own share K and in every row's `fixed`. The tail
///         still differs between targets, because the Effect copies and hashes cost more without MCOPY.
///
///         How it is measured: both callbacks answered by `vm.mockCall`, the publication run once to the end (K) and
///         once with `afterPublication` reverting (the gas up to the final callback, and the bubble of its revert);
///         the tail is the difference, on whichever profile runs. The tail grows with the publication: the kernel
///         hashes 24 words of Effect for each action, and copies them first. It is a part of E and of K, so a planner
///         already counts it; `kernelTail` is the part the kernel reserves before the callback.
contract KernelTailTest is FloorBase {
    function _creates(uint256 n, bytes32 tag) internal pure returns (Action[] memory a) {
        a = new Action[](n);
        for (uint256 i; i < n; ++i) {
            a[i] = _create(keccak256(abi.encode("kernel-tail", tag, i)));
        }
    }

    /// The kernel's gas for `a` with both callbacks mocked: to the end, and up to a reverting final callback.
    function _tail(string memory label, Action[] memory a, bytes[] memory b)
        internal
        returns (uint256 tail)
    {
        Native memory c = _ctx(a);
        address index = address(r.g.index);
        uint256 snap = vm.snapshotState();
        vm.mockCall(
            index,
            abi.encodeWithSelector(IRealmIndex.onAdmission.selector),
            abi.encode(IRealmIndex.onAdmission.selector)
        );
        vm.mockCall(
            index,
            abi.encodeWithSelector(IRealmIndex.afterPublication.selector),
            abi.encode(IRealmIndex.afterPublication.selector)
        );
        _coolRealm();
        r.ledger.execute(a, b, c, "");
        uint256 whole = vm.lastFrameGas().gasTotalUsed;
        LockCheck.assertClear(address(r.ledger));
        vm.revertToState(snap);
        vm.mockCallRevert(
            index, abi.encodeWithSelector(IRealmIndex.afterPublication.selector), "final refused"
        );
        _coolRealm();
        try r.ledger.execute(a, b, c, "") {
            revert("the final callback did not refuse");
        } catch {}
        uint256 untilFinal = vm.lastFrameGas().gasTotalUsed;
        LockCheck.assertClear(address(r.ledger));
        vm.clearMockedCalls();
        vm.revertToStateAndDelete(snap);
        tail = whole - untilFinal;
        emit log_named_uint(string.concat("kernel tail, ", label, ": kernel gas"), whole);
        emit log_named_uint(
            string.concat("kernel tail, ", label, ": after the final callback"), tail
        );
    }

    function test_the_kernel_tail_of_small_and_full_publications() public {
        uint256 kernelTail = KernelDeploy.s1Limits().kernelTail;
        uint256 one = _tail("1 CREATE", _creates(1, "one"), new bytes[](1));
        uint256 five = _tail("5 CREATEs", _creates(5, "five"), new bytes[](5));
        uint256 sixteen = _tail("16 CREATEs", _creates(16, "sixteen"), new bytes[](16));
        uint256 full = _tail("64 CREATEs", _creates(64, "full"), new bytes[](64));
        emit log_named_uint("kernel tail, Limits.kernelTail", kernelTail);
        // an ordinary publication's tail is well inside the reserve
        assertLt(one, kernelTail, "one action: the tail is inside kernelTail");
        assertLt(five, kernelTail, "a five-action recipe: the tail is inside kernelTail");
        // it grows with the action count (the Effect hash); the model's E and K carry it
        assertGt(sixteen, five);
        assertGt(full, sixteen);
    }
}
