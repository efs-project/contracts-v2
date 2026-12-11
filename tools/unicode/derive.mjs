// SPDX-License-Identifier: MIT
// The word table, the text set, the combined Solidity table, the SDK's fold data and the vectors, derived from one
// pinned Unicode version's UCD text files. Pure: `load(texts)` parses, `generate(data)` returns every output file as
// a string. The definition is the SDK's (sdk-v2 docs/design/word-characters/generator/README.md, "The definition"),
// reached from UCD files instead of ICU; where the README is not explicit this follows `analyze.py` beside it, and
// tools/unicode/README.md lists each such place.
import {
  GC, GC_NAMES, SIZE, binaryProperty, codePointList, enumProperty, mappingProperty, parseEmojiSequences, parseEmojiTest,
  parseNormalizationTest, parsePropertyFile, parseUnicodeData, valueProperty,
} from "./ucd.mjs";
import { hex4, inRanges, mulberry32, rangesOf, scalars, tableText, utf8Hex, valueRuns } from "./ranges.mjs";
import { keccak256 } from "../keccak.mjs";
import { emojiFacts, emojiVectors } from "./emoji.mjs";
import { makeChainNfc } from "./nfc-chain.mjs";
import { makeReferenceNfc } from "./nfc-reference.mjs";
import { makeChainWord, needsContext } from "./word-chain.mjs";
import { makeWordFold } from "./word-fold.mjs";
import { makeWordShow } from "./word-show.mjs";

export const UNICODE = "18.0.0";

/** The Unicode files the generator reads. The first eight are published under
 *  https://www.unicode.org/Public/18.0.0/ucd/ at the same relative paths; the last three (UTS #51's sequence files)
 *  under https://www.unicode.org/Public/18.0.0/emoji/ (`EMOJI_DIR_FILES`). */
export const UCD_FILES = [
  "UnicodeData.txt",
  "DerivedCoreProperties.txt",
  "PropList.txt",
  "DerivedNormalizationProps.txt",
  "CompositionExclusions.txt",
  "emoji/emoji-data.txt",
  "NormalizationTest.txt",
  "extracted/DerivedJoiningType.txt",
  "emoji/emoji-sequences.txt",
  "emoji/emoji-zwj-sequences.txt",
  "emoji/emoji-test.txt",
];
/** The files of UCD_FILES that Unicode publishes beside the `ucd/` directory, not inside it. */
export const EMOJI_DIR_FILES = ["emoji/emoji-sequences.txt", "emoji/emoji-zwj-sequences.txt", "emoji/emoji-test.txt"];
/** Joining_Type as the generator holds it: the index of a value here plus one, 0 for a code point the file does
 *  not list (Non_Joining). The context table holds D, L, R and T under these numbers. */
export const JOINING_TYPES = ["D", "L", "R", "T", "C"];
/** The type_field values of emoji-sequences.txt and of emoji-zwj-sequences.txt. */
export const SEQUENCE_TYPES = ["Basic_Emoji", "Emoji_Keycap_Sequence", "RGI_Emoji_Flag_Sequence", "RGI_Emoji_Tag_Sequence", "RGI_Emoji_Modifier_Sequence"];
export const ZWJ_SEQUENCE_TYPES = ["RGI_Emoji_ZWJ_Sequence"];
/** The SDK's inputs, copied byte for byte (tools/unicode/SDK-INPUTS.json says from where). */
export const SDK_FILES = ["left-to-sdk.json", "vectors.json"];

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// ---- the definition's explicit lists (README rules 3 and 4; analyze.py BIDI, INVISIBLE, TAGS, COSMETIC, WS)
/** Rule 3: the bidi controls. Must equal PropList's Bidi_Control (checked). */
export const BIDI = new Set([0x061c, 0x200e, 0x200f, ...range(0x202a, 0x202e), ...range(0x2066, 0x2069)]);
/** Rule 3: the invisibles. */
export const INVISIBLE = new Set([0x200b, ...range(0x2060, 0x2064), 0xfeff, 0x00ad, 0x180e]);
/** Rule 3: the tag characters. */
export const TAGS = new Set([0xe0001, ...range(0xe0020, 0xe007f)]);
/** Rule 4: cosmetic letters and delimiter overlays. */
export const COSMETIC = new Set([
  0x0640, 0x07fa, ...range(0x3031, 0x3035), 0x303b, 0x0337, 0x0338, 0x20d2, 0x20d3, 0x20e5, 0x20e6, 0x20eb,
]);
/** analyze.py's whitespace step (`WS`), used only to rebuild the curated vectors. Must equal PropList's White_Space
 *  (checked). */
export const WS = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, ...range(0x2000, 0x200a), 0x2028, 0x2029, 0x202f, 0x205f,
  0x3000,
]);
/** A word's ASCII (ruled): a-z 0-9 - _ . */
export const ASCII_OK = new Set(Array.from("abcdefghijklmnopqrstuvwxyz0123456789-_.", (c) => c.charCodeAt(0)));
/** The combining grapheme joiner, counted with the joiners in the `--against` report (`isJoiner`). */
export const CGJ = 0x034f;

/** `FilesName.excluded(s)` of src/profiles/FilesNameRule.sol for a scalar at or above U+0080, transcribed: the C1
 *  controls, U+2028, U+2029 and the noncharacters. A name and a text refuse the same scalars there (`generate`
 *  checks it over every scalar). */
export function filesNameExcluded(s) {
  if (s < 0x80) throw new Error("ASCII is the byte rule's");
  if (s <= 0x9f) return true;
  if (s === 0x2028 || s === 0x2029) return true;
  if (s >= 0xfdd0 && s <= 0xfdef) return true;
  return (s & 0xfffe) === 0xfffe;
}

export const isNoncharacter = (c) => (c >= 0xfdd0 && c <= 0xfdef) || (c & 0xfffe) === 0xfffe;
const isSurrogate = (c) => c >= 0xd800 && c <= 0xdfff;
const HANGUL_S = [0xac00, 0xd7a3];
const HANGUL_V = [0x1161, 0x1175];
const HANGUL_T = [0x11a8, 0x11c2];

function check(cond, msg) {
  if (!cond) throw new Error(`definition check: ${msg}`);
}
const U = (c) => `U+${hex4(c)}`;

/** The binary property under its long name, or an older alias. */
function binaryAny(parsed, names) {
  for (const n of names) {
    if (parsed.records.some((r) => r.fields[0] === n)) return binaryProperty(parsed, n);
  }
  throw new Error(`${parsed.file}: none of ${names.join(", ")} found`);
}

function parseLeft(text) {
  const j = JSON.parse(text);
  check(j.schema === "efs-sdk/word-characters-left-to-sdk/1", "left-to-sdk.json schema");
  const out = new Map();
  for (const e of j.codePoints) {
    const m = /^U\+([0-9A-F]{4,6})$/.exec(e.cp);
    check(m, `left-to-sdk.json code point ${JSON.stringify(e.cp)}`);
    const c = parseInt(m[1], 16);
    check(!out.has(c), `left-to-sdk.json lists ${e.cp} twice`);
    out.set(c, e.gc);
  }
  return out;
}

function parseCurated(text) {
  const j = JSON.parse(text);
  check(j.schema === "efs-sdk/word-characters-evaluation/1", "vectors.json schema");
  return j.vectors.map((v) => {
    check(typeof v.typed === "string" && typeof v.folded === "string" && typeof v.note === "string", "vectors.json row");
    return { typed: v.typed, folded: v.folded, note: v.note };
  });
}

/** Parse every input. `texts` maps each name of UCD_FILES and SDK_FILES to its content. */
export function load(texts) {
  const ud = parseUnicodeData(texts["UnicodeData.txt"]);
  const core = parsePropertyFile(texts["DerivedCoreProperties.txt"], "DerivedCoreProperties.txt");
  const props = parsePropertyFile(texts["PropList.txt"], "PropList.txt");
  const norm = parsePropertyFile(texts["DerivedNormalizationProps.txt"], "DerivedNormalizationProps.txt");
  const emoji = parsePropertyFile(texts["emoji/emoji-data.txt"], "emoji/emoji-data.txt");
  return {
    ...ud,
    di: binaryProperty(core, "Default_Ignorable_Code_Point"),
    whiteSpace: binaryProperty(props, "White_Space"),
    bidiControl: binaryProperty(props, "Bidi_Control"),
    joinControl: binaryProperty(props, "Join_Control"),
    variationSelector: binaryProperty(props, "Variation_Selector"),
    noncharacter: binaryProperty(props, "Noncharacter_Code_Point"),
    regionalIndicator: binaryProperty(props, "Regional_Indicator"),
    extPict: binaryProperty(emoji, "Extended_Pictographic"),
    emoji: binaryProperty(emoji, "Emoji"),
    emojiPresentation: binaryProperty(emoji, "Emoji_Presentation"),
    emojiModifier: binaryProperty(emoji, "Emoji_Modifier"),
    joiningType: valueProperty(parsePropertyFile(texts["extracted/DerivedJoiningType.txt"], "extracted/DerivedJoiningType.txt"), JOINING_TYPES, "Non_Joining"),
    sequences: parseEmojiSequences(texts["emoji/emoji-sequences.txt"], "emoji/emoji-sequences.txt", SEQUENCE_TYPES),
    zwjSequences: parseEmojiSequences(texts["emoji/emoji-zwj-sequences.txt"], "emoji/emoji-zwj-sequences.txt", ZWJ_SEQUENCE_TYPES),
    emojiTest: parseEmojiTest(texts["emoji/emoji-test.txt"]),
    nfkcCf: mappingProperty(norm, "NFKC_CF"),
    fce: binaryAny(norm, ["Full_Composition_Exclusion", "Comp_Ex"]),
    nfcQc: enumProperty(norm, "NFC_QC", "Yes"),
    compositionExclusions: codePointList(parsePropertyFile(texts["CompositionExclusions.txt"], "CompositionExclusions.txt")),
    normTest: parseNormalizationTest(texts["NormalizationTest.txt"]),
    leftToSdk: parseLeft(texts["left-to-sdk.json"]),
    curated: parseCurated(texts["vectors.json"]),
  };
}

// ---- the six rules
export const RULE = { NONCHAR: 1, IGNORABLE: 2, NEVER: 4, COSMETIC: 8, CLASS: 16, FOLD: 32 };
const PZ = new Set(["Pc", "Pd", "Ps", "Pe", "Pi", "Pf", "Po", "Zs", "Zl", "Zp"]);

/** Rule 5's emoji: Extended_Pictographic with a category outside P*, Sm, Sc and Z*; Regional_Indicator;
 *  Emoji_Modifier. */
export function isEmoji(d, c) {
  const g = GC_NAMES[d.gc[c]];
  return (d.extPict[c] === 1 && !PZ.has(g) && g !== "Sm" && g !== "Sc") || d.regionalIndicator[c] === 1 ||
    d.emojiModifier[c] === 1;
}

/** The fold of one scalar: its NFKC_CF value (identity when the file does not list it). */
export const foldOf = (d, c) => d.nfkcCf.get(c) ?? [c];
const changesFold = (d, c) => {
  const f = d.nfkcCf.get(c);
  return f !== undefined && !(f.length === 1 && f[0] === c);
};

/** An emoji of a word (docs/design/emoji-ids.md section 3, exception 1): a scalar above U+007F with Emoji=Yes in the
 *  pinned emoji-data.txt. Rules 5 and 6 do not refuse it, and the fold maps it to itself. The rule is the property,
 *  not a list. (ASCII has Emoji=Yes scalars too, the digits, `#` and `*`: they are the byte rule's.) */
export const isWordEmoji = (d, c) => c > 0x7f && d.emoji[c] === 1;

/** The kept emoji at Unicode 18.0.0: the 31 scalars the rule above admits and the SDK's definition of 2026-11-26
 *  refused, by rule 6 (NFKC_CF would change it: the first 22, two of which rule 5 refused as well) or by rule 5
 *  alone (general category Sm, Pd or Po: the last nine, listed apart below). Not the rule: a tripwire. The generator
 *  derives the set from the data and stops when it is not this one, so a change of data is seen. A fixture smaller
 *  than Unicode (one that does not assign all 31) passes when its set holds nothing but scalars of this list. */
export const EMOJI_KEPT_BY_CATEGORY_18 = [0x2194, 0x25fb, 0x25fc, 0x25fd, 0x25fe, 0x2934, 0x2935, 0x3030, 0x303d];
export const EMOJI_KEPT_18 = [
  0x203c, 0x2049, 0x2122, 0x2139, 0x24c2, 0x3297, 0x3299, 0x1f201, 0x1f202, 0x1f21a, 0x1f22f, ...range(0x1f232, 0x1f23a),
  0x1f250, 0x1f251, ...EMOJI_KEPT_BY_CATEGORY_18,
].sort((a, b) => a - b);

/** The mask of RULE bits that refuse `c` (c >= U+0080). `opts.sdk` gives the SDK's definition as agreed on
 *  2026-11-26, in which rules 5 and 6 refuse an emoji as they refuse any scalar: the generator computes that table only to show it still reproduces the SDK's
 *  files byte for byte. */
export function rulesOf(d, c, opts = {}) {
  let m = 0;
  const g = d.gc[c];
  if (isNoncharacter(c)) m |= RULE.NONCHAR;
  if (d.di[c]) m |= RULE.IGNORABLE;
  if (g !== GC.Cn) {
    // analyze.py applies rules 3 to 6 to assigned code points only (every code point the lists of rules 3 and 4 name
    // is assigned at the pin: checked)
    if (g === GC.Cc || g === GC.Co || g === GC.Cs || BIDI.has(c) || INVISIBLE.has(c) || TAGS.has(c)) m |= RULE.NEVER;
    if (COSMETIC.has(c)) m |= RULE.COSMETIC;
    const first = GC_NAMES[g][0];
    const kept = !opts.sdk && isWordEmoji(d, c);
    if (first !== "L" && first !== "M" && first !== "N" && !isEmoji(d, c) && !d.leftToSdk.has(c) && !kept) m |= RULE.CLASS;
    if (changesFold(d, c) && !kept) m |= RULE.FOLD;
  }
  return m;
}

