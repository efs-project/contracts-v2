// SPDX-License-Identifier: MIT
// The JS twin of the chain's word check (`topic-word/1`, `TopicProfile.wordRefusal`), with the context rule of
// docs/design/emoji-ids.md sections 2.1 to 2.3 and 2.7: where a joiner (U+200D, U+200C) and a flag's tag characters
// are admitted in a word. It reads ONLY the packed tables the chain holds (tables.json: `word`, `nfc`, `context`),
// decodes them as the contract does (big-endian fixed-width rows, binary search), and is written as one forward
// scan with look-behind and look-ahead, so a Solidity port can be read against it line by line. The vectors of
// emoji-vectors.json take their verdicts from it; tools/unicode/word-fold.mjs judges the same contexts a second way,
// from the plain data of fold.json, and the tests hold the two to each other.
//
//   word        6 bytes a row: lo (3) | hi (3); bit 23 of lo marks a row of every second scalar lo, lo+2, ..., hi.
//   pictograph  6 bytes a row: lo (3) | hi (3): Extended_Pictographic.
//   joining     7 bytes a row: lo (3) | hi (3) | class (1): 1 Dual_Joining, 2 Left_Joining, 3 Right_Joining,
//               4 Transparent; a scalar in no row is none of them.
//   nfc         the three tables of tools/unicode/nfc-chain.mjs; a virama is a scalar whose PROPS class is 9.
import { makeChainNfc } from "./nfc-chain.mjs";

export const ZWNJ = 0x200c;
export const ZWJ = 0x200d;
export const BLACK_FLAG = 0x1f3f4;
export const TAG_END = 0xe007f;
/** A flag holds 3 to 7 tag digits or small tag letters between the black flag and the end tag (section 2.3). */
export const FLAG_TAGS_MIN = 3;
export const FLAG_TAGS_MAX = 7;
/** The canonical combining class of a virama (RFC 5892 appendix A.1 and A.2). */
export const VIRAMA = 9;
export const JOINING = { D: 1, L: 2, R: 3, T: 4 };
export const isSkinTone = (c) => c >= 0x1f3fb && c <= 0x1f3ff;
/** A tag digit or a small tag letter: U+E0030..U+E0039, U+E0061..U+E007A. */
export const isFlagTag = (c) => (c >= 0xe0030 && c <= 0xe0039) || (c >= 0xe0061 && c <= 0xe007a);
/** The scalars the context rule is asked about before the word table: the two joiners and a flag's tag characters. */
export const needsContext = (c) => c === ZWJ || c === ZWNJ || isFlagTag(c) || c === TAG_END;
/** The ASCII a word admits. */
export const WORD_ASCII = "abcdefghijklmnopqrstuvwxyz0123456789-_.";
const WORD_OK = new Set(Array.from(WORD_ASCII, (ch) => ch.charCodeAt(0)));

function unhex(name, h, width) {
  if (typeof h !== "string" || !/^0x([0-9a-f]{2})*$/.test(h)) throw new Error(`${name}: not 0x-prefixed lowercase hex`);
  const b = Buffer.from(h.slice(2), "hex");
  if (b.length % width !== 0) throw new Error(`${name}: ${b.length} bytes, not a multiple of ${width}`);
  return b;
}
const u24 = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];

/** One strict UTF-8 scalar at byte `i` (as `FilesName.scalar`): [scalar, width], width 0 when malformed, overlong,
 *  a surrogate, above U+10FFFF or cut short. */
export function utf8Scalar(b, i) {
  const n = b.length;
  const at = (k) => (i + k < n ? b[i + k] : 0);
  const b0 = at(0), b1 = at(1);
  if (b0 < 0xc2 || b0 > 0xf4 || (b1 & 0xc0) !== 0x80) return [0, 0];
  if (b0 <= 0xdf) return i + 2 > n ? [0, 0] : [((b0 & 0x1f) << 6) | (b1 & 0x3f), 2];
  const b2 = at(2);
  if ((b2 & 0xc0) !== 0x80) return [0, 0];
  if (b0 <= 0xef) {
    if (i + 3 > n) return [0, 0];
    const v = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    return v < 0x800 || (v >= 0xd800 && v <= 0xdfff) ? [0, 0] : [v, 3];
  }
  const b3 = at(3);
  if (i + 4 > n || (b3 & 0xc0) !== 0x80) return [0, 0];
  const u = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
  return u < 0x10000 || u > 0x10ffff ? [0, 0] : [u, 4];
}

