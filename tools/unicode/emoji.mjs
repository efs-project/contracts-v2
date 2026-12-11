// SPDX-License-Identifier: MIT
// Emoji, flags and joiners in a word (docs/design/emoji-ids.md): the vectors that bind the chain's word check, an
// SDK's fold and this repository's two implementations (emoji-vectors.json), the facts the rule rests on
// (emoji-facts.txt), and the pool of scalars the random searches draw from. Pure: everything comes from the parsed
// Unicode data `d` and from the two implementations handed in, the chain's twin (tools/unicode/word-chain.mjs, over
// the packed tables) and the reference fold (tools/unicode/word-fold.mjs, over fold.json's plain data).
import { GC } from "./ucd.mjs";
import { hex4, mulberry32, rangesOf, utf8Hex } from "./ranges.mjs";
import { BLACK_FLAG, TAG_END, ZWJ, ZWNJ, isFlagTag } from "./word-chain.mjs";

const U = (c) => `U+${hex4(c)}`;
const Us = (cps) => cps.map(U).join(" ");
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const hexOf = (cps) => `0x${utf8Hex(cps)}`;
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const VS16 = 0xfe0f, VS15 = 0xfe0e, KEYCAP = 0x20e3;
/** A flag's tag characters for a subdivision code written in ASCII (`gbsct`), without the black flag or the end. */
const tags = (code) => Array.from(code, (ch) => 0xe0000 + ch.charCodeAt(0));
/** U+1F3F4, the tag characters of `code`, U+E007F. */
export const flag = (code) => [BLACK_FLAG, ...tags(code), TAG_END];
/** The flag of England with a capital tag letter E in third place: the one word of `refused15` that holds a second
 *  kind of fault (emojiVectors says why). */
export const CAPITAL_FLAG = [BLACK_FLAG, ...tags("gb"), 0xe0045, ...tags("ng"), TAG_END];

function stop(msg) {
  throw new Error(`emoji vectors: ${msg}`);
}

/** The largest emoji-vectors.json the generator writes, in bytes (a Solidity test parses the whole file in one
 *  call). A file over it stops the generator. */
export const EMOJI_VECTORS_MAX_BYTES = 1_500_000;
/** The seed of the random words and folds of emoji-vectors.json ("EMJI"). */
export const EMOJI_VECTORS_SEED = 0x454d4a49;

/** The most random strings one search of emojiVectors draws. Unicode 18.0.0 fills every quota within a tenth of
 *  it (tools/test/unicode-word.test.mjs checks the quotas are full); a small data set may not fill them, and the
 *  file's note states the counts reached. */
const RANDOM_TRIES = 100_000;

/** `n` elements of `list`, evenly spaced, the first always among them. */
const spread = (list, n) => (list.length <= n ? list.slice() : Array.from({ length: n }, (_, k) => list[Math.floor((k * list.length) / n)]));

/** The pool the random searches draw from: [{ name, weight, tight, scalars }]. Built to hurt the context rule and
 *  the fold: pictographs (assigned, reserved, and one the word table refuses if the data has one), skin tones, both joiners, both
 *  emoji variation selectors, tag characters of every kind, regional indicators, every virama, letters of each
 *  joining class, Transparent marks (admitted ones, and some the table refuses), Latin letters and the rest of a
 *  word's ASCII, combining marks that compose, the kept emoji, capitals, compatibility characters, Hangul jamo, and
 *  scalars no word may hold. `tight` marks the categories a word can be made of: a draw from those alone gives
 *  admitted words often enough to fill a vector file. A category with no scalar in the data is left out. `kept` is
 *  the generator's list of kept emoji (fold.json's emojiKept). */
export function hurtPool(d, word, kept) {
  const admitted = (c) => c < 0x80 || !word(c);
  const all = (pred) => {
    const out = [];
    for (let c = 0x80; c <= 0x10ffff; c++) if (pred(c)) out.push(c);
    return out;
  };
  const joining = (k) => all((c) => d.joiningType[c] === k && d.gc[c] !== GC.Cn);
  const transparent = joining(4);
  // a pictograph the word table refuses, when the data has one (at 18.0.0 there is none: every assigned pictograph
  // is a word character)
  const refusedPictograph = all((c) => d.extPict[c] === 1 && d.gc[c] !== GC.Cn && word(c)).slice(0, 1);
  const pool = [
    { name: "pictographs", weight: 14, tight: true, scalars: [0xa9, 0x2620, 0x2640, 0x2764, 0x1f308, 0x1f3f3, 0x1f466, 0x1f467, 0x1f468, 0x1f469, 0x1f525, 0x1f600, 0x1f9d1, 0x1fc00, 0x2194, ...refusedPictograph] },
    { name: "the black flag", weight: 4, tight: true, scalars: [BLACK_FLAG] },
    { name: "skin tones", weight: 5, tight: true, scalars: range(0x1f3fb, 0x1f3ff) },
    { name: "U+200D", weight: 12, tight: true, scalars: [ZWJ] },
    { name: "U+200C", weight: 9, tight: true, scalars: [ZWNJ] },
    { name: "variation selectors", weight: 5, tight: false, scalars: [VS16, VS16, VS15] },
    { name: "tag digits and small tag letters", weight: 7, tight: true, scalars: [...tags("gbsctenwlu"), ...tags("019")] },
    { name: "the end tag", weight: 3, tight: true, scalars: [TAG_END] },
    { name: "other tag characters", weight: 2, tight: false, scalars: [0xe0001, 0xe0020, 0xe0041, 0xe0047, 0xe005a, 0xe007b, 0xe007e] },
    { name: "regional indicators", weight: 3, tight: true, scalars: [0x1f1e6, 0x1f1e7, 0x1f1ec, 0x1f1ef, 0x1f1f5, 0x1f1fa, 0x1f1ff] },
    { name: "viramas", weight: 6, tight: true, scalars: all((c) => d.ccc[c] === 9) },
    { name: "Indic letters", weight: 4, tight: true, scalars: [0x915, 0x937, 0x9a4, 0xd28, 0xdbb, 0x1000, 0x1780] },
    { name: "Dual_Joining letters", weight: 6, tight: true, scalars: spread(joining(1).filter(admitted), 40) },
    { name: "Left_Joining letters", weight: 2, tight: true, scalars: joining(2).filter(admitted) },
    { name: "Right_Joining letters", weight: 4, tight: true, scalars: spread(joining(3).filter(admitted), 30) },
    { name: "letters that do not join, and a Join_Causing one", weight: 2, tight: false, scalars: [0x621, 0x640, 0x674, 0x710].filter((c) => d.gc[c] !== GC.Cn) },
    { name: "Transparent marks the table admits", weight: 6, tight: true, scalars: spread(transparent.filter(admitted), 48) },
    { name: "Transparent scalars the table refuses", weight: 2, tight: false, scalars: spread(transparent.filter((c) => !admitted(c) && c !== VS16 && c !== VS15 && !(c >= 0xe0000 && c <= 0xe0fff)), 16) },
    { name: "Latin letters and a word's other ASCII", weight: 6, tight: true, scalars: [0x61, 0x62, 0x65, 0x69, 0x78, 0x7a, 0x31, 0x39, 0x2d, 0x2e, 0x5f] },
    { name: "marks that compose", weight: 4, tight: false, scalars: [0x301, 0x308, 0x323, 0x327, 0x93c, 0x9be, 0x3099] },
    { name: "kept emoji", weight: 4, tight: true, scalars: kept },
    { name: "capitals", weight: 4, tight: false, scalars: [0x41, 0x45, 0x5a, 0xc9, 0x3a3, 0x1e9e, 0x130] },
    { name: "compatibility characters", weight: 4, tight: false, scalars: [0xa8, 0xbd, 0x2126, 0x2460, 0x3392, 0xfb01, 0xff21, 0x1f1, 0xfdfa] },
    { name: "Hangul", weight: 3, tight: false, scalars: [0x1100, 0x1161, 0x11a8, 0xac00, 0xac01] },
    { name: "ASCII a word refuses, and the keycap mark", weight: 2, tight: false, scalars: [0x23, 0x2a, 0x20, KEYCAP] },
    { name: "scalars no word holds, and unassigned ones", weight: 3, tight: false, scalars: [0x85, 0xac, 0x34f, 0x200b, 0x200e, 0x2065, 0xe000, 0xfffd, 0x378, 0xe0000, 0xe01f0] },
  ];
  return pool.filter((p) => p.scalars.length > 0);
}

