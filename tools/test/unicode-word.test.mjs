// SPDX-License-Identifier: MIT
// Joiners, flags and emoji in a word (docs/design/emoji-ids.md): the chain's JS twin (tools/unicode/word-chain.mjs,
// over the packed tables), the reference fold (tools/unicode/word-fold.mjs, over fold.json's plain data), the two
// context tables and emoji-vectors.json. The acceptance list of section 6 is here item by item, each stated in code
// points by hand; then the two implementations are held to each other, and the fold's two promises (it is
// idempotent, and the chain admits what it gives unless the length, an ASCII rule or a shape rule refuses it) are
// searched over every vector and 200,000 seeded random strings each: half drawn scalar by scalar from a pool built
// to hurt (tools/unicode/emoji.mjs, hurtPool), half built from the shapes the rules admit and then damaged in one
// place (randomShaped). Then what the fold removes (a bidi control, an invisible character, a tag character
// outside a flag: every code point of those groups in fixed contexts, and a seeded search), and the display rule
// of section 2.4 (tools/unicode/word-show.mjs).
//
// These tests need the pinned Unicode files (tools/unicode/18.0.0/). When they are absent the tests FAIL, as in
// tools/test/unicode-tables.test.mjs; only EFS_UNICODE_REAL_DATA=skip skips them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../unicode-tables.mjs";
import { BIDI, CURATED_OVERRIDES, EMOJI_KEPT_18, EMOJI_KEPT_BY_CATEGORY_18, INVISIBLE, NEVER_ACTION, TAGS, curatedNow } from "../unicode/derive.mjs";
import { CAPITAL_FLAG, EMOJI_VECTORS_MAX_BYTES, EMOJI_VECTORS_SEED, emojiVectors, flag, hurtPool, randomHurt, randomShaped, viramasOf } from "../unicode/emoji.mjs";
import { keccak256 } from "../keccak.mjs";
import { mulberry32, utf8Hex } from "../unicode/ranges.mjs";
import { BLACK_FLAG, TAG_END, WORD_ASCII, ZWJ, ZWNJ, isFlagTag, makeChainWord, needsContext } from "../unicode/word-chain.mjs";
import { NEVER_RULE, makeWordFold } from "../unicode/word-fold.mjs";
import { makeWordShow } from "../unicode/word-show.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const TOOL = join(here, "..", "unicode-tables.mjs");
const MINI = join(here, "fixtures", "unicode-mini");
const REAL = join(here, "..", "unicode");
const pinned = existsSync(join(REAL, "18.0.0", "SOURCES.json"));
const skip = !pinned && process.env.EFS_UNICODE_REAL_DATA === "skip"
  ? "EFS_UNICODE_REAL_DATA=skip and tools/unicode/18.0.0/SOURCES.json is absent (tools/unicode/README.md)"
  : false;

test("the pinned Unicode files are present, or their absence is declared", () => {
  assert.ok(pinned || process.env.EFS_UNICODE_REAL_DATA === "skip", "tools/unicode/18.0.0/SOURCES.json is absent, so the word rule is unchecked here; set EFS_UNICODE_REAL_DATA=skip only to work without the Unicode files on purpose");
});

const real = pinned ? run(REAL) : null;
const gen = real?.gen;
const d = real?.d;
/** The twin and the fold, built here from the generator's two documents and from nothing else. */
const tables = pinned ? JSON.parse(gen.files.get("tables.json")) : null;
const foldData = pinned ? JSON.parse(gen.files.get("fold.json")) : null;
const chain = pinned ? makeChainWord(tables) : null;
const F = pinned ? makeWordFold(foldData) : null;
const S = pinned ? makeWordShow(foldData) : null;
const V = pinned ? JSON.parse(gen.files.get("emoji-vectors.json")) : null;
const sets = pinned ? Object.fromEntries(["admitted", "refused15", "refused7", "mixed15", "mixed7", "foldRefuses"].map((k) => [k, new Set(V[k])])) : null;
const folds = pinned ? new Map(V.folds) : null;

