// SPDX-License-Identifier: MIT
// tools/unicode-tables.mjs: the strict UCD parsers on a synthetic mini-UCD (tools/test/fixtures/unicode-mini/, in the
// published formats), the rules on chosen code points, range merging, the word/text flags split, sha-256 refusal,
// determinism and --check; a reference NFC and toNFKC_Casefold built only from fold.json, and a reference
// "already NFC" check built only from nfc-check.json (tools/test/unicode-nfc-ref.mjs). When the real Unicode 18.0.0
// files are pinned (tools/unicode/18.0.0/SOURCES.json), the real run must reproduce the SDK's three table files and
// table-vectors.txt byte for byte, and the references must pass every NormalizationTest.txt row.
//
// The real-data tests need the pinned Unicode files (tools/unicode/18.0.0/). When they are absent the tests FAIL: a
// checkout or a CI job without them has not checked the tables. Only EFS_UNICODE_REAL_DATA=skip skips them, for a
// person working on the parsers with the mini fixture alone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LICENSE_FILE, LICENSE_URL, UCD_BASE, pin, readInputs, run } from "../unicode-tables.mjs";
import { ASCII_OK, BIDI, INVISIBLE, TAGS, UCD_FILES, whitespaceStep } from "../unicode/derive.mjs";
import { rangesOf, tableText, valueRuns } from "../unicode/ranges.mjs";
import { binaryProperty, enumProperty, mappingProperty, parseNormalizationTest, parsePropertyFile, parseUnicodeData } from "../unicode/ucd.mjs";
import { makeFold, makeNfcCheck } from "./unicode-nfc-ref.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const TOOL = join(here, "..", "unicode-tables.mjs");
const MINI = join(here, "fixtures", "unicode-mini");
const REAL = join(here, "..", "unicode");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const cli = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });
const tmp = () => mkdtempSync(join(tmpdir(), "unicode-tables-"));

const mini = run(MINI);
const miniFold = JSON.parse(mini.gen.files.get("fold.json"));
const miniNfc = JSON.parse(mini.gen.files.get("nfc-check.json"));
const word = (c) => mini.gen.word(c);
const text = (c) => mini.gen.text(c);

// ---- parsers

test("UnicodeData.txt: First/Last ranges, names, categories, combining classes, decompositions", () => {
  const d = mini.d;
  for (const [c, gc] of [[0x4e00, 5], [0x4e03, 5], [0x4e05, 5], [0xac00, 5], [0xbeef, 5], [0xd7a3, 5], [0xd800, 28], [0xdfff, 28], [0xe000, 29], [0xf8ff, 29], [0xffffd, 29], [0x10fffd, 29]]) {
    assert.equal(d.gc[c], gc, `U+${c.toString(16)}`);
  }
  assert.equal(d.gc[0x4e06], 0, "after a range: unassigned");
  assert.equal(d.gc[0xfffe], 0, "a noncharacter is unassigned");
  assert.deepEqual(d.ranges.map((r) => r.name).slice(0, 2), ["CJK Ideograph", "Hangul Syllable"]);
  assert.equal(d.names.get(0x85), "NEXT LINE (NEL)", "a <control> takes field 10");
  assert.equal(d.ccc[0x323], 220);
  assert.deepEqual(d.decomposition.get(0x1e08), { tag: null, mapping: [0xc7, 0x301] });
  assert.deepEqual(d.decomposition.get(0x2122), { tag: "super", mapping: [0x54, 0x4d] });
  const line = (cp, name) => `${cp};${name};Lo;0;L;;;;;N;;;;;\n`;
  assert.throws(() => parseUnicodeData(line("4E00", "<X, First>")), /without its Last/);
  assert.throws(() => parseUnicodeData(line("4E05", "<X, Last>")), /Last line without/);
  assert.throws(() => parseUnicodeData(line("4E00", "<X, First>") + line("4E05", "<Y, Last>")), /expected <X, Last>/);
  assert.throws(() => parseUnicodeData(line("0042", "B") + line("0041", "A")), /not ascending/);
  assert.throws(() => parseUnicodeData("0041;A;Lu;0;L\n"), /15 fields/);
  assert.throws(() => parseUnicodeData(line("0041", "A").replace("\n", "\r\n")), /carriage return/);
  assert.throws(() => parseUnicodeData(line("0041", "A").replace(";Lo;", ";Cn;")), /general category/);
  assert.throws(() => parseUnicodeData("0041;A;Lu;0;L;<x 0042;;;;N;;;;;\n"), /decomposition/);
});

