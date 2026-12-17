// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Vm} from "forge-std/Vm.sol";
import {TopicReadersBase} from "../readers/TopicReadersBase.sol";
import {LensReader} from "../../src/readers/LensReader.sol";
import {Action, ActionKind, Native, Purpose} from "../../src/interfaces/Actions.sol";
import {ILedger} from "../../src/interfaces/ILedger.sol";
import {ILedgerCommitments} from "../../src/interfaces/ILedgerCommitments.sol";
import {ILedgerReads} from "../../src/interfaces/ILedgerReads.sol";
import {IFilesPageReader} from "../../src/interfaces/Readers.sol";
import {EfsNative} from "../../src/lib/EfsNative.sol";
import {EfsProperties} from "../../src/lib/EfsProperties.sol";
import {EfsRead} from "../../src/lib/EfsRead.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {Keys} from "../../src/lib/Keys.sol";
import {E_BATCH_SHAPE} from "../../src/interfaces/Errors.sol";

/// A contract that puts a first tag on a thing at the path `words` and stores the typed form of every word of the
/// path in the same call: one publication of the tag, and for each word a `text/1` record and this contract's own
/// `und` label on that word's page. It reads its own `und` head on each page first for the revision the bind must
/// expect, as `PropertyKeeper` does. `mode` says what the publication also registers: nothing (the words and the path
/// exist), the path records (the word pages exist) or every page and record.
contract TypedPathWriter {
    using EfsNative for ILedger;

    uint8 internal constant EXISTING = 0;
    uint8 internal constant PATH_NEW = 1;
    uint8 internal constant ALL_NEW = 2;

    ILedger public immutable LEDGER;
    bytes32 internal immutable WORD_TYPE;
    bytes32 internal immutable TOPIC_TYPE;
    bytes32 internal immutable TEXT_TYPE;

    constructor(ILedger ledger_, EfsTopics.Types memory t) {
        LEDGER = ledger_;
        WORD_TYPE = t.word;
        TOPIC_TYPE = t.topic;
        TEXT_TYPE = t.text;
    }

    function principal() external view returns (bytes32) {
        return LEDGER.asContract();
    }

    function tagTyped(bytes[] calldata words, bytes[] calldata typed, bytes32 thing, uint8 mode)
        external
    {
        EfsTopics.Types memory t = EfsTopics.Types(WORD_TYPE, TOPIC_TYPE, TEXT_TYPE);
        bytes[] memory w = words;
        uint256 d = w.length;
        uint256 regFrom = mode == ALL_NEW ? 0 : d;
        uint256 regCount = mode == EXISTING ? 0 : 2 * d - 1 - regFrom;
        Action[] memory a = new Action[](regCount + 1 + 2 * d);
        bytes[] memory b = new bytes[](a.length);
        uint256 k;
        if (mode != EXISTING) {
            (Action[] memory reg, bytes[] memory rb,) = EfsTopics.registerPath(t, w);
            for (uint256 i = regFrom; i < reg.length; ++i) {
                (a[k], b[k]) = (reg[i], rb[i]);
                ++k;
            }
        }
        a[k++] = EfsTopics.tag(EfsTopics.pathId(t, w), thing, 0, 0);
        EfsRead.Realm memory r;
        r.ledger = address(LEDGER);
        bytes32 me = LEDGER.asContract();
        bytes32 key = EfsTopics.labelKey("und");
        for (uint256 i; i < d; ++i) {
            bytes32 wp = EfsTopics.wordPageId(WORD_TYPE, w[i]);
            (, uint64 revision,) = EfsProperties.own(r, me, wp, key);
            (Action[] memory l, bytes[] memory lb,) =
                EfsTopics.label(t, wp, "und", typed[i], revision);
            (a[k], b[k]) = (l[0], lb[0]);
            (a[k + 1], b[k + 1]) = (l[1], lb[1]);
            k += 2;
        }
        EfsNative.execute(LEDGER, a, b, LEDGER.currentContext(LEDGER.asContract(), a));
    }

    /// A first tag alone (the warm-up: this contract's first write).
    function tag(bytes32 topic, bytes32 thing) external {
        Action[] memory a = new Action[](1);
        a[0] = EfsTopics.tag(topic, thing, 0, 0);
        EfsNative.execute(LEDGER, a, new bytes[](1), LEDGER.currentContext(LEDGER.asContract(), a));
    }
}

