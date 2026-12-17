// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Vm} from "forge-std/Vm.sol";
import {TopicReadersBase} from "./TopicReadersBase.sol";
import {EfsFiles} from "../../src/lib/EfsFiles.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Action, Native, Purpose} from "../../src/interfaces/Actions.sol";
import {ILedgerCommitments} from "../../src/interfaces/ILedgerCommitments.sol";

/// @notice What a lone first statement pays that the gas model's row for it does not count. Three things, each
///         measured apart here; docs/design/first-statement-cost.md reads these figures and proposes the terms.
///
///         1. The store's attach, once per Realm. The first live write to an index store sets `attached` and pushes
///            the first writer range (`StoreBase._attach`): three fresh storage slots. A record writes only the
///            posting store and a statement both (`RealmIndex._fold`), so the Realm's seed record attaches the
///            posting store and the Realm's first BIND or UNBIND, whoever makes it, attaches the bitmap store.
///         2. The author's first publication ever (the model's `firstWriteSurcharge`).
///         3. The state of each list the statement files in. An append costs least into a part-filled word, more
///            into a new list, and most where it takes a fresh word of an existing list. Each row of the model is
///            measured in one state.
///
///         The model's harness (test/integration/GasModel.t.sol) measures an author that has written, in a Realm
///         whose stores are attached: it measures neither 1 nor 2, and 3 in the one state each row's setup leaves.
///         The figures are logged, not asserted; what is asserted is that the terms exist, are the same for every
///         kind of statement, and order as the note says.
contract FirstStatementCostTest is TopicReadersBase {
    bytes32 internal constant SUBFOLDER = keccak256("efs/purpose/subfolder/1");

    bytes32 internal a;
    bytes32 internal ab;
    bytes32 internal abc;
    bytes32 internal abcd;
    bytes32 internal zq;
    bytes32 internal thing;

    bytes32[] internal more;

    /// State gas of the last measured publication (part of its total).
    int256 internal stateGas;

    function setUp() public override {
        super.setUp();
        bytes[] memory w = new bytes[](4);
        (w[0], w[1], w[2], w[3]) = (bytes("a"), bytes("b"), bytes("c"), bytes("d"));
        (Action[] memory acts, bytes[] memory bodies, bytes32 id) =
            EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), acts, bodies);
        abcd = id;
        a = EfsTopics.wordPageId(_topicTypes().word, "a");
        ab = EfsTopics.childId(
            _topicTypes().topic, a, EfsTopics.wordPageId(_topicTypes().word, "b")
        );
        abc = EfsTopics.childId(
            _topicTypes().topic, ab, EfsTopics.wordPageId(_topicTypes().word, "c")
        );
        w = new bytes[](2);
        (w[0], w[1]) = (bytes("z"), bytes("q"));
        (acts, bodies, zq) = EfsTopics.registerPath(_topicTypes(), w);
        _execAs(address(this), acts, bodies);
        thing = _things(1)[0];
        more = _things(8);
    }

    // ---- one publication, as a transaction of its own ---------------------------------------------------------

    function _ctx(address who, Action[] memory acts) internal view returns (Native memory c) {
        (c.nonce,) = r.hot.nonceOf(_pid(who));
        c.expectedPrincipal = _pid(who);
        c.expectedExecutionSet = r.hot.executionSet();
        c.expectedAcceptanceProfile =
            ILedgerCommitments(r.hot.ingress()).acceptanceProfileOf(address(r.ledger), acts);
    }

    function _gas(address who, Action[] memory acts, bytes[] memory bodies)
        internal
        returns (uint256)
    {
        Native memory c = _ctx(who, acts);
        _cool();
        vm.prank(who, who);
        r.ledger.execute(acts, bodies, c, "");
        Vm.Gas memory frame = vm.lastFrameGas();
        stateGas = frame.gasStateUsed; // non-zero only where the schedule splits state gas off (amsterdam)
        return frame.gasTotalUsed;
    }

    /// The statement under test, by `who`: 0 a mark, 1 a setting (PROPERTY), 2 a tag, 3 a named file, 4 a lone
    /// "not this" (an UNBIND where the author has said nothing).
    function _statement(uint256 kind, address who)
        internal
        view
        returns (Action[] memory acts, bytes[] memory bodies)
    {
        if (kind == 3) {
            (acts, bodies,,) = EfsFiles.createFile(
                ft, _pid(who), a, keccak256(abi.encode("first", who)), "notes.txt", "doc", true
            );
            return (acts, bodies);
        }
        bodies = new bytes[](1);
        if (kind == 0) {
            acts = _one(EfsFiles.bindWithStrength(SUBFOLDER, a, ab, ab, 0, 0));
        } else if (kind == 1) {
            acts = _one(EfsFiles.bindWithStrength(Purpose.PROPERTY, a, ab, ab, 0, 0));
        } else if (kind == 2) {
            acts = _one(EfsTopics.tag(a, thing, 0, 0));
        } else {
            acts = _one(EfsFiles.unbind(SUBFOLDER, a, ab, 0));
        }
    }

    /// Another author's statement at another place: after it the bitmap store is attached.
    function _someoneElseStates() internal {
        _act(bob, EfsFiles.bindWithStrength(SUBFOLDER, abc, abcd, abcd, 0, 0));
    }

    /// [0] a new author's statement, the Realm's first; [1] a new author's, after another author's; [2] the same
    /// by an author that has written once (a statement elsewhere).
    function _three(uint256 kind) internal returns (uint256[3] memory g, int256[3] memory st) {
        uint256 snap = vm.snapshotState();
        (Action[] memory acts, bytes[] memory bodies) = _statement(kind, carol);
        g[0] = _gas(carol, acts, bodies);
        st[0] = stateGas;
        vm.revertToState(snap);

        _someoneElseStates();
        snap = vm.snapshotState();
        g[1] = _gas(carol, acts, bodies);
        st[1] = stateGas;
        vm.revertToState(snap);

        _act(carol, EfsFiles.bindWithStrength(SUBFOLDER, zq, abcd, abcd, 0, 0));
        g[2] = _gas(carol, acts, bodies);
        st[2] = stateGas;
    }

    function test_a_first_statement_pays_two_terms_once() public {
        string[5] memory names = ["mark", "setting", "tag", "named file", "lone not-this"];
        int256[2] memory markTerms;
        for (uint256 kind; kind < 5; ++kind) {
            uint256 snap = vm.snapshotState();
            (uint256[3] memory g, int256[3] memory st) = _three(kind);
            vm.revertToState(snap);
            // On a schedule that splits state gas off (amsterdam) the frame's total is execution gas and the state
            // gas is beside it; elsewhere the state figure is zero and the total is all gas.
            int256 attach = int256(g[0]) - int256(g[1]);
            int256 firstWrite = int256(g[1]) - int256(g[2]);
            emit log_named_uint(
                string.concat(names[kind], ": new author, the Realm's first statement"), g[0]
            );
            emit log_named_uint(
                string.concat(names[kind], ": new author, after another author's"), g[1]
            );
            emit log_named_uint(string.concat(names[kind], ": author that has written"), g[2]);
            emit log_named_int(string.concat(names[kind], ": the store's attach"), attach);
            emit log_named_int(string.concat(names[kind], ": the author's first write"), firstWrite);
            if (st[0] != 0) {
                emit log_named_int(
                    string.concat(names[kind], ": author that has written, state gas"), st[2]
                );
                emit log_named_int(
                    string.concat(names[kind], ": the store's attach, state gas"), st[0] - st[1]
                );
                emit log_named_int(
                    string.concat(names[kind], ": the author's first write, state gas"),
                    st[1] - st[2]
                );
            }
            attach += st[0] - st[1];
            firstWrite += st[1] - st[2];
            if (kind == 0) markTerms = [attach, firstWrite];
            // both terms are the same whatever the statement is (calldata and memory move them by a few gas)
            assertApproxEqAbs(attach, markTerms[0], 300, "the attach term");
            assertApproxEqAbs(firstWrite, markTerms[1], 300, "the first-write term");
        }
        // the attach is three fresh slots against three cold reads of the same slots; the first write one fresh slot
        assertGt(markTerms[0], 55_000, "the attach is paid");
        assertGt(markTerms[1], 15_000, "the first write is paid");
    }

    // ---- the lists a first statement files in -----------------------------------------------------------------

    function _tagAt(address who, bytes32 place, uint256 n, uint256 from) internal {
        for (uint256 i; i < n; ++i) {
            _act(who, EfsTopics.tag(place, more[from + i], 0, 0));
        }
    }

    uint256 internal filed;

    function _fileAt(address who, bytes32 place, uint256 n) internal {
        for (uint256 i; i < n; ++i) {
            bytes memory name = bytes(string.concat("f", vm.toString(filed++)));
            (Action[] memory acts, bytes[] memory bodies,,) = EfsFiles.createFile(
                ft, _pid(who), place, keccak256(abi.encode("more", name)), name, "doc", true
            );
            _execAs(who, acts, bodies);
        }
    }

    function _measured(uint256 kind) internal returns (uint256 g) {
        (Action[] memory acts, bytes[] memory bodies) = _statement(kind, carol);
        uint256 snap = vm.snapshotState();
        g = _gas(carol, acts, bodies);
        if (stateGas > 0) g += uint256(stateGas);
        vm.revertToState(snap);
    }

    /// A first tag, by an author that has written, in a Realm whose stores are attached: the same statement
    /// against the lists it files in being new, part-filled, or at a word boundary.
    /// A first tag files in two lists that have states: the author's own list at the place and the place's list
    /// of every author's tags.
    function test_a_first_tag_by_the_state_of_its_lists() public {
        _someoneElseStates();
        _act(carol, EfsFiles.bindWithStrength(SUBFOLDER, zq, abcd, abcd, 0, 0));
        uint256 snap = vm.snapshotState();
        uint256 none = _measured(2);
        emit log_named_uint("tag: nobody has tagged at the place", none);
        _tagAt(bob, a, 1, 0);
        uint256 otherOne = _measured(2);
        emit log_named_uint("tag: another author has 1 tag there", otherOne);
        _tagAt(bob, a, 2, 1);
        uint256 otherThree = _measured(2);
        emit log_named_uint("tag: another author has 3 tags there", otherThree);
        _tagAt(bob, a, 2, 3);
        uint256 otherFive = _measured(2);
        emit log_named_uint("tag: another author has 5 tags there", otherFive);
        vm.revertToState(snap);
        _tagAt(carol, a, 1, 0);
        uint256 one = _measured(2);
        emit log_named_uint("tag: the author has 1 tag there", one);
        _tagAt(carol, a, 2, 1);
        uint256 three = _measured(2);
        emit log_named_uint("tag: the author has 3 tags there (the model row's state)", three);
        _tagAt(carol, a, 1, 3);
        uint256 four = _measured(2);
        emit log_named_uint("tag: the author has 4 tags there", four);
        _tagAt(carol, a, 1, 4);
        uint256 five = _measured(2);
        emit log_named_uint("tag: the author has 5 tags there", five);
        _tagAt(carol, a, 1, 5);
        uint256 six = _measured(2);
        emit log_named_uint("tag: the author has 6 tags there", six);
        vm.revertToState(snap);
        _tagAt(carol, a, 3, 0);
        _tagAt(bob, a, 3, 3);
        uint256 both = _measured(2);
        emit log_named_uint("tag: the author has 3 and another author 3", both);

        // part-filled words are the floor, and flat
        assertEq(three, four, "a part-filled word");
        assertEq(three, both, "a part-filled word, whoever filled it");
        // the place's list alone (the author's own list is new in all four)
        assertGt(none, otherThree, "a new place list costs more than a part-filled one");
        assertGt(
            otherOne, none, "a place list of one entry takes a fresh word: more than a new list"
        );
        assertApproxEqAbs(otherFive, otherOne, 500, "a place list of five takes a fresh word too");
        // both lists
        assertGt(one, otherOne, "the author's own list of one entry takes a fresh word too");
        assertGt(five, three, "the place's list at five");
        assertGt(six, three, "the author's list at six");
    }

    function test_a_first_named_file_by_the_state_of_its_lists() public {
        _someoneElseStates();
        _act(carol, EfsFiles.bindWithStrength(SUBFOLDER, zq, abcd, abcd, 0, 0));
        uint256 snap = vm.snapshotState();
        uint256 none = _measured(3);
        emit log_named_uint("file: the Realm's first file", none);
        _fileAt(bob, zq, 3);
        emit log_named_uint("file: another author has 3 files elsewhere", _measured(3));
        _fileAt(carol, zq, 3);
        emit log_named_uint("file: and the author has 3 files elsewhere", _measured(3));
        _fileAt(bob, a, 3);
        emit log_named_uint("file: and another author has 3 files at the place", _measured(3));
        _fileAt(carol, a, 1);
        emit log_named_uint("file: and the author has 1 file at the place", _measured(3));
        _fileAt(carol, a, 2);
        uint256 three = _measured(3);
        emit log_named_uint("file: and the author has 3 files at the place", three);
        _fileAt(carol, a, 6);
        emit log_named_uint("file: and the author has 9 files at the place", _measured(3));
        vm.revertToState(snap);
        _fileAt(carol, zq, 1);
        emit log_named_uint("file: the author has 1 file elsewhere, nobody else any", _measured(3));
        assertGt(none, three, "new lists cost more than part-filled ones");
    }

    /// A mark (as a setting) files in one list that has states: the author's own list at the parent. The model's
    /// `PROPERTY` row is measured on a new list.
    function test_a_first_mark_by_the_state_of_its_list() public {
        _someoneElseStates();
        _act(carol, EfsFiles.bindWithStrength(SUBFOLDER, zq, abcd, abcd, 0, 0));
        uint256[7] memory g;
        g[0] = _measured(0);
        emit log_named_uint(
            "mark: the author has no mark at the parent (the model row's state)", g[0]
        );
        for (uint256 i; i < 6; ++i) {
            _act(carol, EfsFiles.bindWithStrength(SUBFOLDER, a, more[i], more[i], 0, 0));
            g[i + 1] = _measured(0);
            emit log_named_uint(
                string.concat("mark: the author has ", vm.toString(i + 1), " at the parent"),
                g[i + 1]
            );
        }
        assertEq(g[2], g[3], "a part-filled word");
        assertEq(g[2], g[4], "a part-filled word");
        assertEq(g[2], g[5], "a part-filled word");
        assertGt(g[0], g[2], "a new list costs more than a part-filled word");
        assertGt(g[1], g[0], "a list of one entry takes a fresh word: more than a new list");
        assertGt(g[6], g[1], "so does a list of six");
    }

    // ---- which slots ------------------------------------------------------------------------------------------

    function _freshSlots(address who, Action[] memory acts, bytes[] memory bodies)
        internal
        returns (uint256 ledger, uint256 posting, uint256 bitmap, uint256 other)
    {
        Native memory c = _ctx(who, acts);
        vm.startStateDiffRecording();
        vm.prank(who, who);
        r.ledger.execute(acts, bodies, c, "");
        Vm.AccountAccess[] memory acc = vm.stopAndReturnStateDiff();
        for (uint256 i; i < acc.length; ++i) {
            for (uint256 j; j < acc[i].storageAccesses.length; ++j) {
                Vm.StorageAccess memory sa = acc[i].storageAccesses[j];
                if (!sa.isWrite || sa.reverted || sa.previousValue != 0 || sa.newValue == 0) {
                    continue;
                }
                if (sa.account == address(r.ledger)) ++ledger;
                else if (sa.account == address(r.g.posting)) ++posting;
                else if (sa.account == address(r.g.bitmap)) ++bitmap;
                else ++other;
            }
        }
    }

    /// The Realm's first statement sets three more fresh slots than the next author's, all in the bitmap store.
    function test_the_attach_is_three_fresh_slots_in_the_bitmap_store() public {
        (Action[] memory acts, bytes[] memory bodies) = _statement(0, carol);
        assertFalse(r.g.bitmap.attached(), "no statement yet: the bitmap store is not attached");
        uint256 snap = vm.snapshotState();
        (uint256 l0, uint256 p0, uint256 b0, uint256 o0) = _freshSlots(carol, acts, bodies);
        assertTrue(r.g.bitmap.attached(), "the first statement attaches it");
        vm.revertToState(snap);
        _someoneElseStates();
        (uint256 l1, uint256 p1, uint256 b1, uint256 o1) = _freshSlots(carol, acts, bodies);
        assertEq(b0, b1 + 3, "three more fresh slots in the bitmap store");
        assertEq(l0, l1, "the ledger's fresh slots are the same");
        assertEq(p0, p1, "the posting store's are the same");
        assertEq(o0 + o1, 0, "no other account is written");
    }

    /// A record writes only the posting store, a statement both (`RealmIndex._fold`), so the posting store is
    /// attached by the Realm's seed publication and the bitmap store waits for the first statement.
    function test_the_seed_attaches_the_posting_store_only() public view {
        assertTrue(r.g.posting.attached(), "the Realm's seed record attached the posting store");
        assertFalse(r.g.bitmap.attached(), "no statement yet");
    }
}
