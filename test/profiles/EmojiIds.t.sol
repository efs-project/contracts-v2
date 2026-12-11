// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {AcceptContext, IAcceptor, RefHeader} from "../../src/interfaces/IAcceptor.sol";
import {CodeScan} from "../../src/lib/CodeScan.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";
import {NfcTables} from "../../src/profiles/NfcTables.sol";
import {TopicContextTables} from "../../src/profiles/TopicContextTables.sol";
import {TopicNfc} from "../../src/profiles/TopicNfc.sol";
import {TopicProfile, E_TOPIC_NO_TABLE, E_TOPIC_REFUSED} from "../../src/profiles/TopicProfile.sol";
import {TopicTables} from "../../src/profiles/TopicTables.sol";
import {TopicWordRule} from "../../src/profiles/TopicWordRule.sol";
import {Genesis} from "../../script/Genesis.s.sol";
import {TopicProbe, TopicTablesProbe} from "./TopicRules.t.sol";

/// The word grammar asked with the context table of `creator` (a deployed rule, or an address that has none). It
/// creates no context table of its own.
contract NoTableProbe {
    function wordWith(bytes calldata w, address creator) external view returns (uint256) {
        return TopicProfile.wordRefusal(w, creator);
    }
}

/// The parts of the word grammar the tests ask one at a time.
contract ContextProbe {
    function ccc(uint256 s) external pure returns (uint256) {
        return TopicNfc.ccc(NfcTables.PROPS, s);
    }

    function refusesContextScalars(bytes memory wordTable) external pure returns (bool) {
        return TopicProfile.refusesContextScalars(wordTable);
    }

    function contextTableOf(address creator) external pure returns (address) {
        return TopicProfile.contextTableOf(creator);
    }
}

contract Nothing {}

/// A contract that creates something else before its context table: the table is not its first creation.
contract LateTable {
    constructor() {
        new Nothing();
        TopicProfile.createContextTable();
    }
}

/// Asks the grammar about one word twice in one frame, and says what each call cost its caller.
contract Twice {
    function twice(TopicProbe p, bytes calldata w) external view returns (uint256 a, uint256 b) {
        uint256 g = gasleft();
        p.wordRefusal(w);
        a = g - gasleft();
        g = gasleft();
        p.wordRefusal(w);
        b = g - gasleft();
    }
}

/// Creates a contract from its creation code, so a test reads the gas of the whole creation as one frame.
contract Creator {
    function create(bytes calldata initcode) external returns (address a) {
        bytes memory code = initcode;
        assembly ("memory-safe") {
            a := create(0, add(code, 32), mload(code))
        }
        require(a != address(0), "creation failed");
    }
}