const hex = (cps) => `0x${utf8Hex(cps)}`;
const U = (cps) => cps.map((c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
const scalarsOf = (h) => Array.from(Buffer.from(h.slice(2), "hex").toString("utf8"), (ch) => ch.codePointAt(0));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
/** Whether 0x hex is well-formed UTF-8 (it decodes and encodes back to the same bytes). */
const wellFormed = (h) => Buffer.from(Buffer.from(h.slice(2), "hex").toString("utf8"), "utf8").toString("hex") === h.slice(2);
const code = (cps) => chain.wordRefusal(hex(cps));
const tags = (s) => Array.from(s, (ch) => 0xe0000 + ch.charCodeAt(0));

/** A stored word the chain admits, and that the vector file lists as admitted. */
function admitted(cps, what) {
  assert.equal(code(cps), 0, `${what}: ${U(cps)} is admitted`);
  assert.ok(sets.admitted.has(hex(cps)), `${what}: ${U(cps)} is in admitted`);
  const r = F.fold(cps);
  assert.ok(r.ok && same(r.word, cps), `${what}: ${U(cps)} is its own fold`);
}
/** A stored word the chain refuses with `want` (15 or 7), listed under refused<want>. */
function refused(cps, want, what) {
  assert.equal(code(cps), want, `${what}: ${U(cps)}`);
  assert.ok(sets[`refused${want}`].has(hex(cps)), `${what}: ${U(cps)} is in refused${want}`);
}
/** A typed word and its fold, listed under folds; the folded form is admitted. */
function foldsTo(typed, want, what) {
  const r = F.fold(typed);
  assert.ok(r.ok, `${what}: the fold takes ${U(typed)}`);
  assert.deepEqual(r.word, want, `${what}: fold of ${U(typed)}`);
  assert.equal(folds.get(hex(typed)), hex(want), `${what}: ${U(typed)} is in folds`);
  assert.equal(code(want), 0, `${what}: the fold ${U(want)} is admitted`);
}
/** A typed word the fold gives no word for, and the rule it answers; listed under foldRefuses. */
function foldRefuses(typed, rule, what) {
  const r = F.fold(typed);
  assert.ok(!r.ok, `${what}: the fold refuses ${U(typed)}`);
  assert.equal(r.rule, rule, what);
  assert.ok(sets.foldRefuses.has(hex(typed)), `${what}: ${U(typed)} is in foldRefuses`);
}
const different = (a, b, what) => assert.notEqual(hex(a), hex(b), what);

const MAN = 0x1f468, WOMAN = 0x1f469, GIRL = 0x1f467, FACE = 0x1f600, HEART = 0x2764, WHITE_FLAG = 0x1f3f3, RAINBOW = 0x1f308;
const VS16 = 0xfe0f, KEYCAP = 0x20e3;
const ENGLAND = [0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f];
const SCOTLAND = [0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f];
const WALES = [0x1f3f4, 0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073, 0xe007f];
const CALIFORNIA = [0x1f3f4, 0xe0075, 0xe0073, 0xe0063, 0xe0061, 0xe007f];
const PERSIAN = [0x645, 0x6cc, 0x200c, 0x62e, 0x648, 0x627, 0x647, 0x645];
const FAMILY = [MAN, ZWJ, WOMAN, ZWJ, GIRL];
const FAMILY_TONES = [0x1f468, 0x1f3fb, 0x200d, 0x1f469, 0x1f3fd, 0x200d, 0x1f467, 0x1f3ff];

// ---- the tables

/** A `bytes internal constant NAME = hex"..." hex"..." ...;` of a generated source, as one hex string. */
function constantOf(sol, name) {
  const lines = sol.split("\n");
  let i = lines.findIndex((l) => l.includes(`bytes internal constant ${name} = `));
  assert.ok(i > 0, name);
  let out = "";
  for (;; i++) {
    const text = lines[i].replace(/\/\/.*$/, "");
    out += [...text.matchAll(/hex"([0-9a-f]*)"/g)].map((m) => m[1]).join("");
    if (text.includes(";")) break;
  }
  return out;
}

test("TopicContextTables.sol: the two tables equal tables.json and the stand-in's bytes; sorted, merged, ASCII, at most 120 columns", { skip }, () => {
  const sol = gen.files.get("TopicContextTables.sol");
  const c = tables.context;
  assert.ok(sol.startsWith("// SPDX-License-Identifier: MIT\npragma solidity 0.8.37;\n"));
  assert.match(sol, /\/\/\/ @notice GENERATED by tools\/unicode-tables\.mjs from Unicode 18\.0\.0/);
  assert.match(sol, /\nlibrary TopicContextTables \{\n/);
  assert.equal(`0x${constantOf(sol, "PICTOGRAPH")}`, c.pictograph.packed);
  assert.equal(`0x${constantOf(sol, "JOINING")}`, c.joining.packed);
  assert.match(sol, /uint256 internal constant PICTOGRAPH_BYTES = 936;/);
  assert.match(sol, /uint256 internal constant JOINING_BYTES = 3696;/);
  for (const line of sol.split("\n")) {
    assert.ok(line.length <= 120, `over 120 columns: ${line}`);
    assert.ok(/^[\x20-\x7e]*$/.test(line), `not ASCII: ${line}`);
  }
  // the figures of the hand-made table this file replaced (docs/design/emoji-ids.md section 4)
  assert.deepEqual([c.pictograph.count, c.pictograph.bytes, c.pictograph.keccak256], [156, 936, "0x9af73f3e24e6de0ddad1ba711676c066f894898e13d2ecad74719400465cd24a"]);
  assert.deepEqual([c.joining.count, c.joining.bytes, c.joining.keccak256], [528, 3696, "0x2229aa727d7ee8aa5e3bab5105fdfe089e81473a56bec46c6c2a608624183001"]);
  assert.deepEqual(c.code, { bytes: 4633, keccak256: "0x3818fda8f200a8594d9c62287ffa1ae39b8095568aa90c324c57a536d9165009" });
  const P = Buffer.from(c.pictograph.packed.slice(2), "hex"), J = Buffer.from(c.joining.packed.slice(2), "hex");
  assert.equal(keccak256(P), c.pictograph.keccak256);
  assert.equal(keccak256(J), c.joining.keccak256);
  assert.equal(keccak256(Buffer.concat([Buffer.from([0]), P, J])), c.code.keccak256, "the code is 0x00, PICTOGRAPH, JOINING");
  for (const k of ["pictograph", "joining"]) for (const h of [c[k].keccak256, String(c[k].count), String(c[k].bytes)]) assert.ok(sol.includes(h), `the header states ${h}`);
  assert.ok(sol.includes(c.code.keccak256));
  // rows: sorted, disjoint, adjacent ranges (of one class) merged; and each table is the property, scalar by scalar
  const pict = new Uint8Array(0x110000), join_ = new Uint8Array(0x110000);
  let prev = [-2, -2, 0];
  for (let i = 0; i < P.length; i += 6) {
    const lo = P.readUIntBE(i, 3), hi = P.readUIntBE(i + 3, 3);
    assert.ok(lo > prev[1] + 1 && hi >= lo, `PICTOGRAPH row at U+${lo.toString(16)}`);
    prev = [lo, hi, 0];
    pict.fill(1, lo, hi + 1);
  }
  prev = [-2, -2, 0];
  for (let i = 0; i < J.length; i += 7) {
    const lo = J.readUIntBE(i, 3), hi = J.readUIntBE(i + 3, 3), k = J[i + 6];
    assert.ok(k >= 1 && k <= 4 && hi >= lo && (lo > prev[1] + 1 || (lo === prev[1] + 1 && k !== prev[2])), `JOINING row at U+${lo.toString(16)}`);
    prev = [lo, hi, k];
    join_.fill(k, lo, hi + 1);
  }
  for (let ch = 0; ch <= 0x10ffff; ch++) {
    if (pict[ch] !== d.extPict[ch]) assert.fail(`PICTOGRAPH at U+${ch.toString(16)}`);
    const k = d.joiningType[ch] >= 1 && d.joiningType[ch] <= 4 ? d.joiningType[ch] : 0; // 5 is Join_Causing: no row
    if (join_[ch] !== k || chain.joiningOf(ch) !== k || chain.isPictograph(ch) !== (pict[ch] === 1)) assert.fail(`JOINING or the twin's reading at U+${ch.toString(16)}`);
  }
});

test("what the context rule relies on: 69 viramas in the NFC table, the joiners in no JOINING row, skin tones and regional indicators not pictographs", { skip }, () => {
  const viramas = viramasOf(d);
  assert.equal(viramas.length, 69);
  for (const c of viramas) {
    assert.equal(chain.cccOf(c), 9, `U+${c.toString(16)} reads as class 9 from NfcTables.PROPS`);
    assert.equal(gen.word(c), false, `the virama U+${c.toString(16)} is admitted`);
  }
  assert.ok(viramas.includes(0x94d) && viramas.includes(0xd4d) && viramas.includes(0x1039));
  for (const c of [ZWNJ, ZWJ]) {
    assert.equal(chain.joiningOf(c), 0, "a joiner is in no JOINING row");
    assert.equal(gen.word(c), true, "a joiner stays a row of the word table");
  }
  for (let c = 0xe0000; c <= 0xe007f; c++) assert.equal(gen.word(c), true, `the tag character U+${c.toString(16)} stays a row of the word table`);
  for (const c of [0xfe0e, 0xfe0f]) assert.equal(gen.word(c), true, "a variation selector stays a row of the word table");
  for (let c = 0x1f3fb; c <= 0x1f3ff; c++) assert.equal(chain.isPictograph(c), false, "a skin tone is not a pictograph");
  for (let c = 0x1f1e6; c <= 0x1f1ff; c++) assert.equal(chain.isPictograph(c), false, "a regional indicator is not a pictograph");
  assert.equal(chain.isPictograph(BLACK_FLAG), true);
  // every element of every RGI zwj sequence starts with a pictograph, and what follows it is a skin tone, U+FE0F
  // or a flag's tag characters: nothing rule R1 would not pass
  for (const s of d.zwjSequences) {
    const elements = [[]];
    for (const c of s.cps) (c === ZWJ ? elements.push([]) : elements.at(-1).push(c));
    for (const e of elements) {
      assert.ok(chain.isPictograph(e[0]), `${U(s.cps)}: an element starts with U+${e[0].toString(16)}`);
      assert.ok(e.slice(1).every((c) => (c >= 0x1f3fb && c <= 0x1f3ff) || c === VS16 || isFlagTag(c) || c === TAG_END), U(s.cps));
    }
  }
  const facts = gen.files.get("emoji-facts.txt");
  assert.match(facts, /^Viramas \(canonical combining class 9\): 69 scalars\./m);
  assert.match(facts, /^ {2}U\+094D DEVANAGARI SIGN VIRAMA$/m);
  assert.match(facts, /^Kept emoji: 31 scalars\./m);
  assert.match(facts, /^ {2}U\+2122 TRADE MARK SIGN \(rule 6; NFKC_Casefold: U\+0074 U\+006D\)$/m);
  assert.match(facts, /^ {2}U\+203C DOUBLE EXCLAMATION MARK \(rules 5 and 6; NFKC_Casefold: U\+0021 U\+0021\)$/m);
  assert.match(facts, /^ {2}U\+2194 LEFT RIGHT ARROW \(rule 5, Sm\)$/m);
  assert.match(facts, /^ {2}U\+3030 WAVY DASH \(rule 5, Pd\)$/m);
  assert.match(facts, /^Emoji the word table refuses \(Emoji=Yes above U\+007F\): none \(checked\)\.$/m);
});

test("the two data facts of section 4: 34 unassigned ranges are pictographs; 6 unassigned ranges are default-ignorable and refused", { skip }, () => {
  const runs = (pred) => {
    const out = [];
    for (let c = 0; c <= 0x10ffff; c++) if (pred(c)) (out.length && out.at(-1)[1] === c - 1 ? (out.at(-1)[1] = c) : out.push([c, c]));
    return out;
  };
  const count = (rs) => rs.reduce((n, [a, b]) => n + b - a + 1, 0);
  const pict = runs((c) => d.extPict[c] === 1 && d.gc[c] === 0);
  assert.equal(pict.length, 34);
  assert.equal(count(pict), 1426);
  assert.deepEqual(pict.at(-1), [0x1fc00, 0x1fffd]);
  assert.deepEqual(pict[0], [0x1f02c, 0x1f02f]);
  for (const [a, b] of pict) for (let c = a; c <= b; c++) assert.ok(!gen.word(c) && chain.isPictograph(c), `U+${c.toString(16)} is admitted and joins as a pictograph`);
  assert.equal(code([FACE, ZWJ, 0x1fc00]), 0, "a pictograph joined to a reserved code point of the emoji blocks is a word today");
  const di = runs((c) => d.di[c] === 1 && d.gc[c] === 0);
  assert.deepEqual(di, [[0x2065, 0x2065], [0xfff0, 0xfff8], [0xe0000, 0xe0000], [0xe0002, 0xe001f], [0xe0080, 0xe00ff], [0xe01f0, 0xe0fff]]);
  assert.equal(count(di), 3769);
  for (const [a, b] of di) {
    for (let c = a; c <= b; c++) {
      assert.deepEqual(d.nfkcCf.get(c), [], `NFKC_Casefold deletes U+${c.toString(16)}`);
      assert.ok(gen.word(c), `the word table refuses U+${c.toString(16)}`);
    }
  }
  // so a typed word holding one loses it in the fold, and a stored word holding one is refused: no word differs
  // from its own fold by one
  assert.deepEqual(F.fold([0x61, 0x2065, 0x62]), { ok: true, word: [0x61, 0x62] });
  assert.equal(code([0x61, 0x2065, 0x62]), 7);
  const facts = gen.files.get("emoji-facts.txt");
  assert.match(facts, /Of them 1426 are unassigned\n\(General_Category Cn\), in 34 ranges\./);
  assert.match(facts, /^ {2}U\+1FC00\.\.U\+1FFFD \(1022\)$/m);
  assert.match(facts, /Default_Ignorable_Code_Point: 3769 in 6 ranges\./);
});

// ---- the word table and the kept emoji

test("every emoji above U+007F is a word character; the 31 kept emoji are admitted by the chain and kept by the fold", { skip }, () => {
  assert.deepEqual(foldData.emojiKept, EMOJI_KEPT_18);
  assert.equal(foldData.emojiKept.length, 31);
  for (const c of foldData.emojiKept) {
    admitted([c], "a kept emoji");
    foldsTo([c, VS16], [c], "a kept emoji with U+FE0F");
  }
  // the rule is the property, computed from the pinned emoji-data.txt: no scalar above U+007F with Emoji=Yes is a
  // row of the word table, and the chain admits each as a word of one scalar
  let emoji = 0;
  for (let c = 0x80; c <= 0x10ffff; c++) {
    if (d.emoji[c] !== 1) continue;
    emoji++;
    if (gen.word(c)) assert.fail(`U+${c.toString(16)} has Emoji=Yes and is a row of the word table`);
    if (code([c]) !== 0) assert.fail(`U+${c.toString(16)} has Emoji=Yes and the chain refuses it`);
    if (!same(F.fold([c]).word, [c])) assert.fail(`U+${c.toString(16)} has Emoji=Yes and the fold changes it`);
  }
  assert.ok(emoji > 1000, `${emoji} emoji`);
  // the three the note names: without the exception they become text
  assert.deepEqual(F.mapped(0x2122), [0x74, 0x6d], "NFKC_Casefold itself is unchanged: fold.json keeps Unicode's mapping");
  assert.deepEqual(F.fold([0x2122]).word, [0x2122], "the trade mark sign does not become tm");
  assert.deepEqual(F.fold([0x61, 0x2122]).word, [0x61, 0x2122]);
  assert.deepEqual(F.fold([0x2139]).word, [0x2139], "the information sign does not become i");
  assert.deepEqual(F.fold([0x1f202]).word, [0x1f202], "a squared katakana does not become plain katakana");
  // not an emoji: folded as before
  assert.deepEqual(F.fold([0x2120]).word, [0x73, 0x6d], "the service mark is not an emoji: it folds to sm");
  assert.equal(code([0x2120]), 7);
  // not an emoji, and its general category is a math symbol: refused as before
  assert.equal(d.emoji[0x2190], 0);
  assert.equal(code([0x2190]), 7, "the leftwards arrow is not an emoji");
});

test("the nine emoji whose general category is punctuation or a math symbol are word characters, alone and joined", { skip }, () => {
  assert.deepEqual(EMOJI_KEPT_BY_CATEGORY_18, [0x2194, 0x25fb, 0x25fc, 0x25fd, 0x25fe, 0x2934, 0x2935, 0x3030, 0x303d]);
  for (const c of EMOJI_KEPT_BY_CATEGORY_18) {
    assert.ok(foldData.emojiKept.includes(c));
    assert.deepEqual(F.mapped(c), [c], "NFKC_Casefold does not change it: only rule 5 refused it");
    admitted([c], `U+${c.toString(16)} alone`);
    assert.ok(sets.admitted.has(hex([c])), `U+${c.toString(16)} is in admitted`);
    assert.equal(folds.get(hex([c, VS16])), hex([c]), `U+${c.toString(16)} with U+FE0F is in folds`);
  }
  // the one RGI zwj sequence among them: head shaking horizontally
  admitted([0x1f642, ZWJ, 0x2194], "head shaking horizontally");
  foldsTo([0x1f642, ZWJ, 0x2194, VS16], [0x1f642, ZWJ, 0x2194], "head shaking horizontally, typed");
  assert.ok(sets.admitted.has(hex([0x1f642, ZWJ, 0x2194])));
  assert.equal(folds.get(hex([0x1f642, ZWJ, 0x2194, VS16])), hex([0x1f642, ZWJ, 0x2194]));
  // the arrow is a pictograph, so it joins on either side; between letters it is a plain word character
  admitted([0x2194, ZWJ, 0x1f642], "the arrow joined to a face");
  admitted([0x61, 0x2194, 0x62], "the arrow between two letters");
  // U+2194 with the overlay U+0338 is the one composition a kept emoji is half of: no word holds the overlay
  assert.equal(code([0x2194, 0x338]), 7, "the overlay is a scalar of the word table");
  assert.equal(code([0x21ae]), 7, "the composite is a math symbol and not an emoji");
  assert.deepEqual(F.fold([0x2194, 0x338]), { ok: false, rule: "refused-character", at: 0, char: 0x21ae, word: [0x21ae] });
  assert.equal("symbolsRefused" in V, false, "no sequence of the emoji files is listed apart but the two keycaps");
});

// ---- the acceptance list (docs/design/emoji-ids.md section 6), item by item

test("acceptance: 3,970 of the 3,972 RGI sequences are words; the two that are not are keycap # and keycap *", { skip }, () => {
  const rgi = [...d.sequences, ...d.zwjSequences];
  assert.equal(d.sequences.length, 2358);
  assert.equal(d.zwjSequences.length, 1614);
  let ok = 0;
  const keycaps = [];
  for (const s of rgi) {
    const r = F.fold(s.cps);
    const c = r.ok ? code(r.word) : null;
    if (r.ok && c === 0) {
      ok++;
      assert.equal(folds.get(hex(s.cps)), hex(r.word), `${U(s.cps)} is in folds`);
      assert.ok(sets.admitted.has(hex(r.word)), `the fold of ${U(s.cps)} is in admitted`);
    } else if (r.ok && c === 3) keycaps.push(s.cps);
    else assert.fail(`${U(s.cps)} is not a word: ${JSON.stringify(r)}, code ${c}`);
  }
  assert.equal(rgi.length, 3972);
  assert.deepEqual(keycaps, [[0x23, VS16, KEYCAP], [0x2a, VS16, KEYCAP]]);
  assert.deepEqual(V.keycapsRefused.words, [hex([0x23, KEYCAP]), hex([0x2a, KEYCAP])]);
  assert.equal(V.keycapsRefused.code, 3);
  assert.equal(code([0x23, KEYCAP]), 3);
  assert.equal(ok, 3970);
  // every line of emoji-test.txt as well: 5,244 typed forms, the RGI sequences among them
  assert.equal(d.emojiTest.length, 5244);
  for (const s of d.emojiTest) {
    const r = F.fold(s.cps);
    if (r.ok && code(r.word) === 0) assert.equal(folds.get(hex(s.cps)), hex(r.word), U(s.cps));
    else assert.ok(V.keycapsRefused.typed.some((p) => p[0] === hex(s.cps)), U(s.cps));
  }
});

test("acceptance: no two different RGI sequences fold to one word; typed forms that do differ only by U+FE0F", { skip }, () => {
  const word = (cps) => {
    const r = F.fold(cps);
    return hex(r.word);
  };
  const bare = (cps) => cps.filter((c) => c !== VS16).join(" ");
  const seen = new Map();
  for (const s of [...d.sequences, ...d.zwjSequences]) {
    const w = word(s.cps);
    assert.ok(!seen.has(w), `${U(s.cps)} and ${seen.has(w) ? U(seen.get(w)) : ""} fold to one word`);
    seen.set(w, s.cps);
  }
  assert.equal(seen.size, 3972, "3,972 RGI sequences, 3,972 words: no pair merges");
  const groups = new Map();
  for (const s of d.emojiTest) {
    const w = word(s.cps);
    if (!groups.has(w)) groups.set(w, []);
    groups.get(w).push(s.cps);
  }
  let pairs = 0, merged = 0;
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    merged++;
    pairs += (g.length * (g.length - 1)) / 2;
    for (const cps of g) assert.equal(bare(cps), bare(g[0]), `${U(cps)} and ${U(g[0])} differ by more than U+FE0F`);
  }
  assert.deepEqual([merged, pairs], [1180, 1410], "the unqualified and minimally-qualified forms of emoji-test.txt");
});

test("acceptance: England, Scotland and Wales are three words, each different from the bare black flag", { skip }, () => {
  for (const [f, name] of [[ENGLAND, "England"], [SCOTLAND, "Scotland"], [WALES, "Wales"]]) {
    assert.deepEqual(f, flag({ England: "gbeng", Scotland: "gbsct", Wales: "gbwls" }[name]));
    admitted(f, name);
    foldsTo(f, f, `${name}, typed`);
    different(f, [BLACK_FLAG], `${name} and the black flag`);
  }
  admitted([BLACK_FLAG], "the black flag alone");
  different(ENGLAND, SCOTLAND, "England and Scotland");
  different(ENGLAND, WALES, "England and Wales");
  different(SCOTLAND, WALES, "Scotland and Wales");
  assert.equal(new Set([ENGLAND, SCOTLAND, WALES, [BLACK_FLAG]].map((f) => hex(F.fold(f).word))).size, 4, "four folds, four words");
});

test("acceptance: a valid flag no vendor draws (California, usca) is admitted; 3 and 7 tag characters are the bounds", { skip }, () => {
  admitted(CALIFORNIA, "California");
  foldsTo(CALIFORNIA, CALIFORNIA, "California, typed");
  admitted([BLACK_FLAG, ...tags("001"), TAG_END], "three tag digits");
  admitted([BLACK_FLAG, ...tags("gbabcde"), TAG_END], "seven tag characters");
  admitted([...ENGLAND, ...SCOTLAND], "two flags in a row");
  admitted([...SCOTLAND, ZWJ, RAINBOW], "a flag joined to a pictograph");
});

test("acceptance: a tag sequence with no end tag, a capital tag letter, 2 or 8 tag characters, or after a scalar that is not the black flag: refused 15 as stored; as typed the fold removes the tag characters", { skip }, () => {
  const bad = [
    [[BLACK_FLAG, ...tags("gbeng")], [BLACK_FLAG], "no end tag"],
    [[0x1f3f4, 0xe0067, 0xe0062, 0xe0045, 0xe006e, 0xe0067, 0xe007f], [BLACK_FLAG], "a capital tag letter"],
    [[BLACK_FLAG, ...tags("gb"), TAG_END], [BLACK_FLAG], "2 tag characters"],
    [[BLACK_FLAG, ...tags("gbenglan"), TAG_END], [BLACK_FLAG], "8 tag characters"],
    [[0x61, ...tags("gbeng"), TAG_END], [0x61], "tag characters after a Latin letter"],
    [[FACE, ...tags("gbeng"), TAG_END], [FACE], "tag characters after another pictograph"],
  ];
  for (const [cps, left, what] of bad) {
    refused(cps, 15, what);
    foldsTo(cps, left, `${what}, typed: the tag characters go`);
  }
  refused([BLACK_FLAG, TAG_END], 15, "the end tag directly after the black flag");
  refused([...tags("gbeng"), TAG_END], 15, "tag characters first");
  refused([...ENGLAND, ...tags("gb")], 15, "tag characters after a whole flag");
  refused([WHITE_FLAG, ...tags("gbeng"), TAG_END], 15, "tag characters after the white flag");
  foldsTo([BLACK_FLAG, TAG_END], [BLACK_FLAG], "the end tag directly after the black flag, typed");
  foldRefuses([...tags("gbeng"), TAG_END], "empty", "tag characters and nothing else, typed: nothing is left");
  foldsTo([...ENGLAND, ...tags("gb")], ENGLAND, "tag characters after a whole flag, typed: the flag is whole");
  foldsTo([WHITE_FLAG, ...tags("gbeng"), TAG_END], [WHITE_FLAG], "tag characters after the white flag, typed");
  // a flag is looked for in the word as typed: U+FE0F between the black flag and its tag characters makes it none
  foldsTo([BLACK_FLAG, VS16, ...tags("gbeng"), TAG_END], [BLACK_FLAG], "U+FE0F between the black flag and its tag characters");
  assert.deepEqual(CAPITAL_FLAG, [0x1f3f4, 0xe0067, 0xe0062, 0xe0045, 0xe006e, 0xe0067, 0xe007f]);
  // a tag character that is not a flag's (a capital, the language tag) is a scalar of the word table: code 7
  assert.equal(code([0x61, 0xe0041]), 7, "a capital tag letter alone is not asked of the context rule");
  assert.equal(code([0x61, 0xe0001]), 7);
  assert.equal(code([BLACK_FLAG, 0xe0047, ...tags("beng"), TAG_END]), 7, "a capital first: the table refuses it before the scan reaches the small letters");
  assert.ok(sets.mixed7.has(hex([BLACK_FLAG, 0xe0047, ...tags("beng"), TAG_END])));
});

test("acceptance: the rainbow flag differs from the white flag then a rainbow", { skip }, () => {
  foldsTo([WHITE_FLAG, VS16, ZWJ, RAINBOW], [WHITE_FLAG, ZWJ, RAINBOW], "the rainbow flag");
  foldsTo([WHITE_FLAG, VS16, RAINBOW], [WHITE_FLAG, RAINBOW], "the white flag then a rainbow");
  admitted([WHITE_FLAG, ZWJ, RAINBOW], "the rainbow flag");
  admitted([WHITE_FLAG, RAINBOW], "the white flag then a rainbow");
  different([WHITE_FLAG, ZWJ, RAINBOW], [WHITE_FLAG, RAINBOW], "two words");
});

test("acceptance: a family differs from its separate people; a family with skin tones is admitted", { skip }, () => {
  foldsTo(FAMILY, FAMILY, "a family");
  admitted(FAMILY, "a family");
  admitted([MAN, WOMAN, GIRL], "the separate people");
  different(FAMILY, [MAN, WOMAN, GIRL], "two words");
  assert.deepEqual(FAMILY_TONES, [MAN, 0x1f3fb, ZWJ, WOMAN, 0x1f3fd, ZWJ, GIRL, 0x1f3ff]);
  admitted(FAMILY_TONES, "a family with skin tones");
  foldsTo(FAMILY_TONES, FAMILY_TONES, "a family with skin tones, typed");
});

test("acceptance: a heart with and without U+FE0F folds to one word; keycap one works", { skip }, () => {
  foldsTo([HEART, VS16], [HEART], "a heart with U+FE0F");
  foldsTo([HEART], [HEART], "a heart without");
  foldsTo([HEART, 0xfe0e], [HEART], "a heart with U+FE0E");
  foldsTo([HEART, VS16, ZWJ, 0x1f525], [HEART, ZWJ, 0x1f525], "a heart on fire: U+FE0F is gone before the joiner is judged");
  foldsTo([0x31, VS16, KEYCAP], [0x31, KEYCAP], "keycap one");
  admitted([0x31, KEYCAP], "keycap one");
});

test("acceptance: a Persian word keeps U+200C and differs from the same letters without it", { skip }, () => {
  assert.deepEqual(PERSIAN, [0x645, 0x6cc, ZWNJ, 0x62e, 0x648, 0x627, 0x647, 0x645]);
  admitted(PERSIAN, "a Persian word with U+200C");
  foldsTo(PERSIAN, PERSIAN, "typed");
  const without = PERSIAN.filter((c) => c !== ZWNJ);
  admitted(without, "the same letters without it");
  different(PERSIAN, without, "two words");
});

test("acceptance: an Indic conjunct keeps U+200D after its virama, and U+200C after a virama", { skip }, () => {
  admitted([0x915, 0x94d, ZWJ, 0x937], "U+200D after a virama");
  foldsTo([0x915, 0x94d, ZWJ, 0x937], [0x915, 0x94d, ZWJ, 0x937], "typed");
  admitted([0x915, 0x94d, ZWNJ, 0x937], "U+200C after a virama");
  foldsTo([0x915, 0x94d, ZWNJ, 0x937], [0x915, 0x94d, ZWNJ, 0x937], "typed");
  different([0x915, 0x94d, ZWJ, 0x937], [0x915, 0x94d, 0x937], "with and without the joiner");
  // the virama rule asks nothing of what follows: a joiner may end the word (a Malayalam chillu, older spelling)
  admitted([0xd28, 0xd4d, ZWJ], "U+200D last, directly after a virama");
  admitted([0x915, 0x94d, ZWNJ], "U+200C last, directly after a virama");
});

test("acceptance: a joiner between two Latin letters is refused 15 as stored and removed by the fold as typed", { skip }, () => {
  refused([0x61, ZWJ, 0x62], 15, "U+200D between Latin letters");
  refused([0x61, ZWNJ, 0x62], 15, "U+200C between Latin letters");
  foldsTo([0x61, ZWJ, 0x62], [0x61, 0x62], "U+200D between Latin letters, typed");
  foldsTo([0x61, ZWNJ, 0x62], [0x61, 0x62], "U+200C between Latin letters, typed");
});

test("acceptance: U+200D between a pictograph and a Latin letter, either way round, doubled, first or last: refused 15", { skip }, () => {
  refused([FACE, ZWJ, 0x61], 15, "a pictograph, U+200D, a Latin letter");
  refused([0x61, ZWJ, FACE], 15, "a Latin letter, U+200D, a pictograph");
  refused([MAN, ZWJ, ZWJ, WOMAN], 15, "doubled");
  refused([ZWJ, WOMAN], 15, "first");
  refused([MAN, ZWJ], 15, "last");
  refused([ZWJ], 15, "alone");
  refused([ZWNJ], 15, "U+200C alone");
  refused([MAN, ZWNJ, WOMAN], 15, "U+200C between two pictographs");
  foldsTo([MAN, ZWJ, ZWJ, WOMAN], [MAN, WOMAN], "doubled, typed: both fail, both go");
  // the decisions of section 2.1
  refused([0x61, 0x1f3fd, ZWJ, WOMAN], 15, "a skin tone before the joiner, not directly after a pictograph");
  refused([0x1f3fd, ZWJ, WOMAN], 15, "a skin tone first");
  refused([0x1f3fb, 0x1f3fd, ZWJ, WOMAN], 15, "a skin tone after a skin tone");
  refused([WOMAN, ZWJ, 0x1f3fd], 15, "a skin tone after the joiner");
  refused([0x1f1e6, ZWJ, WOMAN], 15, "a regional indicator before the joiner");
  refused([WOMAN, ZWJ, 0x1f1e6], 15, "a regional indicator after the joiner");
});

test("acceptance: U+200C with Transparent marks on both sides inside Arabic letters is admitted; after a Right_Joining letter it is refused", { skip }, () => {
  admitted([0x628, 0x64e, ZWNJ, 0x651, 0x628], "a Transparent mark on each side");
  admitted([0x628, 0x64e, ZWNJ, 0x628], "the walk back passes a Transparent mark");
  admitted([0x628, ZWNJ, 0x64e, 0x628], "the walk ahead passes a Transparent mark");
  admitted([0x628, ZWNJ, 0x628], "between two Dual_Joining letters");
  admitted([0x628, ZWNJ, 0x627], "before a Right_Joining letter");
  refused([0x627, ZWNJ, 0x628], 15, "after a Right_Joining letter, which does not join forward");
  refused([0x628, ZWNJ, 0x621], 15, "before a letter that does not join");
  refused([0x628, ZWNJ], 15, "last");
  refused([ZWNJ, 0x628], 15, "first");
  refused([0x64e, ZWNJ, 0x628], 15, "only a Transparent mark before it");
  refused([0x628, ZWJ, 0x628], 15, "U+200D between Arabic letters: the joining rule is U+200C's alone");
  refused([0x628, ZWNJ, ZWNJ, 0x628], 15, "doubled: a joiner is not Transparent");
  refused([0x915, 0x94d, ZWJ, ZWNJ, 0x937], 15, "U+200C directly after U+200D");
  refused([0x915, 0x94d, ZWNJ, ZWJ, 0x937], 15, "U+200D directly after U+200C");
  foldsTo([0x627, ZWNJ, 0x628], [0x627, 0x628], "after a Right_Joining letter, typed");
  foldsTo([0x628, ZWJ, 0x628], [0x628, 0x628], "U+200D between Arabic letters, typed");
});

test("acceptance: U+FE0F anywhere in a stored word is code 7", { skip }, () => {
  refused([HEART, VS16], 7, "after a pictograph");
  refused([VS16, HEART], 7, "first");
  refused([0x61, VS16, 0x62], 7, "between Latin letters");
  refused([0x628, VS16, 0x628], 7, "between Arabic letters");
  refused([0x31, VS16, KEYCAP], 7, "inside a keycap");
  refused([MAN, ZWJ, WOMAN, VS16], 7, "last, after a joined pair");
  refused([HEART, 0xfe0e], 7, "U+FE0E");
});

test("acceptance: a flag of two regional indicators, a family with skin tones and the flag of Scotland are each a word and a text", { skip }, () => {
  for (const cps of [[0x1f1ec, 0x1f1e7], FAMILY_TONES, SCOTLAND]) {
    assert.equal(code(cps), 0, U(cps));
    assert.ok(cps.every((c) => !gen.text(c)), `${U(cps)} holds no scalar the text rule refuses`);
  }
  assert.ok(sets.admitted.has(hex([0x1f1ec, 0x1f1e7])), "the flag of the United Kingdom is an RGI sequence, so it is in admitted");
});

// ---- the scan

test("the scan stops at the first scalar that fails; the look-ahead reads nothing at or past a malformed byte", { skip }, () => {
  const bytes = (cps, tail = "") => hex(cps) + tail;
  assert.equal(chain.wordRefusal(bytes([MAN, ZWJ], "f09f91")), 15, "a joiner whose pictograph is cut short: 15 at the joiner, before 2");
  assert.equal(chain.wordRefusal(bytes([0x628, ZWNJ], "ff")), 15);
  assert.equal(chain.wordRefusal(bytes([BLACK_FLAG, ...tags("gbeng")], "f3a081")), 15, "a flag whose end tag is cut short");
  for (const h of [bytes([MAN, ZWJ], "f09f91"), bytes([0x628, ZWNJ], "ff"), bytes([BLACK_FLAG, ...tags("gbeng")], "f3a081")]) assert.ok(sets.mixed15.has(h), h);
  assert.equal(chain.wordRefusal(bytes([MAN, ZWJ, WOMAN], "ff")), 2, "a joiner in context, then a malformed byte");
  assert.equal(chain.wordRefusal(`0xff${utf8Hex([ZWJ])}`), 2, "malformed first: the scan never reaches the joiner");
  assert.equal(chain.wordRefusal(bytes([MAN, ZWJ, WOMAN, 0x23])), 3, "ASCII outside a word");
  assert.equal(code([0x23, ZWJ]), 3, "the first fault in scan order");
  assert.equal(code([ZWJ, 0x23]), 15);
  assert.equal(code([VS16, ZWJ]), 7);
  assert.equal(code([ZWJ, VS16]), 15);
  assert.equal(code([MAN, ZWJ, WOMAN, 0x2190]), 7, "the joiner is in context; the arrow after it is a scalar of the word table (not an emoji)");
  // no assigned pictograph is a row of the word table any more, so a joiner before a pictograph is never followed
  // by a refusal of that pictograph
  for (let c = 0x80; c <= 0x10ffff; c++) if (d.extPict[c] === 1 && d.gc[c] !== 0 && gen.word(c)) assert.fail(`the pictograph U+${c.toString(16)} is refused`);
  assert.equal(code([0x65, 0x301, ZWJ]), 15, "the scan refuses before the NFC check is asked");
  assert.equal(code([MAN, ZWJ, WOMAN, 0x65, 0x301]), 14, "a word of joiners is still checked for NFC");
  assert.equal(code([MAN, ZWJ, WOMAN, 0x2e]), 4);
  assert.equal(code([0x2d, MAN, ZWJ, WOMAN]), 9);
  assert.equal(chain.wordRefusal("0x"), 1);
  assert.equal(chain.wordRefusal(hex(Array(64).fill(MAN))), 1, "256 bytes");
  assert.equal(chain.wordRefusal(hex([...Array(63).fill(MAN), 0x61, 0x62, 0x63])), 0, "255 bytes");
  assert.equal(chain.wordContext([MAN, ZWJ, 0x61, ZWJ]), 1, "the index of the first joiner out of context");
  assert.equal(chain.wordContext(FAMILY), -1);
  assert.throws(() => makeChainWord({ ...tables, context: { ...tables.context, joining: { packed: `${tables.context.joining.packed}00` } } }), /joining: \d+ bytes, not a multiple of 7/);
  assert.throws(() => makeChainWord({ ...tables, context: { ...tables.context, pictograph: { packed: "0xZZ" } } }), /pictograph: not 0x-prefixed lowercase hex/);
});

test("the fold: what it refuses, what it removes, and a word that needs two passes", { skip }, () => {
  // removed, never refused: a bidi control, an invisible character, a tag character outside a flag
  assert.deepEqual(F.fold([0x61, 0x202e, 0x62]), { ok: true, word: [0x61, 0x62] });
  assert.deepEqual(F.fold([0x61, 0x200b]), { ok: true, word: [0x61] });
  assert.deepEqual(F.fold([0x61, 0xe0041]), { ok: true, word: [0x61] });
  assert.deepEqual(F.fold([...ENGLAND, 0xe0067]), { ok: true, word: ENGLAND }, "a tag character after a whole flag");
  assert.deepEqual(F.removedAt([0x61, 0x202e, 0x62, 0x200b, ...ENGLAND, 0xe0067]), [1, 3, 11], "the flag's own tag characters are not removed");
  // refused before anything is mapped: a control, a private-use character (the groups the data marks "refuse")
  assert.deepEqual(F.fold([0x41, 0xe000]), { ok: false, rule: "private-use", at: 1, char: 0xe000 });
  assert.deepEqual(F.fold([0x41, 0x1b]), { ok: false, rule: "control", at: 1, char: 0x1b });
  assert.deepEqual(F.fold([0x200b, 0x41, 0x9b]), { ok: false, rule: "control", at: 2, char: 0x9b }, "the index is the typed word's");
  assert.deepEqual(F.fold([0xd800]), { ok: false, rule: "surrogate", at: 0, char: 0xd800 }, "a lone surrogate, which no UTF-8 holds");
  // nothing left
  assert.deepEqual(F.fold([]), { ok: false, rule: "empty" });
  assert.deepEqual(F.fold([0x200b]), { ok: false, rule: "empty" });
  assert.deepEqual(F.fold([VS16]), { ok: false, rule: "empty" });
  assert.deepEqual(F.fold([ZWJ]), { ok: false, rule: "empty" }, "a joiner out of context goes, and nothing is left");
  assert.equal(chain.wordRefusal("0x"), 1, "the chain's code for an empty word");
  // a scalar the fold cannot cure: it says so, and gives the word it reached
  assert.deepEqual(F.fold([0x41, 0x2190]), { ok: false, rule: "refused-character", at: 1, char: 0x2190, word: [0x61, 0x2190] });
  assert.deepEqual(F.fold([0x41, 0x200b, 0xfff9]), { ok: false, rule: "refused-character", at: 1, char: 0xfff9, word: [0x61, 0xfff9] }, "the index is the folded word's");
  assert.deepEqual(F.fold([0x41, 0x42]).word, [0x61, 0x62]);
  assert.deepEqual(F.fold([0x41, ZWJ, 0x301]).word, [0xe1], "the joiner goes and the letter composes with its accent");
  // two passes: the first joiner fails and goes; NFC then moves the virama before the accent, away from the
  // second joiner, which fails in its turn
  assert.deepEqual(F.fold([0x915, 0x301, ZWJ, 0x94d, ZWJ]).word, [0x915, 0x94d, 0x301]);
  assert.equal(code([0x915, 0x94d, 0x301]), 0);
  assert.equal(folds.get(hex([0x915, 0x301, ZWJ, 0x94d, ZWJ])), hex([0x915, 0x94d, 0x301]));
  const { joiningType: _j, ...without } = foldData;
  assert.throws(() => makeWordFold(without), /fold data has no joiningType/);
});

// ---- the vector file

test("emoji-vectors.json: every entry by the twin and by the fold, both built here from tables.json and fold.json", { skip }, () => {
  for (const h of V.admitted) assert.equal(chain.wordRefusal(h), 0, h);
  for (const k of ["refused15", "mixed15"]) for (const h of V[k]) assert.equal(chain.wordRefusal(h), 15, `${k} ${h}`);
  for (const k of ["refused7", "mixed7"]) for (const h of V[k]) assert.equal(chain.wordRefusal(h), 7, `${k} ${h}`);
  // refused15 and refused7 hold words with one kind of fault; mixed15 and mixed7 hold the rest
  for (const [k, own, other] of [["refused15", "context", "table"], ["refused7", "table", "context"]]) {
    for (const h of V[k]) {
      const f = chain.faults(scalarsOf(h));
      // one word of refused15 has a second kind of fault, by name: the acceptance list files it there
      const second = h === hex(CAPITAL_FLAG) ? f[other] : !f[other];
      assert.ok(f[own] && second && !f.ascii && !f.nfc && !f.shape, `${k} ${h}: ${JSON.stringify(f)}`);
    }
  }
  // a word the chain admits is its own fold
  for (const h of V.admitted) {
    const r = F.fold(scalarsOf(h));
    assert.ok(r.ok && hex(r.word) === h, `admitted ${h} is its own fold`);
  }
  for (const [typed, folded] of V.folds) {
    const r = F.fold(scalarsOf(typed));
    assert.ok(r.ok && hex(r.word) === folded, `fold of ${typed}`);
    assert.ok(sets.admitted.has(folded), `${folded} is in admitted`);
  }
  const rules = new Map();
  for (const h of V.foldRefuses) {
    const r = F.fold(scalarsOf(h));
    assert.ok(!r.ok, h);
    rules.set(r.rule, (rules.get(r.rule) ?? 0) + 1);
    // a scalar no mapping cures: the chain refuses the word the fold reached (7, or 3 for an ASCII character before it)
    if (r.rule === "refused-character") assert.ok([7, 3].includes(chain.wordRefusal(hex(r.word))), h);
  }
  // the four rules the file's note names, and no other: the fold never refuses for a character it removes
  assert.deepEqual([...rules.keys()].sort(), ["control", "empty", "private-use", "refused-character"]);
  assert.deepEqual(Object.fromEntries(rules), { control: 6, "private-use": 3, "refused-character": 11, empty: 126 });
  // no typed word is in both lists, and every typed word of either holds no surrogate (it is UTF-8)
  for (const h of V.foldRefuses) assert.ok(!folds.has(h), `${h} is in folds and in foldRefuses`);
  // a refused15 word, typed: the fold removes its joiners and its stray tag characters, never returns it
  for (const h of V.refused15) {
    const r = F.fold(scalarsOf(h));
    assert.ok(!r.ok || hex(r.word) !== h, `refused15 ${h}`);
  }
  // the seeded random part filled every quota
  assert.deepEqual(gen.emojiV.counts.random, { admitted: 250, refused15: 250, refused7: 250, mixed15: 120, mixed7: 120, folds: 300, removals: 100, removalsFolded: 85, removalsRefused: 10, removalsUnfiled: 5 });
  assert.equal(gen.emojiV.counts.removed, 118, "the code points the fold removes by their group");
  assert.match(V.note, new RegExp(`seed 0x${EMOJI_VECTORS_SEED.toString(16)}`));
  assert.equal(gen.emojiV.counts.rgiMergedPairs, 0);
  assert.ok(gen.emojiV.counts.bytes <= EMOJI_VECTORS_MAX_BYTES && gen.emojiV.counts.bytes === Buffer.byteLength(gen.files.get("emoji-vectors.json")));
  assert.throws(() => emojiVectors(d, { UNICODE: "18.0.0", chain, F, S, word: gen.word, kept: gen.emojiKept, never: foldData.never, neverAction: foldData.neverAction }, { maxBytes: 10_000 }), /over the limit of 10000 \(EMOJI_VECTORS_MAX_BYTES\); nothing is written/);
});

// ---- the two implementations held to each other, and the fold's promises

const SEARCH_SEED = 0x57524421; // "WRD!"
const SEARCH = 200_000;

test(`the twin's forward scan and the fold's pattern match judge every joiner and tag character alike: ${SEARCH} seeded random strings and every vector`, { skip }, (t) => {
  const pool = hurtPool(d, gen.word, gen.emojiKept);
  assert.ok(pool.length >= 24, "every category of the pool has scalars");
  /** The first index of `s` out of context, the fold's way: joinerOk for a joiner, flagTags for a tag character. */
  const firstBad = (s) => {
    const inFlag = F.flagTags(s);
    for (let i = 0; i < s.length; i++) {
      if (s[i] === ZWJ || s[i] === ZWNJ) {
        if (!F.joinerOk(s, i)) return i;
      } else if (needsContext(s[i]) && !inFlag.has(i)) return i;
    }
    return -1;
  };
  const rng = mulberry32(SEARCH_SEED);
  let withJoiner = 0, inContext = 0;
  for (let n = 0; n < SEARCH; n++) {
    const s = n % 2 === 0 ? randomShaped(rng, pool) : randomHurt(rng, pool, { max: 12, tight: n % 4 === 1 });
    const a = chain.wordContext(s), b = firstBad(s);
    if (a !== b) assert.fail(`${U(s)}: the twin says ${a}, the fold's judge ${b}`);
    if (s.some(needsContext)) {
      withJoiner++;
      if (a === -1) inContext++;
    }
  }
  t.diagnostic(`seed 0x${SEARCH_SEED.toString(16)}: ${SEARCH} strings, ${withJoiner} with a joiner or a tag character, ${inContext} of them wholly in context; no difference`);
  assert.ok(withJoiner > SEARCH / 2 && inContext > SEARCH / 8 && withJoiner - inContext > SEARCH / 8, `the search reaches the rule both ways: ${withJoiner} strings with a joiner or a tag character, ${inContext} of them all in context`);
  for (const k of ["admitted", "refused15", "refused7", "mixed7"]) {
    for (const h of V[k]) {
      const s = scalarsOf(h);
      assert.equal(chain.wordContext(s), firstBad(s), h);
    }
  }
});

test(`the fold is idempotent and the chain admits what it gives, unless the length, an ASCII rule or a shape rule refuses it: every vector and ${SEARCH} seeded random strings that reach the mapping`, { skip }, (t) => {
  const pool = hurtPool(d, gen.word, gen.emojiKept);
  const seenCodes = new Map();
  let refusedBefore = 0, cannotCure = 0, changed = 0, keptJoiner = 0, lostJoiner = 0, removed = 0;
  /** The two promises on one typed word. */
  const check = (s) => {
    const r = F.fold(s);
    if (!r.ok && r.rule !== "refused-character") {
      // a control or a private-use character (refused before the mapping), or nothing left: never a character the
      // fold removes
      if (!["control", "private-use", "empty"].includes(r.rule)) assert.fail(`${U(s)}: the fold refuses with ${r.rule}`);
      refusedBefore++;
      return false;
    }
    if (F.removedAt(s).length > 0) removed++;
    const joiners = (x) => x.filter((ch) => ch === ZWJ || ch === ZWNJ).length;
    if (joiners(r.word) > 0) keptJoiner++;
    if (joiners(r.word) < joiners(s)) lostJoiner++;
    if (r.word.length === 0) assert.fail(`${U(s)}: the fold is empty and not refused`);
    const c = chain.wordRefusal(hex(r.word));
    if (!r.ok) {
      // a scalar no fold cures: the chain refuses the result for it (or, before reaching it, for the length or ASCII)
      cannotCure++;
      if (c !== 7 && c !== 3 && c !== 1) assert.fail(`${U(s)}: the fold stops at U+${r.char.toString(16)} of ${U(r.word)}, and the chain says ${c}`);
      return true;
    }
    if (![0, 1, 3, 4, 6, 9].includes(c)) assert.fail(`${U(s)} folds to ${U(r.word)}, which the chain refuses with code ${c}`);
    seenCodes.set(c, (seenCodes.get(c) ?? 0) + 1);
    const again = F.fold(r.word);
    if (!again.ok || !same(again.word, r.word)) assert.fail(`${U(s)} folds to ${U(r.word)}, which folds to ${again.ok ? U(again.word) : again.rule}`);
    if (!same(r.word, s)) changed++;
    // and the other way: a word the chain admits is its own fold
    if (chain.wordRefusal(hex(s)) === 0 && !same(r.word, s)) assert.fail(`the chain admits ${U(s)}, and its fold is ${U(r.word)}`);
    return true;
  };
  for (const k of ["admitted", "refused15", "refused7", "mixed7", "foldRefuses"]) for (const h of V[k]) check(scalarsOf(h));
  for (const p of V.keycapsRefused.typed) for (const h of p) check(scalarsOf(h));
  for (const h of V.mixed15) if (wellFormed(h)) check(scalarsOf(h)); // three named words end in bytes that are not UTF-8
  for (const [typed, folded] of V.folds) {
    check(scalarsOf(typed));
    check(scalarsOf(folded));
  }
  for (const s of [...d.sequences, ...d.zwjSequences, ...d.emojiTest]) check(s.cps);
  // random strings, until 200,000 of them have reached the mapping (the fold refuses the others before it, for a
  // control or a private-use character, or after it, because nothing is left)
  const rng = mulberry32((SEARCH_SEED ^ 0x5a5a5a5a) >>> 0);
  const before = { refusedBefore, cannotCure, changed, keptJoiner, lostJoiner, removed };
  let reached = 0, drawn = 0;
  for (; reached < SEARCH && drawn < 5 * SEARCH; drawn++) {
    if (check(drawn % 2 === 0 ? randomShaped(rng, pool) : randomHurt(rng, pool, { max: 12, tight: drawn % 4 === 1 }))) reached++;
  }
  assert.equal(reached, SEARCH, `${drawn} strings drawn`);
  // the search is not vacuous: it folds, it refuses, it removes scalars by their group, it keeps joiners and it
  // removes them, and it meets each code
  // the fold cannot cure that a random string reaches (4 a final full stop, 9 a first hyphen, 3 ASCII outside a
  // word, 0)
  const got = { refusedBefore: refusedBefore - before.refusedBefore, cannotCure: cannotCure - before.cannotCure, changed: changed - before.changed, keptJoiner: keptJoiner - before.keptJoiner, lostJoiner: lostJoiner - before.lostJoiner, removed: removed - before.removed };
  t.diagnostic(`seed 0x${((SEARCH_SEED ^ 0x5a5a5a5a) >>> 0).toString(16)}: ${drawn} strings drawn, ${reached} reached the mapping; ${JSON.stringify(got)}; codes of the folds ${JSON.stringify([...seenCodes].sort((a, b) => a[0] - b[0]))} (every vector included); no counter-example`);
  assert.ok(got.changed > 50_000 && got.refusedBefore > 5000 && got.removed > 50_000 && got.cannotCure > 1000 && got.keptJoiner > 20_000 && got.lostJoiner > 20_000, JSON.stringify(got));
  for (const c of [0, 3, 4, 9]) assert.ok(seenCodes.get(c) > 100, `code ${c} seen ${seenCodes.get(c)} times`);
  // the two codes the pool does not reach, by hand: 6 an address-shaped word, 1 a fold over 255 bytes
  const address = Array.from(`0X${"aB".repeat(20)}`, (ch) => ch.charCodeAt(0));
  assert.equal(code(F.fold(address).word), 6);
  assert.equal(code(F.fold(Array(20).fill(0xfdfa)).word), 1, "U+FDFA folds to 18 scalars");
});

// ---- what the fold removes (docs/design/emoji-ids.md section 3; fold.json `never` and `neverAction`)

/** The code points of the groups of fold.json's `never` whose action is `action`, in order. */
const membersOf = (action) => Object.entries(foldData.never).flatMap(([group, rows]) =>
  foldData.neverAction[group] === action ? rows.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => [a + i, group])) : []);

