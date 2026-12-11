// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {AcceptContext, IAcceptor, RefHeader} from "../../src/interfaces/IAcceptor.sol";
import {CodeScan} from "../../src/lib/CodeScan.sol";
import {E_FILES_CONTEXT} from "../../src/profiles/FilesProfile.sol";
import {FilesName} from "../../src/profiles/FilesNameRule.sol";
import {TopicProfile, E_TOPIC_REFUSED} from "../../src/profiles/TopicProfile.sol";
import {TopicTables} from "../../src/profiles/TopicTables.sol";
import {TopicWordRule} from "../../src/profiles/TopicWordRule.sol";
import {TopicRule} from "../../src/profiles/TopicRule.sol";
import {TextRule} from "../../src/profiles/TextRule.sol";
import {EfsTopics} from "../../src/lib/EfsTopics.sol";

/// The word grammar over calldata, so the tests (and the vectors suite) can call it directly. Like the rule, it
/// creates a context table in its constructor (its first creation) and names itself as the table's creator. It
/// holds the word grammar and nothing else: with the text grammar beside it, it was larger than a contract may be
/// (EIP-170), which `forge build --sizes` refuses for a test contract as for any other.
contract TopicProbe {
    constructor() {
        TopicProfile.createContextTable();
    }

    function wordRefusal(bytes calldata w) external view returns (uint256) {
        return TopicProfile.wordRefusal(w, address(this));
    }
}

/// The text grammar, the two refused tables and the name grammar over calldata.
contract TopicTablesProbe {
    function textRefusal(bytes calldata x) external pure returns (uint256) {
        return TopicProfile.textRefusal(x);
    }

    function refusedInWord(uint256 s) external pure returns (bool) {
        return TopicProfile.refusedInWord(s);
    }

    function refusedInText(uint256 s) external pure returns (bool) {
        return TopicProfile.refusedInText(s);
    }

    function wordTable() external pure returns (bytes memory) {
        return TopicTables.REFUSED_WORD;
    }

    function textTable() external pure returns (bytes memory) {
        return TopicTables.REFUSED_TEXT;
    }

    function nameValid(bytes calldata d) external pure returns (bool) {
        return FilesName.valid(d);
    }
}

