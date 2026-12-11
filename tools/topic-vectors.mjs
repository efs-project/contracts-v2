// SPDX-License-Identifier: MIT
// Topics vectors (design §12.5, docs/TAG-DESIGN.md §1, §8; `efs/vectors/topics/2`): the `topic-word/1` and `text/1`
// grammars' verdicts on words and texts (every refusal code, the boundaries, multi-byte cases and both ends of every
// range of the refused code points), the two refused code point tables, the ids of sample paths (1, 2, 3 and 64 words) with
// every record on the way, the PROPERTY key derivation, the three purposes and the ABI encodings of the `EfsTopics`
// builders, so an SDK's word check, id derivation and planner can be checked against the contracts exactly.
// Computed here in JS (viem's ABI encoder and keccak256; the grammars written from the NatSpec of
// `src/profiles/TopicProfile.sol`, never from its bytecode). `tools/release.mjs` writes test/vectors/topics.json and
// `pnpm release:check` compares it byte for byte; `test/profiles/TopicVectors.t.sol` asserts every vector against
// `TopicProfile`, the three rules, `EfsTopics` and `Keys`, so the file cannot drift. The Type ids are the release's
// (the fixture declaration key), so the file changes whenever a Topics rule's code does.
import { readFileSync } from "node:fs";
import { encodeAbiParameters, keccak256, pad, stringToHex, toHex } from "viem";
import { actionsHash } from "./number-vectors.mjs";
import { keys } from "./deploy-plan.mjs";
import { makeChainNfc } from "./unicode/nfc-chain.mjs";
import { makeChainWord } from "./unicode/word-chain.mjs";

const ZERO = pad("0x", { size: 32 });
const h = (s) => keccak256(stringToHex(s));
const enc = (types, values) => encodeAbiParameters(types.map((type) => ({ type })), values);
const bytesOf = (hex) => Buffer.from(hex.slice(2), "hex");

/** The Files profile's FOLDER purpose (src/interfaces/Actions.sol), for a named entry at a shared path. */
const FOLDER = h("efs/purpose/folder/1");
export const PURPOSES = { TAG: h("efs/purpose/tag/1"), PROPERTY: h("efs/purpose/property/1"), SAME: h("efs/purpose/same/1"), BROADER: h("efs/purpose/broader/1") };
export const KIND = { PUBLISH: 1, BIND: 3, UNBIND: 4 };

/** The two refused code point tables (`src/profiles/TopicTables.sol`), generated from the Unicode Character Database
 *  by `tools/unicode-tables.mjs`: sorted, disjoint, inclusive ranges, packed as six bytes `lo (3) | hi (3)`. In the
 *  word table the top bit of a row's `lo` field marks a row of every second scalar from `lo` to `hi`; `ranges`
 *  expands such a row into its scalars. A word refuses every scalar of `word` (code 7); a text refuses every scalar
 *  of `text` (22 for the C1 controls, else 23: a noncharacter). */
export const TABLES = JSON.parse(readFileSync(new URL("./unicode/out/tables.json", import.meta.url), "utf8"));
const ranges = (packed) => {
  const b = bytesOf(packed);
  const out = [];
  for (let k = 0; k < b.length; k += 6) {
    const lo = b.readUIntBE(k, 3), hi = b.readUIntBE(k + 3, 3);
    if (lo & 0x800000) for (let s = lo & 0x7fffff; s <= hi; s += 2) out.push([s, s]);
    else out.push([lo, hi]);
  }
  return out;
};
export const REFUSED_WORD = ranges(TABLES.word.packed);
/** The chain's exact "this word is already NFC" check (`src/profiles/TopicNfc.sol`) over the same three packed
 *  tables (`src/profiles/NfcTables.sol`); `isNfc` takes the word's scalars. */
export const NFC = makeChainNfc({ props: TABLES.nfc.props.packed, pairs: TABLES.nfc.pairs.packed, byComposite: TABLES.nfc.byComposite.packed });
export const REFUSED_TEXT = ranges(TABLES.text.packed);
/** The last range whose `lo` is at or below `s`, then one test against its `hi`. */
const within = (table, s) => {
  let lo = 0, hi = table.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (table[mid][0] > s) hi = mid;
    else lo = mid + 1;
  }
  return lo > 0 && s <= table[lo - 1][1];
};
export const refusedInWord = (s) => within(REFUSED_WORD, s);
export const refusedInText = (s) => within(REFUSED_TEXT, s);