test("property files: ranges, @missing, an empty NFKC_CF mapping, a multi-scalar mapping, strict shapes", () => {
  const d = mini.d;
  assert.deepEqual(d.nfkcCf.get(0xad), [], "an empty mapping: removed");
  assert.deepEqual(d.nfkcCf.get(0xdf), [0x73, 0x73], "a multi-scalar mapping");
  assert.deepEqual(d.nfkcCf.get(0x2122), [0x74, 0x6d]);
  assert.deepEqual(d.nfkcCf.get(0xe0abc), [], "an unassigned default-ignorable is listed too");
  assert.equal(d.nfkcCf.has(0x61), false, "not listed: identity");
  assert.equal(d.di[0x2065], 1, "Default_Ignorable_Code_Point lists unassigned code points");
  assert.equal(d.extPict[0x1fc00], 1, "Extended_Pictographic lists unassigned code points");
  assert.equal(d.nfcQc.get(0x301), "M");
  const p = (body) => parsePropertyFile(body, "x.txt");
  assert.throws(() => binaryProperty(p("0041 ; Alphabetic ; Y\n"), "Alphabetic"), /binary/);
  assert.throws(() => binaryProperty(p("0041 ; A\n0041 ; A\n"), "A"), /twice/);
  assert.throws(() => binaryProperty(p("0041 ; B\n"), "A"), /not found/);
  assert.throws(() => binaryProperty(p("# @missing: 0000..10FFFF; A; Yes\n0041 ; A\n"), "A"), /@missing default/);
  assert.throws(() => mappingProperty(p("# @missing: 0000..10FFFF; NFKC_CF; 0020\n0041 ; NFKC_CF; 0061\n"), "NFKC_CF"), /@missing default/);
  assert.throws(() => mappingProperty(p("0041 ; NFKC_CF\n"), "NFKC_CF"), /one value/);
  assert.throws(() => enumProperty(p("0041 ; NFC_QC; N\n# @missing: 0000..10FFFF; NFC_QC; No\n"), "NFC_QC", "Yes"), /@missing default/);
  assert.throws(() => p("0041..0040 ; A\n"), /ends before/);
  assert.throws(() => p("110000 ; A\n"), /above U\+10FFFF/);
  assert.throws(() => p("41 ; A\n"), /not a code point/);
  assert.throws(() => p("0041 ; A"), /final newline/);
  assert.throws(() => parseNormalizationTest("@Part0\n0041;0041;0041;0041;0041\n"), /five columns/);
  assert.throws(() => parseNormalizationTest("0041;0041;0041;0041;0041;\n"), /before the first @Part/);
});

// ---- the rules on chosen code points

test("the word table, its variants and the text set, on chosen code points", () => {
  const rows = mini.gen.tableRefuseUnassigned; // option (ii), ruled out 2026-12-10: computed, not emitted
  const refusedII = (c) => rows.some(([a, b]) => a <= c && c <= b);
  const cases = [
    // [code point, word, text, what]. The text set is the C1 controls, the line breaks U+2028 and U+2029 and the
    // noncharacters, and nothing else; the rows marked "once" were in it until 2026-12-10 and are kept here as admitted
    [0x85, true, true, "a C1 control"],
    [0x9f, true, true, "the last C1 control"],
    [0xa0, true, false, "no-break space: rule 5 (Zs) and the fold; a text admits it"],
    [0xa9, false, false, "an emoji that is So"],
    [0xad, true, false, "soft hyphen: a text admits it (once refused)"],
    [0xb7, false, false, "left to the SDK"],
    [0xc5, true, false, "the fold changes it (rule 6)"],
    [0xe5, false, false, "a letter"],
    [0x301, false, false, "a mark"],
    [0x337, true, false, "a delimiter overlay (rule 4)"],
    [0x34f, true, false, "CGJ: a word refuses it (rule 2), a text admits it"],
    [0x640, true, false, "tatweel (rule 4)"],
    [0x1161, false, false, "a Hangul jamo"],
    [0x200c, true, false, "ZWNJ: a text admits joiners"],
    [0x200b, true, false, "zero width space: a text admits it (once refused)"],
    [0x200e, true, false, "a bidi control: a text admits it (once refused)"],
    [0x2010, true, false, "hyphen (Pd)"],
    [0x2028, true, true, "line separator: a line break, and a text is one line"],
    [0x2065, true, false, "an unassigned default-ignorable: a text admits it (once refused)"],
    [0x2194, true, false, "Extended_Pictographic but Sm: refused"],
    [0x4e03, false, false, "inside a First/Last range"],
    [0xac01, false, false, "a Hangul syllable"],
    [0xd800, true, false, "a surrogate"],
    [0xe000, true, false, "private use"],
    [0xfdd0, true, true, "a noncharacter"],
    [0xfdef, true, true, "the last of U+FDD0..U+FDEF"],
    [0xfffd, true, false, "the replacement character: a text admits it (once refused)"],
    [0xfffe, true, true, "a noncharacter"],
    [0x1ffff, true, true, "a plane 1 noncharacter"],
    [0x1f1e6, false, false, "a regional indicator"],
    [0x1f3fb, false, false, "an emoji modifier (Sk)"],
    [0x1f600, false, false, "an emoji"],
    [0x1fc00, false, false, "unassigned Extended_Pictographic: admitted under option (i)"],
    [0x378, false, false, "unassigned: admitted under option (i)"],
    [0xe0001, true, false, "a tag character: a text admits it (once refused)"],
    [0xe0100, true, false, "a variation selector: a text admits it"],
    [0x10ffff, true, true, "a noncharacter"],
  ];
  for (const [c, w, t, what] of cases) {
    assert.equal(word(c), w, `word U+${c.toString(16)}: ${what}`);
    assert.equal(text(c), t, `text U+${c.toString(16)}: ${what}`);
    assert.equal(refusedII(c), w || mini.d.gc[c] === 0, `option (ii) U+${c.toString(16)}`);
  }
});

