// SPDX-License-Identifier: MIT
// The reference display rule of a stored word (docs/design/emoji-ids.md section 2.4): from the word, which never
// holds U+FE0F, to the string a reader shows, with U+FE0F put back where an emoji needs it to show as an emoji.
// Built ONLY from the plain data of fold.json (`extendedPictographic`, `emojiPresentation`, `unassigned`). It is
// display: it never changes an id, because the fold removes every U+FE0F again (fold(show(word)) = word for every
// word the chain admits; the vectors and the tests hold it to that).
//
//   show(word scalars): each scalar of the word in turn, and U+FE0F directly after it in two cases:
//     a. the scalar is an emoji with text presentation by default (Emoji=Yes, Emoji_Presentation=No, above U+007F)
//        and the scalar after it is not a skin tone (U+1F3FB..U+1F3FF);
//     b. the scalar is an ASCII digit and the scalar after it is U+20E3 (a keycap).
//   Nowhere else: not after an emoji that shows as an emoji by default (the black flag of a flag among them), not
//   after a scalar that is not an emoji (a letter, a joiner, a tag character, a reserved code point of the emoji
//   blocks), not after any other ASCII character, and never U+FE0E.
//
// "An emoji with text presentation by default", from fold.json: a scalar of `extendedPictographic` that is in
// neither `emojiPresentation` nor `unassigned`. At the pin that is exactly Emoji=Yes and Emoji_Presentation=No above
// U+007F, scalar for scalar (the generator checks it, and stops when a later data set breaks it): every emoji
// above U+007F is a pictograph but the regional indicators and the skin tones, which have Emoji_Presentation, and
// every assigned pictograph is an emoji.
//
// The rule is list-free, as the word rule is. Where it meets UTS #51's fully-qualified form: for every sequence of
// the pinned emoji-test.txt marked fully-qualified whose fold is a word, show(fold(sequence)) is that sequence (the
// generator checks each one). Where it does not: a text-presentation emoji that is not a person, directly followed
// by a skin tone, gets no selector (telling a person from another emoji needs Emoji_Modifier_Base, a table this
// rule does not read; no sequence of the emoji files has that shape).

const VS16 = 0xfe0f, KEYCAP = 0x20e3;
const isSkinTone = (c) => c >= 0x1f3fb && c <= 0x1f3ff;
const isDigit = (c) => c >= 0x30 && c <= 0x39;

function finder(rows) {
  return (c) => {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid][0] > c) hi = mid;
      else lo = mid + 1;
    }
    return lo > 0 && c <= rows[lo - 1][1];
  };
}

/** `fold` is fold.json, parsed. */
export function makeWordShow(fold) {
  for (const k of ["extendedPictographic", "emojiPresentation", "unassigned"]) {
    if (!(k in fold)) throw new Error(`fold data has no ${k}`);
  }
  const isPictograph = finder(fold.extendedPictographic);
  const hasEmojiPresentation = finder(fold.emojiPresentation);
  const isUnassigned = finder(fold.unassigned);
  /** An emoji that shows as text unless U+FE0F follows it. */
  const isTextEmoji = (c) => isPictograph(c) && !hasEmojiPresentation(c) && !isUnassigned(c);

  /** The scalars a reader shows for the stored word `word` (scalars). */
  function show(word) {
    const out = [];
    for (let i = 0; i < word.length; i++) {
      const c = word[i];
      const next = i + 1 < word.length ? word[i + 1] : -1;
      out.push(c);
      if (isTextEmoji(c) ? !isSkinTone(next) : isDigit(c) && next === KEYCAP) out.push(VS16);
    }
    return out;
  }

  return { show, isTextEmoji, hasEmojiPresentation };
}
