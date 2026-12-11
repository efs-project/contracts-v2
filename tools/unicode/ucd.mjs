// SPDX-License-Identifier: MIT
// Strict parsers for the Unicode Character Database text files the word-table generator reads
// (tools/unicode-tables.mjs). Node built-ins only. Every parser throws `file:line: reason` on anything it does not
// recognize, so a changed file format stops the generator instead of producing a quietly different table.
//
// Formats (UAX #44 §4.2 and the headers of each file):
//   - UnicodeData.txt: 15 fields separated by ';', code points ascending; a range is two lines named
//     `<Name, First>` and `<Name, Last>` with identical other fields; field 5 is the decomposition, `<tag> X Y ...`
//     for a compatibility mapping and `X Y ...` (no tag) for a canonical one.
//   - property files (PropList, DerivedCoreProperties, DerivedNormalizationProps, emoji-data, CompositionExclusions):
//     `XXXX` or `XXXX..YYYY`, then ';'-separated fields, then an optional `# comment`; a `# @missing: range; ...` line
//     gives the default value of a property for code points the file does not list.
//   - NormalizationTest.txt: `@PartN` lines, and rows of five columns `c1;c2;c3;c4;c5;` of space-separated scalars.
//   - extracted/DerivedJoiningType.txt: a property file whose lines carry one value and no property name
//     (`0628 ; D # ...`), under `# @missing: 0000..10FFFF; Non_Joining`.
//   - emoji/emoji-sequences.txt and emoji/emoji-zwj-sequences.txt (UTS #51): `code_point(s) ; type_field ;
//     description # comments`, where code_point(s) is one code point, a range `XXXX..YYYY` or a space-separated
//     sequence.
//   - emoji/emoji-test.txt (UTS #51): `code points ; status # emoji name`, status one of component, fully-qualified,
//     minimally-qualified, unqualified.

export const MAX = 0x10ffff;
export const SIZE = MAX + 1;

/** General categories, Cn first so that a zero-filled array means "unassigned". */
export const GC_NAMES = [
  "Cn", "Lu", "Ll", "Lt", "Lm", "Lo", "Mn", "Mc", "Me", "Nd", "Nl", "No", "Pc", "Pd", "Ps", "Pe", "Pi", "Pf", "Po",
  "Sm", "Sc", "Sk", "So", "Zs", "Zl", "Zp", "Cc", "Cf", "Cs", "Co",
];
export const GC = Object.fromEntries(GC_NAMES.map((n, i) => [n, i]));

const HEX_CP = /^[0-9A-F]{4,6}$/;
const RANGE = /^([0-9A-F]{4,6})(?:\.\.([0-9A-F]{4,6}))?$/;

function fail(file, line, msg) {
  throw new Error(`${file}:${line}: ${msg}`);
}

/** One code point written as 4 to 6 uppercase hex digits, at most U+10FFFF. */
export function parseCp(s, file, line) {
  if (!HEX_CP.test(s)) fail(file, line, `not a code point: ${JSON.stringify(s)}`);
  const v = parseInt(s, 16);
  if (v > MAX) fail(file, line, `code point above U+10FFFF: ${s}`);
  return v;
}

/** A space-separated scalar sequence; "" is the empty sequence. Single spaces only. */
export function parseSeq(s, file, line) {
  if (s === "") return [];
  return s.split(" ").map((x) => parseCp(x, file, line));
}

/** The lines of a file, refusing CR, a BOM and a missing final newline. */
function linesOf(text, file) {
  if (text.includes("\r")) fail(file, 0, "carriage return in file");
  if (text.charCodeAt(0) === 0xfeff) fail(file, 1, "byte order mark");
  if (text.length > 0 && !text.endsWith("\n")) fail(file, 0, "no final newline");
  const lines = text.split("\n");
  lines.pop();
  return lines;
}

/**
 * UnicodeData.txt. Returns { gc, ccc, decomposition, names, ranges }:
 *   gc: Uint8Array(SIZE) of GC indices (0 = Cn, unassigned); ccc: Uint8Array(SIZE);
 *   decomposition: Map(cp -> { tag: string | null, mapping: number[] }) (tag null = canonical);
 *   names: Map(cp -> name) for single lines (a `<control>` name is replaced by field 10 when that is set);
 *   ranges: [{ lo, hi, name, gc }] for the First/Last ranges (CJK, Hangul, Tangut, private use, surrogates, ...).
 */