test("range merging and the flags split", () => {
  assert.deepEqual(rangesOf((c) => c % 10 < 3, 0, 25), [[0, 2], [10, 12], [20, 22]]);
  assert.deepEqual(rangesOf(() => true, 0x10fffe, 0x10ffff), [[0x10fffe, 0x10ffff]]);
  assert.deepEqual(valueRuns((c) => [0, 1, 1, 3, 3, 0, 2][c] ?? 0, 0, 6), [[1, 2, 1], [3, 4, 3], [6, 6, 2]]);
  const entries = JSON.parse(mini.gen.files.get("RefusedTable.json")).entries;
  const at = (c) => entries.find(([lo, hi]) => lo <= c && c <= hi);
  // U+200B and the bidi marks were refused in a text too (flags 3) until 2026-12-10; a text admits them now, so they
  // are word only (flags 1), as the joiners are, and the split falls where the flags change: at the C1 block and at
  // the line separators and the noncharacters
  assert.equal(at(0x200b)[2], 1, "U+200B: word only");
  assert.equal(at(0x200c)[2], 1, "the joiners: word only");
  assert.equal(at(0x200e)[2], 1, "the bidi marks: word only");
  assert.deepEqual(at(0x85), [0x80, 0x9f, 3], "the C1 controls: both");
  assert.equal(at(0xfdd0)[2], 3, "a noncharacter: both");
  assert.equal(at(0x2028)[2], 3, "the line separator: both");
  assert.ok(entries.every(([lo, hi, f]) => (f & 2) === 0 || hi <= 0x9f || (lo >= 0x2028 && hi <= 0x2029) || ((lo >= 0xfdd0 && hi <= 0xfdef) || ((lo & 0xfffe) === 0xfffe && hi === (lo | 1)))), "text flags only on C1, the two line breaks and noncharacters");
  for (let i = 1; i < entries.length; i++) {
    assert.ok(entries[i][0] > entries[i - 1][1], "sorted and disjoint");
    if (entries[i][0] === entries[i - 1][1] + 1) assert.notEqual(entries[i][2], entries[i - 1][2], "split only where the flags change");
  }
  const sol = mini.gen.files.get("RefusedTable.sol.txt");
  assert.match(sol, /^ {4}bytes internal constant REFUSED = hex"00008000009f03" \/\/ U\+0080\.\.U\+009F word, text; Cc;/m);
  assert.match(sol, new RegExp(`Entries: ${entries.length}; bytes: ${entries.length * 7};`));
});

/** Six-byte rows decoded: [lo, hi, step], lo with bit 23 masked off. */
function decodeRows(packed) {
  const p = Buffer.from(packed.slice(2), "hex");
  assert.equal(p.length % 6, 0);
  const rows = [];
  for (let i = 0; i < p.length; i += 6) {
    const raw = p.readUIntBE(i, 3);
    rows.push([raw & 0x7fffff, p.readUIntBE(i + 3, 3), (raw & 0x800000) !== 0]);
  }
  return rows;
}
/** Rows expanded to ranges: a step row becomes its single scalars. */
const expandRows = (rows) => rows.flatMap(([lo, hi, step]) => (step ? Array.from({ length: (hi - lo) / 2 + 1 }, (_, k) => [lo + 2 * k, lo + 2 * k]) : [[lo, hi]]));
/** The chain's test: the last row whose masked lo is <= s; refused when s <= hi and (flag clear or (s - lo) even). */
function chainRefuses(rows, s) {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid][0] > s) hi = mid;
    else lo = mid + 1;
  }
  if (lo === 0) return false;
  const [a, b, step] = rows[lo - 1];
  return s <= b && (!step || (s - a) % 2 === 0);
}
/** Word rows against chain-table.txt: sorted, disjoint spans, step rows well formed, expansion exact, and every
 *  scalar from U+0080 the same verdict the chain's way as from the ranges. */
function checkWordRows(gen, t) {
  const ranges = gen.files.get("chain-table.txt").trim().split("\n").map((l) => l.split(" ").map((h) => parseInt(h, 16)));
  const rows = decodeRows(t.word.packed);
  assert.equal(t.word.count, rows.length);
  assert.equal(t.word.ranges, ranges.length);
  let prevHi = -1;
  for (const [lo, hi, step] of rows) {
    assert.ok(lo > prevHi && hi >= lo, `rows sorted, spans disjoint at U+${lo.toString(16)}`);
    if (step) assert.ok(hi - lo >= 2 && (hi - lo) % 2 === 0, `step row U+${lo.toString(16)}`);
    prevHi = hi;
  }
  assert.deepEqual(expandRows(rows), ranges);
  for (let c = 0x80; c <= 0x10ffff; c++) {
    if (chainRefuses(rows, c) !== gen.word(c)) assert.fail(`U+${c.toString(16)}: rows ${chainRefuses(rows, c)}, ranges ${gen.word(c)}`);
  }
  return rows;
}

test("tables.json and the six-byte Solidity tables equal the text tables; word step rows (mini)", () => {
  const t = JSON.parse(mini.gen.files.get("tables.json"));
  const rows = checkWordRows(mini.gen, t);
  assert.ok(rows.some((r) => r[2]), "the mini data has a step row");
  for (const [key, file, sol] of [["word", "chain-table.txt", "WordTable.sol.txt"], ["text", "text-table.txt", "TextTable.sol.txt"]]) {
    const ranges = mini.gen.files.get(file).trim().split("\n").map((l) => l.split(" ").map((h) => parseInt(h, 16)));
    assert.deepEqual(expandRows(decodeRows(t[key].packed)), ranges, key);
    if (key === "text") assert.ok(decodeRows(t.text.packed).every((r) => !r[2]), "the text table has no step rows");
    const body = mini.gen.files.get(sol);
    assert.ok(body.includes(t[key].keccak256), `${sol} carries the keccak256`);
    assert.equal([...body.matchAll(/hex"([0-9a-f]{12})"/g)].map((m) => m[1]).join(""), t[key].packed.slice(2), sol);
  }
});

