// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {BuildModelBase} from "./BuildModel.t.sol";
import {AcceptAll} from "../harness/doubles/Acceptors.sol";
import {Factory} from "../harness/doubles/Factory.sol";
import {IGeneration1} from "../harness/IndexDeploy.sol";
import {Vm} from "forge-std/Vm.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Action, ActionKind, FamilyId, PostingKey, ScopeKey} from "../../src/interfaces/Actions.sol";
import {IPostingStore} from "../../src/interfaces/IPostingStore.sol";
import {IRealmIndex} from "../../src/interfaces/IRealmIndex.sol";
import {IBitmapStore} from "../../src/interfaces/IBitmapStore.sol";

/// @notice What one `buildUnits(1)` call can cost at most (docs INDEX-BUILD §3.4). The bound is argued from what one
///         unit does, and this suite puts every part of that work at its worst, at once:
///
///         - the action: every kind, transition and purpose of a random history of the list model, and one record of the
///           largest Type there can be (a descriptor of 4,096 bytes, eight references, a digest list);
///         - the stores: each choice of fresh and carried;
///         - each posting list an append touches: one whose entry opens a word (a new slot, and the head rewritten);
///           the choices an append can also meet (an empty list, a word already there) are measured beside it;
///         - the scope list: 2^48 − 1 entries, the most its counter can hold, the entry looked for at the far end of
///           the search, in a live word never written (or, for a mask, one that must be cleared);
///         - every account and slot cold: forge runs each call as a transaction of its own (its isolate mode).
///
///         The long lists are written into the stores' storage, since no test can make 2^48 statements. Reads are the
///         real code's. The figures are gas used before refunds, and the least gas limit the dearest call succeeds with
///         (nested calls are forwarded 63/64 of what is left).
///
///         Each snapshot is deleted as it is used: a kept one holds the whole state, and the hundreds taken here once
///         needed over 10 GB, more than a CI runner has left.
contract BuildBoundTest is BuildModelBase {
    /// The roots of the stores' namespaces (vectors/layout.json); `test_the_slots_are_the_stores_own` checks them.
    uint256 internal constant POSTING_ROOT =
        0x17a0279c1971e9724be0233d1b0c8d1806af2df4a8793066d7d0fc0644d5e600;
    uint256 internal constant BITMAP_ROOT =
        0x55e8a600ede9d478e75d626d97b87f5ed8831fef1cffb5713a957d8e20572700;
    uint48 internal constant FAR = type(uint48).max; // the most entries a scope head counts
    uint256 internal constant WORDS = uint256(1) << 40; // a multiple of 5 entries is 5 × WORDS

    /// The declared bound on one unit (docs INDEX-BUILD §3.4): gas used by the call on a schedule without state gas;
    /// on amsterdam, execution gas and the new storage slots, each `STATE_SLOT` gas of state.
    uint256 internal constant MOST_GAS = 730_000;
    uint256 internal constant MOST_LIMIT = 730_000;
    uint256 internal constant MOST_SLOTS = 12;
    /// EIP-8037: the state gas of one new storage slot (zero on every other schedule).
    uint256 internal constant STATE_SLOT = 97_920;

    struct Worst {
        uint256 gas;
        uint256 state;
        uint256 slots;
        uint256 limit;
        string what;
    }

    struct Touched {
        bytes32[] lists; // posting lists appended to, released or raised
        bytes32 scope;
        bool scopeAppend;
        bool scopeBit;
        bool bitOn;
        uint64 ordinal;
    }

    Worst internal worst;
    bool internal unmodelled; // an action the list model has no shape for: not journaled

    function _admitted(address author, Action[] memory a, bytes[] memory b) internal override {
        if (!unmodelled) super._admitted(author, a, b);
    }

    // ---- the worst state for one call ---------------------------------------------------------------------------

    /// What the next unit of `c` touches, from the calls it makes to the stores on a copy of the state.
    function _touched(Candidate memory c) internal returns (Touched memory t) {
        uint256 snap = vm.snapshotState();
        vm.startStateDiffRecording();
        c.ix.buildUnits(1);
        Vm.AccountAccess[] memory calls = vm.stopAndReturnStateDiff();
        vm.revertToStateAndDelete(snap);
        bytes32[] memory found = new bytes32[](64);
        uint256 n;
        for (uint256 i; i < calls.length; ++i) {
            bytes memory data = calls[i].data;
            if (data.length < 4) continue;
            bytes4 sig = bytes4(data);
            if (calls[i].account == address(c.posting)) {
                if (sig == IPostingStore.appendBatch.selector) {
                    (, PostingKey[] memory keys,) =
                        abi.decode(_args(data), (FamilyId[], PostingKey[], uint64[]));
                    for (uint256 k; k < keys.length; ++k) {
                        found[n++] = PostingKey.unwrap(keys[k]);
                    }
                } else if (
                    sig == IPostingStore.append.selector || sig == IPostingStore.release.selector
                        || sig == IPostingStore.retain.selector
                ) {
                    (, found[n++]) = abi.decode(_args(data), (bytes32, bytes32));
                }
            } else if (calls[i].account == address(c.bitmap)) {
                if (sig == IBitmapStore.appendScopeEntry.selector) {
                    (, t.scope, t.ordinal) = abi.decode(_args(data), (bytes32, bytes32, uint64));
                    t.scopeAppend = true;
                } else if (sig == IBitmapStore.setBit.selector && !t.scopeAppend) {
                    uint64 entry;
                    (, t.scope, entry, t.bitOn) =
                        abi.decode(_args(data), (bytes32, bytes32, uint64, bool));
                    t.scopeBit = true;
                    t.ordinal = c.bitmap.scopeEntry(ScopeKey.wrap(t.scope), entry);
                }
            }
        }
        assembly ("memory-safe") {
            mstore(found, n)
        }
        t.lists = found;
    }

    function _args(bytes memory data) internal pure returns (bytes memory out) {
        out = new bytes(data.length - 4);
        for (uint256 i; i < out.length; ++i) {
            out[i] = data[i + 4];
        }
    }

    function _slot(bytes32 key, uint256 base) internal pure returns (uint256) {
        return uint256(keccak256(abi.encode(key, base)));
    }

    /// The lists as `how` says: 0 as they are; 1 every list about to open a word; 2 the same, but an empty list stays
    /// empty (the position is fresh, a second occurrence writes the first one's entry too); 3 every list in the middle
    /// of a word. In 1 to 3 the scope list is as long as it can be.
    function _force(Candidate memory c, Touched memory t, uint256 how) internal {
        if (how == 0) return;
        uint48 count = uint48(how == 3 ? 5 * WORDS + 2 : 5 * WORDS);
        for (uint256 i; i < t.lists.length; ++i) {
            bytes32 at = bytes32(_slot(t.lists[i], POSTING_ROOT));
            uint256 head = uint256(vm.load(address(c.posting), at));
            if (how != 1 && head == 0) continue;
            // the last entry stays (every append must come after it); as many live as a release can lower
            head = (head >> 96) << 96 | uint256(count - 1) << 48 | count;
            vm.store(address(c.posting), at, bytes32(head));
            if (how == 3) {
                uint256 word =
                    uint256(keccak256(abi.encode(WORDS, _slot(t.lists[i], POSTING_ROOT + 1))));
                vm.store(address(c.posting), bytes32(word), bytes32(uint256(1)));
            }
        }
        if (!t.scopeAppend && !t.scopeBit) return;
        bytes32 scopeAt = bytes32(_slot(t.scope, BITMAP_ROOT));
        uint256 entries = _slot(t.scope, BITMAP_ROOT + 1);
        uint256 bits = uint256(
            keccak256(abi.encode(Keys.familyId("live-scope"), _slot(t.scope, BITMAP_ROOT + 2)))
        );
        if (t.scopeAppend) {
            // entry n opens a word of entries (n − 1 divides by 5) and a word of live bits (n divides by 256)
            uint256 n = 256 * (5 * (uint256(1) << 37) + 1);
            uint256 was = uint256(vm.load(address(c.bitmap), scopeAt));
            vm.store(address(c.bitmap), scopeAt, bytes32((was >> 96) << 96 | n << 48 | n));
            return;
        }
        uint256 last = FAR - 1; // the last entry's index: every probe of the search goes right
        uint256 live = t.bitOn ? FAR - 1 : FAR;
        vm.store(address(c.bitmap), scopeAt, bytes32(live << 48 | FAR));
        vm.store(
            address(c.bitmap),
            keccak256(abi.encode((last - 1) / 5, entries)),
            bytes32(uint256(t.ordinal) << (((last - 1) % 5) * 48))
        );
        if (!t.bitOn) {
            vm.store(
                address(c.bitmap),
                keccak256(abi.encode(last / 256, bits)),
                bytes32(uint256(1) << (last % 256))
            );
        }
    }

    /// Slots of the generation and its stores that went from zero to a value.
    function _newSlots(Vm.AccountAccess[] memory calls) internal pure returns (uint256 n) {
        bytes32[] memory seen = new bytes32[](256);
        uint256[] memory state = new uint256[](256); // 1: zero before; 2: and set at the end
        uint256 k;
        for (uint256 i; i < calls.length; ++i) {
            Vm.StorageAccess[] memory s = calls[i].storageAccesses;
            for (uint256 j; j < s.length; ++j) {
                if (!s[j].isWrite || s[j].reverted) continue;
                bytes32 id = keccak256(abi.encode(s[j].account, s[j].slot));
                uint256 x;
                while (x < k && seen[x] != id) ++x;
                if (x == k) {
                    seen[k++] = id;
                    state[x] = s[j].previousValue == 0 ? 1 : 0;
                }
                if (state[x] != 0) state[x] = s[j].newValue == 0 ? 1 : 2;
            }
        }
        for (uint256 x; x < k; ++x) {
            if (state[x] == 2) ++n;
        }
    }

    /// The next unit of `c` in each state of `_force`, measured and undone; then the unit itself.
    function _measure(Candidate memory c, string memory what) internal {
        uint256 free;
        assembly ("memory-safe") {
            free := mload(0x40)
        }
        Touched memory t = _touched(c);
        for (uint256 how; how < 4; ++how) {
            uint256 snap = vm.snapshotState();
            _force(c, t, how);
            vm.startStateDiffRecording();
            (bool ok,) = address(c.ix).call(abi.encodeCall(IRealmIndex.buildUnits, (uint32(1))));
            Vm.Gas memory g = vm.lastFrameGas();
            Vm.AccountAccess[] memory calls = vm.stopAndReturnStateDiff();
            vm.revertToStateAndDelete(snap);
            assertTrue(ok, string.concat(what, ": the forced state is refused"));
            uint256 slots = _newSlots(calls);
            if (slots > worst.slots) worst.slots = slots;
            if (uint256(uint64(g.gasStateUsed)) > worst.state) {
                worst.state = uint256(uint64(g.gasStateUsed));
            }
            uint256 used = g.gasTotalUsed; // on amsterdam, execution gas alone
            if (used > worst.gas) {
                worst.gas = used;
                worst.what = string.concat(c.name, ", ", what, ", state ", vm.toString(how));
                if (!_amsterdam()) {
                    uint256 s2 = vm.snapshotState();
                    _force(c, t, how);
                    uint256 limit = _least(c.ix, used);
                    vm.revertToStateAndDelete(s2); // and this contract's storage with it
                    worst.limit = limit;
                }
            }
        }
        c.ix.buildUnits(1);
        assembly ("memory-safe") {
            mstore(0x40, free) // the recorded calls are large, and nothing above is used again
        }
    }

    /// The least gas the call succeeds with, to 500.
    function _least(IGeneration1 ix, uint256 used) internal returns (uint256 hi) {
        uint256 lo = used;
        hi = used * 2;
        while (hi - lo > 500) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            (bool ok,) =
                address(ix).call{gas: mid}(abi.encodeCall(IRealmIndex.buildUnits, (uint32(1))));
            vm.revertToStateAndDelete(snap);
            if (ok) hi = mid;
            else lo = mid;
        }
    }

    function _measureAll(string memory what) internal {
        (uint64 admissions,,,) = r.hot.counts();
        for (uint256 j; j < builds.length; ++j) {
            while (true) {
                (uint64 processed,,) = builds[j].ix.progress();
                if (processed == admissions) break;
                _measure(builds[j], what);
            }
        }
    }

    function _report(string memory what) internal {
        emit log_string(string.concat(what, ": ", worst.what));
        emit log_named_uint("  most gas used by one unit", worst.gas);
        emit log_named_uint("  the least gas limit of that call", worst.limit);
        emit log_named_uint("  most state gas", worst.state);
        emit log_named_uint("  most new slots", worst.slots);
        assertLe(worst.gas, MOST_GAS, "gas used by one unit");
        assertLe(worst.limit, MOST_LIMIT, "the gas limit one unit needs");
        assertLe(worst.slots, MOST_SLOTS, "new slots of one unit");
        assertLe(worst.state, MOST_SLOTS * STATE_SLOT, "state gas of one unit");
    }

    // ---- the cases ------------------------------------------------------------------------------------------------

    /// Every kind, transition and purpose the model's histories make, and every ancestor level of their tags.
    function test_one_unit_of_any_action() public {
        seed = 27;
        for (uint256 i; i < 25; ++i) {
            _publication();
        }
        _candidates();
        for (uint256 j; j < builds.length; ++j) {
            builds[j].ix.buildUnits(type(uint32).max);
        }
        for (uint256 i; i < 45; ++i) {
            _publication();
            _measureAll("the model's history");
        }
        uint8[6] memory need = [10, 11, 12, 13, 14, 15];
        for (uint256 i; i < need.length; ++i) {
            assertGt(drawn[need[i]], 2, "every transition");
        }
        _report("any action");
    }

    function _amsterdam() internal view returns (bool) {
        return
            keccak256(bytes(vm.envOr("FOUNDRY_PROFILE", string("default"))))
                == keccak256("amsterdam");
    }

    /// The dearest record: the largest descriptor, eight references, one digest list (no Type of generation 1 has
    /// more than one), fresh, occurring again, reused and withdrawn.
    function test_one_unit_of_the_largest_record() public {
        unmodelled = true;
        bytes32 id = _largestType();
        bytes32 rec = rootIds[0];
        _candidates();
        for (uint256 j; j < builds.length; ++j) {
            _digestList(builds[j].ix, id);
            builds[j].ix.buildUnits(type(uint32).max);
        }
        Action[] memory a = new Action[](4);
        bytes[] memory b = new bytes[](4);
        bytes memory body = abi.encode(rec, rec, rec, rec, rec, rec, rec, rec);
        a[0].kind = ActionKind.PUBLISH;
        a[0].typeId = id;
        a[0].bodyHashOrRecordId = keccak256(body);
        b[0] = body;
        a[1].kind = ActionKind.PUBLISH;
        a[1].typeId = id;
        b[1] = bytes.concat(body, hex"01");
        a[1].bodyHashOrRecordId = keccak256(b[1]);
        a[2].kind = ActionKind.REUSE;
        a[2].typeId = id;
        a[2].bodyHashOrRecordId = Keys.record(id, body);
        a[3] = a[2];
        _execAs(address(this), a, b);
        (uint64 admissions,,,) = r.hot.counts();
        a = new Action[](3);
        for (uint256 i; i < 3; ++i) {
            a[i].kind = ActionKind.WITHDRAW;
            a[i].target = bytes32(uint256(admissions - 3 + i));
        }
        _execAs(address(this), a, new bytes[](3));
        _measureAll("the largest record");
        _report("the largest record");
    }

    /// The slots this suite writes are the slots the stores use.
    function test_the_slots_are_the_stores_own() public {
        seed = 27;
        for (uint256 i; i < 20; ++i) {
            _publication();
        }
        IPostingStore ps = IPostingStore(address(r.g.posting));
        bytes32 key = Keys.posting(typeIds[T_NAME], 1, 0, 0);
        (uint64 count, uint64 lives, uint64 last,) = ps.postingHead(PostingKey.wrap(key));
        uint256 head = uint256(vm.load(address(ps), bytes32(_slot(key, POSTING_ROOT))));
        assertEq(head, uint256(last) << 96 | uint256(lives) << 48 | count);
        IBitmapStore bs = IBitmapStore(address(r.g.bitmap));
        uint256 at;
        while (journal[at].kind != ActionKind.BIND) ++at;
        bytes32 scope = Keys.scope(journal[at].who, journal[at].purpose, journal[at].subject);
        (count, lives,,,, last) = bs.scopeHead(ScopeKey.wrap(scope));
        assertGt(count, 0, "a scope with an entry");
        head = uint256(vm.load(address(bs), bytes32(_slot(scope, BITMAP_ROOT))));
        assertEq(uint256(uint48(head)), count);
        assertEq(uint256(uint48(head >> 48)), lives);
        assertEq(head >> 208, last);
    }

    /// One digest list for `id`, in place of the generation's first: `_specs` is set by the constructor, so the spec's
    /// Type is written where `digestSpecCount` reads it.
    function _digestList(IGeneration1 ix, bytes32 id) internal {
        vm.record();
        ix.digestSpecCount(id);
        (bytes32[] memory reads,) = vm.accesses(address(ix));
        vm.store(address(ix), reads[reads.length - 1], id);
        assertEq(ix.digestSpecCount(id), 1, "the digest list is the Type's");
    }

    /// A Type with the largest descriptor: 4,096 bytes, 16 fields of which eight are references.
    function _largestType() internal returns (bytes32 id) {
        bytes memory initcode = type(AcceptAll).creationCode;
        address instance = Factory.deploy(initcode);
        uint256 nameLen = 255;
        uint256 descLen = 4096 - 134 - nameLen - 16 * 164;
        bytes memory d = new bytes(4096);
        (d[0], d[2], d[3], d[4], d[5], d[6], d[7]) =
        (bytes1(0x01), bytes1(0x03), bytes1(uint8(16)), 0x01, 0x01, 0x01, 0x01);
        d[13] = bytes1(uint8(nameLen));
        for (uint256 i; i < 20; ++i) {
            d[14 + i] = bytes20(declarationKey)[i];
        }
        _word(d, 34, keccak256("efs/test/largest/namespace"));
        _word(d, 66, instance.codehash);
        _word(d, 98, keccak256(initcode));
        d[130] = bytes1(uint8(descLen >> 8));
        d[131] = bytes1(uint8(descLen));
        d[132] = 0x01;
        for (uint256 i = 134; i < 134 + nameLen + descLen; ++i) {
            d[i] = 0x61;
        }
        bytes32[] memory refs = new bytes32[](8);
        for (uint256 f; f < 16; ++f) {
            uint256 q = 134 + nameLen + descLen + f * 164;
            _word(d, q, bytes32(f + 1));
            _word(d, q + 32, bytes32(uint256(7)));
            d[q + 64] = f < 8 ? bytes1(0x01) : bytes1(0x02);
            d[q + 67] = 0x20;
            if (f < 8) {
                refs[f] = typeIds[T_ROOT];
                _word(d, q + 132, refs[f]);
            }
        }
        id = Keys.typeId(
            keccak256(abi.encode(Keys.DOM_DESCRIBED_SHAPE, d)), refs, instance.codehash
        );
        bytes memory sig = _declare(r.registry, id);
        r.store.put(d, sig);
        r.registry.registerDescribed(d, sig, instance, "");
    }

    function _word(bytes memory d, uint256 at, bytes32 w) internal pure {
        assembly ("memory-safe") {
            mstore(add(add(d, 32), at), w)
        }
    }
}
