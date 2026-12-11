// SPDX-License-Identifier: MIT
// What a release records of the Unicode-derived tables (tools/release.mjs, `constants.topics`), and the three
// documents it carries from the generator: the NFC vectors (test/vectors/nfc.json), the fold data
// (test/vectors/fold.json) and the joiner, flag and emoji vectors (test/vectors/emoji.json). Kept apart from
// tools/release.mjs so that it reads no build and can be imported: tools/test/release-unicode.test.mjs runs it on
// the repository as it stands.
//
// A release names its inputs: the Unicode version, the data files of that version by sha-256 (and where and when
// each was downloaded: tools/unicode/<version>/SOURCES.json), Unicode's licence notice, and the keccak256 of each
// generated table. Everything named is checked to be what is on disk, so a release cannot name a file it was not
// made from:
//   - src/profiles/TopicTables.sol, NfcTables.sol and TopicContextTables.sol are the generator's output, byte for
//     byte;
//   - each data file, and the licence notice, has the size and sha-256 its pin records;
//   - the generator's committed outputs were made from those files (fold.json lists the hashes it was run on).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** The generator's files the chain compiles, as generated and as committed in src/profiles/. */
export const GENERATED_SOL = ["TopicTables.sol", "NfcTables.sol", "TopicContextTables.sol"];
/** The generator's NFC vector file, and the path a release carries it under. */
export const NFC_VECTORS = { from: "tools/unicode/out/nfc-vectors.json", to: "test/vectors/nfc.json" };

/** The generator's plain Unicode data (the fold, decompositions, classes, compositions and the code-point sets the
 *  word and text rules are derived from), and the path a release carries it under. A client that folds or checks a
 *  word off the chain loads this file, so it is a release document under the release digest, not a build output. */
export const FOLD_DATA = { from: "tools/unicode/out/fold.json", to: "test/vectors/fold.json" };

/** The generator's vectors for the joiner, flag and emoji rules of a word (docs/design/emoji-ids.md), and the path a
 *  release carries them under. The chain's Solidity tests, this repository's JS twin and an SDK's fold are all held
 *  to this one file. */
export const EMOJI_VECTORS = { from: "tools/unicode/out/emoji-vectors.json", to: "test/vectors/emoji.json" };

/** The emoji vectors document, byte for byte the generator's file. Its verdicts on stored words are those of the
 *  chain's JS twin over the packed tables (tools/unicode/word-chain.mjs) and its folds those of the reference fold
 *  over fold.json (tools/unicode/word-fold.mjs); tools/unicode/emoji.mjs states the named cases by hand. */
export function emojiVectorsDocument(root) {
  return readFileSync(join(root, EMOJI_VECTORS.from), "utf8");
}

/** The fold data document, byte for byte the generator's file. */
export function foldDataDocument(root) {
  return readFileSync(join(root, FOLD_DATA.from), "utf8");
}

/** The NFC vectors document, byte for byte the generator's file, so the vector directory holds everything a client
 *  checks itself against. Its answers are Unicode's (the conformance file's columns, and a textbook NFC checked
 *  against that file), never the chain's check: tools/unicode/README.md, "The NFC check". */
export function nfcVectorsDocument(root) {
  return readFileSync(join(root, NFC_VECTORS.from), "utf8");
}

/** `constants.topics.refused`, `.nfc` and `.unicodeSources` of a release, read and checked from `root`; and
 *  `context`, the same record for the two context tables (src/profiles/TopicContextTables.sol), which a release
 *  may name beside them. */
export function unicodeRecord(root) {
  const src = (rel) => readFileSync(join(root, rel), "utf8");
  for (const name of GENERATED_SOL) {
    const generated = `tools/unicode/out/${name}`, chain = `src/profiles/${name}`;
    assert.equal(src(chain), src(generated), `${chain} is not ${generated}: regenerate with node tools/unicode-tables.mjs and copy it`);
  }
  const t = JSON.parse(src("tools/unicode/out/tables.json"));
  const pinPath = `tools/unicode/${t.unicode}/SOURCES.json`;
  assert.ok(existsSync(join(root, pinPath)), `${pinPath} is missing: the release cannot name the Unicode files its tables were made from`);
  const pin = JSON.parse(src(pinPath));
  assert.equal(pin.unicode, t.unicode, `${pinPath} pins Unicode ${pin.unicode}, tools/unicode/out/tables.json was made from ${t.unicode}`);
  const onDisk = (f) => {
    const path = `tools/unicode/${t.unicode}/${f.name}`;
    assert.ok(existsSync(join(root, path)), `${path} is missing`);
    const buf = readFileSync(join(root, path));
    assert.equal(buf.length, f.bytes, `${path}: ${buf.length} bytes, ${pinPath} records ${f.bytes}`);
    assert.equal(sha256(buf), f.sha256, `${path}: its sha-256 is not the one ${pinPath} records`);
  };
  for (const f of pin.files) onDisk(f);
  assert.ok(pin.license, `${pinPath} records no licence notice (tools/unicode/README.md, "Inputs")`);
  onDisk(pin.license);
  // the committed outputs were generated from exactly these files
  const ran = JSON.parse(src("tools/unicode/out/fold.json")).sources.filter((s) => s.file.startsWith(`${t.unicode}/`));
  assert.deepEqual(ran.map((s) => [s.file, s.sha256]), pin.files.map((f) => [`${t.unicode}/${f.name}`, f.sha256]), `tools/unicode/out/fold.json was not generated from the files ${pinPath} pins: run node tools/unicode-tables.mjs`);
  const brief = ({ count, bytes, probes, keccak256 }) => ({ count, bytes, probes, keccak256 });
  return {
    refused: { unicode: t.unicode, format: t.format, word: { ...brief(t.word), ranges: t.word.ranges }, text: brief(t.text), source: "src/profiles/TopicTables.sol", generator: "tools/unicode-tables.mjs" },
    nfc: { unicode: t.unicode, props: brief(t.nfc.props), pairs: brief(t.nfc.pairs), byComposite: brief(t.nfc.byComposite), source: "src/profiles/NfcTables.sol", generator: "tools/unicode-tables.mjs", twin: "tools/unicode/nfc-chain.mjs", vectors: NFC_VECTORS.to },
    context: { unicode: t.unicode, pictograph: brief(t.context.pictograph), joining: brief(t.context.joining), code: { bytes: t.context.code.bytes, keccak256: t.context.code.keccak256 }, source: "src/profiles/TopicContextTables.sol", generator: "tools/unicode-tables.mjs", twin: "tools/unicode/word-chain.mjs", spec: "docs/design/emoji-ids.md", vectors: EMOJI_VECTORS.to },
    unicodeSources: {
      unicode: t.unicode,
      pin: pinPath,
      license: { name: pin.license.name, url: pin.license.url, sha256: pin.license.sha256 },
      files: pin.files.map((f) => ({ name: f.name, url: f.url, retrieved: f.retrieved, sha256: f.sha256, bytes: f.bytes })),
    },
  };
}
