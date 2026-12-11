// SPDX-License-Identifier: MIT
// The word table, the text set, the combined Solidity table, the SDK's fold data and the vectors, derived from one
// pinned Unicode version's UCD text files. Pure: `load(texts)` parses, `generate(data)` returns every output file as
// a string. The definition is the SDK's (sdk-v2 docs/design/word-characters/generator/README.md, "The definition"),
// reached from UCD files instead of ICU; where the README is not explicit this follows `analyze.py` beside it, and
// tools/unicode/README.md lists each such place.
import {
  GC, GC_NAMES, SIZE, binaryProperty, codePointList, enumProperty, mappingProperty, parseNormalizationTest, parsePropertyFile,
  parseUnicodeData,
} from "./ucd.mjs";
import { hex4, inRanges, rangesOf, scalars, tableText, utf8Hex, valueRuns } from "./ranges.mjs";
import { keccak256 } from "../keccak.mjs";

export const UNICODE = "18.0.0";

/** The UCD files the generator reads, as published under https://www.unicode.org/Public/18.0.0/ucd/. */
export const UCD_FILES = [
  "UnicodeData.txt",
  "DerivedCoreProperties.txt",
  "PropList.txt",
  "DerivedNormalizationProps.txt",
  "CompositionExclusions.txt",
  "emoji/emoji-data.txt",
  "NormalizationTest.txt",
];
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
/** The combining grapheme joiner: a text admits it with the joiners and variation selectors (TopicProfile class 4). */
export const CGJ = 0x034f;

/** `FilesName.excluded(s)` of src/profiles/FilesNameRule.sol for a scalar at or above U+0080, transcribed: the text
 *  rule must stay at least as strict as names. */
export function filesNameExcluded(s) {
  if (s < 0x80) throw new Error("ASCII is the byte rule's");
  if (s <= 0x9f) return true;
  if (s === 0xad || s === 0x061c || s === 0x180e) return true;
  if (s === 0x200b || s === 0x200e || s === 0x200f) return true;
  if (s >= 0x202a && s <= 0x202e) return true;
  if (s === 0x2028 || s === 0x2029) return true;
  if (s >= 0x2060 && s <= 0x2064) return true;
  if (s >= 0x2066 && s <= 0x206f) return true;
  if (s >= 0xfdd0 && s <= 0xfdef) return true;
  if (s === 0xfeff) return true;
  if (s >= 0xfff9 && s <= 0xfffd) return true;
  return (s & 0xfffe) === 0xfffe;
}

export const isNoncharacter = (c) => (c >= 0xfdd0 && c <= 0xfdef) || (c & 0xfffe) === 0xfffe;
const isSurrogate = (c) => c >= 0xd800 && c <= 0xdfff;
const HANGUL_S = [0xac00, 0xd7a3];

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
    emojiModifier: binaryProperty(emoji, "Emoji_Modifier"),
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

/** The mask of RULE bits that refuse `c` (c >= U+0080). */
export function rulesOf(d, c) {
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
    if (first !== "L" && first !== "M" && first !== "N" && !isEmoji(d, c) && !d.leftToSdk.has(c)) m |= RULE.CLASS;
    if (changesFold(d, c)) m |= RULE.FOLD;
  }
  return m;
}

/** The joiners and variation selectors a text admits: Join_Control, Variation_Selector and U+034F. */
export const isJoiner = (d, c) => d.joinControl[c] === 1 || d.variationSelector[c] === 1 || c === CGJ;

/** The text rule's refused set (today's TopicProfile classes 1, 2, 3 and 5, re-derived), for c >= U+0080:
 *  C1 controls; bidi controls; invisibles (Cf, Zl, Zp and Default_Ignorable_Code_Point, assigned or not, minus the
 *  joiners and variation selectors); noncharacters and U+FFFC, U+FFFD; and every scalar FilesName.excluded refuses. */
export function textRefuses(d, c) {
  const g = d.gc[c];
  if (g === GC.Cc) return true;
  if (d.bidiControl[c]) return true;
  if ((g === GC.Cf || g === GC.Zl || g === GC.Zp || d.di[c] === 1) && !isJoiner(d, c)) return true;
  if (isNoncharacter(c) || c === 0xfffc || c === 0xfffd) return true;
  return filesNameExcluded(c);
}

