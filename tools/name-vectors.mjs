// SPDX-License-Identifier: MIT
// File name vectors (design §12.1, §12.1.1; `efs/vectors/names/1`): the `files-name/3` grammar's verdict on names
// (every ASCII byte alone and at the start, middle and end of a name, the dot-segments and other dots, spaces at the
// ends, both ends of every refused range of scalars, the code points the rule once refused, the examples of the
// rulings, Windows device names as ordinary names, the reserved `~efs` prefix, the length boundaries and the 50
// vectors of the naming experiment kept in test/profiles/FilesNameVectors.sol), with each name's role
// (`keccak256(name)`) and each admitted name's record id for the release's `files-name/3` Type id, so an SDK's name
// check can be checked against the contracts exactly. Computed here in JS (viem's keccak256; the grammar written from
// the NatSpec of `src/profiles/FilesNameRule.sol`, never from its bytecode). `tools/release.mjs` writes
// test/vectors/names.json and `pnpm release:check` compares it byte for byte; `test/profiles/NameVectors.t.sol`
// asserts every vector against `FilesName.valid`, `FilesNameRule` and `Keys`, so the file cannot drift. The Type id is
// the release's (the fixture declaration key), so the file changes whenever the rule's code does.
//
//   node tools/name-vectors.mjs [--check 1]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keccak256, stringToHex, toHex } from "viem";
import { keys, root } from "./deploy-plan.mjs";

const bytesOf = (hex) => Buffer.from(hex.slice(2), "hex");

/** The printable ASCII a name refuses, by the test each answers to. URI meaning: each changes what a pasted link
 *  means (`/` and `\` since `files-name/2`; `#`, `?`, `%` since `files-name/3`). A delimiter kept free for EFS URL
 *  syntax (since `files-name/3`). */
export const NAME_ASCII_URI = "/\\#?%";
export const NAME_ASCII_DELIMITERS = '<>"|:*;';
export const NAME_ASCII_REFUSED = NAME_ASCII_URI + NAME_ASCII_DELIMITERS;
const ASCII_REFUSED = new Set([...NAME_ASCII_REFUSED].map((c) => c.charCodeAt(0)));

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

/** The scalars a name refuses from U+0080, as inclusive ranges (`FilesName.excluded`): the C1 controls, the two
 *  line breaks U+2028 and U+2029, and the noncharacters (U+FDD0..U+FDEF, then U+xFFFE and U+xFFFF of each of the 17
 *  planes). They are the scalars a text refuses there (`TopicTables.REFUSED_TEXT`; tools/unicode-tables.mjs checks
 *  the two agree). */
export const NAME_REFUSED_SCALARS = [[0x80, 0x9f], [0x2028, 0x2029], [0xfdd0, 0xfdef], ...Array.from({ length: 17 }, (_, p) => [(p << 16) | 0xfffe, (p << 16) | 0xffff])];
/** `FilesName.excluded` for a multi-byte scalar. */
const excluded = (s) => s <= 0x9f || s === 0x2028 || s === 0x2029 || (s >= 0xfdd0 && s <= 0xfdef) || (s & 0xfffe) === 0xfffe;

/** The `files-name/3` grammar (`FilesName.valid`, hex in): "" when admitted, else the first failed check in the
 *  order `valid` runs them (informative only: the chain answers one refusal, `E_FILES_REFUSED(2)`): length,
 *  reserved-prefix, dot-segment (the whole name is `.` or `..`), then scanning in order ascii (a control, DEL or
 *  one of `NAME_ASCII_REFUSED`), utf8 (malformed) or excluded (a refused scalar). */
export function nameRefusal(hex) {
  const b = bytesOf(hex);
  const n = b.length;
  if (n === 0 || n > 255) return "length";
  if (n >= 4 && b[0] === 0x7e && b[1] === 0x65 && b[2] === 0x66 && b[3] === 0x73) return "reserved-prefix";
  if ((n === 1 && b[0] === 0x2e) || (n === 2 && b[0] === 0x2e && b[1] === 0x2e)) return "dot-segment";
  for (let i = 0; i < n;) {
    const c = b[i];
    if (c < 0x80) {
      if (c < 0x20 || c === 0x7f || ASCII_REFUSED.has(c)) return "ascii";
      i++;
    } else {
      const [s, w] = scalar(b, i);
      if (w === 0) return "utf8";
      if (excluded(s)) return "excluded";
      i += w;
    }
  }
  return "";
}