/** A random string of 1 to `max` scalars: each from a category chosen by weight (among the `tight` ones only when
 *  `tight`), uniformly within it. */
export function randomHurt(rng, pool, { max = 12, tight = false } = {}) {
  const cats = tight ? pool.filter((p) => p.tight) : pool;
  const total = cats.reduce((n, p) => n + p.weight, 0);
  const n = 1 + Math.floor(rng() * max);
  const out = [];
  for (let i = 0; i < n; i++) {
    let w = rng() * total;
    let cat = cats[cats.length - 1];
    for (const p of cats) {
      if (w < p.weight) {
        cat = p;
        break;
      }
      w -= p.weight;
    }
    out.push(cat.scalars[Math.floor(rng() * cat.scalars.length)]);
  }
  return out;
}

/** A random string built from the shapes the rules admit, then, half the time, damaged in one place: 1 to 3 pieces,
 *  each an emoji sequence (pictographs, some with a skin tone, joined by U+200D), a flag (some joined to a
 *  pictograph), joining letters around U+200C with Transparent marks between, a letter and a virama and a joiner, or
 *  a few scalars of any kind; the damage removes a scalar, inserts or puts one from the whole pool, or swaps two
 *  neighbours. So a search meets many strings that are wholly in context, and many that are one step from it. A
 *  category the pool lacks gives a Latin letter. */
export function randomShaped(rng, pool) {
  const int = (n) => Math.floor(rng() * n);
  const from = (name) => {
    const p = pool.find((x) => x.name === name);
    return p ? p.scalars[int(p.scalars.length)] : 0x61;
  };
  const anyScalar = () => {
    const p = pool[int(pool.length)];
    return p.scalars[int(p.scalars.length)];
  };
  const person = () => (int(3) === 0 ? [from("pictographs"), from("skin tones")] : [from("pictographs")]);
  const marks = () => Array.from({ length: int(3) }, () => from("Transparent marks the table admits"));
  const flagOf = () => [BLACK_FLAG, ...Array.from({ length: 3 + int(5) }, () => from("tag digits and small tag letters")), TAG_END];
  const pieces = [
    () => {
      const out = person();
      for (let k = int(4); k > 0; k--) out.push(ZWJ, ...person());
      return out;
    },
    () => (int(3) === 0 ? [...flagOf(), ZWJ, from("pictographs")] : flagOf()),
    () => [from(int(4) === 0 ? "Left_Joining letters" : "Dual_Joining letters"), ...marks(), ZWNJ, ...marks(), from(int(2) === 0 ? "Right_Joining letters" : "Dual_Joining letters")],
    () => [from("Indic letters"), from("viramas"), int(2) === 0 ? ZWJ : ZWNJ, ...(int(3) === 0 ? [] : [from("Indic letters")])],
    () => Array.from({ length: 1 + int(3) }, anyScalar),
  ];
  const out = [];
  for (let k = 1 + int(3); k > 0; k--) out.push(...pieces[int(pieces.length)]());
  if (int(2) === 0) {
    const at = int(out.length);
    const how = int(4);
    if (how === 0 && out.length > 1) out.splice(at, 1);
    else if (how === 1) out.splice(at, 0, anyScalar());
    else if (how === 2) out[at] = anyScalar();
    else if (at + 1 < out.length) [out[at], out[at + 1]] = [out[at + 1], out[at]];
  }
  return out;
}

/** The scalars of canonical combining class 9. */
export const viramasOf = (d) => {
  const out = [];
  for (let c = 0; c <= 0x10ffff; c++) if (d.ccc[c] === 9) out.push(c);
  return out;
};

