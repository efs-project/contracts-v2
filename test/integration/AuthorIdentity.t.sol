// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {GuardBase} from "../unit/ingress/GuardBase.sol";
import {KernelDeploy} from "../harness/KernelDeploy.sol";
import {IndexDoubleCore} from "../harness/doubles/IndexDoubles.sol";
import {MockRegistry} from "../harness/doubles/MockRegistry.sol";
import {Vm} from "forge-std/Vm.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {Layout} from "../../src/core/layout/Layout.sol";
import {Action, Intent, Native} from "../../src/interfaces/Actions.sol";
import {ILedger} from "../../src/interfaces/ILedger.sol";
import {ILedgerHot} from "../../src/interfaces/ILedgerHot.sol";
import {IdentityBasis, Status} from "../../src/interfaces/Results.sol";
import {AddressAuthors, Authors} from "../../src/interfaces/Views.sol";
import {
    AlreadyAdmitted,
    E_KEY_POINT,
    E_NATIVE_AMBIGUOUS,
    E_PRINCIPAL,
    E_SHARED_CALLER,
    E_SIGNATURE
} from "../../src/interfaces/Errors.sol";

contract WritesInConstructor {
    constructor(address l, Action[] memory a, bytes[] memory b, Native memory c) {
        ILedger(l).execute(a, b, c, "");
    }
}

