// SPDX-License-Identifier: MIT
// tools/release-unicode.mjs: what a release records of the Unicode-derived tables, and the three documents it
// carries from the generator (the NFC vectors, the fold data, the emoji vectors). It reads no build, so this runs it on the repository as it stands. Also here: tools/release.mjs must not
// use a top-level `const` before the line that declares it. `node --check` and the linter pass such a file, and it
// then stops with a ReferenceError only when run against a build, which no tools test does.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EMOJI_VECTORS, FOLD_DATA, GENERATED_SOL, NFC_VECTORS, emojiVectorsDocument, foldDataDocument, nfcVectorsDocument, unicodeRecord } from "../release-unicode.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const UCD = "tools/unicode/18.0.0";
const pinned = existsSync(join(root, UCD, "SOURCES.json"));
// As in the other Unicode tests: without the pinned files this is a failure, unless their absence is declared.
const real = { skip: !pinned && process.env.EFS_UNICODE_REAL_DATA === "skip" ? "EFS_UNICODE_REAL_DATA=skip: the Unicode files are absent" : false };

/** A copy of what unicodeRecord reads, for the tests that change one file of it. */
function copy(edit) {
  const dir = mkdtempSync(join(tmpdir(), "efs-release-unicode-"));
  for (const rel of [UCD, "tools/unicode/out", ...GENERATED_SOL.map((n) => `src/profiles/${n}`)]) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    cpSync(join(root, rel), join(dir, rel), { recursive: true });
  }
  edit(dir);
  return dir;
}
const refuses = (edit, message) => {
  const dir = copy(edit);
  try { assert.throws(() => unicodeRecord(dir), message); } finally { rmSync(dir, { recursive: true, force: true }); }
};

test("the release names the Unicode version, the eleven data files by sha-256, the licence notice and each table", real, () => {
  const r = unicodeRecord(root);
  const pin = JSON.parse(read(`${UCD}/SOURCES.json`));
  assert.deepEqual(Object.keys(r), ["refused", "nfc", "context", "unicodeSources"]);
  assert.deepEqual(GENERATED_SOL, ["TopicTables.sol", "NfcTables.sol", "TopicContextTables.sol"]);
  assert.equal(r.refused.unicode, "18.0.0");
  assert.equal(r.nfc.unicode, "18.0.0");
  assert.equal(r.nfc.vectors, "test/vectors/nfc.json");
  const s = r.unicodeSources;
  assert.equal(s.unicode, "18.0.0");
  assert.equal(s.pin, `${UCD}/SOURCES.json`);
  const UTS51 = ["emoji/emoji-sequences.txt", "emoji/emoji-zwj-sequences.txt", "emoji/emoji-test.txt"];
  assert.deepEqual(s.files.map((f) => f.name), ["UnicodeData.txt", "DerivedCoreProperties.txt", "PropList.txt", "DerivedNormalizationProps.txt", "CompositionExclusions.txt", "emoji/emoji-data.txt", "NormalizationTest.txt", "extracted/DerivedJoiningType.txt", ...UTS51]);
  for (const f of s.files) {
    assert.deepEqual(Object.keys(f), ["name", "url", "retrieved", "sha256", "bytes"]);
    const buf = readFileSync(join(root, UCD, f.name));
    assert.equal(f.sha256, sha256(buf), f.name);
    assert.equal(f.bytes, buf.length, f.name);
    assert.equal(f.url, `https://www.unicode.org/Public/18.0.0/${UTS51.includes(f.name) ? "" : "ucd/"}${f.name}`);
    assert.match(f.retrieved, /^\d{4}-\d{2}-\d{2}$/);
  }
  assert.deepEqual(s.files, pin.files.map(({ name, url, retrieved, sha256: h, bytes }) => ({ name, url, retrieved, sha256: h, bytes })));
  assert.deepEqual(s.license, { name: "LICENSE-UNICODE.txt", url: "https://www.unicode.org/license.txt", sha256: sha256(readFileSync(join(root, UCD, "LICENSE-UNICODE.txt"))) });
  // each table's hash is the generator's
  const t = JSON.parse(read("tools/unicode/out/tables.json"));
  assert.equal(r.refused.word.keccak256, t.word.keccak256);
  assert.equal(r.refused.text.keccak256, t.text.keccak256);
  for (const k of ["props", "pairs", "byComposite"]) assert.equal(r.nfc[k].keccak256, t.nfc[k].keccak256, k);
  // the context tables: the two tables, and the code of the contract that holds them
  assert.deepEqual(Object.keys(r.context), ["unicode", "pictograph", "joining", "code", "source", "generator", "twin", "spec", "vectors"]);
  assert.equal(r.context.pictograph.keccak256, t.context.pictograph.keccak256);
  assert.equal(r.context.joining.keccak256, t.context.joining.keccak256);
  assert.deepEqual(r.context.code, { bytes: 1 + t.context.pictograph.bytes + t.context.joining.bytes, keccak256: t.context.code.keccak256 });
  assert.equal(r.context.source, "src/profiles/TopicContextTables.sol");
  assert.equal(r.context.vectors, "test/vectors/emoji.json");
  for (const k of ["source", "twin", "spec"]) assert.ok(existsSync(join(root, r.context[k])), r.context[k]);
});

