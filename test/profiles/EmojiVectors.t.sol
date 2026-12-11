// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {FilesName} from "../../src/profiles/FilesNameRule.sol";
import {TopicProfile} from "../../src/profiles/TopicProfile.sol";
import {TopicTables} from "../../src/profiles/TopicTables.sol";

/// The three grammars over calldata.
contract EmojiProbe {
    function word(bytes calldata w) external pure returns (uint256) {
        return TopicProfile.wordRefusal(w);
    }

    function text(bytes calldata x) external pure returns (uint256) {
        return TopicProfile.textRefusal(x);
    }

    function name(bytes calldata d) external pure returns (bool) {
        return FilesName.valid(d);
    }
}

/// @notice What the chain does with emoji, as vectors: each string against `text/1` (a label, a comment),
///         `files-name/3` (a file or folder name) and `topic-word/1` (a word of a path, which is an id). James,
///         2026-12-10: "Emojis are important and we should ensure they work correctly. Maybe no in IDs but
///         definitely in display names and elsewhere." The same strings are run by the SDK and the client.
///
///         The picture these vectors hold:
///         - A text and a name admit every emoji sequence here except one: a text refuses the tag characters, so
///           the flags of England, Scotland and Wales (a black flag, tag letters, a cancel tag) are refused in a
///           label or a comment. A name admits them.
///         - A word admits a single emoji, a skin tone, a flag made of two regional indicators and a keycap
///           without its style mark. It refuses the zero-width joiner, the variation selectors and the tag
///           characters (code 7): a writer folds first, and the fold removes them, so a joined emoji becomes its
///           parts as a word. That is the ruling ("maybe not in IDs").
///         - Neither a text nor a name checks that a sequence is well formed: a joiner between two letters, a
///           style mark after a letter and (in a name) a lone tag letter are all admitted.
///         - A name admits 3,913 code points that a text refuses, the invisible tag characters and the Hangul
///           fillers among them (`test_a_name_admits_invisible_characters_a_text_refuses`). Neither side has a
///           technical reason for the difference: the two lists were written at different times. James,
///           2026-12-10: "I don't want to police text or content unless there's a good technical reason for it
///           like URI syntax". Every refusal of the three grammars is under review on that test, and these
///           vectors are expected to change with it (the flag of Scotland admitted in a text).
contract EmojiVectorsTest is Test {
    uint256 internal constant OK = 0;
    uint256 internal constant WORD_REFUSED_SCALAR = 7; // a scalar of the refused table
    uint256 internal constant WORD_LENGTH = 1; // empty or longer than 255 bytes
    uint256 internal constant TEXT_REFUSED_SCALAR = 23; // a scalar of the refused table
    uint256 internal constant TEXT_LENGTH = 20; // empty or longer than 255 bytes

    EmojiProbe internal probe;

    function setUp() public {
        probe = new EmojiProbe();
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
        assertEq(probe.text(s), text, string.concat(label, ": text/1"));
        assertEq(probe.name(s), name, string.concat(label, ": files-name/3"));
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
        _is(
            "woman technologist",
            _s([uint24(0x1f469), 0x200d, 0x1f4bb, 0, 0, 0, 0]),
            OK,
            true,
            WORD_REFUSED_SCALAR
        );
        // family of four: four people and three joiners, 25 bytes
        assertEq(_family().length, 25);
        _is("family", _family(), OK, true, WORD_REFUSED_SCALAR);
        // rainbow flag: white flag, style mark, joiner, rainbow
        _is(
            "rainbow flag",
            _s([uint24(0x1f3f3), 0xfe0f, 0x200d, 0x1f308, 0, 0, 0]),
            OK,
            true,
            WORD_REFUSED_SCALAR
        );
        // pirate flag: black flag, joiner, skull and crossbones, style mark
        _is(
            "pirate flag",
            _s([uint24(0x1f3f4), 0x200d, 0x2620, 0xfe0f, 0, 0, 0]),
            OK,
            true,
            WORD_REFUSED_SCALAR
        );
        // flag of Japan: two regional indicators
        _is("flag of Japan", _s([uint24(0x1f1ef), 0x1f1f5, 0, 0, 0, 0, 0]), OK, true, OK);
        // keycap one: the digit, the style mark, the enclosing keycap
        _is("keycap", _s([uint24(0x31), 0xfe0f, 0x20e3, 0, 0, 0, 0]), OK, true, WORD_REFUSED_SCALAR);
    }

    /// The one sequence a text refuses: a flag spelled with tag characters. A name admits it.
    function test_a_text_refuses_the_flag_of_scotland_and_a_name_admits_it() public view {
        bytes memory scotland =
            _s([uint24(0x1f3f4), 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f]);
        assertEq(scotland.length, 28);
        _is("flag of Scotland", scotland, TEXT_REFUSED_SCALAR, true, WORD_REFUSED_SCALAR);
        // the black flag alone is admitted everywhere: the tag characters are what is refused
        _is("black flag", _utf8(0x1f3f4), OK, true, OK);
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
        _is("255 bytes", at, OK, true, WORD_REFUSED_SCALAR);
        bytes memory over = bytes.concat(pad, "a", _family());
        assertEq(over.length, 256);
        _is("256 bytes", over, TEXT_LENGTH, false, WORD_LENGTH);
    }

    /// The parts, one at a time. A word admits each emoji alone and refuses each of the three kinds of invisible
    /// glue; a text and a name admit the joiner and the style mark anywhere, whether or not an emoji is beside them.
    function test_the_parts() public view {
        _is("heart alone", _utf8(0x2764), OK, true, OK);
        _is("thumbs up alone", _utf8(0x1f44d), OK, true, OK);
        _is("skin tone alone", _utf8(0x1f3fd), OK, true, OK);
        _is("regional indicator alone", _utf8(0x1f1ef), OK, true, OK);
        _is("skull and crossbones alone", _utf8(0x2620), OK, true, OK);
        _is("keycap without its style mark", bytes.concat("1", _utf8(0x20e3)), OK, true, OK);
        _is("a joiner between letters", bytes.concat("a", _utf8(0x200d), "b"), OK, true, 7);
        _is("a style mark after a letter", bytes.concat("a", _utf8(0xfe0f)), OK, true, 7);
        _is("a tag letter after a letter", bytes.concat("a", _utf8(0xe0067)), 23, true, 7);
    }

    /// A difference, held here so that a change of either rule changes this test: `files-name/3` refuses a
    /// hand-written list of invisible characters (ported from the 2026-09 naming experiment, which kept the tag
    /// characters so that a flag could be a name), while `text/1` refuses a class derived from Unicode's
    /// properties. So a name admits 3,913 code points a text refuses, and among them are characters nobody can
    /// see: the tag block (U+E0000 to U+E007F, whose letters can spell hidden ASCII), the Hangul fillers (U+115F,
    /// U+1160, U+3164, U+FFA0), two invisible Khmer vowels, the shorthand and musical format controls, and the
    /// reserved default-ignorable code points.
    function test_a_name_admits_invisible_characters_a_text_refuses() public view {
        bytes memory t = TopicTables.REFUSED_TEXT;
        uint256 total;
        for (uint256 r; r < t.length; r += 6) {
            uint256 lo =
                (uint256(uint8(t[r])) << 16) | (uint256(uint8(t[r + 1])) << 8) | uint8(t[r + 2]);
            uint256 hi = (uint256(uint8(t[r + 3])) << 16) | (uint256(uint8(t[r + 4])) << 8)
                | uint8(t[r + 5]);
            for (uint256 c = lo; c <= hi; ++c) {
                if (c >= 0xd800 && c <= 0xdfff) continue;
                if (probe.name(bytes.concat("a", _utf8(c), "b"))) ++total;
            }
        }
        assertEq(total, 3913);
        // hidden ASCII: "report" followed by the tag letters of "x" is a name, and it looks like "report"
        assertTrue(probe.name(bytes.concat("report", _utf8(0xe0078))));
        // the four Hangul fillers, each invisible
        uint24[4] memory fillers = [uint24(0x115f), 0x1160, 0x3164, 0xffa0];
        for (uint256 i; i < fillers.length; ++i) {
            assertTrue(probe.name(bytes.concat("a", _utf8(fillers[i]), "b")));
            assertEq(probe.text(bytes.concat("a", _utf8(fillers[i]), "b")), TEXT_REFUSED_SCALAR);
        }
    }
}
