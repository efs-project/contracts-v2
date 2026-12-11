// SPDX-License-Identifier: MIT
// One Unicode generator (tools/RELEASE.md, QUESTIONS item 53): from one pinned Unicode version's UCD text files,
// the chain's refused-character table for topic words (and its two variants), the text rule's refused set, the one
// combined table for Solidity (flags: word, text), the SDK's fold data and the vectors. Node built-ins only;
// deterministic; tools/unicode/README.md says what each output is for.
//
//   node tools/unicode-tables.mjs            generate into tools/unicode/out/
//   node tools/unicode-tables.mjs --check    fail when a committed output differs from a fresh run
//   node tools/unicode-tables.mjs --pin --date <YYYY-MM-DD>
//                                            record the files present in tools/unicode/18.0.0/SOURCES.json, by a person
//                                            who has just downloaded them from unicode.org on that date: the first
//                                            time it writes each file's address, date, sha-256 and size; a later time
//                                            it requires every file to equal its record and adds the date to
//                                            `checkedAgain` (tools/unicode/README.md, "Inputs")
//   node tools/unicode-tables.mjs --against src/profiles/TopicProfile.sol
//                                            print where the regenerated sets differ from a hand-written class table
// Options: --root <dir> (default tools/unicode: holds <version>/, left-to-sdk.json, vectors.json, SDK-INPUTS.json),
//          --out <dir> (default <root>/out).
//
// The generator refuses to run when an input file is missing, or its size or sha-256 differs from SOURCES.json (the
// UCD files, and Unicode's licence notice when SOURCES.json records one) or SDK-INPUTS.json (the SDK's two files).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EMOJI_DIR_FILES, SDK_FILES, UCD_FILES, UNICODE, againstToday, generate, load, parseTodayTable } from "./unicode/derive.mjs";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Where Unicode publishes the files of a version, and its licence notice for them. UTS #51's three sequence files
 *  (EMOJI_DIR_FILES) are published beside the `ucd/` directory, under `emoji/`. */
export const UCD_BASE = `https://www.unicode.org/Public/${UNICODE}/ucd/`;
export const EMOJI_BASE = `https://www.unicode.org/Public/${UNICODE}/`;
export const urlOf = (name) => (EMOJI_DIR_FILES.includes(name) ? EMOJI_BASE : UCD_BASE) + name;
/** The version line of UTS #51's files: major and minor only (`# Version: 18.0`). */
const EMOJI_VERSION = `# Version: ${UNICODE.split(".").slice(0, 2).join(".")}`;
export const LICENSE_FILE = "LICENSE-UNICODE.txt";
export const LICENSE_URL = "https://www.unicode.org/license.txt";

/** What --pin checks inside each file before recording it: that the file says it is this version's.
 *  Six files name the version in their first line. emoji-data.txt does not: its first line is its name, and a
 *  `# Version: <version>` line stands in its header comment; the three sequence files of UTS #51 do the same with
 *  the major and minor numbers only (`# Version: 18.0`). UnicodeData.txt has no header at all, no version and no
 *  date, so nothing inside it can be checked this way: `null`. What pins it is its sha-256 in SOURCES.json, taken
 *  from a download a person made from the versioned address; and every run ties it to the versioned files, because
 *  the generator stops unless Full_Composition_Exclusion and NFC_Quick_Check of DerivedNormalizationProps.txt equal
 *  what UnicodeData.txt's decompositions and classes give, and unless the NFC built from UnicodeData.txt passes
 *  every row of NormalizationTest.txt (tools/unicode/derive.mjs, `checkDefinition` and `nfcVectors`). */
const VERSION_MARK = {
  "UnicodeData.txt": null,
  "DerivedCoreProperties.txt": { first: `# DerivedCoreProperties-${UNICODE}.txt` },
  "PropList.txt": { first: `# PropList-${UNICODE}.txt` },
  "DerivedNormalizationProps.txt": { first: `# DerivedNormalizationProps-${UNICODE}.txt` },
  "CompositionExclusions.txt": { first: `# CompositionExclusions-${UNICODE}.txt` },
  "emoji/emoji-data.txt": { first: "# emoji-data.txt", header: `# Version: ${UNICODE}` },
  "NormalizationTest.txt": { first: `# NormalizationTest-${UNICODE}.txt` },
  "extracted/DerivedJoiningType.txt": { first: `# DerivedJoiningType-${UNICODE}.txt` },
  "emoji/emoji-sequences.txt": { first: "# emoji-sequences.txt", header: EMOJI_VERSION },
  "emoji/emoji-zwj-sequences.txt": { first: "# emoji-zwj-sequences.txt", header: EMOJI_VERSION },
  "emoji/emoji-test.txt": { first: "# emoji-test.txt", header: EMOJI_VERSION },
};

