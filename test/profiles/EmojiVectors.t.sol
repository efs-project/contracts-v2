// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {FilesName} from "../../src/profiles/FilesNameRule.sol";
import {TopicProfile} from "../../src/profiles/TopicProfile.sol";
import {TopicTables} from "../../src/profiles/TopicTables.sol";

/// The word grammar over calldata. It reads its context table, created here as the rule creates it.
contract EmojiProbe {
    constructor() {
        TopicProfile.createContextTable();
    }

    function word(bytes calldata w) external view returns (uint256) {
        return TopicProfile.wordRefusal(w, address(this));
    }
}

/// The text and name grammars, in a contract of their own: with the word grammar they pass the size a contract may
/// have (EIP-170), which `forge build --sizes` refuses for a test contract as for any other.
contract EmojiTextProbe {
    function text(bytes calldata x) external pure returns (uint256) {
        return TopicProfile.textRefusal(x);
    }

    function name(bytes calldata d) external pure returns (bool) {
        return FilesName.valid(d);
    }
}

/// @notice What the chain does with emoji and with raw text, as vectors: each string against `text/1` (a label, a
///         comment), `files-name/3` (a file or folder name) and `topic-word/1` (a word of a path, which is an id).
///         James, 2026-12-10: "Emojis are important and we should ensure they work correctly. Maybe no in IDs but
///         definitely in display names and elsewhere.", "I don't want to police text or content unless there's a
///         good technical reason for it like URI syntax or something" and "Visible text should definitely be as raw
///         as we can keep it." The same strings are run by the SDK and the client.
///
///         The picture these vectors hold:
///         - A text and a name admit every emoji sequence here: joined families with skin tones, flags of two
///           regional indicators, keycaps, and the flags of England, Scotland and Wales, which are spelled with
///           tag characters. (A text refused the tag characters until 2026-12-10.)
///         - A text is 1 to 255 bytes of RFC 9839 "Unicode Assignables", less the four line breaks (LF, CR,
///           U+2028, U+2029). It refuses every control but tab (C0 with LF and CR, DEL, C1) with code 22, and
///           U+2028, U+2029 and the 66 noncharacters with code 23, and nothing else. The four line breaks are
///           refused by the owner's ruling that a short text is one line (James, 2026-12-11: "No line breaks in
///           short texts seem good for this humanode demo. Line breaks and markdown and such in later dev is good
///           when we have time to design it and the UI better."). So a text may hold a tab, bidi controls,
///           invisible format characters and U+FFFD, and no line break; whoever shows one escapes it.
///         - A name refuses the same code points from U+0080 up (the C1 controls, U+2028, U+2029 and the
///           noncharacters). Below that it also refuses every control, tab included, and the 12 characters of URI
///           syntax and EFS delimiters; and it refuses the whole names `.` and `..` and the `~efs` prefix. A space
///           at either end and a trailing `.` are admitted.
///         - A word admits a single emoji, a skin tone, a flag made of two regional indicators and a keycap
///           without its style mark. Since 2026-12-11 (docs/design/emoji-ids.md) it also keeps the zero-width joiner
///           between pictographs and the tag characters of a flag, so a joined emoji and the flag of Scotland are
///           words of their own; a joiner or a tag character anywhere else is refused (code 15). It still refuses
///           the variation selectors (code 7): a writer folds first and the fold removes them, so a sequence typed
///           with its style mark is refused as stored and admitted once the mark is gone.
///         - Neither a text nor a name checks that a sequence is well formed: a joiner between two letters, a
///           style mark after a letter and a lone tag letter are all admitted.
contract EmojiVectorsTest is Test {
    uint256 internal constant OK = 0;
    uint256 internal constant WORD_REFUSED_SCALAR = 7; // a scalar of the refused table
    uint256 internal constant WORD_LENGTH = 1; // empty or longer than 255 bytes
    uint256 internal constant WORD_ASCII = 3; // an ASCII byte outside a-z 0-9 - _ .
    uint256 internal constant WORD_TRAILING_DOT = 4; // ends with '.'
    uint256 internal constant TEXT_CONTROL = 22; // a legacy control
    uint256 internal constant TEXT_REFUSED_SCALAR = 23; // a noncharacter
    uint256 internal constant TEXT_LENGTH = 20; // empty or longer than 255 bytes

    EmojiProbe internal probe;
    EmojiTextProbe internal textProbe;

    function setUp() public {
        probe = new EmojiProbe();
        textProbe = new EmojiTextProbe();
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

    /// The UTF-8 of up to seven scalars; a zero ends the list.
    function _s(uint24[7] memory scalars) internal pure returns (bytes memory out) {
        for (uint256 i; i < 7 && scalars[i] != 0; ++i) {
            out = bytes.concat(out, _utf8(scalars[i]));
        }
    }

    function _is(string memory label, bytes memory s, uint256 text, bool name, uint256 word)
        internal
        view
    {
        assertEq(textProbe.text(s), text, string.concat(label, ": text/1"));
        assertEq(textProbe.name(s), name, string.concat(label, ": files-name/3"));
        assertEq(probe.word(s), word, string.concat(label, ": topic-word/1"));
    }

    function _family() internal pure returns (bytes memory) {
        return _s([uint24(0x1f468), 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466]);
    }

    /// The sequences a person types from an emoji keyboard.
    function test_emoji_sequences() public view {
        // heart with its style mark (U+2764 U+FE0F)
        _is("heart", _s([uint24(0x2764), 0xfe0f, 0, 0, 0, 0, 0]), OK, true, WORD_REFUSED_SCALAR);
        // thumbs up with a skin tone
        _is("thumbs up", _s([uint24(0x1f44d), 0x1f3fd, 0, 0, 0, 0, 0]), OK, true, OK);
        // woman technologist: woman, joiner, laptop
        _is("woman technologist", _s([uint24(0x1f469), 0x200d, 0x1f4bb, 0, 0, 0, 0]), OK, true, OK);
        // family of four: four people and three joiners, 25 bytes
        assertEq(_family().length, 25);
        _is("family", _family(), OK, true, OK);
        // rainbow flag as typed: white flag, style mark, joiner, rainbow. The style mark is refused in a word; the
        // folded form, without it, is a word
        _is(
            "rainbow flag",
            _s([uint24(0x1f3f3), 0xfe0f, 0x200d, 0x1f308, 0, 0, 0]),
            OK,
            true,
            WORD_REFUSED_SCALAR
        );
        _is(
            "rainbow flag, folded", _s([uint24(0x1f3f3), 0x200d, 0x1f308, 0, 0, 0, 0]), OK, true, OK
        );
        // pirate flag as typed: black flag, joiner, skull and crossbones, style mark; and folded
        _is(
            "pirate flag",
            _s([uint24(0x1f3f4), 0x200d, 0x2620, 0xfe0f, 0, 0, 0]),
            OK,
            true,
            WORD_REFUSED_SCALAR
        );
        _is("pirate flag, folded", _s([uint24(0x1f3f4), 0x200d, 0x2620, 0, 0, 0, 0]), OK, true, OK);
        // flag of Japan: two regional indicators
        _is("flag of Japan", _s([uint24(0x1f1ef), 0x1f1f5, 0, 0, 0, 0, 0]), OK, true, OK);
        // keycap one: the digit, the style mark, the enclosing keycap
        _is("keycap", _s([uint24(0x31), 0xfe0f, 0x20e3, 0, 0, 0, 0]), OK, true, WORD_REFUSED_SCALAR);
    }

    /// A flag spelled with tag characters is admitted in a text, in a name and, since 2026-12-11, in a word. A text
    /// refused it (code 23) until 2026-12-10, because it refused every tag character; nothing technical is wrong
    /// with one.
    function test_a_text_and_a_name_admit_the_flag_of_scotland() public view {
        bytes memory scotland =
            _s([uint24(0x1f3f4), 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f]);
        assertEq(scotland.length, 28);
        _is("flag of Scotland", scotland, OK, true, OK);
        // the black flag alone is admitted everywhere, and is another word than every flag made with it
        _is("black flag", _utf8(0x1f3f4), OK, true, OK);
    }

    /// A family with skin tones: man, light skin, joiner, woman, medium skin, joiner, girl, dark skin (8 scalars,
    /// 30 bytes). A text, a name and a word keep it whole.
    function test_a_family_with_skin_tones() public view {
        bytes memory family = bytes.concat(
            _s([uint24(0x1f468), 0x1f3fb, 0x200d, 0x1f469, 0x1f3fd, 0x200d, 0x1f467]),
            _utf8(0x1f3ff)
        );
        assertEq(family.length, 30);
        _is("family with skin tones", family, OK, true, OK);
    }

    /// New emoji and code points not yet assigned: an emoji of Unicode 16 (U+1FAE9, face with bags under eyes), one
    /// of Unicode 17 (U+1FAEA, distorted face) and a code point of the same block that Unicode 18.0 leaves
    /// unassigned (U+1FAC7) are admitted by all three. An emoji of a later Unicode needs no new Type.
    function test_new_and_future_emoji() public view {
        _is("U+1FAE9", _utf8(0x1fae9), OK, true, OK);
        _is("U+1FAEA", _utf8(0x1faea), OK, true, OK);
        _is("U+1FAC7", _utf8(0x1fac7), OK, true, OK);
    }

    /// The length limit counts bytes and cuts nothing: 255 bytes that end in a whole family emoji are admitted, and
    /// one byte more is refused whole (never stored with half an emoji).
    function test_the_limit_refuses_whole_and_never_cuts_an_emoji() public view {
        bytes memory pad;
        for (uint256 i; i < 230; ++i) {
            pad = bytes.concat(pad, "a");
        }
        bytes memory at = bytes.concat(pad, _family());
        assertEq(at.length, 255);
        _is("255 bytes", at, OK, true, OK);
        bytes memory over = bytes.concat(pad, "a", _family());
        assertEq(over.length, 256);
        _is("256 bytes", over, TEXT_LENGTH, false, WORD_LENGTH);
    }

    /// The parts, one at a time. A word admits each emoji alone and refuses each of the three kinds of invisible
    /// glue out of its place (a joiner and a tag character with code 15, the style mark with code 7); a text and a
    /// name admit the joiner and the style mark anywhere, whether or not an emoji is beside them.
    function test_the_parts() public view {
        _is("heart alone", _utf8(0x2764), OK, true, OK);
        _is("thumbs up alone", _utf8(0x1f44d), OK, true, OK);
        _is("skin tone alone", _utf8(0x1f3fd), OK, true, OK);
        _is("regional indicator alone", _utf8(0x1f1ef), OK, true, OK);
        _is("skull and crossbones alone", _utf8(0x2620), OK, true, OK);
        _is("keycap without its style mark", bytes.concat("1", _utf8(0x20e3)), OK, true, OK);
        _is("a joiner between letters", bytes.concat("a", _utf8(0x200d), "b"), OK, true, 15);
        _is("a style mark after a letter", bytes.concat("a", _utf8(0xfe0f)), OK, true, 7);
        // a text refused a tag letter (23) until 2026-12-10
        _is("a tag letter after a letter", bytes.concat("a", _utf8(0xe0067)), OK, true, 15);
    }

    /// Raw text: what a text keeps and the little it refuses. A tab is the only control a text holds. The four
    /// line breaks are refused, LF and CR with the controls (22), U+2028 and U+2029 with the table's rows (23): a
    /// short text is one line, by the owner's ruling, and line breaks come with a later multi-line text Type. Every
    /// other control is code 22 and a noncharacter is code 23. A name refuses each of the four too.
    function test_a_text_is_kept_raw() public view {
        _is("a tab", "a\tb", OK, false, WORD_ASCII);
        _is("a tab alone", "\t", OK, false, WORD_ASCII);
        _is("LF", "line one\nline two", TEXT_CONTROL, false, WORD_ASCII);
        _is("CR", "line one\rline two", TEXT_CONTROL, false, WORD_ASCII);
        _is("CR LF", "line one\r\nline two", TEXT_CONTROL, false, WORD_ASCII);
        _is("LF last", "a\n", TEXT_CONTROL, false, WORD_ASCII);
        _is(
            "U+2028",
            bytes.concat("a", _utf8(0x2028), "b"),
            TEXT_REFUSED_SCALAR,
            false,
            WORD_REFUSED_SCALAR
        );
        _is(
            "U+2029",
            bytes.concat("a", _utf8(0x2029), "b"),
            TEXT_REFUSED_SCALAR,
            false,
            WORD_REFUSED_SCALAR
        );
        _is("U+2028 alone", _utf8(0x2028), TEXT_REFUSED_SCALAR, false, WORD_REFUSED_SCALAR);
        // the code points beside the two: U+2027 HYPHENATION POINT and U+202A, a bidi control
        _is("U+2027", bytes.concat("a", _utf8(0x2027), "b"), OK, true, OK);
        _is("U+202A", bytes.concat("a", _utf8(0x202a), "b"), OK, true, WORD_REFUSED_SCALAR);
        // a right-to-left override: how it is shown is the reader's job
        _is("U+202E", bytes.concat("a", _utf8(0x202e), "b"), OK, true, WORD_REFUSED_SCALAR);
        _is("U+FFFD", bytes.concat("a", _utf8(0xfffd)), OK, true, WORD_REFUSED_SCALAR);
        _is("U+000B", hex"610b62", TEXT_CONTROL, false, WORD_ASCII);
        _is("U+0000", hex"00", TEXT_CONTROL, false, WORD_ASCII);
        _is("U+007F", hex"617f", TEXT_CONTROL, false, WORD_ASCII);
        _is("U+0085", bytes.concat("a", _utf8(0x85), "b"), TEXT_CONTROL, false, WORD_REFUSED_SCALAR);
        _is("U+FFFE", _utf8(0xfffe), TEXT_REFUSED_SCALAR, false, WORD_REFUSED_SCALAR);
        _is("U+FDD0", _utf8(0xfdd0), TEXT_REFUSED_SCALAR, false, WORD_REFUSED_SCALAR);
        _is("U+10FFFF", _utf8(0x10ffff), TEXT_REFUSED_SCALAR, false, WORD_REFUSED_SCALAR);
    }

    /// Names: what the rule refuses has a technical reason. A space at either end and a trailing `.` are names
    /// (refused until 2026-12-10); the dot-segments `.` and `..` are not (a URL resolver removes them), nor is the
    /// reserved `~efs` prefix, nor any control (no URI holds one), nor the 12 characters of URI syntax and EFS
    /// delimiters. A text admits every one of these strings but the two with a line break.
    function test_names() public view {
        _is("inc.", "inc.", OK, true, WORD_TRAILING_DOT);
        _is("a..", "a..", OK, true, WORD_TRAILING_DOT);
        _is("a leading space", " a", OK, true, WORD_ASCII);
        _is("a trailing space", "a ", OK, true, WORD_ASCII);
        _is(".", ".", OK, false, WORD_TRAILING_DOT);
        _is("..", "..", OK, false, WORD_TRAILING_DOT);
        _is("~efs", "~efs", OK, false, WORD_ASCII);
        _is("~efs-control", "~efs-control", OK, false, WORD_ASCII);
        _is("a slash", "AC/DC", OK, false, WORD_ASCII);
        _is("a tab in a name", "a\tb", OK, false, WORD_ASCII);
        _is("LF in a name", "a\nb", TEXT_CONTROL, false, WORD_ASCII);
        _is("CR in a name", "a\rb", TEXT_CONTROL, false, WORD_ASCII);
        assertFalse(textProbe.name(bytes.concat("a", _utf8(0x2028), "b")), "U+2028 in a name");
        assertFalse(textProbe.name(bytes.concat("a", _utf8(0x2029))), "U+2029 in a name");
    }

    /// From U+0080 up a name and a text refuse the same scalars: the C1 controls, U+2028, U+2029 and the
    /// noncharacters, which are the rows of `TopicTables.REFUSED_TEXT`. Asked of the two grammars through calldata,
    /// alone and between two letters: every scalar of every row (100), the scalar on each side of every row, and
    /// every 251st scalar from
    /// U+0080 to U+10FFFF (4,431 more, some in every plane). `FilesNameRule.t.sol` compares the two rules on
    /// every scalar without calldata. Until 2026-12-10 the two lists were written apart and a name admitted 3,913
    /// code points a text refused.
    function test_a_name_and_a_text_refuse_the_same_scalars() public view {
        bytes memory t = TopicTables.REFUSED_TEXT;
        assertEq(t.length, 20 * 6);
        uint256 refused;
        for (uint256 r; r < t.length; r += 6) {
            uint256 lo =
                (uint256(uint8(t[r])) << 16) | (uint256(uint8(t[r + 1])) << 8) | uint8(t[r + 2]);
            uint256 hi = (uint256(uint8(t[r + 3])) << 16) | (uint256(uint8(t[r + 4])) << 8)
                | uint8(t[r + 5]);
            for (uint256 c = lo; c <= hi; ++c) {
                _same(c, c <= 0x9f ? TEXT_CONTROL : TEXT_REFUSED_SCALAR);
                ++refused;
            }
            if (lo > 0x80) _same(lo - 1, OK);
            if (hi < 0x10ffff) _same(hi + 1, OK);
        }
        assertEq(refused, 32 + 2 + 66, "the C1 controls, U+2028, U+2029 and the noncharacters");
        uint256 sampled;
        for (uint256 c = 0x80; c <= 0x10ffff; c += 251) {
            if (c >= 0xd800 && c <= 0xdfff) continue;
            bool no = c <= 0x9f || c == 0x2028 || c == 0x2029 || (c >= 0xfdd0 && c <= 0xfdef)
                || (c & 0xfffe) == 0xfffe;
            _same(c, no ? (c <= 0x9f ? TEXT_CONTROL : TEXT_REFUSED_SCALAR) : OK);
            ++sampled;
        }
        assertEq(sampled, 4431);
    }

    /// The scalar `c`, alone and between two letters, has the text code `code` and is a name exactly when that code
    /// is zero.
    function _same(uint256 c, uint256 code) internal view {
        bytes memory alone = _utf8(c);
        bytes memory inside = bytes.concat("a", alone, "b");
        string memory at = vm.toString(c);
        assertEq(textProbe.text(alone), code, string.concat("text, alone ", at));
        assertEq(textProbe.text(inside), code, string.concat("text, inside ", at));
        assertEq(textProbe.name(alone), code == 0, string.concat("name, alone ", at));
        assertEq(textProbe.name(inside), code == 0, string.concat("name, inside ", at));
    }

    /// What both now admit and nobody can see: the tag block (U+E0000 to U+E007F, whose letters can spell hidden
    /// ASCII), the four Hangul fillers, the bidi controls and U+FFFD. No standard forbids storing any of them, and
    /// refusing a class of Unicode today would refuse whatever a later Unicode puts in it; a reader that shows a
    /// name or a text decides how to show these.
    function test_a_name_and_a_text_admit_invisible_characters() public view {
        for (uint256 c = 0xe0000; c <= 0xe007f; ++c) {
            _same(c, OK);
        }
        // hidden ASCII: "report" followed by the tag letter of "x" looks like "report"
        bytes memory hidden = bytes.concat("report", _utf8(0xe0078));
        assertTrue(textProbe.name(hidden));
        assertEq(textProbe.text(hidden), OK);
        uint24[4] memory fillers = [uint24(0x115f), 0x1160, 0x3164, 0xffa0];
        for (uint256 i; i < fillers.length; ++i) {
            _same(fillers[i], OK);
        }
        uint24[12] memory bidi = [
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
            0x2069
        ];
        for (uint256 i; i < bidi.length; ++i) {
            _same(bidi[i], OK);
        }
        _same(0xfffd, OK);
        _same(0xfffc, OK);
        _same(0x200b, OK);
        _same(0xfeff, OK);
    }
}