/** Join_Control, Variation_Selector and U+034F: the joiners of the `--against` report. A text admits them, as it
 *  admits every scalar outside its refused set. */
export const isJoiner = (d, c) => d.joinControl[c] === 1 || d.variationSelector[c] === 1 || c === CGJ;

/** The two line breaks from U+0080: LINE SEPARATOR and PARAGRAPH SEPARATOR. A text and a name are one line (the
 *  owner's ruling; LF and CR, the other two, are the byte rule's). */
export const isLineBreak = (c) => c === 0x2028 || c === 0x2029;

/** The text rule's refused set for c >= U+0080 (`TopicProfile.textRefusal`), stated as code points and never as a
 *  Unicode class, so a later Unicode version cannot move it: what RFC 9839 section 4.3 ("Unicode Assignables")
 *  leaves out there, which is the C1 controls U+0080..U+009F and the 66 noncharacters U+FDD0..U+FDEF, U+xFFFE and
 *  U+xFFFF; and the two line breaks U+2028 and U+2029 (a short text is one line, by the owner's ruling). Every other
 *  scalar is admitted: bidi controls, format and default-ignorable code points, U+FFFC, U+FFFD, private use and
 *  unassigned code points. */
export function textRefuses(c) {
  if (c < 0x80) throw new Error("ASCII is the byte rule's");
  return c <= 0x9f || isLineBreak(c) || isNoncharacter(c);
}

/** Every check the definition relies on; throws on the first that fails. */
export function checkDefinition(d) {
  for (let c = 0; c < SIZE; c++) {
    check(d.noncharacter[c] === (isNoncharacter(c) ? 1 : 0), `Noncharacter_Code_Point at ${U(c)} differs from U+FDD0-FDEF, U+xFFFE/F`);
    check(d.bidiControl[c] === (BIDI.has(c) ? 1 : 0), `Bidi_Control at ${U(c)} differs from rule 3's list`);
    check(d.whiteSpace[c] === (WS.has(c) ? 1 : 0), `White_Space at ${U(c)} differs from analyze.py's whitespace step`);
    if (isNoncharacter(c)) check(d.gc[c] === GC.Cn, `noncharacter ${U(c)} is assigned`);
    // the text set is written as code points. Against the pin: it holds every control from U+0080, and nothing
    // else that is assigned but the two line breaks
    if (c >= 0x80) {
      const g = d.gc[c];
      if (g === GC.Cc) check(textRefuses(c), `${U(c)} is a control and the text set admits it`);
      if (textRefuses(c) && g !== GC.Cn) check(g === GC.Cc || isLineBreak(c), `the text set refuses ${U(c)}, which is ${GC_NAMES[g]}`);
    }
  }
  for (const c of [...BIDI, ...INVISIBLE, ...TAGS, ...COSMETIC]) check(d.gc[c] !== GC.Cn, `${U(c)} of rules 3-4 is unassigned at the pin`);
  for (const [c, gc] of d.leftToSdk) {
    check(GC_NAMES[d.gc[c]] === gc, `left-to-sdk.json says ${U(c)} is ${gc}, UnicodeData.txt says ${GC_NAMES[d.gc[c]]}`);
    check(rulesOf(d, c) === 0, `${U(c)} is left to the SDK but the table refuses it (rules mask ${rulesOf(d, c)})`);
  }
  // Full_Composition_Exclusion = CompositionExclusions.txt + singletons + non-starter decompositions (UAX #15)
  for (let c = 0; c < SIZE; c++) {
    const dec = d.decomposition.get(c);
    const canon = dec && dec.tag === null ? dec.mapping : null;
    const derived = d.compositionExclusions.has(c) ||
      (canon !== null && (canon.length === 1 || d.ccc[canon[0]] !== 0));
    check(d.fce[c] === (derived ? 1 : 0), `Full_Composition_Exclusion at ${U(c)} differs from its derivation`);
  }
  for (const [c, dec] of d.decomposition) {
    check(c < HANGUL_S[0] || c > HANGUL_S[1], `${U(c)}: a Hangul syllable has a decomposition field`);
    for (const x of dec.mapping) check(x < HANGUL_S[0] || x > HANGUL_S[1], `${U(c)} decomposes to a Hangul syllable`);
  }
  // NFC_Quick_Check, re-derived from the same data (UAX #15 section 9). The chain's check leans on both facts: the
  // word table refuses every No scalar because each is excluded from composition and so changed by the fold, and a
  // PAIRS search is made only for a Maybe scalar.
  //   No    = Full_Composition_Exclusion, exactly.
  //   Maybe = the scalars that can join a scalar before them, exactly: the second of a primary composite; the Hangul
  //           vowel and trailing jamo (composed by arithmetic, Unicode chapter 3.12); and a scalar outside
  //           Full_Composition_Exclusion whose full canonical decomposition starts with one of those that is a starter
  //           (twelve scalars at 18.0.0, the maybe-start scalars of NfcTables).
  const joins = new Uint8Array(SIZE);
  for (const [, second] of compositions(d)) joins[second] = 1;
  for (let c = HANGUL_V[0]; c <= HANGUL_V[1]; c++) joins[c] = 1;
  for (let c = HANGUL_T[0]; c <= HANGUL_T[1]; c++) joins[c] = 1;
  const maybe = joins.slice();
  for (const [c, dec] of fullDecompositions(d)) {
    if (!d.fce[c] && d.ccc[dec[0]] === 0 && joins[dec[0]] === 1) maybe[c] = 1;
  }
  for (let c = 0; c < SIZE; c++) {
    const qc = d.nfcQc.get(c);
    check((qc === "N") === (d.fce[c] === 1), `NFC_Quick_Check=No at ${U(c)} differs from Full_Composition_Exclusion`);
    check((qc === "M") === (maybe[c] === 1), `NFC_Quick_Check=Maybe at ${U(c)} differs from its derivation (a second of a primary composite, a Hangul vowel or trailing jamo, or a decomposition that starts with one)`);
  }
}

/** Canonical decomposition, recursively expanded (no reordering; Hangul is algorithmic and has no rows). */
export function fullDecompositions(d) {
  const memo = new Map();
  const expand = (c, depth = 0) => {
    if (depth > 32) throw new Error(`decomposition loop at ${U(c)}`);
    const dec = d.decomposition.get(c);
    if (!dec || dec.tag !== null) return [c];
    if (!memo.has(c)) memo.set(c, dec.mapping.flatMap((x) => expand(x, depth + 1)));
    return memo.get(c);
  };
  const rows = [];
  for (const c of [...d.decomposition.keys()].sort((a, b) => a - b)) {
    if (d.decomposition.get(c).tag === null) rows.push([c, expand(c)]);
  }
  return rows;
}

/** Primary composites: [first, second, composite] for each two-scalar canonical mapping not excluded. */
export function compositions(d) {
  const rows = [];
  for (const [c, dec] of d.decomposition) {
    if (dec.tag !== null || d.fce[c]) continue;
    check(dec.mapping.length === 2, `${U(c)}: a primary composite whose mapping is not a pair`);
    rows.push([dec.mapping[0], dec.mapping[1], c]);
  }
  rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (let i = 1; i < rows.length; i++) {
    check(rows[i][0] !== rows[i - 1][0] || rows[i][1] !== rows[i - 1][1], `two composites for ${U(rows[i][0])} ${U(rows[i][1])}`);
  }
  return rows;
}

/** NFKC_CF rows [lo, hi, mapping], one row per run of consecutive code points with the identical mapping. */
export function foldRows(d) {
  // Greedy, ascending: at each code point not yet covered, take the longest of three runs over code points not yet
  // covered: (a) consecutive code points with the identical list -> [lo, hi, list]; (b) and (c) single-scalar
  // mappings with the same offset (mapping - code point) at step 1 or step 2 -> [lo, hi, [first], step]. Ties go to
  // (a), then step 1. A run of one is a three-element row.
  const map = d.nfkcCf;
  const covered = new Set();
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const single = (c) => {
    const m = map.get(c);
    return m && m.length === 1 ? m[0] - c : null;
  };
  const rows = [];
  for (const lo of [...map.keys()].sort((a, b) => a - b)) {
    if (covered.has(lo)) continue;
    const m = map.get(lo);
    let hiA = lo;
    while (map.has(hiA + 1) && !covered.has(hiA + 1) && same(map.get(hiA + 1), m)) hiA++;
    const best = { n: hiA - lo + 1, row: [lo, hiA, m], step: 1 };
    const delta = single(lo);
    if (delta !== null) {
      for (const step of [1, 2]) {
        let hi = lo;
        while (!covered.has(hi + step) && single(hi + step) === delta) hi += step;
        const n = (hi - lo) / step + 1;
        if (n > best.n) Object.assign(best, { n, row: [lo, hi, [lo + delta], step], step });
      }
    }
    const [, hi] = best.row;
    for (let c = lo; c <= hi; c += best.row.length === 4 ? best.step : 1) covered.add(c);
    rows.push(best.row);
  }
  return rows;
}

/** Expand nfkcCasefold rows back to Map(cp -> list); throws on an overlap. */
export function expandFoldRows(rows) {
  const out = new Map();
  for (const r of rows) {
    const [lo, hi, m, step] = r;
    const by = r.length === 4 ? step : 1;
    if (r.length === 4 && (m.length !== 1 || step < 1 || (hi - lo) % step !== 0)) throw new Error(`bad run row ${JSON.stringify(r)}`);
    for (let c = lo; c <= hi; c += by) {
      if (out.has(c)) throw new Error(`U+${hex4(c)} covered twice`);
      out.set(c, r.length === 4 ? [m[0] + (c - lo)] : m);
    }
  }
  return out;
}

/** Rule 3's groups, named as the SDK README names them, over all code points (assigned only). */
export function neverGroups(d) {
  const g = (pred) => rangesOf((c) => d.gc[c] !== GC.Cn && pred(c), 0, 0x10ffff);
  return {
    controls: g((c) => d.gc[c] === GC.Cc),
    privateUse: g((c) => d.gc[c] === GC.Co),
    surrogates: g((c) => d.gc[c] === GC.Cs),
    bidiControls: g((c) => BIDI.has(c)),
    invisibles: g((c) => INVISIBLE.has(c)),
    tagCharacters: g((c) => TAGS.has(c)),
  };
}

/** What the fold of a typed word does with a scalar of each group of `neverGroups` (fold.json `neverAction`;
 *  docs/design/emoji-ids.md section 3, ruled 2026-12-11): "remove" where Unicode's own mapping removes it (NFKC_CF
 *  maps it to nothing), "refuse" where no mapping removes or changes it. `checkNever` holds each group to its
 *  action, so a code point NFKC_CF does not remove cannot sit in a "remove" group. */
export const NEVER_ACTION = {
  controls: "refuse", privateUse: "refuse", surrogates: "refuse", bidiControls: "remove", invisibles: "remove", tagCharacters: "remove",
};

/** The groups of `never` against their actions; throws on the first check that fails. No code point is in two
 *  groups. A "remove" group holds only code points NFKC_CF maps to nothing (so the fold removes where Unicode
 *  removes, and nowhere else). A "refuse" group holds only code points NFKC_CF leaves as they are and no word
 *  holds (from U+0080 a row of the word table; below it, outside a word's ASCII). And NFKC_CF maps nothing TO a
 *  code point of a group, so a fold never holds one it did not get from a flag typed whole. */
export function checkNever(d, never, actions, word) {
  check(JSON.stringify(Object.keys(never)) === JSON.stringify(Object.keys(actions)), "neverAction does not name exactly the groups of never, in their order");
  const groupOf = new Map();
  for (const [group, rows] of Object.entries(never)) {
    const action = actions[group];
    check(action === "remove" || action === "refuse", `neverAction.${group} is ${JSON.stringify(action)}`);
    for (const [lo, hi] of rows) {
      for (let c = lo; c <= hi; c++) {
        check(!groupOf.has(c), `${U(c)} is in two groups of never, ${groupOf.get(c)} and ${group}`);
        groupOf.set(c, group);
        const m = d.nfkcCf.get(c);
        if (action === "remove") {
          check(m !== undefined && m.length === 0, `never.${group} is marked "remove" and NFKC_CF does not map ${U(c)} to nothing: no Unicode mapping removes it, so it belongs in a group whose action is "refuse"`);
        } else {
          check(!changesFold(d, c), `never.${group} is marked "refuse" and NFKC_CF changes ${U(c)}`);
        }
        check(c < 0x80 ? !ASCII_OK.has(c) : word(c), `${U(c)} of never.${group} is a word character`);
      }
    }
  }
  for (const [c, m] of d.nfkcCf) for (const x of m) check(!groupOf.has(x), `NFKC_CF maps ${U(c)} to ${U(x)}, a code point of never.${groupOf.get(x)}`);
}

/** analyze.py's whitespace step: each run of whitespace (and any `_` inside a run) becomes one `_`; leading and
 *  trailing runs are dropped. */
export function whitespaceStep(s) {
  const out = [];
  let run = false;
  for (const ch of s) {
    if (WS.has(ch.codePointAt(0)) || (ch === "_" && run)) {
      run = true;
      continue;
    }
    if (run && out.length) out.push("_");
    run = false;
    out.push(ch);
  }
  return out.join("");
}

/** The SDK's table-vectors.txt for `table` (analyze.py section 6). With `opts.context`, a word holding a scalar
 *  the context rule is asked about before the table (U+200D, U+200C, a flag's tag characters) is left out: the table
 *  alone does not say what the chain does with it, and emoji-vectors.json does. */