test("the data says what the fold does with each group: three groups refuse, three remove, and NFKC_Casefold removes every code point of the three", { skip }, () => {
  assert.deepEqual(foldData.neverAction, { controls: "refuse", privateUse: "refuse", surrogates: "refuse", bidiControls: "remove", invisibles: "remove", tagCharacters: "remove" });
  assert.deepEqual(foldData.neverAction, NEVER_ACTION);
  assert.deepEqual(Object.keys(foldData.neverAction), Object.keys(foldData.never), "the groups of never, in their order");
  assert.deepEqual(Object.keys(NEVER_RULE), Object.keys(foldData.never));
  const removed = membersOf("remove");
  assert.equal(removed.length, 118);
  assert.deepEqual(removed.map(([c]) => c).sort((a, b) => a - b), [...BIDI, ...INVISIBLE, ...TAGS].sort((a, b) => a - b), "the three groups are the generator's three lists");
  assert.deepEqual([BIDI.size, INVISIBLE.size, TAGS.size], [12, 9, 97]);
  // Unicode's own mapping removes each of them: the fold invents no removal. And it changes none of the others.
  for (const [c, group] of removed) assert.deepEqual(F.mapped(c), [], `NFKC_Casefold maps U+${c.toString(16)} of ${group} to nothing`);
  for (const [c, group] of removed) assert.deepEqual(d.nfkcCf.get(c), [], `DerivedNormalizationProps.txt: U+${c.toString(16)} of ${group}`);
  const refusedMembers = membersOf("refuse");
  assert.equal(refusedMembers.length, 65 + 137_468 + 2048);
  for (const [c, group] of refusedMembers) assert.deepEqual(F.mapped(c), [c], `NFKC_Casefold leaves U+${c.toString(16)} of ${group} as it is`);
  // no code point is in two groups
  assert.equal(new Set([...removed, ...refusedMembers].map(([c]) => c)).size, removed.length + refusedMembers.length);
});

