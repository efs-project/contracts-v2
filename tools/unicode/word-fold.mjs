// SPDX-License-Identifier: MIT
// The reference fold of a typed word (docs/design/emoji-ids.md section 3): NFKC_Casefold then NFC, with the three
// exceptions that let emoji, flags and joiners survive it. Built ONLY from the plain data of fold.json
// (`nfkcCasefold`, `decomposition`, `ccc`, `composition`, `extendedPictographic`, `joiningType`, `emojiKept`,
// `refusedWord`, `never`) and the textbook NFC of nfc-reference.mjs; never String.prototype.normalize or
// toLowerCase. It is the generator's reference: emoji-vectors.json takes its folds from it, and an SDK's fold is
// held to those vectors.
//
// It shares no code and no table with the chain's twin (tools/unicode/word-chain.mjs reads the packed tables and
// scans forward; this judges a joiner by matching the strings before and after it), so the tests can hold one to
// the other. The white-space step of the SDK's fold is not part of it.
//
//   fold(typed scalars):
//     1. A flag in the typed word is kept whole: U+1F3F4, 3 to 7 tag digits or small tag letters, U+E007F.
//     2. Refused, never stripped: a scalar of `never` that the mapping would change (a bidi control, an invisible, a
//        tag character outside a flag of step 1).
//     3. Each scalar is mapped through NFKC_CF, except: a scalar of `emojiKept`, U+200D, U+200C and the tag
//        characters of a kept flag map to themselves. Then NFC.
//     4. Each joiner is judged in the string as it then stands; those that fail are removed, all at once; if any
//        was removed, NFC again and judge again, until none fails.
//     5. Refused: a result holding a scalar of the word table (`refusedWord`) other than a kept joiner or a kept
//        flag's tag characters. The fold cannot cure such a scalar, and a word holding it is refused on the chain.
//   The result is { ok: true, word } or { ok: false, rule, at, char } (`word` too when step 5 refused).
import { makeReferenceNfc } from "./nfc-reference.mjs";

const ZWNJ = 0x200c, ZWJ = 0x200d, BLACK_FLAG = 0x1f3f4, TAG_END = 0xe007f;
const isFlagTag = (c) => (c >= 0xe0030 && c <= 0xe0039) || (c >= 0xe0061 && c <= 0xe007a);
const isSkinTone = (c) => c >= 0x1f3fb && c <= 0x1f3ff;

/** The refusal each group of `never` gives (the names of sdk-v2 word-fold.ts). */
export const NEVER_RULE = {
  controls: "control", privateUse: "private-use", surrogates: "surrogate", bidiControls: "bidi-control",
  invisibles: "invisible", tagCharacters: "tag-character",
};

function finder(rows) {
  return (c) => {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid][0] > c) hi = mid;
      else lo = mid + 1;
    }
    return lo > 0 && c <= rows[lo - 1][1] ? rows[lo - 1] : null;
  };
}