/** emoji-facts.txt: what the context rule and the fold rest on, stated from the pinned data. */
export function emojiFacts(d, { UNICODE, nameOf, word, kept, keptBy, foldOf, vectors }) {
  const lines = [`Unicode ${UNICODE}: the facts the word rule's joiner, flag and emoji handling rests on (tools/unicode-tables.mjs;`, "docs/design/emoji-ids.md section 4). Generated; do not edit.", ""];
  const count = (rs) => rs.reduce((n, [a, b]) => n + b - a + 1, 0);
  const list = (rs) => rs.map(([a, b]) => `  ${U(a)}${a === b ? "" : `..${U(b)}`} (${b - a + 1})`);
  const viramas = viramasOf(d);
  lines.push(`Viramas (canonical combining class 9): ${viramas.length} scalars. Each is admitted by the word table and reads as class 9 from`, "NfcTables.PROPS, where the chain looks for one before a joiner (checked):");
  for (const c of viramas) lines.push(`  ${U(c)} ${nameOf(c)}`);
  lines.push(
    "",
    `Kept emoji: ${kept.length} scalars. An emoji of a word is a scalar above U+007F with Emoji=Yes; the word table admits every`,
    "one, and the fold maps every one to itself. These are the ones the word table's definition would refuse without",
    "that rule, by rule 6 (NFKC_Casefold would change it) or by rule 5 (its general category is punctuation or a math",
    "symbol). After each, the rule, and what NFKC_Casefold would make of it where it would change it:",
  );
  for (const c of kept) {
    const f = foldOf(c);
    const changed = !(f.length === 1 && f[0] === c);
    lines.push(`  ${U(c)} ${nameOf(c)} (${keptBy(c)}${changed ? `; NFKC_Casefold: ${Us(f) || "removed"}` : ""})`);
  }
  const refusedEmoji = [];
  for (let c = 0x80; c <= 0x10ffff; c++) if (d.emoji[c] === 1 && word(c)) refusedEmoji.push(c);
  if (refusedEmoji.length !== 0) throw new Error(`emoji facts: the word table refuses the emoji ${refusedEmoji.map(U).join(" ")}`);
  lines.push("", "Emoji the word table refuses (Emoji=Yes above U+007F): none (checked).");
  const pictUnassigned = rangesOf((c) => d.extPict[c] === 1 && d.gc[c] === GC.Cn, 0, 0x10ffff);
  const pictAll = rangesOf((c) => d.extPict[c] === 1, 0, 0x10ffff);
  lines.push(
    "",
    `(i) Extended_Pictographic: ${count(pictAll)} code points in ${pictAll.length} ranges (the PICTOGRAPH table). Of them ${count(pictUnassigned)} are unassigned`,
    `(General_Category Cn), in ${pictUnassigned.length} ranges. The word table admits an unassigned code point, and the context rule reads`,
    "PICTOGRAPH alone, so each of these is a word character today and joins as a pictograph does, and keeps that",
    "reading in this Realm whatever a later Unicode version assigns there:",
    ...list(pictUnassigned),
  );
  const diUnassigned = rangesOf((c) => d.di[c] === 1 && d.gc[c] === GC.Cn, 0, 0x10ffff);
  const diMapped = diUnassigned.every(([a, b]) => range(a, b).every((c) => (d.nfkcCf.get(c) ?? [c]).length === 0));
  const diRefused = diUnassigned.every(([a, b]) => range(a, b).every((c) => word(c)));
  lines.push(
    "",
    `(ii) Unassigned code points with Default_Ignorable_Code_Point: ${count(diUnassigned)} in ${diUnassigned.length} ranges. NFKC_Casefold maps`,
    `every one of them to nothing: ${diMapped ? "yes" : "NO"} (so the fold deletes it from a typed word, without refusing: none is in fold.json's`,
    `\`never\`, which holds assigned code points only). The word table refuses every one of them (rule 2): ${diRefused ? "yes" : "NO"}. So no`,
    "stored word holds one, and \"a word equals its own fold\" holds for them as for every other code point:",
    ...list(diUnassigned),
  );
  if (vectors) {
    const c = vectors.counts;
    lines.push(
      "",
      `The emoji files: ${c.rgi} RGI sequences (emoji-sequences.txt ${c.sequences}, emoji-zwj-sequences.txt ${c.zwjSequences}) and ${c.test} lines of`,
      `emoji-test.txt; ${c.typed} distinct typed forms in all. ${c.rgiAdmitted} of the RGI sequences fold to an admitted word; the`,
      `other ${c.rgiKeycaps} are the keycaps of # and * (ASCII a word refuses: code 3).`,
      `Two different RGI sequences that fold to one word: ${c.rgiMergedPairs} pairs. Typed forms of emoji-test.txt that fold to the word of`,
      `another typed form: ${c.mergedPairs} pairs in ${c.mergedGroups} words, every pair differing only by U+FE0F (checked).`,
    );
  }
  return lines.join("\n") + "\n";
}

/** emoji-vectors.json. `chain` is the twin (makeChainWord), `F` the reference fold (makeWordFold), `word(c)` the
 *  word table. Every verdict on a stored word is the twin's, every fold the reference's, and each named case also
 *  states its answer by hand: a difference stops the generator. `opts.maxBytes` replaces the size limit (tests). */