/// @notice `TopicProfile.wordRefusal` and `textRefusal` (every code, boundaries, the refused table) and the three rules
///         called directly with this contract as the ledger. The full vector list is `TopicVectors.t.sol`.
contract TopicRulesTest is Test {
    bytes32 internal constant WORD_TYPE = keccak256("test/topic-word");
    bytes32 internal constant TOPIC_TYPE = keccak256("test/topic");
    bytes32 internal constant TEXT_TYPE = keccak256("test/text");

    TopicProbe internal probe;
    TopicTablesProbe internal tableProbe;
    TopicWordRule internal wordRule;
    TopicRule internal topicRule;
    TextRule internal textRule;

    function setUp() public {
        probe = new TopicProbe();
        tableProbe = new TopicTablesProbe();
        wordRule = new TopicWordRule();
        topicRule = new TopicRule(WORD_TYPE);
        textRule = new TextRule();
    }

    function _code(bytes memory w) internal view returns (uint256) {
        return probe.wordRefusal(w);
    }

    function _text(bytes memory x) internal view returns (uint256) {
        return tableProbe.textRefusal(x);
    }

    function _repeat(bytes memory unit, uint256 n) internal pure returns (bytes memory out) {
        for (uint256 i; i < n; ++i) {
            out = bytes.concat(out, unit);
        }
    }

    /// UTF-8 of scalar `s` (no validation).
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

    // ---- word: 1 length ------------------------------------------------------------------------------------

    function test_word_length() public view {
        assertEq(_code(""), 1);
        assertEq(_code("a"), 0);
        assertEq(_code(_repeat("a", 255)), 0);
        assertEq(_code(_repeat("a", 256)), 1);
        assertEq(_code(_repeat(hex"e69db1", 85)), 0); // 255 bytes of CJK
        assertEq(_code(bytes.concat(_repeat(hex"e69db1", 85), "a")), 1);
    }

    // ---- word: 2 UTF-8 --------------------------------------------------------------------------------------

    function test_word_utf8() public view {
        assertEq(_code(bytes("caf\xc3\xa9")), 0);
        assertEq(_code(hex"e69db1e4baac"), 0);
        assertEq(_code(hex"f09f9a97"), 0);
        assertEq(_code(_utf8(0x2a6df)), 0, "the last four-byte CJK character of extension B");
        assertEq(_code(_utf8(0x10fffd)), 7, "private use is refused, well formed or not");
        assertEq(_code(hex"c080"), 2, "overlong 2-byte");
        assertEq(_code(hex"c1bf"), 2, "overlong 2-byte");
        assertEq(_code(hex"e08080"), 2, "overlong 3-byte");
        assertEq(_code(hex"f0808080"), 2, "overlong 4-byte");
        assertEq(_code(hex"eda080"), 2, "surrogate D800");
        assertEq(_code(hex"edbfbf"), 2, "surrogate DFFF");
        assertEq(_code(hex"f4908080"), 2, "above 10FFFF");
        assertEq(_code(hex"f5808080"), 2, "lead F5");
        assertEq(_code(hex"e282"), 2, "truncated 3-byte");
        assertEq(_code(hex"61e2"), 2, "truncated at the end");
        assertEq(_code(hex"80"), 2, "stray continuation");
        assertEq(_code(hex"c3"), 2, "lone lead");
        assertEq(_code(hex"c341"), 2, "lead then ASCII");
    }

    // ---- word: 3 an ASCII byte outside the 39 ------------------------------------------------------------------

    /// The 39 ASCII characters a word admits: `a`-`z`, `0`-`9`, `-`, `_`, `.`.
    function _wordAscii(uint256 c) internal pure returns (bool) {
        return
            (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c == 0x2d || c == 0x5f
                || c == 0x2e;
    }

    function test_word_forbidden_ascii() public view {
        uint256 admitted;
        for (uint256 c; c < 0x80; ++c) {
            bool ok = _wordAscii(c);
            if (ok) ++admitted;
            // first: '-' is the shape refusal 9
            assertEq(
                _code(abi.encodePacked(bytes1(uint8(c)), "x")),
                ok ? (c == 0x2d ? 9 : 0) : 3,
                "first"
            );
            assertEq(_code(abi.encodePacked("x", bytes1(uint8(c)), "x")), ok ? 0 : 3, "inside");
            // last: '.' is the shape refusal 4
            assertEq(
                _code(abi.encodePacked("x", bytes1(uint8(c)))), ok ? (c == 0x2e ? 4 : 0) : 3, "last"
            );
        }
        assertEq(admitted, 39, "39 characters");
        assertEq(_code("~A"), 3, "a byte refusal comes before the shape refusals");
        assertEq(_code("A."), 3, "a byte refusal before a trailing dot");
        assertEq(_code("e\xcc\x81\x2f"), 3, "a / after a multi-byte scalar");
        assertEq(_code("a\\b"), 3, "a backslash reads as a path separator");
        assertEq(_code("\\"), 3, "only a backslash");
        assertEq(_code("c++"), 3, "c++ is not a word");
        assertEq(_code("c#"), 3, "c# is not a word");
        assertEq(_code("q&a"), 3, "& is not a word character");
        assertEq(_code("-a"), 9, "a leading - is refused");
        assertEq(_code("-"), 9, "only -");
        assertEq(_code("--x"), 9);
        assertEq(_code("-a."), 4, "the trailing dot first");
        assertEq(_code("a-"), 0);
        assertEq(_code("a-b"), 0);
        assertEq(_code("a--b"), 0);
        assertEq(_text("C:\\x"), 0, "a text admits a backslash");
    }

    // ---- word: 4, 6 whole-word shapes (5 is unused) --------------------------------------------------------------

    function test_word_shapes() public view {
        assertEq(_code("."), 4);
        assertEq(_code(".."), 4);
        assertEq(_code("..."), 4);
        assertEq(_code("a."), 4);
        assertEq(_code(".a"), 0);
        assertEq(_code("a.b"), 0);
        assertEq(_code("a..b"), 0);
        // a `~` is a byte refusal anywhere: code 5 (once "starts with ~") is never returned
        assertEq(_code("~"), 3);
        assertEq(_code("~efs"), 3);
        assertEq(_code("a~"), 3);
        assertEq(_code("a~b"), 3);
        bytes memory hex40 = "00112233445566778899aabbccddeeff00112233";
        assertEq(_code(bytes.concat("0x", hex40)), 6);
        assertEq(_code(bytes.concat("0x", _repeat("f", 39))), 0, "39 hex");
        assertEq(_code(bytes.concat("0x", _repeat("f", 41))), 0, "41 hex");
        assertEq(_code(bytes.concat("0x", _repeat("f", 39), "g")), 0, "a non-hex character");
        assertEq(_code(bytes.concat("0X", hex40)), 3, "uppercase X is a byte refusal");
        assertEq(_code(bytes.concat("0x", _repeat("f", 39), ".")), 4, "a trailing dot first");
        assertEq(_code("0x"), 0);
        assertEq(_code("0xsplits"), 0, "only 0x and 40 hex is refused");
    }

    // ---- word: which refusal is reported when a word earns two ------------------------------------------------

    /// The scan of the bytes runs first and to the end (2 malformed UTF-8, 3 an ASCII byte outside the 39, 7 a
    /// refused code point), then the normal form (14), then the shapes of the whole word (4 ends with `.`, 9 starts
    /// with `-`, 6 an address). So a word that is not NFC is reported as 14 before its shape, and after anything the
    /// scan refuses, wherever in the word that is.
    function test_word_refusal_order_around_the_normal_form() public view {
        // e U+0301: not NFC (the one spelling is U+00E9)
        assertEq(_code(hex"65cc81"), 14);
        // not NFC, then malformed UTF-8 after it: 2
        assertEq(_code(hex"65cc81c3"), 2, "a lone lead byte after");
        assertEq(_code(hex"65cc8180"), 2, "a stray continuation after");
        assertEq(_code(hex"65cc81eda080"), 2, "a surrogate after");
        // not NFC, then an ASCII byte outside the 39, or a refused code point: the scan's code
        assertEq(_code(hex"65cc8141"), 3, "a capital after");
        assertEq(_code(hex"65cc81e2808b"), 7, "U+200B after");
        // starts with `-` and is not NFC: 14, not 9
        assertEq(_code(hex"2d65cc81"), 14);
        assertEq(_code(hex"2dc3a9"), 9, "the same word in NFC is refused for its first character");
        // ends with `.` and is not NFC: 14, not 4
        assertEq(_code(hex"65cc812e"), 14);
        assertEq(_code(hex"c3a92e"), 4, "the same word in NFC is refused for its last character");
        // forty hex digits after 0x is an address (6) only when every byte is ASCII, so it never meets 14
        assertEq(_code(bytes.concat("0x", _repeat("f", 38), hex"65cc81")), 14);
    }

    function testFuzz_word_never_answers_5(bytes memory w) public view {
        uint256 code = probe.wordRefusal(w);
        assertTrue(code != 5 && code != 8, "5 is unused and 8 is the rule's");
    }

    // ---- word: 7 refused code points; the table -----------------------------------------------------------------

    function test_word_refused_classes() public view {
        uint256[11] memory refused = [
            uint256(0x85),
            0x61c,
            0x200b,
            0x202e,
            0x2066,
            0xfe0f,
            0xfeff,
            0xe0001,
            0xe0041,
            0xe0100,
            0x10ffff
        ];
        for (uint256 i; i < refused.length; ++i) {
            assertEq(_code(bytes.concat("a", _utf8(refused[i]))), 7);
        }
        // the joiners and the tag characters a flag holds (a tag digit, a small tag letter, the end tag) are
        // judged by where they stand, never by the table: after a Latin letter each is out of context (15;
        // `EmojiIds.t.sol` holds the contexts). A capital tag letter and the language tag stay the table's (above).
        uint256[5] memory contextual = [uint256(0x200c), 0x200d, 0xe0031, 0xe0061, 0xe007f];
        for (uint256 i; i < contextual.length; ++i) {
            assertEq(_code(bytes.concat("a", _utf8(contextual[i]), "b")), 15);
        }
        // letters, marks, numbers and emoji of any script are admitted, and so is a code point Unicode 18.0 does
        // not assign (U+0378, U+E1000)
        uint256[12] memory ok = [
            uint256(0xe9),
            0x43c,
            0x3b1,
            0x5e9,
            0x661,
            0x301,
            0x6771,
            0xac00,
            0x1f697,
            0xa9,
            0x378,
            0xe1000
        ];
        for (uint256 i; i < ok.length; ++i) {
            assertEq(_code(_utf8(ok[i])), 0);
        }
    }

    /// What the fold would change is refused, code point by code point: a capital of any cased script, a final
    /// sigma, a sharp s, a full-width or other compatibility form. A writer that does not fold cannot get past.
    function test_word_refuses_what_the_fold_changes() public view {
        uint256[12] memory folds = [
            uint256(0xc9),
            0x41c,
            0x391,
            0x531,
            0x10a0,
            0x3c2,
            0xdf,
            0x17f,
            0xff41,
            0xfb01,
            0xb2,
            0x2126
        ];
        for (uint256 i; i < folds.length; ++i) {
            assertEq(_code(_utf8(folds[i])), 7);
            assertEq(_code(bytes.concat("a", _utf8(folds[i]), "b")), 7);
            assertEq(_text(bytes.concat("a", _utf8(folds[i]), "b")), 0, "a text keeps it");
        }
    }

    /// Punctuation, symbols that are not emoji, and private use are refused in a word; a text keeps them.
    function test_word_refuses_punctuation_symbols_and_private_use() public view {
        uint256[8] memory refused =
            [uint256(0xa1), 0xac, 0x2030, 0x3001, 0x20ac, 0xe000, 0xf8ff, 0x10fffd];
        for (uint256 i; i < refused.length; ++i) {
            assertEq(_code(bytes.concat("a", _utf8(refused[i]))), 7);
            assertEq(_text(bytes.concat("a", _utf8(refused[i]))), 0);
        }
    }

    /// The three Topics rules are contracts of their own and each must fit one (EIP-170: 24,576 bytes of runtime
    /// code). A test run does not enforce that limit, so an oversize rule passes every other test here and fails
    /// only at `forge build --sizes` in CI and at the first real deployment (measured: a 25,152-byte word rule
    /// passed 37 tests and a node refused its creation). The word rule carries the Unicode tables and is the
    /// largest: 22,747 bytes before it judged joiners and a flag's tag characters by context, and 24,279 with that
    /// scan and a word table of 674 rows (297 to spare; it grows byte for byte with the word table; the pictograph
    /// and joining tables are the code of a second contract because they do not fit: `EmojiIds.t.sol`). (The Files
    /// rules are far smaller and are held by `forge build --sizes` alone.)
    function test_each_topics_rule_fits_one_contract() public {
        uint256 limit = 24_576;
        uint256 word = address(wordRule).code.length;
        emit log_named_uint("TopicWordRule runtime bytes", word);
        assertLe(word, limit, "TopicWordRule is over EIP-170");
        emit log_named_uint("  bytes to spare", limit - word);
        assertLe(address(topicRule).code.length, limit, "TopicRule is over EIP-170");
        assertLe(address(textRule).code.length, limit, "TextRule is over EIP-170");
    }

    /// `EfsTopics.hexWord`: an id as a word, "0x" and 64 lowercase hex digits. The word rule admits it; the same
    /// id in capitals is refused, and so is the 42-byte form (an address is not a word). The vector is the SDK's
    /// (sdk-v2 `packages/solidity/test/FileThread.t.sol`): a file's comment thread is the path `talk/<hexWord>`.
    function test_hex_word_is_a_word_and_spells_an_id_one_way() public view {
        bytes32 id = 0xadb6eaa0e491939e365e25da8ecb4b5306dc9e8d6e12e7332241de1f1c035df1;
        bytes memory w = EfsTopics.hexWord(id);
        assertEq(w, bytes("0xadb6eaa0e491939e365e25da8ecb4b5306dc9e8d6e12e7332241de1f1c035df1"));
        assertEq(w.length, 66);
        assertEq(_code(w), 0, "the hex word is admitted");
        assertEq(
            EfsTopics.hexWord(bytes32(0)),
            bytes("0x0000000000000000000000000000000000000000000000000000000000000000")
        );
        assertEq(
            EfsTopics.hexWord(bytes32(type(uint256).max)),
            bytes("0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff")
        );
        assertTrue(
            _code(bytes("0xADB6EAA0E491939E365E25DA8ECB4B5306DC9E8D6E12E7332241DE1F1C035DF1")) != 0,
            "capitals are no word"
        );
        assertTrue(
            _code(bytes("0xadb6eaa0e491939e365e25da8ecb4b5306dc9e8d")) != 0, "an address is no word"
        );
        // the thread's id is the path of the two words
        EfsTopics.Types memory t = EfsTopics.Types(
            keccak256("word type"), keccak256("topic type"), keccak256("text type")
        );
        bytes[] memory words = new bytes[](2);
        words[0] = bytes("talk");
        words[1] = w;
        assertEq(
            EfsTopics.pathId(t, words),
            EfsTopics.childId(
                t.topic, EfsTopics.wordPageId(t.word, "talk"), EfsTopics.wordPageId(t.word, w)
            )
        );
    }

    /// Not all of it: 93 punctuation marks and symbols are left out of the table (`tools/unicode/left-to-sdk.json`),
    /// because some language writes words with them. The chain admits them anywhere in a word, the SDK writes
    /// them, a reader shows the word; no rule about the characters around them is built anywhere
    /// (docs/DESIGN.md §12.5).
    function test_word_admits_the_93_punctuation_marks_and_symbols() public view {
        assertEq(_code(hex"6cc2b76c"), 0, "l, middle dot, l: the Catalan context");
        assertEq(
            _code(hex"73c2b763"),
            0,
            "s, middle dot, c: no language's context, and a word all the same"
        );
        assertEq(_code(hex"c2b7c2b7c2b7"), 0, "three middle dots and nothing else");
        assertEq(_code(hex"c2b7"), 0, "a middle dot alone");
        uint256[9] memory left =
            [uint256(0xb7), 0x5f3, 0x5f4, 0xf0b, 0x2027, 0x22c5, 0x30fb, 0x9f2, 0x1390];
        for (uint256 i; i < left.length; ++i) {
            assertEq(_code(_utf8(left[i])), 0);
            assertEq(_code(bytes.concat("a", _utf8(left[i]), "a")), 0);
        }
    }

    /// Each table is sorted and disjoint from U+0080 up; a word refuses both ends of every row of the word table
    /// (code 7); a text refuses both ends of every row of the text table (22 in the C1 block, else 23). A step row
    /// of the word table (the top bit of its `lo`) refuses every second scalar of its span and admits the others.
    function test_table_shape_and_verdicts() public view {
        _shape(tableProbe.wordTable(), true);
        _shape(tableProbe.textTable(), false);
        // the C1 block, U+2028..U+2029, U+FDD0..U+FDEF and the last two code points of each of the 17 planes (it was
        // 42 rows while a text refused bidi controls, format characters, U+FFFC and U+FFFD)
        assertEq(tableProbe.textTable().length, 20 * 6);
    }

    function _shape(bytes memory t, bool word) internal view {
        assertEq(t.length % 6, 0);
        uint256 prevHi;
        for (uint256 i; i < t.length; i += 6) {
            uint256 lo = uint24(bytes3(abi.encodePacked(t[i], t[i + 1], t[i + 2])));
            uint256 hi = uint24(bytes3(abi.encodePacked(t[i + 3], t[i + 4], t[i + 5])));
            bool step = lo & 0x800000 != 0;
            lo &= 0x7fffff;
            assertTrue(word || !step, "only the word table has step rows");
            if (step) {
                assertGe(hi, lo + 2);
                assertEq((hi - lo) % 2, 0);
                for (uint256 s = lo; s < hi; s += 2) {
                    assertTrue(tableProbe.refusedInWord(s));
                    assertFalse(tableProbe.refusedInWord(s + 1), "between two of a step row");
                }
            }
            assertLe(lo, hi);
            if (i != 0) {
                assertGt(lo, prevHi + 1, "sorted, disjoint, and adjacent ranges are merged");
            }
            prevHi = hi;
            assertGe(lo, 0x80, "ASCII is the byte rules' business");
            assertLe(hi, 0x10ffff);
            for (uint256 k; k < 2; ++k) {
                uint256 s = k == 0 ? lo : hi;
                assertTrue(word ? tableProbe.refusedInWord(s) : tableProbe.refusedInText(s));
                if (s >= 0xd800 && s <= 0xdfff) continue;
                if (word) assertEq(_code(_utf8(s)), 7);
                else assertEq(_text(_utf8(s)), s <= 0x9f ? 22 : 23);
            }
            if (lo > 0x80) {
                assertFalse(
                    word ? tableProbe.refusedInWord(lo - 1) : tableProbe.refusedInText(lo - 1)
                );
            }
            if (hi < 0x10ffff) {
                assertFalse(
                    word ? tableProbe.refusedInWord(hi + 1) : tableProbe.refusedInText(hi + 1)
                );
            }
        }
    }

    /// Everything a text refuses, a word refuses: the text table lies inside the word table.
    function test_the_text_table_is_inside_the_word_table() public view {
        bytes memory t = tableProbe.textTable();
        for (uint256 i; i < t.length; i += 6) {
            uint256 lo = uint24(bytes3(abi.encodePacked(t[i], t[i + 1], t[i + 2])));
            uint256 hi = uint24(bytes3(abi.encodePacked(t[i + 3], t[i + 4], t[i + 5])));
            uint256 step = (hi - lo) / 64 + 1;
            for (uint256 s = lo; s <= hi; s += step) {
                assertTrue(tableProbe.refusedInWord(s));
            }
            assertTrue(tableProbe.refusedInWord(hi));
        }
    }

    // ---- whitespace: none at all in a word; every kind in a text but the C1 control NEL -------------------------

    /// `tesla` followed by U+00A0 NO-BREAK SPACE looks like `tesla`: refused (code 7).
    function test_word_with_a_no_break_space_is_refused() public view {
        assertEq(_code("tesla"), 0);
        assertEq(_code(bytes.concat("tesla", _utf8(0xa0))), 7);
        assertEq(_code(bytes.concat(_utf8(0xa0), "tesla")), 7);
        assertEq(_code(bytes.concat("tes", _utf8(0xa0), "la")), 7);
    }

    function _whitespaceWord(uint256 s) internal view {
        assertTrue(tableProbe.refusedInWord(s));
        assertFalse(tableProbe.refusedInText(s));
        assertEq(_code(_utf8(s)), 7, "alone");
        assertEq(_code(bytes.concat("a", _utf8(s), "b")), 7, "inside");
        assertEq(_text(bytes.concat("a", _utf8(s), "b")), 0, "a text admits it");
    }

    function test_whitespace_u00a0() public view {
        _whitespaceWord(0xa0);
    }

    function test_whitespace_u1680() public view {
        _whitespaceWord(0x1680);
    }

    function test_whitespace_u2000_first_of_range() public view {
        _whitespaceWord(0x2000);
    }

    function test_whitespace_u200a_last_of_range() public view {
        _whitespaceWord(0x200a);
        for (uint256 s = 0x2001; s < 0x200a; ++s) {
            _whitespaceWord(s);
        }
        assertFalse(tableProbe.refusedInWord(0x1fff), "U+1FFF is not assigned: admitted");
        // U+200B ZERO WIDTH SPACE was refused in a text until 2026-12-10 (an invisible character); RFC 9839 keeps
        // it, and no standard forbids storing it. A word still refuses it
        assertFalse(tableProbe.refusedInText(0x200b), "U+200B is admitted in a text");
        assertTrue(tableProbe.refusedInWord(0x200b), "U+200B is refused in a word");
    }

    function test_whitespace_u202f() public view {
        _whitespaceWord(0x202f);
    }

    function test_whitespace_u205f() public view {
        _whitespaceWord(0x205f);
    }

    function test_whitespace_u3000() public view {
        _whitespaceWord(0x3000);
    }

    /// The three White_Space members above ASCII a text refuses: U+0085 NEXT LINE, a C1 control (22), and the two
    /// line breaks U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR (23): a short text is one line, by the
    /// owner's ruling. The code points beside the two are admitted. A word refuses all three (7).
    function test_whitespace_a_text_refuses() public view {
        assertTrue(tableProbe.refusedInText(0x85));
        assertTrue(tableProbe.refusedInText(0x2028));
        assertTrue(tableProbe.refusedInText(0x2029));
        assertFalse(tableProbe.refusedInText(0x2027) || tableProbe.refusedInText(0x202a));
        assertEq(_code(bytes.concat("a", _utf8(0x85), "b")), 7);
        assertEq(_code(bytes.concat("a", _utf8(0x2028), "b")), 7);
        assertEq(_code(bytes.concat("a", _utf8(0x2029), "b")), 7);
        assertEq(_text(bytes.concat("a", _utf8(0x85), "b")), 22);
        assertEq(_text(bytes.concat("a", _utf8(0x2028), "b")), 23);
        assertEq(_text(bytes.concat("a", _utf8(0x2029), "b")), 23);
        assertEq(_text(_utf8(0x2028)), 23, "alone");
        assertEq(_text(bytes.concat(_utf8(0x2029), "a")), 23, "first");
        assertEq(_text(bytes.concat("a", _utf8(0x2029))), 23, "last");
        assertEq(_text(bytes.concat("a", _utf8(0x2027), "b")), 0, "U+2027");
        assertEq(_text(bytes.concat("a", _utf8(0x202a), "b")), 0, "U+202A");
    }

    /// ASCII White_Space (U+0009-000D, U+0020) is the byte rule's: code 3 in a word. A text admits U+0020 and,
    /// since 2026-12-10, a tab (the one control a text holds); it refuses LF, VT, FF and CR (22).
    function test_ascii_whitespace() public view {
        uint8[6] memory ws = [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20];
        for (uint256 i; i < ws.length; ++i) {
            bytes memory w = abi.encodePacked("a", bytes1(ws[i]), "b");
            assertEq(_code(w), 3, "word");
            assertEq(_text(w), ws[i] == 0x09 || ws[i] == 0x20 ? 0 : 22, "text");
        }
    }

    /// Every ASCII byte in a text, alone, first, inside and last: 0x20 to 0x7e and a tab are admitted; the other C0
    /// controls (LF and CR among them: a text is one line) and DEL are code 22.
    function test_text_every_ascii_byte() public view {
        for (uint256 c; c < 0x80; ++c) {
            bool ok = (c >= 0x20 && c != 0x7f) || c == 0x09;
            uint256 want = ok ? 0 : 22;
            bytes1 b = bytes1(uint8(c));
            assertEq(_text(abi.encodePacked(b)), want, "alone");
            assertEq(_text(abi.encodePacked(b, "a")), want, "first");
            assertEq(_text(abi.encodePacked("a", b, "b")), want, "inside");
            assertEq(_text(abi.encodePacked("a", b)), want, "last");
        }
        assertEq(_text("line one\nline two"), 22, "LF");
        assertEq(_text("line one\rline two"), 22, "CR");
        assertEq(_text("line one\r\nline two"), 22, "CR LF");
        assertEq(_text("a\tb"), 0, "tab");
        assertEq(_text("\t"), 0, "nothing but a tab");
        assertEq(_text("\t\n"), 22, "a tab, then LF");
    }

    /// Every Unicode `White_Space` code point is refused in a word (PropList.txt, 25 code points).
    function test_every_white_space_is_refused_in_a_word() public view {
        uint24[25] memory ws = [
            uint24(0x09),
            0x0a,
            0x0b,
            0x0c,
            0x0d,
            0x20,
            0x85,
            0xa0,
            0x1680,
            0x2000,
            0x2001,
            0x2002,
            0x2003,
            0x2004,
            0x2005,
            0x2006,
            0x2007,
            0x2008,
            0x2009,
            0x200a,
            0x2028,
            0x2029,
            0x202f,
            0x205f,
            0x3000
        ];
        for (uint256 i; i < ws.length; ++i) {
            uint256 code = _code(bytes.concat("a", _utf8(ws[i]), "b"));
            assertEq(code, ws[i] < 0x80 ? 3 : 7);
        }
    }

    // ---- noncharacters in a text ----------------------------------------------------------------------------

    /// The 66 noncharacters are refused in a text with code 23: Unicode guarantees they will never be characters,
    /// and RFC 9839 leaves them out.
    function test_text_refuses_noncharacters() public view {
        uint24[8] memory nc =
            [uint24(0xfdd0), 0xfdef, 0xfffe, 0xffff, 0x1fffe, 0x1ffff, 0x10fffe, 0x10ffff];
        for (uint256 i; i < nc.length; ++i) {
            assertTrue(tableProbe.refusedInText(nc[i]));
            assertEq(_text(_utf8(nc[i])), 23);
            assertEq(_text(bytes.concat("label ", _utf8(nc[i]))), 23);
        }
        // all 66: U+FDD0..U+FDEF and the last two code points of each of the 17 planes
        uint256 count;
        for (uint256 s = 0xfdd0; s <= 0xfdef; ++s) {
            assertEq(_text(_utf8(s)), 23);
            ++count;
        }
        for (uint256 plane; plane < 17; ++plane) {
            assertEq(_text(_utf8((plane << 16) | 0xfffe)), 23);
            assertEq(_text(_utf8((plane << 16) | 0xffff)), 23);
            count += 2;
        }
        assertEq(count, 66);
        assertEq(_text(_utf8(0xfdcf)), 0, "the scalar before U+FDD0");
        assertEq(_text(_utf8(0xfdf0)), 0, "the scalar after U+FDEF");
        assertEq(_text(_utf8(0x10fffd)), 0, "U+10FFFD");
        // U+FFFC OBJECT REPLACEMENT CHARACTER and U+FFFD REPLACEMENT CHARACTER were refused with the noncharacters
        // until 2026-12-10. They are assigned characters, and no standard forbids storing them: admitted
        assertFalse(tableProbe.refusedInText(0xfffc) || tableProbe.refusedInText(0xfffd));
        assertEq(_text(_utf8(0xfffc)), 0, "U+FFFC");
        assertEq(_text(_utf8(0xfffd)), 0, "U+FFFD");
        assertEq(_text(bytes.concat("label ", _utf8(0xfffd))), 0, "U+FFFD in a label");
    }

    /// What a text refused until 2026-12-10 for no technical reason and now admits, each alone and inside: the bidi
    /// controls, the format and other default-ignorable code points (soft hyphen, the Arabic number signs, zero
    /// width space, word joiner, the invisible operators, the Hangul fillers, the Mongolian vowel separator, BOM,
    /// the interlinear annotation characters, the shorthand and musical format controls, the tag characters), and
    /// U+FFFC and U+FFFD. A word still refuses each one (7). (U+2028 and U+2029 stay refused: they are line breaks.)
    function test_text_admits_what_it_once_refused() public view {
        uint24[45] memory once = [
            uint24(0x061c),
            0x200e,
            0x200f,
            0x202a,
            0x202b,
            0x202c,
            0x202d,
            0x202e,
            0x2066,
            0x2067,
            0x2068,
            0x2069,
            0x00ad,
            0x0600,
            0x0605,
            0x06dd,
            0x070f,
            0x0890,
            0x08e2,
            0x115f,
            0x1160,
            0x17b4,
            0x17b5,
            0x180e,
            0x200b,
            0x2060,
            0x2064,
            0x2065,
            0x206a,
            0x206f,
            0x3164,
            0xfeff,
            0xffa0,
            0xfff0,
            0xfff9,
            0xfffb,
            0xfffc,
            0xfffd,
            0x110bd,
            0x13430,
            0x1bca0,
            0x1d173,
            0xe0001,
            0xe0067,
            0xe0fff
        ];
        for (uint256 i; i < once.length; ++i) {
            bytes memory c = _utf8(once[i]);
            string memory at = vm.toString(uint256(once[i]));
            assertFalse(tableProbe.refusedInText(once[i]), at);
            assertEq(_text(c), 0, string.concat("alone ", at));
            assertEq(_text(bytes.concat("a", c, "b")), 0, string.concat("inside ", at));
            // a word refuses each: a small tag letter by its context (15), the others by the word table (7)
            assertEq(
                _code(bytes.concat("a", c, "b")),
                once[i] == 0xe0067 ? 15 : 7,
                string.concat("a word refuses ", at)
            );
        }
    }

    /// Every non-ASCII scalar `files-name/3` refuses, a word refuses too ("at least as strictly as names").
    function testFuzz_word_at_least_as_strict_as_names(uint24 raw) public view {
        uint256 s = uint256(raw) % 0x110000;
        vm.assume(s >= 0x80 && (s < 0xd800 || s > 0xdfff));
        bytes memory u = _utf8(s);
        if (!tableProbe.nameValid(bytes.concat("a", u, "a"))) {
            // a joiner or a tag character of a flag between letters is refused by its context, the rest by the
            // word table
            bool contextual = s == 0x200c || s == 0x200d || (s >= 0xe0030 && s <= 0xe0039)
                || (s >= 0xe0061 && s <= 0xe007a) || s == 0xe007f;
            assertEq(_code(bytes.concat("a", u, "a")), contextual ? 15 : 7);
        }
    }

    // ---- text -----------------------------------------------------------------------------------------------

    function test_text() public view {
        assertEq(_text("AC/DC"), 0);
        assertEq(_text("The quick brown fox."), 0);
        assertEq(_text(" "), 0);
        assertEq(_text(_repeat("x", 255)), 0);
        assertEq(_text(bytes.concat(_utf8(0x1f468), _utf8(0x200d), _utf8(0x1f469))), 0, "ZWJ");
        assertEq(_text(bytes.concat(_utf8(0x2764), _utf8(0xfe0f))), 0, "VS16");
        assertEq(_text(""), 20);
        assertEq(_text(_repeat("x", 256)), 20);
        assertEq(_text(hex"c0af"), 21);
        assertEq(_text(hex"eda080"), 21);
        // a line break: a short text is one line (the owner's ruling). A tab is the one control a text holds
        assertEq(_text("a\nb"), 22);
        assertEq(_text("a\tb"), 0);
        assertEq(_text(hex"610b62"), 22, "U+000B");
        assertEq(_text(hex"7f"), 22);
        assertEq(_text(bytes.concat("a", _utf8(0x85))), 22);
        // a bidi override and a zero width space were code 23 until 2026-12-10: no standard forbids storing them
        assertEq(_text(bytes.concat("a", _utf8(0x202e), "b")), 0);
        assertEq(_text(_utf8(0x200b)), 0);
        assertEq(_text(_utf8(0xfffe)), 23);
        assertEq(_text(hex"0bc0"), 22, "the first refusal in scan order");
        assertEq(_text(hex"09c0"), 21, "a tab is admitted, then a malformed byte");
        assertEq(_text(hex"0ac0"), 22, "LF, the first refusal in scan order");
        assertEq(_text(bytes.concat(_utf8(0x2028), hex"00")), 23, "the first refusal in scan order");
        assertEq(_text(bytes.concat(_utf8(0xfffe), hex"00")), 23, "the first refusal in scan order");
    }

    // ---- the rules, called directly ------------------------------------------------------------------------

    function _ctx(bytes32 typeId) internal view returns (AcceptContext memory c) {
        c.typeId = typeId;
        c.ledger = address(this);
    }

    function test_word_rule() public {
        assertEq(
            wordRule.accept(_ctx(WORD_TYPE), "tesla", new bytes32[](0), new RefHeader[](0)),
            IAcceptor.accept.selector
        );
        bytes[7] memory bad = [
            bytes(""),
            bytes(hex"c080"),
            bytes("Tesla"),
            bytes("inc."),
            bytes("~x"), // code 3 again: code 5 is unused
            bytes.concat("0x", _repeat("a", 40)),
            bytes.concat("a", _utf8(0x200d))
        ];
        // a word with a trailing no-break space, through the rule
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(7)));
        wordRule.accept(
            _ctx(WORD_TYPE),
            bytes.concat("tesla", _utf8(0xa0)),
            new bytes32[](0),
            new RefHeader[](0)
        );
        uint8[7] memory codes = [1, 2, 3, 4, 3, 6, 15];
        // a leading `-` through the rule: 9 (8 is the rule's own refs refusal)
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(9)));
        wordRule.accept(_ctx(WORD_TYPE), "-x", new bytes32[](0), new RefHeader[](0));
        for (uint256 i; i < 7; ++i) {
            vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, codes[i]));
            wordRule.accept(_ctx(WORD_TYPE), bad[i], new bytes32[](0), new RefHeader[](0));
        }
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(8)));
        wordRule.accept(_ctx(WORD_TYPE), "a", new bytes32[](1), new RefHeader[](1));
    }

    function test_text_rule() public {
        assertEq(
            textRule.accept(_ctx(TEXT_TYPE), "AC/DC", new bytes32[](0), new RefHeader[](0)),
            IAcceptor.accept.selector
        );
        // code 22 was a tab and code 23 a bidi isolate until 2026-12-10; both are admitted now, so each code has
        // another witness: a vertical tab and a noncharacter (and, below, the line breaks)
        bytes[4] memory bad =
            [bytes(""), bytes(hex"c080"), bytes(hex"610b62"), bytes.concat("a", _utf8(0xfdd0))];
        for (uint256 i; i < 4; ++i) {
            vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(20 + i)));
            textRule.accept(_ctx(TEXT_TYPE), bad[i], new bytes32[](0), new RefHeader[](0));
        }
        // what a label may hold: a no-break space, a tab, a bidi override, a bidi isolate, the replacement
        // character (the last four refused until 2026-12-10)
        assertEq(
            textRule.accept(
                _ctx(TEXT_TYPE),
                bytes.concat("Tesla", _utf8(0xa0), "Inc."),
                new bytes32[](0),
                new RefHeader[](0)
            ),
            IAcceptor.accept.selector
        );
        bytes[4] memory kept = [
            bytes("a\tb"),
            bytes.concat("a", _utf8(0x202e), "b"),
            bytes.concat("a", _utf8(0x2066)),
            _utf8(0xfffd)
        ];
        for (uint256 i; i < kept.length; ++i) {
            assertEq(
                textRule.accept(_ctx(TEXT_TYPE), kept[i], new bytes32[](0), new RefHeader[](0)),
                IAcceptor.accept.selector
            );
        }
        // what it may not: a line break, through the rule (LF, CR LF: 22; U+2028, U+2029: 23)
        bytes[4] memory breaks = [
            bytes("a\nb"),
            bytes("a\r\nb"),
            bytes.concat("a", _utf8(0x2028), "b"),
            bytes.concat("a", _utf8(0x2029), "b")
        ];
        for (uint256 i; i < breaks.length; ++i) {
            vm.expectRevert(
                abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(i < 2 ? 22 : 23))
            );
            textRule.accept(_ctx(TEXT_TYPE), breaks[i], new bytes32[](0), new RefHeader[](0));
        }
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(23)));
        textRule.accept(_ctx(TEXT_TYPE), _utf8(0xffff), new bytes32[](0), new RefHeader[](0));
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(24)));
        textRule.accept(_ctx(TEXT_TYPE), "a", new bytes32[](1), new RefHeader[](1));
    }

    function test_rules_require_the_ledger() public {
        AcceptContext memory c = _ctx(WORD_TYPE);
        c.ledger = address(0xBEEF);
        bytes memory err =
            abi.encodeWithSelector(E_FILES_CONTEXT.selector, address(0xBEEF), address(this));
        vm.expectRevert(err);
        wordRule.accept(c, "a", new bytes32[](0), new RefHeader[](0));
        vm.expectRevert(err);
        textRule.accept(c, "a", new bytes32[](0), new RefHeader[](0));
        vm.expectRevert(err);
        topicRule.accept(c, new bytes(64), new bytes32[](2), new RefHeader[](2));
    }

    function _topicCall(bytes32 parentType, bytes32 wordType, uint256 len)
        internal
        view
        returns (bytes4)
    {
        bytes32[] memory refs = new bytes32[](2);
        refs[0] = keccak256("parent");
        refs[1] = keccak256("word");
        RefHeader[] memory h = new RefHeader[](2);
        h[0].typeId = parentType;
        h[1].typeId = wordType;
        return topicRule.accept(_ctx(TOPIC_TYPE), new bytes(len), refs, h);
    }

    function topicCallExternal(bytes32 parentType, bytes32 wordType, uint256 len)
        external
        view
        returns (bytes4)
    {
        return _topicCall(parentType, wordType, len);
    }

    function test_topic_rule() public {
        assertEq(_topicCall(WORD_TYPE, WORD_TYPE, 64), IAcceptor.accept.selector, "parent a page");
        assertEq(_topicCall(TOPIC_TYPE, WORD_TYPE, 64), IAcceptor.accept.selector, "parent a topic");
        assertEq(topicRule.wordTypeId(), WORD_TYPE);
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(11)));
        this.topicCallExternal(WORD_TYPE, WORD_TYPE, 96);
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(11)));
        this.topicCallExternal(WORD_TYPE, WORD_TYPE, 63);
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(12)));
        this.topicCallExternal(keccak256("a directory type"), WORD_TYPE, 64);
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(13)));
        this.topicCallExternal(WORD_TYPE, TOPIC_TYPE, 64);
        vm.expectRevert(abi.encodeWithSelector(E_TOPIC_REFUSED.selector, uint8(10)));
        topicRule.accept(_ctx(TOPIC_TYPE), new bytes(64), new bytes32[](1), new RefHeader[](1));
    }

    function test_rules_are_plain_runtimes() public {
        assertEq(CodeScan.scan(address(wordRule).code), 0);
        assertEq(CodeScan.scan(address(topicRule).code), 0);
        assertEq(CodeScan.scan(address(textRule).code), 0);
        emit log_named_uint("TopicWordRule runtime bytes", address(wordRule).code.length);
        emit log_named_uint("TopicRule runtime bytes", address(topicRule).code.length);
        emit log_named_uint("TextRule runtime bytes", address(textRule).code.length);
    }

    /// The word rule's cost per byte (direct call, warm): ASCII, Latin-1, CJK and emoji words of 12 and 240 bytes.
    function test_word_rule_gas_per_byte() public {
        bytes[4] memory units =
            [bytes("a"), bytes(hex"c3a9"), bytes(hex"e69db1"), bytes(hex"f09f9a97")];
        string[4] memory names = ["ascii", "latin-1", "cjk", "emoji"];
        for (uint256 i; i < 4; ++i) {
            bytes memory w12 = _repeat(units[i], 12 / units[i].length);
            bytes memory w240 = _repeat(units[i], 240 / units[i].length);
            uint256 g0 = gasleft();
            probe.wordRefusal(w12);
            uint256 g12 = g0 - gasleft();
            g0 = gasleft();
            probe.wordRefusal(w240);
            uint256 g240 = g0 - gasleft();
            emit log_named_uint(string.concat("word rule ", names[i], " 12 B gas"), g12);
            emit log_named_uint(string.concat("word rule ", names[i], " 240 B gas"), g240);
            emit log_named_uint(
                string.concat("word rule ", names[i], " gas per byte"), (g240 - g12) / 228
            );
        }
    }
}