export function tableVectors(table, refuses, left, curated, opts = {}) {
  const lines = [];
  const seen = new Set();
  const add = (cps, code, why) => {
    if (opts.context && cps.some(needsContext)) return;
    const h = utf8Hex(cps);
    if (seen.has(h)) return;
    seen.add(h);
    lines.push(`${h} ${code} ${why}\n`);
  };
  const one = (c) => [0x61, c];
  for (const [a, b] of table) {
    const lo = isSurrogate(a) ? Math.max(a, 0xe000) : a;
    const hi = isSurrogate(b) ? Math.min(b, 0xd7ff) : b;
    for (const c of [...new Set([lo, hi])].sort((x, y) => x - y)) {
      if (a <= c && c <= b && !isSurrogate(c)) add(one(c), 7, `U+${hex4(c)} first or last of ${hex4(a)}-${hex4(b)}`);
    }
    for (const c of [a - 1, b + 1]) {
      if (c >= 0x80 && c <= 0x10ffff && !isSurrogate(c) && !refuses(c)) add(one(c), 0, `U+${hex4(c)} beside ${hex4(a)}-${hex4(b)}`);
    }
  }
  for (const c of [...left].sort((x, y) => x - y)) add(one(c), 0, `U+${hex4(c)} left to the SDK`);
  for (const v of curated) {
    check(whitespaceStep(v.folded) === v.folded, `vectors.json folded form of ${JSON.stringify(v.typed)} is not whitespace-stepped`);
    for (const [w, form] of [[v.folded, "folded"], [whitespaceStep(v.typed), "typed"]]) {
      const cps = scalars(w);
      if (!cps.length || cps.some((c) => c < 0x80 && !ASCII_OK.has(c)) || Buffer.byteLength(w, "utf8") > 255) continue;
      const bad = cps.find((c) => c >= 0x80 && refuses(c));
      add(cps, bad !== undefined ? 7 : 0, `${form}: ${v.note}` + (bad !== undefined ? ` (U+${hex4(bad)})` : ""));
    }
  }
  const head = opts.context
    ? "# <word as UTF-8 hex> <expected: 7 a scalar of chain-table.txt, 0 none of it> <why>; no word here holds U+200D, U+200C or a flag's tag character (emoji-vectors.json)\n"
    : "# <word as UTF-8 hex> <expected: 7 a scalar of chain-table.txt, 0 none of it> <why>\n";
  return head + lines.join("");
}

/** The curated vectors of the SDK's vectors.json whose fold the rule of docs/design/emoji-ids.md changes. The file
 *  is a byte-for-byte copy and is not edited: `typed` names the vector (its scalars), `was` is the fold the file
 *  states (ICU's NFKC_Casefold), `now` the fold of section 3. `curatedNow` applies the list and stops unless it is
 *  exactly the set of curated vectors the new fold changes. */
export const CURATED_OVERRIDES = [
  { typed: [0x645, 0x6cc, 0x200c, 0x62e, 0x648, 0x627, 0x647, 0x645], was: [0x645, 0x6cc, 0x62e, 0x648, 0x627, 0x647, 0x645], now: [0x645, 0x6cc, 0x200c, 0x62e, 0x648, 0x627, 0x647, 0x645], note: "Persian with ZWNJ (the fold keeps it: it stands between two joining letters)" },
  { typed: [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467], was: [0x1f468, 0x1f469, 0x1f467], now: [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467], note: "ZWJ sequence (the fold keeps the joiners: each stands between two pictographs)" },
  { typed: [0x2122], was: [0x74, 0x6d], now: [0x2122], note: "trade mark (an emoji: the fold keeps it)" },
  { typed: [0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f], was: [0x1f3f4], now: [0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f], note: "Scotland flag (the fold keeps a flag's tag characters)" },
  { typed: [0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f], was: [0x1f3f4], now: [0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f], note: "England flag (the fold keeps a flag's tag characters)" },
  { typed: [0x1f3f4, 0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073, 0xe007f], was: [0x1f3f4], now: [0x1f3f4, 0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073, 0xe007f], note: "Wales flag (the fold keeps a flag's tag characters)" },
];

/** The curated vectors with the fold of today: each vector's `folded` is the reference fold of its typed word
 *  (white-space step, fold, white-space step). A vector whose fold differs from the file's must be in `overrides`
 *  with exactly the old and the new fold, and an override must name a vector whose fold did change. A typed word the
 *  fold gives no word for (a control, a private-use character, nothing left) keeps the file's fold: the file states
 *  what ICU's fold gives, and the rule there has not changed. A typed word with a bidi control, an invisible
 *  character or a stray tag character is folded like any other since 2026-12-11, and the fold equals the file's:
 *  ICU's NFKC_Casefold removes the same code points. Returns { curated, applied }. */
export function curatedNow(curated, F, overrides = CURATED_OVERRIDES) {
  const text = (cps) => String.fromCodePoint(...cps);
  const byTyped = new Map(overrides.map((o) => [text(o.typed), o]));
  check(byTyped.size === overrides.length, "CURATED_OVERRIDES names a typed word twice");
  const applied = [];
  const out = curated.map((v) => {
    const o = byTyped.get(v.typed);
    const r = F.fold(scalars(whitespaceStep(v.typed)));
    const now = r.ok || r.rule === "refused-character" ? whitespaceStep(text(r.word)) : v.folded;
    if (o === undefined) {
      check(now === v.folded, `the fold of the curated vector ${JSON.stringify(v.note)} is now ${scalars(now).map(U).join(" ")}, the file states ${scalars(v.folded).map(U).join(" ")}, and CURATED_OVERRIDES does not list it`);
      return v;
    }
    check(text(o.was) === v.folded, `CURATED_OVERRIDES states another old fold than vectors.json for ${JSON.stringify(v.note)}`);
    check(text(o.now) === now, `CURATED_OVERRIDES states another new fold than the reference for ${JSON.stringify(v.note)}: ${scalars(now).map(U).join(" ")}`);
    check(now !== v.folded, `CURATED_OVERRIDES lists ${JSON.stringify(v.note)}, whose fold did not change`);
    applied.push({ typed: o.typed, was: o.was, now: o.now, note: v.note, newNote: o.note });
    return { typed: v.typed, folded: now, note: o.note };
  });
  return { curated: out, applied };
}

/** The name of a code point for a comment: its UnicodeData name, its range's name, or what it is. */
function nameOf(d, c) {
  if (d.names.has(c)) return d.names.get(c);
  const r = d.ranges.find((x) => x.lo <= c && c <= x.hi);
  if (r) return `<${r.name}>`;
  return isNoncharacter(c) ? "<noncharacter>" : "<unassigned>";
}