function readJson(path) {
  if (!existsSync(path)) throw new Error(`missing ${path}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Read and verify every input; returns { texts, sources }. */
export function readInputs(root) {
  const dataDir = join(root, UNICODE);
  const pin = readJson(join(dataDir, "SOURCES.json"));
  if (pin.unicode !== UNICODE) throw new Error(`SOURCES.json pins Unicode ${pin.unicode}, the generator ${UNICODE}`);
  const names = pin.files.map((f) => f.name);
  if (JSON.stringify(names) !== JSON.stringify(UCD_FILES)) {
    throw new Error(`SOURCES.json lists ${JSON.stringify(names)}, expected exactly ${JSON.stringify(UCD_FILES)}`);
  }
  const sdk = readJson(join(root, "SDK-INPUTS.json"));
  const sdkNames = sdk.files.map((f) => f.name);
  if (JSON.stringify(sdkNames) !== JSON.stringify(SDK_FILES)) {
    throw new Error(`SDK-INPUTS.json lists ${JSON.stringify(sdkNames)}, expected exactly ${JSON.stringify(SDK_FILES)}`);
  }
  const texts = {};
  const sources = [];
  const verify = (path, name, f, shown) => {
    if (!existsSync(path)) throw new Error(`missing input ${path}`);
    const buf = readFileSync(path);
    if (buf.length !== f.bytes) throw new Error(`${path}: ${buf.length} bytes, pinned ${f.bytes}`);
    const h = sha256(buf);
    if (h !== f.sha256) throw new Error(`${path}: sha-256 ${h}, pinned ${f.sha256}`);
    texts[name] = buf.toString("utf8");
    sources.push({ file: shown, sha256: h });
  };
  for (const f of pin.files) verify(join(dataDir, f.name), f.name, f, `${UNICODE}/${f.name}`);
  for (const f of sdk.files) verify(join(root, f.name), f.name, f, f.name);
  // Unicode's licence notice travels with its data files: when the pin records one, it must be there, unchanged
  if (pin.license) {
    const path = join(dataDir, pin.license.name);
    if (!existsSync(path)) throw new Error(`missing ${path}: Unicode's licence notice must stay beside its data files`);
    const buf = readFileSync(path);
    if (buf.length !== pin.license.bytes || sha256(buf) !== pin.license.sha256) throw new Error(`${path}: differs from the copy SOURCES.json records`);
  }
  return { texts, sources };
}

/** --pin --date <YYYY-MM-DD>: record the files present, each checked to be there and to say it is this version's
 *  (VERSION_MARK). With no SOURCES.json it writes one: per file its name, the address it is published at, the date,
 *  its sha-256 and size; and the same for Unicode's licence notice when LICENSE-UNICODE.txt is beside the files.
 *  With a SOURCES.json it is a second check of a fresh download: every file must equal its record (a changed file
 *  is refused: Unicode does not change a published version, so that is a wrong download or a wrong record), and the
 *  date is added to `checkedAgain`. A licence notice not yet recorded is recorded with this date. */