test("the fold reads the action from the data: a group marked refuse refuses with its rule, a group marked remove is removed; a missing or unknown action stops the loader", { skip }, () => {
  const withAction = (over) => makeWordFold({ ...foldData, neverAction: { ...foldData.neverAction, ...over } });
  // the fold of 2026-12-10, from the same file with three words changed
  const strict = withAction({ bidiControls: "refuse", invisibles: "refuse", tagCharacters: "refuse" });
  assert.deepEqual(strict.fold([0x61, 0x202e, 0x62]), { ok: false, rule: "bidi-control", at: 1, char: 0x202e });
  assert.deepEqual(strict.fold([0x61, 0x200b]), { ok: false, rule: "invisible", at: 1, char: 0x200b });
  assert.deepEqual(strict.fold([0x61, 0xe0041]), { ok: false, rule: "tag-character", at: 1, char: 0xe0041 });
  assert.deepEqual(strict.fold(ENGLAND), { ok: true, word: ENGLAND }, "a flag keeps its tag characters whatever the action");
  assert.deepEqual(strict.fold([...ENGLAND, 0xe0067]), { ok: false, rule: "tag-character", at: 7, char: 0xe0067 });
  // one group at a time
  assert.deepEqual(withAction({ invisibles: "refuse" }).fold([0x61, 0x202e, 0x200b]), { ok: false, rule: "invisible", at: 2, char: 0x200b });
  assert.deepEqual(withAction({ invisibles: "refuse" }).fold([0x61, 0x202e, 0x62]), { ok: true, word: [0x61, 0x62] });
  // where the strict fold gives a word, it is the word of the pinned fold: a reader of the file that ignores
  // neverAction and refuses the three groups never computes a different id
  for (const [typed, folded] of V.folds) {
    const r = strict.fold(scalarsOf(typed));
    if (r.ok) assert.equal(hex(r.word), folded, typed);
  }
  const { neverAction: _a, ...without } = foldData;
  assert.throws(() => makeWordFold(without), /fold data has no neverAction/);
  assert.throws(() => withAction({ invisibles: "strip" }), /invisibles/);
  assert.throws(() => makeWordFold({ ...foldData, neverAction: { ...foldData.neverAction, other: "remove" } }), /other/);
  const { invisibles: _i, ...short } = foldData.neverAction;
  assert.throws(() => makeWordFold({ ...foldData, neverAction: short }), /invisibles/);
});

