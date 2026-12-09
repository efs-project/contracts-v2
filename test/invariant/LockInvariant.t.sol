// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {Target} from "efs-target/Target.sol";
import {GuardBase} from "../unit/ingress/GuardBase.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {BaseIndexDouble, IndexDoubleCore} from "../harness/doubles/IndexDoubles.sol";
import {
    AttackIndex,
    BudgetBurning,
    LateRefusing,
    MalformedFinal,
    OversizedCallback,
    PhaseRefusing,
    WritingFinal
} from "../harness/doubles/IndexDoubles.sol";
import {ReentrantAcceptor} from "../harness/doubles/Acceptors.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Action, ActionKind, Intent} from "../../src/interfaces/Actions.sol";
import {Phase} from "../../src/interfaces/Results.sol";
import {ILedger} from "../../src/interfaces/ILedger.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {ILedgerControl, ActivationSet} from "../../src/interfaces/ILedgerControl.sol";
import {Effect} from "../../src/interfaces/Index.sol";
import {E_PUBLICATION_ACTIVE} from "../../src/interfaces/Errors.sol";

/// @notice An honest index that records the lock word it reads through `exttload` and `extsload` in each callback.
///         A publication must hold the lock while it runs: the word a callback reads is never zero.
contract LockObservingIndex is BaseIndexDouble {
    bytes32 public prefixWord;
    bytes32 public prefixWordBySload;
    uint8 public prefixPhase;
    uint64 public prefixCallsSeen;

    constructor(address ledger_) BaseIndexDouble(ledger_) {}

    function onAdmission(uint64 publication, Effect[] calldata effects, bytes32[] calldata refs)
        public
        override
        returns (bytes4)
    {
        prefixWord = ILedgerHot(msg.sender).exttload(Layout.LEDGER_LOCK_ROOT);
        prefixWordBySload = ILedgerHot(msg.sender).extsload(Layout.LEDGER_LOCK_ROOT);
        (prefixPhase,,,) = ILedgerHot(msg.sender).phase();
        ++prefixCallsSeen;
        return super.onAdmission(publication, effects, refs);
    }
}