export function emojiVectors(d, { UNICODE, chain, F, word, kept }, opts = {}) {
  const lists = { admitted: new Set(), refused15: new Set(), refused7: new Set(), mixed15: new Set(), mixed7: new Set(), foldRefuses: new Set() };
  const folds = new Map(); // typed hex -> folded hex
  const assigned = (cps) => cps.every((c) => c < 0x80 || d.gc[c] !== GC.Cn);

  /** The twin's verdict on a stored word, filed: 0 admitted; 15 or 7 under `refused` when the word has that one
   *  kind of fault and no other, else under `mixed` (the code is then that of the first refused scalar in scan
   *  order). Any other code is returned and not filed. */
  function store(cps, as = null) {
    const h = hexOf(cps);
    const code = chain.wordRefusal(h);
    if (code === 0) lists.admitted.add(h);
    else if (code === 15 || code === 7) {
      const f = chain.faults(cps);
      const others = f.ascii || f.nfc || f.shape || (code === 15 ? f.table : f.context);
      lists[as ?? `${others ? "mixed" : "refused"}${code}`].add(h);
    }
    return code;
  }
  /** The reference fold of a typed word, filed: a refusal before the mapping under `foldRefuses`; a fold the chain
   *  admits under `folds` and `admitted`. A fold must be its own fold, and the chain may refuse it only for its
   *  length, its ASCII or its shape: anything else stops the generator. */
  function foldOf(typed) {
    const r = F.fold(typed);
    if (!r.ok && r.rule !== "refused-character") {
      lists.foldRefuses.add(hexOf(typed));
      return { ...r, code: null };
    }
    if (!r.ok) {
      const code = r.word.length ? chain.wordRefusal(hexOf(r.word)) : 1;
      if (code !== 7 && code !== 3) stop(`the fold refuses ${Us(typed)} for ${U(r.char)}, and the chain's code for its result is ${code}, not 7`);
      return { ...r, code };
    }
    const again = F.fold(r.word);
    if (!again.ok || !same(again.word, r.word)) stop(`the fold of ${Us(typed)} is ${Us(r.word)}, which is not its own fold`);
    const code = r.word.length ? chain.wordRefusal(hexOf(r.word)) : 1;
    if (![0, 1, 3, 4, 6, 9].includes(code)) stop(`the fold of ${Us(typed)} is ${Us(r.word)}, which the chain refuses with code ${code}`);
    if (code === 0) {
      folds.set(hexOf(typed), hexOf(r.word));
      lists.admitted.add(hexOf(r.word));
    }
    return { ...r, code };
  }

  // ---- every sequence of the three emoji files
  const rgi = [...d.sequences, ...d.zwjSequences];
  const typedForms = new Map(); // key -> { cps, rgi: bool }
  for (const s of rgi) typedForms.set(s.cps.join(" "), { cps: s.cps, rgi: true });
  for (const s of d.emojiTest) if (!typedForms.has(s.cps.join(" "))) typedForms.set(s.cps.join(" "), { cps: s.cps, rgi: false });
  const keycaps = { words: new Set(), typed: [] };
  const byFold = new Map(); // folded hex -> [{ cps, rgi }]
  const counts = { sequences: d.sequences.length, zwjSequences: d.zwjSequences.length, rgi: rgi.length, test: d.emojiTest.length, typed: typedForms.size, rgiAdmitted: 0, rgiKeycaps: 0 };
  for (const t of typedForms.values()) {
    const r = foldOf(t.cps);
    const pair = () => [hexOf(t.cps), hexOf(r.word)];
    if (r.ok && r.code === 0) {
      if (t.rgi) counts.rgiAdmitted++;
    } else if (r.ok && r.code === 3 && (t.cps[0] === 0x23 || t.cps[0] === 0x2a) && t.cps.at(-1) === KEYCAP) {
      keycaps.words.add(hexOf(r.word));
      keycaps.typed.push(pair());
      if (t.rgi) counts.rgiKeycaps++;
    } else {
      stop(`${Us(t.cps)} of the emoji files does not fold to an admitted word: ${r.ok ? `its fold ${Us(r.word)} is refused with code ${r.code}` : `the fold refuses it (${r.rule}, ${U(r.char)})`}. That is a hole in the rule (docs/design/emoji-ids.md section 6)`);
    }
    const key = hexOf(r.word);
    if (!byFold.has(key)) byFold.set(key, []);
    byFold.get(key).push(t);
  }
  // the fold takes nothing from a sequence of the emoji files but U+FE0F: every joiner and every tag character
  // of it stays, so rule R1 and the flag rule admit every one (a joiner the rule did not admit would be removed)
  for (const t of typedForms.values()) {
    const r = F.fold(t.cps);
    if (!same(r.word, t.cps.filter((c) => c !== VS16))) stop(`${Us(t.cps)} of the emoji files folds to ${Us(r.word)}: the fold took more than U+FE0F from it, so rule R1 does not admit one of its joiners: a hole in the rule`);
    const at = chain.wordContext(r.word);
    if (at >= 0) stop(`${Us(t.cps)} of the emoji files folds to ${Us(r.word)}, whose scalar at index ${at} the context rule does not admit: a hole in the rule`);
  }
  // and, said of the data alone: each element of an RGI zwj sequence starts with a pictograph, and holds after it
  // only a skin tone, U+FE0F or a flag's tag characters
  for (const s of d.zwjSequences) {
    let first = true;
    for (const c of s.cps) {
      if (c === ZWJ) first = true;
      else if (first) {
        if (d.extPict[c] !== 1) stop(`the RGI sequence ${Us(s.cps)} has an element that starts with ${U(c)}, which is not a pictograph: rule R1 does not admit it`);
        first = false;
      } else if (!((c >= 0x1f3fb && c <= 0x1f3ff) || c === VS16 || isFlagTag(c) || c === TAG_END)) {
        stop(`the RGI sequence ${Us(s.cps)} holds ${U(c)} inside an element: rule R1 does not admit it`);
      }
    }
  }

  // no two typed forms fold to one word unless they differ only by U+FE0F
  const bare = (cps) => cps.filter((c) => c !== VS16).join(" ");
  let mergedGroups = 0, mergedPairs = 0, rgiMergedPairs = 0;
  for (const [key, group] of byFold) {
    if (group.length < 2) continue;
    mergedGroups++;
    mergedPairs += (group.length * (group.length - 1)) / 2;
    const n = group.filter((g) => g.rgi).length;
    rgiMergedPairs += (n * (n - 1)) / 2;
    for (const g of group) if (bare(g.cps) !== bare(group[0].cps)) stop(`${Us(g.cps)} and ${Us(group[0].cps)} fold to one word (${key}) and differ by more than U+FE0F`);
  }
  Object.assign(counts, { mergedGroups, mergedPairs, rgiMergedPairs });
  // ---- named cases: each states its answer by hand
  const named = [];
  /** A stored word and the code the chain must give it. */
  const stored = (cps, want, what, { unassigned = false, as = null } = {}) => {
    if (!unassigned && !assigned(cps)) return;
    const code = store(cps, as);
    if (code !== want) stop(`named word "${what}" (${Us(cps)}): the twin says ${code}, stated ${want}`);
    named.push({ kind: "stored", what, hex: hexOf(cps), code });
  };
  /** A stored word that ends in bytes that are not UTF-8 (`tail`, hex), after a joiner or a tag character out of
   *  context. The scan meets that scalar first, and its look-ahead reads nothing at or past the malformed byte, so
   *  the code is 15 and not 2. Filed under `mixed15`: the word has two kinds of fault. */
  const cutShort = (cps, tail, what) => {
    if (!assigned(cps)) return;
    const h = hexOf(cps) + tail;
    const code = chain.wordRefusal(h);
    if (code !== 15) stop(`named word "${what}" (${Us(cps)} then 0x${tail}): the twin says ${code}, stated 15`);
    if (chain.wordRefusal(`0x${tail}`) !== 2) stop(`named word "${what}": 0x${tail} alone is not malformed`);
    lists.mixed15.add(h);
    named.push({ kind: "stored", what, hex: h, code });
  };
  /** A typed word and its fold (`want` null: the fold refuses it before mapping). */
  const typed = (cps, want, what) => {
    if (!assigned(cps) || (want !== null && !assigned(want))) return;
    const r = foldOf(cps);
    if (want === null) {
      if (r.ok || r.rule === "refused-character") stop(`named fold "${what}" (${Us(cps)}): stated refused, the fold gives ${Us(r.word)}`);
      named.push({ kind: "foldRefuses", what, hex: hexOf(cps), rule: r.rule });
      return;
    }
    if (!r.ok || !same(r.word, want)) stop(`named fold "${what}" (${Us(cps)}): the fold gives ${r.ok ? Us(r.word) : `a refusal (${r.rule})`}, stated ${Us(want)}`);
    named.push({ kind: "fold", what, hex: hexOf(cps), folded: hexOf(r.word), code: r.code });
  };
  /** Two stored words that must be different words, both admitted. */
  const differ = (a, b, what) => {
    if (!assigned(a) || !assigned(b)) return;
    if (store(a) !== 0 || store(b) !== 0 || hexOf(a) === hexOf(b)) stop(`named pair "${what}": not two different admitted words`);
    named.push({ kind: "differ", what, hex: hexOf(a), other: hexOf(b) });
  };

  const MAN = 0x1f468, WOMAN = 0x1f469, GIRL = 0x1f467, FACE = 0x1f600, HEART = 0x2764, FIRE = 0x1f525;
  const WHITE_FLAG = 0x1f3f3, RAINBOW = 0x1f308, SKULL = 0x2620;
  const ENGLAND = flag("gbeng"), SCOTLAND = flag("gbsct"), WALES = flag("gbwls");
  // flags
  stored([BLACK_FLAG], 0, "the black flag alone");
  stored(ENGLAND, 0, "the flag of England");
  stored(SCOTLAND, 0, "the flag of Scotland");
  stored(WALES, 0, "the flag of Wales");
  differ(ENGLAND, SCOTLAND, "England and Scotland");
  differ(ENGLAND, WALES, "England and Wales");
  differ(SCOTLAND, WALES, "Scotland and Wales");
  for (const [f, n] of [[ENGLAND, "England"], [SCOTLAND, "Scotland"], [WALES, "Wales"]]) differ(f, [BLACK_FLAG], `${n} and the bare black flag`);
  stored(flag("usca"), 0, "the flag of California (usca): valid, and no vendor draws it");
  stored(flag("001"), 0, "a flag of three tag digits (the fewest tag characters)");
  stored(flag("gbabcde"), 0, "a flag of seven tag characters (the most)");
  stored([...ENGLAND, ...SCOTLAND], 0, "two flags in a row");
  stored([...SCOTLAND, ZWJ, RAINBOW], 0, "a flag, a joiner, a pictograph (the joiner stands after the end tag)");
  stored([BLACK_FLAG, ...tags("gbeng")], 15, "a flag with no end tag");
  // The acceptance list files this word under refused15. It holds a scalar of the word table too (the capital), so
  // by the rule of the lists it would be mixed15; its code is 15 whether a capital tag letter is asked of the
  // context rule or of the table, because the scan meets the two small tag letters first.
  stored(CAPITAL_FLAG, 15, "a flag with a capital tag letter after two small ones", { as: "refused15" });
  stored([BLACK_FLAG, ...tags("gb"), TAG_END], 15, "a flag with 2 tag characters");
  stored([BLACK_FLAG, ...tags("gbenglan"), TAG_END], 15, "a flag with 8 tag characters");
  stored([BLACK_FLAG, TAG_END], 15, "the end tag directly after the black flag");
  stored([0x61, ...tags("gbeng"), TAG_END], 15, "tag characters after a Latin letter");
  stored([FACE, ...tags("gbeng"), TAG_END], 15, "tag characters after a pictograph that is not the black flag");
  stored([WHITE_FLAG, ...tags("gbeng"), TAG_END], 15, "tag characters after the white flag");
  stored([...tags("gbeng"), TAG_END], 15, "tag characters first in a word");
  stored([...ENGLAND, ...tags("gb")], 15, "tag characters after a whole flag");
  stored([BLACK_FLAG, 0xe0047, ...tags("beng"), TAG_END], 7, "a flag whose first tag character is a capital (a scalar of the word table: it is not one the context rule is asked about)");
  typed(ENGLAND, ENGLAND, "the flag of England, typed");
  typed(SCOTLAND, SCOTLAND, "the flag of Scotland, typed");
  typed(WALES, WALES, "the flag of Wales, typed");
  typed(flag("usca"), flag("usca"), "the flag of California, typed");
  typed([BLACK_FLAG, ...tags("gbeng")], null, "a flag with no end tag, typed");
  typed([BLACK_FLAG, ...tags("gb"), 0xe0045, ...tags("ng"), TAG_END], null, "a flag with a capital tag letter, typed");
  typed([BLACK_FLAG, ...tags("gb"), TAG_END], null, "a flag with 2 tag characters, typed");
  typed([BLACK_FLAG, ...tags("gbenglan"), TAG_END], null, "a flag with 8 tag characters, typed");
  typed([0x61, ...tags("gbeng"), TAG_END], null, "tag characters after a Latin letter, typed");
  typed([FACE, ...tags("gbeng"), TAG_END], null, "tag characters after another pictograph, typed");
  typed([BLACK_FLAG, VS16, ...tags("gbeng"), TAG_END], null, "U+FE0F between the black flag and its tag characters, typed");
  typed([BLACK_FLAG, ZWJ, SKULL, VS16], [BLACK_FLAG, ZWJ, SKULL], "the pirate flag, typed");
  // the rainbow flag, a family, a heart, a keycap
  typed([WHITE_FLAG, VS16, ZWJ, RAINBOW], [WHITE_FLAG, ZWJ, RAINBOW], "the rainbow flag, typed");
  typed([WHITE_FLAG, VS16, RAINBOW], [WHITE_FLAG, RAINBOW], "the white flag then a rainbow, typed");
  differ([WHITE_FLAG, ZWJ, RAINBOW], [WHITE_FLAG, RAINBOW], "the rainbow flag and the white flag then a rainbow");
  typed([MAN, ZWJ, WOMAN, ZWJ, GIRL], [MAN, ZWJ, WOMAN, ZWJ, GIRL], "a family, typed");
  differ([MAN, ZWJ, WOMAN, ZWJ, GIRL], [MAN, WOMAN, GIRL], "a family and its separate people");
  stored([MAN, 0x1f3fb, ZWJ, WOMAN, 0x1f3fd, ZWJ, GIRL, 0x1f3ff], 0, "a family with skin tones");
  typed([MAN, 0x1f3fb, ZWJ, WOMAN, 0x1f3fd, ZWJ, GIRL, 0x1f3ff], [MAN, 0x1f3fb, ZWJ, WOMAN, 0x1f3fd, ZWJ, GIRL, 0x1f3ff], "a family with skin tones, typed");
  typed([HEART, VS16], [HEART], "a heart with U+FE0F, typed");
  typed([HEART], [HEART], "a heart without U+FE0F, typed");
  typed([HEART, VS15], [HEART], "a heart with U+FE0E, typed");
  typed([HEART, VS16, ZWJ, FIRE], [HEART, ZWJ, FIRE], "a heart on fire, typed (U+FE0F stands before the joiner)");
  typed([0x31, VS16, KEYCAP], [0x31, KEYCAP], "keycap one, typed");
  stored([0x31, KEYCAP], 0, "keycap one");
  stored([FACE, ZWJ, 0x1fc00], 0, "a pictograph joined to a reserved code point of the emoji blocks", { unassigned: true });
  // U+FE0F anywhere
  stored([HEART, VS16], 7, "U+FE0F after a pictograph");
  stored([VS16, HEART], 7, "U+FE0F first");
  stored([0x61, VS16, 0x62], 7, "U+FE0F between two Latin letters");
  stored([0x628, VS16, 0x628], 7, "U+FE0F between two Arabic letters");
  stored([0x31, VS16, KEYCAP], 7, "U+FE0F inside a keycap");
  stored([MAN, ZWJ, WOMAN, VS16], 7, "U+FE0F last, after a joined pair");
  stored([HEART, VS15], 7, "U+FE0E after a pictograph");
  // U+200D out of context
  stored([0x61, ZWJ, 0x62], 15, "U+200D between two Latin letters");
  stored([0x61, ZWNJ, 0x62], 15, "U+200C between two Latin letters");
  typed([0x61, ZWJ, 0x62], [0x61, 0x62], "U+200D between two Latin letters, typed");
  typed([0x61, ZWNJ, 0x62], [0x61, 0x62], "U+200C between two Latin letters, typed");
  stored([FACE, ZWJ, 0x61], 15, "U+200D between a pictograph and a Latin letter");
  stored([0x61, ZWJ, FACE], 15, "U+200D between a Latin letter and a pictograph");
  stored([MAN, ZWJ, ZWJ, WOMAN], 15, "U+200D doubled between two pictographs");
  stored([ZWJ, WOMAN], 15, "U+200D first");
  stored([MAN, ZWJ], 15, "U+200D last, after a pictograph");
  stored([ZWJ], 15, "U+200D alone");
  stored([ZWNJ], 15, "U+200C alone");
  stored([MAN, ZWNJ, WOMAN], 15, "U+200C between two pictographs");
  stored([0x61, 0x1f3fd, ZWJ, WOMAN], 15, "U+200D after a skin tone that follows a Latin letter");
  stored([0x1f3fd, ZWJ, WOMAN], 15, "U+200D after a skin tone that is first");
  stored([0x1f3fb, 0x1f3fd, ZWJ, WOMAN], 15, "U+200D after a skin tone that follows a skin tone");
  stored([WOMAN, ZWJ, 0x1f3fd], 15, "U+200D before a skin tone");
  stored([0x1f1e6, ZWJ, WOMAN], 15, "U+200D after a regional indicator");
  stored([WOMAN, ZWJ, 0x1f1e6], 15, "U+200D before a regional indicator");
  stored([WOMAN, ZWJ, BLACK_FLAG, ...tags("gbsct"), TAG_END], 0, "a pictograph joined to a flag");
  cutShort([MAN, ZWJ], "f09f91", "U+200D after a pictograph, then a pictograph cut short: the joiner is refused before the malformed byte is");
  cutShort([0x628, ZWNJ], "ff", "U+200C after an Arabic letter, then a byte that is not UTF-8");
  cutShort([BLACK_FLAG, ...tags("gbeng")], "f3a081", "a flag whose end tag is cut short");
  typed([FACE, ZWJ, 0x61], [FACE, 0x61], "U+200D between a pictograph and a Latin letter, typed");
  typed([MAN, ZWJ, ZWJ, WOMAN], [MAN, WOMAN], "U+200D doubled between two pictographs, typed (both fail and both go)");
  // joiners in a word of letters
  const PERSIAN = [0x645, 0x6cc, ZWNJ, 0x62e, 0x648, 0x627, 0x647, 0x645];
  stored(PERSIAN, 0, "a Persian word with U+200C");
  typed(PERSIAN, PERSIAN, "a Persian word with U+200C, typed");
  differ(PERSIAN, PERSIAN.filter((c) => c !== ZWNJ), "a Persian word with U+200C and the same letters without it");
  stored([0x915, 0x94d, ZWJ, 0x937], 0, "a Devanagari conjunct with U+200D after the virama");
  typed([0x915, 0x94d, ZWJ, 0x937], [0x915, 0x94d, ZWJ, 0x937], "a Devanagari conjunct with U+200D after the virama, typed");
  stored([0x915, 0x94d, ZWNJ, 0x937], 0, "U+200C after a virama");
  typed([0x915, 0x94d, ZWNJ, 0x937], [0x915, 0x94d, ZWNJ, 0x937], "U+200C after a virama, typed");
  differ([0x915, 0x94d, ZWJ, 0x937], [0x915, 0x94d, 0x937], "a conjunct with U+200D and the same letters without it");
  stored([0xd28, 0xd4d, ZWJ], 0, "U+200D last, directly after a virama (a Malayalam chillu in its older spelling)");
  stored([0x915, 0x94d, ZWNJ], 0, "U+200C last, directly after a virama");
  stored([0x915, 0x94d, ZWJ, ZWNJ, 0x937], 15, "U+200C directly after U+200D");
  stored([0x915, 0x94d, ZWNJ, ZWJ, 0x937], 15, "U+200D directly after U+200C");
  stored([0x628, ZWNJ, ZWNJ, 0x628], 15, "U+200C doubled between two Arabic letters");
  stored([0x628, ZWNJ, 0x628], 0, "U+200C between two Dual_Joining letters");
  stored([0x628, ZWNJ, 0x627], 0, "U+200C between a Dual_Joining and a Right_Joining letter");
  stored([0x628, 0x64e, ZWNJ, 0x651, 0x628], 0, "U+200C with a Transparent mark on each side, inside Arabic letters");
  stored([0x628, 0x64e, ZWNJ, 0x628], 0, "U+200C after a Transparent mark (the walk back passes it)");
  stored([0x628, ZWNJ, 0x64e, 0x628], 0, "U+200C before a Transparent mark (the walk ahead passes it)");
  stored([0x627, ZWNJ, 0x628], 15, "U+200C after a Right_Joining letter, which does not join forward");
  stored([0x628, ZWNJ, 0x621], 15, "U+200C before a letter that does not join");
  stored([0x628, ZWNJ], 15, "U+200C last, after an Arabic letter");
  stored([ZWNJ, 0x628], 15, "U+200C first, before an Arabic letter");
  stored([0x628, ZWJ, 0x628], 15, "U+200D between two Arabic letters (the joining rule is U+200C's alone)");
  stored([0x64e, ZWNJ, 0x628], 15, "U+200C after a Transparent mark with no letter before it");
  typed([0x628, ZWJ, 0x628], [0x628, 0x628], "U+200D between two Arabic letters, typed");
  typed([0x627, ZWNJ, 0x628], [0x627, 0x628], "U+200C after a Right_Joining letter, typed");
  // the fold's exceptions
  const isKept = (c) => kept.includes(c);
  for (const c of kept) {
    typed([c], [c], `the kept emoji ${U(c)}, typed (the fold does not map it)`);
    typed([c, VS16], [c], `the kept emoji ${U(c)} with U+FE0F, typed`);
    stored([c], 0, `the kept emoji ${U(c)}`);
  }
  if (isKept(0x2122)) typed([0x61, 0x2122], [0x61, 0x2122], "the trade mark sign after a letter, typed (it stays an emoji; it does not become tm)");
  if (isKept(0x2139)) typed([0x2139, VS16], [0x2139], "the information sign with U+FE0F, typed (it does not become i)");
  if (isKept(0x1f202)) typed([0x1f202, VS16], [0x1f202], "a squared katakana with U+FE0F, typed (it does not become plain katakana)");
  // an emoji whose general category is a math symbol: a word character, alone and joined
  if (isKept(0x2194)) {
    typed([0x1f642, ZWJ, 0x2194, VS16], [0x1f642, ZWJ, 0x2194], "head shaking horizontally, typed (a face, U+200D, the left right arrow, U+FE0F)");
    stored([0x1f642, ZWJ, 0x2194], 0, "head shaking horizontally");
    stored([0x2194, ZWJ, 0x1f642], 0, "the left right arrow joined to a face (the arrow is a pictograph)");
    stored([0x61, 0x2194, 0x62], 0, "the left right arrow between two Latin letters");
  }
  if (isKept(0x3030)) stored([0x3030], 0, "the wavy dash, an emoji whose general category is dash punctuation");
  typed([0x915, 0x301, ZWJ, 0x94d, ZWJ], [0x915, 0x94d, 0x301], "a fold that needs two passes: the first joiner goes, NFC then moves the virama away from the second, and it goes too");
  typed([0x41, ZWJ, 0x301], [0xe1], "a joiner between a letter and its accent, typed (the joiner goes and the two compose)");

  // ---- seeded random words and folds, verdicts from the twin and the reference
  const pool = hurtPool(d, word, kept);
  const rng = mulberry32(EMOJI_VECTORS_SEED);
  const want = { admitted: 250, refused15: 250, refused7: 250, mixed15: 120, mixed7: 120 };
  const interesting = (cps) => cps.some((c) => c === ZWJ || c === ZWNJ || isFlagTag(c) || c === TAG_END);
  const random = { admitted: 0, refused15: 0, refused7: 0, mixed15: 0, mixed7: 0, folds: 0, foldRefuses: 0 };
  for (let tries = 0; tries < RANDOM_TRIES && Object.values(want).some((n) => n > 0); tries++) {
    const cps = randomHurt(rng, pool, { max: 10, tight: tries % 4 !== 3 });
    const h = hexOf(cps);
    if (Buffer.byteLength(h) > 2 + 2 * 255) continue;
    const code = chain.wordRefusal(h);
    if (code !== 0 && code !== 7 && code !== 15) continue;
    const f = chain.faults(cps);
    const key = code === 0 ? "admitted" : `${f.ascii || f.nfc || f.shape || (code === 15 ? f.table : f.context) ? "mixed" : "refused"}${code}`;
    if (want[key] <= 0 || lists[key].has(h)) continue;
    if (key !== "refused7" && !interesting(cps)) continue;
    want[key]--;
    random[key]++;
    store(cps);
  }
  for (let tries = 0; tries < RANDOM_TRIES && (random.folds < 300 || random.foldRefuses < 100); tries++) {
    const cps = randomHurt(rng, pool, { max: 10, tight: tries % 2 === 0 });
    const h = hexOf(cps);
    if (folds.has(h) || lists.foldRefuses.has(h)) continue;
    const r = F.fold(cps);
    if (!r.ok && r.rule === "refused-character") continue;
    if (!r.ok) {
      if (random.foldRefuses >= 100) continue;
      random.foldRefuses++;
      foldOf(cps);
      continue;
    }
    if (random.folds >= 300 || !r.word.length || same(r.word, cps) || !interesting(cps)) continue;
    if (chain.wordRefusal(hexOf(r.word)) !== 0) continue;
    random.folds++;
    foldOf(cps);
  }

  // ---- the document
  for (const h of lists.admitted) {
    for (const k of ["refused15", "refused7", "mixed15", "mixed7"]) if (lists[k].has(h)) stop(`${h} is both admitted and ${k}`);
  }
  const sorted = (set) => [...set].sort();
  const arr = (xs) => (xs.length ? `[\n${xs.map((x) => `    ${JSON.stringify(x)}`).join(",\n")}\n  ]` : "[]");
  const pairs = [...folds].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const sortPairs = (ps) => ps.slice().sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const note =
    `Words and typed words (0x + UTF-8 hex) for the joiner, flag and emoji rules of topic-word/1 under Unicode ${UNICODE} ` +
    "(docs/design/emoji-ids.md). admitted: stored words the chain admits (code 0). refused15: stored words whose only " +
    "fault is a joiner (U+200D, U+200C) or a flag's tag character out of context, and one word more, a flag with a " +
    "capital tag letter after two small ones (the capital is a scalar of the word table; the scan meets the small " +
    "letters first). refused7: stored words whose only " +
    "fault is a scalar of the word table (U+FE0F and U+FE0E among them). mixed15, mixed7: stored words with faults of " +
    "more than one kind, under the code of the first refused scalar in scan order (section 2.7); three words of " +
    "mixed15 end in bytes that are not UTF-8. folds: [typed, folded] " +
    "pairs of the word fold (section 3; no white-space step), each folded form admitted and its own fold. foldRefuses: " +
    "typed words the fold refuses before it maps anything (a tag character outside a flag, a bidi control, an invisible " +
    "character). keycapsRefused: the keycaps of # and *, whose fold starts with an ASCII character no word holds " +
    "(code 3): `words` are the folded forms and `typed` the [typed, folded] pairs. They are the only sequences of the " +
    "emoji files that are not words. " +
    `Contents: every sequence of emoji-sequences.txt (${counts.sequences}) and emoji-zwj-sequences.txt (${counts.zwjSequences}) and every line of ` +
    `emoji-test.txt (${counts.test}), ${counts.typed} distinct typed forms; ${named.length} named cases (tools/unicode/emoji.mjs states each answer by ` +
    `hand); and seeded random words and folds (mulberry32, seed 0x${EMOJI_VECTORS_SEED.toString(16)}, 1 to 10 scalars from the pool of ` +
    `hurtPool): ${random.admitted} admitted, ${random.refused15} refused15, ${random.refused7} refused7, ${random.mixed15} mixed15, ${random.mixed7} mixed7, ` +
    `${random.folds} folds, ${random.foldRefuses} foldRefuses. Every verdict on a stored word is that of the chain's JS twin ` +
    "(tools/unicode/word-chain.mjs, over the packed tables); every fold is the reference fold's " +
    "(tools/unicode/word-fold.mjs, over fold.json). Each list is de-duplicated and sorted by hex.";
  const special = (o, reason, code, extra = {}) => `{\n    "reason": ${JSON.stringify(reason)},\n    "code": ${code},${Object.entries(extra).map(([k, v]) => `\n    ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join("")}\n    "words": ${JSON.stringify(sorted(o.words))},\n    "typed": ${JSON.stringify(sortPairs(o.typed))}\n  }`;
  const body = [
    "{",
    `  "unicode": ${JSON.stringify(UNICODE)},`,
    `  "note": ${JSON.stringify(note)},`,
    `  "admitted": ${arr(sorted(lists.admitted))},`,
    `  "refused15": ${arr(sorted(lists.refused15))},`,
    `  "refused7": ${arr(sorted(lists.refused7))},`,
    `  "mixed15": ${arr(sorted(lists.mixed15))},`,
    `  "mixed7": ${arr(sorted(lists.mixed7))},`,
    `  "folds": ${arr(pairs)},`,
    `  "foldRefuses": ${arr(sorted(lists.foldRefuses))},`,
    `  "keycapsRefused": ${special(keycaps, "the fold of the keycap of # or * starts with that ASCII character, which no word holds: # is the URI fragment delimiter", 3)}`,
    "}",
    "",
  ].join("\n");
  const bytes = Buffer.byteLength(body);
  const maxBytes = opts.maxBytes ?? EMOJI_VECTORS_MAX_BYTES;
  if (bytes > maxBytes) stop(`the file would be ${bytes} bytes, over the limit of ${maxBytes} (EMOJI_VECTORS_MAX_BYTES); nothing is written`);
  Object.assign(counts, {
    admitted: lists.admitted.size, refused15: lists.refused15.size, refused7: lists.refused7.size, mixed15: lists.mixed15.size,
    mixed7: lists.mixed7.size, folds: folds.size, foldRefuses: lists.foldRefuses.size, keycapsRefused: keycaps.words.size,
    named: named.length, random, bytes,
  });
  return { body, counts, named };
}
