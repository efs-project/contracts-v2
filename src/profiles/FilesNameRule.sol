// SPDX-License-Identifier: MIT
pragma solidity 0.8.37;

import {IAcceptor, AcceptContext, RefHeader} from "../interfaces/IAcceptor.sol";
import {FilesProfile, E_FILES_REFUSED} from "./FilesProfile.sol";

/// @title FilesName — the `files-name/3` grammar (design §12.1, §12.1.1)
/// @notice A name is 1 to 255 bytes of well-formed UTF-8 (no overlong form, no surrogate, nothing above U+10FFFF),
///         stored byte for byte and case-sensitive. Nothing is normalized (NFC is an SDK obligation, never a
///         contract claim). The rule refuses only what has a technical reason or a standard behind it (James,
///         2026-12-10: "I don't want to police text or content unless there's a good technical reason for it like
///         URI syntax or something"). Refused, each with its reason:
///         - the 12 ASCII characters `/ \ # ? %` and `< > " | : * ;`. James, 2026-11-26: "? # etc shouldn't be
///           allowed as they are literally urlencode protected params. Nothing that breaks URLs.", and "I only care
///           about URI safety and us having some delimiters we can use for URL syntax". The first five carry URI
///           syntax; the other seven are kept free as delimiters for EFS URL syntax;
///         - a control character: C0 (U+0000 to U+001F, so tab, LF and CR too), DEL (U+007F), C1 (U+0080 to
///           U+009F). RFC 3986 admits no control in a URI, the WHATWG URL parser removes a raw tab or newline from
///           its input, and POSIX.1-2024 encourages implementations to refuse a newline in a new file name;
///         - U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR, the two line breaks that are not controls. A
///           name is one line, as a short text is (the owner's ruling, 2026-12-11, on `text/1`:
///           `TopicProfile.textRefusal`), so every line break is refused in both;
///         - a noncharacter (U+FDD0 to U+FDEF, and U+xFFFE and U+xFFFF of every plane). RFC 9839 (Unicode Character
///           Repertoire Subsets, section 4.3 "Unicode Assignables") excludes them, and the Unicode Standard
///           guarantees they will never be characters, so refusing them never refuses a language;
///         - the whole names `.` and `..`. RFC 3986 section 5.2.4: a URL resolver removes dot-segments, and the
///           WHATWG parser does so even when they are percent-encoded, so such a name could never be addressed;
///         - a name that starts with `~efs` (reserved for the system's own synthetic entries).
///         Everything else is a name. Since 2026-12-10 that includes what `files-name/3` first refused without such
///         a reason: the bidirectional controls (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069), the
///         invisible format characters (U+00AD, U+180E, U+200B, U+2060 to U+2064, U+206A to U+206F, U+FEFF),
///         U+FFF9 to U+FFFD, white space at the start or the end of
///         a name (U+0020 included) and a trailing `.` on any name but `.` and `..`. None of them breaks a URL once
///         percent-encoded, which a link writer does for a space anyway, and no standard forbids storing one; how
///         a name is shown is the reader's job. So `Q&A 3.pdf`, `inc.`, `a..` and a name that ends with a space are
///         names, and `Q&A #3.pdf` and `a;b` are not. From U+0080 up a name refuses exactly the scalars a text
///         refuses (`TopicProfile.textRefusal`): the C1 controls, U+2028, U+2029 and the noncharacters. Below
///         U+0080 a text also admits tab and the 12 characters, and a name does not.
///
///         The duty this leaves with whoever shows a name or writes a link to one. The chain stores a name as its
///         author wrote it and does not make it safe to show. A name may hold direction controls, invisible
///         characters and spaces at its ends (never a line break or a control). A link writer
///         percent-encodes them, and whoever shows a name beside other text escapes it for that place. A listing
///         isolates and balances a name the same way a reader does a text (`TopicProfile.textRefusal`): each name
///         in its own isolating element, and its direction controls balanced in the drawn copy only.
///
///         The ASCII fast path and the one-word
///         scalar decoder are those of the measured experiment arm `NameV2F`
///         (`planning/Reviews/2026-09-26-efs-v2-naming-reconciliation/experiment/src/NameFast.sol`).
library FilesName {
    /// 0x20..0x7e minus `/` (0x2f), `\` (0x5c), `#` (0x23), `?` (0x3f), `%` (0x25), `<` (0x3c), `>` (0x3e), `"`
    /// (0x22), `|` (0x7c), `:` (0x3a), `*` (0x2a) and `;` (0x3b): 83 bytes.
    uint256 internal constant ASCII_OK = 0x6fffffffefffffff23ff7bd300000000;

    function valid(bytes calldata d) internal pure returns (bool) {
        uint256 n = d.length;
        if (n == 0 || n > 255) return false;
        uint256 head;
        assembly ("memory-safe") {
            head := calldataload(d.offset)
        }
        if (n >= 4 && (head >> 224) == 0x7e656673) return false; // "~efs"
        // the dot-segments `.` and `..`, as whole names only
        if (n == 1 && (head >> 248) == 0x2e) return false;
        if (n == 2 && (head >> 240) == 0x2e2e) return false;
        uint256 i;
        while (i < n) {
            uint256 b;
            assembly ("memory-safe") {
                b := byte(0, calldataload(add(d.offset, i)))
            }
            if (b < 0x80) {
                if ((ASCII_OK >> b) & 1 == 0) return false;
                unchecked {
                    ++i;
                }
            } else {
                (uint32 s, uint256 w) = scalar(d, i, n);
                if (w == 0 || excluded(s)) return false;
                unchecked {
                    i += w;
                }
            }
        }
        return true;
    }

    /// One calldata word per scalar; bytes past the end read as zero and are refused by the length checks.
    /// Returns (scalar, width); width 0 means malformed at `i`.
    function scalar(bytes calldata d, uint256 i, uint256 n)
        internal
        pure
        returns (uint32 s, uint256 w)
    {
        uint256 word;
        assembly ("memory-safe") {
            word := calldataload(add(d.offset, i))
        }
        uint256 b0 = word >> 248;
        uint256 b1 = (word >> 240) & 0xff;
        if (b0 < 0xc2 || b0 > 0xf4 || (b1 & 0xc0) != 0x80) return (0, 0);
        if (b0 <= 0xdf) {
            if (i + 2 > n) return (0, 0);
            return (uint32(((b0 & 0x1f) << 6) | (b1 & 0x3f)), 2);
        }
        uint256 b2 = (word >> 232) & 0xff;
        if ((b2 & 0xc0) != 0x80) return (0, 0);
        if (b0 <= 0xef) {
            if (i + 3 > n) return (0, 0);
            uint256 v = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
            if (v < 0x800 || (v >= 0xd800 && v <= 0xdfff)) return (0, 0);
            return (uint32(v), 3);
        }
        uint256 b3 = (word >> 224) & 0xff;
        if (i + 4 > n || (b3 & 0xc0) != 0x80) return (0, 0);
        uint256 u = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        if (u < 0x10000 || u > 0x10ffff) return (0, 0);
        return (uint32(u), 4);
    }

    /// Is the scalar `s` refused in a name? Below U+0080, the controls, DEL and the 12 refused characters (the
    /// bitmap); from U+0080, the C1 controls, U+2028, U+2029 and the noncharacters, which is exactly the set of
    /// `TopicTables.REFUSED_TEXT`. `valid` tests ASCII with `ASCII_OK` directly and calls this only for a multi-byte
    /// scalar.
    function excluded(uint32 s) internal pure returns (bool) {
        if (s < 0x80) return (ASCII_OK >> s) & 1 == 0;
        if (s <= 0x9f) return true; // C1 controls
        if (s < 0x2028) return false;
        if (s <= 0x2029) return true; // LINE SEPARATOR, PARAGRAPH SEPARATOR
        if (s < 0xfdd0) return false;
        if (s <= 0xfdef) return true; // noncharacters
        return (s & 0xfffe) == 0xfffe; // U+xFFFE and U+xFFFF of every plane
    }
}