export function parseUnicodeData(text, file = "UnicodeData.txt") {
  const gc = new Uint8Array(SIZE);
  const ccc = new Uint8Array(SIZE);
  const decomposition = new Map();
  const names = new Map();
  const ranges = [];
  const lines = linesOf(text, file);
  let prev = -1;
  let open = null; // a pending `<..., First>` line
  const DECOMP = /^(?:<([A-Za-z]+)> )?([0-9A-F]{4,6}(?: [0-9A-F]{4,6})*)$/;
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const f = lines[i].split(";");
    if (f.length !== 15) fail(file, n, `expected 15 fields, found ${f.length}`);
    const cp = parseCp(f[0], file, n);
    if (cp <= prev) fail(file, n, `code points not ascending (U+${f[0]} after U+${prev.toString(16).toUpperCase()})`);
    prev = cp;
    const cat = f[2];
    if (!(cat in GC) || cat === "Cn") fail(file, n, `general category ${JSON.stringify(cat)}`);
    if (!/^(0|[1-9][0-9]{0,2})$/.test(f[3]) || Number(f[3]) > 254) fail(file, n, `combining class ${JSON.stringify(f[3])}`);
    const cls = Number(f[3]);
    let dec = null;
    if (f[5] !== "") {
      const m = DECOMP.exec(f[5]);
      if (!m) fail(file, n, `decomposition ${JSON.stringify(f[5])}`);
      dec = { tag: m[1] ?? null, mapping: parseSeq(m[2], file, n) };
    }
    const name = f[1];
    const first = /^<(.+), First>$/.exec(name);
    const last = /^<(.+), Last>$/.exec(name);
    if (open) {
      if (!last || last[1] !== open.base) fail(file, n, `expected <${open.base}, Last> after line ${open.line}`);
      if (f.slice(2).join(";") !== open.rest) fail(file, n, `fields of <${open.base}, Last> differ from its First line`);
      for (let c = open.lo; c <= cp; c++) {
        gc[c] = GC[cat];
        ccc[c] = cls;
      }
      ranges.push({ lo: open.lo, hi: cp, name: open.base, gc: cat });
      open = null;
      continue;
    }
    if (last) fail(file, n, "a Last line without its First line");
    if (first) {
      if (dec) fail(file, n, "a First/Last range with a decomposition");
      open = { lo: cp, base: first[1], rest: f.slice(2).join(";"), line: n };
      continue;
    }
    gc[cp] = GC[cat];
    ccc[cp] = cls;
    if (dec) decomposition.set(cp, dec);
    names.set(cp, name === "<control>" && f[10] !== "" ? f[10] : name);
  }
  if (open) fail(file, open.line, `<${open.base}, First> without its Last line`);
  return { gc, ccc, decomposition, names, ranges };
}

/**
 * A property file. Returns { file, records: [{ lo, hi, fields, line }], missing: [{ lo, hi, fields, line }] } where
 * `fields` are the ';'-separated fields after the code point(s), trimmed (an empty value stays as ""). A `@missing`
 * line has the same shape (the one-field form `@missing: range; value` gives fields [value]).
 */
export function parsePropertyFile(text, file) {
  const records = [];
  const missing = [];
  const lines = linesOf(text, file);
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const raw = lines[i];
    if (raw.trim() === "") continue;
    if (raw.startsWith("#")) {
      const m = /^#\s*@missing:\s*(.*)$/.exec(raw);
      if (!m) continue;
      const body = m[1].split("#")[0];
      const parts = body.split(";").map((x) => x.trim());
      const r = RANGE.exec(parts[0]);
      if (!r || parts.length < 2) fail(file, n, `@missing line ${JSON.stringify(raw)}`);
      const lo = parseCp(r[1], file, n);
      const hi = r[2] ? parseCp(r[2], file, n) : lo;
      missing.push({ lo, hi, fields: parts.slice(1), line: n });
      continue;
    }
    const data = raw.split("#")[0];
    const parts = data.split(";").map((x) => x.trim());
    const r = RANGE.exec(parts[0]);
    if (!r) fail(file, n, `not a code point or range: ${JSON.stringify(parts[0])}`);
    const lo = parseCp(r[1], file, n);
    const hi = r[2] ? parseCp(r[2], file, n) : lo;
    if (hi < lo) fail(file, n, "range ends before it starts");
    const fields = parts.slice(1);
    // a line such as `0958    # DEVANAGARI LETTER QA` (CompositionExclusions.txt) has no field after the code point
    if (fields.some((x, j) => x === "" && j === 0)) fail(file, n, "empty property name");
    records.push({ lo, hi, fields, line: n });
  }
  return { file, records, missing };
}

const NO = new Set(["N", "No", "F", "False"]);

