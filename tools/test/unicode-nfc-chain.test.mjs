// SPDX-License-Identifier: MIT
// The chain's exact "this word is already NFC" check: NfcTables.sol and tables.json `nfc` (tools/unicode-tables.mjs),
// its JS twin tools/unicode/nfc-chain.mjs, and nfc-vectors.json. The twin reads only the packed tables; it must agree
// with two independent references (tools/test/unicode-nfc-ref.mjs): isNfcExact over nfc-check.json, and
// "NFC(s) == s" with NFC built only from fold.json. Any string on which they disagree fails the test and is printed.
// The answers of nfc-vectors.json are Unicode's, never the twin's: the tests here re-derive each conformance string's
// answer from NormalizationTest.txt's columns, and show the generator stopping on a wrong twin, on wrong tables, on a
// reference that fails the conformance file and on a file over the size limit.
//
// The real-data tests need the pinned Unicode files (tools/unicode/18.0.0/). When they are absent the tests FAIL: a
// checkout or a CI job without them has not checked the tables. Only EFS_UNICODE_REAL_DATA=skip skips them, for a
// person working on the parsers with the mini fixture alone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../unicode-tables.mjs";
import { ASCII_OK, MAX_DECOMPOSITION, MAYBE_START_18, NFC_VECTORS_MAX_BYTES, mulberry32, nfcPools, nfcTables, nfcVectors, randomScalars, wordRuleOk } from "../unicode/derive.mjs";
import { makeChainNfc } from "../unicode/nfc-chain.mjs";
import { makeFold, makeNfcCheck } from "./unicode-nfc-ref.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const TOOL = join(here, "..", "unicode-tables.mjs");
const MINI = join(here, "fixtures", "unicode-mini");
const REAL = join(here, "..", "unicode");
const pinned = existsSync(join(REAL, "18.0.0", "SOURCES.json"));
const skip = !pinned && process.env.EFS_UNICODE_REAL_DATA === "skip"
  ? "EFS_UNICODE_REAL_DATA=skip and tools/unicode/18.0.0/SOURCES.json is absent (tools/unicode/README.md)"
  : false;
const hexOf = (cps) => `0x${Buffer.from(String.fromCodePoint(...cps), "utf8").toString("hex")}`;
const U = (c) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;

/** Everything a check needs from one generator run. */
function setup(root) {
  const { d, gen } = run(root);
  const files = gen.files;
  const t = JSON.parse(files.get("tables.json"));
  const fold = JSON.parse(files.get("fold.json"));
  const nfcj = JSON.parse(files.get("nfc-check.json"));
  const chain = makeChainNfc({ props: t.nfc.props.packed, pairs: t.nfc.pairs.packed, byComposite: t.nfc.byComposite.packed });
  const F = makeFold(fold);
  const C = makeNfcCheck(nfcj);
  const admitted = (c) => (c < 0x80 ? ASCII_OK.has(c) : !gen.word(c));
  const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  /** The three verdicts on s; null when they agree, else a description. */
  const disagree = (s) => {
    const a = chain.isNfc(s);
    const b = C.isNfcExact(s);
    const c = eq(F.nfc(s), s);
    return a === b && b === c ? null : `${hexOf(s)} (${s.map(U).join(" ")}): twin ${a}, isNfcExact ${b}, fold NFC ${c}`;
  };
  return { d, gen, files, t, fold, chain, F, C, admitted, disagree };
}

/** Run the three-way comparison over strings; fail with the first disagreeing strings (never adjust, report). */
function compareAll(S, strings, label) {
  const bad = [];
  let nfc = 0;
  for (const s of strings) {
    const why = S.disagree(s);
    if (why) bad.push(why);
    else if (S.chain.isNfc(s)) nfc++;
  }
  assert.deepEqual(bad.slice(0, 20), [], `${label}: ${bad.length} disagreeing strings`);
  return { n: strings.length, nfc };
}

/** PROPS against the data, scalar by scalar: a covered scalar is refused or has exactly its row's values, no row
 *  covers an unassigned code point, and every admitted scalar reads (ccc, trail, flags) as computed here. */
