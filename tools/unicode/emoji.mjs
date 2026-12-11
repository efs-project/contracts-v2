// SPDX-License-Identifier: MIT
// Emoji, flags and joiners in a word (docs/design/emoji-ids.md): the vectors that bind the chain's word check, an
// SDK's fold and this repository's two implementations (emoji-vectors.json), the facts the rule rests on
// (emoji-facts.txt), and the pool of scalars the random searches draw from. Pure: everything comes from the parsed
// Unicode data `d` and from the implementations handed in: the chain's twin (tools/unicode/word-chain.mjs, over
// the packed tables), the reference fold (tools/unicode/word-fold.mjs) and the reference display rule
// (tools/unicode/word-show.mjs), both over fold.json's plain data.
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
export function emojiFacts(d, { UNICODE, nameOf, word, kept, keptBy, foldOf, vectors, never, neverAction, S }) {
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
    `every one of them to nothing: ${diMapped ? "yes" : "NO"} (so the fold deletes it from a typed word, without refusing, as it deletes the`,
    `assigned ones). The word table refuses every one of them (rule 2): ${diRefused ? "yes" : "NO"}. So no`,
    "stored word holds one, and \"a word equals its own fold\" holds for them as for every other code point:",
    ...list(diUnassigned),
  );
  if (never && neverAction) {
    const mapsToNothing = (c) => (d.nfkcCf.get(c) ?? [c]).length === 0;
    const unchanged = (c) => {
      const m = d.nfkcCf.get(c);
      return m === undefined || (m.length === 1 && m[0] === c);
    };
    const members = (rs) => rs.flatMap(([a, b]) => range(a, b));
    lines.push(
      "",
      "What the fold of a typed word does with a character no stored word holds (fold.json `never` and `neverAction`;",
      "docs/design/emoji-ids.md section 3). It removes one where Unicode's own mapping removes it, and never refuses the",
      "typed word for it; it refuses the typed word where no mapping removes or changes the character. No code point is",
      "in two groups (checked).",
    );
    const kept = [];
    for (const [group, rows] of Object.entries(never)) {
      const all = members(rows);
      if (neverAction[group] === "remove") {
        const not = all.filter((c) => !mapsToNothing(c));
        kept.push(...not);
        lines.push(`  ${group}: remove; ${all.length} code points; NFKC_Casefold maps every one of them to nothing: ${not.length === 0 ? "yes" : "NO"}`);
        if (all.length <= 16) for (const c of all) lines.push(`    ${U(c)} ${nameOf(c)}`);
        else lines.push(...list(rows).map((l) => `  ${l}`));
      } else {
        lines.push(`  ${group}: refuse; ${all.length} code points; NFKC_Casefold changes none of them: ${all.every(unchanged) ? "yes" : "NO"}`, ...list(rows).map((l) => `  ${l}`));
      }
    }
    lines.push(`Code points of a "remove" group that NFKC_Casefold does not map to nothing: ${kept.length === 0 ? "none (checked)" : kept.map(U).join(" ")}.`);
    // the format characters Unicode's mapping keeps: outside every group, refused by the class rule
    const cfKept = [];
    for (let c = 0x80; c <= 0x10ffff; c++) if (d.gc[c] === GC.Cf && d.di[c] !== 1) cfKept.push(c);
    const cfBad = cfKept.filter((c) => !unchanged(c) || !word(c) || Object.values(never).some((rs) => rs.some(([a, b]) => a <= c && c <= b)));
    if (cfBad.length !== 0) throw new Error(`emoji facts: the format character ${cfBad.map(U).join(" ")} is not default-ignorable, and NFKC_Casefold changes it, the word table admits it or a group of never holds it`);
    lines.push(
      "",
      `Format characters (general category Cf) that are not default-ignorable: ${cfKept.length} code points. NFKC_Casefold changes`,
      "none of them and none is in a group of `never`; the word table refuses each (rule 5), so the fold gives no word",
      "for a typed word that holds one (refused-character) (checked):",
      ...cfKept.map((c) => `  ${U(c)} ${nameOf(c)}`),
    );
  }
  if (S) {
    const pres = rangesOf((c) => d.emojiPresentation[c] === 1, 0, 0x10ffff);
    const text = rangesOf((c) => c > 0x7f && d.emoji[c] === 1 && d.emojiPresentation[c] !== 1, 0, 0x10ffff);
    lines.push(
      "",
      `Emoji_Presentation: ${count(pres)} code points in ${pres.length} ranges (fold.json \`emojiPresentation\`). Emoji with text presentation by`,
      `default (Emoji=Yes and Emoji_Presentation=No, above U+007F): ${count(text)} code points in ${text.length} ranges. They are exactly the`,
      "pictographs (Extended_Pictographic) that have no Emoji_Presentation and are assigned (checked, scalar by scalar):",
      "the display rule of a word (docs/design/emoji-ids.md section 2.4) shows U+FE0F after each, unless a skin tone",
      "follows it:",
      ...list(text),
    );
    if (vectors) {
      const c = vectors.counts;
      lines.push(
        `The display rule gives back, from its word, each of the ${c.shownQualified} sequences of emoji-test.txt marked fully-qualified whose`,
        `fold is a word, and each of the ${c.rgiAdmitted} RGI sequences that are words (checked).`,
      );
    }
  }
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