/** Check a property's `@missing` defaults, when the file gives any: `accept(value)` must hold for each. */
function checkMissing(parsed, name, accept, what) {
  for (const m of parsed.missing) {
    if (m.fields.length >= 2 && m.fields[0] === name && !accept(m.fields[1])) {
      fail(parsed.file, m.line, `@missing default of ${name} is ${JSON.stringify(m.fields[1])}, expected ${what}`);
    }
  }
}

/** A binary property as a Uint8Array(SIZE) of 0/1. Each line must read `range ; Name` exactly; the property must
 *  occur; ranges never overlap; a `@missing` default must be No. */
export function binaryProperty(parsed, name) {
  const out = new Uint8Array(SIZE);
  let seen = 0;
  for (const r of parsed.records) {
    if (r.fields[0] !== name) continue;
    if (r.fields.length !== 1) fail(parsed.file, r.line, `${name} is binary: expected no value, found ${JSON.stringify(r.fields.slice(1))}`);
    for (let c = r.lo; c <= r.hi; c++) {
      if (out[c]) fail(parsed.file, r.line, `U+${c.toString(16).toUpperCase()} listed twice for ${name}`);
      out[c] = 1;
    }
    seen++;
  }
  if (!seen) fail(parsed.file, 0, `property ${name} not found`);
  checkMissing(parsed, name, (v) => NO.has(v), "No");
  return out;
}

/** A string-valued mapping property (NFKC_CF) as Map(cp -> number[]). Each line must read `range ; Name ; mapping`
 *  (an empty mapping is the empty string: the code point is removed); the `@missing` default must be
 *  `<code point>` (identity). */
export function mappingProperty(parsed, name) {
  const out = new Map();
  for (const r of parsed.records) {
    if (r.fields[0] !== name) continue;
    if (r.fields.length !== 2) fail(parsed.file, r.line, `${name}: expected exactly one value field, found ${r.fields.length - 1}`);
    const mapping = parseSeq(r.fields[1], parsed.file, r.line);
    for (let c = r.lo; c <= r.hi; c++) {
      if (out.has(c)) fail(parsed.file, r.line, `U+${c.toString(16).toUpperCase()} listed twice for ${name}`);
      out.set(c, mapping);
    }
  }
  if (!out.size) fail(parsed.file, 0, `property ${name} not found`);
  checkMissing(parsed, name, (v) => v === "<code point>", "<code point>");
  return out;
}

/** An enumerated property (NFC_QC) as Map(cp -> value) for listed code points; each line must read
 *  `range ; Name ; value`; the `@missing` default must be `dflt` (code points not listed take it). */
export function enumProperty(parsed, name, dflt) {
  const out = new Map();
  for (const r of parsed.records) {
    if (r.fields[0] !== name) continue;
    if (r.fields.length !== 2 || r.fields[1] === "") fail(parsed.file, r.line, `${name}: expected one value`);
    for (let c = r.lo; c <= r.hi; c++) {
      if (out.has(c)) fail(parsed.file, r.line, `U+${c.toString(16).toUpperCase()} listed twice for ${name}`);
      out.set(c, r.fields[1]);
    }
  }
  if (!out.size) fail(parsed.file, 0, `property ${name} not found`);
  checkMissing(parsed, name, (v) => v === dflt, dflt);
  return out;
}

/** A plain code point list (CompositionExclusions.txt): lines with no field after the code point(s). */
export function codePointList(parsed) {
  const out = new Set();
  for (const r of parsed.records) {
    if (r.fields.length !== 0) fail(parsed.file, r.line, `expected a bare code point, found fields ${JSON.stringify(r.fields)}`);
    for (let c = r.lo; c <= r.hi; c++) {
      if (out.has(c)) fail(parsed.file, r.line, `U+${c.toString(16).toUpperCase()} listed twice`);
      out.add(c);
    }
  }
  return out;
}

/** NormalizationTest.txt: [{ part, cols: [c1, c2, c3, c4, c5], line }] with each column a scalar array. */
export function parseNormalizationTest(text, file = "NormalizationTest.txt") {
  const rows = [];
  const lines = linesOf(text, file);
  let part = null;
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const raw = lines[i];
    if (raw.trim() === "" || raw.startsWith("#")) continue;
    const p = /^@Part(\d+)(?:\s+#.*)?$/.exec(raw);
    if (p) {
      part = Number(p[1]);
      continue;
    }
    if (part === null) fail(file, n, "a row before the first @Part line");
    const fields = raw.split("#")[0].split(";");
    if (fields.length !== 6 || fields[5].trim() !== "") fail(file, n, "expected five columns, each ending with ';'");
    const cols = fields.slice(0, 5).map((x) => {
      if (x === "") fail(file, n, "empty column");
      return parseSeq(x, file, n);
    });
    rows.push({ part, cols, line: n });
  }
  if (!rows.length) fail(file, 0, "no rows");
  return rows;
}