test("every code point the fold removes, in twelve fixed places: alone, between letters, beside a joiner, inside and beside a flag, after a virama, before a combining mark", { skip }, () => {
  const KA = 0x915, VIRAMA = 0x94d, SSA = 0x937, ACUTE = 0x301;
  let cases = 0, flagsKept = 0;
  for (const [m, group] of membersOf("remove")) {
    const name = `U+${m.toString(16).toUpperCase()} (${group})`;
    /** typed -> the word stated by hand; `gone` the indices of the typed word the fold removes by their group. */
    const one = (typed, want, gone, what) => {
      cases++;
      const r = F.fold(typed);
      assert.ok(r.ok, `${name} ${what}: the fold of ${U(typed)} is refused (${r.rule})`);
      assert.deepEqual(r.word, want, `${name} ${what}: ${U(typed)}`);
      assert.deepEqual(F.removedAt(typed), gone, `${name} ${what}: the indices removed`);
      assert.equal(code(r.word), 0, `${name} ${what}: the chain admits ${U(r.word)}`);
      assert.deepEqual(F.fold(r.word), { ok: true, word: want }, `${name} ${what}: the fold is its own fold`);
      assert.deepEqual(F.removedAt(r.word), [], `${name} ${what}: nothing is left to remove`);
    };
    // 1 alone: nothing is left, and the refusal says so (the chain's code for an empty word is 1)
    cases++;
    assert.deepEqual(F.fold([m]), { ok: false, rule: "empty" }, `${name} alone`);
    assert.deepEqual(F.removedAt([m]), [0]);
    // 2 between two letters, 3 before a capital (the letter still folds), 4 between a base and its combining mark
    one([0x61, m, 0x62], [0x61, 0x62], [1], "between two letters");
    one([m, 0x41], [0x61], [0], "before a capital");
    one([0x65, m, ACUTE], [0xe9], [1], "between a base and a combining mark: the two compose");
    // 5 between an emoji and a joiner, 6 between a joiner and an emoji: the joiner then stands between two
    // pictographs and stays
    one([MAN, m, ZWJ, WOMAN], [MAN, ZWJ, WOMAN], [1], "between an emoji and a joiner");
    one([MAN, ZWJ, m, WOMAN], [MAN, ZWJ, WOMAN], [2], "between a joiner and an emoji");
    // 7 after a virama, 8 between a virama and a joiner: the joiner then follows the virama and stays
    one([KA, VIRAMA, m, SSA], [KA, VIRAMA, SSA], [2], "after a virama");
    one([KA, VIRAMA, m, ZWJ, SSA], [KA, VIRAMA, ZWJ, SSA], [2], "between a virama and a joiner");
    // 9 before a flag, 10 after a flag: the flag is whole
    one([m, ...ENGLAND], ENGLAND, [0], "before a flag");
    one([...ENGLAND, m], ENGLAND, [7], "after a flag");
    // 11 inside a flag, after its second tag character. A flag is looked for in the word as typed. A small tag
    // letter or tag digit there makes a flag of six tag characters, typed whole, and it is kept. Anything else
    // breaks the flag: every tag character goes with it, and the black flag is left.
    const inside = [BLACK_FLAG, ...tags("gb"), m, ...tags("eng"), TAG_END];
    if (isFlagTag(m)) {
      flagsKept++;
      one(inside, inside, [], "inside a flag: a flag of six tag characters");
    } else {
      one(inside, [BLACK_FLAG], [1, 2, 3, 4, 5, 6, 7], "inside a flag: the flag is broken");
    }
    // and directly after the black flag, where a flag's first tag character stands
    const first = [BLACK_FLAG, m, ...tags("gbeng"), TAG_END];
    if (isFlagTag(m)) one(first, first, [], "first in a flag: a flag of six tag characters");
    else one(first, [BLACK_FLAG], [1, 2, 3, 4, 5, 6, 7], "between the black flag and its tag characters");
  }
  assert.equal(cases, 118 * 12);
  assert.equal(flagsKept, 36, "the 26 small tag letters and the 10 tag digits");
});