/** The combined table: [lo, hi, flags] (bit 0 refused in a word, bit 1 refused in a text), and its outputs. */
export function combinedTable(d, wordRefuses, textSet, label) {
  const entries = valueRuns((c) => (wordRefuses(c) ? 1 : 0) | (textSet(c) ? 2 : 0));
  const bytes = Buffer.alloc(entries.length * 7);
  entries.forEach(([lo, hi, f], i) => {
    bytes.writeUIntBE(lo, i * 7, 3);
    bytes.writeUIntBE(hi, i * 7 + 3, 3);
    bytes.writeUInt8(f, i * 7 + 6);
  });
  const hash = keccak256(bytes);
  const depth = Math.floor(Math.log2(entries.length)) + 1;
  const what = (f) => ["", "word", "text", "word, text"][f];
  const cats = (lo, hi) => {
    const s = new Set();
    for (let c = lo; c <= hi; c++) s.add(GC_NAMES[d.gc[c]]);
    return [...s].sort().join(" ");
  };
  const lines = entries.map(([lo, hi, f], i) => {
    const h = bytes.subarray(i * 7, i * 7 + 7).toString("hex");
    const names = lo === hi ? nameOf(d, lo) : `${nameOf(d, lo)} .. ${nameOf(d, hi)}`;
    const sep = i === entries.length - 1 ? ";" : "";
    return `        hex"${h}"${sep} // U+${hex4(lo)}..U+${hex4(hi)} ${what(f)}; ${cats(lo, hi)}; ${names}`;
  });
  lines[0] = lines[0].replace(/^ {8}hex"/, '    bytes internal constant REFUSED = hex"');
  const sol = [
    `// Generated by tools/unicode-tables.mjs from Unicode ${UNICODE} (tools/unicode/${UNICODE}/SOURCES.json): ${label}.`,
    "// Do not edit; regenerate. Sorted disjoint entries of seven bytes lo (3) | hi (3) | flags (1), an inclusive range",
    "// of scalars: flags bit 0 = refused in a word (topic-word/1), bit 1 = refused in a text (text/1).",
    `// Entries: ${entries.length}; bytes: ${bytes.length}; binary-search probes at most: ${depth}.`,
    `// keccak256 of the table bytes: ${hash}`,
    ...lines,
    "",
  ].join("\n");
  const json = {
    unicode: UNICODE,
    what: label,
    format: "entries [lo, hi, flags]: flags bit 0 refused in a word, bit 1 refused in a text; packed: 7 bytes each, lo (3) hi (3) flags (1)",
    count: entries.length,
    bytes: bytes.length,
    probes: depth,
    keccak256: hash,
    entries,
    packed: `0x${bytes.toString("hex")}`,
  };
  return { entries, bytes, hash, depth, sol, json };
}

/** Bit 23 of a six-byte row's lo field: the row refuses every second scalar lo, lo+2, ..., hi (scalars need 21 bits). */
export const STEP_FLAG = 0x800000;

/** The word table's packed rows from its ranges, greedily in ascending order: a maximal run of two or more consecutive
 *  single-scalar ranges exactly two apart becomes one step row [lo, hi, true]; every other range stays a plain row
 *  [lo, hi, false]. */
export function stepRows(ranges) {
  const out = [];
  for (let i = 0; i < ranges.length;) {
    const [lo, hi] = ranges[i];
    let j = i;
    if (lo === hi) {
      while (j + 1 < ranges.length && ranges[j + 1][0] === ranges[j + 1][1] && ranges[j + 1][0] === ranges[j][0] + 2) j++;
    }
    if (j > i) out.push([lo, ranges[j][0], true]);
    else out.push([lo, hi, false]);
    i = j + 1;
  }
  return out;
}

/** Expand packed rows back to ranges (a step row to its single scalars). */
export function expandStepRows(rows) {
  const out = [];
  for (const [lo, hi, step] of rows) {
    if (!step) out.push([lo, hi]);
    else for (let c = lo; c <= hi; c += 2) out.push([c, c]);
  }
  return out;
}

/** A six-byte range table for Solidity: sorted disjoint rows lo (3) | hi (3); `rows` are [lo, hi] or
 *  [lo, hi, step], and a step row carries STEP_FLAG in its lo field. */
export function rangeTable(d, rows, constName, label) {
  const ranges = rows;
  const stepped = rows.some((r) => r[2] === true);
  const bytes = Buffer.alloc(ranges.length * 6);
  ranges.forEach(([lo, hi, step], i) => {
    if (step) check(hi > lo && (hi - lo) % 2 === 0, `step row ${U(lo)}..${U(hi)}`);
    bytes.writeUIntBE(step ? lo | STEP_FLAG : lo, i * 6, 3);
    bytes.writeUIntBE(hi, i * 6 + 3, 3);
  });
  const hash = keccak256(bytes);
  const depth = probes(ranges.length);
  const lines = ranges.map(([lo, hi, step], i) => {
    const cats = new Set();
    for (let c = lo; c <= hi; c += step ? 2 : 1) cats.add(GC_NAMES[d.gc[c]]);
    const names = lo === hi ? nameOf(d, lo) : `${nameOf(d, lo)} .. ${nameOf(d, hi)}`;
    const sep = i === ranges.length - 1 ? ";" : "";
    return `        hex"${bytes.subarray(i * 6, i * 6 + 6).toString("hex")}"${sep} // U+${hex4(lo)}..U+${hex4(hi)}${step ? " step 2" : ""} ${[...cats].sort().join(" ")}; ${names}`;
  });
  lines[0] = lines[0].replace(/^ {8}hex"/, `    bytes internal constant ${constName} = hex"`);
  const sol = [
    `// Generated by tools/unicode-tables.mjs from Unicode ${UNICODE} (tools/unicode/${UNICODE}/SOURCES.json): ${label}.`,
    "// Do not edit; regenerate. Sorted disjoint entries of six bytes lo (3) | hi (3), an inclusive range of refused scalars.",
    ...(stepped ? ["// A row whose lo has bit 23 (0x800000) set is a step row: it refuses lo, lo+2, ..., hi (lo masked)."] : []),
    `// Entries: ${ranges.length}; bytes: ${bytes.length}; binary-search probes at most: ${depth}.`,
    `// keccak256 of the table bytes: ${hash}`,
    ...lines,
    "",
  ].join("\n");
  const json = { count: ranges.length };
  if (stepped) json.ranges = expandStepRows(rows).length;
  Object.assign(json, { bytes: bytes.length, probes: depth, keccak256: hash, packed: `0x${bytes.toString("hex")}` });
  return { sol, json };
}

/** The complete Solidity source `TopicTables.sol` (copied unchanged into src/profiles/): REFUSED_WORD and
 *  REFUSED_TEXT, six-byte entries, one per line, each trailing comment cut so the line stays within 120 columns. */
export function topicTablesSol(d, word, text, wordJ, textJ) {
  const MAX = 120;
  const body = (ranges, name) => ranges.map(([lo, hi, step], i) => {
    const h = [step ? lo | STEP_FLAG : lo, hi].map((x) => x.toString(16).padStart(6, "0")).join("");
    const head = i === 0 ? `    bytes internal constant ${name} = hex"${h}"` : `        hex"${h}"`;
    const code = head + (i === ranges.length - 1 ? ";" : "");
    const cats = new Set();
    for (let c = lo; c <= hi; c += step ? 2 : 1) cats.add(GC_NAMES[d.gc[c]]);
    const names = lo === hi ? nameOf(d, lo) : `${nameOf(d, lo)} .. ${nameOf(d, hi)}`;
    let comment = `// U+${hex4(lo)}..U+${hex4(hi)}${step ? " step 2" : ""} ${[...cats].sort().join(" ")}; ${names}`;
    if (code.length + 1 + comment.length > MAX) {
      comment = comment.slice(0, MAX - code.length - 1);
      const cut = comment.lastIndexOf(" ");
      comment = comment.slice(0, cut).replace(/[ ;.]+$/, "");
    }
    const line = `${code} ${comment}`;
    if (line.length > MAX || /[^\x20-\x7e]/.test(line)) throw new Error(`TopicTables.sol line: ${line}`);
    return line;
  });
  const doc = [
    "/// @title TopicTables: the refused code points of `topic-word/1` and `text/1`",
    `/// @notice GENERATED by tools/unicode-tables.mjs from Unicode ${UNICODE} (tools/unicode/${UNICODE}/SOURCES.json). Do not`,
    "///         edit; regenerate, and `node tools/unicode-tables.mjs --check` compares this file with the generator's",
    "///         output. REFUSED_WORD is the word table: rules 1-6 of the word-characters design, unassigned code points",
    "///         admitted (ruled 2026-12-10). REFUSED_TEXT is the text rule's refused set, which is also what a name",
    "///         refuses from U+0080: the C1 controls, U+2028, U+2029 and the noncharacters. Each is sorted, disjoint",
    "///         rows of six bytes lo (3) | hi (3), an inclusive range of scalars from U+0080, sorted by lo with bit 23",
    "///         masked off. In REFUSED_WORD only, bit 23 of lo (0x800000) marks a step row, commented `step 2`: it",
    "///         refuses every second scalar lo, lo+2, ..., hi. A scalar s is refused when the last row whose masked lo",
    "///         is <= s has s <= hi and either the flag clear or (s - lo) even. REFUSED_TEXT has no step rows.",
    `///         REFUSED_WORD: ${wordJ.count} rows (${wordJ.ranges} ranges), ${wordJ.bytes} bytes, at most ${wordJ.probes} probes, keccak256`,
    `///         ${wordJ.keccak256}.`,
    `///         REFUSED_TEXT: ${textJ.count} entries, ${textJ.bytes} bytes, at most ${textJ.probes} probes, keccak256`,
    `///         ${textJ.keccak256}.`,
  ];
  for (const l of doc) if (l.length > MAX) throw new Error(`TopicTables.sol doc line too long: ${l}`);
  return [
    "// SPDX-License-Identifier: MIT",
    "pragma solidity 0.8.37;",
    "",
    ...doc,
    "library TopicTables {",
    ...body(word, "REFUSED_WORD"),
    "",
    ...body(text, "REFUSED_TEXT"),
    "}",
    "",
  ].join("\n");
}

/** The two context tables of docs/design/emoji-ids.md section 4 and the complete Solidity source
 *  `TopicContextTables.sol` (copied unchanged into src/profiles/). PICTOGRAPH: `pictographRanges` [lo, hi], six
 *  bytes a row. JOINING: `joiningRows` [lo, hi, class], class 1 D, 2 L, 3 R, 4 T, seven bytes a row. Both sorted
 *  and disjoint, adjacent ranges (of one class) merged. `code` is the context table contract's code: a zero byte
 *  (STOP), then PICTOGRAPH, then JOINING. */
export function contextTables(d, pictographRanges, joiningRows) {
  const MAX = 120;
  const pb = Buffer.alloc(pictographRanges.length * 6);
  pictographRanges.forEach(([lo, hi], i) => {
    pb.writeUIntBE(lo, i * 6, 3);
    pb.writeUIntBE(hi, i * 6 + 3, 3);
  });
  const jb = Buffer.alloc(joiningRows.length * 7);
  joiningRows.forEach(([lo, hi, k], i) => {
    check(k >= 1 && k <= 4, `JOINING row ${U(lo)}..${U(hi)} has class ${k}`);
    jb.writeUIntBE(lo, i * 7, 3);
    jb.writeUIntBE(hi, i * 7 + 3, 3);
    jb.writeUInt8(k, i * 7 + 6);
  });
  const sorted = (rows) => rows.every(([lo, hi], i) => hi >= lo && (i === 0 || lo > rows[i - 1][1]));
  check(sorted(pictographRanges) && sorted(joiningRows), "a context table is not sorted and disjoint");
  joiningRows.forEach(([lo, , k], i) => check(i === 0 || lo > joiningRows[i - 1][1] + 1 || joiningRows[i - 1][2] !== k, `JOINING rows at ${U(lo)} are adjacent, of one class, and not merged`));
  const code = Buffer.concat([Buffer.from([0]), pb, jb]);
  const json = { pictograph: packedJson(pb, pictographRanges.length), joining: packedJson(jb, joiningRows.length), code: { bytes: code.length, keccak256: keccak256(code) } };
  const hx = (v, n) => v.toString(16).padStart(n * 2, "0");
  const names = (lo, hi) => (lo === hi ? nameOf(d, lo) : `${nameOf(d, lo)} .. ${nameOf(d, hi)}`);
  const constant = (name, entries) => entries.map(([h, comment], i) => {
    const head = i === 0 ? `    bytes internal constant ${name} = hex"${h}"` : `        hex"${h}"`;
    return solLine(head + (i === entries.length - 1 ? ";" : ""), comment);
  });
  const pict = pictographRanges.map(([lo, hi]) => [hx(lo, 3) + hx(hi, 3), `U+${hex4(lo)}..U+${hex4(hi)} ${names(lo, hi)}`]);
  const join = joiningRows.map(([lo, hi, k]) => [hx(lo, 3) + hx(hi, 3) + hx(k, 1), `U+${hex4(lo)}..U+${hex4(hi)} ${JOINING_TYPES[k - 1]}; ${names(lo, hi)}`]);
  const doc = [
    "/// @title TopicContextTables: where a joiner is admitted in a word (`topic-word/1`)",
    `/// @notice GENERATED by tools/unicode-tables.mjs from Unicode ${UNICODE} (tools/unicode/${UNICODE}/SOURCES.json:`,
    "///         emoji/emoji-data.txt and extracted/DerivedJoiningType.txt). Do not edit; regenerate, and",
    "///         `node tools/unicode-tables.mjs --check` compares this file with the generator's output. The rule that",
    "///         reads them is docs/design/emoji-ids.md; its JS twin is tools/unicode/word-chain.mjs.",
    "///         PICTOGRAPH: the scalars with Extended_Pictographic, sorted, disjoint rows of six bytes",
    `///         lo (3) | hi (3), adjacent ranges merged: ${json.pictograph.count} rows, ${json.pictograph.bytes} bytes, at most ${json.pictograph.probes} probes, keccak256`,
    `///         ${json.pictograph.keccak256}.`,
    "///         JOINING: Joining_Type, sorted, disjoint rows of seven bytes lo (3) | hi (3) | class (1), where class",
    "///         is 1 Dual_Joining (D), 2 Left_Joining (L), 3 Right_Joining (R), 4 Transparent (T); adjacent ranges of",
    `///         one class merged; a scalar in no row is none of them (U or C): ${json.joining.count} rows, ${json.joining.bytes} bytes, at most`,
    `///         ${json.joining.probes} probes, keccak256 ${json.joining.keccak256}.`,
    `///         The table contract's code is 0x00 | PICTOGRAPH | JOINING (${json.code.bytes} bytes), keccak256`,
    `///         ${json.code.keccak256}.`,
  ];
  for (const l of doc) if (l.length > MAX || /[^\x20-\x7e]/.test(l)) throw new Error(`TopicContextTables.sol doc line: ${l}`);
  const sol = [
    "// SPDX-License-Identifier: MIT",
    "pragma solidity 0.8.37;",
    "",
    ...doc,
    "library TopicContextTables {",
    `    uint256 internal constant PICTOGRAPH_BYTES = ${json.pictograph.bytes};`,
    `    uint256 internal constant JOINING_BYTES = ${json.joining.bytes};`,
    "",
    ...constant("PICTOGRAPH", pict),
    "",
    ...constant("JOINING", join),
    "}",
    "",
  ].join("\n");
  return { json, sol };
}

/** What the context rule and the fold rely on, checked against the data; throws on the first that fails.
 *  `chain` is the twin over the packed tables, `F` the reference fold over fold.json. */
export function contextChecks(d, { word, chain, F, S, emojiKept }) {
  const ZWNJ = 0x200c, ZWJ = 0x200d, BLACK_FLAG = 0x1f3f4;
  // a virama is read from the NFC table: every scalar of class 9 is admitted and has a PROPS row of class 9
  for (let c = 0; c < SIZE; c++) {
    if (d.ccc[c] !== 9) continue;
    check(c >= 0x80 && !word(c), `the virama ${U(c)} is refused by the word table`);
    check(chain.cccOf(c) === 9, `the virama ${U(c)} does not read as class 9 from NfcTables.PROPS`);
    check(F.cccOf(c) === 9, `the virama ${U(c)} does not read as class 9 from fold.json`);
  }
  // the scalars the context rule is asked about before the table: still rows of the word table, no NFC properties,
  // and no joining class for the two joiners
  for (let c = 0; c < SIZE; c++) {
    if (!needsContext(c)) continue;
    check(word(c), `${U(c)} is asked of the context rule and is not a row of the word table`);
    const [cc, tr, fl] = chain.nfc.propsOf(c);
    check(cc === 0 && tr === 0 && fl === 0, `${U(c)} has a row in NfcTables.PROPS`);
    check(d.ccc[c] === 0 && !d.decomposition.has(c), `${U(c)} has a combining class or a decomposition`);
  }
  for (const c of [ZWNJ, ZWJ]) {
    check(chain.joiningOf(c) === 0, `${U(c)} is in a JOINING row`);
    check(d.joiningType[c] === 0 || d.joiningType[c] === 5, `${U(c)} has Joining_Type ${JOINING_TYPES[d.joiningType[c] - 1]}`);
  }
  for (let c = 0x1f3fb; c <= 0x1f3ff; c++) check(!chain.isPictograph(c) && !F.isPictograph(c), `the skin tone ${U(c)} is in PICTOGRAPH`);
  for (let c = 0; c < SIZE; c++) if (d.regionalIndicator[c]) check(!chain.isPictograph(c), `the regional indicator ${U(c)} is in PICTOGRAPH`);
  check(chain.isPictograph(BLACK_FLAG) && F.isPictograph(BLACK_FLAG), "U+1F3F4 is not in PICTOGRAPH");
  check(BLACK_FLAG < 0x80 || !word(BLACK_FLAG), "the word table refuses U+1F3F4");
  // the two readings of each table agree on every scalar
  for (let c = 0; c < SIZE; c++) {
    check(chain.isPictograph(c) === (d.extPict[c] === 1) && F.isPictograph(c) === (d.extPict[c] === 1), `PICTOGRAPH differs from Extended_Pictographic at ${U(c)}`);
    const k = d.joiningType[c] >= 1 && d.joiningType[c] <= 4 ? d.joiningType[c] : 0;
    check(chain.joiningOf(c) === k && F.joinClass(c) === (k ? JOINING_TYPES[k - 1] : "x"), `JOINING differs from Joining_Type at ${U(c)}`);
  }
  // the fold: no mapping makes a joiner, a tag character or the black flag; every tag character is one the mapping
  // removes (so the fold removes it outside a flag: `checkNever`); the kept emoji map to themselves
  for (const [c, m] of d.nfkcCf) {
    for (const x of m) check(x !== ZWNJ && x !== ZWJ && x !== BLACK_FLAG && !TAGS.has(x), `NFKC_CF maps ${U(c)} to ${U(x)}`);
  }
  for (const c of TAGS) check((d.nfkcCf.get(c) ?? [c]).length === 0, `NFKC_CF does not remove the tag character ${U(c)}`);
  for (const c of emojiKept) {
    const r = F.fold([c]);
    check(r.ok && r.word.length === 1 && r.word[0] === c, `the fold changes the kept emoji ${U(c)}`);
    check(chain.wordRefusal(Buffer.from(String.fromCodePoint(c), "utf8")) === 0, `the chain refuses the kept emoji ${U(c)}`);
  }
  // the display rule (section 2.4; tools/unicode/word-show.mjs) reads "an emoji with text presentation by default"
  // from three tables of fold.json: a pictograph that has no Emoji_Presentation and is assigned. That is Emoji=Yes
  // and Emoji_Presentation=No above U+007F, scalar for scalar; and the black flag shows as an emoji by default, so
  // the rule puts no selector between it and a flag's tag characters
  if (S) {
    for (let c = 0; c < SIZE; c++) {
      check(d.emojiPresentation[c] !== 1 || d.emoji[c] === 1, `${U(c)} has Emoji_Presentation and not Emoji`);
      const text = c > 0x7f && d.emoji[c] === 1 && d.emojiPresentation[c] !== 1;
      check(S.isTextEmoji(c) === text, `${U(c)}: the display rule's reading (a pictograph with no Emoji_Presentation that is assigned) ${S.isTextEmoji(c) ? "holds" : "does not hold"}, and Emoji=Yes with Emoji_Presentation=No above U+007F ${text ? "holds" : "does not"}: the rule needs the Emoji property as a table of its own`);
    }
    check(d.emojiPresentation[BLACK_FLAG] === 1, "U+1F3F4 has no Emoji_Presentation: the display rule would put U+FE0F between the black flag and a flag's tag characters");
  }
}

/** Stable JSON: top-level keys in the given order, each array of rows one row per line. */
export function stableJson(obj) {
  const keys = Object.keys(obj);
  const parts = keys.map((k) => {
    const v = obj[k];
    if (Array.isArray(v) && v.length && (Array.isArray(v[0]) || typeof v[0] === "object")) {
      return `  ${JSON.stringify(k)}: [\n${v.map((r) => `    ${JSON.stringify(r)}`).join(",\n")}\n  ]`;
    }
    return `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  });
  return `{\n${parts.join(",\n")}\n}\n`;
}

/** Every output, from parsed data `d` and the input files' sources ([{ file, sha256 }]). */
export function generate(d, sources) {
  checkDefinition(d);
  const masks = new Uint8Array(SIZE);
  const sdkMasks = new Uint8Array(SIZE);
  for (let c = 0x80; c < SIZE; c++) {
    masks[c] = rulesOf(d, c);
    sdkMasks[c] = rulesOf(d, c, { sdk: true });
  }
  const NO_FOLD = RULE.NONCHAR | RULE.IGNORABLE | RULE.NEVER | RULE.COSMETIC | RULE.CLASS;
  // every emoji above U+007F is a word character: none is left in the table by a rule that the emoji exception
  // does not lift (a noncharacter, a default-ignorable, rule 3 or rule 4). The kept emoji are the ones the SDK's
  // definition refused: exactly the scalars on which the two definitions differ
  const ruleNames = (m) => Object.entries(RULE).filter(([, bit]) => (m & bit) !== 0).map(([name]) => name).join(", ");
  const emojiKept = [];
  for (let c = 0x80; c < SIZE; c++) {
    if (isWordEmoji(d, c)) {
      check(masks[c] === 0, `${U(c)} has Emoji=Yes and the word table still refuses it, by a rule the emoji exception does not lift (${ruleNames(masks[c])}): every emoji is to be a word character (docs/design/emoji-ids.md section 3)`);
      if (sdkMasks[c] !== 0) {
        check((sdkMasks[c] & ~(RULE.CLASS | RULE.FOLD)) === 0, `${U(c)} has Emoji=Yes and the SDK's definition refuses it by another rule than 5 or 6 (${ruleNames(sdkMasks[c])})`);
        emojiKept.push(c);
      }
    }
    check((sdkMasks[c] !== 0 && masks[c] === 0) === emojiKept.includes(c), `${U(c)}: the word table and the SDK's definition differ on it, and it is not a kept emoji (or it is one and they agree)`);
    check(masks[c] === 0 || sdkMasks[c] !== 0, `${U(c)}: refused now, admitted by the SDK's definition`);
  }
  // the tripwire: at this pin the kept emoji are the 31 of EMOJI_KEPT_18
  for (const c of emojiKept) check(EMOJI_KEPT_18.includes(c), `the kept emoji ${U(c)} is not one of the ${EMOJI_KEPT_18.length} of Unicode ${UNICODE} (EMOJI_KEPT_18): the data changed, or the rule did`);
  if (EMOJI_KEPT_18.every((c) => d.gc[c] !== GC.Cn)) {
    for (const c of EMOJI_KEPT_18) check(emojiKept.includes(c), `${U(c)} is one of the ${EMOJI_KEPT_18.length} kept emoji of Unicode ${UNICODE} (EMOJI_KEPT_18) and the data does not make it one: the data changed, or the rule did`);
  }
  {
    // each kept emoji is its own NFC in every word: it has no canonical decomposition and no combining class, and
    // where it is half of a composition the other half is a scalar no word holds (U+2194 with the overlay U+0338)
    const pairs = compositions(d);
    for (const c of emojiKept) {
      const dec = d.decomposition.get(c);
      check(!(dec && dec.tag === null) && d.ccc[c] === 0, `the kept emoji ${U(c)} is not its own NFC`);
      for (const [first, second, composite] of pairs) {
        check(composite !== c, `the kept emoji ${U(c)} is a composite`);
        if (first === c) check(masks[second] !== 0, `the kept emoji ${U(c)} composes with ${U(second)}, which a word admits`);
        if (second === c) check(masks[first] !== 0, `the kept emoji ${U(c)} composes after ${U(first)}, which a word admits`);
      }
    }
  }
  const word = (c) => masks[c] !== 0;
  const sdkWord = (c) => sdkMasks[c] !== 0;
  const withoutFold = (c) => (masks[c] & NO_FOLD) !== 0;
  const refuseUnassigned = (c) => masks[c] !== 0 || d.gc[c] === GC.Cn;
  const text = (c) => textRefuses(c);

  const table = rangesOf(word);
  const tableWithoutFold = rangesOf(withoutFold);
  const tableRefuseUnassigned = rangesOf(refuseUnassigned);
  const textTable = rangesOf(text);
  for (const [lo, hi] of textTable) {
    for (let c = lo; c <= hi; c++) check(word(c), `the text set holds ${U(c)}, which the word table admits`);
  }
  // a name and a text refuse the same scalars from U+0080 (FilesName.excluded)
  for (let c = 0x80; c < SIZE; c++) check(text(c) === filesNameExcluded(c), `a text and a name differ at ${U(c)}`);

  const combined = combinedTable(d, word, text, "rules 1-6, unassigned code points admitted (option (i), the working default)");

  const wordRows = stepRows(table);
  {
    const back = expandStepRows(wordRows);
    check(back.length === table.length && back.every(([a, b], i) => a === table[i][0] && b === table[i][1]), "the word table's step rows do not expand to its ranges");
  }
  const wordT = rangeTable(d, wordRows, "REFUSED_WORD", "the word table, rules 1-6, unassigned code points admitted (option (i), the working default)");
  const textT = rangeTable(d, textTable, "REFUSED_TEXT", "the text rule's refused set: the C1 controls, U+2028, U+2029 and the noncharacters");
  const keptBy = (c) => ((sdkMasks[c] & RULE.FOLD) !== 0 ? ((sdkMasks[c] & RULE.CLASS) !== 0 ? "rules 5 and 6" : "rule 6") : `rule 5, ${GC_NAMES[d.gc[c]]}`);
  const left = [...d.leftToSdk.keys()].sort((a, b) => a - b);
  // the SDK's definition (2026-11-26), computed to compare with the SDK's files and not emitted
  const sdk = {
    table: rangesOf(sdkWord),
    tableWithoutFold: rangesOf((c) => (sdkMasks[c] & NO_FOLD) !== 0),
    tableRefuseUnassigned: rangesOf((c) => sdkMasks[c] !== 0 || d.gc[c] === GC.Cn),
  };
  sdk.vectors = tableVectors(sdk.table, sdkWord, left, d.curated);

  // the context tables (docs/design/emoji-ids.md section 4)
  const pictographRanges = rangesOf((c) => d.extPict[c] === 1, 0, 0x10ffff);
  const joiningRows = valueRuns((c) => (d.joiningType[c] >= 1 && d.joiningType[c] <= 4 ? d.joiningType[c] : 0), 0, 0x10ffff);
  const contextT = contextTables(d, pictographRanges, joiningRows);

  const never = neverGroups(d);
  {
    const union = (c) => Object.values(never).some((rs) => inRanges(rs, c));
    for (let c = 0; c < SIZE; c++) {
      const want = c < 0x80 ? d.gc[c] === GC.Cc : (masks[c] & RULE.NEVER) !== 0;
      check(union(c) === want, `fold.json never groups differ from rule 3 at ${U(c)}`);
    }
    checkNever(d, never, NEVER_ACTION, word);
    const back = expandFoldRows(foldRows(d));
    check(back.size === d.nfkcCf.size, "nfkcCasefold rows cover a different number of code points");
    for (const [c, m] of d.nfkcCf) check(back.has(c) && back.get(c).length === m.length && back.get(c).every((x, i) => x === m[i]), `nfkcCasefold rows differ at ${U(c)}`);
  }
  const fold = {
    unicode: UNICODE,
    notes: "nfkcCasefold: NFKC_CF from DerivedNormalizationProps.txt, ascending by lo, the code points of two rows never " +
      "overlap, and a code point in no row maps to itself. Two row forms: [lo, hi, [mapped...]] maps every code point " +
      "lo..hi to the same list (an empty list means removed); [lo, hi, [first], step] (step >= 1) is a run covering " +
      "lo, lo+step, lo+2*step, ... up to hi, where code point c maps to the single scalar first + (c - lo); with step 2 " +
      "the code points in between are not in the row. decomposition: canonical mappings from UnicodeData.txt, " +
      "recursively expanded, not reordered; ccc: non-zero canonical combining classes; composition: primary composites " +
      "(two-scalar canonical mappings minus Full_Composition_Exclusion). Hangul syllables U+AC00-D7A3 are algorithmic " +
      "(Unicode chapter 3.12): no rows for them in decomposition or composition. toNFKC_Casefold(X) = NFC(each scalar " +
      "of X, as typed, mapped through nfkcCasefold) (UAX #44; not NFD first). refusedWord: the chain's word table (rules 1-6, unassigned admitted); " +
      "refusedText: the text rule's refused set (the C1 controls, the line breaks U+2028 and U+2029, and the noncharacters; a files-name/3 name refuses the same scalars); both from U+0080. whiteSpace: White_Space, ASCII included. " +
      "unassigned: every code point whose General_Category is Cn at this pin, noncharacters INCLUDED (the chain's " +
      "option (ii) table is refusedWord plus these). never: rule 3's groups as the SDK README names them, assigned " +
      "code points only, from U+0000 (controls includes the C0 controls and DEL; from U+0080 the union equals rule 3); " +
      "no code point is in two groups. neverAction: for each group of never, what the fold of a typed word does with " +
      "a scalar of that group, \"refuse\" or \"remove\"; a reader takes the action from this key and hard-codes none. " +
      "refuse (controls, privateUse, surrogates): the typed word is refused; nfkcCasefold leaves each of these code " +
      "points as it is and no word holds one (the ASCII rule refuses it below U+0080, the word table from there), so " +
      "an implementation that leaves one in place for its word check gives no word either. remove (bidiControls, invisibles, tagCharacters): the scalar is " +
      "dropped from the typed word, which is never refused for it; nfkcCasefold maps each of these code points to " +
      "nothing, so the removal is Unicode's own (a tag character inside a flag typed whole is kept: exception two). " +
      "A typed word of which nothing is left is refused (empty). " +
      "wordContext: the fold of a typed word is toNFKC_Casefold with three exceptions (docs/design/emoji-ids.md " +
      "section 3). One: an emoji maps to itself, an emoji being a scalar above U+007F with Emoji=Yes; emojiKept lists " +
      "the ones for which that changes anything, so the trade mark sign stays an emoji and does not become tm. Two: a flag in the typed word is kept whole, U+1F3F4, " +
      "then 3 to 7 scalars each in U+E0030-E0039 or U+E0061-E007A, then U+E007F; a flag is looked for in the word as " +
      "typed, before anything is removed or mapped, and a tag character anywhere else is removed (neverAction). Three: U+200D and U+200C are not removed by the mapping; after the mapping and NFC each is judged " +
      "where it stands, the ones that fail are removed, and NFC and the judging repeat until none fails. U+200D " +
      "stays when the scalar after it is in extendedPictographic and before it stands a scalar of " +
      "extendedPictographic, or a skin tone U+1F3FB-1F3FF directly after one, or the end tag of a flag. U+200D and " +
      "U+200C stay directly after a scalar whose ccc is 9. U+200C stays where, passing joiningType T scalars only, an " +
      "L or D scalar stands before it and an R or D scalar after it. nfkcCasefold stays Unicode's own mapping: the " +
      "exceptions are the algorithm's. extendedPictographic: Extended_Pictographic, ranges from U+0000. " +
      "emojiPresentation: Emoji_Presentation, ranges from U+0000, the shape of extendedPictographic. The display rule " +
      "of a stored word reads it (docs/design/emoji-ids.md section 2.4; tools/unicode/word-show.mjs): a reader shows " +
      "U+FE0F after a scalar of extendedPictographic that is in neither emojiPresentation nor unassigned (an emoji " +
      "with text presentation by default: Emoji=Yes and Emoji_Presentation=No above U+007F) unless a skin tone " +
      "U+1F3FB-1F3FF follows it, and between an ASCII digit and U+20E3; nowhere else. joiningType: " +
      "[lo, hi, class] for Joining_Type D, L, R and T (a code point in no row is none of them). emojiKept: the emoji " +
      "that rule 5 or rule 6 of the word table's definition would refuse (nfkcCasefold would change it, or its general " +
      "category is punctuation or a math symbol); the word table admits each, and the fold maps each to itself.",
    sources,
    nfkcCasefold: foldRows(d),
    decomposition: fullDecompositions(d),
    ccc: valueRuns((c) => d.ccc[c], 0, 0x10ffff),
    composition: compositions(d),
    whiteSpace: rangesOf((c) => d.whiteSpace[c] === 1, 0, 0x10ffff),
    refusedWord: table,
    refusedText: textTable,
    leftToSdk: left,
    unassigned: rangesOf((c) => d.gc[c] === GC.Cn, 0, 0x10ffff),
    never,
    neverAction: NEVER_ACTION,
    extendedPictographic: pictographRanges,
    emojiPresentation: rangesOf((c) => d.emojiPresentation[c] === 1, 0, 0x10ffff),
    joiningType: joiningRows.map(([lo, hi, k]) => [lo, hi, JOINING_TYPES[k - 1]]),
    emojiKept,
  };

  // fold vectors: every NormalizationTest.txt row's c1 -> c2 (NFC), and NFKC_CF samples per code point: both ends of
  // every nfkcCasefold row and the code point after each row (identity unless the next row starts there)
  const nfc = d.normTest.map((r) => [r.cols[0], r.cols[1]]);
  const samples = new Map();
  for (const [lo, hi] of fold.nfkcCasefold) {
    for (const c of [lo, hi, hi + 1]) if (c <= 0x10ffff && !samples.has(c)) samples.set(c, foldOf(d, c));
  }
  const foldVectors = {
    unicode: UNICODE,
    notes: "nfc: [source, NFC(source)] for every row of NormalizationTest.txt (columns c1 and c2). nfkcCasefold: " +
      "[scalar, NFKC_CF(scalar)] samples, the ends of every mapping row and the code point after it.",
    sources,
    nfc,
    nfkcCasefold: [...samples].sort((a, b) => a[0] - b[0]),
  };

  const sum = (rs) => rs.reduce((n, [a, b]) => n + b - a + 1, 0);
  const byRule = Object.entries(RULE).map(([k, bit]) => {
    let n = 0;
    for (let c = 0x80; c < SIZE; c++) if (masks[c] & bit) n++;
    return `  rule ${Math.log2(bit) + 1} (${k.toLowerCase()}): ${n} scalars`;
  });
  const nfcT = nfcTables(d, word);
  const tablesJson = {
    unicode: UNICODE,
    format: "text: sorted disjoint rows of six bytes, lo (3) hi (3), each an inclusive range; word: the same rows, " +
      "except that bit 23 of lo (0x800000) marks a step row refusing lo, lo+2, ..., hi (rows sorted by lo with the " +
      "flag masked; count is rows, ranges the expanded ranges of chain-table.txt); nfc (NfcTables.sol): props, nine " +
      "bytes lo (3) hi (3) ccc (1) trail (1) flags (1); pairs, nine bytes first (3) second (3) composite (3); " +
      "byComposite, two-byte big-endian indices into pairs, sorted by composite; context (TopicContextTables.sol): " +
      "pictograph, six bytes lo (3) hi (3); joining, seven bytes lo (3) hi (3) class (1), class 1 D, 2 L, 3 R, 4 T; " +
      "code, the context table contract's code: a zero byte, then pictograph, then joining",
    word: wordT.json,
    text: textT.json,
    nfc: nfcT.json,
    context: contextT.json,
  };
  // the chain's twin over the packed tables, and the reference fold over the plain data
  const chain = makeChainWord(tablesJson);
  const F = makeWordFold(fold);
  const S = makeWordShow(fold);
  contextChecks(d, { word, chain, F, S, emojiKept });
  const { curated, applied: curatedApplied } = curatedNow(d.curated, F);
  const vectors = tableVectors(table, word, left, curated, { context: true });
  const emojiV = emojiVectors(d, { UNICODE, chain, F, S, word, kept: emojiKept, never, neverAction: NEVER_ACTION });
  const files = new Map([
    ["chain-table.txt", tableText(table)],
    ["chain-table-without-fold.txt", tableText(tableWithoutFold)],
    ["text-table.txt", tableText(textTable)],
    ["table-vectors.txt", vectors],
    ["RefusedTable.sol.txt", combined.sol],
    ["RefusedTable.json", stableJson(combined.json)],
    ["WordTable.sol.txt", wordT.sol],
    ["TextTable.sol.txt", textT.sol],
    ["tables.json", JSON.stringify(tablesJson, null, 2) + "\n"],
    ["TopicTables.sol", topicTablesSol(d, wordRows, textTable, wordT.json, textT.json)],
    ["TopicContextTables.sol", contextT.sol],
    ["emoji-vectors.json", emojiV.body],
    ["emoji-facts.txt", emojiFacts(d, { UNICODE, nameOf: (c) => nameOf(d, c), word, kept: emojiKept, keptBy, foldOf: (c) => foldOf(d, c), vectors: emojiV, never, neverAction: NEVER_ACTION, S })],
    ["fold.json", stableJson(fold)],
    ["fold-vectors.json", stableJson(foldVectors)],
  ]);
  const summary = [
    `Unicode ${UNICODE}: the generator's figures (tools/unicode-tables.mjs).`,
    `chain-table.txt: ${table.length} ranges, ${sum(table)} scalars`,
    `chain-table-without-fold.txt: ${tableWithoutFold.length} ranges, ${sum(tableWithoutFold)} scalars`,
    `option (ii), refuse unassigned (ruled out 2026-12-10, not emitted): ${tableRefuseUnassigned.length} ranges, ${sum(tableRefuseUnassigned)} scalars`,
    `text-table.txt: ${textTable.length} ranges, ${sum(textTable)} scalars (a subset of chain-table.txt: checked)`,
    `table-vectors.txt: ${vectors.split("\n").length - 2} vectors`,
    `RefusedTable (option (i)): ${combined.entries.length} entries, ${combined.bytes.length} bytes, at most ${combined.depth} probes, keccak256 ${combined.hash}`,
    `WordTable (option (i)): ${wordT.json.count} rows (${wordT.json.ranges} ranges, step rows flagged), ${wordT.json.bytes} bytes, at most ${wordT.json.probes} probes, keccak256 ${wordT.json.keccak256}`,
    `TextTable: ${textT.json.count} entries, ${textT.json.bytes} bytes, at most ${textT.json.probes} probes, keccak256 ${textT.json.keccak256}`,
    `the SDK's definition of 2026-11-26 (not emitted): ${sdk.table.length} ranges, ${sum(sdk.table)} scalars; the word table admits ${emojiKept.length} of them, the kept emoji (every scalar above U+007F with Emoji=Yes that the SDK's definition refused; in brackets the rule that refused it): ${emojiKept.map((c) => `${U(c)} (${keptBy(c)})`).join(", ")}`,
    `emoji the word table refuses (Emoji=Yes above U+007F): none (checked: the generator stops and names one if a rule other than 5 or 6 refuses it)`,
    `TopicContextTables PICTOGRAPH: ${contextT.json.pictograph.count} rows, ${contextT.json.pictograph.bytes} bytes, at most ${contextT.json.pictograph.probes} probes, keccak256 ${contextT.json.pictograph.keccak256}`,
    `TopicContextTables JOINING: ${contextT.json.joining.count} rows, ${contextT.json.joining.bytes} bytes, at most ${contextT.json.joining.probes} probes, keccak256 ${contextT.json.joining.keccak256}`,
    `the context table contract's code (0x00, PICTOGRAPH, JOINING): ${contextT.json.code.bytes} bytes, keccak256 ${contextT.json.code.keccak256}`,
    `emoji-vectors.json: ${JSON.stringify(emojiV.counts)}`,
    `curated vectors of vectors.json whose fold changed (CURATED_OVERRIDES): ${curatedApplied.length}: ${curatedApplied.map((o) => JSON.stringify(o.note)).join(", ")}`,
    `fold.json: ${fold.nfkcCasefold.length} NFKC_CF rows, ${fold.decomposition.length} decompositions, ${fold.ccc.length} ccc rows, ${fold.composition.length} composites, ${fold.extendedPictographic.length} Extended_Pictographic ranges, ${fold.emojiPresentation.length} Emoji_Presentation ranges, ${fold.joiningType.length} Joining_Type rows, ${fold.emojiKept.length} kept emoji; never: ${Object.entries(never).map(([g, rs]) => `${g} ${sum(rs)} ${NEVER_ACTION[g]}`).join(", ")}`,
    `fold-vectors.json: ${nfc.length} NFC rows, ${foldVectors.nfkcCasefold.length} NFKC_CF samples`,
    "scalars refused by each rule (U+0080..U+10FFFF; a scalar may be refused by several):",
    ...byRule,
    "",
  ].join("\n");
  const nfc_ = nfcCheck(d, word, sources);
  files.set("nfc-check.json", stableJson(nfc_));
  files.set("NfcTables.sol", nfcTablesSol(d, nfcT));
  const nfcV = nfcVectors(d, nfcT, fold);
  files.set("nfc-vectors.json", nfcV.body);
  const fig = (k) => `${nfcT.json[k].count} entries, ${nfcT.json[k].bytes} bytes, at most ${nfcT.json[k].probes} probes, keccak256 ${nfcT.json[k].keccak256}`;
  files.set("summary.txt", summary + `nfc-check.json: ${JSON.stringify(nfc_.sizes)}\n` +
    `NfcTables PROPS: ${fig("props")}\nNfcTables PAIRS: ${fig("pairs")}\nNfcTables BY_COMPOSITE: ${fig("byComposite")}\n` +
    `NfcTables maybe-start scalars: ${nfcT.maybeStart.map(U).join(" ")}\n` +
    `NfcTables longest full decomposition of a PAIRS composite: ${nfcT.maxDecomposition} scalars\n` +
    `nfc-vectors.json: ${JSON.stringify(nfcV.counts)}\n` +
    (nfcV.longMarks ? `nfc-vectors.json long marks word: ${JSON.stringify(nfcV.longMarks)}\n` : ""));
  return { files, table, tableRefuseUnassigned, textTable, word, text, masks, combined, nfcT, nfcV, sdk, emojiKept, contextT, tablesJson, fold, chain, F, S, emojiV, curatedApplied };
}