test("the release's fold data is the generator's, byte for byte, and the committed copy is current", real, () => {
  assert.equal(FOLD_DATA.to, "test/vectors/fold.json");
  const doc = foldDataDocument(root);
  assert.equal(doc, read("tools/unicode/out/fold.json"));
  assert.equal(read(FOLD_DATA.to), doc, "test/vectors/fold.json is not tools/unicode/out/fold.json: regenerate the release (tools/README.md)");
  const d = JSON.parse(doc);
  assert.equal(d.unicode, "18.0.0");
  // the fields a client's fold loads (sdk-v2 word-fold.ts); a field renamed or dropped here breaks that loader
  for (const k of ["nfkcCasefold", "decomposition", "ccc", "composition", "whiteSpace", "refusedWord", "refusedText", "leftToSdk", "unassigned", "never"]) assert.ok(k in d, `fold.json has no ${k}`);
  assert.equal(d.leftToSdk.length, 93);
  // the fields the word fold's three exceptions read (docs/design/emoji-ids.md section 3), added 2026-12-11
  for (const k of ["extendedPictographic", "joiningType", "emojiKept"]) assert.ok(k in d, `fold.json has no ${k}`);
  // what the fold does with each group of `never`, and the table the display rule reads (section 2.4), added
  // 2026-12-11: new keys beside the old ones, so a reader that ignores keys it does not know still loads the file
  for (const k of ["neverAction", "emojiPresentation"]) assert.ok(k in d, `fold.json has no ${k}`);
  assert.deepEqual(Object.keys(d), ["unicode", "notes", "sources", "nfkcCasefold", "decomposition", "ccc", "composition", "whiteSpace", "refusedWord", "refusedText", "leftToSdk", "unassigned", "never", "neverAction", "extendedPictographic", "emojiPresentation", "joiningType", "emojiKept"]);
  assert.deepEqual(Object.keys(d.never), ["controls", "privateUse", "surrogates", "bidiControls", "invisibles", "tagCharacters"]);
  assert.ok(Object.values(d.never).every((rows) => rows.every((r) => r.length === 2 && r[0] <= r[1])), "never keeps its shape: ranges by group");
  assert.deepEqual(d.neverAction, { controls: "refuse", privateUse: "refuse", surrogates: "refuse", bidiControls: "remove", invisibles: "remove", tagCharacters: "remove" });
  assert.equal(d.emojiPresentation.length, 80);
  assert.ok(d.emojiPresentation.every((r, i, a) => r.length === 2 && r[0] <= r[1] && (i === 0 || a[i - 1][1] + 1 < r[0])), "emojiPresentation has the shape of extendedPictographic: ascending ranges");
  assert.match(d.notes, /neverAction: .*"refuse" or "remove"/);
  assert.match(d.notes, /emojiPresentation: Emoji_Presentation, ranges from U\+0000/);
  assert.equal(d.extendedPictographic.length, 156);
  assert.equal(d.joiningType.length, 528);
  assert.ok(d.joiningType.every((r) => r.length === 3 && r[0] <= r[1] && ["D", "L", "R", "T"].includes(r[2])));
  assert.equal(d.emojiKept.length, 31);
  assert.match(d.notes, /wordContext: .*three exceptions \(docs\/design\/emoji-ids\.md/);
});

test("the release's emoji vector file is the generator's, byte for byte, and the committed copy is current", real, () => {
  assert.equal(EMOJI_VECTORS.to, "test/vectors/emoji.json");
  const doc = emojiVectorsDocument(root);
  assert.equal(doc, read("tools/unicode/out/emoji-vectors.json"));
  assert.equal(read(EMOJI_VECTORS.to), doc, "test/vectors/emoji.json is not tools/unicode/out/emoji-vectors.json: regenerate the release (tools/README.md)");
  const v = JSON.parse(doc);
  assert.equal(v.unicode, "18.0.0");
  assert.deepEqual(Object.keys(v), ["unicode", "note", "admitted", "refused15", "refused7", "mixed15", "mixed7", "folds", "foldRefuses", "namedFolds", "shown", "keycapsRefused"]);
  // the lists a Solidity test reads with vm.parseJsonBytesArray: flat arrays of 0x hex, sorted, no word twice
  const hex = /^0x([0-9a-f]{2})+$/;
  for (const k of ["admitted", "refused15", "refused7", "mixed15", "mixed7", "foldRefuses"]) {
    assert.ok(v[k].length > 0 && v[k].every((h) => hex.test(h)), k);
    assert.deepEqual(v[k], [...new Set(v[k])].sort(), `${k} is sorted and holds no word twice`);
  }
  assert.ok(v.folds.every((p) => p.length === 2 && hex.test(p[0]) && hex.test(p[1])));
  assert.deepEqual(v.folds.map((p) => p[0]), [...new Set(v.folds.map((p) => p[0]))].sort(), "folds is sorted by typed form, each once");
  // [word, shown] pairs of the display rule (docs/design/emoji-ids.md section 2.4): a few hundred at most
  const foldPairs = new Set(v.folds.map((p) => `${p[0]} ${p[1]}`));
  assert.ok(v.namedFolds.length > 60 && v.namedFolds.every((t) => t.length === 3 && typeof t[0] === "string" && t[0].length > 0 && foldPairs.has(`${t[1]} ${t[2]}`)), "every named fold is a pair of folds, with its name");
  assert.equal(new Set(v.namedFolds.map((t) => t[0])).size, v.namedFolds.length, "each name once");
  assert.ok(v.shown.length > 0 && v.shown.length <= 300 && v.shown.every((p) => p.length === 2 && hex.test(p[0]) && hex.test(p[1])));
  assert.deepEqual(v.shown.map((p) => p[0]), [...new Set(v.shown.map((p) => p[0]))].sort(), "shown is sorted by word, each once");
  const admitted = new Set(v.admitted);
  assert.ok(v.shown.every((p) => admitted.has(p[0])), "every word of shown is in admitted");
  const typedForms = new Set(v.folds.map((p) => p[0]));
  assert.ok(v.foldRefuses.every((h) => !typedForms.has(h)), "no typed word is in folds and in foldRefuses");
  // the release lists it among its shared documents, and writes it
  const release = read("tools/release.mjs");
  assert.match(release, /const SHARED_DOCS = \[[^\]]*"test\/vectors\/emoji\.json"/);
  assert.match(release, /^emit\(EMOJI_VECTORS\.to, emojiVectorsDocument\(root\)\);$/m);
});

test("the release's NFC vector file is the generator's, byte for byte, and the committed copy is current", real, () => {
  assert.equal(NFC_VECTORS.to, "test/vectors/nfc.json");
  const doc = nfcVectorsDocument(root);
  assert.equal(doc, read("tools/unicode/out/nfc-vectors.json"));
  assert.equal(read(NFC_VECTORS.to), doc, "test/vectors/nfc.json is not tools/unicode/out/nfc-vectors.json: regenerate the release (tools/README.md)");
  const v = JSON.parse(doc);
  assert.equal(v.unicode, "18.0.0");
  assert.ok(v.nfc.length > 0 && v.notNfc.length > 0);
});

test("a release is refused when a named input is not the one on disk", real, () => {
  const append = (rel) => (dir) => writeFileSync(join(dir, rel), `${readFileSync(join(dir, rel), "utf8")}\n`);
  refuses(append(`${UCD}/PropList.txt`), /PropList\.txt: \d+ bytes, tools\/unicode\/18\.0\.0\/SOURCES\.json records \d+/);
  refuses((dir) => { const p = join(dir, UCD, "PropList.txt"); const s = readFileSync(p, "utf8"); writeFileSync(p, s.replace("White_Space", "White_Spade")); }, /PropList\.txt: its sha-256 is not the one/);
  refuses((dir) => rmSync(join(dir, UCD, "NormalizationTest.txt")), /NormalizationTest\.txt is missing/);
  refuses((dir) => rmSync(join(dir, UCD, "SOURCES.json")), /SOURCES\.json is missing: the release cannot name the Unicode files/);
  refuses((dir) => rmSync(join(dir, UCD, "LICENSE-UNICODE.txt")), /LICENSE-UNICODE\.txt is missing/);
  refuses(append(`${UCD}/LICENSE-UNICODE.txt`), /LICENSE-UNICODE\.txt: \d+ bytes/);
  refuses((dir) => { const p = join(dir, UCD, "SOURCES.json"); const j = JSON.parse(readFileSync(p, "utf8")); delete j.license; writeFileSync(p, JSON.stringify(j)); }, /records no licence notice/);
  refuses(append("src/profiles/NfcTables.sol"), /src\/profiles\/NfcTables\.sol is not tools\/unicode\/out\/NfcTables\.sol/);
  refuses(append("src/profiles/TopicTables.sol"), /src\/profiles\/TopicTables\.sol is not tools\/unicode\/out\/TopicTables\.sol/);
  refuses(append("src/profiles/TopicContextTables.sol"), /src\/profiles\/TopicContextTables\.sol is not tools\/unicode\/out\/TopicContextTables\.sol/);
  refuses((dir) => rmSync(join(dir, UCD, "emoji", "emoji-zwj-sequences.txt")), /emoji-zwj-sequences\.txt is missing/);
  refuses(append(`${UCD}/extracted/DerivedJoiningType.txt`), /DerivedJoiningType\.txt: \d+ bytes/);
  // outputs generated from other files than the pinned ones
  refuses((dir) => {
    const p = join(dir, "tools/unicode/out/fold.json");
    const j = JSON.parse(readFileSync(p, "utf8"));
    j.sources[0].sha256 = "0".repeat(64);
    writeFileSync(p, JSON.stringify(j));
  }, /fold\.json was not generated from the files .*SOURCES\.json pins/);
});

/** Top-level `const` names of a module that a top-level statement reads on an earlier line than the declaration.
 *  Top-level statements run in order, so such a read throws "Cannot access 'x' before initialization", but only when
 *  the line runs: `node --check` passes the file. A plain text scan, with these limits: it looks only at lines that
 *  start in column 0 (the first line of a top-level statement; indented lines may hold a local of the same name), it
 *  skips what follows `=>` on the line (a body that runs when called) and the bodies of top-level functions, and it
 *  reads `${...}` inside a template literal as code. */
function earlyUses(text) {
  // whole-line comments first (one may hold "/*", as in a path), then block comments, keeping the line numbers
  const lines = text.replace(/^[ \t]*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).split("\n");
  const declared = new Map();
  lines.forEach((l, i) => {
    const m = /^const (\w+) = /.exec(l) ?? /^const [{[] ?([\w, ]+?) ?[}\]] = /.exec(l);
    if (m) for (const n of m[1].split(/, ?/)) if (!declared.has(n)) declared.set(n, i);
  });
  const code = (l) => l
    .replace(/`(?:[^`\\]|\\.)*`/g, (t) => [...t.matchAll(/\$\{([^}]*)\}/g)].map((x) => `(${x[1]})`).join(" ") || '""')
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
    .replace(/\/\/.*$/, "")
    .replace(/=>.*$/, "");
  const early = [];
  let inFunction = false;
  lines.forEach((raw, i) => {
    if (/^(async )?function /.test(raw)) { inFunction = !/\}\s*$/.test(raw); return; }
    if (inFunction) { if (raw === "}") inFunction = false; return; }
    if (!/^[A-Za-z]/.test(raw)) return;
    const l = code(raw);
    for (const [name, at] of declared) if (i < at && new RegExp(`(?<![\\w.$])${name}(?![\\w$]|\\s*:)`).test(l)) early.push(`line ${i + 1}: \`${name}\` is declared at line ${at + 1}`);
  });
  return { declared, early };
}

test("tools/release.mjs reads no top-level const before the line that declares it", () => {
  // the scan finds the shape that stopped the release on this line of work: a helper called above its declaration
  const broken = ['import x from "y";', "const emit = (rel, text) => { out[rel] = text; };", 'emit("a.json", src("b.json"));', "if (go) {", "  const src = 1;", "}", "// src is used below", "const src = (rel) => read(rel);", "const late = (rel) => other(rel);", "const other = src;"].join("\n");
  assert.deepEqual(earlyUses(broken).early, ["line 3: `src` is declared at line 8"]);
  const { declared, early } = earlyUses(read("tools/release.mjs"));
  for (const name of ["o", "CHECK", "emit", "plan", "src", "topicTables", "constants"]) assert.ok(declared.has(name), `the scan finds the declaration of ${name}`);
  assert.deepEqual(early, []);
});