test("foldRefuses: a fold that refuses nothing by itself and leaves the rest to the word check gets no word either (the chain's code 1, 3 or 7)", { skip }, () => {
  // the fold of an implementation that leaves a control or a private-use character in place: the same data with
  // the three groups marked refuse emptied, so their scalars pass through the mapping, which changes none of them
  const lenient = makeWordFold({ ...foldData, never: { ...foldData.never, controls: [], privateUse: [], surrogates: [] } });
  const codes = new Map();
  for (const h of V.foldRefuses) {
    const r = lenient.fold(scalarsOf(h));
    const c = !r.ok && r.rule === "empty" ? 1 : code(r.word);
    assert.notEqual(c, 0, `${h}: left to the word check, it is admitted`);
    codes.set(c, (codes.get(c) ?? 0) + 1);
  }
  assert.deepEqual(Object.fromEntries(codes), { 1: 126, 3: 4, 7: 16 });
  // and where the pinned fold gives a word, the lenient one gives the same word
  for (const [typed, folded] of V.folds) assert.deepEqual(lenient.fold(scalarsOf(typed)), { ok: true, word: scalarsOf(folded) }, typed);
});

test("every code point of a group marked refuse refuses the typed word, wherever it stands and whatever else would be removed (the controls, and private use by its ranges' ends)", { skip }, () => {
  const ends = (rows) => rows.flatMap(([a, b]) => [a, a + 1, (a + b) >> 1, b - 1, b]);
  const picks = [
    ...foldData.never.controls.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => [a + i, "control"])),
    ...ends(foldData.never.privateUse).map((c) => [c, "private-use"]),
    ...ends(foldData.never.surrogates).map((c) => [c, "surrogate"]),
  ];
  assert.equal(picks.length, 65 + 15 + 5);
  for (const [c, rule] of picks) {
    assert.deepEqual(F.fold([c]), { ok: false, rule, at: 0, char: c });
    assert.deepEqual(F.fold([0x61, c, 0x62]), { ok: false, rule, at: 1, char: c });
    assert.deepEqual(F.fold([0x200b, 0x202e, c]), { ok: false, rule, at: 2, char: c }, "after two scalars the fold would remove");
    assert.deepEqual(F.fold([...ENGLAND, c]), { ok: false, rule, at: 7, char: c });
    assert.deepEqual(F.removedAt([0x61, c]), [], "not removed");
  }
});

const REMOVE_SEED = 0x524d5621; // "RMV!"
const REMOVE_SEARCH = 100_000;