/// @title FilesNameRule — the mandatory rule of `files-name/3` (design §12.1)
/// @notice The body is the name itself, with no refs. `FilesName.valid` is the grammar: 1 to 255 bytes of well-formed
///         UTF-8, byte-exact and case-sensitive, refusing only the 12 ASCII characters of URI syntax and EFS
///         delimiters, control characters, noncharacters, the names `.` and `..` and the `~efs` prefix (each reason
///         is on `FilesName`). A FOLDER bind's role is `keccak256(name)` and
///         `FilesFinalValidator` requires the record `recordFromHash(nameType, role)`. N1/N2 and the case and
///         normalization collisions of Q7 stay open.
/// @dev Pure over calldata. Refusal codes (`E_FILES_REFUSED`): 1 refs present, 2 not a `files-name/3` name.
contract FilesNameRule is IAcceptor {
    function accept(
        AcceptContext calldata ctx,
        bytes calldata body,
        bytes32[] calldata refs,
        RefHeader[] calldata refHeaders
    ) external view returns (bytes4) {
        FilesProfile.requireLedger(ctx);
        if (refs.length != 0 || refHeaders.length != 0) revert E_FILES_REFUSED(1);
        if (!FilesName.valid(body)) revert E_FILES_REFUSED(2);
        return IAcceptor.accept.selector;
    }
}
