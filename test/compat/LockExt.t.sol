// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {KernelFixture} from "../harness/KernelFixture.sol";
import {BaseIndexDouble} from "../harness/doubles/IndexDoubles.sol";
import {Target} from "efs-target/Target.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {Phase} from "../../src/interfaces/Results.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {Effect} from "../../src/interfaces/Index.sol";

/// @notice An honest index that reads `exttload` at three slots in its prefix callback, while the publication holds
///         the lock: the lock's root, the Realm's first slot (`realmId`, nonzero storage) and an arbitrary slot; and
///         `extsload` and `extsloadBatch` at the lock's root and the Realm's first slot.
contract ExtObservingIndex is BaseIndexDouble {
    bytes32 internal constant ARBITRARY = keccak256("efs/test/lock-ext/arbitrary");

    bytes32 public lockWord;
    bytes32 public realmWord;
    bytes32 public arbitraryWord;
    bytes32 public lockBySload;
    bytes32 public realmBySload;
    bytes32[] internal batch;
    uint256 public seen;

    function lockAndRealmBySloadBatch() external view returns (bytes32[] memory) {
        return batch;
    }

    constructor(address ledger_) BaseIndexDouble(ledger_) {}

    function onAdmission(uint64 publication, Effect[] calldata effects, bytes32[] calldata refs)
        public
        override
        returns (bytes4)
    {
        ILedgerHot l = ILedgerHot(msg.sender);
        lockWord = l.exttload(Layout.LEDGER_LOCK_ROOT);
        realmWord = l.exttload(Layout.LEDGER_REALM_ROOT);
        arbitraryWord = l.exttload(ARBITRARY);
        lockBySload = l.extsload(Layout.LEDGER_LOCK_ROOT);
        realmBySload = l.extsload(Layout.LEDGER_REALM_ROOT);
        bytes32[] memory slots = new bytes32[](2);
        slots[0] = Layout.LEDGER_LOCK_ROOT;
        slots[1] = Layout.LEDGER_REALM_ROOT;
        batch = l.extsloadBatch(slots);
        ++seen;
        return super.onAdmission(publication, effects, refs);
    }
}

/// @notice `ILedgerHot.exttload` answers the same on every build target (docs/design/compat-targets.md §3 and §12):
///         the lock's word at the lock's root, zero there between publications, and zero at every other slot both
///         inside and outside a publication, including a slot that holds nonzero ordinary storage. On a target with
///         transient storage that is `TLOAD`; on one without, `compat/impl/LockStorage.sol` must answer only for the
///         lock's slot. And `extsload`/`extsloadBatch` read the lock's root as zero on every target, inside a
///         publication too (`Lock.sread`): the lock is read through `exttload` only, so a reader decoding storage
///         sees the same on both targets; every other slot reads its stored word. Runs on both targets with the same
///         assertions.
contract LockExtTest is KernelFixture {
    bytes32 internal constant ARBITRARY = keccak256("efs/test/lock-ext/arbitrary");

    function _newIndex(address ledger_) internal override returns (address) {
        return address(new ExtObservingIndex(ledger_));
    }

    function _assertOutside(string memory when) internal view {
        assertEq(hot.exttload(Layout.LEDGER_LOCK_ROOT), 0, string.concat(when, ": the lock's root"));
        assertEq(
            hot.exttload(Layout.LEDGER_REALM_ROOT),
            0,
            string.concat(when, ": the Realm's first slot")
        );
        assertEq(hot.exttload(ARBITRARY), 0, string.concat(when, ": an arbitrary slot"));
        bytes32 realm = vm.load(k.proxy, Layout.LEDGER_REALM_ROOT);
        assertEq(
            hot.extsload(Layout.LEDGER_LOCK_ROOT),
            0,
            string.concat(when, ": extsload of the lock's root")
        );
        assertEq(
            hot.extsload(Layout.LEDGER_REALM_ROOT),
            realm,
            string.concat(when, ": extsload of the Realm's word")
        );
        bytes32[] memory slots = new bytes32[](2);
        slots[0] = Layout.LEDGER_LOCK_ROOT;
        slots[1] = Layout.LEDGER_REALM_ROOT;
        bytes32[] memory got = hot.extsloadBatch(slots);
        assertEq(got.length, 2, string.concat(when, ": extsloadBatch answers both slots"));
        assertEq(got[0], 0, string.concat(when, ": extsloadBatch of the lock's root"));
        assertEq(got[1], realm, string.concat(when, ": extsloadBatch of the Realm's word"));
    }

    function test_exttload_answers_the_same_on_every_target() public {
        emit log_named_string("target", Target.NAME);
        // the Realm's first slot holds nonzero storage, so a storage read there would not be zero
        assertTrue(
            vm.load(k.proxy, Layout.LEDGER_REALM_ROOT) != 0,
            "the Realm's first slot is nonzero storage"
        );
        assertEq(hot.extsload(Layout.LEDGER_REALM_ROOT), vm.load(k.proxy, Layout.LEDGER_REALM_ROOT));
        _assertOutside("before any publication");

        bytes memory body = "lock-ext";
        _exec(
            _acts(_create(keccak256("lock-ext/subject")), _publish(TYPE_OK, body)),
            _bodies(2, 1, body)
        );

        ExtObservingIndex seenBy = ExtObservingIndex(index);
        assertEq(seenBy.seen(), 2, "one prefix callback per action");
        bytes32 word = seenBy.lockWord();
        assertTrue(word != 0, "inside a publication: the lock's word");
        assertEq(
            uint8(uint256(word)),
            Phase.APPLYING,
            "inside a publication: the phase is the word's low byte"
        );
        assertEq(seenBy.realmWord(), 0, "inside a publication: the Realm's first slot");
        assertEq(seenBy.arbitraryWord(), 0, "inside a publication: an arbitrary slot");
        bytes32 realm = vm.load(k.proxy, Layout.LEDGER_REALM_ROOT);
        assertEq(
            seenBy.lockBySload(), 0, "inside a publication: extsload of the lock's root is zero"
        );
        assertEq(seenBy.realmBySload(), realm, "inside a publication: extsload of the Realm's word");
        bytes32[] memory got = seenBy.lockAndRealmBySloadBatch();
        assertEq(got.length, 2, "inside a publication: extsloadBatch answers both slots");
        assertEq(got[0], 0, "inside a publication: extsloadBatch of the lock's root is zero");
        assertEq(got[1], realm, "inside a publication: extsloadBatch of the Realm's word");

        _assertOutside("after a publication");
    }
}