/** `fold` is fold.json, parsed. */
export function makeWordFold(fold) {
  for (const k of ["nfkcCasefold", "decomposition", "ccc", "composition", "extendedPictographic", "joiningType", "emojiKept", "refusedWord", "never"]) {
    if (!(k in fold)) throw new Error(`fold data has no ${k}`);
  }
  const cf = new Map();
  for (const r of fold.nfkcCasefold) {
    const [lo, hi, m, step] = r;
    if (r.length === 4) for (let c = lo; c <= hi; c += step) cf.set(c, [m[0] + (c - lo)]);
    else for (let c = lo; c <= hi; c++) cf.set(c, m);
  }
  const kept = new Set(fold.emojiKept);
  const nfcRef = makeReferenceNfc(fold);
  const pictRow = finder(fold.extendedPictographic);
  const joinRow = finder(fold.joiningType);
  const cccRow = finder(fold.ccc);
  const refusedRow = finder(fold.refusedWord);
  const neverRows = Object.entries(fold.never).map(([group, rows]) => [group, finder(rows)]);
  const isPictograph = (c) => pictRow(c) !== null;
  const cccOf = (c) => cccRow(c)?.[2] ?? 0;
  const neverGroup = (c) => neverRows.find(([, has]) => has(c) !== null)?.[0] ?? null;
  const mapped = (c) => cf.get(c) ?? [c];
  const changes = (c) => {
    const m = cf.get(c);
    return m !== undefined && !(m.length === 1 && m[0] === c);
  };

  /** One letter for each scalar, so that a context is a pattern over a string: P a pictograph, S a skin tone,
   *  F the black flag (also a pictograph: matched as F), t a flag's tag digit or letter, e the end tag, and for the
   *  joining rule D, L, R, T, or x for none. Two strings, because a scalar has both kinds of class. */
  const emojiClass = (c) => (c === BLACK_FLAG ? "F" : isPictograph(c) ? "P" : isSkinTone(c) ? "S" : isFlagTag(c) ? "t" : c === TAG_END ? "e" : "x");
  const joinClass = (c) => joinRow(c)?.[2] ?? "x";

  /** Whether the joiner at s[i] is in a context of section 2.1 or 2.2. */
  function joinerOk(s, i) {
    if (i > 0 && cccOf(s[i - 1]) === 9) return true; // directly after a virama: either joiner, whatever follows
    const before = s.slice(0, i), after = s.slice(i + 1);
    if (s[i] === ZWJ) {
      // R1: (a pictograph | a pictograph and a skin tone | a whole flag) U+200D (a pictograph)
      const b = before.map(emojiClass).join(""), a = after.map(emojiClass).join("");
      return /(?:[PF]|[PF]S|Ft{3,7}e)$/.test(b) && /^[PF]/.test(a);
    }
    // R2: (L or D) T* U+200C T* (R or D)
    const b = before.map(joinClass).join(""), a = after.map(joinClass).join("");
    return /[LD]T*$/.test(b) && /^T*[RD]/.test(a);
  }

  /** The indices of the tag characters of the flags in `s` (the shape of section 2.3). */
  function flagTags(s) {
    const out = new Set();
    for (let p = 0; p < s.length; p++) {
      if (s[p] !== BLACK_FLAG) continue;
      let j = p + 1;
      while (j < s.length && isFlagTag(s[j])) j++;
      const count = j - p - 1;
      if (count >= 3 && count <= 7 && s[j] === TAG_END) for (let k = p + 1; k <= j; k++) out.add(k);
    }
    return out;
  }

  function foldWord(typed) {
    const inFlag = flagTags(typed);
    for (let i = 0; i < typed.length; i++) {
      const c = typed[i];
      if (inFlag.has(i)) continue;
      const group = neverGroup(c);
      if (group !== null && changes(c)) return { ok: false, rule: NEVER_RULE[group], at: i, char: c };
    }
    const out = [];
    typed.forEach((c, i) => {
      if (inFlag.has(i) || c === ZWJ || c === ZWNJ || kept.has(c)) out.push(c);
      else out.push(...mapped(c));
    });
    let s = nfcRef.nfc(out);
    for (;;) {
      const failing = new Set();
      for (let i = 0; i < s.length; i++) if ((s[i] === ZWJ || s[i] === ZWNJ) && !joinerOk(s, i)) failing.add(i);
      if (!failing.size) break;
      s = nfcRef.nfc(s.filter((_, i) => !failing.has(i)));
    }
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c < 0x80 || c === ZWJ || c === ZWNJ || isFlagTag(c) || c === TAG_END) continue;
      if (refusedRow(c) !== null) return { ok: false, rule: "refused-character", at: i, char: c, word: s };
    }
    return { ok: true, word: s };
  }

  return { fold: foldWord, joinerOk, flagTags, isPictograph, cccOf, joinClass, mapped, nfc: nfcRef.nfc };
}