/** Binary-search probes at most over n sorted entries (the loop of TopicProfile._class). */
export const probes = (n) => (n ? Math.floor(Math.log2(n)) + 1 : 0);

/** What an exact on-chain "this word is already NFC" check would need, restricted to what the word table admits
 *  (the coordinator's question, 2026-12-10). `word(c)` is the word table (c >= U+0080); ASCII is admitted exactly
 *  when it is one of the 39 bytes of a word. Returns the nfc-check.json object. */
export function nfcCheck(d, word, sources) {
  const admitted = (c) => (c < 0x80 ? ASCII_OK.has(c) : !word(c));
  const ranges = (v) => rangesOf((c) => d.nfcQc.get(c) === v, 0, 0x10ffff);
  const list = (pred) => {
    const out = [];
    for (let c = 0; c < SIZE; c++) if (pred(c)) out.push(c);
    return out;
  };
  const no = list((c) => d.nfcQc.get(c) === "N");
  const maybe = list((c) => d.nfcQc.get(c) === "M");
  const noAdmitted = no.filter(admitted);
  const maybeAdmitted = maybe.filter(admitted);
  const noNotByFold = no.filter((c) => c >= 0x80 && !(rulesOf(d, c) & RULE.FOLD));

  // (b) the canonical combining classes of admitted code points: the strict runs (split wherever a refused code point
  // intervenes), and the same merged across gaps that hold only refused code points (enough for a check that has
  // already refused those)
  const strict = valueRuns((c) => (admitted(c) ? d.ccc[c] : 0), 0, 0x10ffff);
  const merged = [];
  for (const r of strict) {
    const last = merged[merged.length - 1];
    let gapRefused = last && last[2] === r[2];
    for (let c = last ? last[1] + 1 : 0; gapRefused && c < r[0]; c++) if (admitted(c)) gapRefused = false;
    if (gapRefused) last[1] = r[1];
    else merged.push([...r]);
  }

  // what NormalizationTest shows the two tables alone miss: an admitted precomposed starter whose canonical
  // decomposition ends in a non-starter (its trailing class, tccc) reorders with a following mark of a lower class
  const full = new Map(fullDecompositions(d));
  const tccc = [];
  const fallback = [];
  const lcccDiffers = [];
  const startsWithMaybe = [];
  for (const [c, dec] of full) {
    if (!admitted(c)) continue;
    if (d.ccc[dec[0]] !== d.ccc[c]) lcccDiffers.push(c);
    const maybeStart = d.nfcQc.get(dec[0]) === "M" && d.ccc[dec[0]] === 0;
    if (maybeStart) startsWithMaybe.push(c);
    const t = d.ccc[dec[dec.length - 1]];
    if (t !== d.ccc[c]) tccc.push([c, t]);
    if (t !== d.ccc[c] || maybeStart) fallback.push([c, dec]);
  }
  check(lcccDiffers.length === 0, `admitted code points whose decomposition starts with another class: ${lcccDiffers.map(U).join(" ")}`);

  // (c) composition pairs whose first and second the word table both admits (primary composites only)
  const all = compositions(d);
  const pairs = all.filter(([a, b]) => admitted(a) && admitted(b));
  const pairsComposite = pairs.filter(([, , x]) => !admitted(x)).length;
  // one lookup per scalar instead of three: [lo, hi, ccc, tccc, maybe] for admitted code points whose ccc, trailing
  // class or NFC_QC=Maybe is not zero, merged across refused gaps (9 bytes an entry: lo 3, hi 3, ccc, tccc, maybe)
  const trailOf = new Map(tccc);
  const key = (c) => (admitted(c) ? d.ccc[c] | ((trailOf.get(c) ?? d.ccc[c]) << 8) | ((d.nfcQc.get(c) === "M" ? 1 : 0) << 16) : 0);
  const combined = [];
  for (const r of valueRuns(key, 0, 0x10ffff)) {
    const last = combined[combined.length - 1];
    let gapRefused = last && last[2] === r[2];
    for (let c = last ? last[1] + 1 : 0; gapRefused && c < r[0]; c++) if (admitted(c)) gapRefused = false;
    if (gapRefused) last[1] = r[1];
    else combined.push([...r]);
  }
  const props = combined.map(([lo, hi, k]) => [lo, hi, k & 0xff, (k >> 8) & 0xff, k >> 16]);
  const fallbackBytes = fallback.reduce((n, [, dec]) => n + 3 + 1 + 3 * dec.length, 0);
  const sizes = {
    nfcQcNo: no.length,
    nfcQcNoAdmitted: noAdmitted.length,
    nfcQcMaybe: maybe.length,
    nfcQcMaybeAdmitted: maybeAdmitted.length,
    cccEntriesStrict: strict.length,
    cccEntries: merged.length,
    cccBytes: merged.length * 7,
    cccProbes: probes(merged.length),
    pairs: pairs.length,
    pairsAll: all.length,
    pairsWhoseCompositeTheTableRefuses: pairsComposite,
    pairBytesAt6: pairs.length * 6,
    pairBytesAt8: pairs.length * 8,
    pairProbes: probes(pairs.length),
    tcccEntries: tccc.length,
    tcccBytesAt4: tccc.length * 4,
    tcccProbes: probes(tccc.length),
    startsWithMaybe: startsWithMaybe.length,
    propertyEntries: props.length,
    propertyBytesAt9: props.length * 9,
    propertyProbes: probes(props.length),
    fallbackEntries: fallback.length,
    fallbackDecompositionBytes: fallbackBytes,
  };
  return {
    unicode: UNICODE,
    notes: "Data for an exact on-chain NFC check of a word, restricted to the scalars the word table (rules 1-6, " +
      "option (i)) admits; ASCII counts as admitted when it is one of a word's 39 bytes. nfcQcNo / nfcQcMaybe: " +
      "NFC_Quick_Check from DerivedNormalizationProps.txt, ranges over all code points. ccc: [lo, hi, class] for " +
      "admitted code points, merged across gaps of refused code points (cccEntriesStrict counts the unmerged runs). " +
      "composition: [first, second, composite] primary composites whose first and second are both admitted. " +
      "hangul: the algorithmic compositions (Unicode 3.12). tccc: [code point, trailing class] for admitted code points " +
      "whose canonical decomposition ends in a class other than their own; " +
      "admittedDecompositionStartingWithMaybeStarter: admitted precomposed starters whose decomposition begins with a " +
      "starter that can compose with the starter before it; fallbackDecomposition: the full canonical decompositions " +
      "of both sets, which a check needs to recompute the few segments where they occur. Without tccc a check is not exact: a precomposed starter such as U+00E9 followed by a mark of a " +
      "lower class than its own trailing mark (U+0323) is not NFC although no adjacent pair is out of order and no pair " +
      "composes; tools/test/unicode-nfc-ref.mjs shows both.",
    sources,
    sizes,
    nfcQcNoAdmitted: noAdmitted,
    nfcQcNoNotRefusedByRule6: noNotByFold,
    nfcQcMaybeAdmitted: maybeAdmitted,
    admittedDecompositionStartingWithMaybeStarter: startsWithMaybe,
    hangul: {
      L: [0x1100, 0x1112], V: [0x1161, 0x1175], T: [0x11a8, 0x11c2], S: [0xac00, 0xd7a3],
      LV: "S where (S - 0xAC00) % 28 == 0", LplusV: "L + V -> 0xAC00 + ((L - 0x1100) * 21 + (V - 0x1161)) * 28",
      LVplusT: "LV + T -> LV + (T - 0x11A7)",
    },
    nfcQcNo: ranges("N"),
    nfcQcMaybe: ranges("M"),
    ccc: merged,
    composition: pairs,
    tccc,
    fallbackDecomposition: fallback,
    properties: props,
  };
}