const x = (hex) => ({ hex });
const hexOf = (m) => (typeof m === "string" ? stringToHex(m) : m.hex);
const cat = (...parts) => x(`0x${parts.map((p) => hexOf(p).slice(2)).join("")}`);
const rep = (unit, k) => cat(...Array(k).fill(unit));
const byte = (c) => x(`0x${c.toString(16).padStart(2, "0")}`);
const cp = (s) => x(toHex(Buffer.from(String.fromCodePoint(s), "utf8")));

/** The naming experiment's 50 vectors, read from test/profiles/FilesNameVectors.sol (label comment, hex, verdict,
 *  role); the verdict there is `files-name/3`'s, and the label says where the experiment's differed. */
export function experimentVectors() {
  const sol = readFileSync(join(root, "test/profiles/FilesNameVectors.sol"), "utf8");
  const out = [];
  for (const m of sol.matchAll(/\/\/ ([^\n]+)\n\s*v\[(\d+)\] =\s*V\(\s*hex"([0-9a-f]*)",\s*(true|false),\s*(0x[0-9a-f]{64})\s*\)/g)) {
    out.push({ index: Number(m[2]), label: m[1].trim(), hex: `0x${m[3]}`, valid: m[4] === "true", role: m[5] });
  }
  if (out.length !== 50 || out.some((v, i) => v.index !== i)) throw new Error(`name vectors: expected FilesNameVectors v[0..49], parsed ${out.length}`);
  return out;
}