/** One strict UTF-8 scalar at `i` (FilesName.scalar): [scalar, width], width 0 when malformed or truncated. */
function scalar(b, i) {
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

/** The ASCII a word admits: exactly these 39 characters (James, 2026-11-26: nothing that breaks URLs or OS paths). */
export const WORD_ASCII = "abcdefghijklmnopqrstuvwxyz0123456789-_.";
const WORD_OK = new Set([...WORD_ASCII].map((c) => c.charCodeAt(0)));

/** The `topic-word/1` grammar (`TopicProfile.wordRefusal`, hex in): 0 admitted, else 1 length; scanning in order
 *  3 an ASCII byte outside `WORD_ASCII`, 15 U+200C, U+200D or a tag character a flag can hold standing out of
 *  context, 7 any other refused scalar, 2 malformed UTF-8 (the first that fails decides); then 14 the word is not
 *  its own NFC (asked only of a word with a scalar outside ASCII); then 4 the word ends with `.` (so `.` and `..`
 *  too), 9 it starts with `-`, 6 `0x` and exactly 40 lowercase hex characters. Code 5 (once a leading `~`) is
 *  unused: a `~` is code 3. Code 8 is the rule's (refs present); 10 to 13 are the path rule's. The answer is the
 *  chain rule's JS twin's (tools/unicode/word-chain.mjs, bound to the contract by test/vectors/emoji.json): this
 *  file keeps no word rule of its own. */
const CHAIN_WORD = makeChainWord(TABLES);
export function wordRefusal(hex) {
  return CHAIN_WORD.wordRefusal(hex);
}

/** The `text/1` grammar (`TopicProfile.textRefusal`, hex in): 1 to 255 bytes of RFC 9839 "Unicode Assignables", less
 *  the four line breaks (LF, CR, U+2028, U+2029). 0 admitted, else 20 length; scanning in order 21 malformed UTF-8,
 *  22 a control other than tab (C0, LF and CR among them; DEL; C1), 23 U+2028, U+2029 or a noncharacter (the rest of
 *  `REFUSED_TEXT`). */
export function textRefusal(hex) {
  const b = bytesOf(hex);
  const n = b.length;
  if (n === 0 || n > 255) return 20;
  for (let i = 0; i < n;) {
    const c = b[i];
    if (c < 0x80) {
      if ((c < 0x20 && c !== 0x09) || c === 0x7f) return 22;
      i++;
    } else {
      const [s, w] = scalar(b, i);
      if (w === 0) return 21;
      if (s <= 0x9f) return 22;
      if (refusedInText(s)) return 23;
      i += w;
    }
  }
  return 0;
}

/** A value given as raw bytes (`{ hex }`); a plain string is its UTF-8. */
const x = (hex) => ({ hex });
const hexOf = (m) => (typeof m === "string" ? stringToHex(m) : m.hex);
/** UTF-8 of one scalar. */
const cp = (s) => x(toHex(Buffer.from(String.fromCodePoint(s), "utf8")));
const cat = (...parts) => x(`0x${parts.map((p) => hexOf(p).slice(2)).join("")}`);
const rep = (unit, k) => cat(...Array(k).fill(unit));

/** [label, word (a string, or hex), note]. */
const WORDS = [
  ["one ASCII letter", "a", ""],
  ["a lowercase word", "tesla", ""],
  ["digits, '-', '_' and '.' inside", "model-3_v1.0", ""],
  ["every admitted punctuation byte", "a-b_c.d", "'-', '_' and '.' are the only ASCII punctuation a word admits"],
  ["c++ is not a word", "c++", "code 3"],
  ["c# is not a word", "c#", "code 3"],
  ["a leading '-'", "-a", "code 9: it keeps -word free to mean 'not' in link syntax"],
  ["-x", "-x", "code 9"],
  ["only '-'", "-", "code 9"],
  ["--x", "--x", "code 9"],
  ["-a.", "-a.", "code 4: the trailing '.' comes before the leading '-'"],
  ["a-", "a-", "a '-' elsewhere is admitted"],
  ["a-b", "a-b", ""],
  ["x-", "x-", ""],
  ["a--b", "a--b", ""],
  ["255 ASCII bytes", rep("a", 255), "the longest word"],
  ["Latin-1 letter (2 bytes)", "café", ""],
  ["CJK, 3 bytes each", "東京", ""],
  ["255 bytes of CJK", rep(cp(0x6771), 85), ""],
  ["Cyrillic lowercase", "\u043c\u043e\u0441\u043a\u0432\u0430", ""],
  ["Greek lowercase", "\u03b1\u03b8\u03ae\u03bd\u03b1", ""],
  ["Hebrew", "\u05e9\u05dc\u05d5\u05dd", "no case: admitted as written"],
  ["Thai", "\u0e44\u0e17\u0e22", ""],
  ["an Arabic-Indic digit", cat("a", cp(0x661)), ""],
  ["a Latin capital outside ASCII", cat(cp(0xc9), "cole"), "code 7: U+00C9 folds to U+00E9; every writer folds before it sends"],
  ["a Cyrillic capital", cat(cp(0x41c), "\u043e\u0441\u043a\u0432\u0430"), "code 7: capitals are refused in every cased script"],
  ["a Greek capital", cat(cp(0x391), "\u03b8\u03ae\u03bd\u03b1"), "code 7"],
  ["a final sigma", cat("\u03bb\u03cc\u03b3\u03bf", cp(0x3c2)), "code 7: U+03C2 folds to U+03C3"],
  ["a sharp s", cat("stra", cp(0xdf), "e"), "code 7: U+00DF folds to ss"],
  ["a full-width letter", cp(0xff41), "code 7: U+FF41 folds to a"],
  ["a ligature", cat(cp(0xfb01), "sh"), "code 7: U+FB01 folds to fi"],
  ["a superscript digit", cat("m", cp(0xb2)), "code 7: U+00B2 folds to 2"],
  ["an emoji (4 bytes)", cp(0x1f697), "admitted: an emoji is a word character"],
  ["a symbol that is not an emoji", cp(0xac), "code 7: U+00AC NOT SIGN"],
  ["punctuation outside ASCII", cat("a", cp(0x3001), "b"), "code 7: U+3001 IDEOGRAPHIC COMMA"],
  ["a currency sign", cp(0x20ac), "code 7: U+20AC EURO SIGN"],
  ["e and a combining acute", cat("caf", "e", cp(0x301)), "code 14: not NFC; the one spelling is U+00E9"],
  ["a mark after a letter it does not compose with", cat("q", cp(0x301)), "admitted: there is no composed q with acute, so this is NFC"],
  ["a lone combining mark", cp(0x301), "admitted: a mark with nothing before it is its own NFC"],
  ["two marks out of canonical order", cat("q", cp(0x301), cp(0x323)), "code 14: the mark below (class 220) comes before the mark above (230)"],
  ["the same two marks in order", cat("q", cp(0x323), cp(0x301)), "admitted"],
  ["a composed letter and a mark that reorders under its accent", cat(cp(0xe9), cp(0x323)), "code 14: NFC is U+1EB9 U+0301"],
  ["a composed letter and a mark that stays", cat(cp(0xe9), cp(0x329)), "admitted: e with acute and a vertical line below (Yoruba) is NFC as written"],
  ["a composed letter that takes one more accent", cat(cp(0xea), cp(0x301)), "code 14: NFC is U+1EBF"],
  ["Hangul: a leading and a vowel jamo", cat(cp(0x1100), cp(0x1161)), "code 14: they compose to U+AC00"],
  ["Hangul: a syllable and a trailing jamo", cat(cp(0xac00), cp(0x11a8)), "code 14: they compose to U+AC01"],
  ["Hangul: a syllable that already has a trailing consonant, and a trailing jamo", cat(cp(0xac01), cp(0x11a8)), "admitted: nothing composes"],
  ["Hangul syllables", "\ud55c\uae00", ""],
  ["a kana and its voicing mark", cat(cp(0x304b), cp(0x3099)), "code 14: they compose to U+304C"],
  ["a refused scalar and a spelling that is not NFC", cat("e", cp(0x301), cp(0xc9)), "code 7: the byte scan comes before the NFC check"],
  ["not NFC and a trailing dot", cat("e", cp(0x301), "."), "code 14: the NFC check comes before the whole-word shapes"],
  ["a code point Unicode 18.0 does not assign", cp(0x378), "admitted (ruled 2026-12-10): a later script needs no new chain"],
  ["a letter and an unassigned code point", cat("e", cp(0x378)), "admitted: a code point with no row is a starter that composes with nothing, whatever a later Unicode makes of it"],
  ["an unassigned code point of plane 14", cp(0xe1000), "admitted"],
  ["U+10FFFD", cp(0x10fffd), "code 7: private use"],
  ["tesla and a NO-BREAK SPACE", cat("tesla", cp(0xa0)), "code 7: a look-alike of tesla; every fold rule turns whitespace into _"],
  ["U+00A9 COPYRIGHT SIGN", cp(0xa9), "admitted: Unicode counts it among the emoji (Extended_Pictographic)"],
  ["...", "...", "code 4: a word never ends with '.'"],
  [".a", ".a", "a leading '.' is admitted"],
  ["a.", "a.", "code 4"],
  ["a.b", "a.b", ""],
  ["a..b", "a..b", "inner dots are admitted"],
  ["~ first", "~a", "code 3: '~' is refused wherever it stands"],
  ["~ inside", "a~b", "code 3"],
  ["~ last", "a~", "code 3"],
  ["0x and 39 hex", cat("0x", rep("f", 39)), ""],
  ["0x and 41 hex", cat("0x", rep("f", 41)), ""],
  ["0x, 39 hex and a non-hex letter", cat("0x", rep("f", 39), "g"), ""],
  ["0y and 40 hex", cat("0y", rep("a", 40)), ""],
  ["0x alone", "0x", "the two characters 0x"],
  ["empty", x("0x"), "code 1"],
  ["256 ASCII bytes", rep("a", 256), "code 1"],
  ["255 bytes of CJK and one more byte", cat(rep(cp(0x6771), 85), "a"), "code 1"],
  ["overlong 2-byte", x("0xc080"), "code 2"],
  ["overlong 2-byte (C1)", x("0xc1bf"), ""],
  ["overlong 3-byte", x("0xe08080"), ""],
  ["overlong 4-byte", x("0xf0808080"), ""],
  ["surrogate U+D800", x("0xeda080"), ""],
  ["surrogate U+DFFF", x("0xedbfbf"), ""],
  ["above U+10FFFF", x("0xf4908080"), ""],
  ["lead byte F5", x("0xf5808080"), ""],
  ["truncated 3-byte", x("0xe282"), ""],
  ["truncated at the end", x("0x61e2"), ""],
  ["a stray continuation byte", x("0x80"), ""],
  ["a lone lead byte", x("0xc3"), ""],
  ["a lead byte then ASCII", x("0xc341"), ""],
  ["a slash", "a/b", "code 3"],
  ["only a slash", "/", ""],
  ["a backslash", "a\\b", "code 3: it reads as a path separator too"],
  ["only a backslash", "\\", ""],
  ["a space", "a b", ""],
  ["NUL", x("0x00"), ""],
  ["a tab", x("0x09"), ""],
  ["0x1f", x("0x611f"), ""],
  ["DEL", x("0x7f"), ""],
  ["uppercase first", "Tesla", ""],
  ["uppercase last", "teslA", ""],
  ["a byte refusal before a shape refusal", "A.", "code 3, not 4"],
  ["uppercase X in 0x", cat("0X", rep("a", 40)), "a byte refusal"],
  ["uppercase hex after 0x", cat("0x", rep("F", 40)), "a byte refusal"],
  ["a slash after a multi-byte scalar", cat("e", cp(0x301), "/"), ""],
  [".", ".", "code 4: '.' ends with '.' (a URL resolver also removes it as a dot-segment)"],
  ["con", "con", "a Windows device name is a word"],
  ["nul.txt", "nul.txt", ""],
  ["..", "..", "code 4"],
  ["~", "~", "code 3 (code 5 is unused)"],
  ["~efs", "~efs", "code 3"],
  ["~ then a word", "~tesla", "code 3"],
  ["an address-shaped word", "0x00112233445566778899aabbccddeeff00112233", "code 6"],
  ["40 f after 0x", cat("0x", rep("f", 40)), ""],
  ["the zero address", cat("0x", rep("0", 40)), ""],
  ["a refused scalar before a malformed byte", cat("a", cp(0x200b), x("0xc0")), "code 7: the scan stops at the first refusal"],
  ["a malformed byte before a forbidden ASCII byte", x("0xc0412f"), "code 2"],
];
// every pair of rules that can both apply, with the code the chain returns (the order: 1; then 2, 3 or 7 by position;
// then 4, then 9, then 6). 4 and 6, and 9 and 6, cannot both apply: an address-shaped word starts with 0 and ends with
// a hex digit.
for (const [label, w, note] of [
  ["pair 1+3: 256 capitals", rep("A", 256), "code 1: the length first"],
  ["pair 1+4: 255 a and a dot", cat(rep("a", 255), "."), "code 1"],
  ["pair 2+3: malformed first", x("0xc041"), "code 2"],
  ["pair 3+2: capital first", cat("A", x("0xc0")), "code 3"],
  ["pair 3+7: capital first", cat("A", cp(0x200b)), "code 3"],
  ["pair 7+3: refused scalar first", cat(cp(0x200b), "A"), "code 7"],
  ["pair 2+7: malformed first", cat(x("0xc0"), cp(0x200b)), "code 2"],
  ["pair 3+4: A.", "A.", "code 3: the scan before the shapes"],
  ["pair 3+9: -A", "-A", "code 3"],
  ["pair 3+9: -~", "-~", "code 3"],
  ["pair 2+9", cat("-", x("0xc0")), "code 2"],
  ["pair 7+9", cat("-", cp(0x200b)), "code 7"],
  ["pair 7+4", cat("a", cp(0x200b), "."), "code 7"],
  ["pair 2+4", cat(x("0xc0"), "."), "code 2"],
  ["pair 4+9: -a.", "-a.", "code 4"],
  ["pair 4+9: -.", "-.", "code 4"],
  ["0x and 40 hex and a dot", cat("0x", rep("a", 40), "."), "code 4: not address-shaped (43 bytes)"],
  ["0x, 39 hex and a dot", cat("0x", rep("a", 39), "."), "code 4"],
  ["pair 3+6: 0x, 39 hex and a capital", cat("0x", rep("a", 39), "A"), "code 3"],
]) WORDS.push([label, w, note]);
// every ASCII byte as a one-byte word and between two letters (admitted, or code 3; '.' alone is code 4)
for (let c = 0; c < 0x80; c++) {
  const name = `0x${c.toString(16).padStart(2, "0")}`;
  const one = x(`0x${c.toString(16).padStart(2, "0")}`);
  WORDS.push([`ASCII ${name} alone`, one, ""]);
  WORDS.push([`ASCII ${name} inside`, cat("a", one, "b"), ""]);
}
// rule 7: both ends of every range of the word table, each alone (a surrogate has no UTF-8 form: the nearest scalar
// of the range outside U+D800..U+DFFF stands in), and for every sixteenth range the scalars just outside it
const U = (s) => `U+${s.toString(16).toUpperCase().padStart(4, "0")}`;
const notSurrogate = (s, step) => (s >= 0xd800 && s <= 0xdfff ? (step > 0 ? 0xe000 : 0xd7ff) : s);
REFUSED_WORD.forEach(([lo, hi], k) => {
  for (const s of new Set([notSurrogate(lo, 1), notSurrogate(hi, -1)])) {
    if (s >= lo && s <= hi) WORDS.push([`${U(s)}, an end of the refused range ${U(lo)}..${U(hi)}`, cp(s), "code 7"]);
  }
  if (k % 16 !== 0) return;
  for (const s of [lo - 1, hi + 1]) {
    if (s >= 0x80 && s <= 0x10ffff && !(s >= 0xd800 && s <= 0xdfff)) WORDS.push([`${U(s)}, beside the refused range ${U(lo)}..${U(hi)}`, cp(s), ""]);
  }
});
// code 14, Hangul: every vowel jamo after a leading jamo, and every trailing jamo after a syllable that has none,
// composes by arithmetic (no table row names the pair)
for (let v = 0x1161; v <= 0x1175; v++) WORDS.push([`U+1100 and the vowel jamo ${U(v)}`, cat(cp(0x1100), cp(v)), "code 14"]);
for (let t = 0x11a8; t <= 0x11c2; t++) WORDS.push([`U+AC00 and the trailing jamo ${U(t)}`, cat(cp(0xac00), cp(t)), "code 14"]);
// the context rule (docs/design/emoji-ids.md; test/vectors/emoji.json has the full set)
WORDS.push(["a joiner between two letters", cat("a", cp(0x200d), "b"), "code 15: U+200D stands only between two pictographs or directly after a virama"]);
WORDS.push(["a joiner inside an emoji sequence", cat(cp(0x1f468), cp(0x200d), cp(0x1f469)), "admitted: U+200D between two pictographs"]);
WORDS.push(["a joiner after an emoji, at the end", cat(cp(0x1f468), cp(0x200d)), "code 15: no pictograph follows it"]);
WORDS.push(["a joiner after a virama", cat(cp(0x915), cp(0x94d), cp(0x200d), cp(0x937)), "admitted: U+200D directly after a virama (RFC 5892 A.2)"]);
WORDS.push(["U+200C between two joining letters", cat(cp(0x645), cp(0x6cc), cp(0x200c), cp(0x62e), cp(0x648), cp(0x627), cp(0x647), cp(0x645)), "admitted: a Persian word (RFC 5892 A.1)"]);
WORDS.push(["U+200C between two Latin letters", cat("a", cp(0x200c), "b"), "code 15: neither a virama before it nor joining letters around it"]);
WORDS.push(["the flag of Scotland", cat(cp(0x1f3f4), cp(0xe0067), cp(0xe0062), cp(0xe0073), cp(0xe0063), cp(0xe0074), cp(0xe007f)), "admitted: U+1F3F4, three to seven tag letters or digits, U+E007F"]);
WORDS.push(["a tag letter outside a flag", cat("a", cp(0xe0067)), "code 15: a tag character a flag can hold, with no flag before it"]);
WORDS.push(["a flag that does not end", cat(cp(0x1f3f4), cp(0xe0067), cp(0xe0062)), "code 15: no U+E007F"]);
WORDS.push(["a tag character no flag holds", cat("a", cp(0xe0001)), "code 7: U+E0001 LANGUAGE TAG"]);
WORDS.push(["a variation selector after an emoji", cat(cp(0x2764), cp(0xfe0f)), "code 7: variation selectors are refused in a word"]);
WORDS.push(["ASCII whitespace", x("0x0a"), "code 3: U+0009-000D and U+0020 are the byte rule's (see also a tab, a space)"]);
WORDS.push(["U+000D", cat("a", x("0x0d")), "code 3"]);

/** [label, text, note]. */
const TEXTS = [
  ["a label with a slash", "AC/DC", "admitted: '/', uppercase and spaces"],
  ["a sentence", "The quick brown fox.", ""],
  ["one space", " ", ""],
  ["255 bytes", rep("x", 255), ""],
  ["CJK", "東京", ""],
  ["an emoji ZWJ sequence", cat(cp(0x1f468), cp(0x200d), cp(0x1f469)), "admitted: joiners"],
  ["a variation selector", cat(cp(0x2764), cp(0xfe0f)), "admitted: variation selectors"],
  ["a backslash", "C:\\x", "admitted"],
  ["empty", x("0x"), "code 20"],
  ["256 bytes", rep("x", 256), "code 20"],
  ["overlong", x("0xc0af"), "code 21"],
  ["a surrogate", x("0xeda080"), "code 21"],
  ["truncated", x("0x41e2"), "code 21"],
  ["a newline", "a\nb", "code 22: LF is a line break, and a short text is one line (the owner's ruling)"],
  ["CR LF", "a\r\nb", "code 22"],
  ["a carriage return", "a\rb", "code 22: CR is a line break"],
  ["a tab", "a\tb", "admitted: the only control a text holds; it is not a line break and RFC 9839 keeps it"],
  ["a tab alone", "\t", "admitted"],
  ["tabs first and last", "\ta\t", "admitted"],
  ["a tab, then LF", "\t\n", "code 22: the tab is admitted, LF is not"],
  ["NUL", x("0x00"), "code 22"],
  ["VERTICAL TAB (U+000B)", x("0x610b62"), "code 22: a C0 control other than tab"],
  ["FORM FEED (U+000C)", x("0x610c62"), "code 22"],
  ["ESCAPE (U+001B)", x("0x611b62"), "code 22"],
  ["DEL", x("0x7f"), "code 22"],
  ["a C1 control", cat("a", cp(0x85)), "code 22"],
  ["NEXT LINE (U+0085)", cat("a", cp(0x85), "b"), "code 22: a C1 control, a line break or not"],
  ["a control before a malformed byte", x("0x0bc0"), "code 22: the scan stops at the first refusal"],
  ["a tab before a malformed byte", x("0x09c0"), "code 21: the tab is admitted, the next byte is malformed"],
  ["LF before a malformed byte", x("0x0ac0"), "code 22: the scan stops at the first refusal"],
  ["a noncharacter before a control", cat(cp(0xfffe), x("0x00")), "code 23: the scan stops at the first refusal"],
  ["LINE SEPARATOR", cat("a", cp(0x2028), "b"), "code 23: a line break, and a short text is one line"],
  ["PARAGRAPH SEPARATOR", cat("a", cp(0x2029), "b"), "code 23: a line break"],
  ["LINE SEPARATOR alone", cp(0x2028), "code 23"],
  ["PARAGRAPH SEPARATOR last", cat("a", cp(0x2029)), "code 23"],
  ["LINE SEPARATOR before a control", cat(cp(0x2028), x("0x00")), "code 23: the scan stops at the first refusal"],
  ["RIGHT-TO-LEFT OVERRIDE", cat("a", cp(0x202e), "b"), "admitted (refused until 2026-12-10): a bidi control"],
  ["ARABIC LETTER MARK", cp(0x61c), "admitted (refused until 2026-12-10)"],
  ["LEFT-TO-RIGHT MARK", cat("a", cp(0x200e)), "admitted (refused until 2026-12-10)"],
  ["a bidi isolate pair", cat(cp(0x2066), "a", cp(0x2069)), "admitted (refused until 2026-12-10)"],
  ["ZERO WIDTH SPACE", cp(0x200b), "admitted (refused until 2026-12-10)"],
  ["SOFT HYPHEN", cp(0xad), "admitted (refused until 2026-12-10)"],
  ["WORD JOINER", cat("a", cp(0x2060), "b"), "admitted (refused until 2026-12-10)"],
  ["BOM", cp(0xfeff), "admitted (refused until 2026-12-10)"],
  ["a tag character", cp(0xe0041), "admitted (refused until 2026-12-10)"],
  ["the flag of Scotland", cat(cp(0x1f3f4), cp(0xe0067), cp(0xe0062), cp(0xe0073), cp(0xe0063), cp(0xe0074), cp(0xe007f)), "admitted (refused until 2026-12-10): an emoji spelled with tag characters"],
  ["a family with skin tones", cat(cp(0x1f468), cp(0x1f3fb), cp(0x200d), cp(0x1f469), cp(0x1f3fd), cp(0x200d), cp(0x1f467), cp(0x1f3ff)), "admitted"],
  ["a Hangul filler", cat("a", cp(0x3164), "b"), "admitted (refused until 2026-12-10)"],
  ["an Arabic number sign", cat(cp(0x600), "1"), "admitted (refused until 2026-12-10)"],
  ["U+FFFB, an interlinear annotation character", cp(0xfffb), "admitted (refused until 2026-12-10)"],
  ["OBJECT REPLACEMENT CHARACTER", cp(0xfffc), "admitted (refused until 2026-12-10)"],
  ["the replacement character", cp(0xfffd), "admitted (refused until 2026-12-10)"],
  ["a noncharacter", cp(0xfdd0), "code 23: Unicode guarantees a noncharacter will never be a character"],
  ["the last of U+FDD0-FDEF", cat("a", cp(0xfdef)), "code 23"],
  ["U+FFFE", cp(0xfffe), "code 23"],
  ["U+FFFF", cp(0xffff), "code 23"],
  ["a plane 1 noncharacter", cat("a", cp(0x1fffe)), "code 23"],
  ["U+10FFFF", cp(0x10ffff), "code 23"],
  ["the scalar before U+FDD0", cp(0xfdcf), "admitted"],
  ["U+10FFFD", cp(0x10fffd), "admitted: private use"],
  ["a code point Unicode 18.0 does not assign", cat("a", cp(0x378)), "admitted"],
  ["a capital, a symbol and an emoji", cat("AC/DC ", cp(0xa9), " ", cp(0x1f697)), "admitted: a text keeps what a word refuses"],
  ["a joiner inside an emoji sequence", cat(cp(0x1f468), cp(0x200d), cp(0x1f469)), "admitted"],
];
// every ASCII control alone and between two letters: tab admitted, the rest code 22 (LF and CR among them)
for (const c of [...Array(0x20).keys(), 0x7f]) {
  const h = c.toString(16).padStart(2, "0");
  const note = c === 0x09 ? "admitted" : "code 22";
  TEXTS.push([`ASCII control 0x${h} alone`, x(`0x${h}`), note]);
  TEXTS.push([`ASCII control 0x${h} inside`, x(`0x61${h}62`), note]);
}
// both ends of every range of the text table (22 for the C1 block, else 23), and the scalars just outside it
for (const [lo, hi] of REFUSED_TEXT) {
  for (const s of new Set([lo, hi])) TEXTS.push([`${U(s)}, an end of the refused range ${U(lo)}..${U(hi)}`, cat("a", cp(s)), lo === 0x80 ? "code 22" : "code 23"]);
  for (const s of [lo - 1, hi + 1]) {
    if (s >= 0x80 && s <= 0x10ffff && !(s >= 0xd800 && s <= 0xdfff)) TEXTS.push([`${U(s)}, beside the refused range ${U(lo)}..${U(hi)}`, cat("a", cp(s)), "admitted"]);
  }
}
// whitespace a word refuses and a text admits: the no-break and typographic spaces, each between two letters
for (const s of [0xa0, 0x1680, 0x2000, 0x200a, 0x202f, 0x205f, 0x3000]) TEXTS.push([`a ${U(s)} space inside`, cat("a", cp(s), "b"), "admitted in a text; code 7 in a word"]);

const jsonAction = (a) => ({ ...a, expectedRevision: a.expectedRevision.toString() });
const act = (o) => ({ kind: 0, typeId: ZERO, bodyHashOrRecordId: ZERO, purpose: ZERO, subject: ZERO, role: ZERO, target: ZERO, expectedRevision: 0n, saltOrStrength: ZERO, ...o });
const publish = (typeId, body) => act({ kind: KIND.PUBLISH, typeId, bodyHashOrRecordId: keccak256(body) });
const bind = (purpose, subject, role, target, expected = 0n) => act({ kind: KIND.BIND, purpose, subject, role, target, expectedRevision: BigInt(expected) });
const word32 = (n) => pad(toHex(n), { size: 32 });

/** EfsTopics, in JS: the ids and the builders. */
export const topics = {
  wordPageId: (t, word) => keys.record(t.word, hexOf(word)),
  pathBody: (parent, page) => enc(["bytes32", "bytes32"], [parent, page]),
  childId: (t, parent, page) => keys.record(t.topic, topics.pathBody(parent, page)),
  pathId: (t, words) => words.slice(1).reduce((id, w) => topics.childId(t, id, topics.wordPageId(t, w)), topics.wordPageId(t, words[0])),
  propertyKey: (key) => keccak256(enc(["bytes32", "bytes32"], [h("efs/property-key/1"), keccak256(hexOf(key))])),
  // a label's BCP 47 tag is lowercased before its key is derived (ASCII A-Z only; EfsTopics.labelKey)
  labelKey: (language) => topics.propertyKey(`label:${topics.labelLanguage(language)}`),
  labelLanguage: (language) => language.replace(/[A-Z]/g, (c) => c.toLowerCase()),
  registerWord: (t, word) => ({ actions: [publish(t.word, hexOf(word))], bodies: [hexOf(word)] }),
  registerPath: (t, words) => {
    const actions = words.map((w) => publish(t.word, hexOf(w)));
    const bodies = words.map(hexOf);
    let id = topics.wordPageId(t, words[0]);
    for (const w of words.slice(1)) {
      const body = topics.pathBody(id, topics.wordPageId(t, w));
      actions.push(publish(t.topic, body));
      bodies.push(body);
      id = keys.record(t.topic, body);
    }
    return { actions, bodies, id };
  },
  registerChild: (t, parent, word, withPage) => {
    const body = topics.pathBody(parent, topics.wordPageId(t, word));
    const actions = [...(withPage ? [publish(t.word, hexOf(word))] : []), publish(t.topic, body)];
    const bodies = [...(withPage ? [hexOf(word)] : []), body];
    return { actions, bodies, id: keys.record(t.topic, body) };
  },
  tag: (topic, thing, expected = 0n, strength = 0) => ({ ...bind(PURPOSES.TAG, topic, thing, thing, expected), saltOrStrength: word32(strength) }),
  deny: (topic, thing, expected = 0n, strength = 0) => ({ ...bind(PURPOSES.TAG, topic, thing, ZERO, expected), kind: KIND.UNBIND, saltOrStrength: word32(strength) }),
  property: (subject, key, value, expected = 0n) => bind(PURPOSES.PROPERTY, subject, key, value, expected),
  label: (t, subject, language, text, expected = 0n) => {
    const textRecord = keys.record(t.text, hexOf(text));
    return { actions: [publish(t.text, hexOf(text)), topics.property(subject, topics.labelKey(language), textRecord, expected)], bodies: [hexOf(text), "0x"], textRecord };
  },
  same: (topic, other, expected = 0n) => bind(PURPOSES.SAME, topic, other, other, expected),
  broader: (topic, parent, expected = 0n) => bind(PURPOSES.BROADER, topic, parent, parent, expected),
};

const bodiesHash = (bodies) => keccak256(encodeAbiParameters([{ type: "bytes[]" }], [bodies]));

/** The document, for the release's Type ids (`plan.profile`). */
export function topicVectors(plan) {
  const id = (type) => plan.profile.find((p) => p.type === type).typeId;
  const t = { word: id("topic-word/1"), topic: id("topic/1"), text: id("text/1") };
  const words = WORDS.map(([label, w, note]) => {
    const hex = hexOf(w);
    const row = { label, hex, length: (hex.length - 2) / 2, code: wordRefusal(hex) };
    if (typeof w === "string") row.word = w;
    if (note) row.note = note;
    if (row.code === 0) row.pageId = keys.record(t.word, hex);
    return row;
  });
  for (const c of [1, 2, 3, 4, 6, 7, 9, 14, 15]) if (!words.some((w) => w.code === c)) throw new Error(`topic vectors: no word with code ${c}`);
  if (words.some((w) => w.code === 5)) throw new Error("topic vectors: code 5 is unused");
  // a note that names a code agrees with the verdict (the order of refusals, pinned for the SDK)
  for (const w of words) {
    const m = w.note?.match(/^code (\d+)/);
    if (m && Number(m[1]) !== w.code) throw new Error(`topic vectors: ${w.label} is noted code ${m[1]}, the grammar says ${w.code}`);
  }
  // the ASCII rows agree with the 39 characters
  for (let c = 0; c < 0x80; c++) {
    const inside = words.find((w) => w.label === `ASCII 0x${c.toString(16).padStart(2, "0")} inside`);
    if (inside.code !== (WORD_OK.has(c) ? 0 : 3)) throw new Error(`topic vectors: ASCII 0x${c.toString(16)} inside`);
  }
  const texts = TEXTS.map(([label, v, note]) => {
    const hex = hexOf(v);
    const row = { label, hex, length: (hex.length - 2) / 2, code: textRefusal(hex) };
    if (typeof v === "string") row.text = v;
    if (note) row.note = note;
    if (row.code === 0) row.recordId = keys.record(t.text, hex);
    return row;
  });
  for (let c = 20; c <= 23; c++) if (!texts.some((x) => x.code === c)) throw new Error(`topic vectors: no text with code ${c}`);
  // a note that names a code or says admitted agrees with the verdict
  for (const r of texts) {
    const m = r.note?.match(/^code (\d+)/);
    if (m && Number(m[1]) !== r.code) throw new Error(`topic vectors: the text ${r.label} is noted code ${m[1]}, the grammar says ${r.code}`);
    if (r.note?.startsWith("admitted") && r.code !== 0) throw new Error(`topic vectors: the text ${r.label} is noted admitted, the grammar says ${r.code}`);
  }
  const deep = Array.from({ length: 64 }, (_, i) => `w${i}`);
  const paths = [["tesla"], ["cars", "tesla"], ["cars", "tesla", "model_y"], deep].map((ws) => {
    let at = topics.wordPageId(t, ws[0]);
    const records = [{ words: 1, id: at }];
    for (let i = 1; i < ws.length; i++) {
      const page = topics.wordPageId(t, ws[i]);
      const body = topics.pathBody(at, page);
      at = keys.record(t.topic, body);
      records.push({ words: i + 1, parent: records[i - 1].id, wordPage: page, body, id: at });
    }
    return { words: ws, pageIds: ws.map((w) => topics.wordPageId(t, w)), id: at, records };
  });
  const propertyKeys = ["label:en", "label:pt-br", "definition", "moved-to", "game:equipment:shirt"].map((key) => ({ key, id: topics.propertyKey(key) }));
  // labelKey lowercases the language tag first: each input's key is its canonical (lowercased) tag's
  const labelKeys = ["en", "EN", "pt-br", "pt-BR", "PT-BR", "zh-Hant-TW"].map((language) => {
    const canonical = topics.labelLanguage(language);
    const id = topics.labelKey(language);
    if (id !== topics.propertyKey(`label:${canonical}`)) throw new Error(`labelKey(${language}) is not its canonical key`);
    return { language, canonical, id };
  });
  const cars = topics.pathId(t, ["cars"]);
  const tesla = topics.pathId(t, ["cars", "tesla"]);
  const thing = h("vectors/topics/thing");
  const home = pad("0x00000000000000000000000000000000000ba5ed", { size: 32 });
  const one = (label, builder, a) => ({ label, builder, actions: [a].map(jsonAction), bodies: ["0x"], actionsHash: actionsHash([a]), bodiesHash: bodiesHash(["0x"]) });
  const many = (label, builder, r) => ({ label, builder, actions: r.actions.map(jsonAction), bodies: r.bodies, actionsHash: actionsHash(r.actions), bodiesHash: bodiesHash(r.bodies), ...(r.id ? { id: r.id } : {}), ...(r.textRecord ? { textRecord: r.textRecord } : {}) });
  const builders = [
    many("register the word tesla", "EfsTopics.registerWord(t, \"tesla\")", { ...topics.registerWord(t, "tesla"), id: topics.wordPageId(t, "tesla") }),
    many("register /cars/tesla/model_y", "EfsTopics.registerPath(t, [\"cars\", \"tesla\", \"model_y\"])", topics.registerPath(t, ["cars", "tesla", "model_y"])),
    many("one new leaf /cars/tesla/model_3 with its page", "EfsTopics.registerChild(t, pathId(/cars/tesla), \"model_3\", true)", topics.registerChild(t, tesla, "model_3", true)),
    many("one new leaf on an existing page", "EfsTopics.registerChild(t, pathId(/cars), \"tesla\", false)", topics.registerChild(t, cars, "tesla", false)),
    one("tag a thing in /cars/tesla with +75", "EfsTopics.tag(pathId(/cars/tesla), thing, 0, 75)", topics.tag(tesla, thing, 0n, 75)),
    one("tag a home with 0", "EfsTopics.tag(home, thing, 0, 0)", topics.tag(home, thing, 0n, 0)),
    one("not this, a lone negative (-1)", "EfsTopics.deny(pathId(/cars), thing, 0, 0)", topics.deny(cars, thing, 0n, 0)),
    one("a negative change -1 -> -5 at revision 1", "EfsTopics.deny(pathId(/cars), thing, 1, 4)", topics.deny(cars, thing, 1n, 4)),
    one("a property with an address value", "EfsTopics.property(pathId(/cars), propertyKey(\"moved-to\"), home, 0)", topics.property(cars, topics.propertyKey("moved-to"), home)),
    many("label /cars/tesla in English", "EfsTopics.label(t, pathId(/cars/tesla), \"en\", \"Tesla, Inc.\", 0)", topics.label(t, tesla, "en", "Tesla, Inc.")),
    one("/cars/tesla is the same as /tesla", "EfsTopics.same(pathId(/cars/tesla), pathId(/tesla), 0)", topics.same(tesla, topics.wordPageId(t, "tesla"))),
    one("/cars/tesla is narrower than /cars", "EfsTopics.broader(pathId(/cars/tesla), pathId(/cars), 0)", topics.broader(tesla, cars)),
    // a named entry at a shared path: the place is the topic's id (FilesFinalValidator's parent law; the topic
    // registered strictly before). `thing` stands for the file's subject id
    one("a named entry at /cars/tesla: readme.txt", "EfsFiles.bind(Purpose.FOLDER, pathId(/cars/tesla), keccak256(\"readme.txt\"), thing, 0)", bind(FOLDER, tesla, keccak256(hexOf("readme.txt")), thing)),
  ];
  return {
    schema: "efs/vectors/topics/2",
    generator: "tools/topic-vectors.mjs via tools/release.mjs (viem encodeAbiParameters + keccak256; the grammars from the NatSpec of src/profiles/TopicProfile.sol)",
    spec: "docs/DESIGN.md §12.5; docs/TAG-DESIGN.md §1, §8; TopicProfile.wordRefusal / textRefusal; EfsTopics",
    grammar: {
      word: "1..255 bytes of strict UTF-8; of ASCII only the 39 characters of `wordAscii` (a-z 0-9 - _ .); no scalar of `refused` (so no Unicode whitespace), except that U+200C, U+200D and a flag's tag characters are admitted in context (code 15 out of it; docs/design/emoji-ids.md); not ending with '.' (so not '.' or '..'); not '0x' and exactly 40 of 0-9a-f",
      wordAscii: WORD_ASCII,
      wordAsciiRulings: [
        "James, 2026-11-26: \"? # etc shouldn't be allowed as they are literally urlencode protected params. Nothing that breaks URLs. Nothing that breaks OS file paths.\"",
        "James, 2026-11-26, later the same day (withdraws the OS-path test): \"Don't refuse windows reserved names. I only care about URI safety and us having some delimiters we can use for URL syntax\"",
      ],
      wordAsciiNote: "the 39 characters never need escaping in a link and leave every delimiter free. The non-ASCII side (`refused`) is unchanged and will be replaced by a generated table in a later release; Windows device names are words",
      wordTrailingDot: "code 4 refuses a word ending in '.' for link trimming (an auto-linker drops a full stop after a pasted link, so /inc. would open /inc): the tag design session's proposal, not a ruling; it also refuses '.' and '..'",
      wordCodes: { 0: "admitted", 1: "empty or longer than 255 bytes", 2: "malformed UTF-8", 3: "an ASCII byte outside the 39 of `wordAscii`", 4: "ends with '.' (so '.' and '..' too)", 9: "starts with '-'", 6: "'0x' and 40 lowercase hex characters (an address)", 7: "a scalar of `refused.word` (U+FE0F and U+FE0E among them)", 15: "U+200C, U+200D or a tag character a flag can hold (U+E0030..E0039, U+E0061..E007A, U+E007F), out of context. In context: U+200D between two pictographs (Extended_Pictographic, each with its skin tone modifier if any) or directly after a virama; U+200C directly after a virama or between two joining letters (RFC 5892 A.1); tag characters only as U+1F3F4, three to seven tag digits or small letters, U+E007F. test/vectors/emoji.json has the words", 14: "not its own NFC (Unicode 18.0): marks out of canonical order, or a sequence that has a composed form. test/vectors/nfc.json has the words" },
      wordCodeUnused: { 5: "once 'starts with ~'; a '~' is now code 3 wherever it stands. The number is left unused, never reused" },
      wordRuleCodes: { 8: "refs present (checked before the grammar); so the leading '-' rule is 9" },
      wordLeadingDash: "code 9 refuses a word starting with '-': it keeps -word free to mean 'not' in EFS link syntax (the founder's test that words leave delimiters free); the tag design session's default applied by the integration owner, not the founder's words. A '-' elsewhere is admitted (a-b, a-, a--b)",
      pathRuleCodes: { 10: "not exactly two refs and headers", 11: "body not exactly 64 bytes", 12: "the parent is neither topic/1 nor topic-word/1", 13: "the second ref is not a topic-word/1 record (the kernel refuses it first: E_REF code 2)" },
      text: "a text is 1 to 255 bytes of RFC 9839 Unicode Assignables, less the four line breaks (LF, CR, U+2028, U+2029). The bytes are strict UTF-8. RFC 9839 section 4.3 'Unicode Assignables' is every scalar but the legacy controls (C0 other than tab, LF and CR; DEL; C1) and the noncharacters. Everything else is admitted as written: tab, bidi controls, format and other invisible code points, U+FFFC, U+FFFD, private use, unassigned code points. The chain does not make a text safe to show: a client escapes it for the place it shows it in and isolates its direction",
      textLineBreaks: "LF U+000A and CR U+000D (code 22), U+2028 and U+2029 (code 23) are refused by the owner's ruling that a short text is one line (James, 2026-12-11: \"No line breaks in short texts seem good for this humanode demo. Line breaks and markdown and such in later dev is good when we have time to design it and the UI better.\"); line breaks come with the later, designed multi-line text Type",
      textCodes: { 0: "admitted", 20: "empty or longer than 255 bytes", 21: "malformed UTF-8", 22: "a control other than tab (U+0009): C0 (LF U+000A and CR U+000D among them), DEL, C1 (U+0080..U+009F)", 23: "U+2028, U+2029 or a noncharacter (U+FDD0..U+FDEF, U+xFFFE, U+xFFFF): the rest of `refused.text`" },
      textAsciiAdmittedControls: [9],
      textAdmittedSince20261210: "tab; bidi controls; every format (Cf) and default-ignorable code point (soft hyphen, zero-width space, word joiner, U+FEFF, the Hangul fillers, tag characters, the Arabic number signs); U+FFF9..U+FFFD",
      textRuleCodes: { 24: "refs present (checked before the grammar)" },
      order: "the byte codes (2, 3, 7, 15; 21, 22, 23) are the first found scanning from the start; the length code comes first; then the word's NFC (14); the whole-word shapes (4, then 9, then 6) last",
      error: "E_TOPIC_REFUSED(uint8 code) on a direct call; through the kernel E_REJECTED(leaf, typeId)",
      sdk: "fold (NFKC_Casefold, tools/unicode/out/fold.json, with the emoji and joiner steps its `notes` state under wordContext) and refuse before building a plan; the chain never normalizes, and refuses every scalar the fold would change",
    },
    refused: {
      note: "generated from the Unicode Character Database by tools/unicode-tables.mjs; fixed at the first lasting deployment of topic-word/1 and text/1. `packed` is rows of six bytes, lo (3) | hi (3), sorted by lo and disjoint, from U+0080. A row is an inclusive range lo..hi, except in `word`, where bit 23 of lo (0x800000) marks a step row: with the bit masked off it refuses lo, lo+2, lo+4, ... up to hi, and the scalars in between are not in it. `count` is the number of rows (so `bytes` = 6 x count); `ranges`, given for `word`, is the number of plain ranges the rows expand to. `word`: rules 1 to 6 of tools/unicode/README.md: every scalar the fold (NFKC_Casefold) changes, every control, format, invisible, private-use, surrogate and noncharacter code point, and every assigned code point that is not a letter, a mark, a number or an emoji (93 listed code points apart); a code point Unicode does not assign is admitted (ruled 2026-12-10). The two joiners and a flag's tag characters are rows of the table and are judged by their context first (code 15, test/vectors/emoji.json). `text`: the C1 controls and the noncharacters, which is what RFC 9839 'Unicode Assignables' leaves out from U+0080, and the two line breaks U+2028 and U+2029 (a short text is one line); a files-name/3 name refuses the same scalars there",
      unicode: TABLES.unicode,
      source: "tools/unicode/out/tables.json (the chain copy is src/profiles/TopicTables.sol)",
      word: TABLES.word,
      text: TABLES.text,
    },
    declarationKey: plan.owner,
    typeIds: { "topic-word/1": t.word, "topic/1": t.topic, "text/1": t.text },
    ids: {
      record: "Keys.record(typeId, body) = keccak256(abi.encode(keccak256(\"efs/record/1\"), typeId, keccak256(body)))",
      wordPage: "Keys.record(topic-word/1, word)",
      path: "n = 1: the word page; n >= 2: Keys.record(topic/1, abi.encode(pathId(first n-1 words), wordPage(last word)))",
      propertyKey: "keccak256(abi.encode(keccak256(\"efs/property-key/1\"), keccak256(key))); a label key is propertyKey(\"label:\" ‖ the BCP 47 tag lowercased (ASCII A-Z only), so pt-BR is pt-br)",
    },
    order: "register every word page and path record before use and strictly before the first statement on it (an earlier action of the same publication counts): pages first, then the path records from two words on, then the statements",
    purposes: PURPOSES,
    words,
    texts,
    // the same verdicts as flat arrays (one parse each for a Solidity reader; pageId / recordId for the admitted rows)
    flat: {
      words: { hex: words.map((w) => w.hex), code: words.map((w) => w.code), pageId: words.filter((w) => w.code === 0).map((w) => w.pageId) },
      texts: { hex: texts.map((x) => x.hex), code: texts.map((x) => x.code), recordId: texts.filter((x) => x.code === 0).map((x) => x.recordId) },
    },
    paths,
    propertyKeys,
    labelKeys,
    inputs: { thing, home },
    builders,
  };
}

// `node tools/topic-vectors.mjs` writes test/vectors/topics.json alone from the current build (`pnpm release` writes it
// too, and `pnpm release:check` compares it).
if (import.meta.url === `file://${process.argv[1]}`) {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { buildPlan, root, toJSON } = await import("./deploy-plan.mjs");
  const out = join(root, "test/vectors/topics.json");
  const doc = topicVectors(await buildPlan());
  writeFileSync(out, toJSON(doc));
  console.log(`topic vectors: wrote ${out} (${doc.words.length} words, ${doc.texts.length} texts, ${doc.paths.length} paths, ${doc.builders.length} builders)`);
}