test(`removing is all the fold does with a bidi control, an invisible character or a stray tag character: ${REMOVE_SEARCH} seeded random strings, each with such scalars put in at random places`, { skip }, (t) => {
  const pool = hurtPool(d, gen.word, gen.emojiKept);
  const rng = mulberry32(REMOVE_SEED);
  const members = membersOf("remove").map(([c]) => c);
  const isMember = new Set(members);
  const refuseRules = new Set(["control", "private-use", "surrogate"]);
  const seen = { word: 0, empty: 0, refuse: 0, cannotCure: 0, flagKept: 0, changedByRemoval: 0 };
  const codes = new Map();
  for (let i = 0; i < REMOVE_SEARCH; i++) {
    const base = i % 2 === 0 ? randomShaped(rng, pool) : randomHurt(rng, pool, { max: 10, tight: i % 4 === 1 });
    // one to four scalars of the three groups, at random places of the string
    const s = [...base];
    for (let n = 1 + Math.floor(rng() * 4); n > 0; n--) s.splice(Math.floor(rng() * (s.length + 1)), 0, members[Math.floor(rng() * members.length)]);
    const r = F.fold(s);
    const gone = new Set(F.removedAt(s));
    // every scalar of the three groups is either removed or a tag character of a flag typed whole
    const flagTagsAt = F.flagTags(s);
    for (let k = 0; k < s.length; k++) {
      if (!isMember.has(s[k])) assert.ok(!gone.has(k), `${U(s)}: index ${k} is removed and is of no group`);
      else assert.ok(gone.has(k) !== flagTagsAt.has(k), `${U(s)}: index ${k} is neither removed nor a flag's`);
    }
    if (flagTagsAt.size > 0) seen.flagKept++;
    // the fold never refuses for one of them
    if (!r.ok && !refuseRules.has(r.rule) && r.rule !== "empty" && r.rule !== "refused-character") assert.fail(`${U(s)}: refused with ${r.rule}`);
    // the same answer as the fold of the string with those scalars taken out first
    const stripped = s.filter((_, k) => !gone.has(k));
    const q = F.fold(stripped);
    if (r.ok) assert.deepEqual(q, r, `${U(s)}: the fold of the string without the removed scalars differs`);
    else if (r.rule === "empty" || r.rule === "refused-character") assert.deepEqual({ ...q, at: 0 }, { ...r, at: 0 }, `${U(s)}`);
    else assert.deepEqual([q.ok, q.rule, q.char], [false, r.rule, r.char], `${U(s)}`);
    if (!r.ok) {
      if (r.rule === "empty") seen.empty++;
      else if (r.rule === "refused-character") {
        seen.cannotCure++;
        assert.ok([7, 3, 1].includes(code(r.word)), `${U(s)}: the fold stops at a scalar of ${U(r.word)}, and the chain says ${code(r.word)}`);
      } else seen.refuse++;
      continue;
    }
    seen.word++;
    // a word: never empty, its own fold, nothing left in it to remove, and the chain admits it or refuses it for
    // its length, its ASCII or its shape
    assert.ok(r.word.length > 0);
    assert.deepEqual(F.fold(r.word), r, `${U(s)}: the fold ${U(r.word)} is not its own fold`);
    assert.deepEqual(F.removedAt(r.word), [], `${U(s)}: the fold ${U(r.word)} still holds a scalar to remove`);
    const c = code(r.word);
    assert.ok([0, 1, 3, 4, 6, 9].includes(c), `${U(s)} folds to ${U(r.word)}, which the chain refuses with code ${c}`);
    codes.set(c, (codes.get(c) ?? 0) + 1);
    const b = F.fold(base);
    if (!b.ok || !same(b.word, r.word)) seen.changedByRemoval++;
  }
  t.diagnostic(`seed 0x${REMOVE_SEED.toString(16)}: ${REMOVE_SEARCH} strings; ${JSON.stringify(seen)}; codes of the folds ${JSON.stringify([...codes].sort((a, b) => a[0] - b[0]))}; no counter-example`);
  assert.ok(seen.word > 30_000 && seen.empty > 100 && seen.refuse > 500 && seen.cannotCure > 1000 && seen.flagKept > 5000 && seen.changedByRemoval > 1000, JSON.stringify(seen));
  assert.ok(codes.get(0) > 10_000, `code 0 seen ${codes.get(0)} times`);
});

// ---- the display rule (docs/design/emoji-ids.md section 2.4; tools/unicode/word-show.mjs)

test("the display rule: U+FE0F after an emoji with text presentation by default, none before a skin tone, none after ASCII or a scalar that is not an emoji, none after the black flag", { skip }, () => {
  const SUN = 0x2600, FIRE = 0x1f525;
  const shows = (word, want, what) => {
    assert.equal(code(word), 0, `${what}: ${U(word)} is a word`);
    assert.deepEqual(S.show(word), want, what);
    assert.deepEqual(F.fold(want), { ok: true, word }, `${what}: the fold of the shown form is the word`);
    assert.ok(V.shown.some(([w, sh]) => w === hex(word) && sh === hex(want)), `${what}: listed under shown`);
  };
  shows([HEART], [HEART, VS16], "a heart");
  shows([SUN], [SUN, VS16], "the sun");
  shows([0xa9], [0xa9, VS16], "the copyright sign");
  shows([0x261d, 0x1f3fd], [0x261d, 0x1f3fd], "an emoji with a skin tone: none before the skin tone");
  shows([0x261d], [0x261d, VS16], "the same emoji alone");
  shows([HEART, ZWJ, FIRE], [HEART, VS16, ZWJ, FIRE], "a heart on fire");
  shows([WHITE_FLAG, ZWJ, RAINBOW], [WHITE_FLAG, VS16, ZWJ, RAINBOW], "the rainbow flag");
  shows([FACE], [FACE], "an emoji that shows as one by default");
  shows([BLACK_FLAG], [BLACK_FLAG], "the black flag");
  shows(ENGLAND, ENGLAND, "a flag: none after the black flag");
  shows([0x63, 0x61, 0x66, 0xe9], [0x63, 0x61, 0x66, 0xe9], "a word of letters");
  shows([0x61, HEART, 0x62], [0x61, HEART, VS16, 0x62], "letters and an emoji");
  shows([0x31, KEYCAP], [0x31, VS16, KEYCAP], "keycap one");
  shows([0x61, 0x31], [0x61, 0x31], "a letter and a digit");
  assert.deepEqual(S.show([]), []);
  // the properties the rule reads
  assert.ok(S.hasEmojiPresentation(BLACK_FLAG) && !S.hasEmojiPresentation(WHITE_FLAG) && !S.hasEmojiPresentation(HEART) && S.hasEmojiPresentation(FACE));
  assert.ok(S.isTextEmoji(HEART) && S.isTextEmoji(0xa9) && !S.isTextEmoji(FACE) && !S.isTextEmoji(0x61) && !S.isTextEmoji(0x31) && !S.isTextEmoji(0x23));
  assert.ok(!S.isTextEmoji(0x1fc00), "a reserved code point of the emoji blocks is not an emoji");
  for (let c = 0x1f3fb; c <= 0x1f3ff; c++) assert.ok(!S.isTextEmoji(c) && S.hasEmojiPresentation(c));
  for (let c = 0x1f1e6; c <= 0x1f1ff; c++) assert.ok(!S.isTextEmoji(c) && S.hasEmojiPresentation(c));
  // "an emoji with text presentation by default", read from fold.json, is Emoji=Yes and Emoji_Presentation=No
  // above U+007F, scalar for scalar: 207 of them
  let text = 0;
  for (let c = 0; c <= 0x10ffff; c++) {
    const want = c > 0x7f && d.emoji[c] === 1 && d.emojiPresentation[c] !== 1;
    if (S.isTextEmoji(c) !== want) assert.fail(`U+${c.toString(16)}`);
    if (S.hasEmojiPresentation(c) !== (d.emojiPresentation[c] === 1)) assert.fail(`U+${c.toString(16)}`);
    if (want) text++;
  }
  assert.equal(text, 207);
  assert.equal(foldData.emojiPresentation.length, 80);
  assert.equal(foldData.emojiPresentation.reduce((n, [a, b]) => n + b - a + 1, 0), 1228);
  const { emojiPresentation: _e, ...without } = foldData;
  assert.throws(() => makeWordShow(without), /fold data has no emojiPresentation/);
});

test("the display rule gives back every fully-qualified sequence of emoji-test.txt from its word, and every RGI sequence that is a word", { skip }, () => {
  let qualified = 0, changed = 0, rgi = 0, notWords = 0;
  for (const t of d.emojiTest) {
    if (t.status !== "fully-qualified") continue;
    const r = F.fold(t.cps);
    if (!r.ok || code(r.word) !== 0) {
      notWords++;
      continue;
    }
    qualified++;
    if (!same(r.word, t.cps)) changed++;
    assert.deepEqual(S.show(r.word), t.cps, t.line);
  }
  for (const t of [...d.sequences, ...d.zwjSequences]) {
    const r = F.fold(t.cps);
    if (!r.ok || code(r.word) !== 0) continue;
    rgi++;
    assert.deepEqual(S.show(r.word), t.cps, U(t.cps));
  }
  assert.deepEqual({ qualified, changed, rgi, notWords }, { qualified: 3961, changed: 1178, rgi: 3970, notWords: 2 });
  assert.equal(gen.emojiV.counts.shownQualified, 3961);
});

test("emoji-vectors.json shown: each pair by the display rule; showing never changes an id, for every admitted word of the vectors and 50,000 seeded random words", { skip }, (t) => {
  assert.equal(V.shown.length, 236);
  assert.equal(V.shown.filter(([w, sh]) => w !== sh).length, 167);
  assert.deepEqual(V.shown.map(([w]) => w), [...new Set(V.shown.map(([w]) => w))].sort(), "sorted by word, each once");
  for (const [w, sh] of V.shown) {
    assert.ok(sets.admitted.has(w), `${w} is in admitted`);
    assert.equal(hex(S.show(scalarsOf(w))), sh, w);
    assert.deepEqual(F.fold(scalarsOf(sh)), { ok: true, word: scalarsOf(w) }, w);
    // only U+FE0F is added
    assert.deepEqual(scalarsOf(sh).filter((c) => c !== VS16), scalarsOf(w), w);
  }
  // fold(show(word)) = word for every admitted word of the file, and every folded form
  let words = 0, grew = 0;
  const holds = (w) => {
    const shown = S.show(w);
    const back = F.fold(shown);
    if (!back.ok || !same(back.word, w)) assert.fail(`${U(w)} is shown as ${U(shown)}, which folds to ${back.ok ? U(back.word) : back.rule}`);
    words++;
    if (shown.length > w.length) grew++;
  };
  for (const h of V.admitted) holds(scalarsOf(h));
  for (const [, folded] of V.folds) holds(scalarsOf(folded));
  const inVectors = words;
  // and for random words the chain admits
  const pool = hurtPool(d, gen.word, gen.emojiKept);
  const rng = mulberry32((REMOVE_SEED ^ 0x53484f57) >>> 0);
  let drawn = 0;
  for (; words - inVectors < 50_000 && drawn < 2_000_000; drawn++) {
    const r = F.fold(drawn % 2 === 0 ? randomShaped(rng, pool) : randomHurt(rng, pool, { max: 10, tight: drawn % 4 === 1 }));
    if (r.ok && code(r.word) === 0) holds(r.word);
  }
  assert.equal(words - inVectors, 50_000, `${drawn} strings drawn`);
  t.diagnostic(`${inVectors} words of the vectors and 50,000 random words (${drawn} strings drawn); ${grew} of them are shown with U+FE0F; no counter-example`);
  assert.ok(grew > 5000, `${grew}`);
});

