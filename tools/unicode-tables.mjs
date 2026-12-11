// SPDX-License-Identifier: MIT
// One Unicode generator (tools/RELEASE.md, QUESTIONS item 53): from one pinned Unicode version's UCD text files,
// the chain's refused-character table for topic words (and its two variants), the text rule's refused set, the one
// combined table for Solidity (flags: word, text), the SDK's fold data and the vectors. Node built-ins only;
// deterministic; tools/unicode/README.md says what each output is for.
//
//   node tools/unicode-tables.mjs            generate into tools/unicode/out/
//   node tools/unicode-tables.mjs --check    fail when a committed output differs from a fresh run
//   node tools/unicode-tables.mjs --pin      write tools/unicode/18.0.0/SOURCES.json from the files present (once, by a
//                                            person who has checked the files against unicode.org)
//   node tools/unicode-tables.mjs --against src/profiles/TopicProfile.sol
//                                            print where the regenerated sets differ from a hand-written class table
// Options: --root <dir> (default tools/unicode: holds <version>/, left-to-sdk.json, vectors.json, SDK-INPUTS.json),
//          --out <dir> (default <root>/out).
//
// The generator refuses to run when an input file is missing, or its size or sha-256 differs from SOURCES.json (the
// UCD files) or SDK-INPUTS.json (the SDK's two files).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SDK_FILES, UCD_FILES, UNICODE, againstToday, generate, load, parseTodayTable } from "./unicode/derive.mjs";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** The first line each versioned UCD file carries (checked by --pin). emoji-data.txt and UnicodeData.txt carry none
 *  in this form. */
const HEADERS = {
  "DerivedCoreProperties.txt": `# DerivedCoreProperties-${UNICODE}.txt`,
  "PropList.txt": `# PropList-${UNICODE}.txt`,
  "DerivedNormalizationProps.txt": `# DerivedNormalizationProps-${UNICODE}.txt`,
  "CompositionExclusions.txt": `# CompositionExclusions-${UNICODE}.txt`,
  "NormalizationTest.txt": `# NormalizationTest-${UNICODE}.txt`,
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
  return { texts, sources };
}

/** --pin: SOURCES.json from the files present, after checking that each is there and carries its version header. */
export function pin(root) {
  const dataDir = join(root, UNICODE);
  const files = UCD_FILES.map((name) => {
    const path = join(dataDir, name);
    if (!existsSync(path)) throw new Error(`missing ${path}: place every file before pinning`);
    const buf = readFileSync(path);
    const want = HEADERS[name];
    if (want && buf.toString("utf8").split("\n", 1)[0] !== want) throw new Error(`${path}: first line is not ${JSON.stringify(want)}`);
    return { name, sha256: sha256(buf), bytes: buf.length };
  });
  const body = JSON.stringify({ unicode: UNICODE, files }, null, 2) + "\n";
  writeFileSync(join(dataDir, "SOURCES.json"), body);
  return body;
}

export function run(root) {
  const { texts, sources } = readInputs(root);
  const d = load(texts);
  return { d, gen: generate(d, sources) };
}

function main(argv) {
  const opt = { root: null, out: null, check: false, pin: false, against: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") opt.check = true;
    else if (a === "--pin") opt.pin = true;
    else if (a === "--root" || a === "--out" || a === "--against") {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      opt[a.slice(2)] = argv[++i];
    } else throw new Error(`unknown argument ${a}`);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(opt.root ?? join(here, "unicode"));
  const out = resolve(opt.out ?? join(root, "out"));
  if (opt.pin) {
    process.stdout.write(pin(root));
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
      for (const name of ["TopicTables.sol", "NfcTables.sol"]) {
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