/// @notice The joiners and the tag characters in a word (`topic-word/1`; docs/design/emoji-ids.md): what the chain
///         admits and refuses as a stored word, the context table and how the rule finds it, and what the scan
///         costs. The fold (what a writer does to a typed word) is off chain and is not tested here;
///         `EmojiIdVectors.t.sol` runs the generator's vectors.
contract EmojiIdsTest is Test {
    uint256 internal constant OK = 0;
    uint256 internal constant TABLE = 7; // a scalar of the word table
    uint256 internal constant CONTEXT = 15; // a joiner or a tag character out of context
    bytes32 internal constant TABLE_CODEHASH =
        0x3818fda8f200a8594d9c62287ffa1ae39b8095568aa90c324c57a536d9165009;
    bytes32 internal constant WORD_TYPE = keccak256("test/topic-word");
    /// `TopicNfcVectorsTest.GRAMMAR_GAS_CEILING`: the most gas the grammar may use on an admitted 255-byte word.
    uint256 internal constant GRAMMAR_GAS_CEILING = 2_600_000;

    uint256 internal constant ZWNJ = 0x200c;
    uint256 internal constant ZWJ = 0x200d;
    uint256 internal constant FLAG = 0x1f3f4; // WAVING BLACK FLAG
    uint256 internal constant END = 0xe007f; // CANCEL TAG
    uint256 internal constant WOMAN = 0x1f469;
    uint256 internal constant MAN = 0x1f468;
    uint256 internal constant GIRL = 0x1f467;
    uint256 internal constant BOY = 0x1f466;
    uint256 internal constant LAPTOP = 0x1f4bb;
    uint256 internal constant BEH = 0x0628; // ARABIC LETTER BEH, Dual_Joining
    uint256 internal constant ALEF = 0x0627; // ARABIC LETTER ALEF, Right_Joining
    uint256 internal constant FATHA = 0x064e; // ARABIC FATHA, Transparent
    uint256 internal constant KA = 0x0915; // DEVANAGARI LETTER KA
    uint256 internal constant SSA = 0x0937; // DEVANAGARI LETTER SSA
    uint256 internal constant VIRAMA = 0x094d; // DEVANAGARI SIGN VIRAMA

    TopicProbe internal probe;
    TopicTablesProbe internal tableProbe;
    NoTableProbe internal tableless;
    ContextProbe internal parts;
    TopicWordRule internal rule;
    bytes internal pictographs;
    bytes internal joining;
    bytes internal props;

    function setUp() public {
        probe = new TopicProbe();
        tableProbe = new TopicTablesProbe();
        tableless = new NoTableProbe();
        parts = new ContextProbe();
        rule = new TopicWordRule();
        pictographs = TopicContextTables.PICTOGRAPH;
        joining = TopicContextTables.JOINING;
        props = NfcTables.PROPS;
    }

    // ---- helpers ---------------------------------------------------------------------------------------------------

    function _utf8(uint256 s) internal pure returns (bytes memory) {
        if (s < 0x80) return abi.encodePacked(uint8(s));
        if (s < 0x800) return abi.encodePacked(uint8(0xc0 | (s >> 6)), uint8(0x80 | (s & 0x3f)));
        if (s < 0x10000) {
            return abi.encodePacked(
                uint8(0xe0 | (s >> 12)), uint8(0x80 | ((s >> 6) & 0x3f)), uint8(0x80 | (s & 0x3f))
            );
        }
        return abi.encodePacked(
            uint8(0xf0 | (s >> 18)),
            uint8(0x80 | ((s >> 12) & 0x3f)),
            uint8(0x80 | ((s >> 6) & 0x3f)),
            uint8(0x80 | (s & 0x3f))
        );
    }

    /// The UTF-8 of up to eight scalars; a zero ends the list.
    function _s(uint24[8] memory scalars) internal pure returns (bytes memory out) {
        for (uint256 i; i < 8 && scalars[i] != 0; ++i) {
            out = bytes.concat(out, _utf8(scalars[i]));
        }
    }

    function _w(uint256[] memory scalars, uint256 count) internal pure returns (bytes memory out) {
        for (uint256 i; i < count; ++i) {
            out = bytes.concat(out, _utf8(scalars[i]));
        }
    }

    function _repeat(bytes memory unit, uint256 n) internal pure returns (bytes memory w) {
        for (uint256 i; i < n; ++i) {
            w = bytes.concat(w, unit);
        }
    }

    function _ctx() internal view returns (AcceptContext memory c) {
        c.typeId = WORD_TYPE;
        c.ledger = address(this);
    }

    function accept(TopicWordRule r, bytes calldata w) external view returns (bytes4) {
        return r.accept(_ctx(), w, new bytes32[](0), new RefHeader[](0));
    }

    /// `w` has refusal code `code` from the grammar, and the rule answers the same (admits, or refuses with it).
    function _is(string memory what, bytes memory w, uint256 code) internal {
        assertEq(probe.wordRefusal(w), code, what);
        if (code == 0) {
            assertEq(this.accept(rule, w), IAcceptor.accept.selector, what);
        } else {
            vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(code)));
            this.accept(rule, w);
        }
    }

    /// A flag: the black flag, the tag characters of `tags` (ASCII, each moved to U+E0000 + its code), the end tag.
    function _flag(bytes memory tags) internal pure returns (bytes memory w) {
        w = _utf8(FLAG);
        for (uint256 i; i < tags.length; ++i) {
            w = bytes.concat(w, _utf8(0xe0000 + uint8(tags[i])));
        }
        w = bytes.concat(w, _utf8(END));
    }

    // ---- the tables, read the slow way (the reference the scan is compared with) ------------------------------------

    function _in6(bytes memory t, uint256 s) internal pure returns (bool) {
        for (uint256 r; r < t.length; r += 6) {
            uint256 lo =
                (uint256(uint8(t[r])) << 16) | (uint256(uint8(t[r + 1])) << 8) | uint8(t[r + 2]);
            uint256 hi = (uint256(uint8(t[r + 3])) << 16) | (uint256(uint8(t[r + 4])) << 8)
                | uint8(t[r + 5]);
            if (s < lo) return false; // sorted
            if (s <= hi) return true;
        }
        return false;
    }

    /// The value byte `at` of the row of `t` (rows of `width` bytes, `lo (3) ‖ hi (3) ‖ ...`) that holds `s`, else 0.
    function _rowByte(bytes memory t, uint256 width, uint256 at, uint256 s)
        internal
        pure
        returns (uint256)
    {
        for (uint256 r; r < t.length; r += width) {
            uint256 lo =
                (uint256(uint8(t[r])) << 16) | (uint256(uint8(t[r + 1])) << 8) | uint8(t[r + 2]);
            uint256 hi = (uint256(uint8(t[r + 3])) << 16) | (uint256(uint8(t[r + 4])) << 8)
                | uint8(t[r + 5]);
            if (s < lo) return 0; // sorted
            if (s <= hi) return uint8(t[r + at]);
        }
        return 0;
    }

    function _pict(uint256 s) internal view returns (bool) {
        return _in6(pictographs, s);
    }

    function _joiningClass(uint256 s) internal view returns (uint256) {
        return _rowByte(joining, 7, 6, s);
    }

    function _ccc(uint256 s) internal view returns (uint256) {
        return _rowByte(props, 9, 6, s);
    }

    // ---- the context table and the rule that reads it ---------------------------------------------------------------

    /// The table is the rule's first creation: it stands at the CREATE address of (the rule, nonce 1), its code is
    /// exactly a STOP byte and the two tables, and nothing else was created.
    function test_the_table_is_the_rules_first_creation() public view {
        address table = vm.computeCreateAddress(address(rule), 1);
        assertEq(
            parts.contextTableOf(address(rule)),
            table,
            "contextTableOf is the CREATE address at nonce 1"
        );
        bytes memory expected =
            abi.encodePacked(hex"00", TopicContextTables.PICTOGRAPH, TopicContextTables.JOINING);
        assertEq(expected.length, 4633);
        assertEq(TopicProfile.CONTEXT_TABLE_BYTES, 4633);
        assertEq(table.code, expected, "the table's code");
        assertEq(keccak256(table.code), TABLE_CODEHASH, "the table's code hash");
        assertEq(table.codehash, TABLE_CODEHASH);
        assertEq(vm.getNonce(address(rule)), 2, "one creation");
        assertEq(vm.computeCreateAddress(address(rule), 2).code.length, 0);
        // the probe made its own the same way
        assertEq(vm.computeCreateAddress(address(probe), 1).codehash, TABLE_CODEHASH);
    }

    /// The tables the contract holds are the library's, row for row where the hashes say so.
    function test_the_tables_are_the_pinned_bytes() public pure {
        assertEq(TopicContextTables.PICTOGRAPH.length, TopicContextTables.PICTOGRAPH_BYTES);
        assertEq(TopicContextTables.JOINING.length, TopicContextTables.JOINING_BYTES);
        assertEq(TopicContextTables.PICTOGRAPH_BYTES, 936);
        assertEq(TopicContextTables.JOINING_BYTES, 3696);
        assertEq(
            keccak256(TopicContextTables.PICTOGRAPH),
            0x9af73f3e24e6de0ddad1ba711676c066f894898e13d2ecad74719400465cd24a
        );
        assertEq(
            keccak256(TopicContextTables.JOINING),
            0x2229aa727d7ee8aa5e3bab5105fdfe089e81473a56bec46c6c2a608624183001
        );
    }

    /// The table's first byte is STOP: a call to it returns nothing and changes nothing, with or without calldata.
    function test_a_call_to_the_table_returns_nothing_and_changes_nothing() public {
        address table = vm.computeCreateAddress(address(rule), 1);
        vm.record();
        (bool ok, bytes memory out) = table.call("");
        assertTrue(ok);
        assertEq(out.length, 0);
        (ok, out) = table.call(abi.encodeWithSelector(IAcceptor.accept.selector, uint256(1)));
        assertTrue(ok);
        assertEq(out.length, 0);
        (ok, out) = table.staticcall(hex"ff");
        assertTrue(ok);
        assertEq(out.length, 0);
        (bytes32[] memory reads, bytes32[] memory writes) = vm.accesses(table);
        assertEq(reads.length, 0, "no storage read");
        assertEq(writes.length, 0, "no storage write");
        assertEq(table.codehash, TABLE_CODEHASH, "the code is as it was");
        assertEq(vm.getNonce(table), 1, "it created nothing");
        assertEq(uint8(table.code[0]), 0, "STOP");
    }

    /// The rule's runtime passes the kernel's code scan (no CREATE, CREATE2, DELEGATECALL, CALLCODE or SELFDESTRUCT
    /// that can run: the CREATE is in the constructor only), and it is the same bytes wherever it is deployed: two
    /// instances at different addresses, made by different creators, hold equal code, so the code holds neither its
    /// own address nor its table's.
    function test_the_runtime_is_plain_and_the_same_at_every_address() public {
        assertEq(CodeScan.scan(address(rule).code), 0, "plain runtime");
        TopicWordRule second = new TopicWordRule();
        Creator creator = new Creator();
        address third = creator.create(type(TopicWordRule).creationCode);
        assertTrue(address(second) != address(rule) && third != address(rule));
        assertEq(address(second).code, address(rule).code, "the same runtime at a second address");
        assertEq(third.code, address(rule).code, "the same runtime from another creator");
        assertEq(third.codehash, address(rule).codehash);
        // each has a table of its own, with the same code
        address t1 = vm.computeCreateAddress(address(rule), 1);
        address t2 = vm.computeCreateAddress(address(second), 1);
        address t3 = vm.computeCreateAddress(third, 1);
        assertTrue(t1 != t2 && t2 != t3 && t1 != t3);
        assertEq(t2.codehash, TABLE_CODEHASH);
        assertEq(t3.codehash, TABLE_CODEHASH);
        // and each judges a joined emoji with it
        bytes memory w = _s([uint24(WOMAN), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0, 0]);
        assertEq(this.accept(second, w), IAcceptor.accept.selector);
        assertEq(this.accept(TopicWordRule(third), w), IAcceptor.accept.selector);
        emit log_named_uint("TopicWordRule runtime bytes", address(rule).code.length);
        emit log_named_uint("  bytes to spare", 24_576 - address(rule).code.length);
        emit log_named_uint(
            "TopicWordRule creation code bytes", type(TopicWordRule).creationCode.length
        );
        emit log_named_uint(
            "  under the EIP-3860 limit by", 49_152 - type(TopicWordRule).creationCode.length
        );
    }

    /// The rule reads no storage, of its own or the table's, and touches the table's account only for a word with
    /// a joiner that needs a table answer: the account accesses of one `accept` are counted.
    function test_the_rule_reads_the_table_only_when_a_joiner_needs_it() public {
        address table = vm.computeCreateAddress(address(rule), 1);
        // no joiner: ASCII, a wide word, a flag (tag characters need no table), a joiner after a virama
        bytes[5] memory none = [
            bytes("tesla"),
            bytes(hex"e69db1e4baac"),
            _flag("gbsct"),
            _s([uint24(KA), uint24(VIRAMA), uint24(ZWNJ), uint24(SSA), 0, 0, 0, 0]),
            _s([uint24(WOMAN), uint24(LAPTOP), 0, 0, 0, 0, 0, 0])
        ];
        for (uint256 i; i < none.length; ++i) {
            (uint256 touches, uint256 storageReads) = _tableAccesses(none[i], table);
            assertEq(touches, 0, "the table is not touched");
            assertEq(storageReads, 0);
        }
        // a joiner between pictographs: the code size and one copy; three joiners: three of each
        (uint256 one, uint256 reads) =
            _tableAccesses(_s([uint24(WOMAN), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0, 0]), table);
        assertEq(one, 2, "EXTCODESIZE and EXTCODECOPY");
        assertEq(reads, 0);
        (uint256 three,) = _tableAccesses(_family(), table);
        assertEq(three, 6);
        (uint256 persian,) = _tableAccesses(_persian(), table);
        assertEq(persian, 2);
    }

    /// The number of times one `accept` of `w` touches the table's account, and the storage slots the rule and the
    /// table had read in it.
    function _tableAccesses(bytes memory w, address table)
        internal
        returns (uint256 touches, uint256 storageReads)
    {
        vm.record();
        vm.startStateDiffRecording();
        this.accept(rule, w);
        VmSafe.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        for (uint256 i; i < accesses.length; ++i) {
            if (accesses[i].account == table) ++touches;
            assertTrue(
                accesses[i].kind != VmSafe.AccountAccessKind.Create
                    && accesses[i].kind != VmSafe.AccountAccessKind.DelegateCall
                    && accesses[i].kind != VmSafe.AccountAccessKind.CallCode
                    && accesses[i].kind != VmSafe.AccountAccessKind.SelfDestruct,
                "the rule creates nothing and delegates nothing"
            );
        }
        (bytes32[] memory r1,) = vm.accesses(address(rule));
        (bytes32[] memory r2,) = vm.accesses(table);
        storageReads = r1.length + r2.length;
    }

    /// The rule's runtime put at an address without its constructor has no table. It must not answer as if the table
    /// were empty: a word that needs no table answer is judged as usual, and a word that needs one reverts with the
    /// named error (never a refusal code, never an admission).
    function test_a_rule_without_its_table_reverts_when_it_needs_one() public {
        TopicWordRule bare = TopicWordRule(makeAddr("a rule put in place without its constructor"));
        vm.etch(address(bare), address(rule).code);
        address missing = vm.computeCreateAddress(address(bare), 1);
        assertEq(missing.code.length, 0);
        // (a) no table answer needed: ASCII, a wide word, a flag, refusals, a joiner the virama rule admits, a
        // joiner refused for where it stands
        assertEq(this.accept(bare, "tesla"), IAcceptor.accept.selector);
        assertEq(this.accept(bare, hex"e69db1e4baac"), IAcceptor.accept.selector);
        assertEq(this.accept(bare, _flag("gbsct")), IAcceptor.accept.selector);
        assertEq(
            this.accept(
                bare, _s([uint24(KA), uint24(VIRAMA), uint24(ZWJ), uint24(SSA), 0, 0, 0, 0])
            ),
            IAcceptor.accept.selector
        );
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(3)));
        this.accept(bare, "Tesla");
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(7)));
        this.accept(bare, bytes.concat("a", _utf8(0xfe0f)));
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(15)));
        this.accept(bare, bytes.concat(_utf8(ZWJ), _utf8(WOMAN)));
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(15)));
        this.accept(bare, bytes.concat("a", _utf8(ZWJ), "b"));
        // (b) a joiner between pictographs
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_NO_TABLE.selector, missing));
        this.accept(bare, _s([uint24(WOMAN), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0, 0]));
        // (c) U+200C between Arabic letters
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_NO_TABLE.selector, missing));
        this.accept(bare, _persian());
        // and a word the table would refuse reverts too: the answer is not known
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_NO_TABLE.selector, missing));
        this.accept(bare, bytes.concat("a", _utf8(ZWJ), _utf8(WOMAN)));
        // code at the table's address that is not the table's length is no table either
        vm.etch(missing, hex"00");
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_NO_TABLE.selector, missing));
        this.accept(bare, _persian());
        vm.etch(missing, bytes.concat(vm.computeCreateAddress(address(rule), 1).code, hex"00"));
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_NO_TABLE.selector, missing));
        this.accept(bare, _persian());
        // with the table's code there, the bare runtime judges as the rule does
        vm.etch(missing, vm.computeCreateAddress(address(rule), 1).code);
        assertEq(this.accept(bare, _persian()), IAcceptor.accept.selector);
        // the grammar asked with a creator that has no table: the same error
        vm.expectRevert(
            abi.encodeWithSelector(
                E_TOPIC_NO_TABLE.selector, parts.contextTableOf(address(tableless))
            )
        );
        tableless.wordWith(_family(), address(tableless));
        assertEq(
            tableless.wordWith(_family(), address(rule)), 0, "any caller may name a deployed rule"
        );
    }

    /// The table must be the constructor's first creation: created second, it is not where the runtime looks, and
    /// the constructor reverts.
    function test_a_table_that_is_not_the_first_creation_reverts_the_constructor() public {
        address here = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        vm.expectRevert(
            abi.encodeWithSelector(E_TOPIC_NO_TABLE.selector, vm.computeCreateAddress(here, 2))
        );
        new LateTable();
    }

    /// The release's rule, deployed as `script/Genesis.s.sol` deploys it (CREATE2 through the deterministic
    /// factory), has its table.
    function test_the_genesis_script_deploys_the_table() public {
        (address[13] memory instances,,,,,,) = new Genesis().profile(makeAddr("declaration key"));
        address wordRule = instances[10];
        assertEq(wordRule.codehash, address(rule).codehash, "the word rule");
        assertEq(vm.computeCreateAddress(wordRule, 1).codehash, TABLE_CODEHASH);
        assertEq(this.accept(TopicWordRule(wordRule), _family()), IAcceptor.accept.selector);
    }

    // ---- the virama test --------------------------------------------------------------------------------------------

    /// A virama is a scalar of canonical combining class 9, read from the NFC table the rule holds.
    function test_virama_is_combining_class_9() public view {
        assertEq(parts.ccc(0x094d), 9, "Devanagari");
        assertEq(parts.ccc(0x09cd), 9, "Bengali");
        assertEq(parts.ccc(0x0d4d), 9, "Malayalam");
        assertEq(parts.ccc(0x1039), 9, "Myanmar");
        assertEq(parts.ccc(0x0301), 230, "a combining acute accent is not one");
        assertEq(parts.ccc(0x0915), 0, "a letter");
        assertEq(parts.ccc(0x61), 0);
        assertEq(parts.ccc(ZWJ), 0);
        assertEq(parts.ccc(ZWNJ), 0);
        assertEq(parts.ccc(END), 0);
        assertEq(parts.ccc(0x10ffff), 0);
    }

    /// The whole table: 69 scalars have class 9 (docs/design/emoji-ids.md §4); the function answers 9 for each; none
    /// is at or above `VIRAMA_END` (the scan asks only below it); none is a pictograph (so the order of the two
    /// tests of U+200D changes no answer). No row covers a joiner or a tag character: the NFC check reads each as a
    /// starter that composes with nothing.
    function test_the_viramas_of_the_table() public view {
        uint256 viramas;
        for (uint256 r; r < props.length; r += 9) {
            uint256 lo = (uint256(uint8(props[r])) << 16) | (uint256(uint8(props[r + 1])) << 8)
                | uint8(props[r + 2]);
            uint256 hi = (uint256(uint8(props[r + 3])) << 16) | (uint256(uint8(props[r + 4])) << 8)
                | uint8(props[r + 5]);
            assertFalse(lo <= ZWJ && hi >= ZWNJ, "a row covers a joiner");
            assertFalse(lo <= END && hi >= 0xe0020, "a row covers a tag character");
            if (uint8(props[r + 6]) != 9) continue;
            assertLt(hi, TopicProfile.VIRAMA_END);
            for (uint256 s = lo; s <= hi; ++s) {
                ++viramas;
                assertEq(parts.ccc(s), 9);
                assertFalse(_pict(s), "a virama that is a pictograph");
            }
        }
        assertEq(viramas, 69);
    }

    // ---- named cases: U+200D between pictographs (R1) ---------------------------------------------------------------

    function _family() internal pure returns (bytes memory) {
        return _s(
            [
                uint24(MAN),
                uint24(ZWJ),
                uint24(WOMAN),
                uint24(ZWJ),
                uint24(GIRL),
                uint24(ZWJ),
                uint24(BOY),
                0
            ]
        );
    }

    function _familyWithSkinTones() internal pure returns (bytes memory) {
        return _s(
            [
                uint24(MAN),
                0x1f3fb,
                uint24(ZWJ),
                uint24(WOMAN),
                0x1f3fd,
                uint24(ZWJ),
                uint24(GIRL),
                0x1f3ff
            ]
        );
    }

    function test_joined_emoji_are_words() public {
        _is(
            "woman technologist",
            _s([uint24(WOMAN), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0, 0]),
            OK
        );
        assertEq(_family().length, 25);
        _is("family of four", _family(), OK);
        assertEq(_familyWithSkinTones().length, 30);
        _is("family with skin tones", _familyWithSkinTones(), OK);
        // a family is another word than its people side by side
        bytes memory people =
            _s([uint24(MAN), uint24(WOMAN), uint24(GIRL), uint24(BOY), 0, 0, 0, 0]);
        _is("four people", people, OK);
        assertTrue(
            EfsTopics.wordPageId(WORD_TYPE, _family()) != EfsTopics.wordPageId(WORD_TYPE, people)
        );
        // rainbow flag: without its style mark a word, with it code 7 (the mark is a scalar of the word table)
        bytes memory rainbow = _s([uint24(0x1f3f3), uint24(ZWJ), 0x1f308, 0, 0, 0, 0, 0]);
        _is("rainbow flag", rainbow, OK);
        _is(
            "rainbow flag with U+FE0F",
            _s([uint24(0x1f3f3), 0xfe0f, uint24(ZWJ), 0x1f308, 0, 0, 0, 0]),
            TABLE
        );
        bytes memory sideBySide = _s([uint24(0x1f3f3), 0x1f308, 0, 0, 0, 0, 0, 0]);
        _is("white flag then rainbow", sideBySide, OK);
        assertTrue(
            EfsTopics.wordPageId(WORD_TYPE, rainbow) != EfsTopics.wordPageId(WORD_TYPE, sideBySide)
        );
        // pirate flag: black flag, joiner, skull and crossbones (the black flag with no tag after it is a pictograph)
        _is("pirate flag", _s([uint24(FLAG), uint24(ZWJ), 0x2620, 0, 0, 0, 0, 0]), OK);
        _is(
            "pirate flag with U+FE0F",
            _s([uint24(FLAG), uint24(ZWJ), 0x2620, 0xfe0f, 0, 0, 0, 0]),
            TABLE
        );
        // a pictograph of the Basic Multilingual Plane on each side: heart on fire
        _is("heart on fire", _s([uint24(0x2764), uint24(ZWJ), 0x1f525, 0, 0, 0, 0, 0]), OK);
        // any pictograph joined to any pictograph: there is no list of approved sequences
        _is(
            "laptop joined to rainbow",
            _s([uint24(LAPTOP), uint24(ZWJ), 0x1f308, 0, 0, 0, 0, 0]),
            OK
        );
        // a pictograph code point Unicode 18.0 has not assigned (reserved, Extended_Pictographic)
        assertTrue(_pict(0x1fac7));
        _is("a reserved pictograph", _s([uint24(WOMAN), uint24(ZWJ), 0x1fac7, 0, 0, 0, 0, 0]), OK);
        // keycap one without its style mark: a word as before (no joiner in it)
        _is("keycap one", bytes.concat("1", _utf8(0x20e3)), OK);
        _is("keycap one with U+FE0F", bytes.concat("1", _utf8(0xfe0f), _utf8(0x20e3)), TABLE);
    }

    function test_a_joiner_out_of_an_emoji_is_refused() public {
        _is("between two Latin letters", bytes.concat("a", _utf8(ZWJ), "b"), CONTEXT);
        _is(
            "between a pictograph and a Latin letter",
            bytes.concat(_utf8(WOMAN), _utf8(ZWJ), "b"),
            CONTEXT
        );
        _is(
            "between a Latin letter and a pictograph",
            bytes.concat("a", _utf8(ZWJ), _utf8(WOMAN)),
            CONTEXT
        );
        _is(
            "between a non-ASCII letter and a pictograph",
            _s([uint24(0xe9), uint24(ZWJ), uint24(WOMAN), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "between a pictograph and a non-ASCII letter",
            _s([uint24(WOMAN), uint24(ZWJ), 0xe9, 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "after a regional indicator",
            _s([uint24(0x1f1ef), uint24(ZWJ), uint24(WOMAN), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "before a regional indicator",
            _s([uint24(WOMAN), uint24(ZWJ), 0x1f1ef, 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is("before a skin tone", _s([uint24(WOMAN), uint24(ZWJ), 0x1f3fd, 0, 0, 0, 0, 0]), CONTEXT);
        _is(
            "after a skin tone that follows a letter",
            bytes.concat("a", _s([uint24(0x1f3fd), uint24(ZWJ), uint24(WOMAN), 0, 0, 0, 0, 0])),
            CONTEXT
        );
        _is(
            "after a skin tone that starts the word",
            _s([uint24(0x1f3fd), uint24(ZWJ), uint24(WOMAN), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "after two skin tones",
            _s([uint24(WOMAN), 0x1f3fd, 0x1f3fd, uint24(ZWJ), uint24(LAPTOP), 0, 0, 0]),
            CONTEXT
        );
        _is(
            "doubled",
            _s([uint24(WOMAN), uint24(ZWJ), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0]),
            CONTEXT
        );
        _is("first", bytes.concat(_utf8(ZWJ), _utf8(WOMAN)), CONTEXT);
        _is("last", bytes.concat(_utf8(WOMAN), _utf8(ZWJ)), CONTEXT);
        _is("alone", _utf8(ZWJ), CONTEXT);
        _is("U+200C alone", _utf8(ZWNJ), CONTEXT);
        _is(
            "U+200C between pictographs",
            _s([uint24(WOMAN), uint24(ZWNJ), uint24(LAPTOP), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "a keycap is no pictograph",
            bytes.concat("1", _utf8(0x20e3), _utf8(ZWJ), _utf8(WOMAN)),
            CONTEXT
        );
        _is("before a digit", bytes.concat(_utf8(WOMAN), _utf8(ZWJ), "1"), CONTEXT);
    }

    /// The scan answers with the first scalar it refuses: a joiner refused before a scalar of the table is 15, after
    /// it 7; malformed bytes directly after a U+200D are not a pictograph, so the joiner is refused first.
    function test_the_first_refused_scalar_decides() public {
        _is("joiner, then a refused scalar", bytes.concat("a", _utf8(ZWJ), _utf8(0xfe0f)), CONTEXT);
        _is(
            "a refused scalar, then a joiner",
            bytes.concat("a", _utf8(0xfe0f), _utf8(ZWJ), "b"),
            TABLE
        );
        _is("a capital, then a joiner", bytes.concat("A", _utf8(ZWJ), "b"), 3);
        _is("a joiner, then a capital", bytes.concat("a", _utf8(ZWJ), "B"), CONTEXT);
        _is(
            "a joiner, then malformed bytes",
            bytes.concat(_utf8(WOMAN), _utf8(ZWJ), hex"ff"),
            CONTEXT
        );
        _is("malformed bytes, then a joiner", bytes.concat(hex"ff", _utf8(ZWJ), _utf8(WOMAN)), 2);
        // a joiner the virama rule admits is followed by the scan's own answer for what comes next
        _is(
            "virama, joiner, malformed bytes",
            bytes.concat(_s([uint24(KA), uint24(VIRAMA), uint24(ZWJ), 0, 0, 0, 0, 0]), hex"c3"),
            2
        );
        // an admitted joiner in a word that is not in NFC: 14 after the scan
        _is(
            "an admitted joiner and e U+0301",
            bytes.concat(
                _s([uint24(WOMAN), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0, 0]), hex"65cc81"
            ),
            14
        );
        // and the shape rules still hold after the scan: a trailing full stop
        _is(
            "an admitted joiner and a trailing full stop",
            bytes.concat(_s([uint24(WOMAN), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0, 0]), "."),
            4
        );
    }

    // ---- named cases: tag characters only as a flag (R3) ------------------------------------------------------------

    function test_flags_are_words_and_differ() public {
        bytes[5] memory flags =
            [_flag("gbeng"), _flag("gbsct"), _flag("gbwls"), _flag("usca"), _utf8(FLAG)];
        string[5] memory names =
            ["England", "Scotland", "Wales", "California", "the black flag alone"];
        for (uint256 i; i < 5; ++i) {
            _is(names[i], flags[i], OK);
            for (uint256 j; j < i; ++j) {
                assertTrue(
                    EfsTopics.wordPageId(WORD_TYPE, flags[i])
                        != EfsTopics.wordPageId(WORD_TYPE, flags[j]),
                    "two flags, one id"
                );
            }
        }
        assertEq(flags[1].length, 28);
        // 3 and 7 tag characters are the shortest and the longest; digits are tag characters of a flag
        _is("three tag characters", _flag("001"), OK);
        _is("seven tag characters", _flag("usabc12"), OK);
        _is("a region of three digits and a subdivision", _flag("840ca"), OK);
        // a flag among other scalars, and two flags back to back
        _is("a flag between letters", bytes.concat("a", _flag("gbsct"), "b"), OK);
        _is("two flags", bytes.concat(_flag("gbsct"), _flag("gbwls")), OK);
        _is("the black flag, then a flag", bytes.concat(_utf8(FLAG), _flag("gbsct")), OK);
        // a flag after an emoji of the same stretch of the word table, on either side of the black flag: the scan
        // still meets the black flag and reads the flag
        _is("rainbow, then a flag", bytes.concat(_utf8(0x1f308), _flag("gbsct")), OK);
        _is("woman, then a flag", bytes.concat(_utf8(WOMAN), _flag("gbsct")), OK);
        _is("a flag, then rainbow", bytes.concat(_flag("gbsct"), _utf8(0x1f308)), OK);
        // a flag, a joiner and a pictograph: the end tag of a flag stands before the joiner
        _is(
            "a flag joined to a pictograph",
            bytes.concat(_flag("gbsct"), _utf8(ZWJ), _utf8(0x1f308)),
            OK
        );
        _is(
            "a pictograph joined to a flag",
            bytes.concat(_utf8(0x1f308), _utf8(ZWJ), _flag("gbsct")),
            OK
        );
        _is("a flag joined to a letter", bytes.concat(_flag("gbsct"), _utf8(ZWJ), "a"), CONTEXT);
    }

    function test_tag_characters_out_of_a_flag_are_refused() public {
        // no end tag: at the end of the word, before a letter, before another flag
        bytes memory open =
            bytes.concat(_utf8(FLAG), _utf8(0xe0067), _utf8(0xe0062), _utf8(0xe0073));
        _is("no end tag", open, CONTEXT);
        _is("no end tag, then a letter", bytes.concat(open, "a"), CONTEXT);
        _is("no end tag, then a flag", bytes.concat(open, _flag("gbsct")), CONTEXT);
        // a capital tag letter (U+E0041), first, in the middle and last
        // first, it is no tag character of a flag: the black flag stands alone and the capital is a scalar of
        // the word table (7); after small tag letters the flag is what fails (15)
        _is("a capital tag letter first", _flag("Gbsct"), TABLE);
        _is("a capital tag letter inside", _flag("gbSct"), CONTEXT);
        _is("a capital tag letter last", _flag("gbscT"), CONTEXT);
        // tag characters that are neither a digit nor a small letter
        _is("a tag space", _flag("gb sct"), CONTEXT);
        _is("a tag hyphen", _flag("gb-sct"), CONTEXT);
        _is("a tag character before the digits (U+E002F)", _flag("gb/ct"), CONTEXT);
        _is("a tag character after the digits (U+E003A)", _flag("gb:ct"), CONTEXT);
        _is("a tag character before the letters (U+E0060)", _flag("gb`ct"), CONTEXT);
        _is("a tag character after the letters (U+E007B)", _flag("gb{ct"), CONTEXT);
        // too few and too many
        _is("no tag character, then the end tag", _flag(""), CONTEXT);
        _is("one tag character", _flag("g"), CONTEXT);
        _is("two tag characters", _flag("gb"), CONTEXT);
        _is("eight tag characters", _flag("gbsctabc"), CONTEXT);
        _is("twelve tag characters", _flag("gbsctabcdefg"), CONTEXT);
        // a tag character anywhere else
        _is("a tag character after a letter", bytes.concat("a", _utf8(0xe0067)), CONTEXT);
        _is("a tag character first", bytes.concat(_utf8(0xe0067), "a"), CONTEXT);
        _is(
            "tag characters after a pictograph that is not the black flag",
            bytes.concat(
                _utf8(0x1f3f3), _utf8(0xe0067), _utf8(0xe0062), _utf8(0xe0073), _utf8(END)
            ),
            CONTEXT
        );
        _is("an end tag alone", _utf8(END), CONTEXT);
        _is("an end tag after a letter", bytes.concat("a", _utf8(END)), CONTEXT);
        _is("a tag character after a flag", bytes.concat(_flag("gbsct"), _utf8(0xe0067)), CONTEXT);
        _is("a second end tag", bytes.concat(_flag("gbsct"), _utf8(END)), CONTEXT);
        // the language tag U+E0001 and a variation selector of plane 14 are not tag characters of a flag: the
        // word table refuses them
        _is("U+E0001 after the black flag", bytes.concat(_utf8(FLAG), _utf8(0xe0001)), TABLE);
        _is("U+E0100 after a letter", bytes.concat("a", _utf8(0xe0100)), TABLE);
        // a flag is read whole or not at all: malformed bytes inside it refuse its first tag character
        _is(
            "malformed bytes inside a flag",
            bytes.concat(_utf8(FLAG), _utf8(0xe0067), _utf8(0xe0062), hex"f3a081"),
            CONTEXT
        );
    }

    /// Every tag character U+E0020..U+E007F after a letter, after a pictograph, after the black flag and alone: one
    /// a flag holds (a tag digit, a small tag letter, the end tag) is refused for its context (15), every other by
    /// the word table (7).
    function test_every_tag_character_out_of_a_flag_is_refused() public view {
        for (uint256 c = 0xe0020; c <= 0xe007f; ++c) {
            bool holdable =
                (c >= 0xe0030 && c <= 0xe0039) || (c >= 0xe0061 && c <= 0xe007a) || c == END;
            uint256 code = holdable ? CONTEXT : TABLE;
            assertEq(probe.wordRefusal(bytes.concat("a", _utf8(c))), code);
            assertEq(probe.wordRefusal(bytes.concat(_utf8(WOMAN), _utf8(c))), code);
            assertEq(probe.wordRefusal(bytes.concat(_utf8(FLAG), _utf8(c))), code);
            assertEq(probe.wordRefusal(_utf8(c)), code);
        }
        // the language tag and the scalars on each side of the block: the word table decides
        assertEq(probe.wordRefusal(bytes.concat("a", _utf8(0xe0001))), TABLE);
        assertEq(
            probe.wordRefusal(bytes.concat("a", _utf8(0xe001f))),
            tableProbe.refusedInWord(0xe001f) ? TABLE : OK
        );
        assertEq(
            probe.wordRefusal(bytes.concat("a", _utf8(0xe0080))),
            tableProbe.refusedInWord(0xe0080) ? TABLE : OK
        );
    }

    /// Every flag shape: `count` tag letters between the black flag and the end tag is a word exactly for 3 to 7.
    function test_a_flag_holds_three_to_seven_tag_characters() public view {
        bytes memory tags;
        for (uint256 count; count <= 12; ++count) {
            uint256 code = probe.wordRefusal(_flag(tags));
            assertEq(code, count >= 3 && count <= 7 ? OK : CONTEXT, vm.toString(count));
            tags = bytes.concat(tags, bytes1(uint8(0x61 + count)));
        }
    }

    // ---- named cases: the joiners in a word of letters (R2) ---------------------------------------------------------

    /// U+0645 U+06CC U+200C U+062E U+0648 U+0627 U+0647 U+0645 ("mi-khaham", I want).
    function _persian() internal pure returns (bytes memory) {
        return _s([uint24(0x0645), 0x06cc, uint24(ZWNJ), 0x062e, 0x0648, 0x0627, 0x0647, 0x0645]);
    }

    function test_the_joiners_in_words_of_letters() public {
        _is("Persian with U+200C", _persian(), OK);
        bytes memory joined =
            _s([uint24(0x0645), 0x06cc, 0x062e, 0x0648, 0x0627, 0x0647, 0x0645, 0]);
        _is("the same letters without it", joined, OK);
        assertTrue(
            EfsTopics.wordPageId(WORD_TYPE, _persian()) != EfsTopics.wordPageId(WORD_TYPE, joined)
        );
        // U+200C after a Right_Joining letter: alef joins nothing after it
        assertEq(_joiningClass(ALEF), 3);
        _is(
            "U+200C after a Right_Joining letter",
            _s([uint24(ALEF), uint24(ZWNJ), uint24(BEH), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        // and before one: beh, U+200C, alef (D before, R after)
        _is(
            "U+200C before a Right_Joining letter",
            _s([uint24(BEH), uint24(ZWNJ), uint24(ALEF), 0, 0, 0, 0, 0]),
            OK
        );
        // Transparent marks on both sides of the joiner are walked over
        assertEq(_joiningClass(FATHA), 4);
        _is(
            "Dual_Joining letters with Transparent marks on both sides",
            _s([uint24(BEH), uint24(FATHA), uint24(ZWNJ), uint24(FATHA), uint24(BEH), 0, 0, 0]),
            OK
        );
        _is(
            "two marks on each side",
            _s(
                [
                    uint24(BEH),
                    uint24(FATHA),
                    0x0651,
                    uint24(ZWNJ),
                    uint24(FATHA),
                    0x0651,
                    uint24(BEH),
                    0
                ]
            ),
            OK
        );
        // marks of two rows of the joining table on each side (U+064E is in U+064B..U+065F, U+0670 a row of its
        // own), and the same row asked twice running
        assertEq(_joiningClass(0x0670), 4);
        _is(
            "marks of two rows on each side",
            _s(
                [
                    uint24(BEH),
                    uint24(FATHA),
                    0x0670,
                    uint24(ZWNJ),
                    uint24(FATHA),
                    0x0670,
                    uint24(BEH),
                    0
                ]
            ),
            OK
        );
        _is(
            "the same mark twice on each side",
            _s(
                [
                    uint24(BEH),
                    uint24(FATHA),
                    uint24(FATHA),
                    uint24(ZWNJ),
                    uint24(FATHA),
                    uint24(FATHA),
                    uint24(BEH),
                    0
                ]
            ),
            OK
        );
        // the letter before is asked of the table right after a mark of another row, and a letter that joins
        // nothing after marks is still refused
        _is(
            "a letter that joins nothing before the marks",
            _s([uint24(KA), uint24(FATHA), uint24(FATHA), uint24(ZWNJ), uint24(BEH), 0, 0, 0]),
            CONTEXT
        );
        _is(
            "a letter that joins nothing after the marks",
            _s([uint24(BEH), uint24(ZWNJ), uint24(FATHA), uint24(FATHA), uint24(KA), 0, 0, 0]),
            CONTEXT
        );
        _is(
            "marks only before",
            _s([uint24(BEH), uint24(FATHA), uint24(ZWNJ), uint24(BEH), 0, 0, 0, 0]),
            OK
        );
        _is(
            "marks only after",
            _s([uint24(BEH), uint24(ZWNJ), uint24(FATHA), uint24(BEH), 0, 0, 0, 0]),
            OK
        );
        // U+200D between two Arabic letters: IDNA admits U+200D only after a virama
        _is(
            "U+200D between two Arabic letters",
            _s([uint24(BEH), uint24(ZWJ), uint24(BEH), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        // a Left_Joining letter before (U+A872 PHAGS-PA SUPERFIXED LETTER RA is the one Left_Joining scalar)
        assertEq(_joiningClass(0xa872), 2);
        _is(
            "after a Left_Joining letter",
            _s([uint24(0xa872), uint24(ZWNJ), uint24(BEH), 0, 0, 0, 0, 0]),
            OK
        );
        _is(
            "before a Left_Joining letter",
            _s([uint24(BEH), uint24(ZWNJ), 0xa872, 0, 0, 0, 0, 0]),
            CONTEXT
        );
        // what ends a walk
        _is("U+200C between Latin letters", bytes.concat("a", _utf8(ZWNJ), "b"), CONTEXT);
        _is("a Latin letter before", bytes.concat("a", _utf8(ZWNJ), _utf8(BEH)), CONTEXT);
        _is("a Latin letter after", bytes.concat(_utf8(BEH), _utf8(ZWNJ), "a"), CONTEXT);
        _is("first", bytes.concat(_utf8(ZWNJ), _utf8(BEH)), CONTEXT);
        _is("last", bytes.concat(_utf8(BEH), _utf8(ZWNJ)), CONTEXT);
        _is(
            "only marks before",
            _s([uint24(FATHA), uint24(ZWNJ), uint24(BEH), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "only marks after",
            _s([uint24(BEH), uint24(ZWNJ), uint24(FATHA), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "doubled",
            _s([uint24(BEH), uint24(ZWNJ), uint24(ZWNJ), uint24(BEH), 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "U+200C, marks, U+200C",
            _s([uint24(BEH), uint24(ZWNJ), uint24(FATHA), uint24(ZWNJ), uint24(BEH), 0, 0, 0]),
            CONTEXT
        );
        _is(
            "a Latin letter among the marks before",
            bytes.concat(_utf8(BEH), _utf8(FATHA), "a", _utf8(FATHA), _utf8(ZWNJ), _utf8(BEH)),
            CONTEXT
        );
        _is(
            "a Latin letter among the marks after",
            bytes.concat(_utf8(BEH), _utf8(ZWNJ), _utf8(FATHA), "a", _utf8(FATHA), _utf8(BEH)),
            CONTEXT
        );
        // several in one word, each in its own context
        _is(
            "three U+200C",
            _s(
                [
                    uint24(BEH),
                    uint24(ZWNJ),
                    uint24(BEH),
                    uint24(ZWNJ),
                    uint24(BEH),
                    uint24(ZWNJ),
                    uint24(BEH),
                    0
                ]
            ),
            OK
        );
    }

    function test_the_joiners_after_a_virama() public {
        _is(
            "ka, virama, U+200D, ssa",
            _s([uint24(KA), uint24(VIRAMA), uint24(ZWJ), uint24(SSA), 0, 0, 0, 0]),
            OK
        );
        _is(
            "ka, virama, U+200C, ssa",
            _s([uint24(KA), uint24(VIRAMA), uint24(ZWNJ), uint24(SSA), 0, 0, 0, 0]),
            OK
        );
        bytes memory conjunct = _s([uint24(KA), uint24(VIRAMA), uint24(SSA), 0, 0, 0, 0, 0]);
        _is("the conjunct with no joiner", conjunct, OK);
        assertTrue(
            EfsTopics.wordPageId(WORD_TYPE, conjunct)
                != EfsTopics.wordPageId(
                    WORD_TYPE,
                    _s([uint24(KA), uint24(VIRAMA), uint24(ZWJ), uint24(SSA), 0, 0, 0, 0])
                )
        );
        // the scalar after the joiner is the scan's to judge: a Latin letter and a pictograph are both admitted
        _is(
            "virama, U+200D, a Latin letter",
            bytes.concat(_s([uint24(KA), uint24(VIRAMA), uint24(ZWJ), 0, 0, 0, 0, 0]), "a"),
            OK
        );
        _is("Malayalam", _s([uint24(0x0d15), 0x0d4d, uint24(ZWJ), 0x0d15, 0, 0, 0, 0]), OK);
        _is("Bengali", _s([uint24(0x0995), 0x09cd, uint24(ZWNJ), 0x0995, 0, 0, 0, 0]), OK);
        _is("Myanmar", _s([uint24(0x1000), 0x1039, uint24(ZWNJ), 0x1000, 0, 0, 0, 0]), OK);
        // a mark that is not a virama: the nukta (class 7), a vowel sign (class 0), a combining acute (class 230)
        assertEq(_ccc(0x093c), 7);
        _is(
            "U+200D after a nukta",
            _s([uint24(KA), 0x093c, uint24(ZWJ), uint24(SSA), 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "U+200D after a vowel sign",
            _s([uint24(KA), 0x093e, uint24(ZWJ), uint24(SSA), 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "U+200D after a letter",
            _s([uint24(KA), uint24(ZWJ), uint24(SSA), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "U+200C after a letter",
            _s([uint24(KA), uint24(ZWNJ), uint24(SSA), 0, 0, 0, 0, 0]),
            CONTEXT
        );
        _is(
            "U+200D after a combining acute accent",
            bytes.concat(_utf8(KA), _utf8(0x0301), _utf8(ZWJ), _utf8(SSA)),
            CONTEXT
        );
        // a joiner directly after a virama, a second joiner after it: the second has no virama before it
        _is(
            "virama, U+200D, U+200D",
            _s([uint24(KA), uint24(VIRAMA), uint24(ZWJ), uint24(ZWJ), uint24(SSA), 0, 0, 0]),
            CONTEXT
        );
        _is(
            "virama, U+200C, U+200D",
            _s([uint24(KA), uint24(VIRAMA), uint24(ZWNJ), uint24(ZWJ), uint24(SSA), 0, 0, 0]),
            CONTEXT
        );
        // after a virama nothing is asked of what follows: the joiner may be the last scalar of the word (RFC
        // 5892 appendix A.1 and A.2), and it is a different word from the one without it
        bytes memory half = _s([uint24(KA), uint24(VIRAMA), uint24(ZWJ), 0, 0, 0, 0, 0]);
        _is("virama, U+200D, the end", half, OK);
        _is(
            "virama, U+200C, the end",
            _s([uint24(KA), uint24(VIRAMA), uint24(ZWNJ), 0, 0, 0, 0, 0]),
            OK
        );
        // every other last joiner is refused, and every first one
        _is(
            "a virama, a letter, U+200D, the end",
            bytes.concat(half, _utf8(SSA), _utf8(ZWJ)),
            CONTEXT
        );
        _is(
            "U+200D first, before a virama",
            _s([uint24(ZWJ), uint24(KA), uint24(VIRAMA), 0, 0, 0, 0, 0]),
            CONTEXT
        );
    }

    // ---- the length limit -------------------------------------------------------------------------------------------

    function test_255_bytes_ending_in_a_family_and_256() public {
        bytes memory at = bytes.concat(_repeat("a", 230), _family());
        assertEq(at.length, 255);
        _is("255 bytes ending in a whole family", at, OK);
        bytes memory over = bytes.concat(_repeat("a", 231), _family());
        assertEq(over.length, 256);
        _is("256 bytes", over, 1);
        // 255 bytes that end with a joiner cut from its pictograph
        bytes memory cut = bytes.concat(_repeat("a", 248), _utf8(WOMAN), _utf8(ZWJ));
        assertEq(cut.length, 255);
        _is("255 bytes ending in a joiner", cut, CONTEXT);
    }

    // ---- the stretch of the word table never hides a scalar judged by context ----------------------------------------

    /// The scan remembers the stretch of admitted scalars its last table search found, and passes the next scalar
    /// of that stretch without a look. It relies on the word table for this: the table refuses the two joiners and
    /// every tag character of a flag, so no stretch holds one and each comes to the context rule. (The scan never
    /// asks the table about them, so nothing else would show a table that admitted one; the rule's constructor
    /// checks the same and cannot be deployed with such a table.) The black flag is admitted (alone it is a word);
    /// the scan cuts its stretch there itself. The variation selectors and the tag characters no flag holds are
    /// refused by the table: they are code 7.
    function test_the_word_table_refuses_every_scalar_the_scan_judges_by_context() public view {
        assertTrue(tableProbe.refusedInWord(ZWNJ), "U+200C");
        assertTrue(tableProbe.refusedInWord(ZWJ), "U+200D");
        for (uint256 c = 0xe0000; c <= 0xe007f; ++c) {
            assertTrue(tableProbe.refusedInWord(c), "a tag character");
        }
        assertFalse(tableProbe.refusedInWord(FLAG), "the black flag");
        assertTrue(tableProbe.refusedInWord(0xfe0f), "U+FE0F stays a scalar of the word table");
        assertTrue(tableProbe.refusedInWord(0xfe0e), "and U+FE0E");
    }

    /// `table` with the one scalar `c` taken out of the row that refuses it (the row is split around it), so that
    /// the table admits `c` and is otherwise the same.
    function _admitting(bytes memory table, uint256 c) internal pure returns (bytes memory out) {
        // the last row that starts at or before `c` (bit 23 of a row's start marks a row of every second scalar)
        uint256 k = type(uint256).max;
        for (uint256 r; r < table.length / 6; ++r) {
            if (_u24(table, r * 6) & 0x7fffff > c) break;
            k = r;
        }
        require(k != type(uint256).max, "no row at or before the scalar");
        uint256 from = _u24(table, k * 6);
        uint256 to = _u24(table, k * 6 + 3);
        require(from & 0x800000 == 0 && to >= c, "no plain row refuses the scalar");
        bytes memory head = new bytes(k * 6);
        for (uint256 i; i < head.length; ++i) {
            head[i] = table[i];
        }
        bytes memory tail = new bytes(table.length - (k + 1) * 6);
        for (uint256 i; i < tail.length; ++i) {
            tail[i] = table[(k + 1) * 6 + i];
        }
        out = bytes.concat(
            head,
            from < c ? abi.encodePacked(uint24(from), uint24(c - 1)) : bytes(""),
            c < to ? abi.encodePacked(uint24(c + 1), uint24(to)) : bytes(""),
            tail
        );
    }

    function _u24(bytes memory b, uint256 at) internal pure returns (uint256) {
        return (uint256(uint8(b[at])) << 16) | (uint256(uint8(b[at + 1])) << 8) | uint8(b[at + 2]);
    }

    /// The check the rule's constructor makes of the word table (`TopicProfile.createContextTable`): the table of
    /// this build passes, and a table that admits any one scalar of context does not, so a rule built on such a
    /// table cannot be deployed.
    function test_the_constructor_check_refuses_a_word_table_that_admits_a_scalar_of_context()
        public
        view
    {
        bytes memory table = TopicTables.REFUSED_WORD;
        assertTrue(parts.refusesContextScalars(table), "the table of this build");
        uint24[9] memory each = [
            uint24(ZWNJ),
            uint24(ZWJ),
            0xe0030,
            0xe0035,
            0xe0039,
            0xe0061,
            0xe006d,
            0xe007a,
            uint24(END)
        ];
        for (uint256 k; k < each.length; ++k) {
            assertFalse(
                parts.refusesContextScalars(_admitting(table, each[k])),
                vm.toString(uint256(each[k]))
            );
        }
        // a scalar the scan leaves to the table may be admitted by it: a capital tag letter, U+FE0F
        assertTrue(parts.refusesContextScalars(_admitting(table, 0xe0041)), "a capital tag letter");
        assertTrue(parts.refusesContextScalars(_admitting(table, 0xfe0f)), "U+FE0F");
    }

    /// A joiner, a flag and a tag character straight after a scalar of every kind of stretch: each is still met
    /// and judged. Before each stands an admitted scalar from below the joiners, between the joiners and the black
    /// flag, right beside the black flag on both sides, between the black flag and the tag characters, and above
    /// them.
    function test_a_contextual_scalar_after_any_stretch_is_judged() public view {
        uint24[9] memory before = [
            uint24(0xe9), 0x4e00, 0x2764, 0x1f308, 0x1f3f3, 0x1f3f5, uint24(WOMAN), 0x20000, 0xe0100
        ];
        uint256 tried;
        for (uint256 k; k < before.length; ++k) {
            bytes memory x = _utf8(before[k]);
            string memory at = vm.toString(uint256(before[k]));
            if (tableProbe.refusedInWord(before[k])) continue; // not a scalar of a stretch under this table
            ++tried;
            assertEq(probe.wordRefusal(x), OK, at);
            // a joiner with nothing after it, and one before a letter
            assertEq(probe.wordRefusal(bytes.concat(x, _utf8(ZWJ))), CONTEXT, at);
            assertEq(probe.wordRefusal(bytes.concat(x, _utf8(ZWNJ), "a")), CONTEXT, at);
            // a tag character of a flag with no black flag before it, and the end tag
            assertEq(probe.wordRefusal(bytes.concat(x, _utf8(0xe0067))), CONTEXT, at);
            assertEq(probe.wordRefusal(bytes.concat(x, _utf8(END))), CONTEXT, at);
            // the black flag is met: a flag after it is read, and a flag cut short is refused
            assertEq(probe.wordRefusal(bytes.concat(x, _flag("gbsct"))), OK, at);
            assertEq(probe.wordRefusal(bytes.concat(x, _flag("gbsct"), x, _flag("gbwls"))), OK, at);
            assertEq(probe.wordRefusal(bytes.concat(x, _flag("gb"))), CONTEXT, at);
            assertEq(probe.wordRefusal(bytes.concat(x, _utf8(FLAG), x, _flag("gb"))), CONTEXT, at);
        }
        assertGe(tried, 6, "scalars of stretches tried");
    }

    // ---- the scan against the rule written the slow way -------------------------------------------------------------

    /// The scan's answer for a word given as scalars, from the rule as docs/design/emoji-ids.md §2 states it, with
    /// the tables read row by row: the first scalar refused decides (3 an ASCII byte outside the 39, 15 a joiner or
    /// a tag character of a flag out of context, 7 a scalar of the word table, every other tag character among
    /// them). It is the JS twin (tools/unicode/word-chain.mjs) line for line. `decided` is false when the scan refuses
    /// nothing (the word is then admitted or refused by the normal form or a shape rule).
    function _expected(uint256[] memory s, uint256 n)
        internal
        view
        returns (uint256 code, bool decided)
    {
        // the tag characters that stand inside a flag
        bool[] memory inFlag = new bool[](n);
        for (uint256 f; f < n; ++f) {
            if (s[f] != FLAG) continue;
            uint256 k = f + 1;
            while (
                k < n
                    && ((s[k] >= 0xe0030 && s[k] <= 0xe0039)
                        || (s[k] >= 0xe0061 && s[k] <= 0xe007a))
            ) ++k;
            uint256 count = k - f - 1;
            if (k < n && s[k] == END && count >= 3 && count <= 7) {
                for (uint256 j = f + 1; j <= k; ++j) {
                    inFlag[j] = true;
                }
            }
        }
        for (uint256 i; i < n; ++i) {
            uint256 c = s[i];
            if (c < 0x80) {
                if ((TopicProfile.WORD_ASCII_OK >> c) & 1 == 0) return (3, true);
            } else if (c == ZWJ || c == ZWNJ) {
                if (!_joinerInContext(s, n, i)) return (15, true);
            } else if ((c >= 0xe0030 && c <= 0xe0039) || (c >= 0xe0061 && c <= 0xe007a) || c == END)
            {
                if (!inFlag[i]) return (15, true);
            } else if (tableProbe.refusedInWord(c)) {
                return (7, true);
            }
        }
        return (0, false);
    }

    function _joinerInContext(uint256[] memory s, uint256 n, uint256 i)
        internal
        view
        returns (bool)
    {
        if (i == 0) return false;
        if (_ccc(s[i - 1]) == 9) return true;
        if (i + 1 == n) return false;
        if (s[i] == ZWJ) {
            if (!_pict(s[i + 1])) return false;
            uint256 p = s[i - 1];
            if (p == END || _pict(p)) return true;
            return p >= 0x1f3fb && p <= 0x1f3ff && i >= 2 && _pict(s[i - 2]);
        }
        uint256 k = i;
        uint256 class = 4;
        while (class == 4 && k != 0) {
            class = _joiningClass(s[--k]);
        }
        if (class != 1 && class != 2) return false;
        k = i + 1;
        class = 4;
        while (class == 4 && k < n) {
            class = _joiningClass(s[k++]);
        }
        return class == 1 || class == 3;
    }

    /// One scalar of the kinds the context rules treat differently.
    function _hostile(uint256 r) internal pure returns (uint256) {
        uint24[40] memory pool = [
            uint24(ZWJ),
            uint24(ZWJ),
            uint24(ZWJ),
            uint24(ZWNJ),
            uint24(ZWNJ),
            uint24(ZWNJ),
            uint24(WOMAN),
            uint24(LAPTOP),
            0x2764, // a pictograph of the Basic Multilingual Plane
            uint24(FLAG),
            uint24(FLAG),
            0x1f3f3,
            0x1f3fb, // skin tones
            0x1f3ff,
            0x1f1ef, // a regional indicator
            0xe0067, // tag letters
            0xe0062,
            0xe0073,
            0xe0031, // a tag digit
            0xe0041, // a capital tag letter: code 7
            uint24(END),
            uint24(END),
            uint24(BEH), // Dual_Joining
            uint24(BEH),
            uint24(ALEF), // Right_Joining
            0xa872, // Left_Joining
            uint24(FATHA), // Transparent
            uint24(FATHA),
            0x0651, // Transparent (shadda)
            uint24(KA),
            uint24(SSA),
            uint24(VIRAMA),
            uint24(VIRAMA),
            0x1039, // the Myanmar virama
            0x61,
            0x62,
            0x31,
            0x41, // a capital: code 3
            0xfe0f, // a scalar of the word table: code 7
            0x20e3
        ];
        return pool[r % 40];
    }

    function _hostileWord(uint256 seed, uint256 bytesMost)
        internal
        pure
        returns (uint256[] memory s, uint256 n, bytes memory w)
    {
        s = new uint256[](255);
        uint256 want = 1 + (seed % 24);
        while (n < want) {
            seed = uint256(keccak256(abi.encode(seed)));
            uint256 c = _hostile(seed);
            // now and then a whole flag, so that flags are met more often than chance spells them
            if (seed >> 250 == 0) {
                bytes memory flag = _flag("gbsct");
                if (w.length + flag.length > bytesMost) break;
                uint24[7] memory f =
                    [uint24(FLAG), 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, uint24(END)];
                for (uint256 k; k < 7; ++k) {
                    s[n++] = f[k];
                }
                w = bytes.concat(w, flag);
                continue;
            }
            bytes memory u = _utf8(c);
            if (w.length + u.length > bytesMost) break;
            s[n++] = c;
            w = bytes.concat(w, u);
        }
    }

    function _differ(uint256 seed) internal view returns (uint256 code, bool decided) {
        (uint256[] memory s, uint256 n, bytes memory w) = _hostileWord(seed, 255);
        if (n == 0) return (0, false);
        (code, decided) = _expected(s, n);
        uint256 got = probe.wordRefusal(w);
        if (decided) {
            if (got != code) {
                revert(string.concat("the scan differs from the rule: ", vm.toString(w)));
            }
        } else if (got != 0 && got != 14 && got != 4 && got != 9) {
            revert(string.concat("the scan refuses what the rule passes: ", vm.toString(w)));
        }
    }

    /// 600 words of the hostile kinds, the same on every run: the scan and the rule written the slow way agree on
    /// every one, and each of the three answers and "passes the scan" is met often enough to say something.
    function test_the_scan_agrees_with_the_rule_on_structured_words() public {
        uint256[4] memory met;
        for (uint256 i; i < 600; ++i) {
            (uint256 code, bool decided) = _differ(uint256(keccak256(abi.encode("emoji-ids", i))));
            if (!decided) ++met[0];
            else if (code == 3) ++met[1];
            else if (code == 7) ++met[2];
            else ++met[3];
        }
        emit log_named_uint("words that pass the scan, of 600", met[0]);
        emit log_named_uint("code 3", met[1]);
        emit log_named_uint("code 7", met[2]);
        emit log_named_uint("code 15", met[3]);
        assertGe(met[0], 30, "words that pass the scan");
        assertGe(met[1], 10, "code 3");
        assertGe(met[2], 10, "code 7");
        assertGe(met[3], 200, "code 15");
    }

    function testFuzz_the_scan_agrees_with_the_rule(uint256 seed) public view {
        _differ(seed);
    }

    /// Any bytes at all: the grammar answers with a code (it never reverts, having its table) and stays within the
    /// gas ceiling. Half the runs are raw bytes, half are hostile scalars with a few bytes damaged.
    function testFuzz_the_grammar_never_reverts_and_stays_within_the_ceiling(
        bytes memory raw,
        uint256 seed
    ) public view {
        bytes memory w = raw;
        if (seed & 1 == 1) {
            (,, w) = _hostileWord(seed, 255);
            for (uint256 k; k < (seed >> 8) % 4 && w.length != 0; ++k) {
                uint256 at = uint256(keccak256(abi.encode(seed, k))) % w.length;
                w[at] = bytes1(uint8(seed >> (16 + 8 * k)));
            }
        }
        uint256 code = probe.wordRefusal(w);
        uint256 gas = vm.lastFrameGas().gasTotalUsed;
        assertTrue(code <= 15 && code != 5 && code != 8 && (code < 10 || code > 13), "a word code");
        assertLe(gas, GRAMMAR_GAS_CEILING);
        // the rule gives the same answer
        if (code == 0) {
            assertEq(this.accept(rule, w), IAcceptor.accept.selector);
        } else {
            (bool ok, bytes memory out) =
                address(this).staticcall(abi.encodeCall(this.accept, (rule, w)));
            assertFalse(ok);
            assertEq(out, abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(code)));
        }
    }

    // ---- cost -------------------------------------------------------------------------------------------------------

    function _grammar(bytes memory w) internal view returns (uint256 code, uint256 gas) {
        code = probe.wordRefusal(w);
        gas = vm.lastFrameGas().gasTotalUsed;
    }

    /// Every figure of these tests is one call from the test to the probe, and in each such call the first read
    /// of the context table's account is a cold one (2,600 gas; a later read in the same call is 100): the figures
    /// are what a word costs as the first of its transaction that needs the table. Shown here inside one frame: the
    /// same joiner word asked twice costs less the second time by more than a word with no joiner does (that
    /// one saves only the cold call to the probe), and the difference between the two savings is the table's cold
    /// read.
    function test_the_table_account_is_read_cold_once_a_transaction() public {
        Twice twice = new Twice();
        (uint256 first, uint256 second) =
            twice.twice(probe, _s([uint24(WOMAN), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0, 0]));
        (uint256 plainFirst, uint256 plainSecond) = twice.twice(probe, hex"f09f91a9f09f92bb");
        assertGt(first - second, plainFirst - plainSecond, "the table is read cold once");
        emit log_named_uint("woman U+200D laptop, first in its transaction, gas", first);
        emit log_named_uint("the same again in the same transaction, gas", second);
        emit log_named_uint(
            "of the difference, the table's cold read",
            (first - second) - (plainFirst - plainSecond)
        );
    }

    /// `w` filled to 255 bytes with `a`.
    function _pad(bytes memory w) internal pure returns (bytes memory) {
        return bytes.concat(w, _repeat("a", 255 - w.length));
    }

    function _admittedWithin(string memory what, bytes memory w) internal returns (uint256 gas) {
        assertEq(w.length, 255, what);
        uint256 code;
        (code, gas) = _grammar(w);
        emit log_named_uint(string.concat("the grammar on ", what, ", gas"), gas);
        assertEq(code, 0, what);
        assertLe(gas, GRAMMAR_GAS_CEILING, what);
    }

    /// The dear shapes of the context scan at 255 bytes, each admitted and within the grammar's gas ceiling. What a
    /// joiner adds is small beside the normal-form check: a joiner costs about 10,000 gas and takes three bytes,
    /// where the dearest scalars of the normal-form check cost about 39,900 gas for four. The last words are the
    /// dearest found: those scalars are Transparent, so one U+200C between two Arabic letters makes the scan walk
    /// 62 of them. A walk asks the joining table once for a run of scalars of one row (`TopicProfile._class` keeps
    /// the row it found last), so the walk adds about 700 gas a scalar; without the kept row a word of this kind
    /// (beh, 31 of them, U+200C, 31 of them, beh) cost 2,615,707 gas, above the ceiling.
    function test_the_dear_words_of_the_context_scan_are_within_the_ceiling() public {
        // a pictograph and a joiner, repeated: 35 joiners, each between pictographs
        _admittedWithin(
            "woman U+200D thirty-five times and woman",
            _pad(bytes.concat(_repeat(bytes.concat(_utf8(WOMAN), _utf8(ZWJ)), 35), _utf8(WOMAN)))
        );
        // a pictograph of three bytes and a joiner: 42 joiners
        _admittedWithin(
            "heart U+200D forty-two times and heart",
            bytes.concat(_repeat(bytes.concat(_utf8(0x2764), _utf8(ZWJ)), 42), _utf8(0x2764))
        );
        // Arabic letters with U+200C between every two: 50 joiners, each with a walk of one letter each way
        _admittedWithin(
            "beh U+200C fifty times and beh",
            _pad(bytes.concat(_repeat(bytes.concat(_utf8(BEH), _utf8(ZWNJ)), 50), _utf8(BEH)))
        );
        // one U+200C with the longest runs of Transparent marks: 62 marks before it and 62 after
        _admittedWithin(
            "beh, 62 fathas, U+200C, 62 fathas, beh",
            bytes.concat(
                _utf8(BEH),
                _repeat(_utf8(FATHA), 62),
                _utf8(ZWNJ),
                _repeat(_utf8(FATHA), 62),
                _utf8(BEH)
            )
        );
        // many U+200C, each with runs of marks on both sides: (beh, 3 marks, U+200C, 3 marks) 14 times, beh
        _admittedWithin(
            "beh, 3 fathas, U+200C, 3 fathas, fourteen times, and beh",
            _pad(
                bytes.concat(
                    _repeat(
                        bytes.concat(
                            _utf8(BEH),
                            _repeat(_utf8(FATHA), 3),
                            _utf8(ZWNJ),
                            _repeat(_utf8(FATHA), 3)
                        ),
                        14
                    ),
                    _utf8(BEH)
                )
            )
        );
        // viramas with joiners: (ka, virama, U+200D) 28 times, ka
        _admittedWithin(
            "ka, virama, U+200D, twenty-eight times, and ka",
            bytes.concat(_repeat(bytes.concat(_utf8(KA), _utf8(VIRAMA), _utf8(ZWJ)), 28), _utf8(KA))
        );
        // flags back to back: seven flags of seven tag characters, and twelve of three
        _admittedWithin("seven flags of seven tag characters", _pad(_repeat(_flag("usabc12"), 7)));
        _admittedWithin("twelve flags of three tag characters", _pad(_repeat(_flag("001"), 12)));
        // the dearest found: the dearest scalar of the normal-form check (U+16127, which is Transparent) on both
        // sides of one U+200C, between two Arabic letters
        assertEq(_joiningClass(0x16127), 4);
        uint256 dearest = _admittedWithin(
            "beh, U+16127 thirty-one times, U+200C, U+16127 thirty-one times, beh",
            bytes.concat(
                _utf8(BEH),
                _repeat(hex"f09684a7", 31),
                _utf8(ZWNJ),
                _repeat(hex"f09684a7", 31),
                _utf8(BEH)
            )
        );
        // the walk all on one side: before the joiner (the dearer way: a walk back decodes each scalar from its
        // last byte), and after it
        uint256 before = _admittedWithin(
            "beh, U+16127 sixty-two times, U+200C, beh",
            bytes.concat(_utf8(BEH), _repeat(hex"f09684a7", 62), _utf8(ZWNJ), _utf8(BEH))
        );
        if (before > dearest) dearest = before;
        _admittedWithin(
            "beh, U+200C, U+16127 sixty-two times, beh",
            bytes.concat(_utf8(BEH), _utf8(ZWNJ), _repeat(hex"f09684a7", 62), _utf8(BEH))
        );
        // other letters on each side: lam and alef
        uint256 lam = _admittedWithin(
            "lam, U+16127 sixty-two times, U+200C, alef",
            bytes.concat(_utf8(0x0644), _repeat(hex"f09684a7", 62), _utf8(ZWNJ), _utf8(ALEF))
        );
        if (lam > dearest) dearest = lam;
        // THE DEAREST FOUND. Before the run a letter that is itself a composed form (U+0626 ARABIC LETTER YEH WITH
        // HAMZA ABOVE, Dual_Joining): the first mark after a composed letter starts one more segment check of the
        // normal form. After the joiner U+076B (Right_Joining), the dearest of the two-byte letters there by a few
        // hundred gas. Found by trying every joining letter of U+0600..U+07FF on each side of this run (386
        // words), 1,500 random words of this family, and the named shapes above; not proved to be the dearest.
        assertEq(_joiningClass(0x0626), 1);
        assertEq(_joiningClass(0x076b), 3);
        uint256 composed = _admittedWithin(
            "U+0626, U+16127 sixty-two times, U+200C, U+076B",
            bytes.concat(_utf8(0x0626), _repeat(hex"f09684a7", 62), _utf8(ZWNJ), _utf8(0x076b))
        );
        if (composed > dearest) dearest = composed;
        // two and three of the dear scalars by turns (U+16126, U+16127, U+16128: all in one row of the joining
        // table, so the kept row serves each), where the normal-form check admits the word
        _withinIfAdmitted(
            "beh, U+16126 and U+16127 by turns around one U+200C, beh",
            bytes.concat(
                _utf8(BEH),
                _repeat(hex"f09684a6f09684a7", 15),
                hex"f09684a6",
                _utf8(ZWNJ),
                _repeat(hex"f09684a7f09684a6", 15),
                hex"f09684a7",
                _utf8(BEH)
            )
        );
        _withinIfAdmitted(
            "beh, U+16126, U+16127 and U+16128 by turns around one U+200C, beh",
            bytes.concat(
                _utf8(BEH),
                _repeat(hex"f09684a6f09684a7f09684a8", 10),
                hex"f09684a6",
                _utf8(ZWNJ),
                _repeat(hex"f09684a8f09684a7f09684a6", 10),
                hex"f09684a7",
                _utf8(BEH)
            )
        );
        // a mark of another row between every two of them (U+0334, class 1): each scalar walked is asked of the
        // table anew, but the marks take the room of a third of the dear scalars
        _withinIfAdmitted(
            "beh, U+16127 and U+0334 by turns around one U+200C, beh",
            bytes.concat(
                _utf8(BEH),
                _repeat(hex"f09684a7ccb4", 20),
                hex"f09684a7",
                _utf8(ZWNJ),
                _repeat(hex"f09684a7ccb4", 20),
                hex"f09684a7",
                _utf8(BEH)
            )
        );
        // the same word with other letters on each side (2-byte letters, so that 62 of the dear scalars still fit):
        // every eighth Dual_Joining letter of U+0620..U+07EA before, every eighth Right_Joining or Dual_Joining
        // letter after
        bytes memory run = _repeat(hex"f09684a7", 62);
        uint256 tried;
        for (uint256 c = 0x620; c <= 0x7ea; ++c) {
            uint256 class = _joiningClass(c);
            if (class == 0 || class == 4 || tableProbe.refusedInWord(c) || ++tried % 8 != 0) {
                continue;
            }
            if (class == 1) {
                (uint256 code, uint256 gas) =
                    _grammar(bytes.concat(_utf8(c), run, _utf8(ZWNJ), _utf8(BEH)));
                assertTrue(code == 0 || code == 14, "a letter before");
                if (code == 0) {
                    assertLe(gas, GRAMMAR_GAS_CEILING, "a letter before");
                    if (gas > dearest) dearest = gas;
                }
            }
            if (class == 1 || class == 3) {
                (uint256 code, uint256 gas) =
                    _grammar(bytes.concat(_utf8(BEH), run, _utf8(ZWNJ), _utf8(c)));
                assertTrue(code == 0 || code == 14, "a letter after");
                if (code == 0) {
                    assertLe(gas, GRAMMAR_GAS_CEILING, "a letter after");
                    if (gas > dearest) dearest = gas;
                }
            }
        }
        emit log_named_uint("the dearest word of the context scan found, gas", dearest);
        // the figure docs/design/emoji-ids.md section 7 quotes; the ceiling is close above it
        emit log_named_uint("the word named the dearest found, gas", composed);
        assertGe(dearest * 102, GRAMMAR_GAS_CEILING * 100, "the ceiling is within 2 per cent of it");
    }

    /// As `_admittedWithin`, for a word the normal-form check may refuse (then it says so and costs nothing more).
    function _withinIfAdmitted(string memory what, bytes memory w) internal {
        assertEq(w.length, 255, what);
        (uint256 code, uint256 gas) = _grammar(w);
        emit log_named_uint(string.concat("the grammar on ", what, ", code"), code);
        emit log_named_uint(string.concat("the grammar on ", what, ", gas"), gas);
        assertTrue(code == 0 || code == 14, what);
        if (code == 0) assertLe(gas, GRAMMAR_GAS_CEILING, what);
    }

    /// What the context of the joiners costs in `w`: the grammar's gas on the word, less its gas on the same word
    /// with every U+200C replaced by a letter of the same length that joins nothing (DEVANAGARI LETTER KA).
    function _contextCost(bytes memory unit, bytes memory unitWithKa, uint256 times)
        internal
        view
        returns (uint256)
    {
        (uint256 code, uint256 withJoiners) =
            _grammar(bytes.concat(_utf8(BEH), _repeat(unit, times), _utf8(BEH)));
        assertEq(code, 0);
        (uint256 codeKa, uint256 without) =
            _grammar(bytes.concat(_utf8(BEH), _repeat(unitWithKa, times), _utf8(BEH)));
        assertEq(codeKa, 0);
        return withJoiners - without;
    }

    /// The scan is linear in the word's length: the runs of Transparent scalars around a U+200C are walked once
    /// each (back from the joiner after the run, forward from the joiner before it; a run with U+200C on both
    /// sides ends the scan with code 15). Each further fifteen marks on both sides of one U+200C adds no more to
    /// what the joiner costs than the fifteen before (within a tenth), and the same for each further six
    /// joiners in a word of many.
    function test_the_scan_is_linear_in_the_runs_it_walks() public {
        uint256[4] memory cost;
        for (uint256 k; k < 4; ++k) {
            uint256 marks = 15 * (k + 1); // 15, 30, 45, 60 on each side: 247 bytes at the most
            bytes memory run = _repeat(_utf8(FATHA), marks);
            cost[k] = _contextCost(
                bytes.concat(run, _utf8(ZWNJ), run), bytes.concat(run, _utf8(KA), run), 1
            );
            emit log_named_uint(
                string.concat(
                    "one U+200C with ", vm.toString(marks), " marks on each side, context gas"
                ),
                cost[k]
            );
        }
        uint256 step = cost[1] - cost[0];
        assertGt(step, 0);
        assertLe(cost[2] - cost[1], step * 11 / 10, "the third fifteen cost more than the second");
        assertLe(cost[3] - cost[2], step * 11 / 10, "the fourth fifteen cost more than the second");
        // many joiners: 6, 12, 18, 24 times (beh, mark, U+200C, mark), 220 bytes at the most
        bytes memory unit = bytes.concat(_utf8(BEH), _utf8(FATHA), _utf8(ZWNJ), _utf8(FATHA));
        bytes memory unitKa = bytes.concat(_utf8(BEH), _utf8(FATHA), _utf8(KA), _utf8(FATHA));
        for (uint256 k; k < 4; ++k) {
            cost[k] = _contextCost(unit, unitKa, 6 * (k + 1));
            emit log_named_uint(
                string.concat(
                    vm.toString(6 * (k + 1)), " U+200C with a mark on each side, context gas"
                ),
                cost[k]
            );
        }
        step = cost[1] - cost[0];
        assertGt(step, 0);
        assertLe(cost[2] - cost[1], step * 11 / 10);
        assertLe(cost[3] - cost[2], step * 11 / 10);
    }

    /// A 255-byte word of the dear kinds of the context scan and of the normal-form check together, chosen by
    /// `seed`. Every joiner has its context inside its own piece, so the scan refuses none of them.
    function _dearWord(uint256 seed) internal pure returns (bytes memory w) {
        bytes[10] memory units = [
            bytes(hex"f09684a7"), // U+16127: the dearest scalar of the normal-form check, and Transparent
            bytes(hex"f09684a7"),
            bytes(hex"f09684a7"),
            bytes(hex"d8a8f09684a7e2808cf09684a7d8a8"), // beh, U+16127, U+200C, U+16127, beh
            bytes(hex"d8a8e2808cd8a8"), // beh, U+200C, beh
            bytes(hex"d8a8f09684a7f09684a7e2808cd8a8"), // beh, U+16127 twice, U+200C, beh
            bytes(hex"d8a8e2808cf09684a7f09684a7d8a8"), // beh, U+200C, U+16127 twice, beh
            bytes(hex"d98e"), // fatha
            bytes(hex"f09f91a9e2808df09f91a9"), // woman, U+200D, woman
            bytes(hex"e0a495e0a58de2808de0a495") // ka, virama, U+200D, ka
        ];
        while (true) {
            seed = uint256(keccak256(abi.encode(seed)));
            bytes memory u = units[seed % 10];
            if (w.length + u.length > 255) break;
            w = bytes.concat(w, u);
        }
        while (w.length < 255) {
            w = bytes.concat(w, "a");
        }
    }

    /// 96 words of those kinds, the same on every run: the scan refuses none (the normal-form check refuses some),
    /// those the grammar admits are within the ceiling, and most are admitted.
    function test_structured_joiner_words_are_within_the_ceiling() public {
        uint256 admitted;
        uint256 dearest;
        for (uint256 i; i < 96; ++i) {
            bytes memory w = _dearWord(i);
            (uint256 code, uint256 gas) = _grammar(w);
            assertTrue(code == 0 || code == 14, "refused only by the normal form");
            if (code != 0) continue;
            ++admitted;
            if (gas > dearest) dearest = gas;
            if (gas > GRAMMAR_GAS_CEILING) {
                revert(
                    string.concat("an admitted word costs more than the ceiling: ", vm.toString(w))
                );
            }
        }
        emit log_named_uint("structured joiner words admitted, of 96", admitted);
        emit log_named_uint("the dearest of them, gas", dearest);
        assertGe(admitted, 48);
    }

    function testFuzz_no_admitted_joiner_word_passes_the_ceiling(uint256 seed) public view {
        bytes memory w = _dearWord(seed);
        (uint256 code, uint256 gas) = _grammar(w);
        assertTrue(code == 0 || code == 14, "refused only by the normal form");
        if (code == 0 && gas > GRAMMAR_GAS_CEILING) {
            revert(string.concat("an admitted word costs more than the ceiling: ", vm.toString(w)));
        }
    }

    /// The figures of docs/design/emoji-ids.md §7: the grammar (one call of `wordRefusal` through the probe, as
    /// `vm.lastFrameGas` reports it) and the rule's `accept`, on the words the note names, each beside an ASCII word
    /// of the same length. Each figure is for the word as the first of its transaction that needs the table
    /// (`test_the_table_account_is_read_cold_once_a_transaction`).
    function test_log_the_cost_of_the_named_words() public {
        _log("ascii 1 B", "a");
        _log("ascii 12 B", _repeat("a", 12));
        _log("ascii 255 B", _repeat("a", 255));
        _log("cjk 240 B", _repeat(hex"e69db1", 80));
        _log("emoji 240 B", _repeat(hex"f09f9a97", 60));
        _log("latin-1 240 B", _repeat(hex"c3a9", 120));
        _log("arabic 254 B", _repeat(hex"d8a8", 127));
        _log("woman laptop, no joiner", hex"f09f91a9f09f92bb");
        _log("woman U+200D laptop", _s([uint24(WOMAN), uint24(ZWJ), uint24(LAPTOP), 0, 0, 0, 0, 0]));
        _log("family of four, no joiners", hex"f09f91a8f09f91a9f09f91a7f09f91a6");
        _log("family of four", _family());
        _log(
            "family with skin tones, no joiners",
            hex"f09f91a8f09f8fbbf09f91a9f09f8fbdf09f91a7f09f8fbf"
        );
        _log("family with skin tones", _familyWithSkinTones());
        // man, woman, girl and boy, each with a skin tone: four people, three joiners
        _log(
            "family of four with skin tones, no joiners",
            hex"f09f91a8f09f8fbbf09f91a9f09f8fbdf09f91a7f09f8fbff09f91a6f09f8fbb"
        );
        _log(
            "family of four with skin tones",
            bytes.concat(_familyWithSkinTones(), _utf8(ZWJ), _utf8(BOY), _utf8(0x1f3fb))
        );
        _log("the black flag", _utf8(FLAG));
        _log("flag of England", _flag("gbeng"));
        _log("flag of Scotland", _flag("gbsct"));
        _log("flag of Wales", _flag("gbwls"));
        _log("white flag rainbow, no joiner", hex"f09f8fb3f09f8c88");
        _log("rainbow flag", _s([uint24(0x1f3f3), uint24(ZWJ), 0x1f308, 0, 0, 0, 0, 0]));
        _log("Persian, no joiner", hex"d985db8cd8aed988d8a7d987d985");
        _log("Persian with U+200C", _persian());
        _log("ka virama ssa", hex"e0a495e0a58de0a4b7");
        _log(
            "ka virama U+200D ssa",
            _s([uint24(KA), uint24(VIRAMA), uint24(ZWJ), uint24(SSA), 0, 0, 0, 0])
        );
        _log("keycap one", bytes.concat("1", _utf8(0x20e3)));
        uint8[13] memory lengths = [4, 8, 9, 11, 14, 16, 17, 24, 25, 28, 30, 32, 41];
        for (uint256 i; i < lengths.length; ++i) {
            _log(string.concat("ascii ", vm.toString(lengths[i]), " B"), _repeat("a", lengths[i]));
        }
    }

    function _log(string memory what, bytes memory w) internal {
        assertGt(w.length, 0);
        (uint256 code, uint256 gas) = _grammar(w);
        assertEq(code, 0, what);
        rule.accept(_ctx(), w, new bytes32[](0), new RefHeader[](0));
        uint256 viaRule = vm.lastFrameGas().gasTotalUsed;
        emit log_named_uint(
            string.concat("COST ", what, " [", vm.toString(w.length), " B] grammar gas"), gas
        );
        emit log_named_uint(string.concat("COST ", what, " accept gas"), viaRule);
    }

    /// What deploying the rule costs: one creation frame, which holds the rule's code deposit, the table's creation
    /// and the table's code deposit (the transaction's own 21,000 and its calldata are not in the figure).
    function test_log_the_deploy_gas() public {
        Creator creator = new Creator();
        address r = creator.create(type(TopicWordRule).creationCode);
        uint256 gas = vm.lastFrameGas().gasTotalUsed;
        emit log_named_uint("TopicWordRule creation gas (with its table)", gas);
        emit log_named_uint("TopicWordRule runtime bytes", r.code.length);
        emit log_named_uint("context table bytes", vm.computeCreateAddress(r, 1).code.length);
        emit log_named_uint("creation code bytes", type(TopicWordRule).creationCode.length);
    }
}