/// @notice The handler of the lock invariant (`efs-target/Lock.sol`, docs/design/compat-targets.md): the guard fixture (capabilities b0 and b1, so
///         guarded and signed publications are live) with one external function per kind of call. After every
///         inner call, admitted or refused, it reads the lock word; a nonzero word is counted in `violations`,
///         never reverted on, so a run that ignores handler reverts cannot hide it.
/// @dev A handler call is one transaction with several inner calls, so the lock slot is also set and cleared more
///      than once in one transaction (warm, original value zero).
contract LockHandler is GuardBase {
    bytes32 internal constant LOCK = Layout.LEDGER_LOCK_ROOT;
    bytes32 internal constant TYPE_REENTRANT = keccak256("efs/test/lock/type/reentrant");
    /// The gas of each inner call: far more than any publication here needs, and a bound on what an index double
    /// that burns its whole budget can burn.
    uint256 internal constant SEND_GAS = 30_000_000;

    uint256 public violations;
    uint256 public checks;
    /// Calls that returned, by kind: 0 publish, 1 reuse, 2 create, 3 bind, 4 unbind, 5 release, 6 withdraw,
    /// 7 batch, 8 guarded, 9 signed, 10 key principal, 11 re-entrant rule, 12 activation, 13 transition.
    uint256[14] public landed;
    /// Calls that reverted and were caught.
    uint256 public refused;
    /// Publications sent with a gas limit that ran out somewhere inside the kernel.
    uint256 public starvedOut;

    bytes32[] internal records;
    uint64[] internal admissions;
    address[] internal indexes;
    uint256 internal counter;

    /// Called once by the test right after construction, not from the constructor: the fixture's setUp publishes as
    /// this contract, and a sender with no code yet (a contract under construction) is refused E_NATIVE_AMBIGUOUS.
    function init() external {
        require(checks == 0, "init once");
        setUp();
        _registerType(TYPE_REENTRANT, address(new ReentrantAcceptor()));
        indexes.push(index); // the honest recording index of the fixture
        indexes.push(address(new LockObservingIndex(k.proxy)));
        indexes.push(address(new AttackIndex(k.proxy))); // re-enters by CALL (prefix) and STATICCALL (final)
        indexes.push(address(new LateRefusing(k.proxy, bytes32(0)))); // refuses every final call
        indexes.push(address(new PhaseRefusing(k.proxy, 0, false))); // asserts the phase in both callbacks
        indexes.push(address(new PhaseRefusing(k.proxy, 0, true))); // and refuses the final call
        indexes.push(address(new WritingFinal(k.proxy, false))); // writes in the static final call
        indexes.push(address(new WritingFinal(k.proxy, true)));
        indexes.push(address(new BudgetBurning(k.proxy, 0, type(uint256).max))); // burns the final budget
        indexes.push(address(new MalformedFinal(k.proxy, 31)));
        indexes.push(address(new OversizedCallback(k.proxy, 8_192, true)));
        _check();
    }

    // ---- the check ----------------------------------------------------------------------------------------

    function lockWord() public view returns (bytes32) {
        return hot.exttload(LOCK);
    }

    function _check() internal {
        ++checks;
        (uint8 phase,,,) = hot.phase();
        if (hot.exttload(LOCK) != 0 || hot.extsload(LOCK) != 0 || phase != Phase.IDLE) {
            ++violations;
        }
    }

    /// One native publication through a caught external call; true when it was admitted.
    function _send(Action[] memory a, bytes[] memory b, bytes memory guard)
        internal
        returns (bool)
    {
        try ledger.execute{gas: SEND_GAS}(a, b, _native(_nonce(principal)), guard) returns (
            uint64, uint64 first
        ) {
            for (uint256 i; i < a.length; ++i) {
                if (a[i].kind == ActionKind.PUBLISH) {
                    // keep the record and its admission for later REUSE and WITHDRAW
                    records.push(Keys.recordFromHash(a[i].typeId, a[i].bodyHashOrRecordId));
                    admissions.push(first + uint64(i));
                }
            }
            _check();
            return true;
        } catch {
            ++refused;
            _check();
            return false;
        }
    }

    function _body(uint256 seed) internal returns (bytes memory) {
        return abi.encode("lock/body", seed, ++counter);
    }

    function _subject(uint256 seed) internal pure returns (bytes32) {
        return keccak256(abi.encode("lock/subject", seed % 4));
    }

    function _head(bytes32 subject) internal view returns (uint8 state, uint64 revision) {
        (state, revision,,,,,,) = hot.head(_key(principal, FOLDER, subject, ROLE));
    }

    // ---- every action kind, unguarded --------------------------------------------------------------------

    function publish(uint256 seed) external {
        bytes memory body = _body(seed);
        if (_send(_acts(_publish(TYPE_OK, body)), _bodies(1, 0, body), "")) ++landed[0];
    }

    function reuse(uint256 seed) external {
        bytes32 record = records.length == 0 ? recA : records[seed % records.length];
        if (_send(_acts(_reuse(TYPE_OK, record)), _bodies(1), "")) ++landed[1];
    }

    function create(uint256 seed) external {
        if (_send(_acts(_create(keccak256(_body(seed)))), _bodies(1), "")) ++landed[2];
    }

    function bind(uint256 seed) external {
        bytes32 subject = _subject(seed);
        (, uint64 revision) = _head(subject);
        bytes32 target = seed & 1 == 0 ? recA : recB;
        if (_send(_acts(_bind(FOLDER, subject, ROLE, target, revision)), _bodies(1), "")) {
            ++landed[3];
        }
    }

    function unbind(uint256 seed) external {
        bytes32 subject = _subject(seed);
        (, uint64 revision) = _head(subject);
        if (_send(_acts(_unbind(FOLDER, subject, ROLE, revision)), _bodies(1), "")) ++landed[4];
    }

    function release(uint256 seed) external {
        bytes32 subject = _subject(seed);
        (, uint64 revision) = _head(subject);
        if (_send(_acts(_release(FOLDER, subject, ROLE, revision)), _bodies(1), "")) ++landed[5];
    }

    function withdraw(uint256 seed) external {
        if (admissions.length == 0) return;
        uint64 admission = admissions[seed % admissions.length];
        if (_send(_acts(_withdraw(admission)), _bodies(1), "")) ++landed[6];
    }

    /// CREATE, PUBLISH and a statement at one position in one publication.
    function batch(uint256 seed) external {
        bytes memory body = _body(seed);
        bytes32 subject = _subject(seed >> 8);
        (uint8 state, uint64 revision) = _head(subject);
        Action memory statement = state == 1 && seed & 1 == 0
            ? _unbind(FOLDER, subject, ROLE, revision)
            : _bind(FOLDER, subject, ROLE, recA, revision);
        Action[] memory a =
            _acts(_create(keccak256(_body(seed))), _publish(TYPE_OK, body), statement);
        if (_send(a, _bodies(3, 1, body), "")) ++landed[7];
    }

    // ---- guarded, signed, a key principal ----------------------------------------------------------------

    /// A read set over one of the author's heads: the head as stored (it passes) or a stale one (refused).
    function guarded(uint256 seed) external {
        bytes32 subject = _subject(seed);
        bytes32 position = Keys.position(FOLDER, subject, ROLE);
        Raw memory h = _rawHead(principal, position);
        bytes32 expected = _snapWith(h, seed & 1 == 0 ? h.word : keccak256("lock/stale"));
        bytes memory guard = _guard1(principal, position, expected);
        if (_send(_acts(_create(keccak256(_body(seed)))), _bodies(1), guard)) ++landed[8];
    }

    function signed(uint256 seed) external {
        Action[] memory a = _acts(_create(keccak256(_body(seed))));
        bytes memory guard = "";
        if (seed & 1 == 1) {
            Raw memory h = _rawHead(principal, pos);
            guard = _guard1(principal, pos, _snapWith(h, h.word));
        }
        (Intent memory it, bytes memory w) = _signed(a, keccak256(guard));
        if (seed & 2 == 2) it.nonce += 1; // a wrong nonce: the signature no longer matches either
        try ledger.executeSigned{gas: SEND_GAS}(it, a, _bodies(1), guard, w) {
            ++landed[9];
        } catch {
            ++refused;
        }
        _check();
    }

    function asKey(uint256 seed) external {
        address eoa = address(uint160(uint256(keccak256(abi.encode("lock/eoa", seed % 3)))));
        bytes32 p = Keys.principal(eoa);
        Action[] memory a = _acts(_create(keccak256(_body(seed))));
        // the nonce is read before the prank: a read between `vm.prank` and the call would take the prank
        uint64 n = _nonce(p);
        bytes[] memory b = _bodies(1);
        vm.prank(eoa, eoa);
        try ledger.execute{gas: SEND_GAS}(a, b, _native(n), "") {
            ++landed[10];
        } catch {
            ++refused;
        }
        _check();
    }

    // ---- calls that are refused ---------------------------------------------------------------------------

    /// A refusing rule, a wrong nonce, an empty batch, a bad shape, a body that is not the one named.
    function refusedCall(uint256 seed) external {
        bytes memory body = _body(seed);
        uint256 which = seed % 5;
        Action[] memory a = _acts(_publish(which == 0 ? TYPE_REJECT : TYPE_OK, body));
        bytes[] memory b = _bodies(1, 0, body);
        uint64 nonce = _nonce(principal);
        if (which == 1) nonce += 7;
        if (which == 2) (a, b) = (new Action[](0), new bytes[](0));
        if (which == 3) a[0].target = keccak256("lock/forbidden field");
        if (which == 4) b[0] = "another body";
        try ledger.execute{gas: SEND_GAS}(a, b, _native(nonce), "") {
            ++landed[0];
        } catch {
            ++refused;
        }
        _check();
    }

    /// The same publication under a gas limit that may run out anywhere inside the kernel: before the lock, in a
    /// delegate, in a callback, or after the clear. It either lands or reverts whole.
    function starved(uint256 seed, uint256 gasLimit) external {
        bytes memory body = _body(seed);
        Action[] memory a = _acts(
            _create(keccak256(_body(seed))),
            _publish(TYPE_OK, body),
            _bind(FOLDER, keccak256(_body(seed)), ROLE, recA, 0)
        );
        // up to 6M: enough on every profile (the amsterdam profile draws state gas from the call's own gas)
        gasLimit = bound(gasLimit, 25_000, 6_000_000);
        (bool ok,) = k.proxy.call{gas: gasLimit}(
            abi.encodeCall(
                ILedger.execute, (a, _bodies(3, 1, body), _native(_nonce(principal)), "")
            )
        );
        if (ok) ++landed[7];
        else ++starvedOut;
        _check();
    }

    // ---- re-entry: from a rule, from the index callback, from the final (validator) callback -------------

    /// The Type's rule tries to re-enter `execute` from inside `accept`; the publication lands only because the
    /// re-entry was refused.
    function reentrantRule(uint256 seed) external {
        bytes memory body = _body(seed);
        if (_send(_acts(_publish(TYPE_REENTRANT, body)), _bodies(1, 0, body), "")) ++landed[11];
    }

    /// The controller relay of the attacking index: a callback calls this, this calls the ledger as its
    /// controller. A success is counted as a violation (it would be a write inside a publication).
    function reenter(bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = k.proxy.call(data);
        if (ok) ++violations;
        assembly ("memory-safe") {
            revert(add(ret, 0x20), mload(ret))
        }
    }

    // ---- control ------------------------------------------------------------------------------------------

    /// Activates the next revision over one of the index doubles: the honest ones, the attacking one (it
    /// re-enters `execute`, `abortTransition` and, through `reenter`, the controller's `activate` from both
    /// callbacks) and the ones that refuse, write, burn or answer badly in the final call.
    function useIndex(uint256 seed) external {
        address idx = indexes[seed % indexes.length];
        if (idx == indexes[2] && AttackIndex(idx).attempts() == 1) {
            AttackIndex(idx)
                .addAttempt(
                    k.proxy,
                    abi.encodeCall(ILedgerControl.abortTransition, ()),
                    E_PUBLICATION_ACTIVE.selector
                );
            AttackIndex(idx)
                .addAttempt(
                    address(this),
                    abi.encodeCall(this.reenter, (_nextSetCalldata(idx))),
                    E_PUBLICATION_ACTIVE.selector
                );
        }
        try this.activateOver(idx) {
            ++landed[12];
        } catch {
            ++refused;
        }
        _check();
    }

    function activateOver(address idx) external {
        require(msg.sender == address(this), "handler only");
        _useIndex(idx);
    }

    function _nextSetCalldata(address idx) internal view returns (bytes memory) {
        ActivationSet memory set = KernelDeploy.genesisSet(
            k, address(this), address(registry), idx, IndexDoubleCore(idx).manifestHash()
        );
        set.revision = hot.revision() + 1;
        set.limits = KernelDeploy.s1Limits();
        set.capabilities = _capabilities();
        return abi.encodeCall(ILedgerControl.activate, (set));
    }

    /// A transition begun, a publication refused inside its window, and the transition aborted after its deadline.
    function transition(uint256 seed) external {
        uint48 deadline = uint48(block.number + 1 + seed % 3);
        try ILedgerControl(k.proxy).beginTransition(hot.revision() + 1, deadline) {
            _check();
            _send(_acts(_create(keccak256(_body(seed)))), _bodies(1), "");
            vm.roll(uint256(deadline) + 1);
            try ILedgerControl(k.proxy).abortTransition() {
                ++landed[13];
            } catch {
                ++refused;
            }
        } catch {
            ++refused;
        }
        _check();
    }

    /// Control calls by a stranger: every one is refused.
    function strangerControl(uint256 seed) external {
        bytes memory data = seed % 3 == 0
            ? _nextSetCalldata(index)
            : seed % 3 == 1
                ? abi.encodeCall(
                    ILedgerControl.beginTransition, (hot.revision() + 1, uint48(block.number + 5))
                )
                : abi.encodeCall(ILedgerControl.abortTransition, ());
        vm.prank(address(0xBAD));
        (bool ok,) = k.proxy.call(data);
        if (ok) ++landed[13];
        else ++refused;
        _check();
    }

    function observer() external view returns (LockObservingIndex) {
        return LockObservingIndex(indexes[1]);
    }

    function proxy() external view returns (address) {
        return k.proxy;
    }

    function landedAll() external view returns (uint256[14] memory) {
        return landed;
    }
}