/** A property file whose lines carry one value and no property name (extracted/DerivedJoiningType.txt):
 *  Map-free, as a Uint8Array(SIZE) of indices into `values` plus one (0 = not listed, the `@missing` default, which
 *  must be `dflt`). Each line must read `range ; value` with a value of `values`; no code point twice. */
export function valueProperty(parsed, values, dflt) {
  const out = new Uint8Array(SIZE);
  let seen = 0;
  for (const r of parsed.records) {
    const k = values.indexOf(r.fields[0]);
    if (r.fields.length !== 1 || k < 0) fail(parsed.file, r.line, `expected one value of ${values.join(", ")}, found ${JSON.stringify(r.fields)}`);
    for (let c = r.lo; c <= r.hi; c++) {
      if (out[c]) fail(parsed.file, r.line, `U+${c.toString(16).toUpperCase()} listed twice`);
      out[c] = k + 1;
    }
    seen++;
  }
  if (!seen) fail(parsed.file, 0, "no rows");
  if (parsed.missing.length !== 1 || parsed.missing[0].lo !== 0 || parsed.missing[0].hi !== MAX || parsed.missing[0].fields.length !== 1 || parsed.missing[0].fields[0] !== dflt) {
    fail(parsed.file, parsed.missing[0]?.line ?? 0, `expected one line "# @missing: 0000..10FFFF; ${dflt}"`);
  }
  return out;
}

const SEQ = /^[0-9A-F]{4,6}(?: [0-9A-F]{4,6})*$/;

/** emoji-sequences.txt and emoji-zwj-sequences.txt: [{ cps, type, line }], one entry per sequence; a range line
 *  `XXXX..YYYY` gives one single-scalar entry per code point. `types` are the type_field values the file may use;
 *  no sequence may be listed twice. */
export function parseEmojiSequences(text, file, types) {
  const out = [];
  const seen = new Set();
  const lines = linesOf(text, file);
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const raw = lines[i];
    if (raw.trim() === "" || raw.startsWith("#")) continue;
    const parts = raw.split("#")[0].split(";").map((x) => x.trim());
    if (parts.length !== 3 || parts[2] === "") fail(file, n, "expected `code points ; type ; description`");
    if (!types.includes(parts[1])) fail(file, n, `type ${JSON.stringify(parts[1])}`);
    const add = (cps) => {
      const key = cps.join(" ");
      if (seen.has(key)) fail(file, n, `sequence listed twice: ${cps.map((c) => c.toString(16).toUpperCase()).join(" ")}`);
      seen.add(key);
      out.push({ cps, type: parts[1], line: n });
    };
    const r = /^([0-9A-F]{4,6})\.\.([0-9A-F]{4,6})$/.exec(parts[0]);
    if (r) {
      const lo = parseCp(r[1], file, n), hi = parseCp(r[2], file, n);
      if (hi < lo) fail(file, n, "range ends before it starts");
      for (let c = lo; c <= hi; c++) add([c]);
    } else {
      if (!SEQ.test(parts[0])) fail(file, n, `not a code point, a range or a sequence: ${JSON.stringify(parts[0])}`);
      add(parseSeq(parts[0], file, n));
    }
  }
  if (!out.length) fail(file, 0, "no rows");
  return out;
}

export const EMOJI_TEST_STATUS = ["component", "fully-qualified", "minimally-qualified", "unqualified"];

/** emoji-test.txt: [{ cps, status, line }]. Each line must read `code points ; status # ...`; no sequence twice. */
export function parseEmojiTest(text, file = "emoji/emoji-test.txt") {
  const out = [];
  const seen = new Set();
  const lines = linesOf(text, file);
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const raw = lines[i];
    if (raw.trim() === "" || raw.startsWith("#")) continue;
    const at = raw.indexOf("#");
    if (at < 0) fail(file, n, "no `# emoji name` after the status");
    const parts = raw.slice(0, at).split(";").map((x) => x.trim());
    if (parts.length !== 2 || !SEQ.test(parts[0])) fail(file, n, "expected `code points ; status # name`");
    if (!EMOJI_TEST_STATUS.includes(parts[1])) fail(file, n, `status ${JSON.stringify(parts[1])}`);
    const cps = parseSeq(parts[0], file, n);
    const key = cps.join(" ");
    if (seen.has(key)) fail(file, n, "sequence listed twice");
    seen.add(key);
    out.push({ cps, status: parts[1], line: n });
  }
  if (!out.length) fail(file, 0, "no rows");
  return out;
}