function checkProps(S) {
  const { d, t, fold, chain, admitted } = S;
  const P = Buffer.from(t.nfc.props.packed.slice(2), "hex");
  const full = new Map(fold.decomposition);
  const maybeStart = new Set();
  const want = (c) => {
    const dec = full.get(c) ?? [c];
    const m = d.nfcQc.get(c) === "M" ? 1 : 0;
    const s = full.has(c) && d.ccc[dec[0]] === 0 && d.nfcQc.get(dec[0]) === "M" ? 2 : 0;
    if (s) maybeStart.add(c);
    return [d.ccc[c], d.ccc[dec[dec.length - 1]], m | s];
  };
  let prevHi = -1;
  for (let i = 0; i < P.length; i += 9) {
    const lo = P.readUIntBE(i, 3), hi = P.readUIntBE(i + 3, 3);
    const v = [P[i + 6], P[i + 7], P[i + 8]];
    assert.ok(lo > prevHi && hi >= lo, `PROPS sorted and disjoint at ${U(lo)}`);
    assert.ok(v.some((x) => x !== 0), `PROPS row ${U(lo)} is all zero`);
    prevHi = hi;
    for (let c = lo; c <= hi; c++) {
      assert.notEqual(d.gc[c], 0, `PROPS row ${U(lo)}..${U(hi)} covers the unassigned ${U(c)}`);
      if (admitted(c)) assert.deepEqual(v, want(c), `PROPS row ${U(lo)}..${U(hi)} at ${U(c)}`);
    }
  }
  for (let c = 0; c <= 0x10ffff; c++) {
    if (!admitted(c)) continue;
    const got = chain.propsOf(c);
    const w = want(c);
    if (got[0] !== w[0] || got[1] !== w[1] || got[2] !== w[2]) assert.fail(`${U(c)}: twin reads ${got}, want ${w}`);
  }
  return [...maybeStart].sort((a, b) => a - b);
}

/** PAIRS and BY_COMPOSITE against fold.json: the admitted primary composites, sorted; the index sorted by composite. */
function checkPairs(S) {
  const { t, fold, admitted, chain } = S;
  const Q = Buffer.from(t.nfc.pairs.packed.slice(2), "hex");
  const B = Buffer.from(t.nfc.byComposite.packed.slice(2), "hex");
  const pairs = [];
  for (let i = 0; i < Q.length; i += 9) pairs.push([Q.readUIntBE(i, 3), Q.readUIntBE(i + 3, 3), Q.readUIntBE(i + 6, 3)]);
  const want = fold.composition.filter(([a, b]) => admitted(a) && admitted(b));
  assert.deepEqual(pairs, want);
  for (const [a, b, x] of pairs) assert.ok(admitted(a) && admitted(b) && admitted(x), `${U(a)} ${U(b)} -> ${U(x)}`);
  const idx = [];
  for (let i = 0; i < B.length; i += 2) idx.push(B.readUInt16BE(i));
  assert.deepEqual([...idx].sort((a, b) => a - b), pairs.map((_, i) => i), "BY_COMPOSITE is a permutation of PAIRS");
  for (let i = 1; i < idx.length; i++) assert.ok(pairs[idx[i - 1]][2] < pairs[idx[i]][2], "BY_COMPOSITE sorted, composites unique");
  const full = new Map(fold.decomposition);
  const dec = (x) => {
    const i = chain.pairOf(x);
    return i < 0 ? [x] : [...dec(pairs[i][0]), pairs[i][1]];
  };
  for (const [, , x] of pairs) assert.deepEqual(dec(x), full.get(x), `${U(x)} decomposes through PAIRS`);
  for (const [c] of fold.decomposition) if (admitted(c)) assert.ok(chain.pairOf(c) >= 0, `${U(c)} is admitted and not a composite`);
  return pairs.length;
}

/** The three constants parsed back out of NfcTables.sol. */
function parseNfcTables(sol) {
  const out = {};
  const lines = sol.split("\n");
  for (const name of ["PROPS", "PAIRS", "BY_COMPOSITE"]) {
    let i = lines.findIndex((l) => l.includes(`bytes internal constant ${name} = `));
    assert.ok(i > 0, name);
    let hex = "";
    for (;; i++) {
      const code = lines[i].replace(/\/\/.*$/, "");
      hex += [...code.matchAll(/hex"([0-9a-f]*)"/g)].map((m) => m[1]).join("");
      if (code.includes(";")) break;
    }
    out[name] = `0x${hex}`;
  }
  return out;
}