/** Today's hand-written table: [lo, hi, class] parsed from TopicProfile.sol's `REFUSED`. */
export function parseTodayTable(sol) {
  const out = [];
  for (const m of sol.matchAll(/hex"([0-9a-f]{6})([0-9a-f]{6})([0-9a-f]{2})"/g)) {
    out.push([parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)]);
  }
  if (!out.length) throw new Error("no REFUSED entries found");
  return out;
}

/** Where the regenerated sets differ from today's classes: the text set against classes 1, 2, 3 and 5, the joiners
 *  against class 4, the word table against every class. Returns report lines. */
export function againstToday(d, gen, today) {
  const cls = new Uint8Array(SIZE);
  for (const [lo, hi, k] of today) for (let c = lo; c <= hi; c++) cls[c] = k;
  const lines = [];
  const list = (title, pred) => {
    const rs = rangesOf(pred);
    lines.push(`${title}: ${rs.reduce((n, [a, b]) => n + b - a + 1, 0)} scalars in ${rs.length} ranges`);
    for (const [a, b] of rs) {
      lines.push(`  U+${hex4(a)}${a === b ? "" : `..U+${hex4(b)}`} ${GC_NAMES[d.gc[a]]} ${nameOf(d, a)}${a === b ? "" : ` .. ${nameOf(d, b)}`}`);
    }
  };
  const todayText = (c) => cls[c] === 1 || cls[c] === 2 || cls[c] === 3 || cls[c] === 5;
  list("text: refused now, admitted today (added)", (c) => gen.text(c) && !todayText(c));
  list("text: refused today, admitted now (removed)", (c) => !gen.text(c) && todayText(c));
  list("joiners (a text admits them): Unicode now, not class 4 today", (c) => isJoiner(d, c) && cls[c] !== 4);
  list("joiners: class 4 today, not Unicode now", (c) => !isJoiner(d, c) && cls[c] === 4);
  list("word: refused today, admitted by chain-table.txt (must be empty)", (c) => cls[c] !== 0 && !gen.word(c));
  let added = 0;
  for (let c = 0x80; c < SIZE; c++) if (gen.word(c) && cls[c] === 0) added++;
  lines.push(`word: admitted today, refused by chain-table.txt: ${added} scalars`);
  return lines.join("\n") + "\n";
}