/** Every check the definition relies on; throws on the first that fails. */
export function checkDefinition(d) {
  for (let c = 0; c < SIZE; c++) {
    check(d.noncharacter[c] === (isNoncharacter(c) ? 1 : 0), `Noncharacter_Code_Point at ${U(c)} differs from U+FDD0-FDEF, U+xFFFE/F`);
    check(d.bidiControl[c] === (BIDI.has(c) ? 1 : 0), `Bidi_Control at ${U(c)} differs from rule 3's list`);
    check(d.whiteSpace[c] === (WS.has(c) ? 1 : 0), `White_Space at ${U(c)} differs from analyze.py's whitespace step`);
    if (isNoncharacter(c)) check(d.gc[c] === GC.Cn, `noncharacter ${U(c)} is assigned`);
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

/** The SDK's table-vectors.txt for `table` (analyze.py section 6). */
export function tableVectors(table, refuses, left, curated) {
  const lines = [];
  const seen = new Set();
  const add = (cps, code, why) => {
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
  return "# <word as UTF-8 hex> <expected: 7 a scalar of chain-table.txt, 0 none of it> <why>\n" + lines.join("");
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

/** A six-byte range table for Solidity: sorted disjoint entries lo (3) | hi (3), no flags. */
export function rangeTable(d, ranges, constName, label) {
  const bytes = Buffer.alloc(ranges.length * 6);
  ranges.forEach(([lo, hi], i) => {
    bytes.writeUIntBE(lo, i * 6, 3);
    bytes.writeUIntBE(hi, i * 6 + 3, 3);
  });
  const hash = keccak256(bytes);
  const depth = probes(ranges.length);
  const lines = ranges.map(([lo, hi], i) => {
    const cats = new Set();
    for (let c = lo; c <= hi; c++) cats.add(GC_NAMES[d.gc[c]]);
    const names = lo === hi ? nameOf(d, lo) : `${nameOf(d, lo)} .. ${nameOf(d, hi)}`;
    const sep = i === ranges.length - 1 ? ";" : "";
    return `        hex"${bytes.subarray(i * 6, i * 6 + 6).toString("hex")}"${sep} // U+${hex4(lo)}..U+${hex4(hi)} ${[...cats].sort().join(" ")}; ${names}`;
  });
  lines[0] = lines[0].replace(/^ {8}hex"/, `    bytes internal constant ${constName} = hex"`);
  const sol = [
    `// Generated by tools/unicode-tables.mjs from Unicode ${UNICODE} (tools/unicode/${UNICODE}/SOURCES.json): ${label}.`,
    "// Do not edit; regenerate. Sorted disjoint entries of six bytes lo (3) | hi (3), an inclusive range of refused scalars.",
    `// Entries: ${ranges.length}; bytes: ${bytes.length}; binary-search probes at most: ${depth}.`,
    `// keccak256 of the table bytes: ${hash}`,
    ...lines,
    "",
  ].join("\n");
  return { sol, json: { count: ranges.length, bytes: bytes.length, probes: depth, keccak256: hash, packed: `0x${bytes.toString("hex")}` } };
}

/** The complete Solidity source `TopicTables.sol` (copied unchanged into src/profiles/): REFUSED_WORD and
 *  REFUSED_TEXT, six-byte entries, one per line, each trailing comment cut so the line stays within 120 columns. */
export function topicTablesSol(d, word, text, wordJ, textJ) {
  const MAX = 120;
  const body = (ranges, name) => ranges.map(([lo, hi], i) => {
    const h = [lo, hi].map((x) => x.toString(16).padStart(6, "0")).join("");
    const head = i === 0 ? `    bytes internal constant ${name} = hex"${h}"` : `        hex"${h}"`;
    const code = head + (i === ranges.length - 1 ? ";" : "");
    const cats = new Set();
    for (let c = lo; c <= hi; c++) cats.add(GC_NAMES[d.gc[c]]);
    const names = lo === hi ? nameOf(d, lo) : `${nameOf(d, lo)} .. ${nameOf(d, hi)}`;
    let comment = `// U+${hex4(lo)}..U+${hex4(hi)} ${[...cats].sort().join(" ")}; ${names}`;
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
    "///         admitted (ruled 2026-12-10). REFUSED_TEXT is the text rule's refused set. Each is sorted, disjoint",
    "///         entries of six bytes lo (3) | hi (3), an inclusive range of scalars from U+0080.",
    `///         REFUSED_WORD: ${wordJ.count} entries, ${wordJ.bytes} bytes, at most ${wordJ.probes} probes, keccak256`,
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
  for (let c = 0x80; c < SIZE; c++) masks[c] = rulesOf(d, c);
  const NO_FOLD = RULE.NONCHAR | RULE.IGNORABLE | RULE.NEVER | RULE.COSMETIC | RULE.CLASS;
  const word = (c) => masks[c] !== 0;
  const withoutFold = (c) => (masks[c] & NO_FOLD) !== 0;
  const refuseUnassigned = (c) => masks[c] !== 0 || d.gc[c] === GC.Cn;
  const text = (c) => textRefuses(d, c);

  const table = rangesOf(word);
  const tableWithoutFold = rangesOf(withoutFold);
  const tableRefuseUnassigned = rangesOf(refuseUnassigned);
  const textTable = rangesOf(text);
  for (const [lo, hi] of textTable) {
    for (let c = lo; c <= hi; c++) check(word(c), `the text set holds ${U(c)}, which the word table admits`);
  }

  const combined = combinedTable(d, word, text, "rules 1-6, unassigned code points admitted (option (i), the working default)");

  const wordT = rangeTable(d, table, "REFUSED_WORD", "the word table, rules 1-6, unassigned code points admitted (option (i), the working default)");
  const textT = rangeTable(d, textTable, "REFUSED_TEXT", "the text rule's refused set; the same under options (i) and (ii), which change only the word table");
  const left = [...d.leftToSdk.keys()].sort((a, b) => a - b);
  const vectors = tableVectors(table, word, left, d.curated);

  const never = neverGroups(d);
  {
    const union = (c) => Object.values(never).some((rs) => inRanges(rs, c));
    for (let c = 0; c < SIZE; c++) {
      const want = c < 0x80 ? d.gc[c] === GC.Cc : (masks[c] & RULE.NEVER) !== 0;
      check(union(c) === want, `fold.json never groups differ from rule 3 at ${U(c)}`);
    }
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
      "refusedText: the text rule's refused set; both from U+0080. whiteSpace: White_Space, ASCII included. " +
      "unassigned: every code point whose General_Category is Cn at this pin, noncharacters INCLUDED (the chain's " +
      "option (ii) table is refusedWord plus these). never: rule 3's groups as the SDK README names them, assigned " +
      "code points only, from U+0000 (controls includes the C0 controls and DEL; from U+0080 the union equals rule 3).",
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
  const files = new Map([
    ["chain-table.txt", tableText(table)],
    ["chain-table-without-fold.txt", tableText(tableWithoutFold)],
    ["text-table.txt", tableText(textTable)],
    ["table-vectors.txt", vectors],
    ["RefusedTable.sol.txt", combined.sol],
    ["RefusedTable.json", stableJson(combined.json)],
    ["WordTable.sol.txt", wordT.sol],
    ["TextTable.sol.txt", textT.sol],
    ["tables.json", JSON.stringify({ unicode: UNICODE, format: "packed: sorted disjoint entries of six bytes, lo (3) hi (3)", word: wordT.json, text: textT.json }, null, 2) + "\n"],
    ["TopicTables.sol", topicTablesSol(d, table, textTable, wordT.json, textT.json)],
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
    `WordTable (option (i)): ${wordT.json.count} entries, ${wordT.json.bytes} bytes, at most ${wordT.json.probes} probes, keccak256 ${wordT.json.keccak256}`,
    `TextTable: ${textT.json.count} entries, ${textT.json.bytes} bytes, at most ${textT.json.probes} probes, keccak256 ${textT.json.keccak256}`,
    `fold.json: ${fold.nfkcCasefold.length} NFKC_CF rows, ${fold.decomposition.length} decompositions, ${fold.ccc.length} ccc rows, ${fold.composition.length} composites`,
    `fold-vectors.json: ${nfc.length} NFC rows, ${foldVectors.nfkcCasefold.length} NFKC_CF samples`,
    "scalars refused by each rule (U+0080..U+10FFFF; a scalar may be refused by several):",
    ...byRule,
    "",
  ].join("\n");
  const nfc_ = nfcCheck(d, word, sources);
  files.set("nfc-check.json", stableJson(nfc_));
  files.set("summary.txt", summary + `nfc-check.json: ${JSON.stringify(nfc_.sizes)}\n`);
  return { files, table, tableRefuseUnassigned, textTable, word, text, masks, combined };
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

export { inRanges };