test("a joiner-free word: the twin's code is the plain rule's (length, ASCII, the table, NFC, the three shapes)", { skip }, () => {
  const refusedRows = foldData.refusedWord;
  const inTable = (c) => refusedRows.some(([a, b]) => a <= c && c <= b);
  const ok = new Set(Array.from(WORD_ASCII, (ch) => ch.charCodeAt(0)));
  /** The word rule without joiners, written the plain way from fold.json. */
  const plain = (s) => {
    const text = String.fromCodePoint(...s);
    const n = Buffer.byteLength(text);
    if (n === 0 || n > 255) return 1;
    for (const c of s) {
      if (c < 0x80 ? !ok.has(c) : inTable(c)) return c < 0x80 ? 3 : 7;
    }
    if (!same(F.nfc(s), s)) return 14;
    if (text.endsWith(".")) return 4;
    if (text.startsWith("-")) return 9;
    return /^0x[0-9a-f]{40}$/.test(text) ? 6 : 0;
  };
  const pool = hurtPool(d, gen.word, gen.emojiKept).filter((p) => !p.scalars.some(needsContext));
  const rng = mulberry32(SEARCH_SEED + 1);
  const seen = new Set();
  for (let n = 0; n < 60_000; n++) {
    const s = randomHurt(rng, pool, { max: 8, tight: n % 2 === 0 });
    const a = code(s), b = plain(s);
    if (a !== b) assert.fail(`${U(s)}: the twin says ${a}, the plain rule ${b}`);
    seen.add(a);
  }
  for (const c of [0, 3, 4, 7, 9, 14]) assert.ok(seen.has(c), `code ${c} reached`);
});

// ---- the curated vectors of the SDK

test("the curated vectors: six folds changed, each listed with its old and its new fold; an unlisted change stops the generator", { skip }, () => {
  const text = (cps) => String.fromCodePoint(...cps);
  assert.deepEqual(gen.curatedApplied.map((o) => o.note), ["Persian with ZWNJ (the fold removes it)", "ZWJ sequence (the fold removes the joiners)", "trade mark (folds to tm)", "Scotland flag (tag characters: refused)", "England flag (tag characters: refused)", "Wales flag (tag characters: refused)"]);
  for (const o of CURATED_OVERRIDES) {
    assert.deepEqual(F.fold(o.typed), { ok: true, word: o.now }, o.note);
    assert.notDeepEqual(o.was, o.now);
  }
  // the file itself is a byte-for-byte copy and still states the old folds
  const file = JSON.parse(readFileSync(join(REAL, "vectors.json"), "utf8")).vectors;
  assert.equal(file.find((v) => v.typed === "\u2122").folded, "tm");
  assert.equal(file.length, 75);
  const { curated, applied } = curatedNow(d.curated, F);
  assert.equal(applied.length, 6);
  assert.equal(curated.filter((v, i) => v.folded !== d.curated[i].folded).length, 6);
  assert.equal(curated.find((v) => v.typed === "\u2122").folded, "\u2122");
  // unchanged: a heart loses U+FE0F, a keycap keeps its digit and mark
  assert.equal(curated.find((v) => v.typed === text([HEART, VS16])).folded, text([HEART]));
  assert.equal(curated.find((v) => v.typed === text([0x31, VS16, KEYCAP])).folded, text([0x31, KEYCAP]));
  // the list is held to the file both ways
  assert.throws(() => curatedNow(d.curated, F, CURATED_OVERRIDES.slice(1)), /Persian with ZWNJ.* CURATED_OVERRIDES does not list it/);
  assert.throws(() => curatedNow(d.curated, F, [{ ...CURATED_OVERRIDES[2], was: [0x74] }, ...CURATED_OVERRIDES.filter((_, i) => i !== 2)]), /states another old fold than vectors\.json/);
  assert.throws(() => curatedNow(d.curated, F, [{ ...CURATED_OVERRIDES[2], now: [0x74, 0x6d] }, ...CURATED_OVERRIDES.filter((_, i) => i !== 2)]), /states another new fold than the reference/);
  assert.throws(() => curatedNow(d.curated, F, [...CURATED_OVERRIDES, { typed: [HEART, VS16], was: [HEART], now: [HEART], note: "heart" }]), /whose fold did not change/);
  assert.throws(() => curatedNow(d.curated, F, [...CURATED_OVERRIDES, CURATED_OVERRIDES[0]]), /names a typed word twice/);
});

// ---- the generator's stops, on the mini data

const sha = (s) => createHash("sha256").update(s).digest("hex");
/** A copy of the mini fixture with `edit(dir)` applied and SOURCES.json's hashes brought up to date. */
function miniCopy(edit) {
  const dir = mkdtempSync(join(tmpdir(), "unicode-word-"));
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

test("the generator stops when the data breaks what the context rule relies on (mini)", () => {
  const stops = (edit, why) => {
    const dir = miniCopy(edit);
    try {
      const r = spawnSync(process.execPath, [TOOL, "--root", dir, "--out", join(dir, "out")], { encoding: "utf8" });
      assert.equal(r.status, 1, `the generator did not stop: wanted ${why}`);
      assert.match(r.stderr, why);
      assert.equal(existsSync(join(dir, "out")), false, "nothing is written");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const data = (dir) => join(dir, "emoji", "emoji-data.txt");
  const joining = (dir) => join(dir, "extracted", "DerivedJoiningType.txt");
  stops((dir) => replaceIn(joining(dir), "200D ; C # x\n", "200C..200D ; T # x\n"), /U\+200C is in a JOINING row/);
  stops((dir) => replaceIn(data(dir), "1F600 ; Extended_Pictographic # x\n", "1F3FB ; Extended_Pictographic # x\n1F600 ; Extended_Pictographic # x\n"), /the skin tone U\+1F3FB is in PICTOGRAPH/);
  // the black flag out of PICTOGRAPH: it is then an emoji that only the emoji exception admits, which the
  // tripwire names before the context checks reach it
  stops((dir) => replaceIn(data(dir), "1F3F4 ; Extended_Pictographic # x\n", ""), /the kept emoji U\+1F3F4 is not one of the 31 of Unicode 18\.0\.0 \(EMOJI_KEPT_18\)/);
  stops((dir) => replaceIn(data(dir), "1F600 ; Extended_Pictographic # x\n", "1F1E6 ; Extended_Pictographic # x\n1F600 ; Extended_Pictographic # x\n"), /the regional indicator U\+1F1E6 is in PICTOGRAPH/);
  // a virama the word table refuses (here: one that NFKC_Casefold would change)
  stops((dir) => replaceIn(join(dir, "DerivedNormalizationProps.txt"), "0958 ; NFKC_CF; 0915 093C # x\n", "094D ; NFKC_CF; # x\n0958 ; NFKC_CF; 0915 093C # x\n"), /the virama U\+094D is refused by the word table/);
  // an RGI zwj sequence with an element rule R1 does not admit: the joiner stands after a letter, or before a
  // skin tone (the fold would remove such a joiner, and the generator says so instead of writing the vectors)
  stops((dir) => replaceIn(join(dir, "emoji", "emoji-zwj-sequences.txt"), "1F600 200D 1F600 ;", "0628 200D 1F600 ;"), /U\+0628 U\+200D U\+1F600 of the emoji files folds to U\+0628 U\+1F600: the fold took more than U\+FE0F from it, so rule R1 does not admit one of its joiners: a hole in the rule/);
  stops((dir) => replaceIn(join(dir, "emoji", "emoji-zwj-sequences.txt"), "1F600 200D 1F600 ;", "1F600 200D 1F3FB ;"), /U\+1F600 U\+200D U\+1F3FB of the emoji files folds to U\+1F600 U\+1F3FB: .* a hole in the rule/);
  // every emoji is a word character: an emoji a rule other than 5 or 6 refuses stops the generator, by name
  stops((dir) => replaceIn(data(dir), "00A9 ; Emoji # x\n", "00A9 ; Emoji # x\n200B ; Emoji # x\n"), /U\+200B has Emoji=Yes and the word table still refuses it, by a rule the emoji exception does not lift \(IGNORABLE, NEVER\)/);
  // the tripwire: a kept emoji that is not one of the 31 of this pin (here the hyphen U+2010, made an emoji)
  stops((dir) => replaceIn(data(dir), "00A9 ; Emoji # x\n", "00A9 ; Emoji # x\n2010 ; Emoji # x\n"), /the kept emoji U\+2010 is not one of the 31 of Unicode 18\.0\.0 \(EMOJI_KEPT_18\): the data changed, or the rule did/);
  // a sequence of the emoji files that is not a word, and is not a keycap of # or *
  stops((dir) => replaceIn(join(dir, "emoji", "emoji-sequences.txt"), "2194 FE0F ; Basic_Emoji ; x # x\n", "2194 FE0F ; Basic_Emoji ; x # x\n2010 FE0F ; Basic_Emoji ; x # x\n"), /U\+2010 U\+FE0F of the emoji files does not fold to an admitted word: the fold refuses it \(refused-character, U\+2010\)\. That is a hole in the rule/);
  // a parser's refusals
  stops((dir) => replaceIn(joining(dir), "0627 ; R # x\n", "0627 ; Q # x\n"), /DerivedJoiningType\.txt.*expected one value of/);
  stops((dir) => replaceIn(joining(dir), "# @missing: 0000..10FFFF; Non_Joining\n", ""), /DerivedJoiningType\.txt.*@missing/);
  stops((dir) => replaceIn(join(dir, "emoji", "emoji-sequences.txt"), "1F600 ; Basic_Emoji ; x # x\n", "1F600 ; Basic_Emoji ; x # x\n1F600 ; Basic_Emoji ; x # x\n"), /emoji-sequences\.txt.*sequence listed twice/);
  stops((dir) => replaceIn(join(dir, "emoji", "emoji-sequences.txt"), "; Emoji_Keycap_Sequence ; x # x\n0031", "; Keycaps ; x # x\n0031"), /emoji-sequences\.txt.*type "Keycaps"/);
  stops((dir) => replaceIn(join(dir, "emoji", "emoji-test.txt"), "00A9 ; unqualified # x\n", "00A9 ; half-qualified # x\n"), /emoji-test\.txt/);
});

test("the mini data: the twin and the fold from its tables; two kept emoji, one flag, one keycap listed apart", () => {
  const mini = run(MINI).gen;
  const v = JSON.parse(mini.files.get("emoji-vectors.json"));
  assert.deepEqual(mini.emojiKept, [0x2194, 0x24c2]);
  assert.ok(v.admitted.includes(hex([0x24c2])) && v.admitted.includes(hex(ENGLAND)) && v.admitted.includes(hex([FACE, ZWJ, FACE])));
  assert.ok(v.admitted.includes(hex([0x2194])) && v.admitted.includes(hex([FACE, ZWJ, 0x2194])), "an emoji whose category is a math symbol, alone and joined");
  assert.equal("symbolsRefused" in v, false);
  assert.deepEqual(v.keycapsRefused.words, [hex([0x23, KEYCAP])]);
  assert.ok(v.folds.some(([t, f]) => t === hex([0x24c2, VS16]) && f === hex([0x24c2])));
  assert.ok(v.refused15.includes(hex([0x61, ZWJ, 0x62])) && v.refused7.includes(hex([0x61, VS16, 0x62])));
  assert.equal(mini.chain.wordRefusal(hex([0x628, 0x64e, ZWNJ, 0x651, 0x628])), 0);
  assert.equal(mini.chain.wordRefusal(hex([0x627, ZWNJ, 0x628])), 15);
  assert.equal(mini.chain.wordRefusal(hex([0x915, 0x94d, ZWJ, 0x937])), 0);
  const facts = mini.files.get("emoji-facts.txt");
  assert.match(facts, /^Viramas \(canonical combining class 9\): 1 scalars\./m);
});