/** [label, name (a string, or hex), note]. */
function cases() {
  const rows = [];
  const add = (label, v, note = "") => rows.push([label, v, note]);
  // every ASCII byte alone, first, inside and last
  for (let c = 0; c < 0x80; c++) {
    const h = `0x${c.toString(16).padStart(2, "0")}`;
    add(`ASCII ${h} alone`, byte(c));
    add(`ASCII ${h} first`, cat(byte(c), "ab"));
    add(`ASCII ${h} inside`, cat("a", byte(c), "b"));
    add(`ASCII ${h} last`, cat("ab", byte(c)));
  }
  // the examples of the rulings
  for (const [n, note] of [
    ["Q&A 3.pdf", "admitted: '&' and an inner space"],
    ["logo@2x.png", "admitted"],
    ["~$Budget.xlsx", "admitted: a leading '~' and '$'"],
    ["Sale!.png", "admitted"],
    ["a&b(c)'d,e+f=g!h@i[j]k{l}m^n`o~p$q-r_s.txt", "admitted: & ( ) ' , + = ! @ [ ] { } ^ ` ~ $ - _"],
    ["a=b!c", "admitted: '=' and '!' stay; only ';' is reserved, so a parser can split parameters at ';' first"],
    ["-rf", "admitted: a leading '-'"],
    ["-notes.txt", "admitted: a leading '-' (a tag word refuses one; a file name does not)"],
    [".env", "admitted: a leading '.'"],
    ["Q&A #3.pdf", "refused: '#' (URI meaning)"],
    ["50%.txt", "refused: '%' (URI meaning)"],
    ["what?.md", "refused: '?' (URI meaning)"],
    ["100% done?.txt", "refused (URI meaning)"],
    ["a;b", "refused: ';' (a delimiter kept free)"],
    ["a:b", "refused: ':' (a delimiter kept free)"],
    ["a*b", "refused: '*' (a delimiter kept free)"],
    ["a<b", "refused: '<' (a delimiter kept free)"],
    ["a>b", "refused: '>' (a delimiter kept free)"],
    ["a|b", "refused: '|' (a delimiter kept free)"],
    ['a"b', "refused: '\"' (a delimiter kept free)"],
    ["inc.", "admitted: a trailing '.' (only the whole names '.' and '..' are refused)"],
  ]) add(`example: ${n}`, n, note);
  // dots: only the whole names `.` and `..` are refused (the dot-segments a URL resolver removes, RFC 3986 5.2.4)
  for (const [n, note] of [
    [".", "refused (a dot-segment)"], ["..", "refused (a dot-segment)"], ["...", "admitted: not a dot-segment"], ["a.", "admitted"],
    ["ends.", "admitted"], ["a..", "admitted"], ["a.b", "admitted"], [".a", "admitted: a leading '.'"], [".hidden", "admitted"],
    ["a..b", "admitted: inner dots"], ["..a", "admitted"], ["a. ", "admitted: a trailing space"], ["a .b", "admitted"],
    [". ", "admitted: a dot and a space, not a dot-segment"], [" .", "admitted"], [".. ", "admitted"], ["./", "refused: '/'"],
  ]) add(`trailing dot: ${n}`, n, note);
  // spaces at the ends (U+0020; the other spaces are in the scalar rows below): admitted, a link writer percent-encodes them
  // (a tab, LF and CR are controls and stay refused: the ASCII rows above hold them alone, first, inside and last)
  for (const [n, note] of [
    [" a", "admitted: a leading space"], ["a ", "admitted: a trailing space"], [" a ", "admitted"], ["  ", "admitted: two spaces"],
    ["a  b", "admitted: inner spaces"],
  ]) add(`spaces: ${JSON.stringify(n)}`, n, note);
  // Windows device names are ordinary names (James, 2026-11-26: "Don't refuse windows reserved names.")
  for (const n of ["con", "CON", "aux.c", "nul.txt", "COM1", "NUL .txt", "lpt9.log", "prn", "console.txt", "auxiliary", "com10"]) {
    add(`device name: ${n}`, n, "admitted: device names are not refused");
  }
  // the reserved prefix
  for (const [n, note] of [
    ["~efs", "refused"], ["~efs-control", "refused"], ["~efs.txt", "refused"], ["~ef", "admitted: shorter than the prefix"],
    ["~Efs", "admitted: the prefix is case-sensitive"], ["a~efs", "admitted: not a prefix"], ["~backup.txt", "admitted: a leading '~'"], ["~", "admitted"],
  ]) add(`prefix: ${n}`, n, note);
  // malformed UTF-8 (test/profiles/FilesNameRule.t.sol)
  for (const [label, hex] of [
    ["overlong NUL", "0xc080"], ["overlong 2-byte", "0xc1bf"], ["overlong 3-byte", "0xe08080"], ["overlong below U+0800", "0xe09fbf"],
    ["overlong 4-byte", "0xf0808080"], ["overlong below U+10000", "0xf08fbfbf"], ["surrogate U+D800", "0xeda080"], ["surrogate U+DFFF", "0xedbfbf"],
    ["above U+10FFFF", "0xf4908080"], ["invalid lead F5", "0xf5808080"], ["truncated 2-byte at the end", "0x61c3"], ["truncated 3-byte at the end", "0x61e695"],
    ["truncated 4-byte at the end", "0x61f09f93"], ["a lone continuation byte", "0x61806162"],
  ]) add(`malformed: ${label}`, x(hex), "refused");
  for (const [label, hex, note] of [
    ["U+0080, a C1 control", "0xc280", "refused"], ["U+00A1", "0xc2a1", "admitted"], ["U+07FF", "0xdfbf", "admitted"], ["U+0800", "0xe0a080", "admitted"],
    ["U+E000", "0xee8080", "admitted"], ["U+10000", "0xf0908080", "admitted"], ["U+10FFFD", "0xf48fbfbd", "admitted"], ["U+10FFFF, a noncharacter", "0xf48fbfbf", "refused"],
    ["a leading NBSP", "0xc2a061", "admitted"], ["a trailing ideographic space", "0x61e38080", "admitted"], ["an inner ideographic space", "0x61e3808061", "admitted"],
    ["U+2028", "0x61e280a8", "refused"], ["U+2029 inside", "0x61e280a962", "refused"], ["U+2066", "0x61e281a6", "admitted"], ["U+FDD0", "0x61efb790", "refused"], ["U+1FFFE", "0x61f09fbfbe", "refused"],
    ["U+FFFD", "0x61efbfbd", "admitted"], ["ZWJ", "0x61e2808d62", "admitted"], ["variation selector 16", "0x61efb88f", "admitted"],
  ]) add(`scalar: ${label}`, x(hex), note);
  // both ends of every refused range of scalars, alone and inside a name, and the scalars just outside it
  const U = (c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
  const isScalar = (c) => c >= 0x80 && c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff);
  for (const [lo, hi] of NAME_REFUSED_SCALARS) {
    for (const c of new Set([lo, hi])) {
      add(`refused scalar: ${U(c)} alone, an end of ${U(lo)}..${U(hi)}`, cp(c), "refused");
      add(`refused scalar: ${U(c)} inside`, cat("a", cp(c), "b"), "refused");
    }
    for (const c of [lo - 1, hi + 1]) if (isScalar(c)) add(`beside ${U(lo)}..${U(hi)}: ${U(c)}`, cat("a", cp(c), "b"), "admitted");
  }
  // what the rule refused until 2026-12-10 and now admits (no technical reason and no standard forbade storing them):
  // each first, inside, last and alone
  for (const [c, what] of [
    [0x061c, "ARABIC LETTER MARK (bidi)"], [0x200e, "LEFT-TO-RIGHT MARK (bidi)"], [0x200f, "RIGHT-TO-LEFT MARK (bidi)"], [0x202a, "LEFT-TO-RIGHT EMBEDDING (bidi)"],
    [0x202e, "RIGHT-TO-LEFT OVERRIDE (bidi)"], [0x2066, "LEFT-TO-RIGHT ISOLATE (bidi)"], [0x2069, "POP DIRECTIONAL ISOLATE (bidi)"], [0x00ad, "SOFT HYPHEN"],
    [0x180e, "MONGOLIAN VOWEL SEPARATOR"], [0x200b, "ZERO WIDTH SPACE"], [0x2060, "WORD JOINER"], [0x2064, "INVISIBLE PLUS"], [0x206a, "INHIBIT SYMMETRIC SWAPPING"],
    [0x206f, "NOMINAL DIGIT SHAPES"], [0xfeff, "ZERO WIDTH NO-BREAK SPACE (BOM)"], [0xfff9, "INTERLINEAR ANNOTATION ANCHOR"], [0xfffc, "OBJECT REPLACEMENT CHARACTER"],
    [0xfffd, "REPLACEMENT CHARACTER"], [0x00a0, "NO-BREAK SPACE"], [0x1680, "OGHAM SPACE MARK"], [0x2000, "EN QUAD"], [0x200a, "HAIR SPACE"], [0x202f, "NARROW NO-BREAK SPACE"],
    [0x205f, "MEDIUM MATHEMATICAL SPACE"], [0x3000, "IDEOGRAPHIC SPACE"],
  ]) {
    add(`once refused: ${U(c)} ${what} first`, cat(cp(c), "a"), "admitted");
    add(`once refused: ${U(c)} inside`, cat("a", cp(c), "b"), "admitted");
    add(`once refused: ${U(c)} last`, cat("a", cp(c)), "admitted");
    add(`once refused: ${U(c)} alone`, cp(c), "admitted");
  }
  // the two line breaks from U+0080, first and last (the refused-range rows above hold them alone and inside): a name
  // is one line, as a short text is
  for (const [c, what] of [[0x2028, "LINE SEPARATOR"], [0x2029, "PARAGRAPH SEPARATOR"]]) {
    add(`line break: ${U(c)} ${what} first`, cat(cp(c), "a"), "refused");
    add(`line break: ${U(c)} last`, cat("a", cp(c)), "refused");
  }
  // other invisible or unassigned code points a name has always admitted: tag characters, the Hangul fillers, a
  // private-use and an unassigned code point
  for (const [c, what] of [[0xe0001, "LANGUAGE TAG"], [0xe0067, "TAG LATIN SMALL LETTER G"], [0xe007f, "CANCEL TAG"], [0x115f, "HANGUL CHOSEONG FILLER"], [0x3164, "HANGUL FILLER"], [0xe000, "private use"], [0x0378, "unassigned"]]) {
    add(`admitted: ${U(c)} ${what}`, cat("a", cp(c), "b"), "admitted");
  }
  // emoji sequences: a family with skin tones (three people, two joiners) and the flag of Scotland (tag characters)
  add("emoji: a family with skin tones", cat(cp(0x1f468), cp(0x1f3fb), cp(0x200d), cp(0x1f469), cp(0x1f3fd), cp(0x200d), cp(0x1f467), cp(0x1f3ff)), "admitted");
  add("emoji: the flag of Scotland", cat(cp(0x1f3f4), cp(0xe0067), cp(0xe0062), cp(0xe0073), cp(0xe0063), cp(0xe0074), cp(0xe007f)), "admitted");
  // lengths
  add("length 0", x("0x"), "refused");
  add("length 1", "a", "admitted");
  add("length 255", rep("a", 255), "admitted");
  add("length 256", rep("a", 256), "refused");
  add("255 bytes of CJK", rep(cp(0x754c), 85), "admitted");
  add("258 bytes of CJK", rep(cp(0x754c), 86), "refused");
  add("254 bytes and a trailing dot", cat(rep("a", 254), "."), "admitted");
  return rows;
}