/** `tables` is tables.json: { word, nfc: { props, pairs, byComposite }, context: { pictograph, joining } }, each
 *  with `packed`. */
export function makeChainWord(tables) {
  const W = unhex("word", tables.word.packed, 6);
  const P = unhex("pictograph", tables.context.pictograph.packed, 6);
  const J = unhex("joining", tables.context.joining.packed, 7);
  const nfc = makeChainNfc({ props: tables.nfc.props.packed, pairs: tables.nfc.pairs.packed, byComposite: tables.nfc.byComposite.packed });

  /** The index of the last row of `b` (rows of `width` bytes, `mask` applied to lo) whose lo is <= c, or -1. */
  function lastAtOrBelow(b, width, mask, c) {
    let lo = 0, hi = b.length / width;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((u24(b, mid * width) & mask) > c) hi = mid;
      else lo = mid + 1;
    }
    return lo - 1;
  }
  /** The word table: the last row whose masked lo is <= c refuses c when c <= hi and the row is plain or
   *  (c - lo) is even. Asked only of a scalar from U+0080. */
  function refusedInWord(c) {
    const k = lastAtOrBelow(W, 6, 0x7fffff, c);
    if (k < 0) return false;
    const raw = u24(W, k * 6);
    if (c > u24(W, k * 6 + 3)) return false;
    return (raw & 0x800000) === 0 || ((c - (raw & 0x7fffff)) & 1) === 0;
  }
  function isPictograph(c) {
    const k = lastAtOrBelow(P, 6, 0xffffff, c);
    return k >= 0 && c <= u24(P, k * 6 + 3);
  }
  /** 1 D, 2 L, 3 R, 4 T, or 0. */
  function joiningOf(c) {
    const k = lastAtOrBelow(J, 7, 0xffffff, c);
    return k >= 0 && c <= u24(J, k * 7 + 3) ? J[k * 7 + 6] : 0;
  }
  const cccOf = (c) => nfc.propsOf(c)[0];

  /** Whether the joiner or flag tag character at s[i] stands in a context that admits it. `st.flagEnd` is the index
   *  of the end tag of the flag the scan last admitted (-1: none); the scan calls this once for every such scalar,
   *  in order, and stops at the first that fails. */
  function contextAt(s, i, st) {
    const n = s.length;
    const c = s[i];
    if (c === ZWJ || c === ZWNJ) {
      if (i === 0) return false; // nothing before it
      const p = s[i - 1];
      // R2, the virama rule: either joiner directly after a scalar of class 9. What follows is not asked.
      if (cccOf(p) === VIRAMA) return true;
      if (c === ZWJ) {
        // R1: directly after it a pictograph; before it a pictograph, a skin tone directly after a pictograph, or
        // the end tag of an admitted flag
        if (i + 1 >= n || !isPictograph(s[i + 1])) return false;
        if (isPictograph(p)) return true;
        if (isSkinTone(p)) return i >= 2 && isPictograph(s[i - 2]);
        return p === TAG_END && st.flagEnd === i - 1;
      }
      // R2, the joining rule, U+200C only: (L or D) T* U+200C T* (R or D). The walks pass Transparent scalars only.
      let j = i - 1;
      while (j >= 0 && joiningOf(s[j]) === JOINING.T) j--;
      if (j < 0) return false;
      const back = joiningOf(s[j]);
      if (back !== JOINING.L && back !== JOINING.D) return false;
      let k = i + 1;
      while (k < n && joiningOf(s[k]) === JOINING.T) k++;
      if (k >= n) return false;
      const ahead = joiningOf(s[k]);
      return ahead === JOINING.R || ahead === JOINING.D;
    }
    // R3: a tag digit, a small tag letter or the end tag
    if (i <= st.flagEnd) return true; // inside the flag admitted at its first tag character
    if (c === TAG_END || i === 0 || s[i - 1] !== BLACK_FLAG) return false;
    let j = i;
    while (j < n && isFlagTag(s[j])) j++;
    const count = j - i;
    if (count < FLAG_TAGS_MIN || count > FLAG_TAGS_MAX || j >= n || s[j] !== TAG_END) return false;
    st.flagEnd = j;
    return true;
  }

  /** The index of the first joiner or flag tag character of `s` (scalars) that is out of context, or -1. */
  function wordContext(s) {
    const st = { flagEnd: -1 };
    for (let i = 0; i < s.length; i++) if (needsContext(s[i]) && !contextAt(s, i, st)) return i;
    return -1;
  }

  /** The refusal code of a word given as bytes (a Buffer or Uint8Array) or as 0x hex: 0 admitted; 1 empty or over
   *  255 bytes; then, scanning in order and stopping at the first scalar that fails, 2 malformed UTF-8, 3 an ASCII
   *  byte outside `WORD_ASCII`, 15 a joiner or a flag tag character out of context, 7 a scalar of the word table;
   *  then 14 not its own NFC (asked only of a word with a scalar outside ASCII); then 4 it ends with `.`, 9 it
   *  starts with `-`, 6 it is `0x` and 40 lowercase hex digits.
   *  The look-ahead of the context rule reads the scalars after the one judged whether or not the scan will admit
   *  them, and reads nothing at or past a malformed byte. */
  function wordRefusal(input) {
    const b = typeof input === "string" ? unhex("word", input, 1) : input;
    const n = b.length;
    if (n === 0 || n > 255) return 1;
    const s = [];
    let malformed = false;
    for (let i = 0; i < n;) {
      if (b[i] < 0x80) {
        s.push(b[i]);
        i++;
        continue;
      }
      const [v, w] = utf8Scalar(b, i);
      if (w === 0) {
        malformed = true;
        break;
      }
      s.push(v);
      i += w;
    }
    const st = { flagEnd: -1 };
    let wide = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c < 0x80) {
        if (!WORD_OK.has(c)) return 3;
        continue;
      }
      wide = true;
      if (needsContext(c)) {
        if (!contextAt(s, i, st)) return 15;
      } else if (refusedInWord(c)) return 7;
    }
    if (malformed) return 2;
    if (wide && !nfc.isNfc(s)) return 14;
    if (b[n - 1] === 0x2e) return 4;
    if (b[0] === 0x2d) return 9;
    if (n === 42 && b[0] === 0x30 && b[1] === 0x78) {
      let hex = true;
      for (let i = 2; i < n; i++) if (!((b[i] >= 0x30 && b[i] <= 0x39) || (b[i] >= 0x61 && b[i] <= 0x66))) hex = false;
      if (hex) return 6;
    }
    return 0;
  }

  /** Every kind of fault a word of scalars has, each judged apart from the others (a vector tool uses it to tell a
   *  word with one kind of fault, whose code does not depend on the order of the checks, from a word with several):
   *  { ascii, context, table, nfc, shape }, each a boolean. */
  function faults(s) {
    const st = { flagEnd: -1 };
    const out = { ascii: false, context: false, table: false, nfc: false, shape: false };
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c < 0x80) {
        if (!WORD_OK.has(c)) out.ascii = true;
      } else if (needsContext(c)) {
        // a flag whose first tag character fails leaves its other tag characters out of context too
        if (!contextAt(s, i, st)) out.context = true;
      } else if (refusedInWord(c)) out.table = true;
    }
    out.nfc = s.some((c) => c >= 0x80) && !nfc.isNfc(s);
    const text = String.fromCodePoint(...s);
    out.shape = text.endsWith(".") || text.startsWith("-") || /^0x[0-9a-f]{40}$/.test(text);
    return out;
  }

  return { wordRefusal, wordContext, faults, refusedInWord, isPictograph, joiningOf, cccOf, nfc };
}