// ---- the chain's exact "this word is already NFC" check: NfcTables.sol, tables.json `nfc`, nfc-vectors.json

/** The twelve admitted scalars whose canonical decomposition starts with a starter that is NFC_QC=Maybe (they can
 *  compose with the starter before them), at Unicode 18.0.0. The generator derives the list and the real-data test
 *  compares it with this one. */
export const MAYBE_START_18 = [0x113c5, 0x113c7, 0x113c8, ...range(0x16121, 0x16128), 0x16d68];

/** The longest full canonical decomposition of a PAIRS composite the chain's check has room for:
 *  `MAX_DECOMPOSITION` of src/profiles/TopicNfc.sol, which sizes the segment buffer (a test compares the two). With a
 *  longer one the contract would write past the buffer and revert with a panic, so `nfcTables` stops first. */
export const MAX_DECOMPOSITION = 4;

/** A packed table's json entry: count, bytes, probes, keccak256, packed. */
const packedJson = (buf, count) => ({
  count, bytes: buf.length, probes: probes(count), keccak256: keccak256(buf), packed: `0x${buf.toString("hex")}`,
});

/** The three NFC tables, restricted to what the word table admits (`word(c)`: refused, c >= U+0080; ASCII is
 *  admitted when it is one of a word's 39 bytes). Throws unless every stated property holds. */
export function nfcTables(d, word) {
  const admitted = (c) => (c < 0x80 ? ASCII_OK.has(c) : !word(c));
  const full = new Map(fullDecompositions(d));

  // PAIRS: primary composites whose first and second the word table admits
  const pairs = compositions(d).filter(([a, b]) => admitted(a) && admitted(b));
  const byComp = new Map();
  pairs.forEach(([a, b, x], i) => {
    check(admitted(a) && admitted(b) && admitted(x), `PAIRS ${U(a)} ${U(b)} -> ${U(x)}: the word table refuses one of them`);
    check(!byComp.has(x), `${U(x)} is the composite of two PAIRS entries`);
    byComp.set(x, i);
  });
  check(pairs.length <= 0xffff, "PAIRS has more entries than a two-byte index reaches");
  for (const [c] of full) {
    if (admitted(c)) check(byComp.has(c), `${U(c)} is admitted, has a canonical decomposition, and is not a PAIRS composite`);
  }
  const decompose = (x) => (byComp.has(x) ? [...decompose(pairs[byComp.get(x)][0]), pairs[byComp.get(x)][1]] : [x]);
  for (const [, , x] of pairs) {
    const want = full.get(x);
    const got = decompose(x);
    check(want && got.length === want.length && got.every((v, i) => v === want[i]), `${U(x)}: PAIRS decomposition differs from the full one`);
  }
  const maxDecomposition = Math.max(0, ...pairs.map(([, , x]) => full.get(x).length));
  check(maxDecomposition <= MAX_DECOMPOSITION, `a PAIRS composite decomposes to ${maxDecomposition} scalars, over ${MAX_DECOMPOSITION} (MAX_DECOMPOSITION of src/profiles/TopicNfc.sol sizes its segment buffer by that figure)`);
  const order = pairs.map((_, i) => i).sort((i, j) => pairs[i][2] - pairs[j][2]);

  // PROPS: (ccc, trail, flags) of admitted scalars, rows where it is not (0, 0, 0)
  const maybeStart = [];
  for (const [c, dec] of full) {
    if (admitted(c) && d.ccc[dec[0]] === 0 && d.nfcQc.get(dec[0]) === "M") maybeStart.push(c);
  }
  const maybeSet = new Set(maybeStart);
  const trailOf = (c) => d.ccc[(full.get(c) ?? [c]).at(-1)];
  const flagsOf = (c) => (d.nfcQc.get(c) === "M" ? 1 : 0) | (maybeSet.has(c) ? 2 : 0);
  const key = (c) => (admitted(c) ? d.ccc[c] | (trailOf(c) << 8) | (flagsOf(c) << 16) : 0);
  for (let c = 0; c < SIZE; c++) {
    if (admitted(c) && d.ccc[c] !== 0) check(trailOf(c) === d.ccc[c], `${U(c)}: an admitted non-starter whose trailing class differs`);
  }
  const rows = [];
  for (const r of valueRuns(key, 0, 0x10ffff)) {
    const last = rows[rows.length - 1];
    // merge across a gap only when every scalar in it is refused by the word table and assigned
    let merge = last !== undefined && last[2] === r[2];
    for (let c = last ? last[1] + 1 : 0; merge && c < r[0]; c++) if (admitted(c) || d.gc[c] === GC.Cn) merge = false;
    if (merge) last[1] = r[1];
    else rows.push([...r]);
  }
  for (const [lo, hi, k] of rows) {
    for (let c = lo; c <= hi; c++) {
      check(d.gc[c] !== GC.Cn, `PROPS row ${U(lo)}..${U(hi)} covers the unassigned ${U(c)}`);
      check(!admitted(c) || key(c) === k, `PROPS row ${U(lo)}..${U(hi)} covers ${U(c)}, admitted with other values`);
    }
  }
  const props = rows.map(([lo, hi, k]) => [lo, hi, k & 0xff, (k >> 8) & 0xff, k >> 16]);

  const pb = Buffer.alloc(props.length * 9);
  props.forEach(([lo, hi, cc, tr, fl], i) => {
    pb.writeUIntBE(lo, i * 9, 3);
    pb.writeUIntBE(hi, i * 9 + 3, 3);
    pb.writeUInt8(cc, i * 9 + 6);
    pb.writeUInt8(tr, i * 9 + 7);
    pb.writeUInt8(fl, i * 9 + 8);
  });
  const qb = Buffer.alloc(pairs.length * 9);
  pairs.forEach(([a, b, x], i) => {
    qb.writeUIntBE(a, i * 9, 3);
    qb.writeUIntBE(b, i * 9 + 3, 3);
    qb.writeUIntBE(x, i * 9 + 6, 3);
  });
  const bb = Buffer.alloc(order.length * 2);
  order.forEach((idx, i) => bb.writeUInt16BE(idx, i * 2));
  const json = { props: packedJson(pb, props.length), pairs: packedJson(qb, pairs.length), byComposite: packedJson(bb, order.length) };
  return { admitted, props, pairs, order, maybeStart, maxDecomposition, json };
}

/** One generated Solidity line: code, then a comment cut at a word boundary so the line stays within 120 columns. */
function solLine(code, comment) {
  const MAX = 120;
  let c = `// ${comment}`;
  if (code.length + 1 + c.length > MAX) {
    c = c.slice(0, MAX - code.length - 1);
    c = c.slice(0, c.lastIndexOf(" ")).replace(/[ ;.,]+$/, "");
  }
  const line = `${code} ${c}`;
  if (line.length > MAX || /[^\x20-\x7e]/.test(line)) throw new Error(`generated Solidity line: ${line}`);
  return line;
}

/** The complete Solidity source `NfcTables.sol` (copied unchanged into src/profiles/): PROPS, PAIRS, BY_COMPOSITE. */
export function nfcTablesSol(d, t) {
  const MAX = 120;
  const constant = (name, entries) => entries.map(([h, comment], i) => {
    const head = i === 0 ? `    bytes internal constant ${name} = hex"${h}"` : `        hex"${h}"`;
    return solLine(head + (i === entries.length - 1 ? ";" : ""), comment);
  });
  const hx = (v, n) => v.toString(16).padStart(n * 2, "0");
  const props = t.props.map(([lo, hi, cc, tr, fl]) => [
    hx(lo, 3) + hx(hi, 3) + hx(cc, 1) + hx(tr, 1) + hx(fl, 1),
    `U+${hex4(lo)}..U+${hex4(hi)} ccc ${cc} trail ${tr} flags ${fl}; ${lo === hi ? nameOf(d, lo) : `${nameOf(d, lo)} .. ${nameOf(d, hi)}`}`,
  ]);
  const pairs = t.pairs.map(([a, b, x]) => [hx(a, 3) + hx(b, 3) + hx(x, 3), `U+${hex4(a)} U+${hex4(b)} -> U+${hex4(x)} ${nameOf(d, x)}`]);
  const by = t.order.map((idx) => {
    const [a, b, x] = t.pairs[idx];
    return [hx(idx, 2), `U+${hex4(x)} = PAIRS[${idx}] U+${hex4(a)} U+${hex4(b)}`];
  });
  const fig = (name, j) => [
    `///         ${name}: ${j.count} entries, ${j.bytes} bytes, at most ${j.probes} probes, keccak256`,
    `///         ${j.keccak256}.`,
  ];
  const doc = [
    "/// @title NfcTables: the data of the exact check that a `topic-word/1` word is already NFC",
    `/// @notice GENERATED by tools/unicode-tables.mjs from Unicode ${UNICODE} (tools/unicode/${UNICODE}/SOURCES.json). Do not`,
    "///         edit; regenerate, and `node tools/unicode-tables.mjs --check` compares this file with the generator's",
    "///         output. Every table covers only scalars the word table (TopicTables.REFUSED_WORD) admits; the check is",
    "///         exact for scalars assigned at this version, and an unassigned code point reads as ccc 0 with no pairs.",
    "///         The algorithm and its JS twin: tools/unicode/README.md and tools/unicode/nfc-chain.mjs.",
    "///         PROPS: sorted disjoint entries of nine bytes lo (3) | hi (3) | ccc (1) | trail (1) | flags (1); trail",
    "///         is the class of the last scalar of the full canonical decomposition; flags bit 0 NFC_Quick_Check=Maybe,",
    "///         bit 1 a decomposition that starts with a starter able to compose with the starter before it. A scalar",
    "///         in no entry has (0, 0, 0). An entry may span scalars the word table refuses, never unassigned ones.",
    "///         PAIRS: nine bytes first (3) | second (3) | composite (3), the admitted primary composites, sorted by",
    "///         (first, second). BY_COMPOSITE: two-byte big-endian indices into PAIRS, sorted by composite.",
    ...fig("PROPS", t.json.props),
    ...fig("PAIRS", t.json.pairs),
    ...fig("BY_COMPOSITE", t.json.byComposite),
  ];
  for (const l of doc) if (l.length > MAX || /[^\x20-\x7e]/.test(l)) throw new Error(`NfcTables.sol doc line: ${l}`);
  return [
    "// SPDX-License-Identifier: MIT",
    "pragma solidity 0.8.37;",
    "",
    ...doc,
    "library NfcTables {",
    ...constant("PROPS", props),
    "",
    ...constant("PAIRS", pairs),
    "",
    ...constant("BY_COMPOSITE", by),
    "}",
    "",
  ].join("\n");
}