/** emoji-vectors.json. `chain` is the twin (makeChainWord), `F` the reference fold (makeWordFold), `S` the reference
 *  display rule (makeWordShow), `word(c)` the word table, `never` and `neverAction` the groups of fold.json and
 *  what the fold does with each. Every verdict on a stored word is the twin's, every fold the reference fold's,
 *  every shown form the display rule's, and each named case also states its answer by hand: a difference stops the
 *  generator. `opts.maxBytes` replaces the size limit (tests). */
export function emojiVectors(d, { UNICODE, chain, F, S, word, kept, never, neverAction }, opts = {}) {
  const lists = { admitted: new Set(), refused15: new Set(), refused7: new Set(), mixed15: new Set(), mixed7: new Set(), foldRefuses: new Set() };
  const folds = new Map(); // typed hex -> folded hex
  const shown = new Map(); // word hex -> shown hex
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
  /** The reference fold of a typed word, filed: a typed word the fold gives no word for under `foldRefuses`
   *  (whatever the rule: a control, a private-use character, nothing left, a scalar no mapping cures); a fold the
   *  chain admits under `folds` and `admitted`. A fold must be its own fold, and the chain may refuse it only for
   *  its length, its ASCII or its shape: anything else stops the generator. A fold is never empty. */
  function foldOf(typed) {
    const r = F.fold(typed);
    if (!r.ok) {
      if (r.rule === "refused-character") {
        // the fold reached a word and cannot cure a scalar of it: the chain refuses that word for it (or, before
        // reaching it, for an ASCII character)
        const code = chain.wordRefusal(hexOf(r.word));
        if (code !== 7 && code !== 3) stop(`the fold refuses ${Us(typed)} for ${U(r.char)}, and the chain's code for its result is ${code}, not 7`);
      }
      lists.foldRefuses.add(hexOf(typed));
      return { ...r, code: null };
    }
    if (r.word.length === 0) stop(`the fold of ${Us(typed)} is empty and not refused`);
    const again = F.fold(r.word);
    if (!again.ok || !same(again.word, r.word)) stop(`the fold of ${Us(typed)} is ${Us(r.word)}, which is not its own fold`);
    const code = chain.wordRefusal(hexOf(r.word));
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
      stop(`${Us(t.cps)} of the emoji files does not fold to an admitted word: ${r.ok ? `its fold ${Us(r.word)} is refused with code ${r.code}` : `the fold refuses it (${r.rule}${r.char === undefined ? "" : `, ${U(r.char)}`})`}. That is a hole in the rule (docs/design/emoji-ids.md section 6)`);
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
  // the display rule gives back the fully-qualified form: from the word of every sequence of emoji-test.txt marked
  // fully-qualified, and of every RGI sequence, that is a word (the keycaps of # and * are not)
  const qualified = []; // [word, typed] of emoji-test.txt, in the file's order
  for (const t of [...d.emojiTest.filter((x) => x.status === "fully-qualified"), ...rgi]) {
    const r = F.fold(t.cps);
    if (!r.ok || chain.wordRefusal(hexOf(r.word)) !== 0) continue;
    const back = S.show(r.word);
    if (!same(back, t.cps)) stop(`the display rule shows the word of ${Us(t.cps)} as ${Us(back)}: not the fully-qualified form the emoji files give`);
    if (t.status === "fully-qualified") qualified.push([r.word, t.cps]);
  }
  counts.shownQualified = qualified.length;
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
  /** A typed word and its fold, which the chain admits. */
  const typed = (cps, want, what, { unassigned = false } = {}) => {
    if (!unassigned && (!assigned(cps) || !assigned(want))) return;
    const r = foldOf(cps);
    if (!r.ok || !same(r.word, want)) stop(`named fold "${what}" (${Us(cps)}): the fold gives ${r.ok ? Us(r.word) : `a refusal (${r.rule})`}, stated ${Us(want)}`);
    if (r.code !== 0) stop(`named fold "${what}" (${Us(cps)}): the chain refuses its fold with code ${r.code}`);
    named.push({ kind: "fold", what, hex: hexOf(cps), folded: hexOf(r.word), code: r.code });
  };
  /** A typed word the fold gives no word for, and the rule it answers. Left out when the data does not assign one
   *  of its scalars, ASCII included (a small data set may not list every control). */
  const noWord = (cps, rule, what, { unassigned = false } = {}) => {
    if (!unassigned && !cps.every((c) => d.gc[c] !== GC.Cn)) return;
    const r = foldOf(cps);
    if (r.ok || r.rule !== rule) stop(`named fold "${what}" (${Us(cps)}): stated refused (${rule}), the fold gives ${r.ok ? Us(r.word) : `a refusal (${r.rule})`}`);
    named.push({ kind: "foldRefuses", what, hex: hexOf(cps), rule: r.rule });
  };
  /** A stored word and what a reader shows for it. The word is admitted, and showing never changes the id: the
   *  fold of the shown form is the word. */
  const shows = (cps, want, what, { unassigned = false } = {}) => {
    if (!unassigned && (!assigned(cps) || !assigned(want))) return;
    if (store(cps) !== 0) stop(`named shown form "${what}" (${Us(cps)}): not an admitted word`);
    const got = S.show(cps);
    if (!same(got, want)) stop(`named shown form "${what}" (${Us(cps)}): the display rule gives ${Us(got)}, stated ${Us(want)}`);
    const back = F.fold(got);
    if (!back.ok || !same(back.word, cps)) stop(`named shown form "${what}": the fold of ${Us(got)} is not the word ${Us(cps)}`);
    shown.set(hexOf(cps), hexOf(got));
    named.push({ kind: "shown", what, hex: hexOf(cps), shown: hexOf(got) });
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
  // a broken flag, typed: its tag characters are removed (refused until 2026-12-11), and what is left is the word
  typed([BLACK_FLAG, ...tags("gbeng")], [BLACK_FLAG], "a flag with no end tag, typed (its tag characters go: the black flag is left)");
  typed([BLACK_FLAG, ...tags("gb"), 0xe0045, ...tags("ng"), TAG_END], [BLACK_FLAG], "a flag with a capital tag letter, typed (the black flag is left)");
  typed([BLACK_FLAG, ...tags("gb"), TAG_END], [BLACK_FLAG], "a flag with 2 tag characters, typed (the black flag is left)");
  typed([BLACK_FLAG, ...tags("gbenglan"), TAG_END], [BLACK_FLAG], "a flag with 8 tag characters, typed (the black flag is left)");
  typed([0x61, ...tags("gbeng"), TAG_END], [0x61], "tag characters after a Latin letter, typed (the letter is left)");
  typed([FACE, ...tags("gbeng"), TAG_END], [FACE], "tag characters after another pictograph, typed (the pictograph is left)");
  typed([BLACK_FLAG, VS16, ...tags("gbeng"), TAG_END], [BLACK_FLAG], "U+FE0F between the black flag and its tag characters, typed (a flag is looked for in the word as typed: this is not one, and the black flag is left)");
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
  // a joiner out of context is removed by the fold, never refused (only a stored word is refused for one, code 15)
  typed([0x645, 0x6cc, ZWNJ], [0x645, 0x6cc], "a Persian word with a trailing U+200C, typed (a keyboard leaves one: it is out of context and goes)");
  typed([0x647, ZWJ], [0x647], "Arabic heh with U+200D after it, typed (the joiner asks for the initial form; it is out of context and goes, and the typed form keeps it as the label)");
  typed([0x915, 0x951, ZWNJ, 0x94d, ZWJ, 0x937], [0x915, 0x94d, 0x951, 0x937], "a fold that needs two passes, with letters after it: U+200C after an accent goes, NFC then puts the virama before the accent, and the U+200D that followed the virama no longer does and goes too");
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
  // Two kinds of typed word. `folds`: 300 that hold no scalar the fold removes by its group (a bidi control, an
  // invisible character, a tag character outside a flag), that hold a joiner or a tag character, and whose fold
  // differs from them and is a word. `removals`: 100 that do hold such a scalar; each is filed by what the fold
  // makes of it: a word (`folds`), no word (`foldRefuses`), or a fold the chain refuses for its ASCII or its shape
  // (filed nowhere). Until 2026-12-11 the fold refused every typed word of the second kind, and they were the
  // seeded part of `foldRefuses`; the draws are the same ones.
  const random2 = { removals: 0, removalsFolded: 0, removalsRefused: 0, removalsUnfiled: 0 };
  for (let tries = 0; tries < RANDOM_TRIES && (random.folds < 300 || random2.removals < 100); tries++) {
    const cps = randomHurt(rng, pool, { max: 10, tight: tries % 2 === 0 });
    const h = hexOf(cps);
    if (folds.has(h) || lists.foldRefuses.has(h)) continue;
    if (F.removedAt(cps).length > 0) {
      if (random2.removals >= 100) continue;
      random2.removals++;
      const r = foldOf(cps);
      if (!r.ok) random2.removalsRefused++;
      else if (r.code === 0) random2.removalsFolded++;
      else random2.removalsUnfiled++;
      continue;
    }
    const r = F.fold(cps);
    if (!r.ok) continue;
    if (random.folds >= 300 || same(r.word, cps) || !interesting(cps)) continue;
    if (chain.wordRefusal(hexOf(r.word)) !== 0) continue;
    random.folds++;
    foldOf(cps);
  }
  delete random.foldRefuses;
  Object.assign(random, random2);

  // ---- what the fold removes, and what it still refuses (docs/design/emoji-ids.md section 3; ruled 2026-12-11).
  // These cases stand after the seeded part, so that its draws are the ones of the emoji release.
  // Every code point of a "remove" group: alone nothing is left of the typed word, and between two letters it goes.
  const members = { remove: 0, refuse: 0 };
  for (const [group, rows] of Object.entries(never)) {
    if (neverAction[group] !== "remove") continue;
    for (const [a, b] of rows) {
      for (let c = a; c <= b; c++) {
        members.remove++;
        for (const [cps, want] of [[[c], null], [[0x61, c, 0x62], [0x61, 0x62]]]) {
          const r = foldOf(cps);
          if (want === null ? r.ok || r.rule !== "empty" : !r.ok || !same(r.word, want) || r.code !== 0) stop(`${U(c)} of never.${group}, typed as ${Us(cps)}: the fold gives ${r.ok ? Us(r.word) : `a refusal (${r.rule})`}`);
        }
      }
    }
  }
  const ZWSP = 0x200b, LRM = 0x200e, RLM = 0x200f, BOM = 0xfeff, SHY = 0xad, WJ = 0x2060, RLO = 0x202e, ALM = 0x61c;
  typed([0x5e9, 0x5dc, 0x5d5, 0x5dd, RLM], [0x5e9, 0x5dc, 0x5d5, 0x5dd], "a Hebrew word with the U+200F a right-to-left keyboard adds, typed (removed)");
  typed([0x633, 0x644, 0x627, 0x645, ALM], [0x633, 0x644, 0x627, 0x645], "an Arabic word with U+061C after it, typed (removed)");
  typed([BOM, 0x74, 0x61, 0x67], [0x74, 0x61, 0x67], "a word pasted with a byte order mark before it, typed (removed)");
  typed([0x74, 0x61, 0x67, ZWSP], [0x74, 0x61, 0x67], "a word pasted with a zero width space after it, typed (removed)");
  typed([0x63, 0x6f, SHY, 0x6f, 0x70], [0x63, 0x6f, 0x6f, 0x70], "a soft hyphen inside a word, typed (removed)");
  typed([0x61, WJ, 0x62], [0x61, 0x62], "a word joiner between two letters, typed (removed)");
  typed([LRM, 0x61, 0x62, LRM], [0x61, 0x62], "U+200E before and after a word, typed (both removed)");
  typed([0x61, RLO, 0x63, 0x62], [0x61, 0x63, 0x62], "a right-to-left override inside a word, typed (removed: the word is the letters in the order they were typed, not the order the override showed them in)");
  typed([0x2067, 0x5e9, 0x5dc, 0x2069], [0x5e9, 0x5dc], "a word inside a right-to-left isolate and its pop, typed (both removed)");
  typed([0x202b, 0x61, 0x202c], [0x61], "a letter inside an embedding and its pop, typed (both removed)");
  typed([0x61, 0x180e, 0x62], [0x61, 0x62], "the Mongolian vowel separator between two letters, typed (removed)");
  typed([0x61, 0x2062, 0x62], [0x61, 0x62], "an invisible times between two letters, typed (removed)");
  // a removed scalar leaves no trace: its neighbours meet
  typed([0x65, ZWSP, 0x301], [0xe9], "a zero width space between a letter and its accent, typed (it goes and the two compose)");
  typed([0x41, SHY, 0x301], [0xe1], "a soft hyphen between a capital and its accent, typed (it goes, the two compose and fold)");
  typed([MAN, ZWSP, ZWJ, WOMAN], [MAN, ZWJ, WOMAN], "a zero width space between a pictograph and a joiner, typed (it goes; the joiner then stands between two pictographs and stays)");
  typed([MAN, ZWJ, RLM, WOMAN], [MAN, ZWJ, WOMAN], "U+200F between a joiner and a pictograph, typed (it goes and the joiner stays)");
  typed([0x915, 0x94d, ZWSP, ZWJ, 0x937], [0x915, 0x94d, ZWJ, 0x937], "a zero width space between a virama and a joiner, typed (it goes; the joiner then follows the virama and stays)");
  typed([0x915, 0x94d, BOM, 0x937], [0x915, 0x94d, 0x937], "U+FEFF after a virama, typed (removed)");
  typed([0x645, 0x6cc, RLM, ZWNJ, 0x62e, 0x648, 0x627, 0x647, 0x645], PERSIAN, "a Persian word with U+200F before its U+200C, typed (U+200F goes; U+200C then stands between two joining letters and stays)");
  typed([0x61, ZWSP, ZWJ, 0x62], [0x61, 0x62], "a zero width space and a joiner between two Latin letters, typed (both go)");
  // flags: looked for in the word as typed, before anything is removed
  typed([BLACK_FLAG, ZWSP, ...tags("gbeng"), TAG_END], [BLACK_FLAG], "a zero width space between the black flag and its tag characters, typed (not a flag as typed: the tag characters go with it and the black flag is left)");
  typed([BLACK_FLAG, ...tags("gb"), ZWSP, ...tags("eng"), TAG_END], [BLACK_FLAG], "a zero width space inside a flag's tag characters, typed (the black flag is left)");
  typed([BLACK_FLAG, ...tags("gb"), TAG_END, ...tags("eng"), TAG_END], [BLACK_FLAG], "an end tag after two tag characters, typed (no flag: the black flag is left)");
  typed([BLACK_FLAG, TAG_END], [BLACK_FLAG], "the end tag directly after the black flag, typed (no flag: the black flag is left)");
  typed([ZWSP, ...ENGLAND], ENGLAND, "a zero width space before a flag, typed (removed; the flag is whole)");
  typed([...ENGLAND, LRM], ENGLAND, "U+200E after a flag, typed (removed; the flag is whole)");
  typed([...ENGLAND, ...tags("gb")], ENGLAND, "tag characters after a whole flag, typed (they go; the flag is whole)");
  typed([...ENGLAND, TAG_END], ENGLAND, "a second end tag after a flag, typed (removed)");
  typed([...tags("gb"), ...ENGLAND], ENGLAND, "tag characters before a flag, typed (they go; the flag is whole)");
  typed([0x61, 0xe0041], [0x61], "a capital tag letter after a Latin letter, typed (removed)");
  typed([0xe0001, 0x61], [0x61], "the language tag before a Latin letter, typed (removed)");
  typed([WHITE_FLAG, ...tags("gbeng"), TAG_END], [WHITE_FLAG], "tag characters after the white flag, typed (the white flag is left)");
  typed([BLACK_FLAG, ...tags("gb"), TAG_END, ZWJ, RAINBOW], [BLACK_FLAG, ZWJ, RAINBOW], "a flag with 2 tag characters joined to a pictograph, typed (the tag characters go; the joiner then follows the black flag and stays)");
  // nothing left
  noWord([...tags("gbeng"), TAG_END], "empty", "tag characters and nothing else, typed (nothing is left)");
  noWord([ZWSP, BOM, RLM], "empty", "three invisible characters and nothing else, typed (nothing is left)");
  noWord([VS16], "empty", "U+FE0F alone, typed (nothing is left)");
  noWord([ZWJ], "empty", "U+200D alone, typed (it is out of context and goes: nothing is left)");
  noWord([ZWSP, ZWNJ, VS16], "empty", "a zero width space, U+200C and U+FE0F, typed (nothing is left)");
  // still refused: no Unicode mapping removes or changes these, and no word holds them
  noWord([0x61, 0x07], "control", "the bell character after a letter, typed (a control)");
  noWord([0x61, 0x1b, 0x62], "control", "the escape character inside a word, typed (a control)");
  noWord([0x00], "control", "the null character, typed (a control)");
  noWord([0x61, 0x9b], "control", "a C1 control after a letter, typed");
  noWord([0x61, 0x7f], "control", "the delete character after a letter, typed (a control)");
  noWord([0xe000], "private-use", "a private-use character, typed");
  noWord([0x61, 0xf0000], "private-use", "a private-use character of plane 15 after a letter, typed");
  noWord([0x41, ZWSP, 0xe000], "private-use", "a zero width space and a private-use character, typed (the refusal stands whatever else would be removed)");
  noWord([0x61, 0xfff9], "refused-character", "the interlinear annotation anchor after a letter, typed (a format character that is not default-ignorable: no mapping removes it)");
  noWord([0x600, 0x661], "refused-character", "the Arabic number sign before a digit, typed (a visible format character)");
  noWord([0x61, 0x13430], "refused-character", "an Egyptian hieroglyph format control after a letter, typed");
  noWord([0x61, 0x2028, 0x62], "refused-character", "the line separator inside a word, typed (the white-space step of a writer's fold, which is not part of this one, comes before it)");
  noWord([0x61, 0x2190], "refused-character", "the leftwards arrow after a letter, typed (a symbol that is not an emoji)");
  noWord([ZWSP, 0x2190], "refused-character", "a zero width space and the leftwards arrow, typed (the first goes, the second no mapping cures)");
  noWord([0x61, 0xfdd0], "refused-character", "a noncharacter after a letter, typed", { unassigned: true });
  noWord([0x61, 0x640], "refused-character", "the tatweel after a letter, typed (a cosmetic letter: rule 4)");

  // ---- what a reader shows (docs/design/emoji-ids.md section 2.4): U+FE0F back where an emoji needs it
  const SUN = 0x2600;
  shows([HEART], [HEART, VS16], "a heart: an emoji with text presentation by default");
  shows([SUN], [SUN, VS16], "the sun");
  shows([0xa9], [0xa9, VS16], "the copyright sign");
  if (isKept(0x2139)) shows([0x2139], [0x2139, VS16], "the information sign, a kept emoji");
  shows([HEART, SUN], [HEART, VS16, SUN, VS16], "a heart then the sun: each gets its own");
  shows([0x261d], [0x261d, VS16], "the index pointing up, alone");
  shows([0x261d, 0x1f3fd], [0x261d, 0x1f3fd], "the index pointing up with a skin tone: none before a skin tone");
  shows([0x270c, 0x1f3fb], [0x270c, 0x1f3fb], "the victory hand with a skin tone");
  shows([HEART, 0x1f3fd], [HEART, 0x1f3fd], "a heart then a skin tone: none before a skin tone, whatever the emoji (the rule reads no table of persons)");
  shows([HEART, ZWJ, FIRE], [HEART, VS16, ZWJ, FIRE], "a heart on fire: before the joiner");
  shows([WHITE_FLAG, ZWJ, RAINBOW], [WHITE_FLAG, VS16, ZWJ, RAINBOW], "the rainbow flag: the white flag has text presentation by default");
  shows([WHITE_FLAG, ZWJ, 0x26a7], [WHITE_FLAG, VS16, ZWJ, 0x26a7, VS16], "the transgender flag: both elements");
  shows([BLACK_FLAG, ZWJ, SKULL], [BLACK_FLAG, ZWJ, SKULL, VS16], "the pirate flag: after the skull, none after the black flag");
  shows([WOMAN, ZWJ, HEART, ZWJ, MAN], [WOMAN, ZWJ, HEART, VS16, ZWJ, MAN], "a couple with a heart: the heart in the middle");
  shows([0x1f575, ZWJ, 0x2642], [0x1f575, VS16, ZWJ, 0x2642, VS16], "a man detective: both elements");
  shows([0x1f575, 0x1f3fb, ZWJ, 0x2642], [0x1f575, 0x1f3fb, ZWJ, 0x2642, VS16], "a man detective with a skin tone: none before the skin tone");
  shows([0x1f642, ZWJ, 0x2194], [0x1f642, ZWJ, 0x2194, VS16], "head shaking horizontally: after the arrow");
  shows([FACE], [FACE], "a face: it shows as an emoji by default");
  shows([FIRE], [FIRE], "fire");
  shows([MAN, 0x1f3fb], [MAN, 0x1f3fb], "a man with a skin tone");
  shows([MAN, ZWJ, WOMAN, ZWJ, GIRL], [MAN, ZWJ, WOMAN, ZWJ, GIRL], "a family");
  if (isKept(0x1f21a)) shows([0x1f21a], [0x1f21a], "a squared ideograph that shows as an emoji by default (a kept emoji)");
  shows([BLACK_FLAG], [BLACK_FLAG], "the black flag");
  shows(ENGLAND, ENGLAND, "the flag of England: none after the black flag, none among the tag characters");
  shows([0x1f1ec, 0x1f1e7], [0x1f1ec, 0x1f1e7], "a flag of two regional indicators");
  shows([0x63, 0x61, 0x66, 0xe9], [0x63, 0x61, 0x66, 0xe9], "a word of letters");
  shows(PERSIAN, PERSIAN, "a Persian word with U+200C");
  shows([0x915, 0x94d, ZWJ, 0x937], [0x915, 0x94d, ZWJ, 0x937], "a Devanagari conjunct with U+200D");
  shows([0x61, 0x31], [0x61, 0x31], "a letter and a digit: none after ASCII");
  shows([0x31, KEYCAP], [0x31, VS16, KEYCAP], "keycap one: between the digit and U+20E3");
  shows([0x31, 0x32], [0x31, 0x32], "two digits");
  shows([0x61, KEYCAP], [0x61, KEYCAP], "a letter and U+20E3: not a keycap");
  shows([0x61, HEART, 0x62], [0x61, HEART, VS16, 0x62], "a heart between two letters");
  shows([0x69, HEART, 0x6e, 0x79], [0x69, HEART, VS16, 0x6e, 0x79], "letters, a heart, letters");
  shows([0x61, FACE], [0x61, FACE], "a letter and a face");
  if (isKept(0x2122)) shows([0x61, 0x2122], [0x61, 0x2122, VS16], "the trade mark sign after a letter: an emoji in a word shows as one");
  shows([HEART, 0x5f, FIRE, 0x5f, SUN], [HEART, VS16, 0x5f, FIRE, 0x5f, SUN, VS16], "three emoji with underscores between");
  shows([FACE, ZWJ, 0x1fc00], [FACE, ZWJ, 0x1fc00], "a pictograph joined to a reserved code point of the emoji blocks: a reserved code point is not an emoji, so none after it", { unassigned: true });
  shows([0x1fc00], [0x1fc00], "a reserved code point of the emoji blocks, alone", { unassigned: true });
  counts.shownNamed = shown.size;
  // and from emoji-test.txt, the words of fully-qualified sequences: 150 that the rule changes and 50 it does not
  const fromFiles = { changed: 0, unchanged: 0 };
  const distinct = [...new Map(qualified.map(([w, t]) => [hexOf(w), [w, t]])).values()];
  for (const [list, n, key] of [[distinct.filter(([w, t]) => !same(w, t)), 150, "changed"], [distinct.filter(([w, t]) => same(w, t)), 50, "unchanged"]]) {
    for (const [w, t] of spread(list, n)) {
      if (shown.has(hexOf(w))) continue;
      if (store(w) !== 0) stop(`${Us(w)} is the fold of a sequence of emoji-test.txt and not an admitted word`);
      shown.set(hexOf(w), hexOf(t));
      fromFiles[key]++;
    }
  }
  for (const [w, s] of shown) if (!lists.admitted.has(w) || !/^0x([0-9a-f]{2})+$/.test(s)) stop(`shown: ${w} is not in admitted`);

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
    "pairs of the word fold (section 3; no white-space step), each folded form admitted and its own fold. The fold " +
    "removes a bidi control, an invisible character and a tag character outside a flag (the groups of fold.json's " +
    "never whose neverAction is remove) and never refuses a typed word for one; until 2026-12-11 it refused. " +
    "foldRefuses: typed words the fold gives no word for. The reference fold answers one of four rules: control or " +
    "private-use (the typed word holds one: the groups whose neverAction is refuse; refused before anything is " +
    "mapped), empty (nothing is left after the removals), refused-character (the fold holds a scalar of the word " +
    "table that no mapping changes). A writer whose fold step refuses nothing by itself and leaves these for its " +
    "word check agrees when that check refuses the result: with the chain's code 3 or 7 for a control, 7 for a " +
    "private-use character or another scalar of the word table (3 when an ASCII character no word holds stands " +
    "before it), 1 for an empty word. namedFolds: [what, typed, folded] for each named typed word of the generator, in " +
    "its order, every pair also in folds: the cases a port should be able to name when it differs (a character typed " +
    "inside a flag takes the flag apart; a removed character leaves no trace, so a joiner can meet its emoji; a " +
    "joiner out of context is removed, and removing one can put another out of context, so the fold judges again " +
    "until none fails: one pass is not enough). shown: [word, shown] pairs of the display rule " +
    "(section 2.4): a stored word, in admitted, and the string a reader shows for it, with U+FE0F after each emoji " +
    "that has text presentation by default unless a skin tone follows it, and between a digit and U+20E3; the " +
    "fold of every shown form is its word. keycapsRefused: the keycaps of # and *, whose fold starts with an ASCII character no word holds " +
    "(code 3): `words` are the folded forms and `typed` the [typed, folded] pairs. They are the only sequences of the " +
    "emoji files that are not words. " +
    `Contents: every sequence of emoji-sequences.txt (${counts.sequences}) and emoji-zwj-sequences.txt (${counts.zwjSequences}) and every line of ` +
    `emoji-test.txt (${counts.test}), ${counts.typed} distinct typed forms; ${named.length} named cases (tools/unicode/emoji.mjs states each answer by ` +
    `hand); and seeded random words and folds (mulberry32, seed 0x${EMOJI_VECTORS_SEED.toString(16)}, 1 to 10 scalars from the pool of ` +
    `hurtPool): ${random.admitted} admitted, ${random.refused15} refused15, ${random.refused7} refused7, ${random.mixed15} mixed15, ${random.mixed7} mixed7, ` +
    `${random.folds} folds of typed words that hold nothing the fold removes by its group, and ${random.removals} typed words that hold a bidi ` +
    `control, an invisible character or a tag character outside a flag (${random.removalsFolded} in folds, ${random.removalsRefused} in foldRefuses, ${random.removalsUnfiled} whose ` +
    "fold the chain refuses for its ASCII or its shape, in neither); " +
    `each of the ${members.remove} code points the fold removes by its group, alone (foldRefuses: nothing is left) and between two ` +
    `letters (folds); and ${shown.size} shown forms: ${counts.shownNamed} named, ${fromFiles.changed} words of fully-qualified sequences of emoji-test.txt that ` +
    `the display rule changes and ${fromFiles.unchanged} that it does not, evenly spread over the file. Every verdict on a stored word is that of the chain's JS twin ` +
    "(tools/unicode/word-chain.mjs, over the packed tables); every fold is the reference fold's " +
    "(tools/unicode/word-fold.mjs, over fold.json); every shown form is the reference display rule's " +
    "(tools/unicode/word-show.mjs, over fold.json). Each list is de-duplicated and sorted by hex.";
  const shownPairs = [...shown].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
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
    `  "namedFolds": ${arr(named.filter((x) => x.kind === "fold").map((x) => [x.what, x.hex, x.folded]))},`,
    `  "shown": ${arr(shownPairs)},`,
    `  "keycapsRefused": ${special(keycaps, "the fold of the keycap of # or * starts with that ASCII character, which no word holds: # is the URI fragment delimiter", 3)}`,
    "}",
    "",
  ].join("\n");
  const bytes = Buffer.byteLength(body);
  const maxBytes = opts.maxBytes ?? EMOJI_VECTORS_MAX_BYTES;
  if (bytes > maxBytes) stop(`the file would be ${bytes} bytes, over the limit of ${maxBytes} (EMOJI_VECTORS_MAX_BYTES); nothing is written`);
  Object.assign(counts, {
    admitted: lists.admitted.size, refused15: lists.refused15.size, refused7: lists.refused7.size, mixed15: lists.mixed15.size,
    mixed7: lists.mixed7.size, folds: folds.size, foldRefuses: lists.foldRefuses.size, shown: shown.size, shownFromFiles: fromFiles,
    keycapsRefused: keycaps.words.size, named: named.length, removed: members.remove, random, bytes,
  });
  return { body, counts, named };
}
