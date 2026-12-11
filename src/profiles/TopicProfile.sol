// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {FilesName} from "./FilesNameRule.sol";
import {NfcTables} from "./NfcTables.sol";
import {TopicContextTables} from "./TopicContextTables.sol";
import {TopicNfc} from "./TopicNfc.sol";
import {TopicTables} from "./TopicTables.sol";

/// A Topics-profile rule refused the record; `code` is listed on `TopicProfile.wordRefusal` (1-4, 6, 7, 9, 14 and
/// 15; 5 is unused), `TopicWordRule` (8), `TopicRule` (10-13), `TopicProfile.textRefusal` (20-23) and `TextRule` (24).
error E_TOPIC_REFUSED(uint8 code); // none

/// The word grammar needed its context table (`TopicProfile.createContextTable`) and the account at `table` does
/// not hold it: its code is not the table's length. The contract that asked was put in place without its constructor
/// (its runtime code copied to an address), so it has no table; a word that needs no table answer is still judged.
/// Never a refusal of the word: the word was not judged.
error E_TOPIC_NO_TABLE(address table); // none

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
///
///         Three kinds of scalar in a word are judged by what stands around them and never by the word table
///         (docs/design/emoji-ids.md §2): the joiners U+200D and U+200C, and the tag characters a flag holds (the
///         tag digits U+E0030 to U+E0039, the small tag letters U+E0061 to U+E007A and the end tag U+E007F). Each
///         is admitted only where it shows, so that a joined emoji, a flag spelled with tag characters, a Persian
///         word and an Indic conjunct each keep the one spelling they have, and refused (code 15) everywhere else.
///         The variation selectors U+FE0F and U+FE0E and every other tag character stay scalars of the word table
///         (code 7).
/// @dev Internal only; no storage, no immutables (the profile immutables gate, `tools/checks.mjs`). `textRefusal` is
///      pure over calldata. `wordRefusal` is too, except for a word that holds a joiner in a context that needs the
///      pictograph or the joining table: those two tables are the code of a second contract, the context table
///      (`createContextTable`), and are read with EXTCODECOPY. One byte at a time on the ASCII path (one bitmap
///      test), one calldata word per multi-byte scalar (`FilesName.scalar`, the strict decoder `files-name/3` ships,
///      unchanged since `files-name/2`: no overlong form, no surrogate, nothing above U+10FFFF, no stray continuation
///      byte, no truncated sequence), and for each such scalar a binary search of its table (sorted, disjoint
///      ranges: at most 11 probes of `REFUSED_WORD`, 5 of `REFUSED_TEXT`). A table is copied into memory at the
///      first scalar that needs it, so an ASCII word or text never pays for one, and a word with no joiner never
///      reads the context table.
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

    /// The two joiners (ZERO WIDTH NON-JOINER, ZERO WIDTH JOINER), adjacent code points.
    uint256 internal constant ZWNJ = 0x200c;
    uint256 internal constant ZWJ = 0x200d;
    /// WAVING BLACK FLAG: alone a pictograph like any other; followed by a tag character, the start of a flag.
    uint256 internal constant BLACK_FLAG = 0x1f3f4;
    /// CANCEL TAG, the end of a flag (the last of the tag characters U+E0020..U+E007F).
    uint256 internal constant TAG_END = 0xe007f;
    /// The skin tones (EMOJI MODIFIER FITZPATRICK TYPE-1-2 to TYPE-6).
    uint256 internal constant TONE_LO = 0x1f3fb;
    uint256 internal constant TONE_HI = 0x1f3ff;
    /// Canonical combining class 9: a virama. No scalar of `NfcTables.PROPS` at or above `VIRAMA_END` has it (the
    /// highest virama of Unicode 18.0 is U+1612F; from U+1F000 stand the pictographs), so the scan does not copy that
    /// table to ask it of an emoji. `test/profiles/EmojiIds.t.sol` holds the claim against the table.
    uint256 internal constant VIRAMA = 9;
    uint256 internal constant VIRAMA_END = 0x1f000;
    /// Joining_Type as `TopicContextTables.JOINING` holds it; 0 is every other scalar (Non_Joining, Join_Causing).
    uint256 internal constant DUAL = 1;
    uint256 internal constant LEFT = 2;
    uint256 internal constant RIGHT = 3;
    uint256 internal constant TRANSPARENT = 4;
    /// The context table's code: a STOP byte, then `PICTOGRAPH`, then `JOINING` (4,633 bytes).
    uint256 internal constant CONTEXT_TABLE_BYTES =
        1 + TopicContextTables.PICTOGRAPH_BYTES + TopicContextTables.JOINING_BYTES;

    /// Creates the context table: a contract whose code is `0x00 ‖ PICTOGRAPH ‖ JOINING` (`TopicContextTables`). The
    /// first byte is STOP, so a call to it runs nothing, returns nothing and changes nothing; it holds no
    /// SELFDESTRUCT that could run, so its code never changes. For a constructor only, and as the constructor's
    /// FIRST creation: a contract's nonce is 1 when its constructor starts (EIP-161), so the table lands at the
    /// CREATE address of (this contract, nonce 1), which is where `contextTableOf` looks for it at run time. Reverts
    /// `E_TOPIC_NO_TABLE` when the creation fails, when it did not land there (an earlier creation in the same
    /// constructor, or a chain whose contracts start at nonce 0), or when the code is not the stated length.
    ///
    /// It also holds the word table to what the scan relies on (`wordRefusal` remembers a stretch of admitted
    /// scalars and passes the next scalar of that stretch without a look): `TopicTables.REFUSED_WORD` refuses the
    /// two joiners and every tag character of a flag, so no stretch holds one. A build whose table admits one of
    /// them cannot be deployed (the constructor stops with a panic), instead of passing that scalar unjudged.
    /// @dev The creation code is ten bytes, `61 <length, 2 bytes> 80 60 0a 3d 39 3d f3` (copy what follows to memory
    ///      0 and return it), then the table. It is assembled with plain word copies so that the bytes of this
    ///      function are the same on every build target (no MCOPY; compat/id-code.json).
    function createContextTable() internal returns (address table) {
        bytes memory p = TopicContextTables.PICTOGRAPH;
        bytes memory j = TopicContextTables.JOINING;
        assembly ("memory-safe") {
            let pBytes := mload(p)
            let jBytes := mload(j)
            let start := mload(0x40)
            // the creation code, then the STOP byte (the 22 low bytes of this word are zero)
            mstore(
                start,
                shl(176, or(0x61000080600a3d393df3, shl(56, add(add(pBytes, jBytes), 1))))
            )
            let to := add(start, 11)
            for { let k := 0 } lt(k, pBytes) { k := add(k, 32) } {
                mstore(add(to, k), mload(add(add(p, 32), k)))
            }
            to := add(to, pBytes)
            for { let k := 0 } lt(k, jBytes) { k := add(k, 32) } {
                mstore(add(to, k), mload(add(add(j, 32), k)))
            }
            table := create(0, start, add(add(pBytes, jBytes), 11))
        }
        if (table != contextTableOf(address(this)) || table.code.length != CONTEXT_TABLE_BYTES) {
            revert E_TOPIC_NO_TABLE(table);
        }
        assert(refusesContextScalars(TopicTables.REFUSED_WORD));
    }

    /// Does the word table `wordTable` refuse every scalar the scan judges by context: U+200C, U+200D, the tag
    /// digits, the small tag letters and the end tag? `createContextTable` asks it of `TopicTables.REFUSED_WORD`.
    function refusesContextScalars(bytes memory wordTable) internal pure returns (bool) {
        for (uint256 s = ZWNJ; s <= TAG_END; s = s == ZWJ ? 0xe0030 : s + 1) {
            if (s <= ZWJ || s == TAG_END || _flagTag(s)) {
                (bool refused,,) = _wordRow(wordTable, s);
                if (!refused) return false;
            }
        }
        return true;
    }

    /// Where the context table of `creator` is: the CREATE address of (`creator`, nonce 1), the last 20 bytes of
    /// `keccak256(0xd6 0x94 ‖ creator ‖ 0x01)`. No storage and no immutable holds it, so a rule's runtime code is the
    /// same bytes at every address and on every chain.
    function contextTableOf(address creator) internal pure returns (address table) {
        assembly ("memory-safe") {
            mstore(
                0,
                or(
                    0xd694000000000000000000000000000000000000000001000000000000000000,
                    shl(80, and(creator, 0xffffffffffffffffffffffffffffffffffffffff))
                )
            )
            table := and(keccak256(0, 23), 0xffffffffffffffffffffffffffffffffffffffff)
        }
    }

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
    /// `~` and all other punctuation), 15 a joiner or a tag character out of context (below) and 7 a scalar of
    /// `TopicTables.REFUSED_WORD` (so no Unicode whitespace at all: ASCII whitespace is code 3, the rest code 7); then
    /// 14 the word is not in Unicode Normalization Form C (`TopicNfc.isNfc`: marks out of canonical order, or a
    /// sequence that has a composed form, as `e` followed by U+0301; a word of ASCII only is always in NFC and is not
    /// checked); then 4 the word ends with `.` (link trimming: an auto-linker drops a full stop after a pasted link;
    /// the tag design session's proposal, not a ruling; it also refuses `.` and `..`, the dot-segments a URL resolver
    /// removes); then 9 the word starts with `-` (it keeps `-word` free to mean "not" in EFS link syntax; the tag
    /// design session's default applied by the integration owner, not the founder's words; a `-` elsewhere is
    /// admitted); then 6 it is `0x` followed by exactly 40 characters of `0-9a-f` (it would read as an address: an
    /// address is a tag's target or a home, never a word). Code 5 (once "starts with `~`") is unused and never
    /// reused: a `~` is a code 3 refusal wherever it stands. Code 8 is `TopicWordRule`'s (refs present), so the new
    /// shape rule is 9; codes 10 to 13 are `TopicRule`'s, so the normal form is 14 and the context rule 15. Rules 4,
    /// 9 and 6 apply to every word, not only the first of a path, because every word has a root-level page.
    ///
    /// Code 15 (docs/design/emoji-ids.md §2). A joiner, or a tag character a flag holds, is never looked up in the
    /// word table; it is judged where the scan meets it, in the word as it stands. The JS twin of this scan is
    /// `tools/unicode/word-chain.mjs`, and the two give the same code for every word.
    /// - U+200D or U+200C as the first scalar of the word is refused.
    /// - U+200D or U+200C is admitted directly after a virama (a scalar of canonical combining class 9, read from
    ///   `NfcTables.PROPS`), whatever follows it, the end of the word included (RFC 5892 appendix A.1 and A.2).
    /// - U+200D is also admitted between pictographs (R1): directly after it stands a pictograph, and before it a
    ///   pictograph, or a skin tone (U+1F3FB..U+1F3FF) that directly follows a pictograph, or the end tag U+E007F
    ///   (the scan passes an end tag only as the end of a flag). A pictograph is a scalar of
    ///   `TopicContextTables.PICTOGRAPH` (Extended_Pictographic).
    /// - U+200C is also admitted where `(L or D) T* U+200C T* (R or D)` matches around it: back over any number of
    ///   Transparent scalars stands a Left_Joining or Dual_Joining one, and forward over any number of Transparent
    ///   scalars a Right_Joining or Dual_Joining one (`TopicContextTables.JOINING`).
    /// - A tag digit (U+E0030..U+E0039), a small tag letter (U+E0061..U+E007A) or the end tag (U+E007F) is admitted
    ///   only inside a flag: `U+1F3F4, then 3 to 7 tag digits or small tag letters, then U+E007F`. The flag is read
    ///   when the scan meets U+1F3F4 followed by one of those tag characters; when it is not that shape, its first
    ///   tag character is the scalar refused. U+1F3F4 followed by anything else is an ordinary scalar. Every other
    ///   tag character (a capital tag letter among them) is a scalar of the word table, code 7.
    /// The scalars a context looks forward at are only looked at, whether or not the scan will admit them, and
    /// nothing is read at or past a malformed byte: the scan judges each scalar in its turn (so a joiner before
    /// malformed bytes is refused with 15 when it needed what follows, and a joiner the virama rule admits is
    /// followed by code 2).
    ///
    /// `creator` is the contract that created the context table as its first creation (`createContextTable`): the
    /// rule passes its own address, and so does a harness that created one in its constructor; any caller may pass
    /// a deployed `TopicWordRule`. The table's address is derived (`contextTableOf`) and its code read only when a
    /// joiner needs a pictograph or a joining answer; then a table that is not there reverts `E_TOPIC_NO_TABLE`.
    /// @dev Linear in the word's length. The scan moves forward only. A joiner looks at most two scalars back and
    ///      one forward, except the joining rule, which walks the run of Transparent scalars on each side of a
    ///      U+200C: a run is walked back only from a U+200C directly after it and forward only from one directly
    ///      before it, and a run with a U+200C on both sides ends the scan (the first U+200C is refused), so no
    ///      scalar is walked twice. A flag is read once and the scan continues after its end tag.
    function wordRefusal(bytes calldata w, address creator) internal view returns (uint256) {
        uint256 n = w.length;
        if (n == 0 || n > WORD_MAX) return 1;
        bytes memory table; // loaded at the first non-ASCII scalar
        bool wide; // a non-ASCII scalar was seen
        // the stretch of admitted scalars the last table search found (empty at first): a word is mostly of one
        // script, so most of its scalars fall in the stretch of the one before and need no search. It never holds a
        // scalar that is judged by context, so those always come to the branch below: the word table refuses the
        // joiners and a flag's tag characters (`createContextTable` holds it to that), and the stretch is cut at
        // the black flag.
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
                    if (s >= ZWNJ) {
                        if (s <= ZWJ) {
                            if (!_joinerShows(w, i, n, s, creator)) return 15;
                            unchecked {
                                i += 3;
                            }
                            continue;
                        }
                        // a tag character of a flag that no flag took
                        if (s == TAG_END || _flagTag(s)) return 15;
                    }
                    bool refused;
                    (refused, okLo, okHi) = _wordRow(table, s);
                    if (refused) return 7;
                    if (okLo <= BLACK_FLAG && okHi >= BLACK_FLAG) {
                        // the stretch found holds the black flag: cut it there, so that every black flag comes
                        // to this branch, where the flag it may start is read
                        if (s > BLACK_FLAG) {
                            okLo = BLACK_FLAG + 1;
                        } else {
                            okHi = BLACK_FLAG - 1;
                            if (s == BLACK_FLAG) {
                                width = _flag(w, i, n);
                                if (width == 0) return 15;
                            }
                        }
                    }
                }
                unchecked {
                    i += width;
                }
            }
        }
        if (wide && !TopicNfc.isNfc(w)) return 14;
        return _shape(w, n);
    }

    /// Is `s` a tag digit (U+E0030..U+E0039) or a small tag letter (U+E0061..U+E007A): what a flag holds between
    /// the black flag and its end tag?
    function _flagTag(uint256 s) private pure returns (bool) {
        return (s >= 0xe0030 && s <= 0xe0039) || (s >= 0xe0061 && s <= 0xe007a);
    }

    /// The bytes of the flag that starts with the black flag at `i`: 4 when no tag character of a flag follows it
    /// (the black flag alone), the whole sequence when it is `U+1F3F4, 3 to 7 tag digits or small tag letters,
    /// U+E007F`, and 0 when tag characters of a flag follow that are not that shape (the end tag at once, too few
    /// or too many, or anything but the end tag after them). Every scalar of the sequence is four bytes.
    function _flag(bytes calldata w, uint256 i, uint256 n) private pure returns (uint256) {
        unchecked {
            uint256 j = i + 4;
            // nothing, an ASCII byte and malformed bytes all read as scalar 0
            (uint256 s,) = FilesName.scalar(w, j, n);
            if (s != TAG_END && !_flagTag(s)) return 4;
            uint256 count;
            while (_flagTag(s)) {
                ++count;
                j += 4;
                (s,) = FilesName.scalar(w, j, n);
            }
            if (s != TAG_END || count < 3 || count > 7) return 0;
            return j + 4 - i;
        }
    }

    /// Is the joiner `s` at byte `i` admitted where it stands? The tables it reads are copied into memory for this
    /// one answer and the memory is given back, so a word of many joiners uses no more memory than a word of one.
    function _joinerShows(bytes calldata w, uint256 i, uint256 n, uint256 s, address creator)
        private
        view
        returns (bool ok)
    {
        uint256 free;
        assembly ("memory-safe") {
            free := mload(0x40)
        }
        ok = _context(w, i, n, s, creator);
        // nothing that `_context` allocated is referenced from here on
        assembly ("memory-safe") {
            mstore(0x40, free)
        }
    }

    /// The contexts of a joiner (`wordRefusal`, code 15), in the order that reads least: not first; directly after
    /// a virama (no table but the rule's own, and nothing asked of what follows); then, with a well-formed scalar
    /// from U+0080 directly after it (the end of the word, malformed bytes and an ASCII byte are neither a
    /// pictograph nor a joining letter), R1 for U+200D and the joining rule for U+200C, each with its part of the
    /// context table.
    function _context(bytes calldata w, uint256 i, uint256 n, uint256 s, address creator)
        private
        view
        returns (bool)
    {
        unchecked {
            if (i == 0) return false;
            (uint256 p, uint256 start) = _before(w, i);
            if (p >= 0x80 && p < VIRAMA_END && TopicNfc.ccc(NfcTables.PROPS, p) == VIRAMA) {
                return true;
            }
            (uint256 next, uint256 width) = FilesName.scalar(w, i + 3, n);
            if (width == 0) return false;
            if (s == ZWJ) {
                // R1: a pictograph directly after; before, a pictograph, a skin tone directly after a pictograph,
                // or an end tag
                bytes memory pict = _load(creator, 1, TopicContextTables.PICTOGRAPH_BYTES);
                if (_class(pict, next) == 0) return false;
                if (p == TAG_END) return true;
                if (p >= TONE_LO && p <= TONE_HI && start != 0) (p,) = _before(w, start);
                return _class(pict, p) != 0;
            }
            // the joining rule: (L or D) T* U+200C T* (R or D). A scalar with no row of `JOINING` has class 0 and
            // ends a walk: an ASCII byte, a joiner, every Non_Joining scalar.
            bytes memory joining = _load(
                creator, 1 + TopicContextTables.PICTOGRAPH_BYTES, TopicContextTables.JOINING_BYTES
            );
            uint256 class = _class(joining, p);
            while (class == TRANSPARENT) {
                if (start == 0) return false;
                (p, start) = _before(w, start);
                class = _class(joining, p);
            }
            if (class != DUAL && class != LEFT) return false;
            uint256 j = i + 3;
            for (;;) {
                class = _class(joining, next);
                if (class != TRANSPARENT) break;
                j += width;
                (next, width) = FilesName.scalar(w, j, n);
                // malformed bytes, an ASCII byte or the end of the word
                if (width == 0) return false;
            }
            return class == DUAL || class == RIGHT;
        }
    }

    /// The scalar that ends just before byte `j` and the byte it starts on. Every byte before `j` was decoded by the
    /// scan (`j` is at or before the scan's place and after the first byte), so a lead byte stands at most three
    /// bytes back and the scalar is well formed.
    function _before(bytes calldata w, uint256 j) private pure returns (uint256 s, uint256 start) {
        unchecked {
            start = j - 1;
            uint256 b;
            assembly ("memory-safe") {
                b := byte(0, calldataload(add(w.offset, start)))
                for {} eq(and(b, 0xc0), 0x80) {} {
                    start := sub(start, 1)
                    b := byte(0, calldataload(add(w.offset, start)))
                }
            }
            if (b < 0x80) return (b, start);
            (s,) = FilesName.scalar(w, start, j);
        }
    }

    /// `size` bytes of the context table of `creator`, from byte `offset` of its code. Reverts `E_TOPIC_NO_TABLE`
    /// when the account there does not hold a table (it would read as a table of zeros, and every answer from it
    /// would be wrong). The word after the bytes is kept for `_class` (the row it found last) and starts as zero.
    function _load(address creator, uint256 offset, uint256 size)
        private
        view
        returns (bytes memory t)
    {
        address table = contextTableOf(creator);
        if (table.code.length != CONTEXT_TABLE_BYTES) revert E_TOPIC_NO_TABLE(table);
        assembly ("memory-safe") {
            t := mload(0x40)
            mstore(t, size)
            extcodecopy(table, add(t, 32), offset, size)
            mstore(add(add(t, 32), size), 0)
            mstore(0x40, add(add(t, size), 64))
        }
    }

    /// What a context table says of `s`. `t` is `TopicContextTables.PICTOGRAPH` (rows of six bytes, `lo (3) ‖ hi
    /// (3)`) or `JOINING` (rows of seven, `lo (3) ‖ hi (3) ‖ class (1)`), in memory as `_load` left it; rows are
    /// inclusive ranges, sorted and disjoint. Returns 0 for a scalar in no row. For a scalar in a row of `JOINING`,
    /// its Joining_Type: 1 Dual_Joining, 2 Left_Joining, 3 Right_Joining, 4 Transparent. For a scalar in a row of
    /// `PICTOGRAPH`, a value that is not 0 (the byte after the row with its low bit set). A binary search for the
    /// last row whose `lo` is at or below `s`, then one test against its `hi`. A load reads up to 26 bytes past the
    /// table's end, which only the unused low bytes of the word see.
    /// @dev The row found last is kept in the word after the table (`_load` leaves room for it; zero when the last
    ///      scalar was in no row) and tried first: a run of scalars of one row, as the joining rule walks them,
    ///      costs one search. `s` is never 0 (it is a scalar the scan decoded, or an admitted ASCII byte), so a
    ///      kept zero matches nothing. The row width is read from the table's length, not passed, so that the
    ///      compiler keeps one copy of this function for both tables.
    function _class(bytes memory t, uint256 s) private pure returns (uint256 class) {
        uint256 joiningBytes = TopicContextTables.JOINING_BYTES;
        assembly ("memory-safe") {
            let base := add(t, 32)
            let kept := add(base, mload(t))
            let row := mload(kept)
            let six := iszero(eq(mload(t), joiningBytes))
            if or(lt(s, shr(232, row)), gt(s, and(shr(208, row), 0xffffff))) {
                let rowBytes := sub(7, six)
                let lo := 0
                let hi := div(mload(t), rowBytes)
                // the first row whose lo is above s
                for {} lt(lo, hi) {} {
                    let mid := shr(1, add(lo, hi))
                    switch gt(shr(232, mload(add(base, mul(mid, rowBytes)))), s)
                    case 1 { hi := mid }
                    default { lo := add(mid, 1) }
                }
                row := 0
                if lo {
                    row := mload(add(base, mul(sub(lo, 1), rowBytes)))
                    if gt(s, and(shr(208, row), 0xffffff)) { row := 0 }
                }
                mstore(kept, row)
            }
            if row { class := or(byte(6, row), six) }
        }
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
