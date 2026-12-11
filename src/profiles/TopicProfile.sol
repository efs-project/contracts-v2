// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FilesName} from "./FilesNameRule.sol";
import {TopicNfc} from "./TopicNfc.sol";
import {TopicTables} from "./TopicTables.sol";

/// A Topics-profile rule refused the record; `code` is listed on `TopicProfile.wordRefusal` (1-4, 6, 7 and 9; 5 is
/// unused), `TopicWordRule` (8), `TopicRule` (10-13), `TopicProfile.textRefusal` (20-23) and `TextRule` (24).
error E_TOPIC_REFUSED(uint8 code); // none

/// @title TopicProfile — the grammars of the Topics Types (docs/TAG-DESIGN.md §1, §8; design §12.5)
/// @notice Three NATIVE Types beside the Files profile, registered at genesis with it: `topic-word/1` (a word's page,
///         which is also the root-level topic `/<word>`), `topic/1` (a path of two or more words) and `text/1` (a
///         short display string, the value of a label). This library holds the two byte grammars; the two tables
///         of refused code points are generated (`TopicTables`, by `tools/unicode-tables.mjs`; the word table from
///         the Unicode Character Database); the rules (`TopicWordRule`, `TextRule`) call the grammars.
///
///         The two grammars answer to different tests. A word is an id, so the chain refuses every spelling but
///         one (the paragraph below). A text is shown, never looked up by, so `textRefusal` refuses only what has a
///         technical reason or a standard behind it and keeps everything else as written (James, 2026-12-10: "I
///         don't want to police text or content unless there's a good technical reason for it like URI syntax or
///         something", and "Visible text should definitely be as raw as we can keep it"). One refusal is the
///         owner's ruling and not a standard's: a short text is one line (James, 2026-12-11: "No line breaks in
///         short texts", and "Line breaks and markdown and such in later dev is good when we have time to design it
///         and the UI better"; the whole sentence is in design §12.5).
///
///         Nothing is normalized: the chain never changes a byte. Folding (lower case in every script, the
///         compatibility forms, NFC) is what a writer does before it sends a word. The chain refuses a word that is not
///         its own NFC (`TopicNfc`), and refuses, code point by code point, everything a folded word can never contain:
///         every code point Unicode 18.0 assigns that folding would change (a capital of any cased script, a full-width
///         or other compatibility form), every control, format, invisible, private-use and noncharacter code point, and
///         every other assigned code point that is not a letter, a mark, a number or an emoji (punctuation, symbols,
///         spaces; the rules and the 93 exceptions are `tools/unicode/README.md`). So a writer that skips the fold is
///         refused, whoever it is, and two spellings that fold alike are never both words. A code point Unicode 18.0
///         does not assign is admitted (James, 2026-12-10: "Definitely admit as it would be really cruel to people or
///         agents 50 years from now using new languages that can't be used in EFS"): a later script or emoji becomes a
///         word with no change to the chain, and the cost is that the chain cannot refuse a capital letter Unicode adds
///         after 18.0.
/// @dev Internal only; no storage, no immutables (the profile immutables gate, `tools/checks.mjs`). Pure over
///      calldata: one byte at a time on the ASCII path (one bitmap test), one calldata word per multi-byte scalar
///      (`FilesName.scalar`, the strict decoder `files-name/3` ships, unchanged since `files-name/2`: no overlong
///      form, no surrogate, nothing above U+10FFFF, no stray continuation byte, no truncated sequence), and for each
///      such scalar a binary search of its table (sorted, disjoint ranges: at most 11 probes of `REFUSED_WORD`, 5
///      of `REFUSED_TEXT`). A table is copied into memory at the first non-ASCII scalar, so an ASCII word or text
///      never pays for it.
library TopicProfile {
    /// The longest word and the longest text, in bytes.
    uint256 internal constant WORD_MAX = 255;
    uint256 internal constant TEXT_MAX = 255;
    /// Bit c set for an ASCII byte a word admits: exactly the 39 characters `a`-`z`, `0`-`9`, `-`, `_` and `.`
    /// (James, 2026-11-26: "? # etc shouldn't be allowed as they are literally urlencode protected params. Nothing
    /// that breaks URLs.", and later "I only care about URI safety and us having some delimiters we can use for URL
    /// syntax"). Every other ASCII byte is refused: `A`-`Z`, space, the C0 controls (ASCII whitespace U+0009-000D
    /// among them), DEL, `/`, `\`, `~` and every other punctuation character, so a word never needs escaping in a
    /// link and leaves every delimiter free (`c++` and `c#` are not words).
    uint256 internal constant WORD_ASCII_OK = 0x7fffffe8000000003ff600000000000;
    /// Bit c set for an ASCII byte a text admits: 0x20..0x7e and tab (0x09), the one control a text holds. Clear
    /// for the other C0 controls (LF 0x0a and CR 0x0d among them: a text is one line) and DEL.
    uint256 internal constant TEXT_ASCII_OK = 0x7fffffffffffffffffffffff00000200;
    /// Bit c set for `0-9a-f` (the address-shaped word of rule 6).
    uint256 internal constant HEX_LOWER = 0x7e0000000003ff000000000000;

    /// Is the non-ASCII scalar `s` refused in a word (`TopicTables.REFUSED_WORD`)? For tests and vectors.
    function refusedInWord(uint256 s) internal pure returns (bool) {
        (bool refused,,) = _wordRow(TopicTables.REFUSED_WORD, s);
        return refused;
    }

    /// Is the non-ASCII scalar `s` refused in a text (`TopicTables.REFUSED_TEXT`)? For tests and vectors.
    function refusedInText(uint256 s) internal pure returns (bool) {
        return _refused(TopicTables.REFUSED_TEXT, s);
    }

    /// The `topic-word/1` grammar. Returns 0 when `w` is admitted, else the first refusal in this order: 1 empty or
    /// longer than 255 bytes; then, scanning in order, whichever comes first of 2 malformed UTF-8 (an overlong form, a
    /// surrogate U+D800..U+DFFF, a value above U+10FFFF, a stray continuation byte or a truncated sequence), 3 an ASCII
    /// byte outside the 39 of `WORD_ASCII_OK` (`a`-`z`, `0`-`9`, `-`, `_`, `.`; so `A`-`Z`, space, a control, `/`, `\`,
    /// `~` and all other punctuation) and 7 a scalar of `TopicTables.REFUSED_WORD` (so no Unicode whitespace at all:
    /// ASCII whitespace is code 3, the rest code 7); then 14 the word is not in Unicode Normalization Form C
    /// (`TopicNfc.isNfc`: marks out of canonical order, or a sequence that has a composed form, as `e` followed by
    /// U+0301; a word of ASCII only is always in NFC and is not checked); then 4 the word ends with `.` (link trimming:
    /// an auto-linker drops a full stop after a pasted link; the tag design session's proposal, not a ruling; it also
    /// refuses `.` and `..`, the dot-segments a URL resolver removes); then 9 the word starts with `-` (it keeps
    /// `-word` free to mean "not" in EFS link syntax; the tag design session's default applied by the integration
    /// owner, not the founder's words; a `-` elsewhere is admitted); then 6 it is `0x` followed by exactly 40
    /// characters of `0-9a-f` (it would read as an address: an address is a tag's target or a home, never a word). Code
    /// 5 (once "starts with `~`") is unused and never reused: a `~` is a code 3 refusal wherever it stands. Code 8 is
    /// `TopicWordRule`'s (refs present), so the new shape rule is 9; codes 10 to 13 are `TopicRule`'s, so the normal
    /// form is 14. Rules 4, 9 and 6 apply to every word, not only the first of a path, because every word has a
    /// root-level page.
    function wordRefusal(bytes calldata w) internal pure returns (uint256) {
        uint256 n = w.length;
        if (n == 0 || n > WORD_MAX) return 1;
        bytes memory table; // loaded at the first non-ASCII scalar
        bool wide; // a non-ASCII scalar was seen
        // the stretch of admitted scalars the last table search found (empty at first): a word is mostly of one
        // script, so most of its scalars fall in the stretch of the one before and need no search
        uint256 okLo = 1;
        uint256 okHi;
        uint256 i;
        while (i < n) {
            uint256 b;
            assembly ("memory-safe") {
                b := byte(0, calldataload(add(w.offset, i)))
            }
            if (b < 0x80) {
                if ((WORD_ASCII_OK >> b) & 1 == 0) return 3;
                unchecked {
                    ++i;
                }
            } else {
                (uint32 s, uint256 width) = FilesName.scalar(w, i, n);
                if (width == 0) return 2;
                if (!wide) {
                    table = TopicTables.REFUSED_WORD;
                    wide = true;
                }
                if (s < okLo || s > okHi) {
                    bool refused;
                    (refused, okLo, okHi) = _wordRow(table, s);
                    if (refused) return 7;
                }
                unchecked {
                    i += width;
                }
            }
        }
        if (wide && !TopicNfc.isNfc(w)) return 14;
        return _shape(w, n);
    }

    /// The `text/1` grammar: a text is 1 to 255 bytes of RFC 9839 Unicode Assignables, less the four line breaks
    /// (LF, CR, U+2028, U+2029). The bytes are well-formed UTF-8. RFC 9839 (Unicode Character Repertoire Subsets)
    /// section 4.3, "Unicode Assignables", is every scalar but the legacy controls and the noncharacters. Returns 0
    /// when `x` is admitted, else the first refusal:
    /// - 20 empty or longer than 255 bytes (the Type's shape: a short string);
    /// - then, scanning in order, whichever comes first of
    ///   - 21 malformed UTF-8 (as `wordRefusal` code 2);
    ///   - 22 a control other than tab: C0 U+0000..U+0008 and U+000A..U+001F, DEL U+007F, or C1 U+0080..U+009F (NEL
    ///     U+0085 among them). RFC 9839 excludes them all but LF U+000A and CR U+000D, and those two are refused as
    ///     line breaks (below);
    ///   - 23 U+2028 LINE SEPARATOR or U+2029 PARAGRAPH SEPARATOR, the other two line breaks (below); or a
    ///     noncharacter (U+FDD0..U+FDEF and U+xFFFE, U+xFFFF of every plane): the Unicode Standard reserves them for
    ///     internal use and guarantees they will never be characters, so refusing them can never refuse a later
    ///     language.
    /// The four line breaks (LF, CR, U+2028, U+2029) are refused by the owner's ruling that a short text is one
    /// line; line breaks come with the later, designed multi-line text Type.
    /// Everything else is admitted and stored as written: tab U+0009 (the only control a text admits: it is not a
    /// line break and RFC 9839 keeps it), `/`, spaces of every kind, capitals, punctuation, symbols, emoji sequences
    /// with their joiners, variation selectors and tag characters, bidirectional controls, every other format or
    /// default-ignorable code point (soft hyphen, zero-width space, word joiner, U+FEFF, the Hangul fillers, the
    /// Arabic number signs), U+FFFC, U+FFFD, private use and code points Unicode has not assigned. The refused
    /// scalars from U+0080 are `TopicTables.REFUSED_TEXT` (the C1 block is in it and answers 22), and they are
    /// exactly the scalars a name refuses there (`FilesName.excluded`).
    ///
    /// The duty this leaves with whoever shows a text. The chain stores a text as its author wrote it and does not
    /// make it safe to show. A text may hold a tab, direction controls and characters nobody can see, but no line
    /// break. Whoever puts a text somewhere else must still escape it for that place: HTML, a JSON string, an HTTP
    /// header, a log line, a terminal, or a prompt given to a model. A `text/1` cannot start a new header or a new
    /// log entry, since it holds no line break, but a later text Type will hold line breaks, so a consumer escapes
    /// now.
    ///
    /// A reader that shows a stored text beside other text does two things. (1) It draws every stored text in its own
    /// isolating element (HTML `bdi`, or `dir="auto"` with `unicode-bidi: isolate`). (2) It balances the text for
    /// display: it opens what the text closes without opening and closes what the text opens without closing (the
    /// direction controls U+202A to U+202E and U+2066 to U+2069). The balancing marks are added to the drawn copy
    /// only; nothing is removed and the stored bytes are unchanged. Isolation alone is not enough: measured in
    /// Chromium, Firefox and WebKit on 2026-12-11, a text holding a lone U+2069 followed by U+202E, drawn inside a
    /// `bdi` element, ends the isolation early and reverses the words after it, while an unclosed U+202E or U+2067
    /// alone is held. This is a browser measurement, not what UAX #9 requires (UAX #9 says an unmatched U+2069 is
    /// ignored).
    function textRefusal(bytes calldata x) internal pure returns (uint256) {
        uint256 n = x.length;
        if (n == 0 || n > TEXT_MAX) return 20;
        bytes memory table; // loaded at the first scalar above the C1 controls
        uint256 i;
        while (i < n) {
            uint256 b;
            assembly ("memory-safe") {
                b := byte(0, calldataload(add(x.offset, i)))
            }
            if (b < 0x80) {
                if ((TEXT_ASCII_OK >> b) & 1 == 0) return 22;
                unchecked {
                    ++i;
                }
            } else {
                (uint32 s, uint256 width) = FilesName.scalar(x, i, n);
                if (width == 0) return 21;
                // the strict decoder gives no multi-byte scalar below U+0080, so this is exactly the C1 block
                if (s <= 0x9f) return 22;
                if (table.length == 0) table = TopicTables.REFUSED_TEXT;
                if (_refused(table, s)) return 23;
                unchecked {
                    i += width;
                }
            }
        }
        return 0;
    }

    /// Rules 4, 9 and 6, in that order, on a word whose bytes already passed (the whole-word shapes).
    function _shape(bytes calldata w, uint256 n) private pure returns (uint256) {
        if (w[n - 1] == ".") return 4;
        if (w[0] == "-") return 9;
        uint256 head;
        assembly ("memory-safe") {
            head := calldataload(w.offset)
        }
        if (n == 42 && head >> 240 == 0x3078) {
            for (uint256 i = 2; i < 42; ++i) {
                uint256 c;
                assembly ("memory-safe") {
                    c := byte(0, calldataload(add(w.offset, i)))
                }
                if ((HEX_LOWER >> c) & 1 == 0) return 0;
            }
            return 6;
        }
        return 0;
    }

    /// Is `s` in the text table (`TopicTables.REFUSED_TEXT`, in memory)? Rows are six bytes, `lo (3) ‖ hi (3)`, an
    /// inclusive range of scalars, sorted and disjoint: a binary search for the last row whose `lo` is at or below
    /// `s`, then one test against its `hi`. A load reads up to 26 bytes past the table's end, which only the unused
    /// low bytes of the word see.
    function _refused(bytes memory table, uint256 s) private pure returns (bool r) {
        assembly ("memory-safe") {
            let base := add(table, 32)
            let lo := 0
            let hi := div(mload(table), 6)
            // the first row whose lo is above s
            for {} lt(lo, hi) {} {
                let mid := shr(1, add(lo, hi))
                switch gt(shr(232, mload(add(base, mul(mid, 6)))), s)
                case 1 { hi := mid }
                default { lo := add(mid, 1) }
            }
            if lo {
                r := iszero(gt(s, and(shr(208, mload(add(base, mul(sub(lo, 1), 6)))), 0xffffff)))
            }
        }
    }

    /// Is `s` in the word table (`TopicTables.REFUSED_WORD`, in memory)? As `_refused`, with one more form of row:
    /// a scalar needs 21 bits, and the top bit of a row's `lo` field set means the row is every second scalar from
    /// `lo` to `hi` (capitals that alternate with their small letters: U+0100, U+0102, ...), so `s` is refused when
    /// it is in the span and an even distance from `lo`. When `s` is admitted, `[okLo, okHi]` is a stretch of
    /// admitted scalars around it: the whole gap between two rows, or `s` alone inside a step row.
    function _wordRow(bytes memory table, uint256 s)
        private
        pure
        returns (bool refused, uint256 okLo, uint256 okHi)
    {
        assembly ("memory-safe") {
            let base := add(table, 32)
            let n := div(mload(table), 6)
            let lo := 0
            let hi := n
            // the first row whose lo (the flag masked off) is above s
            for {} lt(lo, hi) {} {
                let mid := shr(1, add(lo, hi))
                switch gt(and(shr(232, mload(add(base, mul(mid, 6)))), 0x7fffff), s)
                case 1 { hi := mid }
                default { lo := add(mid, 1) }
            }
            // the gap s would be in if no row holds it: from the row before (or U+0080) to the row after (or the
            // last scalar)
            okLo := 0x80
            okHi := 0x10ffff
            if lt(lo, n) {
                okHi := sub(and(shr(232, mload(add(base, mul(lo, 6)))), 0x7fffff), 1)
            }
            if lo {
                let row := shr(208, mload(add(base, mul(sub(lo, 1), 6))))
                let rowHi := and(row, 0xffffff)
                okLo := add(rowHi, 1)
                if iszero(gt(s, rowHi)) {
                    // inside the row's span: refused, unless the row is a step row (bit 47) and s is one it skips
                    refused := 1
                    if shr(47, row) { refused := iszero(and(sub(s, shr(24, row)), 1)) }
                    okLo := s
                    okHi := s
                }
            }
        }
    }
}