/** The two tables parsed back out of TopicTables.sol's text. */
function parseTopicTables(sol) {
  const out = {};
  for (const name of ["REFUSED_WORD", "REFUSED_TEXT"]) {
    const lines = sol.split("\n");
    let i = lines.findIndex((l) => l.includes(`bytes internal constant ${name} = `));
    assert.ok(i > 0, name);
    let hex = "";
    for (;; i++) {
      const code = lines[i].replace(/\/\/.*$/, "");
      hex += [...code.matchAll(/hex"([0-9a-f]*)"/g)].map((m) => m[1]).join("");
      if (code.includes(";")) break;
    }
    out[name] = hex;
  }
  return out;
}

test("TopicTables.sol: a complete source whose two tables equal tables.json; ASCII, at most 120 columns", () => {
  for (const g of [mini.gen]) {
    const sol = g.files.get("TopicTables.sol");
    const t = JSON.parse(g.files.get("tables.json"));
    assert.ok(sol.startsWith("// SPDX-License-Identifier: MIT\npragma solidity 0.8.37;\n"));
    assert.match(sol, /\nlibrary TopicTables \{\n/);
    assert.ok(sol.endsWith("}\n"));
    const p = parseTopicTables(sol);
    assert.equal(`0x${p.REFUSED_WORD}`, t.word.packed);
    assert.equal(`0x${p.REFUSED_TEXT}`, t.text.packed);
    assert.ok(sol.includes(t.word.keccak256) && sol.includes(t.text.keccak256));
    for (const m of sol.matchAll(/hex"([0-9a-f]{12})";? \/\/ (.*)$/gm)) {
      assert.equal(/ step 2 /.test(m[2]), (parseInt(m[1].slice(0, 6), 16) & 0x800000) !== 0, `step comment: ${m[0]}`);
    }
    for (const line of sol.split("\n")) {
      assert.ok(line.length <= 120, `over 120 columns: ${line}`);
      assert.ok(/^[\x20-\x7e]*$/.test(line), `not ASCII: ${line}`);
    }
  }
});

// ---- the fold data and the references

test("fold.json: a recursive decomposition, a composition exclusion, Hangul left algorithmic", () => {
  const dec = new Map(miniFold.decomposition);
  assert.deepEqual(dec.get(0x1e08), [0x43, 0x327, 0x301], "recursive");
  assert.deepEqual(dec.get(0x212b), [0x41, 0x30a], "a singleton, recursive");
  assert.equal(dec.has(0x2122), false, "compatibility mappings are not canonical");
  assert.equal(dec.has(0xac00), false, "Hangul: no rows");
  const comp = miniFold.composition.map((r) => r.join(" "));
  assert.ok(comp.includes(`${0x41} ${0x30a} ${0xc5}`));
  assert.ok(!miniFold.composition.some((r) => r[2] === 0x958), "composition exclusion");
  assert.ok(!miniFold.composition.some((r) => r[2] === 0x212b || r[2] === 0x344), "singleton and non-starter excluded");
  assert.deepEqual(miniFold.nfkcCasefold.find((r) => r[0] === 0x2000), [0x2000, 0x200a, [0x20]], "a run with one mapping");
  assert.match(miniFold.notes, /Hangul/);
  assert.deepEqual(miniFold.leftToSdk, [0xb7]);
});

/** NFC and NFD from fold.json against every NormalizationTest row (UAX #15's conformance invariants). */
function checkNormalization(fold, rows) {
  const F = makeFold(fold);
  let bad = 0;
  for (const r of rows) {
    const [c1, c2, c3, c4, c5] = r.cols;
    for (const [x, want] of [[c1, c2], [c2, c2], [c3, c2], [c4, c4], [c5, c4]]) if (!eq(F.nfc(x), want)) bad++;
    for (const [x, want] of [[c1, c3], [c2, c3], [c3, c3], [c4, c5], [c5, c5]]) if (!eq(F.nfd(x), want)) bad++;
  }
  return { F, bad };
}

/** The NFC-check references against NormalizationTest: rows whose scalars the word table all admits. */
function checkNfcRef(nfcJson, rows, wordRefuses) {
  const C = makeNfcCheck(nfcJson);
  const admitted = (c) => (c < 0x80 ? ASCII_OK.has(c) : !wordRefuses(c));
  let used = 0, skipped = 0, exactWrong = 0, simpleWrong = 0;
  for (const r of rows) {
    const [c1, c2, c3] = r.cols;
    if (![...c1, ...c2, ...c3].every(admitted)) {
      skipped++;
      continue;
    }
    used++;
    for (const [x, want] of [[c2, true], [c1, eq(c1, c2)], [c3, eq(c3, c2)]]) {
      if (C.isNfcExact(x) !== want) exactWrong++;
      if (C.isNfcSimple(x) !== want) simpleWrong++;
    }
  }
  return { C, used, skipped, exactWrong, simpleWrong };
}

test("reference NFC from fold.json: ccc reordering, recursion, exclusions, Hangul (mini NormalizationTest)", () => {
  const { F, bad } = checkNormalization(miniFold, mini.d.normTest);
  assert.equal(bad, 0);
  assert.deepEqual(F.nfc([0x1100, 0x1161, 0x11a8]), [0xac01]);
  assert.deepEqual(F.nfd([0xac01]), [0x1100, 0x1161, 0x11a8]);
  assert.deepEqual(F.nfkcCasefold([0x43, 0x301, 0x327]), [0x1e09]);
  for (const v of mini.d.curated) {
    assert.equal(whitespaceStep(String.fromCodePoint(...F.nfkcCasefold(Array.from(v.typed, (x) => x.codePointAt(0))))), v.folded, v.note);
  }
});

test("rule 6 agrees with fold.json (mini)", () => {
  const F = makeFold(miniFold);
  for (let c = 0x80; c <= 0x10ffff; c++) {
    if (mini.d.gc[c] === 0) continue;
    const f = F.nfkcCasefold([c]);
    assert.ok(eq(f, F.foldOf(c)), `toNFKC_Casefold(U+${c.toString(16)}) is its NFKC_CF value`);
    if (!eq(f, [c])) assert.ok(word(c), `U+${c.toString(16)} folds and must be refused`);
  }
});

test("nfc-check.json: the exact reference passes, the two-rule check misses a reordering (mini)", () => {
  const r = checkNfcRef(miniNfc, mini.d.normTest, word);
  assert.equal(r.exactWrong, 0);
  assert.ok(r.used > 0);
  assert.equal(r.C.isNfcSimple([0xe9, 0x323]), true, "the two rules alone accept U+00E9 U+0323");
  assert.equal(r.C.isNfcExact([0xe9, 0x323]), false, "its NFC is U+1EB9 U+0301");
  assert.equal(r.C.isNfcExact([0xe9, 0x316]), true, "U+00E9 U+0316 is NFC although it reorders under NFD");
  assert.equal(r.C.isNfcExact([0x65, 0x301]), false);
  assert.equal(r.C.isNfcExact([0x1100, 0x1161]), false, "L + V composes");
  assert.equal(r.C.isNfcExact([0xac00, 0x11a8]), false, "LV + T composes");
  assert.equal(r.C.isNfcExact([0xac01, 0x11a8]), true, "LVT + T does not");
  assert.equal(r.C.isNfcExact([0x61, 0x301, 0x323]), false, "marks out of order");
});

/** fold.json's nfkcCasefold rows, expanded by the SDK's rule, equal the property file's map for every scalar; the
 *  rows ascend and never overlap; `unassigned` is exactly Cn; `never` is rule 3. */
function checkFoldShape(d, fold) {
  let prevLo = -1;
  const cf = new Map();
  for (const r of fold.nfkcCasefold) {
    assert.ok(r.length === 3 || r.length === 4, JSON.stringify(r));
    const [lo, hi, m, step] = r;
    assert.ok(lo > prevLo && hi >= lo, `ascending: ${JSON.stringify(r)}`);
    prevLo = lo;
    if (r.length === 4) {
      assert.ok(Number.isInteger(step) && step >= 1 && m.length === 1 && (hi - lo) % step === 0, JSON.stringify(r));
      for (let c = lo; c <= hi; c += step) {
        assert.ok(!cf.has(c), `U+${c.toString(16)} twice`);
        cf.set(c, [m[0] + (c - lo)]);
      }
    } else {
      for (let c = lo; c <= hi; c++) {
        assert.ok(!cf.has(c), `U+${c.toString(16)} twice`);
        cf.set(c, m);
      }
    }
  }
  for (let c = 0; c <= 0x10ffff; c++) {
    const want = d.nfkcCf.get(c);
    const got = cf.get(c);
    assert.ok(want === undefined ? got === undefined : got !== undefined && eq(got, want), `NFKC_CF U+${c.toString(16)}`);
  }
  const inR = (rs, c) => rs.some(([a, b]) => a <= c && c <= b);
  const un = new Uint8Array(0x110000);
  for (const [a, b] of fold.unassigned) for (let c = a; c <= b; c++) un[c] = 1;
  for (let c = 0; c <= 0x10ffff; c++) assert.equal(un[c], d.gc[c] === 0 ? 1 : 0, `unassigned U+${c.toString(16)}`);
  assert.deepEqual(Object.keys(fold.never), ["controls", "privateUse", "surrogates", "bidiControls", "invisibles", "tagCharacters"]);
  for (const c of [...BIDI]) assert.ok(inR(fold.never.bidiControls, c));
  for (const c of [...INVISIBLE]) assert.ok(inR(fold.never.invisibles, c));
  for (const c of [...TAGS]) assert.ok(inR(fold.never.tagCharacters, c));
  assert.deepEqual(fold.never.surrogates, [[0xd800, 0xdfff]]);
  return fold.nfkcCasefold;
}

test("fold.json shape (mini): run rows expand to the property map, unassigned, never", () => {
  checkFoldShape(mini.d, miniFold);
});

// ---- inputs, determinism, --check

test("the generator refuses a changed, resized or missing input", () => {
  const dir = tmp();
  try {
    cpSync(MINI, dir, { recursive: true });
    const f = join(dir, "18.0.0", "PropList.txt");
    const body = readFileSync(f, "utf8");
    writeFileSync(f, body.replace("White_Space # x", "White_Space # y"));
    let r = cli("--root", dir, "--out", join(dir, "out"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /sha-256 [0-9a-f]{64}, pinned/);
    writeFileSync(f, body + "\n");
    assert.match(cli("--root", dir, "--out", join(dir, "out")).stderr, /bytes, pinned/);
    unlinkSync(f);
    assert.match(cli("--root", dir, "--out", join(dir, "out")).stderr, /missing input/);
    writeFileSync(f, body);
    writeFileSync(join(dir, "left-to-sdk.json"), readFileSync(join(dir, "left-to-sdk.json"), "utf8").replace("Po", "Pd"));
    assert.match(cli("--root", dir, "--out", join(dir, "out")).stderr, /left-to-sdk\.json: sha-256/);
    assert.match(cli("--root", dir, "--bogus").stderr, /unknown argument/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A copy of the mini fixture with `edit(dir)` applied and SOURCES.json's hashes brought up to date, so that only the
 *  generator's own checks can refuse it. The caller removes it. */
function miniCopy(edit) {
  const dir = tmp();
  cpSync(MINI, dir, { recursive: true });
  edit(join(dir, "18.0.0"));
  const pinPath = join(dir, "18.0.0", "SOURCES.json");
  const j = JSON.parse(readFileSync(pinPath, "utf8"));
  for (const f of j.files) {
    const buf = readFileSync(join(dir, "18.0.0", f.name));
    f.sha256 = sha(buf);
    f.bytes = buf.length;
  }
  writeFileSync(pinPath, JSON.stringify(j, null, 2) + "\n");
  return dir;
}
const replaceIn = (path, from, to) => {
  const body = readFileSync(path, "utf8");
  assert.ok(body.includes(from), `${path} has ${JSON.stringify(from)}`);
  writeFileSync(path, body.replace(from, to));
};

test("the generator stops when NFC_Quick_Check is not what the data derives: No, Maybe", () => {
  const stops = (edit, why) => {
    const dir = miniCopy(edit);
    try {
      const r = cli("--root", dir, "--out", join(dir, "out"));
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, why);
      assert.equal(existsSync(join(dir, "out")), false, "nothing is written");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const norm = (d) => join(d, "DerivedNormalizationProps.txt");
  // No without an exclusion; an exclusion without No (the exclusion itself is derived, so drop the No line)
  stops((d) => replaceIn(norm(d), "0340 ; NFC_QC; N # x\n", "0340 ; NFC_QC; N # x\n0915 ; NFC_QC; N # x\n"), /NFC_Quick_Check=No at U\+0915 differs from Full_Composition_Exclusion/);
  stops((d) => replaceIn(norm(d), "0958 ; NFC_QC; N # x\n", ""), /NFC_Quick_Check=No at U\+0958 differs from Full_Composition_Exclusion/);
  // Maybe on a scalar that joins nothing (U+0300 is the second of no composite in the mini data)
  stops((d) => replaceIn(norm(d), "0301 ; NFC_QC; M # x\n", "0300..0301 ; NFC_QC; M # x\n"), /NFC_Quick_Check=Maybe at U\+0300 differs from its derivation/);
  // a second of a primary composite that is not Maybe; a trailing jamo that is not Maybe
  stops((d) => replaceIn(norm(d), "0323 ; NFC_QC; M # x\n", ""), /NFC_Quick_Check=Maybe at U\+0323 differs/);
  stops((d) => replaceIn(norm(d), "11A8..11C2 ; NFC_QC; M # x\n", "11A8..11C1 ; NFC_QC; M # x\n"), /NFC_Quick_Check=Maybe at U\+11C2 differs/);
});

test("--pin: addresses, dates and the version each file names; a second check of the same files; a changed file", () => {
  const dir = tmp();
  try {
    cpSync(MINI, dir, { recursive: true });
    const data = join(dir, "18.0.0");
    const pinPath = join(data, "SOURCES.json");
    const hashes = JSON.parse(readFileSync(pinPath, "utf8")).files.map((f) => [f.name, f.sha256, f.bytes]);
    unlinkSync(pinPath);
    assert.match(cli("--root", dir, "--pin").stderr, /--pin needs --date <YYYY-MM-DD>/);
    assert.match(cli("--root", dir, "--pin", "--date", "last week").stderr, /--pin needs --date/);
    assert.equal(existsSync(pinPath), false);
    // the first pin: no licence notice beside the files yet
    let j = JSON.parse(pin(dir, "2026-01-02"));
    assert.deepEqual(Object.keys(j), ["unicode", "files"]);
    assert.deepEqual(j.files.map((f) => [f.name, f.sha256, f.bytes]), hashes);
    for (const f of j.files) {
      assert.deepEqual(Object.keys(f), ["name", "url", "retrieved", "sha256", "bytes"]);
      assert.equal(f.url, UCD_BASE + f.name);
      assert.equal(f.retrieved, "2026-01-02");
    }
    assert.equal(UCD_BASE, "https://www.unicode.org/Public/18.0.0/ucd/");
    readInputs(dir);
    // a second download, the same bytes, with the licence notice: dates added, the first date kept
    writeFileSync(join(data, LICENSE_FILE), "a licence notice\n");
    j = JSON.parse(pin(dir, "2026-01-05"));
    assert.deepEqual(Object.keys(j), ["unicode", "license", "files"]);
    assert.deepEqual(j.license, { name: LICENSE_FILE, url: LICENSE_URL, retrieved: "2026-01-05", sha256: sha("a licence notice\n"), bytes: 17 });
    for (const f of j.files) assert.deepEqual([f.retrieved, f.checkedAgain], ["2026-01-02", ["2026-01-05"]]);
    j = JSON.parse(pin(dir, "2026-01-09"));
    for (const f of [...j.files, j.license]) assert.deepEqual(f.checkedAgain.at(-1), "2026-01-09");
    assert.deepEqual(j.files[0].checkedAgain, ["2026-01-05", "2026-01-09"]);
    assert.equal(j.license.retrieved, "2026-01-05");
    readInputs(dir);
    // the generator wants the recorded licence notice beside the files, unchanged
    writeFileSync(join(data, LICENSE_FILE), "another notice\n");
    assert.throws(() => readInputs(dir), /LICENSE-UNICODE\.txt: differs from the copy SOURCES\.json records/);
    assert.throws(() => pin(dir, "2026-01-10"), /LICENSE-UNICODE\.txt: sha-256 .* not the file that was pinned/);
    unlinkSync(join(data, LICENSE_FILE));
    assert.throws(() => readInputs(dir), /missing .*LICENSE-UNICODE\.txt: Unicode's licence notice must stay beside its data files/);
    assert.throws(() => pin(dir, "2026-01-10"), /missing .*LICENSE-UNICODE\.txt, which SOURCES\.json records/);
    writeFileSync(join(data, LICENSE_FILE), "a licence notice\n");
    // a file that changed since the pin is refused, and the record stays as it was
    const before = readFileSync(pinPath, "utf8");
    replaceIn(join(data, "PropList.txt"), "White_Space # x", "White_Space # y");
    assert.throws(() => pin(dir, "2026-01-10"), /PropList\.txt: sha-256 [0-9a-f]{64} \(\d+ bytes\), recorded [0-9a-f]{64} .* not the file that was pinned/);
    assert.equal(readFileSync(pinPath, "utf8"), before);
    replaceIn(join(data, "PropList.txt"), "White_Space # y", "White_Space # x");
    // the version each file names: a first line, and emoji-data.txt's `# Version:` line; UnicodeData.txt names none
    unlinkSync(pinPath);
    replaceIn(join(data, "NormalizationTest.txt"), "# NormalizationTest-18.0.0.txt", "# NormalizationTest-17.0.0.txt");
    assert.throws(() => pin(dir, "2026-01-10"), /NormalizationTest\.txt: first line is not "# NormalizationTest-18\.0\.0\.txt"/);
    replaceIn(join(data, "NormalizationTest.txt"), "# NormalizationTest-17.0.0.txt", "# NormalizationTest-18.0.0.txt");
    replaceIn(join(data, "emoji", "emoji-data.txt"), "# Version: 18.0.0", "# Version: 17.0.0");
    assert.throws(() => pin(dir, "2026-01-10"), /emoji-data\.txt: its header has no line "# Version: 18\.0\.0"/);
    replaceIn(join(data, "emoji", "emoji-data.txt"), "# Version: 17.0.0\n", "");
    assert.throws(() => pin(dir, "2026-01-10"), /emoji-data\.txt: its header has no line/);
    replaceIn(join(data, "emoji", "emoji-data.txt"), "# emoji-data.txt\n", "# emoji-data.txt\n# Version: 18.0.0\n");
    unlinkSync(join(data, "CompositionExclusions.txt"));
    assert.throws(() => pin(dir, "2026-01-10"), /missing .*CompositionExclusions\.txt: place every file before pinning/);
    assert.equal(existsSync(pinPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two runs are byte-identical; --check passes on them and fails on a change", () => {
  const dir = tmp();
  try {
    const a = join(dir, "a"), b = join(dir, "b");
    assert.equal(cli("--root", MINI, "--out", a).status, 0);
    assert.equal(cli("--root", MINI, "--out", b).status, 0);
    for (const name of mini.gen.files.keys()) assert.equal(readFileSync(join(a, name), "utf8"), readFileSync(join(b, name), "utf8"), name);
    assert.equal(cli("--root", MINI, "--out", a, "--check").status, 0);
    writeFileSync(join(a, "chain-table.txt"), "0080 0080\n");
    const r = cli("--root", MINI, "--out", a, "--check");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /chain-table\.txt: differs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the real Unicode 18.0.0 files

const SDK = {
  "chain-table.txt": "4929dd0157b07663ebd5a4aa58335d0b216cb86a537f369e03f1f45a7099ca58",
  "chain-table-without-fold.txt": "baaf454b7f2b7190232d562089eedde4450f7a2b0eab93de40f085b7ecc5d93c",
  "chain-table-refuse-unassigned.txt": "4f9b1c45ff79ce08ce1770015b70f9beec26e0d5bb514faccab696bcbe560db1",
  "table-vectors.txt": "630ba266aad685998f230736aab9a313c5074fbb0404221a75a01f84debb0fbe",
};
const pinned = existsSync(join(REAL, "18.0.0", "SOURCES.json"));
const skip = !pinned && process.env.EFS_UNICODE_REAL_DATA === "skip"
  ? "EFS_UNICODE_REAL_DATA=skip and tools/unicode/18.0.0/SOURCES.json is absent (tools/unicode/README.md)"
  : false;

test("the pinned Unicode files are present, or their absence is declared", () => {
  assert.ok(pinned || process.env.EFS_UNICODE_REAL_DATA === "skip", "tools/unicode/18.0.0/SOURCES.json is absent, so the tables are unchecked here; set EFS_UNICODE_REAL_DATA=skip only to work without the Unicode files on purpose");
});

test("real data: SOURCES.json says where each file came from and when; Unicode's licence notice is beside the files", { skip }, () => {
  const data = join(REAL, "18.0.0");
  const j = JSON.parse(readFileSync(join(data, "SOURCES.json"), "utf8"));
  assert.deepEqual(Object.keys(j), ["unicode", "license", "files"]);
  assert.deepEqual(j.files.map((f) => f.name), UCD_FILES);
  for (const f of j.files) {
    assert.deepEqual(Object.keys(f), ["name", "url", "retrieved", "sha256", "bytes", "checkedAgain"]);
    assert.equal(f.url, `https://www.unicode.org/Public/18.0.0/ucd/${f.name}`);
    assert.match(f.retrieved, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(f.checkedAgain.length >= 1 && f.checkedAgain.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x) && x >= f.retrieved));
    assert.equal(sha(readFileSync(join(data, f.name))), f.sha256, f.name);
  }
  assert.equal(j.license.name, "LICENSE-UNICODE.txt");
  assert.equal(j.license.url, "https://www.unicode.org/license.txt");
  assert.match(j.license.retrieved, /^\d{4}-\d{2}-\d{2}$/);
  const notice = readFileSync(join(data, j.license.name));
  assert.equal(sha(notice), j.license.sha256);
  assert.equal(notice.length, j.license.bytes);
  assert.ok(notice.toString("utf8").startsWith("UNICODE LICENSE V3\n"));
  assert.match(notice.toString("utf8"), /Permission is hereby granted, free of charge, to any person obtaining a\ncopy of data files/);
});

test("real data: the SDK's three tables and table-vectors.txt, byte for byte; committed outputs are current", { skip }, () => {
  const real = run(REAL);
  const out = (name) => (name === "chain-table-refuse-unassigned.txt" ? tableText(real.gen.tableRefuseUnassigned) : real.gen.files.get(name));
  for (const [name, want] of Object.entries(SDK)) assert.equal(sha(out(name)), want, name);
  assert.equal(real.gen.files.has("chain-table-refuse-unassigned.txt"), false, "option (ii) is ruled out: not emitted");
  const p = parseTopicTables(real.gen.files.get("TopicTables.sol"));
  const t = JSON.parse(real.gen.files.get("tables.json"));
  const rows = checkWordRows(real.gen, t);
  assert.equal(t.word.ranges, 1183);
  assert.equal(rows.length, 674);
  assert.equal(t.word.bytes, 4044);
  assert.equal(`0x${p.REFUSED_WORD}`, t.word.packed);
  assert.equal(`0x${p.REFUSED_TEXT}`, t.text.packed);
  const r = cli("--check");
  assert.equal(r.status, 0, "tools/unicode/out/ matches a fresh run");
  assert.match(r.stdout, /src\/profiles\/TopicTables\.sol: (absent, skipped|matches)/);
});

test("real data: reference NFC passes every NormalizationTest row; Part 1 invariance; rule 6 and the curated folds agree", { skip }, () => {
  const real = run(REAL);
  const fold = JSON.parse(real.gen.files.get("fold.json"));
  const rows = checkFoldShape(real.d, fold);
  assert.ok(rows.some((r) => r.length === 4 && r[3] === 2), "step-2 runs are used");
  assert.ok(rows.some((r) => r.length === 4 && r[3] === 1), "step-1 runs are used");
  const { F, bad } = checkNormalization(fold, real.d.normTest);
  assert.equal(bad, 0);
  const part1 = new Set(real.d.normTest.filter((r) => r.part === 1).map((r) => r.cols[0][0]));
  for (let c = 0; c <= 0x10ffff; c++) {
    if ((c >= 0xd800 && c <= 0xdfff) || part1.has(c)) continue;
    assert.ok(eq(F.nfc([c]), [c]), `U+${c.toString(16)} is not in Part 1, so NFC leaves it`);
  }
  for (let c = 0x80; c <= 0x10ffff; c++) {
    if (real.d.gc[c] === 0) continue;
    const f = F.nfkcCasefold([c]);
    assert.ok(eq(f, F.foldOf(c)), `U+${c.toString(16)}`);
    if (!eq(f, [c])) assert.ok(real.gen.word(c), `U+${c.toString(16)} folds but the word table admits it`);
  }
  assert.deepEqual(F.nfkcCasefold([0x1fb3, 0x301]), [0x3b1, 0x3af], "map as typed, then NFC (UAX #44)");
  assert.deepEqual(F.nfc(F.nfd([0x1fb3, 0x301]).flatMap(F.foldOf)), [0x3ac, 0x3b9], "the NFD-first order differs");
  for (const v of real.d.curated) {
    assert.equal(whitespaceStep(String.fromCodePoint(...F.nfkcCasefold(Array.from(v.typed, (x) => x.codePointAt(0))))), v.folded, v.note);
  }
  // cross-check only: the JS engine's Unicode version is not the pin, so differences warn and never fail
  let differ = 0;
  for (const r of real.d.normTest) {
    const s = String.fromCodePoint(...r.cols[0]);
    if (s.normalize("NFC") !== String.fromCodePoint(...r.cols[1])) differ++;
  }
  if (differ) process.emitWarning(`String.prototype.normalize differs from NormalizationTest 18.0.0 on ${differ} rows (engine Unicode ${process.versions.unicode})`);
});

test("real data: the exact NFC-check reference passes NormalizationTest; every NFC_QC=No is refused by rule 6", { skip }, () => {
  const real = run(REAL);
  const j = JSON.parse(real.gen.files.get("nfc-check.json"));
  assert.deepEqual(j.nfcQcNoAdmitted, []);
  assert.deepEqual(j.nfcQcNoNotRefusedByRule6, []);
  const r = checkNfcRef(j, real.d.normTest, real.gen.word);
  assert.equal(r.exactWrong, 0);
  assert.equal(r.used + r.skipped, real.d.normTest.length);
  assert.equal(r.used, 14006);
  assert.equal(r.simpleWrong, 49, "the two-rule check alone is not exact");
});