/** The scalar pools of the NFC fuzz and the random vectors: each a non-empty list of admitted scalars. */
export function nfcPools(d, t) {
  const { admitted } = t;
  const all = (pred) => {
    const out = [];
    for (let c = 0; c < SIZE; c++) if (admitted(c) && pred(c)) out.push(c);
    return out;
  };
  const lv = range(0, 398).map((k) => 0xac00 + 28 * k);
  const lvt = [];
  for (const s of lv) for (let k = 1; k < 28; k++) lvt.push(s + k);
  const uniq = (xs) => [...new Set(xs)].sort((a, b) => a - b);
  const pools = {
    marks: all((c) => d.ccc[c] !== 0),
    maybe: all((c) => d.nfcQc.get(c) === "M"),
    firsts: uniq(t.pairs.map((p) => p[0])),
    seconds: uniq(t.pairs.map((p) => p[1])),
    composites: uniq(t.pairs.map((p) => p[2])),
    maybeStart: t.maybeStart.slice(),
    L: range(0x1100, 0x1112), V: range(0x1161, 0x1175), T: range(0x11a8, 0x11c2), LV: lv, LVT: lvt,
    ascii: range(0x61, 0x7a),
  };
  for (const k of Object.keys(pools)) {
    pools[k] = pools[k].filter((c) => admitted(c) && d.gc[c] !== GC.Cn);
    if (!pools[k].length) delete pools[k];
  }
  return pools;
}

/** A random string of 1..8 scalars: each scalar from a uniformly chosen pool, uniformly within it. */
export function randomScalars(rng, pools) {
  const names = Object.keys(pools);
  const n = 1 + Math.floor(rng() * 8);
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = pools[names[Math.floor(rng() * names.length)]];
    out.push(p[Math.floor(rng() * p.length)]);
  }
  return out;
}

/** The word rule of topic-word/1 on scalars: 1-255 UTF-8 bytes, ASCII only a-z 0-9 - _ ., every other scalar
 *  admitted by the word table, not ending in '.', not starting with '-', not 0x and 40 hex digits. */
export function wordRuleOk(cps, admitted) {
  if (!cps.length) return false;
  if (cps.some((c) => (c < 0x80 ? !ASCII_OK.has(c) : isSurrogate(c) || !admitted(c)))) return false;
  const s = String.fromCodePoint(...cps);
  const n = Buffer.byteLength(s, "utf8");
  if (n < 1 || n > 255) return false;
  if (s.endsWith(".") || s.startsWith("-") || /^0x[0-9a-f]{40}$/.test(s)) return false;
  return true;
}

/** The largest nfc-vectors.json the generator writes, in bytes (the Solidity test parses the whole file in one
 *  call). A file over it stops the generator: every conformance string stays in, so the remedy is a decision (raise
 *  the limit or split the file), never a sample. */
export const NFC_VECTORS_MAX_BYTES = 1_500_000;

/** nfc-vectors.json: words that pass the word rule, each with Unicode's answer to "is it its own NFC?".
 *
 *  No answer comes from the chain's check. Where each comes from:
 *    - a NormalizationTest.txt string (columns c1 to c5 of every row, distinct, those that pass the word rule): from
 *      the file. Its header states c2 == NFC(c1) == NFC(c2) == NFC(c3) and c4 == NFC(c4) == NFC(c5), so c1, c2 and c3
 *      are their own NFC exactly when equal to c2, and c4 and c5 exactly when equal to c4.
 *    - a named case and a seeded random word: from the textbook NFC of nfc-reference.mjs over `fold` (fold.json's
 *      decomposition, ccc and composition), which is first run on every row of NormalizationTest.txt and must pass
 *      all of them. A named case also states its answer by hand where one is known; a word that is also a
 *      conformance string must get the file's answer.
 *  Then the chain's check, as its JS twin over the packed tables, is asked every word, and the generator stops on the
 *  first answer that differs: wrong tables or a wrong algorithm never reach a committed file. `opts.chain` replaces
 *  the twin and `opts.maxBytes` the size limit (tests only: a twin made wrong on purpose, and a file over the limit,
 *  must each stop the generator). */
export function nfcVectors(d, t, fold, opts = {}) {
  const chain = opts.chain ??
    makeChainNfc({ props: t.json.props.packed, pairs: t.json.pairs.packed, byComposite: t.json.byComposite.packed });
  const ref = makeReferenceNfc(fold);
  const failing = ref.conformance(d.normTest);
  check(failing.length === 0, `the reference NFC (nfc-reference.mjs) fails ${failing.length} rows of NormalizationTest.txt, first c1 = ${failing.slice(0, 3).map((r) => r.cols[0].map(U).join(" ")).join("; ")}`);
  const { admitted } = t;
  const assigned = (cps) => cps.every((c) => d.gc[c] !== GC.Cn);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const verdict = new Map(); // hex -> { cps, nfc }: Unicode's answer
  const set = (cps, nfc, from) => {
    const h = `0x${utf8Hex(cps)}`;
    if (verdict.has(h)) check(verdict.get(h).nfc === nfc, `two answers for ${h}: ${from} says ${nfc}`);
    else verdict.set(h, { cps, nfc });
    return h;
  };

  // the conformance strings: the file's own answer
  const conformance = new Set();
  for (const r of d.normTest) {
    const [c1, c2, c3, c4, c5] = r.cols;
    for (const [cps, nfc] of [[c1, same(c1, c2)], [c2, true], [c3, same(c3, c2)], [c4, true], [c5, same(c5, c4)]]) {
      if (wordRuleOk(cps, admitted)) conformance.add(set(cps, nfc, "NormalizationTest.txt"));
    }
  }

  // named cases: [scalars, the answer stated by hand or null, what]; a case with a scalar unassigned at this pin is
  // left out. The answer is the reference's; a stated answer that differs stops the generator.
  const named = [];
  const name = (cps, want, what) => {
    if (!assigned(cps)) return;
    check(wordRuleOk(cps, admitted), `named NFC vector ${what} fails the word rule`);
    const nfc = ref.isNfc(cps);
    check(want === null || nfc === want, `named NFC vector ${what}: the reference says ${nfc}, stated ${want}`);
    const h = set(cps, nfc, `the reference, for the named case ${what},`);
    check(!named.some((n) => n.hex === h), `named NFC vector ${what} is listed twice`);
    named.push({ hex: h, nfc, what });
  };
  const X = (c) => U(c);
  name([0xe9, 0x323], false, "U+00E9 U+0323");
  name([0xe9, 0x316], true, "U+00E9 U+0316");
  name([0xe9, 0x329], true, "U+00E9 U+0329");
  name([0x1ebf, 0x329], true, "U+1EBF U+0329");
  name([0x1ebf, 0x323], false, "U+1EBF U+0323");
  name([0x65, 0x301], false, "e U+0301");
  name([0x65, 0x316, 0x301], false, "e U+0316 U+0301");
  name([0x65, 0x301, 0x316], false, "e U+0301 U+0316");
  name([0x65, 0x329, 0x301], false, "e U+0329 U+0301");
  name([0x301], true, "U+0301 (a word that starts with a mark)");
  name([0x301, 0x65], true, "U+0301 e (starts with a mark)");
  name([0x323, 0x301], true, "U+0323 U+0301 (starts with marks in order)");
  name([0x301, 0x323], false, "U+0301 U+0323 (starts with marks out of order)");
  name([0x1100, 0x1161], false, "Hangul L+V");
  name([0xac00, 0x11a8], false, "Hangul LV+T");
  name([0xac01, 0x11a8], true, "Hangul LVT+T");
  name([0x1100, 0x1100], true, "Hangul L+L");
  name([0x1100, 0x1161, 0x11a8], false, "Hangul L+V+T");
  name([0x9c7, 0x9be], false, "U+09C7 U+09BE");
  name([0x9cb], true, "U+09CB");
  const full = new Map(fullDecompositions(d));
  for (const x of t.maybeStart) {
    name([x], true, `${X(x)} alone`);
    const m = full.get(x)[0];
    const joins = t.pairs.filter(([, b]) => b === m).map(([a]) => a);
    check(joins.length > 0, `${X(x)}: no PAIRS entry has its first scalar ${X(m)} as second`);
    name([joins[0], x], false, `${X(joins[0])} ${X(x)} (after the starter it joins)`);
    const other = [0x61, 0x62, 0x6e, 0x4e00].find((s) => admitted(s) && !t.pairs.some(([a, b]) => a === s && b === m));
    name([other, x], true, `${X(other)} ${X(x)} (after a starter it does not join)`);
  }
  // 255 bytes: one three-byte precomposed starter and 126 two-byte marks in order of class
  let longMarks = null;
  if (admitted(0x1ebf) && assigned([0x1ebf])) {
    const marks = [];
    for (let c = 0x80; c < 0x800; c++) if (admitted(c) && d.gc[c] !== GC.Cn && d.ccc[c] !== 0) marks.push(c);
    marks.sort((a, b) => d.ccc[a] - d.ccc[b] || a - b);
    if (marks.length) {
      const pick = range(0, 125).map((k) => marks[Math.floor((k * marks.length) / 126)]);
      const cps = [0x1ebf, ...pick];
      check(Buffer.byteLength(String.fromCodePoint(...cps), "utf8") === 255, "the long marks vector is not 255 bytes");
      name(cps, null, "U+1EBF and 126 two-byte marks in order of class (255 bytes)");
      longMarks = { distinctMarks: marks.length, nfc: ref.isNfc(cps), first: X(pick[0]), last: X(pick[125]) };
    }
  }
  const cjk = range(0x4e00, 0x4e54);
  if (assigned(cjk) && cjk.every(admitted)) name(cjk, true, "85 three-byte CJK scalars U+4E00..U+4E54 (255 bytes)");
  const namedAlsoConformance = named.filter((n) => conformance.has(n.hex)).length;

  // random: 3,000 words that are neither a conformance string nor a named case, half each answer where possible
  const pools = nfcPools(d, t);
  const rng = mulberry32(0x4e4643);
  const random = new Set();
  const want = { true: 1500, false: 1500 };
  for (let tries = 0; tries < 2_000_000 && (want.true > 0 || want.false > 0); tries++) {
    const cps = randomScalars(rng, pools);
    if (!wordRuleOk(cps, admitted)) continue;
    if (verdict.has(`0x${utf8Hex(cps)}`)) continue;
    const nfc = ref.isNfc(cps);
    if (want[nfc] <= 0) continue;
    want[nfc]--;
    random.add(set(cps, nfc, "the reference, for a random word,"));
  }
  check(verdict.size === conformance.size + named.length - namedAlsoConformance + random.size, "the NFC vectors do not add up");

  // the chain's check against every answer: stop, never record what the twin says
  const wrong = [];
  for (const [h, v] of verdict) {
    const got = chain.isNfc(v.cps);
    if (got !== v.nfc) wrong.push(`${h} (${v.cps.map(U).join(" ")}): Unicode ${v.nfc}, the twin ${got}`);
  }
  if (wrong.length) {
    throw new Error(`nfc-vectors: the chain's check (tools/unicode/nfc-chain.mjs over the packed tables) differs from Unicode on ${wrong.length} of ${verdict.size} words; nothing is written. First: ${wrong.slice(0, 5).join("; ")}`);
  }

  const keys = [...verdict.keys()].sort();
  const lists = { nfc: keys.filter((k) => verdict.get(k).nfc), notNfc: keys.filter((k) => !verdict.get(k).nfc) };
  const note =
    `Words (0x + UTF-8 hex) that pass the topic-word/1 word rule, split by whether each is its own NFC under Unicode ${UNICODE}. ` +
    `${keys.length} words: the ${conformance.size} distinct strings of NormalizationTest.txt (columns c1 to c5) that pass the word ` +
    `rule; ${named.length} named cases (tools/unicode/README.md lists them), ${namedAlsoConformance} of which are also ` +
    `conformance strings; and ${random.size} seeded random words (mulberry32, seed 0x4e4643) of 1-8 scalars from the fuzz ` +
    "pools, none of them a conformance string or a named case. Where each answer comes from: a conformance string's " +
    "from the file (c1, c2 and c3 are NFC exactly when equal to c2, c4 and c5 exactly when equal to c4); a named or " +
    "random word's from a textbook NFC (tools/unicode/nfc-reference.mjs) that the generator first runs on every row " +
    "of NormalizationTest.txt. No answer comes from the chain's check: its JS twin (tools/unicode/nfc-chain.mjs) is " +
    "asked every word afterwards and the generator stops if one answer differs. Each list is de-duplicated and " +
    "sorted by hex.";
  const arr = (xs) => (xs.length ? `[\n${xs.map((x) => `    ${JSON.stringify(x)}`).join(",\n")}\n  ]` : "[]");
  const body = `{\n  "unicode": ${JSON.stringify(UNICODE)},\n  "note": ${JSON.stringify(note)},\n  "nfc": ${arr(lists.nfc)},\n  "notNfc": ${arr(lists.notNfc)}\n}\n`;
  const bytes = Buffer.byteLength(body);
  const maxBytes = opts.maxBytes ?? NFC_VECTORS_MAX_BYTES;
  if (bytes > maxBytes) {
    throw new Error(`nfc-vectors: the file would be ${bytes} bytes, over the limit of ${maxBytes} (NFC_VECTORS_MAX_BYTES); nothing is written. Every conformance string stays in: raise the limit on purpose or split the file, never drop strings`);
  }
  return {
    body,
    named,
    longMarks,
    counts: {
      words: keys.length, nfc: lists.nfc.length, notNfc: lists.notNfc.length, conformance: conformance.size,
      named: named.length, namedAlsoConformance, random: random.size, randomNfc: 1500 - want.true,
      randomNotNfc: 1500 - want.false, bytes,
    },
  };
}

export { inRanges, mulberry32 };