/// @notice What it costs to WRITE the typed form of a word (docs/design/display-name.md, "What a write costs"): the
///         `text/1` record (when the chain lacks it) and the writer's PROPERTY bind of `labelKey("und")` on the word's
///         page, in the same publication as a first tag and alone. Measured the way the measuring suites measure
///         (`TagListsMeasure.t.sol`): every measured publication is cooled first (each pays the cold costs of a
///         transaction of its own), native lane, by an author that has written before. Logs `tw <row>`: `exec` = the
///         frame's regular gas, `state` = its EIP-8037 state gas (zero on prague and shanghai), `all` = exec +
///         state, `tx` = all + 21,000 + the calldata's standard cost, `txexec` = exec + 21,000 + calldata. An
///         `added` row is the publication less the baseline from the same state. No gas figure is asserted; what
///         the write stored is (`EfsProperties.displayName` answers it), that a tag with one typed form fits one
///         transaction by the rule, and that the kernel's action limit refuses the first D over it.
///         `forge test --match-path test/consumer/TypedNameWrite.t.sol -vv` under `FOUNDRY_PROFILE=ci`,
///         `shanghai` and `amsterdam` (with its own out/ and cache/).
contract TypedNameWriteTest is TopicReadersBase {
    uint256 internal constant CAP = 1 << 24;
    uint8 internal constant TYPED = 2; // EfsProperties.NAME_TYPED
    uint256 internal constant MAX_ACTIONS = 64; // KernelDeploy limits.maxActions (and maxBindsPerPublication)

    bytes internal constant WORD = unicode"café";
    bytes internal constant TYPED_A = unicode"Café"; // 5 bytes
    bytes internal constant TYPED_C = unicode"CAFÉ"; // 5 bytes
    bytes internal constant LONG_WORD =
        unicode"café-au-lait-and-croissant-breakfast-bar-of-the-old-town-market-hall";
    bytes internal constant LONG_TYPED =
        unicode"Café-Au-Lait-And-Croissant-Breakfast-Bar-Of-The-Old-Town-Market-Hall"; // 69 bytes

    LensReader internal lens;
    EfsTopics.Types internal tt;
    address[] internal cold;
    bytes32 internal undKey;
    bytes32 internal page; // the word page of "café": the tagged topic of the baseline and the typed form's page
    bytes32 internal longPage;
    bytes32 internal asciiPage; // the word page of "paris"
    bytes32 internal warmPage;
    bytes32[] internal files; // alice's files: the things she tags

    function setUp() public override {
        super.setUp();
        lens = new LensReader(address(r.ledger), address(views), address(reads));
        tt = _topicTypes();
        undKey = EfsTopics.labelKey("und");
        for (uint256 i; i < TYPE_COUNT; ++i) {
            cold.push(instances[i]);
        }
        cold.push(refuseAll);
        cold.push(address(validator));
        cold.push(address(r.k.ingress));
        cold.push(address(r.k.applyDelegate));
        cold.push(address(r.k.control));
        cold.push(address(r.k.implementation));
        cold.push(r.k.proxy);
        cold.push(address(r.g.posting));
        cold.push(address(r.g.bitmap));
        cold.push(address(r.g.index));
        cold.push(address(r.g.reads));
        cold.push(address(r.registryImpl));
        cold.push(address(r.registry));
        cold.push(address(r.store));
        // the words exist on chain (registered by this contract's principal, not the measured author)
        Action[] memory a = new Action[](7);
        bytes[] memory b = new bytes[](7);
        (a[0], b[0], page) = _reg(WORD);
        (a[1], b[1], longPage) = _reg(LONG_WORD);
        (a[2], b[2], warmPage) = _reg("warm");
        (a[3], b[3], asciiPage) = _reg("paris");
        // three earlier texts: the measured text's appends to the Type's lists fall inside a word (a list's second
        // entry opens one), so no row pays a list's opening
        for (uint256 i = 4; i < 7; ++i) {
            b[i] = bytes(string.concat("seed text ", vm.toString(i)));
            a[i].kind = ActionKind.PUBLISH;
            a[i].typeId = tt.text;
            a[i].bodyHashOrRecordId = keccak256(b[i]);
        }
        _execAs(address(this), a, b);
        // alice has written before: twelve files at her home
        bytes32 home = bytes32(uint256(uint160(alice)));
        for (uint256 i; i < 12; ++i) {
            files.push(_attach(alice, home, bytes(string.concat("doc-", vm.toString(i), ".txt"))));
        }
        // the shape `bindTagFresh` is measured in (gas/model.json): alice's own list and the shared list at the
        // topic are in use (seven entries each), so the measured first tag appends inside a word of each
        a = new Action[](14);
        for (uint256 i; i < 7; ++i) {
            a[i] = EfsTopics.tag(page, files[i], 0, 0);
            a[7 + i] = EfsTopics.tag(asciiPage, files[i], 0, 0);
        }
        _execAs(alice, a, new bytes[](14));
        // bob has written before
        _execAs(bob, _one(EfsTopics.tag(warmPage, files[11], 0, 0)), new bytes[](1));
    }

    function _reg(bytes memory w) internal view returns (Action memory, bytes memory, bytes32) {
        (Action[] memory a, bytes[] memory b, bytes32 id) = EfsTopics.registerWord(tt, w);
        return (a[0], b[0], id);
    }

    // ---- measuring ----------------------------------------------------------------------------------------------------

    struct G {
        uint256 exec;
        uint256 state;
        uint256 all;
        uint256 txAll;
        uint256 txExec;
    }

    function _calldataCost(bytes memory cd) internal pure returns (uint256 c) {
        for (uint256 i; i < cd.length; ++i) {
            c += cd[i] == 0 ? 4 : 16;
        }
    }

    function _coolAll() internal {
        for (uint256 i; i < cold.length; ++i) {
            vm.cool(cold[i]);
        }
    }

    /// One cooled publication by `who`; never logs.
    function _measure(address who, Action[] memory a, bytes[] memory b)
        internal
        returns (G memory g)
    {
        Native memory c;
        (c.nonce,) = r.hot.nonceOf(_pid(who));
        c.expectedPrincipal = _pid(who);
        c.expectedExecutionSet = r.hot.executionSet();
        c.expectedAcceptanceProfile =
            ILedgerCommitments(r.hot.ingress()).acceptanceProfileOf(address(r.ledger), a);
        uint256 extra =
            21_000 + _calldataCost(abi.encodeCall(ILedger.execute, (a, b, c, bytes(""))));
        _coolAll();
        if (who != address(this)) vm.prank(who, who);
        r.ledger.execute(a, b, c, "");
        Vm.Gas memory f = vm.lastFrameGas();
        g.exec = f.gasTotalUsed;
        g.state = f.gasStateUsed > 0 ? uint256(int256(f.gasStateUsed)) : 0;
        g.all = g.exec + g.state;
        g.txAll = g.all + extra;
        g.txExec = g.exec + extra;
    }

    function _log(string memory row, G memory g) internal {
        emit log_named_uint(string.concat("tw ", row, " exec"), g.exec);
        if (g.state != 0) emit log_named_uint(string.concat("tw ", row, " state"), g.state);
        emit log_named_uint(string.concat("tw ", row, " all"), g.all);
        emit log_named_uint(string.concat("tw ", row, " tx"), g.txAll);
        if (g.state != 0) emit log_named_uint(string.concat("tw ", row, " txexec"), g.txExec);
    }

    /// `g` and what it adds over `base` (every field; the publication always costs more than the baseline here).
    function _logAdded(string memory row, G memory g, G memory base) internal {
        _log(row, g);
        G memory d;
        d.exec = g.exec - base.exec;
        d.state = g.state - base.state;
        d.all = g.all - base.all;
        d.txAll = g.txAll - base.txAll;
        d.txExec = g.txExec - base.txExec;
        _log(string.concat(row, " added"), d);
    }

    // ---- publications -----------------------------------------------------------------------------------------------

    function _text(bytes memory typed) internal view returns (bytes32) {
        return EfsTopics.recordId(tt.text, typed);
    }

    /// `[tag?] + [PUBLISH text/1 typed]? + PROPERTY(on, und → typed)` at alice's current revision.
    function _pub(bool withTag, bytes32 on, bytes memory typed, bool publish)
        internal
        view
        returns (Action[] memory a, bytes[] memory b)
    {
        uint256 n = (withTag ? 1 : 0) + (publish ? 1 : 0) + 1;
        a = new Action[](n);
        b = new bytes[](n);
        uint256 k;
        if (withTag) a[k++] = EfsTopics.tag(on, files[7], 0, 0);
        if (publish) {
            b[k] = typed;
            a[k].kind = ActionKind.PUBLISH;
            a[k].typeId = tt.text;
            a[k++].bodyHashOrRecordId = keccak256(typed);
        }
        a[k] =
            EfsTopics.property(on, undKey, _text(typed), _rev(alice, Purpose.PROPERTY, on, undKey));
    }

    /// `who` stores `typed` as its `und` label of `on` (unmeasured).
    function _say(address who, bytes32 on, bytes memory typed) internal {
        (Action[] memory a, bytes[] memory b,) =
            EfsTopics.label(tt, on, "und", typed, _rev(who, Purpose.PROPERTY, on, undKey));
        _execAs(who, a, b);
    }

    function _realm() internal view returns (EfsRead.Realm memory) {
        return EfsRead.Realm(
            address(r.ledger),
            ILedgerReads(address(reads)),
            IFilesPageReader(address(0)),
            lens,
            typeIds[T_ROOT],
            typeIds[T_CHILD]
        );
    }

    /// `displayName(subject, ["en"], [author])` is `typed`, from the typed form.
    function _shows(bytes32 subject, bytes32 author, bytes memory typed) internal view {
        bytes[] memory langs = new bytes[](1);
        langs[0] = "en";
        bytes32[] memory authors = new bytes32[](1);
        authors[0] = author;
        (bytes memory text, uint8 source, uint256 language, bytes32 by) =
            EfsProperties.displayName(_realm(), tt, subject, langs, authors, 255);
        assertEq(string(text), string(typed), "the typed form is the name");
        assertEq(source, TYPED, "from the typed form");
        assertEq(language, 1, "after the listed languages");
        assertEq(by, author, "by the writer");
    }

    function _tagged(bytes32 pg) internal view {
        assertEq(_rev(alice, Purpose.TAG, pg, files[7]), 1, "the tag landed");
    }

    // =============================================================================================
    // 1-3. a first tag with the typed form, and the typed form alone (word page "café", 5-byte forms)
    // =============================================================================================

    function test_typed_form_with_a_tag_and_alone() public {
        _cases("", page, TYPED_A, TYPED_C);
    }

    /// The same rows on an ASCII word ("paris"; "Paris", "PARIS": 5 bytes each), the shape the SDK's interim fold
    /// produces (it folds only words made of ASCII).
    function test_typed_form_with_a_tag_and_alone_ascii() public {
        _cases("ascii ", asciiPage, "Paris", "PARIS");
    }

    /// The baseline and cases (a) to (d), each with the tag and alone, from one prepared state at `pg`.
    function _cases(string memory pre, bytes32 pg, bytes memory typedA, bytes memory typedC)
        internal
    {
        bytes32 A = Keys.principal(alice);
        uint256 snap = vm.snapshotState();

        // baseline: one first tag of a file at the word page, nothing else
        G memory base = _measure(alice, _one(EfsTopics.tag(pg, files[7], 0, 0)), new bytes[](1));
        _log(string.concat(pre, "baseline first tag k1"), base);
        vm.revertToState(snap);
        Action[] memory two = new Action[](2);
        two[0] = EfsTopics.tag(pg, files[7], 0, 0);
        two[1] = EfsTopics.tag(pg, files[8], 0, 0);
        _logAdded(
            string.concat(pre, "baseline first tag k2"), _measure(alice, two, new bytes[](2)), base
        );
        vm.revertToState(snap);

        // the text record alone (no bind), new
        (Action[] memory a, bytes[] memory b) = _pub(false, pg, typedA, true);
        Action[] memory t1 = new Action[](1);
        bytes[] memory tb = new bytes[](1);
        (t1[0], tb[0]) = (a[0], b[0]);
        _log(string.concat(pre, "text record alone new"), _measure(alice, t1, tb));
        vm.revertToState(snap);

        // (a) first typed form: the text is new, alice has no und label on the page
        (a, b) = _pub(true, pg, typedA, true);
        _logAdded(string.concat(pre, "a first typed form with tag"), _measure(alice, a, b), base);
        _tagged(pg);
        _shows(pg, A, typedA);
        vm.revertToState(snap);
        (a, b) = _pub(false, pg, typedA, true);
        _log(string.concat(pre, "a first typed form alone"), _measure(alice, a, b));
        _shows(pg, A, typedA);
        vm.revertToState(snap);

        // (a2) the same first typed form by an author who has labelled before: alice's und label on another
        // word's page (a text/1 and a PROPERTY bind of hers exist), the baseline measured again from that state
        _say(alice, warmPage, "Warm");
        uint256 snapA2 = vm.snapshotState();
        G memory base2 = _measure(alice, _one(EfsTopics.tag(pg, files[7], 0, 0)), new bytes[](1));
        _log(string.concat(pre, "a2 baseline first tag after a label elsewhere"), base2);
        vm.revertToState(snapA2);
        (a, b) = _pub(true, pg, typedA, true);
        _logAdded(
            string.concat(pre, "a2 first typed form with tag after a label elsewhere"),
            _measure(alice, a, b),
            base2
        );
        _shows(pg, A, typedA);
        vm.revertToState(snap);

        // (a3) the word is new in the same save (a first tag at a new topic typed with a capital): the baseline is
        // the word's registration and the tag, so the typed form's text is not the save's first PUBLISH
        {
            (Action[] memory ra, bytes[] memory rb, bytes32 np) =
                EfsTopics.registerWord(tt, "newword");
            Action[] memory x = new Action[](2);
            bytes[] memory xb = new bytes[](2);
            (x[0], xb[0]) = (ra[0], rb[0]);
            x[1] = EfsTopics.tag(np, files[7], 0, 0);
            G memory base3 = _measure(alice, x, xb);
            _log(string.concat(pre, "a3 baseline new word and first tag"), base3);
            vm.revertToState(snap);
            bytes memory typed = "Newword";
            x = new Action[](4);
            xb = new bytes[](4);
            (x[0], xb[0]) = (ra[0], rb[0]);
            x[1] = EfsTopics.tag(np, files[7], 0, 0);
            xb[2] = typed;
            x[2].kind = ActionKind.PUBLISH;
            x[2].typeId = tt.text;
            x[2].bodyHashOrRecordId = keccak256(typed);
            x[3] = EfsTopics.property(np, undKey, _text(typed), 0);
            _logAdded(
                string.concat(pre, "a3 first typed form with a new word and tag"),
                _measure(alice, x, xb),
                base3
            );
            _shows(np, A, typed);
            vm.revertToState(snap);
        }

        // (b) the text is on chain (bob stored the same typed form), alice's bind is fresh
        _say(bob, pg, typedA);
        uint256 snapB = vm.snapshotState();
        (a, b) = _pub(true, pg, typedA, false);
        _logAdded(
            string.concat(pre, "b text exists bind fresh with tag"), _measure(alice, a, b), base
        );
        _shows(pg, A, typedA);
        vm.revertToState(snapB);
        (a, b) = _pub(true, pg, typedA, true);
        _logAdded(
            string.concat(pre, "b text exists published again bind fresh with tag"),
            _measure(alice, a, b),
            base
        );
        _shows(pg, A, typedA);
        vm.revertToState(snapB);
        (a, b) = _pub(false, pg, typedA, false);
        _log(string.concat(pre, "b text exists bind fresh alone"), _measure(alice, a, b));
        vm.revertToState(snap);

        // (c) a rewrite: alice's und label is typedA; the new form typedC is a new text
        _say(alice, pg, typedA);
        uint256 snapC = vm.snapshotState();
        (a, b) = _pub(true, pg, typedC, true);
        _logAdded(string.concat(pre, "c rewrite new text with tag"), _measure(alice, a, b), base);
        _tagged(pg);
        _shows(pg, A, typedC);
        vm.revertToState(snapC);
        (a, b) = _pub(false, pg, typedC, true);
        _log(string.concat(pre, "c rewrite new text alone"), _measure(alice, a, b));
        _shows(pg, A, typedC);
        vm.revertToState(snapC);

        // (d) a rewrite to a form whose text is on chain (bob stored typedC)
        _say(bob, pg, typedC);
        (a, b) = _pub(true, pg, typedC, false);
        uint256 snapD = vm.snapshotState();
        _logAdded(string.concat(pre, "d rewrite text exists with tag"), _measure(alice, a, b), base);
        _shows(pg, A, typedC);
        vm.revertToState(snapD);
        (a, b) = _pub(false, pg, typedC, false);
        _log(string.concat(pre, "d rewrite text exists alone"), _measure(alice, a, b));
        _shows(pg, A, typedC);
        vm.revertToState(snap);
    }

    /// The length slope: the first typed form alone at 5 bytes ("Café") and at 69 bytes on another word's page.
    function test_typed_form_length() public {
        bytes32 A = Keys.principal(alice);
        uint256 snap = vm.snapshotState();
        (Action[] memory a, bytes[] memory b) = _pub(false, page, TYPED_A, true);
        G memory short_ = _measure(alice, a, b);
        _log("length 5 first typed form alone", short_);
        vm.revertToState(snap);
        assertEq(LONG_TYPED.length, 69);
        (a, b) = _pub(false, longPage, LONG_TYPED, true);
        G memory long_ = _measure(alice, a, b);
        _logAdded("length 69 first typed form alone", long_, short_);
        _shows(longPage, A, LONG_TYPED);
        emit log_named_uint(
            "tw length slope per byte x100 all", (long_.all - short_.all) * 100 / 64
        );
        emit log_named_uint(
            "tw length slope per byte x100 tx", (long_.txAll - short_.txAll) * 100 / 64
        );
        if (long_.state != 0) {
            emit log_named_uint(
                "tw length slope per byte x100 exec", (long_.exec - short_.exec) * 100 / 64
            );
        }
    }

    // =============================================================================================
    // 4. how many typed forms ride one transaction: a contract tags at a D-word path where every word was typed
    //    with a capital, so the publication carries D typed forms (D new texts, D fresh und binds) and the tag
    // =============================================================================================

    TypedPathWriter internal writer;

    struct Tx {
        bool ok; // the kernel admitted the publication
        bytes4 refusal; // its error selector when it did not
        uint256 actions;
        uint256 exec; // the transaction's execution gas: 21,000 + calldata + the frame's regular gas
        uint256 state;
        bool fits; // exec × 21 ≤ 2^24 × 20
    }

    /// The words `<name>-0 .. <name>-(d-1)` and their typed forms `<Name>-0 ..` (the first letter a capital).
    function _typedWords(string memory name, uint256 d)
        internal
        pure
        returns (bytes[] memory w, bytes[] memory typed)
    {
        w = new bytes[](d);
        typed = new bytes[](d);
        for (uint256 i; i < d; ++i) {
            w[i] = bytes(string.concat(name, "-", vm.toString(i)));
            typed[i] = bytes(string.concat(name, "-", vm.toString(i)));
            typed[i][0] = bytes1(uint8(typed[i][0]) - 32);
        }
    }

    function _actionsOf(uint256 d, uint8 mode) internal pure returns (uint256) {
        return (mode == 2 ? d : 0) + (mode == 0 ? 0 : d - 1) + 1 + 2 * d;
    }

    /// The writer's one call at depth `d`, from a reverted snapshot; on admission the name of the path is its last
    /// word's typed form, by the writer.
    function _path(string memory name, uint256 d, uint8 mode) internal returns (Tx memory x) {
        (bytes[] memory w, bytes[] memory typed) = _typedWords(name, d);
        bytes memory cd = abi.encodeCall(writer.tagTyped, (w, typed, files[9], mode));
        x.actions = _actionsOf(d, mode);
        uint256 snap = vm.snapshotState();
        _coolAll();
        vm.cool(address(writer));
        (bool ok, bytes memory ret) = address(writer).call(cd);
        Vm.Gas memory f = vm.lastFrameGas();
        x.ok = ok;
        x.exec = 21_000 + _calldataCost(cd) + f.gasTotalUsed;
        x.state = f.gasStateUsed > 0 ? uint256(int256(f.gasStateUsed)) : 0;
        x.fits = ok && x.exec * 21 <= CAP * 20;
        if (ok) {
            _shows(EfsTopics.pathId(tt, w), writer.principal(), typed[d - 1]);
        } else if (ret.length >= 4) {
            x.refusal = bytes4(ret);
        }
        vm.revertToState(snap);
    }

    function _logPath(string memory row, Tx memory x) internal {
        emit log_named_uint(string.concat("tw ", row, " actions"), x.actions);
        if (!x.ok) {
            emit log_named_bytes32(string.concat("tw ", row, " refused"), bytes32(x.refusal));
            return;
        }
        emit log_named_uint(string.concat("tw ", row, " tx execution gas"), x.exec);
        if (x.state != 0) emit log_named_uint(string.concat("tw ", row, " state gas"), x.state);
        emit log_named_uint(string.concat("tw ", row, " fits"), x.fits ? 1 : 0);
    }

    /// Logs the cost at a few depths, the marginal per level, the largest D the rule admits and the first D the
    /// kernel refuses (its action count limit, `E_BATCH_SHAPE`).
    function _typedPath(string memory label, string memory name, uint8 mode) internal {
        writer = new TypedPathWriter(r.ledger, tt);
        writer.tag(warmPage, files[10]); // the writer has written before
        uint256 maxD; // the largest D inside the action count limit
        while (_actionsOf(maxD + 1, mode) <= MAX_ACTIONS) ++maxD;
        if (mode == 0) _regPath(name, maxD + 1); // the words and the path exist; nothing typed on them
        string memory pre = string.concat(label, " D ");
        uint256[4] memory ds = [uint256(1), 4, 16, maxD];
        Tx memory one;
        Tx memory top;
        for (uint256 i; i < ds.length; ++i) {
            if (i != 0 && ds[i] == ds[i - 1]) continue;
            Tx memory x = _path(name, ds[i], mode);
            _logPath(string.concat(pre, vm.toString(ds[i])), x);
            if (i == 0) one = x;
            if (ds[i] == maxD) top = x;
        }
        assertTrue(one.fits, "a tag with one typed form fits one transaction");
        emit log_named_uint(
            string.concat("tw ", label, " per level tx execution gas"),
            (top.exec - one.exec) / (maxD - 1)
        );
        if (top.state != 0) {
            emit log_named_uint(
                string.concat("tw ", label, " per level state gas"),
                (top.state - one.state) / (maxD - 1)
            );
        }
        // the first D over the action count is refused by the kernel before gas
        Tx memory over = _path(name, maxD + 1, mode);
        _logPath(string.concat(pre, vm.toString(maxD + 1)), over);
        assertFalse(over.ok, "over the action count");
        assertEq(over.refusal, E_BATCH_SHAPE.selector, "the action count limit");
        // the largest D that fits by the rule, by bisection over 1 .. maxD
        uint256 lo = 1;
        uint256 hi = maxD + 1;
        if (top.fits) lo = maxD;
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            if (_path(name, mid, mode).fits) lo = mid;
            else hi = mid;
        }
        emit log_named_uint(string.concat("tw ", label, " largest D that fits"), lo);
        emit log_named_uint(
            string.concat("tw ", label, " largest D limited by the action count"),
            lo == maxD ? 1 : 0
        );
        Tx memory atLo = _path(name, lo, mode);
        emit log_named_uint(
            string.concat("tw ", label, " at largest D tx execution gas"), atLo.exec
        );
        if (atLo.state != 0) {
            emit log_named_uint(string.concat("tw ", label, " at largest D state gas"), atLo.state);
        }
        if (lo < maxD) {
            emit log_named_uint(
                string.concat("tw ", label, " at largest D+1 tx execution gas"),
                _path(name, lo + 1, mode).exec
            );
        }
    }

    /// The words and the path records exist (registered by another author); the publication is the tag and D typed
    /// forms: 2D + 1 actions.
    function test_typed_path_words_exist() public {
        _typedPath("path exists", "level", 0);
    }

    /// The word pages exist, the D - 1 path records are new in the same publication: 3D actions.
    function test_typed_path_records_new() public {
        _regWords("rec", 21);
        _typedPath("path records new", "rec", 1);
    }

    /// Every page and path record is new in the same publication: 4D actions.
    function test_typed_path_all_new() public {
        _typedPath("path all new", "fresh", 2);
    }

    /// Registers the word pages `<name>-0 .. <name>-(n-1)` (no path records).
    function _regWords(string memory name, uint256 n) internal {
        (bytes[] memory w,) = _typedWords(name, n);
        Action[] memory a = new Action[](n);
        bytes[] memory b = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            (a[i], b[i],) = _reg(w[i]);
        }
        _execAs(address(this), a, b);
    }
}