/// notice Who a direct write is by (design §7.6): the caller names one of its address's two identities, the ledger
///         checks the name and never picks one, and the first use an address makes of one is its only author on that
///         Realm, whatever the address's code is later. Two Realms are two kernels in one EVM.
/// dev No supported schedule lets a key account take other code yet, so account code is set with `vm.etch`. The EVM
///      refuses to etch 0xef-prefixed code other than the EIP-7702 designator: 23 ordinary bytes and a longer runtime
///      stand for the "other code" a later fork may allow. The same answers are read back through `LedgerReads.authorsOf`.
contract AuthorIdentityTest is GuardBase {
    bytes internal constant REGULAR = hex"6000600055600160015560026002550000000000000000000000000000000000000000";
    KernelDeploy.Kernel internal b;
    bytes32 internal conA;
    bytes32 internal conB;

    function setUp() public override {
        super.setUp();
        KernelDeploy.Kernel memory ka = k;
        (MockRegistry ra, address ia) = (registry, index);
        registry = _newRegistry();
        k = KernelDeploy.deploy(address(this), address(registry), keccak256("realm/b"));
        hot = ILedgerHot(k.proxy);
        registry.setLedger(k.proxy);
        registry.setImplementation(address(registry));
        index = _newIndex(k.proxy);
        IndexDoubleCore(index).setReadiness(_readiness(index, 0, 0));
        _activateNext(index, KernelDeploy.s1Limits());
        b = k;
        (k, registry, index) = (ka, ra, ia);
        hot = ILedgerHot(k.proxy);
        conA = _con(k.proxy, signer);
        conB = _con(b.proxy, signer);
    }

    function _con(address l, address who) internal view returns (bytes32) {
        return Keys.contractPrincipal(ILedgerHot(l).realmOrigin(), who);
    }
    function _n(address l, bytes32 p) internal view returns (uint64 n) { (n,) = ILedgerHot(l).nonceOf(p); }
    function _etch23() internal { vm.etch(signer, abi.encodePacked(hex"600000", address(this))); }
    function _etch7702() internal { vm.etch(signer, abi.encodePacked(hex"ef0100", address(this))); }
    function _bad(uint8 r) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(E_PRINCIPAL.selector, r);
    }

    function _write(address l, address who, bytes32 as_, bytes32 salt) internal {
        uint64 n = _n(l, as_);
        vm.prank(who, who);
        ILedger(l).execute(_acts(_create(salt)), _bodies(1), _nativeFor(as_, n), "");
        assertEq(_n(l, as_), n + 1);
    }
    function _refused(address l, address who, bytes32 as_, bytes memory err) internal {
        (uint64 n, uint64 a) = (_n(l, as_), _pubs(l));
        vm.expectRevert(err);
        vm.prank(who, who);
        ILedger(l).execute(_acts(_create("x")), _bodies(1), _nativeFor(as_, n), "");
        assertEq(_pubs(l), a);
    }
    function _pubs(address l) internal view returns (uint64 p) { (,,, p) = ILedgerHot(l).counts(); }
    function _show(address l, address by) internal {
        (bytes32 x, bytes32 y) = _pub();
        vm.prank(by, by);
        ILedger(l).showKey(x, y);
    }
    function _pub() internal returns (bytes32, bytes32) {
        return (bytes32(vm.createWallet(PK).publicKeyX), bytes32(vm.createWallet(PK).publicKeyY));
    }

    function test_settled_identity_survives_any_code() public {
        _write(k.proxy, signer, pSigner, "1");
        _etch7702(); _write(k.proxy, signer, pSigner, "2");
        _etch23(); _write(k.proxy, signer, pSigner, "3");
        vm.etch(signer, REGULAR); _write(k.proxy, signer, pSigner, "4");
        _refused(k.proxy, signer, conA, _bad(2)); // and it cannot open a second one
        vm.etch(signer, ""); _write(k.proxy, signer, pSigner, "5");
        assertEq(_n(k.proxy, pSigner), 5);
    }

    function test_old_bindings_continue() public {
        vm.prank(signer, signer);
        ledger.execute(_acts(_bind(FOLDER, SUBJECT, ROLE, recA, 0)), _bodies(1), _nativeFor(pSigner, 0), "");
        _etch23();
        vm.prank(signer, signer);
        ledger.execute(_acts(_bind(FOLDER, SUBJECT, ROLE, recB, 1)), _bodies(1), _nativeFor(pSigner, 1), "");
        Raw memory h = _rawHead(pSigner, pos);
        assertEq(h.revision, 2);
        assertEq(h.word, recB);
        assertEq(_evidence(_nextPublication() - 1).principalKind, 1);
    }

    // ---- a Realm with no earlier evidence ------------------------------------------------------------------

    function test_fresh_realm_nothing_shown_is_a_refusal_not_a_split() public {
        _etch23();
        _refused(b.proxy, signer, pSigner, _bad(3));
        assertEq(_n(b.proxy, conB), 0);
    }

    function test_stranger_shows_the_key_and_settles_nothing() public {
        _etch23();
        _show(b.proxy, alice);
        uint256 snap = vm.snapshotState();
        // the account alone chooses: its key identity...
        _write(b.proxy, signer, pSigner, "key");
        _refused(b.proxy, signer, conB, _bad(2));
        vm.revertToStateAndDelete(snap);
        // ...or, in spite of the stranger, this Realm's contract identity
        _write(b.proxy, signer, conB, "con");
        // the stranger gained nothing
        _refused(b.proxy, alice, pSigner, _bad(1));
    }

    function test_contract_history_first_then_shown() public {
        _etch23();
        _write(b.proxy, signer, conB, "1");
        _show(b.proxy, alice); // accepted as evidence, changes nothing
        _refused(b.proxy, signer, pSigner, _bad(2));
        _write(b.proxy, signer, conB, "2");
        // synthetic: back to a key account. The first identity stays the only one, and stays usable
        _etch7702();
        _refused(b.proxy, signer, pSigner, _bad(2));
        _write(b.proxy, signer, conB, "3");
        vm.etch(signer, "");
        _refused(b.proxy, signer, pSigner, _bad(2));
        _write(b.proxy, signer, conB, "4");
        assertEq(_n(b.proxy, pSigner), 0);
    }

    /// Synthetic: both already exist (only another ledger version could have made them). Each by its own name.
    function test_two_existing_histories_stay_apart() public {
        vm.store(b.proxy, _slot(pSigner), bytes32((uint256(1) << 104) | (uint256(3) << 112) | 5));
        vm.store(b.proxy, _slot(conB), bytes32((uint256(4) << 104) | (uint256(4) << 112) | 9));
        _etch23();
        _write(b.proxy, signer, pSigner, "1");
        _write(b.proxy, signer, conB, "2");
        assertEq(_n(b.proxy, pSigner), 6);
        assertEq(_n(b.proxy, conB), 10);
    }

    function _slot(bytes32 p) internal pure returns (bytes32) {
        return bytes32(Layout.principalsRowsSlot(p));
    }

    /// The signed lane opens no second identity either.
    function test_signed_write_cannot_open_a_second_identity() public {
        _etch23();
        _write(k.proxy, signer, conA, "1");
        _etch7702();
        Action[] memory a = _acts(_create("s1"));
        (Intent memory it, bytes memory w) = _signed(a, keccak256(""));
        vm.expectRevert(abi.encodeWithSelector(E_SIGNATURE.selector, uint8(8)));
        ledger.executeSigned(it, a, _bodies(1), "", w);
    }

    function test_key_account_cannot_open_a_contract_identity() public {
        _refused(k.proxy, signer, conA, _bad(4));
        _etch7702();
        _refused(k.proxy, signer, conA, _bad(4));
    }

    // ---- established without the wallet's own number -------------------------------------------------------

    /// The settled fact is its own, not read from the sequence: an account settled by some other authorized act (a basis
    /// this build does not write) whose own sequence is still 0 keeps its identity too.
    function test_settled_with_no_direct_write_yet() public {
        uint256 slot = uint256(_slot(pSigner));
        // nonce 0, viewMutationVersion 0, keyShown 0, identityBasis 5, identitySince 7
        vm.store(b.proxy, bytes32(slot), bytes32((uint256(5) << 104) | (uint256(7) << 112)));
        assertEq(_n(b.proxy, pSigner), 0);
        _etch23();
        _write(b.proxy, signer, pSigner, "first");
        _refused(b.proxy, signer, conB, _bad(2));
    }

    function test_the_basis_is_recorded_once() public {
        _write(k.proxy, signer, pSigner, "1");
        uint256 slot = uint256(_slot(pSigner));
        uint256 w = uint256(hot.extsload(bytes32(slot)));
        assertEq(uint8(w >> 104), 1);
        assertEq(uint48(w >> 112), _pubs(k.proxy));
        _write(k.proxy, signer, pSigner, "2");
        assertEq(uint48(uint256(hot.extsload(bytes32(slot))) >> 112), _pubs(k.proxy) - 1);
        _etch23(); _show(b.proxy, alice); _write(b.proxy, signer, pSigner, "3");
        assertEq(uint8(uint256(ILedgerHot(b.proxy).extsload(bytes32(slot))) >> 104), 3);
    }

    // ---- callers -------------------------------------------------------------------------------------------

    function test_shared_callers_are_refused_before_anything_is_recorded() public {
        address[2] memory low = [address(0xaa), address(0xffff)];
        bytes memory err = abi.encodeWithSelector(E_SHARED_CALLER.selector);
        for (uint256 i; i < 2; ++i) {
            vm.etch(low[i], "");
            _refused(k.proxy, low[i], Keys.principal(low[i]), err);
            vm.etch(low[i], REGULAR);
            _refused(k.proxy, low[i], _con(k.proxy, low[i]), err);
        }
        address next = address(0x10000);
        _write(k.proxy, next, Keys.principal(next), "n");
        vm.etch(next, REGULAR);
        _write(b.proxy, next, _con(b.proxy, next), "n");
        // only as the would-be author: such an address may carry someone's signed write
        Action[] memory a = _acts(_create("s1"));
        (Intent memory it, bytes memory w) = _signed(a, keccak256(""));
        vm.prank(address(0xaa), address(0xaa));
        ledger.executeSigned(it, a, _bodies(1), "", w);
    }

    function test_constructor_is_refused_whatever_it_names() public {
        address at = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        vm.expectRevert(E_NATIVE_AMBIGUOUS.selector);
        new WritesInConstructor(k.proxy, _acts(_create("c")), _bodies(1), _nativeFor(Keys.principal(at), 0));
        at = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        Native memory c = _nativeFor(_con(k.proxy, at), 0); // reads the ledger, so before expectRevert
        vm.expectRevert(E_NATIVE_AMBIGUOUS.selector);
        new WritesInConstructor(k.proxy, _acts(_create("c")), _bodies(1), c);
    }

    // ---- the name is checked first -------------------------------------------------------------------------

    function test_name_is_checked_before_the_number() public {
        Action[] memory a = _acts(_create("x"));
        vm.expectRevert(_bad(1));
        vm.prank(signer, signer);
        ledger.execute(a, _bodies(1), _nativeFor(pAlice, 99), "");
        vm.expectRevert(_bad(1));
        vm.prank(signer, signer);
        ledger.execute(a, _bodies(1), _nativeFor(0, 99), ""); // left empty: refused, never filled in
    }

    function test_a_plan_from_before_retirement_still_finds_itself() public {
        Action[] memory a = _acts(_create("plan"));
        vm.prank(signer, signer);
        ledger.execute(a, _bodies(1), _nativeFor(pSigner, 0), "");
        _etch23();
        vm.expectRevert(abi.encodeWithSelector(AlreadyAdmitted.selector, _pubs(k.proxy)));
        vm.prank(signer, signer);
        ledger.execute(a, _bodies(1), _nativeFor(pSigner, 0), "");
    }

    struct OldNative { uint64 nonce; uint64 deadline; bytes32 expectedExecutionSet; bytes32 expectedAcceptanceProfile; }
    function test_the_old_call_shape_is_gone() public {
        bytes4 old = bytes4(keccak256("execute((uint8,bytes32,bytes32,bytes32,bytes32,bytes32,bytes32,uint64,bytes32)[],bytes[],(uint64,uint64,bytes32,bytes32),bytes)"));
        assertEq(old, bytes4(0x2e6d7911)); // as main publishes it
        assertTrue(old != ILedger.execute.selector);
        OldNative memory o;
        uint64 n = _pubs(k.proxy);
        vm.prank(signer, signer);
        (bool ok,) = k.proxy.call(abi.encodeWithSelector(old, _acts(_create("x")), _bodies(1), o, bytes("")));
        assertFalse(ok);
        assertEq(_pubs(k.proxy), n);
    }

    // ---- signed lane, contracts, points --------------------------------------------------------------------

    function test_retired_key_is_refused_on_the_signed_lane() public {
        Action[] memory a = _acts(_create("s1"));
        (Intent memory it, bytes memory w) = _signed(a, keccak256(""));
        _etch23();
        vm.expectRevert(abi.encodeWithSelector(E_SIGNATURE.selector, uint8(7)));
        ledger.executeSigned(it, a, _bodies(1), "", w);
        vm.etch(signer, REGULAR);
        vm.expectRevert(abi.encodeWithSelector(E_SIGNATURE.selector, uint8(7)));
        ledger.executeSigned(it, a, _bodies(1), "", w);
        _etch7702();
        ledger.executeSigned(it, a, _bodies(1), "", w);
    }

    /// A relayed signed write is the key's own intent; it settles the key identity before the wallet ever calls.
    function test_signed_first_then_retired_direct() public {
        Action[] memory a = _acts(_create("s1"));
        (Intent memory it, bytes memory w) = _signed(a, keccak256(""));
        vm.prank(alice);
        ledger.executeSigned(it, a, _bodies(1), "", w);
        _etch23();
        _write(k.proxy, signer, pSigner, "then");
    }

    function test_a_contract_is_one_identity_per_realm() public {
        address safe = address(uint160(uint256(keccak256("safe"))));
        vm.etch(safe, REGULAR);
        _write(k.proxy, safe, _con(k.proxy, safe), "a");
        _write(b.proxy, safe, _con(b.proxy, safe), "b");
        _refused(k.proxy, safe, _con(b.proxy, safe), _bad(1));
        _refused(b.proxy, safe, Keys.principal(safe), _bad(2));
    }

    function test_points() public {
        (bytes32 x, bytes32 y) = _pub();
        uint256 p = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;
        bytes4 e = E_KEY_POINT.selector;
        ILedger l = ILedger(b.proxy);
        vm.expectRevert(e); l.showKey(x, bytes32(uint256(y) ^ 1)); // not on the curve
        vm.expectRevert(e); l.showKey(0, 0);
        vm.expectRevert(e); l.showKey(bytes32(p), y); // not below the field prime
        // x = 1 is on the curve; x = 1 + p names the same point in a second spelling, and is refused
        uint256 y1 = 0x4218F20AE6C646B363DB68605822FB14264CA8D2587FDD6FBC750D587E76A7EE;
        l.showKey(bytes32(uint256(1)), bytes32(y1));
        vm.expectRevert(e); l.showKey(bytes32(uint256(1) + p), bytes32(y1));
        assertEq(l.showKey(x, y), pSigner);
    }

    function test_showing_a_key_logs_once_and_says_nothing_about_authorship() public {
        (bytes32 x, bytes32 y) = _pub();
        vm.expectEmit(k.proxy);
        emit ILedger.KeyShown(pSigner, x, y);
        _show(k.proxy, alice);
        vm.recordLogs();
        _show(k.proxy, signer); // again, by anyone: no second event, no change
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 0);
        AddressAuthors memory r = _row(k.proxy, signer);
        assertTrue(r.keyShown);
        assertEq(uint8(r.authors), uint8(Authors.NONE), "shown is not settled");
    }

    // ---- the reader's answer -------------------------------------------------------------------------------

    function _row(address l, address who) internal view returns (AddressAuthors memory) {
        address[] memory one = new address[](1);
        one[0] = who;
        (Status st, AddressAuthors[] memory rows,) = reads.authorsOf(l, one);
        assertEq(uint8(st), uint8(Status.PRESENT));
        return rows[0];
    }

    function _is(AddressAuthors memory r, Authors a, uint8 keyBasis, uint8 contractBasis) internal pure {
        assertEq(uint8(r.authors), uint8(a), "authors");
        assertEq(r.keyBasis, keyBasis, "key basis");
        assertEq(r.contractBasis, contractBasis, "contract basis");
        assertEq(r.keySince != 0, keyBasis != 0);
        assertEq(r.contractSince != 0, contractBasis != 0);
        if (a != Authors.NONE) assertFalse(r.mayStartAsKey || r.mayStartAsContract, "settled");
    }

    function test_the_reader_tells_the_four_answers_apart() public {
        AddressAuthors memory r = _row(k.proxy, signer);
        _is(r, Authors.NONE, 0, 0);
        assertEq(r.keyPrincipal, pSigner, "both ids are always filled");
        assertEq(r.contractPrincipal, conA);
        assertTrue(r.mayStartAsKey && !r.mayStartAsContract, "a key account");
        _etch23();
        r = _row(b.proxy, signer);
        assertTrue(!r.mayStartAsKey && r.mayStartAsContract, "other code, key not shown");
        _show(b.proxy, alice);
        r = _row(b.proxy, signer);
        _is(r, Authors.NONE, 0, 0);
        assertTrue(r.mayStartAsKey && r.mayStartAsContract, "shown: the account chooses");
        uint256 snap = vm.snapshotState();
        _write(b.proxy, signer, pSigner, "key");
        _is(_row(b.proxy, signer), Authors.KEY, IdentityBasis.KEY_SHOWN, 0);
        vm.revertToStateAndDelete(snap);
        _write(b.proxy, signer, conB, "con");
        _is(_row(b.proxy, signer), Authors.CONTRACT, 0, IdentityBasis.CONTRACT);
        vm.etch(signer, "");
        _is(_row(b.proxy, signer), Authors.CONTRACT, 0, IdentityBasis.CONTRACT);
        _is(_row(k.proxy, signer), Authors.NONE, 0, 0); // another Realm settles its own
        vm.store(b.proxy, _slot(pSigner), bytes32((uint256(1) << 104) | (uint256(3) << 112) | 5));
        _is(_row(b.proxy, signer), Authors.BOTH, IdentityBasis.KEY_ACCOUNT, IdentityBasis.CONTRACT);
    }

    function test_a_signed_first_write_settles_by_signature() public {
        Action[] memory a = _acts(_create("s1"));
        (Intent memory it, bytes memory w) = _signed(a, keccak256(""));
        ledger.executeSigned(it, a, _bodies(1), "", w);
        AddressAuthors memory r = _row(k.proxy, signer);
        _is(r, Authors.KEY, IdentityBasis.KEY_SIGNATURE, 0);
        assertEq(r.keySince, _pubs(k.proxy));
    }

    /// The reader's "what could it first write as" is the ledger's own rule, for every code shape, shown or not.
    function testFuzz_the_reader_agrees_with_the_ledger_on_a_first_write(
        uint160 low,
        uint8 code,
        bool small,
        bool asKey
    ) public {
        address who = small ? address(low % 0x10004) : address(low);
        vm.assume(who != address(0) && who.code.length == 0 && uint160(who) > 0x20);
        vm.assume(who != address(vm) && who != address(this));
        if (code % 4 == 1) vm.etch(who, abi.encodePacked(hex"ef0100", address(this)));
        if (code % 4 == 2) vm.etch(who, abi.encodePacked(hex"600000", address(this)));
        if (code % 4 == 3) vm.etch(who, REGULAR);
        AddressAuthors memory r = _row(k.proxy, who);
        bytes32 named = asKey ? r.keyPrincipal : r.contractPrincipal;
        vm.prank(who, who);
        (bool ok,) = k.proxy
            .call(
                abi.encodeCall(
                    ILedger.execute, (_acts(_create("x")), _bodies(1), _nativeFor(named, 0), "")
                )
            );
        assertEq(ok, asKey ? r.mayStartAsKey : r.mayStartAsContract);
        assertEq(_row(k.proxy, who).authors != Authors.NONE, ok);
    }

    function test_the_reader_keeps_no_answer_apart_from_none() public {
        address[] memory one = new address[](1);
        one[0] = signer;
        (Status st, AddressAuthors[] memory rows,) = reads.authorsOf(address(0xdead), one);
        assertEq(uint8(st), uint8(Status.UNKNOWN), "no ledger there");
        assertEq(rows.length, 0);
        (st, rows,) = reads.authorsOf(address(registry), one);
        assertEq(uint8(st), uint8(Status.UNSUPPORTED), "code, but not this layout");
        assertEq(rows.length, 0);
        uint16 cap = KernelDeploy.s1Limits().maxReadIds;
        (st, rows,) = reads.authorsOf(k.proxy, new address[](uint256(cap) + 1));
        assertEq(uint8(st), uint8(Status.LIMIT_EXCEEDED));
        assertEq(rows.length, 0);
    }
}
