// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IAcceptor} from "../../src/interfaces/IAcceptor.sol";
import {FilesName, FilesNameRule} from "../../src/profiles/FilesNameRule.sol";
import {TopicProfile} from "../../src/profiles/TopicProfile.sol";
import {TopicTables} from "../../src/profiles/TopicTables.sol";
import {FilesUnitBase} from "./FilesUnitBase.sol";
import {FilesNameVectors} from "./FilesNameVectors.sol";

/// @notice `files-name/3`: agreement with the naming experiment's 50 oracle vectors (verdicts now `/3`'s), the
///         prototype's exhaustive byte and 255-boundary canary (rewritten for the UTF-8 grammar and for `/3`'s refused
///         ASCII), malformed UTF-8 classes, the reserved prefix, the dot-segments, what the rule once refused and now
///         admits (bidi controls, invisible characters, white space at the ends, a trailing `.`), every line break
///         refused (a name is one line, as a short text is), every scalar from
///         U+0080 against the text table, device names as ordinary names, a differential fuzz against the
///         experiment's naive arm (`NameV2`, rewritten for `/3`), measured gas and code shape. `NameVectors.t.sol`
///         checks every vector of `test/vectors/names.json`.
contract FilesNameRuleTest is FilesUnitBase {
    FilesNameRule internal rule;

    function setUp() public override {
        super.setUp();
        rule = new FilesNameRule();
    }

    function valid(bytes calldata d) external pure returns (bool) {
        return FilesName.valid(d);
    }

    function textRefusal(bytes calldata x) external pure returns (uint256) {
        return TopicProfile.textRefusal(x);
    }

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

    function _accept(bytes memory name) internal returns (bool ok) {
        (ok,) = _call(rule, _ctx(), name, _none(), _noHeaders());
    }

    // ---- the experiment's oracle ---------------------------------------------------------------------------

    function test_name_oracle_vectors_and_roles() public {
        FilesNameVectors.V[] memory vs = FilesNameVectors.all();
        for (uint256 i; i < vs.length; ++i) {
            assertEq(keccak256(vs[i].data), vs[i].role, "role is keccak256(name)");
            assertEq(
                this.valid(vs[i].data),
                vs[i].valid,
                string.concat("grammar vector ", vm.toString(i))
            );
            if (vs[i].valid) _accepts(rule, _ctx(), vs[i].data, _none(), _noHeaders());
            else _refuses(rule, _ctx(), vs[i].data, _none(), _noHeaders(), 2);
        }
    }

    /// Printable ASCII a name admits: 0x20..0x7e minus `/ \ # ? %` (link meaning) and `< > " | : * ;` (delimiters).
    function _printable(uint256 c) internal pure returns (bool) {
        if (c < 0x20 || c > 0x7e) return false;
        bytes memory bad = bytes("/\\#%?<>:\"|*;");
        for (uint256 i; i < bad.length; ++i) {
            if (uint8(bad[i]) == c) return false;
        }
        return true;
    }

    // ---- L FilesNames test_name_grammar_exhaustive_bytes_and_255_boundaries, for files-name/3 ---------------

    function test_name_exhaustive_single_bytes_and_255_boundaries() public view {
        for (uint256 c; c < 256; ++c) {
            bool printable = _printable(c);
            bytes memory one = new bytes(1);
            one[0] = bytes1(uint8(c));
            // one byte: admitted printable ASCII except the dot name. A lone space is a name (it was refused while
            // white space at the ends was: no standard forbids it, and a link writer percent-encodes a space)
            assertEq(this.valid(one), printable && c != 0x2e, "single-byte grammar");
            bytes memory two = new bytes(2);
            two[0] = bytes1(uint8(c));
            two[1] = "a";
            // a leading byte: '.' is fine before 'a', and so is a space (once refused); no lone byte >= 0x80 is
            // UTF-8
            assertEq(this.valid(two), printable, "leading-byte grammar");
            two[0] = "a";
            two[1] = bytes1(uint8(c));
            // a trailing byte: a space and '.' are admitted (both once refused: only the whole names '.' and '..'
            // are dot-segments)
            assertEq(this.valid(two), printable, "trailing-byte grammar");
        }
        assertFalse(this.valid(".") || this.valid(".."), "the dot names");
        // once refused (a trailing dot); admitted since 2026-12-10: a URL resolver removes only '.' and '..'
        assertTrue(this.valid("...") && this.valid("ends."), "a trailing dot");
        assertTrue(this.valid(".hidden") && this.valid("a..b") && this.valid("..a"), "other dots");
        bytes memory edge = new bytes(255);
        for (uint256 i; i < 255; ++i) {
            edge[i] = "a";
        }
        assertTrue(this.valid(edge), "Name255");
        edge[0] = hex"00";
        assertFalse(this.valid(edge), "first byte ignored");
        edge[0] = "a";
        edge[127] = hex"ff";
        assertFalse(this.valid(edge), "middle byte ignored");
        edge[127] = "a";
        edge[254] = hex"7f";
        assertFalse(this.valid(edge), "last byte ignored");
        edge[254] = "z";
        assertTrue(this.valid(edge), "a valid last byte");
        assertFalse(this.valid(new bytes(0)), "empty");
        assertFalse(this.valid(bytes.concat(edge, "a")), "256 bytes");
        // 255 bytes of 3-byte CJK minus the truncation: 85 scalars fit exactly, an 86th does not
        bytes memory cjk;
        for (uint256 i; i < 85; ++i) {
            cjk = bytes.concat(cjk, hex"e7958c");
        }
        assertTrue(this.valid(cjk), "255-byte CJK");
        assertFalse(this.valid(bytes.concat(cjk, hex"e7958c")), "258-byte CJK");
    }

    function test_name_malformed_utf8_refused() public view {
        bytes[14] memory bad = [
            bytes(hex"c080"), // overlong NUL
            hex"c1bf", // overlong
            hex"e08080", // overlong 3-byte
            hex"e09fbf", // overlong below U+0800
            hex"f0808080", // overlong 4-byte
            hex"f08fbfbf", // overlong below U+10000
            hex"eda080", // surrogate U+D800
            hex"edbfbf", // surrogate U+DFFF
            hex"f4908080", // above U+10FFFF
            hex"f5808080", // invalid lead
            hex"61c3", // truncated 2-byte at the end
            hex"61e695", // truncated 3-byte at the end
            hex"61f09f93", // truncated 4-byte at the end
            hex"61806162" // lone continuation byte
        ];
        for (uint256 i; i < bad.length; ++i) {
            assertFalse(this.valid(bad[i]), string.concat("malformed ", vm.toString(i)));
        }
        // the boundaries of each width
        assertFalse(this.valid(hex"c280"), "U+0080 is a C1 control");
        assertTrue(this.valid(hex"c2a1"), "U+00A1");
        assertTrue(this.valid(hex"dfbf"), "U+07FF");
        assertTrue(this.valid(hex"e0a080"), "U+0800");
        assertTrue(this.valid(hex"ee8080"), "U+E000");
        assertTrue(this.valid(hex"f0908080"), "U+10000");
        assertTrue(this.valid(hex"f48fbfbd"), "U+10FFFD");
        assertFalse(this.valid(hex"f48fbfbf"), "U+10FFFF is a noncharacter");
    }

    function test_name_reserved_prefix_and_excluded_scalars() public view {
        assertFalse(this.valid("~efs"), "~efs");
        assertFalse(this.valid("~efs-control"), "~efs prefix");
        assertTrue(this.valid("~ef"), "shorter than the prefix");
        assertTrue(this.valid("~Efs"), "case-sensitive prefix");
        assertTrue(this.valid("a~efs"), "not a prefix");
        assertTrue(this.valid("~backup.txt"), "leading tilde");
        // white space at the ends, U+00A0 and U+3000: once refused, admitted since 2026-12-10 (none breaks a URL
        // once percent-encoded)
        assertTrue(this.valid(hex"c2a061"), "leading NBSP");
        assertTrue(this.valid(hex"61e38080"), "trailing ideographic space");
        assertTrue(this.valid(hex"61e3808061"), "inner ideographic space");
        // what is still refused from U+0080: a C1 control, the two line breaks (a name is one line, as a short text
        // is) and the noncharacters
        assertFalse(this.valid(hex"61c285"), "U+0085");
        assertFalse(this.valid(hex"61e280a8"), "U+2028");
        assertFalse(this.valid(hex"61e280a962"), "U+2029");
        assertFalse(this.valid(hex"61efb790"), "U+FDD0");
        assertFalse(this.valid(hex"61f09fbfbe"), "U+1FFFE");
        // the code points beside the two line breaks are names
        assertTrue(this.valid(hex"61e280a7"), "U+2027");
        assertTrue(this.valid(hex"61e280aa"), "U+202A");
        // once refused, admitted since 2026-12-10: a bidi isolate, the replacement character (no standard forbids
        // storing one; how a name is shown is the reader's job)
        assertTrue(this.valid(hex"61e281a6"), "U+2066");
        assertTrue(this.valid(hex"61efbfbd"), "U+FFFD");
        assertTrue(this.valid(hex"61e2808d62"), "ZWJ is allowed");
        assertTrue(this.valid(hex"61efb88f"), "variation selector 16 is allowed");
    }

    /// Every code point the rule refused until 2026-12-10 for no technical reason, now a name wherever it stands:
    /// first, inside, last and alone. The bidi controls, the invisible format characters, U+FFF9 to U+FFFD, and
    /// every Unicode White_Space above the controls but the two line breaks U+2028 and U+2029, which stay refused
    /// (`test_name_refuses_every_line_break`).
    function test_name_admits_what_it_once_refused() public view {
        uint24[49] memory once = [
            // bidi controls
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
            // the "pure invisibles"
            0x00ad,
            0x180e,
            0x200b,
            0x2060,
            0x2061,
            0x2062,
            0x2063,
            0x2064,
            0x206a,
            0x206b,
            0x206c,
            0x206d,
            0x206e,
            0x206f,
            0xfeff,
            // interlinear annotation, object replacement, replacement
            0xfff9,
            0xfffa,
            0xfffb,
            0xfffc,
            0xfffd,
            // White_Space from U+0020 (refused at the ends only)
            0x0020,
            0x00a0,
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
            0x202f,
            0x205f,
            0x3000
        ];
        for (uint256 i; i < once.length; ++i) {
            bytes memory c = _utf8(once[i]);
            string memory at = vm.toString(uint256(once[i]));
            assertTrue(this.valid(c), string.concat("alone ", at));
            assertTrue(this.valid(bytes.concat(c, "a")), string.concat("first ", at));
            assertTrue(this.valid(bytes.concat("a", c, "b")), string.concat("inside ", at));
            assertTrue(this.valid(bytes.concat("a", c)), string.concat("last ", at));
        }
        assertTrue(this.valid(" a") && this.valid("a ") && this.valid(" "), "spaces at the ends");
        // the tag characters and the Hangul fillers were always names
        assertTrue(this.valid(bytes.concat("a", _utf8(0xe0067))), "a tag letter");
        assertTrue(this.valid(bytes.concat("a", _utf8(0x3164), "b")), "a Hangul filler");
    }

    /// Every control is refused wherever it stands, tab, LF and CR included: RFC 3986 admits no control in a URI,
    /// the WHATWG URL parser removes a raw tab or newline, and POSIX.1-2024 encourages implementations to refuse a
    /// newline in a new file name. (A text admits a tab and no other control.)
    function test_name_refuses_every_control() public view {
        for (uint256 c; c < 0xa0; ++c) {
            if (c >= 0x20 && c != 0x7f && c < 0x80) continue;
            bytes memory k = _utf8(c);
            string memory at = vm.toString(c);
            assertFalse(this.valid(k), string.concat("alone ", at));
            assertFalse(this.valid(bytes.concat(k, "a")), string.concat("first ", at));
            assertFalse(this.valid(bytes.concat("a", k, "b")), string.concat("inside ", at));
            assertFalse(this.valid(bytes.concat("a", k)), string.concat("last ", at));
        }
        assertFalse(this.valid("a\tb") || this.valid("a\nb") || this.valid("a\rb"), "tab, LF, CR");
        assertEq(this.textRefusal("a\tb"), 0, "a text admits a tab");
    }

    /// A name is one line, as a short text is: LF, CR, NEL (controls) and U+2028 and U+2029 are refused wherever
    /// they stand, in a name and in a text. A tab is refused in a name only.
    function test_name_refuses_every_line_break() public view {
        uint24[5] memory breaks = [uint24(0x0a), 0x0d, 0x85, 0x2028, 0x2029];
        for (uint256 i; i < breaks.length; ++i) {
            bytes memory k = _utf8(breaks[i]);
            string memory at = vm.toString(uint256(breaks[i]));
            uint256 code = breaks[i] <= 0x9f ? 22 : 23;
            assertFalse(this.valid(k), string.concat("alone ", at));
            assertFalse(this.valid(bytes.concat(k, "a")), string.concat("first ", at));
            assertFalse(this.valid(bytes.concat("a", k, "b")), string.concat("inside ", at));
            assertFalse(this.valid(bytes.concat("a", k)), string.concat("last ", at));
            assertEq(this.textRefusal(k), code, string.concat("text, alone ", at));
            assertEq(
                this.textRefusal(bytes.concat("a", k, "b")),
                code,
                string.concat("text, inside ", at)
            );
            assertEq(this.textRefusal(bytes.concat("a", k)), code, string.concat("text, last ", at));
        }
    }

    /// The rows of the text table as two arrays (inclusive ranges, sorted).
    function _textRows() internal pure returns (uint256[] memory los, uint256[] memory his) {
        bytes memory t = TopicTables.REFUSED_TEXT;
        uint256 n = t.length / 6;
        assertEq(n, 20);
        los = new uint256[](n);
        his = new uint256[](n);
        for (uint256 r; r < n; ++r) {
            uint256 k = r * 6;
            los[r] =
                (uint256(uint8(t[k])) << 16) | (uint256(uint8(t[k + 1])) << 8) | uint8(t[k + 2]);
            his[r] = (uint256(uint8(t[k + 3])) << 16) | (uint256(uint8(t[k + 4])) << 8)
                | uint8(t[k + 5]);
        }
    }

    /// Every scalar from `from` to `to`: is it in the text table (the rows are sorted, so `row` only moves forward),
    /// does `FilesName.excluded` refuse it, and is it a C1 control, U+2028, U+2029 or a noncharacter? The three
    /// answers must agree.
    function _sweep(uint256 from, uint256 to) internal pure returns (uint256 refused) {
        (uint256[] memory los, uint256[] memory his) = _textRows();
        uint256 n = los.length;
        uint256 row;
        for (uint256 c = from; c <= to; ++c) {
            while (row < n && c > his[row]) {
                ++row;
            }
            bool inTable = row < n && c >= los[row];
            bool written = c <= 0x9f || c == 0x2028 || c == 0x2029 || (c >= 0xfdd0 && c <= 0xfdef)
                || (c & 0xfffe) == 0xfffe;
            if (FilesName.excluded(uint32(c)) != inTable || inTable != written) {
                revert(string.concat("a name and a text differ at ", vm.toString(c)));
            }
            if (inTable) ++refused;
        }
    }

    /// From U+0080 up a name and a text refuse the same scalars: every scalar from U+0080 to U+10FFFF (the surrogate
    /// values too, which no UTF-8 holds), `FilesName.excluded` against the rows of `TopicTables.REFUSED_TEXT` and
    /// against the rule written out: the 32 C1 controls, U+2028, U+2029 and the 66 noncharacters. In four parts, to
    /// stay well inside
    /// the gas a test may use. `EmojiVectors.t.sol` asks the two grammars themselves, through calldata, on every
    /// refused scalar, its neighbours and a sample of every plane.
    function test_name_and_text_refuse_the_same_scalars_planes_0_to_3() public pure {
        assertEq(_sweep(0x80, 0x3ffff), 32 + 2 + 32 + 2 * 4);
    }

    function test_name_and_text_refuse_the_same_scalars_planes_4_to_7() public pure {
        assertEq(_sweep(0x40000, 0x7ffff), 2 * 4);
    }

    function test_name_and_text_refuse_the_same_scalars_planes_8_to_11() public pure {
        assertEq(_sweep(0x80000, 0xbffff), 2 * 4);
    }

    function test_name_and_text_refuse_the_same_scalars_planes_12_to_16() public pure {
        assertEq(_sweep(0xc0000, 0x10ffff), 2 * 5);
    }

    /// The experiment's naive arm (`NameV2`), as the reference for the fast decoder.
    function _naive(bytes memory d) internal pure returns (bool) {
        uint256 n = d.length;
        if (n == 0 || n > 255) return false;
        if (d[0] == 0x2e && (n == 1 || (n == 2 && d[1] == 0x2e))) return false;
        if (n >= 4 && d[0] == 0x7e && d[1] == 0x65 && d[2] == 0x66 && d[3] == 0x73) return false;
        for (uint256 i; i < n;) {
            uint8 f = uint8(d[i]);
            uint256 w;
            uint32 s;
            if (f < 0x80) {
                (s, w) = (f, 1);
            } else if (f >= 0xc2 && f <= 0xdf) {
                (s, w) = (f & 0x1f, 2);
            } else if (f >= 0xe0 && f <= 0xef) {
                (s, w) = (f & 0x0f, 3);
            } else if (f >= 0xf0 && f <= 0xf4) {
                (s, w) = (f & 0x07, 4);
            } else {
                return false;
            }
            if (i + w > n) return false;
            for (uint256 j = 1; j < w; ++j) {
                uint8 x = uint8(d[i + j]);
                if (x < 0x80 || x > 0xbf) return false;
                s = (s << 6) | uint32(x & 0x3f);
            }
            if (
                (w == 2 && s < 0x80) || (w == 3 && s < 0x800)
                    || (w == 4 && (s < 0x10000 || s > 0x10ffff)) || (s >= 0xd800 && s <= 0xdfff)
            ) return false;
            if (w == 1 ? !_printable(s) : _refusedScalar(s)) return false;
            i += w;
        }
        return true;
    }

    /// The scalars a name refuses from U+0080, written out apart from `FilesName.excluded`: the C1 controls, the
    /// line breaks U+2028 and U+2029, and the noncharacters.
    function _refusedScalar(uint32 s) internal pure returns (bool) {
        return
            s <= 0x9f || (s >> 1) == 0x1014 || (s >= 0xfdd0 && s <= 0xfdef)
                || (s & 0xffff) >= 0xfffe;
    }

    /// Dots: only the whole names `.` and `..` are refused (RFC 3986 section 5.2.4: a URL resolver removes
    /// dot-segments, so such a name could never be addressed). A trailing `.` was refused until 2026-12-10 (an
    /// auto-linker may drop it from a pasted link); nothing technical forbids it, so `inc.` is a name.
    function test_name_dots() public view {
        assertFalse(this.valid("."), ".");
        assertFalse(this.valid(".."), "..");
        string[14] memory admitted = [
            "inc.",
            "ends.",
            "...",
            "....",
            "a.",
            "a..",
            ". ",
            " .",
            ".. ",
            ".env",
            "a.b",
            "a..b",
            "..a",
            "v1.0.tar.gz"
        ];
        for (uint256 i; i < admitted.length; ++i) {
            assertTrue(this.valid(bytes(admitted[i])), admitted[i]);
        }
        // a dot-segment with a separator is refused for the separator
        assertFalse(this.valid("docs/inc.") || this.valid("./") || this.valid("../"), "a slash");
        // 255 bytes that end in a dot
        bytes memory long = new bytes(255);
        for (uint256 i; i < 254; ++i) {
            long[i] = "a";
        }
        long[254] = ".";
        assertTrue(this.valid(long), "255 bytes ending in a dot");
    }

    /// Windows' reserved device names are ordinary names (James, 2026-11-26: "Don't refuse windows reserved names.").
    function test_name_device_names_are_names() public view {
        string[9] memory names = [
            "con",
            "aux.c",
            "nul.txt",
            "COM1",
            "NUL .txt",
            "console.txt",
            "auxiliary",
            "com10",
            "LPT9"
        ];
        for (uint256 i; i < names.length; ++i) {
            assertTrue(this.valid(bytes(names[i])), names[i]);
        }
    }

    function test_name_ruled_characters() public view {
        assertFalse(this.valid("Q&A #3.pdf"), "#");
        assertTrue(this.valid("Q&A 3.pdf"), "& and an inner space");
        assertTrue(
            this.valid("logo@2x.png") && this.valid("~$Budget.xlsx") && this.valid("Sale!.png")
        );
        assertTrue(
            this.valid("a&b(c)'d,e+f=g!h@i[j]k{l}m^n`o~p$q-r_s.txt"), "the admitted punctuation"
        );
        assertTrue(this.valid("-rf") && this.valid(".env"), "a leading - or .");
        string[12] memory bad = [
            "a#b",
            "50%.txt",
            "what?.md",
            "a<b",
            "a>b",
            "a:b",
            "a\"b",
            "a|b",
            "a*b",
            "a;b",
            "a/b",
            "a\\b"
        ];
        for (uint256 i; i < bad.length; ++i) {
            assertFalse(this.valid(bytes(bad[i])), bad[i]);
        }
    }

    function testFuzz_name_fast_path_matches_the_naive_decoder(bytes memory d) public view {
        assertEq(this.valid(d), _naive(d));
    }

    function testFuzz_name_multibyte_mix_matches_the_naive_decoder(uint256 seed, uint8 len)
        public
        view
    {
        // bias towards UTF-8-shaped bytes: leads and continuations
        bytes memory d = new bytes(uint256(len) % 64 + 1);
        for (uint256 i; i < d.length; ++i) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            uint8 b = uint8(r);
            uint8 k = uint8(r >> 8) % 4;
            d[i] = bytes1(
                k == 0
                    ? (b % 0x5f) + 0x20
                    : k == 1 ? (b % 0x40) + 0x80 : k == 2 ? (b % 0x35) + 0xc0 : b
            );
        }
        assertEq(this.valid(d), _naive(d));
    }

    // ---- measured gas (warm external call as the ledger, including calldata) -----------------------------------

    function test_name_gas() public {
        FilesNameVectors.V[] memory vs = FilesNameVectors.all();
        _accept(vs[0].data); // warm the rule and the stub
        uint256[6] memory pick = [uint256(0), 3, 7, 27, 28, 36];
        for (uint256 i; i < pick.length; ++i) {
            bytes memory name = vs[pick[i]].data;
            assertTrue(_accept(name));
            uint256 used = vm.lastFrameGas().gasTotalUsed; // the rule's own frame, warm
            emit log_named_uint(
                string.concat(
                    "files-name/3 accept frame gas, vector ",
                    vm.toString(pick[i]),
                    ", bytes ",
                    vm.toString(name.length)
                ),
                used
            );
            assertLt(used, 150_000, "inside the 300k acceptor default");
        }
    }

    function test_name_refs_refused_and_context_is_authenticated() public {
        _refuses(rule, _ctx(), "readme.txt", _one(keccak256("x")), _noHeaders(), 1);
        _contextIsAuthenticated(rule, "readme.txt", _none(), _noHeaders());
    }

    function test_name_rule_is_a_plain_runtime() public {
        _codeChecks(address(rule), "FilesNameRule");
    }
}