/// @notice The invariant of the publication lock on every build target (`efs-target/Lock.sol`,
///         docs/design/compat-targets.md): the lock word is zero and the phase IDLE after every call that returns.
///         With transient storage (the prague target) a missed clear heals at the end of the transaction; with
///         ordinary storage (`compat/impl/LockStorage.sol`) it would lock the Realm for good, so this is checked after
///         every call of a random sequence: publications of every action kind, guarded and unguarded, signed, by a
///         contract principal and by key principals; refused calls caught with `try`; publications that run out of
///         gas at a random point; control calls; re-entry from a rule, from the index's prefix callback and from
///         its final callback; and index doubles that refuse, write, burn or answer badly in the final phase.
/// forge-config: default.invariant.runs = 12
/// forge-config: default.invariant.depth = 64
/// forge-config: ci.invariant.runs = 24
/// forge-config: ci.invariant.depth = 96
/// forge-config: amsterdam.invariant.runs = 12
/// forge-config: amsterdam.invariant.depth = 64
contract LockInvariantTest is Test {
    LockHandler internal handler;
    ILedgerHot internal hot;

    function setUp() public {
        handler = new LockHandler();
        handler.init();
        hot = ILedgerHot(handler.proxy());
        bytes4[] memory s = new bytes4[](18);
        s[0] = LockHandler.publish.selector;
        s[1] = LockHandler.reuse.selector;
        s[2] = LockHandler.create.selector;
        s[3] = LockHandler.bind.selector;
        s[4] = LockHandler.unbind.selector;
        s[5] = LockHandler.release.selector;
        s[6] = LockHandler.withdraw.selector;
        s[7] = LockHandler.batch.selector;
        s[8] = LockHandler.guarded.selector;
        s[9] = LockHandler.signed.selector;
        s[10] = LockHandler.asKey.selector;
        s[11] = LockHandler.refusedCall.selector;
        s[12] = LockHandler.starved.selector;
        s[13] = LockHandler.reentrantRule.selector;
        s[14] = LockHandler.useIndex.selector;
        s[15] = LockHandler.transition.selector;
        s[16] = LockHandler.strangerControl.selector;
        s[17] = LockHandler.bind.selector; // statements twice as often: they drive the head states
        targetContract(address(handler));
        targetSelector(FuzzSelector({addr: address(handler), selectors: s}));
    }

    function invariant_the_lock_word_is_zero_after_every_call() public view {
        _assertClear();
    }

    function _assertClear() internal view {
        assertEq(hot.exttload(Layout.LEDGER_LOCK_ROOT), 0, "the lock word is zero");
        assertEq(hot.extsload(Layout.LEDGER_LOCK_ROOT), 0, "the same slot through extsload");
        assertEq(vm.load(address(hot), Layout.LEDGER_LOCK_ROOT), 0, "the slot itself");
        (uint8 phase,,,) = hot.phase();
        assertEq(phase, Phase.IDLE, "the phase is IDLE");
        assertEq(handler.violations(), 0, "a call inside a handler step left the lock set");
    }

    /// The same handler walked once in a fixed order, so the suite proves that every kind of call it names does
    /// land (an invariant run that only ever saw refusals would prove nothing), and that a publication holds the
    /// lock while it runs: the word a callback reads through `exttload` is nonzero, phase APPLYING, and is the
    /// stored word where the target keeps the lock in storage; where it keeps it in transient storage the storage
    /// slot stays zero (reserved, never written).
    function test_every_kind_of_call_lands_and_leaves_the_lock_clear() public {
        handler.publish(1);
        handler.reuse(0);
        handler.create(2);
        handler.bind(4);
        handler.unbind(4);
        handler.bind(4); // a restore
        handler.release(4);
        handler.withdraw(0);
        handler.batch(5 << 8);
        handler.guarded(6); // the head as stored
        handler.guarded(7); // a stale head: refused
        handler.signed(0);
        handler.signed(1); // signed and guarded
        handler.signed(2); // refused
        handler.asKey(1);
        handler.reentrantRule(3);
        handler.transition(0);
        handler.strangerControl(0);
        handler.strangerControl(1);
        handler.strangerControl(2);
        for (uint256 i; i < 5; ++i) {
            handler.refusedCall(i);
        }
        _assertClear();
        uint256[14] memory landed = handler.landedAll();
        for (uint256 i; i < 12; ++i) {
            assertGt(landed[i], 0, string.concat("kind ", vm.toString(i), " never landed"));
        }
        assertGt(landed[13], 0, "the transition was begun and aborted");
        assertGe(handler.refused(), 5 + 3 + 2, "the refused calls were refused");

        // the observing index: the lock is held while a publication runs
        handler.useIndex(1);
        handler.batch(9 << 8);
        LockObservingIndex seen = handler.observer();
        assertEq(seen.prefixCallsSeen(), 3, "one prefix callback per action");
        assertTrue(seen.prefixWord() != 0, "a callback reads a nonzero lock word");
        if (Target.LOCK_IS_TRANSIENT) {
            assertEq(
                seen.prefixWordBySload(),
                0,
                "the storage slot stays zero: the lock is not in storage on this target"
            );
        } else {
            assertEq(seen.prefixWord(), seen.prefixWordBySload(), "exttload reads storage");
        }
        assertEq(seen.prefixPhase(), Phase.APPLYING);
        assertEq(
            uint8(uint256(seen.prefixWord())), Phase.APPLYING, "the phase is the word's low byte"
        );
        _assertClear();

        // every index double in turn, a publication over each: the attacking one lands (its re-entries were all
        // refused), the refusing, writing, burning and badly answering ones revert the publication whole
        uint256 before = handler.landed(7);
        uint256 refusedBefore = handler.refused();
        for (uint256 i = 2; i < 11; ++i) {
            handler.useIndex(i);
            handler.batch(uint256(i) << 8);
            _assertClear();
        }
        assertEq(handler.landed(12), 10, "every activation landed");
        assertEq(handler.landed(7) - before, 2, "attack and phase-asserting indexes admit");
        assertEq(handler.refused() - refusedBefore, 7, "the other seven refuse in the final phase");

        // gas limits from too little to enough: each either lands or reverts whole
        handler.useIndex(0);
        for (uint256 g = 25_000; g <= 500_000; g += 19_000) {
            handler.starved(g, g);
        }
        for (uint256 g = 500_000; g <= 6_000_000; g += 500_000) {
            handler.starved(g, g);
        }
        emit log_named_uint("gas limits that ran out inside the kernel", handler.starvedOut());
        assertGt(handler.starvedOut(), 5, "some limits ran out inside the kernel");
        assertGt(handler.landed(7) - before, 2, "some limits were enough");
        _assertClear();
        // one check at init and one or more per handler call above: 87 on this walk (the bound was a miscount)
        assertGe(handler.checks(), 80, "the lock was checked after every call");
    }
}