/** The document, for the release's Type ids (`plan.profile`). */
export function nameVectors(plan) {
  const typeId = plan.profile.find((p) => p.type === "files-name/3").typeId;
  const row = (label, v, note, extra = {}) => {
    const hex = hexOf(v);
    const reason = nameRefusal(hex);
    const r = { label, hex, length: (hex.length - 2) / 2, valid: reason === "", ruleCode: reason === "" ? 0 : 2 };
    if (typeof v === "string") r.name = v;
    if (reason) r.reason = reason;
    if (note) r.note = note;
    Object.assign(r, extra);
    r.role = keccak256(hex);
    if (r.valid) r.recordId = keys.record(typeId, hex);
    return r;
  };
  const names = cases().map(([label, v, note]) => row(label, v, note));
  const experiment = experimentVectors().map((e) => {
    const r = row(`experiment v[${e.index}]: ${e.label}`, x(e.hex), "", { experimentIndex: e.index });
    if (r.valid !== e.valid) throw new Error(`name vectors: FilesNameVectors v[${e.index}] says ${e.valid}, the grammar ${r.valid}`);
    if (r.role !== e.role) throw new Error(`name vectors: FilesNameVectors v[${e.index}] role`);
    return r;
  });
  const all = [...names, ...experiment];
  // the notes that say admitted or refused agree with the verdicts
  for (const r of all) {
    if (r.note?.startsWith("admitted") && !r.valid) throw new Error(`name vectors: ${r.label} is noted admitted`);
    if (r.note?.startsWith("refused") && r.valid) throw new Error(`name vectors: ${r.label} is noted refused`);
  }
  for (const reason of ["length", "reserved-prefix", "dot-segment", "ascii", "utf8", "excluded"]) {
    if (!all.some((r) => r.reason === reason)) throw new Error(`name vectors: no name refused for ${reason}`);
  }
  return {
    schema: "efs/vectors/names/1",
    generator: "tools/name-vectors.mjs via tools/release.mjs (viem keccak256; the grammar from the NatSpec of src/profiles/FilesNameRule.sol)",
    spec: "docs/DESIGN.md §12.1, §12.1.1; FilesName.valid; FilesNameRule",
    grammar: {
      name: "1..255 bytes of strict UTF-8, byte-exact and case-sensitive (nothing normalized); refused: the 12 ASCII characters of `asciiRefused`; a control character (C0 with tab, LF and CR, DEL, C1); the line breaks U+2028 and U+2029; a noncharacter; the whole names '.' and '..'; a name starting with `~efs`. Everything else is a name",
      rulings: [
        "James, 2026-11-26: \"? # etc shouldn't be allowed as they are literally urlencode protected params. Nothing that breaks URLs. Nothing that breaks OS file paths.\"",
        "James, 2026-11-26, later the same day (withdraws the OS-path test): \"Don't refuse windows reserved names. I only care about URI safety and us having some delimiters we can use for URL syntax\"",
        "James, 2026-12-10: \"I don't want to police text or content unless there's a good technical reason for it like URI syntax or something\"",
      ],
      asciiRefused: NAME_ASCII_REFUSED,
      asciiRefusedBecause: {
        uriMeaning: NAME_ASCII_URI,
        delimiterKeptFree: NAME_ASCII_DELIMITERS,
        note: "URI meaning: each changes what a pasted link means ('/' and '\\' since files-name/2). Delimiter kept free: reserved for EFS URL syntax, which is not designed (only the reservations are made); ';' is reserved so a parser can split parameters at ';' first, which is why '=' and '!' stay admitted",
      },
      refusedBecause: {
        controls: "C0 (U+0000..U+001F, so tab, LF and CR too), DEL (U+007F), C1 (U+0080..U+009F): RFC 3986 admits no control in a URI, the WHATWG URL parser removes a raw tab or newline from its input, and POSIX.1-2024 encourages implementations to refuse a newline in a new file name",
        lineBreaks: "U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR, the two line breaks that are not controls: a name is one line, as a short text is (the owner's ruling on text/1, 2026-12-11), so every line break is refused in both",
        noncharacters: "U+FDD0..U+FDEF and U+xFFFE, U+xFFFF of every plane: RFC 9839 (Unicode Assignables) excludes them, and Unicode guarantees they will never be characters, so refusing them never refuses a language",
        dotSegments: "the whole names '.' and '..' only: a URL resolver removes dot-segments (RFC 3986 section 5.2.4), and the WHATWG parser does so even when they are percent-encoded, so such a name could never be addressed",
        reservedPrefix: "a name starting with ~efs is reserved for the system's own synthetic entries",
      },
      refusedScalars: NAME_REFUSED_SCALARS,
      refusedScalarsNote: "every scalar a name refuses from U+0080, as inclusive ranges; the same set a text refuses (test/vectors/topics.json `refused.text`). Below U+0080 a text also admits tab and the 12 characters of `asciiRefused`; a name does not",
      admittedSince20261210: "bidirectional controls (U+061C, U+200E, U+200F, U+202A..U+202E, U+2066..U+2069); the invisible format characters U+00AD, U+180E, U+200B, U+2060..U+2064, U+206A..U+206F, U+FEFF; U+FFF9..U+FFFD; white space at the start or the end of a name (U+0020 included); a trailing '.' on any name but '.' and '..'. None breaks a URL once percent-encoded and no standard forbids storing one. A client that shows names decides how to show them",
      admitted: "spaces anywhere in a name, & ( ) ' , + = ! @ $ [ ] { } ^ ~ ` - _, dots anywhere but as the whole name '.' or '..', a leading '-'; ZWJ/ZWNJ, variation selectors, tag characters, private use and unassigned code points; Windows device names (CON, nul.txt) are ordinary names",
      ruleCodes: { 0: "admitted", 1: "refs present (checked before the grammar)", 2: "not a files-name/3 name" },
      reasons: { length: "empty or longer than 255 bytes", "reserved-prefix": "starts with ~efs", "dot-segment": "the whole name is '.' or '..'", ascii: "a C0 control, DEL or a character of asciiRefused", utf8: "malformed UTF-8", excluded: "a C1 control, U+2028, U+2029 or a noncharacter" },
      reasonNote: "informative: the chain answers one refusal (E_FILES_REFUSED(2)); `reason` is the first failed check in the order FilesName.valid runs them (length, reserved-prefix, dot-segment, the scan in byte order)",
      error: "E_FILES_REFUSED(uint8 code) on a direct call; through the kernel E_REJECTED(leaf, typeId)",
      sdk: "refuse before building a plan; NFC and any case policy are the SDK's, the chain never normalizes",
      open: "Q7: two names that differ only by capitals or by Unicode normalization (Report.txt and report.txt) are two distinct names on chain (byte-exact); whether that stays so is open before any lasting deployment",
    },
    declarationKey: plan.owner,
    typeIds: { "files-name/3": typeId },
    ids: { role: "keccak256(name): the role of a FOLDER bind", record: "Keys.record(files-name/3, name)" },
    names: all,
    // the same verdicts as flat arrays (one parse each for a Solidity reader; recordId for the admitted rows)
    flat: { hex: all.map((r) => r.hex), valid: all.map((r) => r.valid), recordId: all.filter((r) => r.valid).map((r) => r.recordId) },
  };
}

// `node tools/name-vectors.mjs` writes test/vectors/names.json alone from the current build (`pnpm release` writes it
// too, and `pnpm release:check` compares it); `--check 1` compares instead and exits 1 on a difference.
if (import.meta.url === `file://${process.argv[1]}`) {
  const { writeFileSync } = await import("node:fs");
  const { buildPlan, toJSON, parseArgs } = await import("./deploy-plan.mjs");
  const o = parseArgs(process.argv.slice(2), ["check"]);
  const out = join(root, "test/vectors/names.json");
  const doc = toJSON(nameVectors(await buildPlan()));
  if (o.check && o.check !== "0") {
    if (readFileSync(out, "utf8") !== doc) {
      console.error(`name vectors: ${out} differs from this build (run \`node tools/name-vectors.mjs\`)`);
      process.exit(1);
    }
    console.log(`name vectors: ${out} matches this build`);
  } else {
    writeFileSync(out, doc);
    const parsed = JSON.parse(doc);
    console.log(`name vectors: wrote ${out} (${parsed.names.length} names, ${parsed.flat.recordId.length} admitted)`);
  }
}