function checkSol(S) {
  const sol = S.files.get("NfcTables.sol");
  assert.ok(sol.startsWith("// SPDX-License-Identifier: MIT\npragma solidity 0.8.37;\n"));
  assert.match(sol, /\nlibrary NfcTables \{\n/);
  assert.ok(sol.endsWith("}\n"));
  const p = parseNfcTables(sol);
  assert.equal(p.PROPS, S.t.nfc.props.packed);
  assert.equal(p.PAIRS, S.t.nfc.pairs.packed);
  assert.equal(p.BY_COMPOSITE, S.t.nfc.byComposite.packed);
  for (const k of ["props", "pairs", "byComposite"]) assert.ok(sol.includes(S.t.nfc[k].keccak256), k);
  for (const line of sol.split("\n")) {
    assert.ok(line.length <= 120, `over 120 columns: ${line}`);
    assert.ok(/^[\x20-\x7e]*$/.test(line), `not ASCII: ${line}`);
  }
}

/** The NormalizationTest c1..c5 strings whose scalars the word table all admits (ASCII: a word's 39 bytes). */
function normalizationStrings(S) {
  const seen = new Set();
  const out = [];
  for (const r of S.d.normTest) {
    for (const s of r.cols) {
      if (!s.every(S.admitted)) continue;
      const k = s.join(",");
      if (!seen.has(k)) {
        seen.add(k);
        out.push(s);
      }
    }
  }
  return out;
}

function fuzz(S, n, seed) {
  const pools = nfcPools(S.d, S.gen.nfcT);
  const rng = mulberry32(seed);
  const strings = [];
  for (let i = 0; i < n; i++) strings.push(randomScalars(rng, pools));
  return { strings, pools: Object.keys(pools) };
}

/** nfc-vectors.json: shape, the word rule, sorted and de-duplicated, and every verdict three ways. */
function checkVectors(S) {
  const v = JSON.parse(S.files.get("nfc-vectors.json"));
  assert.deepEqual(Object.keys(v), ["unicode", "note", "nfc", "notNfc"]);
  const seen = new Set();
  const decode = (h) => Array.from(Buffer.from(h.slice(2), "hex").toString("utf8"), (ch) => ch.codePointAt(0));
  const bad = [];
  for (const [key, verdict] of [["nfc", true], ["notNfc", false]]) {
    const list = v[key];
    for (let i = 0; i < list.length; i++) {
      const h = list[i];
      assert.match(h, /^0x([0-9a-f]{2})+$/);
      if (i) assert.ok(list[i - 1] < h, `${key} sorted and de-duplicated at ${h}`);
      assert.ok(!seen.has(h), `${h} in both lists`);
      seen.add(h);
      const s = decode(h);
      assert.equal(hexOf(s), h, `${h} is valid UTF-8`);
      assert.ok(wordRuleOk(s, S.admitted), `${h} fails the word rule`);
      const why = S.disagree(s);
      if (why) bad.push(why);
      else if (S.chain.isNfc(s) !== verdict) bad.push(`${h}: listed ${key}, twin says ${!verdict}`);
    }
  }
  assert.deepEqual(bad.slice(0, 20), [], `${bad.length} vectors disagree`);
  // Unicode's own answer for every conformance string, read here from the file's columns: c1, c2 and c3 are NFC
  // exactly when equal to c2, c4 and c5 exactly when equal to c4
  const nfc = new Set(v.nfc), notNfc = new Set(v.notNfc);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const conformance = new Set();
  for (const r of S.d.normTest) {
    const [c1, c2, c3, c4, c5] = r.cols;
    for (const [s, want] of [[c1, same(c1, c2)], [c2, true], [c3, same(c3, c2)], [c4, true], [c5, same(c5, c4)]]) {
      if (!wordRuleOk(s, S.admitted)) continue;
      const h = hexOf(s);
      conformance.add(h);
      assert.ok((want ? nfc : notNfc).has(h), `${h}: NormalizationTest.txt says ${want ? "NFC" : "not NFC"}`);
    }
  }
  const c = S.gen.nfcV.counts;
  assert.equal(c.conformance, conformance.size);
  assert.equal(c.words, v.nfc.length + v.notNfc.length);
  assert.equal(c.words, c.conformance + c.named - c.namedAlsoConformance + c.random, "the three sources add up");
  assert.equal(S.gen.nfcV.named.filter((n) => conformance.has(n.hex)).length, c.namedAlsoConformance);
  assert.ok(v.note.includes(`${c.words} words: the ${c.conformance} distinct strings of NormalizationTest.txt`), v.note);
  assert.ok(v.note.includes(`${c.named} named cases`) && v.note.includes(`${c.namedAlsoConformance} of which are also`) && v.note.includes(`${c.random} seeded random words`), v.note);
  assert.ok(Buffer.byteLength(S.files.get("nfc-vectors.json")) <= NFC_VECTORS_MAX_BYTES);
  return { nfc: v.nfc.length, notNfc: v.notNfc.length, conformance: conformance.size };
}

// ---- mini fixtures

test("NFC tables (mini): PROPS, PAIRS, BY_COMPOSITE, NfcTables.sol", () => {
  const S = setup(MINI);
  assert.deepEqual(checkProps(S), [], "the mini data has no maybe-start scalar");
  assert.equal(checkPairs(S), S.t.nfc.pairs.count);
  checkSol(S);
});

test("the twin agrees with both references (mini): NormalizationTest strings, 20,000 random strings, vectors", () => {
  const S = setup(MINI);
  const nt = compareAll(S, normalizationStrings(S), "mini NormalizationTest");
  assert.ok(nt.n > 0 && nt.nfc > 0 && nt.nfc < nt.n);
  compareAll(S, fuzz(S, 20_000, 7).strings, "mini fuzz");
  for (const [s, want] of [[[0xe9, 0x323], false], [[0xe9, 0x316], true], [[0x65, 0x301], false], [[0x1100, 0x1161], false],
    [[0xac00, 0x11a8], false], [[0xac01, 0x11a8], true], [[0x301, 0x323], false], [[0x323, 0x301], true], [[0x301], true]]) {
    assert.equal(S.chain.isNfc(s), want, s.map(U).join(" "));
  }
  checkVectors(S);
});

test("the generator stops unless the twin gives Unicode's answer on every vector (mini)", () => {
  const S = setup(MINI);
  const { d, gen, fold } = S;
  const t = gen.nfcT;
  const twin = S.chain;
  // as generated: passes, and is the committed body
  assert.equal(nfcVectors(d, t, fold).body, S.files.get("nfc-vectors.json"));
  // a twin wrong on one word (e U+0301, a named case): stops, and says which word
  const oneWrong = { isNfc: (s) => (s.length === 2 && s[0] === 0x65 && s[1] === 0x301 ? true : twin.isNfc(s)) };
  assert.throws(() => nfcVectors(d, t, fold, { chain: oneWrong }), /differs from Unicode on 1 of \d+ words; nothing is written\. First: 0x65cc81 \(U\+0065 U\+0301\): Unicode false, the twin true/);
  // a twin that skips the segment rule (the two-rule check, which misses U+00E9 U+0323): stops
  const twoRules = { isNfc: (s) => S.C.isNfcSimple(s) };
  assert.throws(() => nfcVectors(d, t, fold, { chain: twoRules }), /differs from Unicode on \d+ of \d+ words/);
  // a twin that admits everything, and one that refuses everything
  assert.throws(() => nfcVectors(d, t, fold, { chain: { isNfc: () => true } }), /differs from Unicode/);
  assert.throws(() => nfcVectors(d, t, fold, { chain: { isNfc: () => false } }), /differs from Unicode/);
  // the real twin over a wrong table: the class of U+0301 changed from 230 to 220 in PROPS
  const P = Buffer.from(t.json.props.packed.slice(2), "hex");
  let hit = false;
  for (let i = 0; i < P.length; i += 9) {
    if (P.readUIntBE(i, 3) <= 0x301 && 0x301 <= P.readUIntBE(i + 3, 3)) {
      assert.equal(P[i + 6], 230);
      P[i + 6] = 220;
      hit = true;
    }
  }
  assert.ok(hit, "U+0301 has a PROPS row");
  const wrongTable = { ...t, json: { ...t.json, props: { ...t.json.props, packed: `0x${P.toString("hex")}` } } };
  assert.throws(() => nfcVectors(d, wrongTable, fold), /differs from Unicode on \d+ of \d+ words/);
  // a reference that does not pass the conformance file is not trusted: one composition taken away
  const lessFold = { ...fold, composition: fold.composition.slice(1) };
  assert.throws(() => nfcVectors(d, t, lessFold), /the reference NFC \(nfc-reference\.mjs\) fails \d+ rows of NormalizationTest\.txt/);
  // a file over the size limit stops; nothing is sampled out
  assert.throws(() => nfcVectors(d, t, fold, { maxBytes: 5000 }), /over the limit of 5000 .* never drop strings/);
});

test("the generator's longest decomposition is the contract's buffer factor; a longer one stops the generator", () => {
  const sol = readFileSync(join(here, "..", "..", "src", "profiles", "TopicNfc.sol"), "utf8");
  const m = /uint256 private constant MAX_DECOMPOSITION = (\d+);/.exec(sol);
  assert.ok(m, "TopicNfc.sol declares MAX_DECOMPOSITION");
  assert.equal(Number(m[1]), MAX_DECOMPOSITION);
  assert.ok(sol.includes("new uint256[]((to - from) * MAX_DECOMPOSITION)"), "the segment buffer is sized by it");
  // a chain of composites five scalars deep (e, then four marks, each composite the last plus a mark)
  const S = setup(MINI);
  const d = { ...S.d, decomposition: new Map(S.d.decomposition), gc: S.d.gc.slice(), fce: S.d.fce.slice() };
  const letter = S.d.gc[0xe9];
  for (const [c, first, second] of [[0x1f01, 0xe9, 0x307], [0x1f02, 0x1f01, 0x308], [0x1f03, 0x1f02, 0x30a]]) {
    assert.equal(d.gc[c], 0, "unused in the mini data");
    d.gc[c] = letter;
    d.decomposition.set(c, { tag: null, mapping: [first, second] });
  }
  assert.throws(() => nfcTables(d, S.gen.word), /a PAIRS composite decomposes to 5 scalars, over 4 \(MAX_DECOMPOSITION of src\/profiles\/TopicNfc\.sol/);
  d.decomposition.delete(0x1f03);
  assert.equal(nfcTables(d, S.gen.word).maxDecomposition, 4);
});

test("the twin refuses malformed tables", () => {
  const S = setup(MINI);
  const ok = { props: S.t.nfc.props.packed, pairs: S.t.nfc.pairs.packed, byComposite: S.t.nfc.byComposite.packed };
  assert.throws(() => makeChainNfc({ ...ok, props: ok.props.slice(0, -2) }), /multiple of 9/);
  assert.throws(() => makeChainNfc({ ...ok, pairs: ok.pairs.toUpperCase() }), /hex/);
  assert.throws(() => makeChainNfc({ ...ok, byComposite: ok.byComposite.slice(0, -4) }), /byComposite has/);
});

// ---- the real Unicode 18.0.0 files

test("real data: PROPS, PAIRS, BY_COMPOSITE against the UCD; the twelve maybe-start scalars; NfcTables.sol; --check", { skip }, () => {
  const S = setup(REAL);
  assert.deepEqual(checkProps(S), MAYBE_START_18);
  assert.deepEqual(S.gen.nfcT.maybeStart, MAYBE_START_18);
  assert.equal(checkPairs(S), 499);
  checkSol(S);
  const r = spawnSync(process.execPath, [TOOL, "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /src\/profiles\/NfcTables\.sol: (absent, skipped|matches)/);
});

test("real data: the twin agrees with both references on every admitted NormalizationTest string", { skip }, () => {
  const S = setup(REAL);
  const r = compareAll(S, normalizationStrings(S), "NormalizationTest");
  process.stdout.write(`# NormalizationTest: ${r.n} distinct admitted strings, ${r.nfc} NFC\n`);
  assert.ok(r.n > 10_000);
});

test("real data: the twin agrees with both references on 300,000 seeded random strings", { skip }, () => {
  const S = setup(REAL);
  const { strings, pools } = fuzz(S, 300_000, 0x5eed);
  assert.deepEqual(pools, ["marks", "maybe", "firsts", "seconds", "composites", "maybeStart", "L", "V", "T", "LV", "LVT", "ascii"]);
  const r = compareAll(S, strings, "fuzz");
  process.stdout.write(`# fuzz: ${r.n} strings, ${r.nfc} NFC\n`);
  assert.ok(r.nfc > 10_000 && r.n - r.nfc > 10_000, "both verdicts are represented");
});

/** A string built to compose and reorder: a starter that begins a pair (or a Hangul L / LV, or a maybe-start
 *  scalar), then 0-7 scalars, each half the time a second that pairs with the starter, else a mark or any pool
 *  scalar. */
function targeted(S, n, seed) {
  const pools = nfcPools(S.d, S.gen.nfcT);
  const rng = mulberry32(seed);
  const pick = (xs) => xs[Math.floor(rng() * xs.length)];
  const seconds = new Map();
  for (const [a, b] of S.gen.nfcT.pairs) seconds.set(a, [...(seconds.get(a) ?? []), b]);
  const heads = [...pools.firsts, ...pools.composites, ...pools.maybeStart, ...pools.L, ...pools.LV];
  const out = [];
  for (let i = 0; i < n; i++) {
    const head = pick(heads);
    const s = [head];
    const k = Math.floor(rng() * 8);
    for (let j = 0; j < k; j++) {
      const r = rng();
      const sec = seconds.get(head) ?? (head >= 0x1100 && head <= 0x1112 ? pools.V : head >= 0xac00 ? pools.T : null);
      if (r < 0.5 && sec) s.push(pick(sec));
      else if (r < 0.75) s.push(pick(pools.marks));
      else s.push(pick(pools[pick(Object.keys(pools))]));
    }
    out.push(s);
  }
  return out;
}

test("real data: the twin agrees with both references on 300,000 strings built to compose and reorder", { skip }, () => {
  const S = setup(REAL);
  const r = compareAll(S, targeted(S, 300_000, 0x7a4), "targeted fuzz");
  process.stdout.write(`# targeted fuzz: ${r.n} strings, ${r.nfc} NFC\n`);
  assert.ok(r.nfc > 30_000 && r.n - r.nfc > 30_000, "both verdicts are well represented");
});

test("real data: nfc-vectors.json, every entry three ways, and the named cases", { skip }, () => {
  const S = setup(REAL);
  const c = checkVectors(S);
  process.stdout.write(`# nfc-vectors.json: ${c.nfc} nfc, ${c.notNfc} notNfc\n`);
  const v = JSON.parse(S.files.get("nfc-vectors.json"));
  const has = (cps, key) => assert.ok(v[key].includes(hexOf(cps)), `${cps.map(U).join(" ")} in ${key}`);
  has([0xe9, 0x323], "notNfc");
  has([0xe9, 0x316], "nfc");
  has([0xe9, 0x329], "nfc");
  has([0x1ebf, 0x329], "nfc");
  has([0x1ebf, 0x323], "notNfc");
  has([0x65, 0x301], "notNfc");
  has([0x65, 0x316, 0x301], "notNfc");
  has([0x65, 0x301, 0x316], "notNfc");
  has([0x65, 0x329, 0x301], "notNfc");
  has([0x301], "nfc");
  has([0x1100, 0x1161], "notNfc");
  has([0xac00, 0x11a8], "notNfc");
  has([0xac01, 0x11a8], "nfc");
  has([0x1100, 0x1100], "nfc");
  has([0x1100, 0x1161, 0x11a8], "notNfc");
  has([0x9c7, 0x9be], "notNfc");
  has([0x9cb], "nfc");
  for (const x of MAYBE_START_18) has([x], "nfc");
  const cjk = Array.from({ length: 85 }, (_, i) => 0x4e00 + i);
  has(cjk, "nfc");
  const named = S.gen.nfcV.named;
  assert.equal(named.filter((n) => n.what.includes("(after the starter it joins)") && !n.nfc).length, 12);
  assert.equal(named.filter((n) => n.what.includes("(after a starter it does not join)") && n.nfc).length, 12);
  const long = named.find((n) => n.what.includes("126 two-byte marks"));
  assert.equal(Buffer.from(long.hex.slice(2), "hex").length, 255);
  const longest = [...v.nfc, ...v.notNfc].reduce((m, h) => Math.max(m, (h.length - 2) / 2), 0);
  assert.equal(longest, 255);
  assert.equal(S.gen.nfcV.counts.random, 3000);
  assert.equal(S.gen.nfcV.counts.randomNfc, 1500);
  // the figures docs/DESIGN.md section 12.5 and the Solidity test state
  assert.deepEqual(S.gen.nfcV.counts, { words: 33813, nfc: 17698, notNfc: 16115, conformance: 30785, named: 58, namedAlsoConformance: 30, random: 3000, randomNfc: 1500, randomNotNfc: 1500, bytes: 835517 });
  assert.equal(c.conformance, 30785); // 22 more than before the kept emoji: each is a string of Part 1
});

test("the pinned Unicode files are present, or their absence is declared", () => {
  assert.ok(pinned || process.env.EFS_UNICODE_REAL_DATA === "skip", "tools/unicode/18.0.0/SOURCES.json is absent, so the tables are unchecked here; set EFS_UNICODE_REAL_DATA=skip only to work without the Unicode files on purpose");
});