export function pin(root, date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("--pin needs --date <YYYY-MM-DD>, the day the files were downloaded from unicode.org");
  const dataDir = join(root, UNICODE);
  const record = (path) => {
    const buf = readFileSync(path);
    return { buf, sha256: sha256(buf), bytes: buf.length };
  };
  const files = UCD_FILES.map((name) => {
    const path = join(dataDir, name);
    if (!existsSync(path)) throw new Error(`missing ${path}: place every file before pinning`);
    const { buf, ...hash } = record(path);
    const mark = VERSION_MARK[name];
    if (mark) {
      const lines = buf.toString("utf8").split("\n");
      if (lines[0] !== mark.first) throw new Error(`${path}: first line is not ${JSON.stringify(mark.first)}`);
      const header = lines.slice(0, lines.findIndex((l) => !l.startsWith("#")));
      if (mark.header && !header.includes(mark.header)) throw new Error(`${path}: its header has no line ${JSON.stringify(mark.header)}`);
    }
    return { name, url: urlOf(name), retrieved: date, ...hash };
  });
  const licensePath = join(dataDir, LICENSE_FILE);
  let license = null;
  if (existsSync(licensePath)) {
    const { buf, ...hash } = record(licensePath);
    license = { name: LICENSE_FILE, url: LICENSE_URL, retrieved: date, ...hash };
  }
  const pinPath = join(dataDir, "SOURCES.json");
  let out = { unicode: UNICODE, ...(license ? { license } : {}), files };
  if (existsSync(pinPath)) {
    const old = readJson(pinPath);
    if (old.unicode !== UNICODE) throw new Error(`SOURCES.json pins Unicode ${old.unicode}, the generator ${UNICODE}`);
    if (JSON.stringify(old.files.map((f) => f.name)) !== JSON.stringify(UCD_FILES)) throw new Error(`SOURCES.json does not list exactly ${JSON.stringify(UCD_FILES)}`);
    const again = (was, now, what) => {
      if (typeof was.retrieved !== "string") throw new Error(`${pinPath} records no download date for ${was.name}: delete it and pin again with the date of the first download`);
      if (was.sha256 !== now.sha256 || was.bytes !== now.bytes) throw new Error(`${what}: sha-256 ${now.sha256} (${now.bytes} bytes), recorded ${was.sha256} (${was.bytes} bytes): not the file that was pinned`);
      return { ...now, retrieved: was.retrieved, checkedAgain: [...new Set([...(was.checkedAgain ?? []), date])].sort() };
    };
    if (old.license && !license) throw new Error(`missing ${licensePath}, which SOURCES.json records`);
    out = { unicode: UNICODE };
    if (license) out.license = old.license ? again(old.license, license, licensePath) : license;
    out.files = files.map((f, i) => again(old.files[i], f, join(dataDir, f.name)));
  }
  const body = JSON.stringify(out, null, 2) + "\n";
  writeFileSync(pinPath, body);
  return body;
}

export function run(root) {
  const { texts, sources } = readInputs(root);
  const d = load(texts);
  return { d, gen: generate(d, sources) };
}

function main(argv) {
  const opt = { root: null, out: null, check: false, pin: false, against: null, date: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") opt.check = true;
    else if (a === "--pin") opt.pin = true;
    else if (a === "--root" || a === "--out" || a === "--against" || a === "--date") {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      opt[a.slice(2)] = argv[++i];
    } else throw new Error(`unknown argument ${a}`);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(opt.root ?? join(here, "unicode"));
  const out = resolve(opt.out ?? join(root, "out"));
  if (opt.pin) {
    process.stdout.write(pin(root, opt.date));
    return 0;
  }
  const { d, gen } = run(root);
  if (opt.against) {
    process.stdout.write(againstToday(d, gen, parseTodayTable(readFileSync(opt.against, "utf8"))));
    return 0;
  }
  if (opt.check) {
    const bad = [];
    for (const [name, body] of gen.files) {
      const path = join(out, name);
      if (!existsSync(path)) bad.push(`${name}: missing`);
      else if (readFileSync(path, "utf8") !== body) bad.push(`${name}: differs from a fresh run`);
    }
    if (!opt.root && !opt.out) {
      for (const name of ["TopicTables.sol", "NfcTables.sol", "TopicContextTables.sol"]) {
        const src = join(here, "..", "src", "profiles", name);
        if (!existsSync(src)) process.stdout.write(`src/profiles/${name}: absent, skipped\n`);
        else if (readFileSync(src, "utf8") !== gen.files.get(name)) bad.push(`src/profiles/${name}: differs from a fresh run`);
        else process.stdout.write(`src/profiles/${name}: matches\n`);
      }
    }
    if (bad.length) {
      process.stderr.write(`unicode-tables --check failed:\n${bad.map((b) => `  ${b}\n`).join("")}`);
      return 1;
    }
    process.stdout.write(`unicode-tables --check: ${gen.files.size} outputs match\n`);
    return 0;
  }
  mkdirSync(out, { recursive: true });
  for (const [name, body] of gen.files) writeFileSync(join(out, name), body);
  process.stdout.write(gen.files.get("summary.txt"));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`unicode-tables: ${e.message}\n`);
    process.exitCode = 1;
  }
}
