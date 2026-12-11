# Emoji and joiners in a word (`topic-word/1`)

Status: working ruling of 2026-12-11 (integration owner, on the founder's direction of 2026-12-10); being built.
Nothing here is frozen. This note is the specification the chain rule, the generator, the fold and the SDK are
built from; `docs/DESIGN.md` §12.5 and `docs/TAG-DESIGN.md` take its content when the build is merged.

## 1. What changes, in one paragraph

A word is an id, and an id has one spelling. Until now a word could not hold a joiner (U+200D, U+200C) or a tag
character at all, so a family emoji became its separate people, the flags of England, Scotland and Wales became one
black flag, and two Persian spellings that differ by a joiner became one word. Now a word keeps a joiner or a tag
character where it shows, and only there. Everything else about a word is as it was.

The founder's direction (2026-12-10): "ensure tag names can be complex emojis. Flags are definitely a great tag
name. A family with certain skin colors is a great tag name. … Even IDs should be as flexible as we can without
breaking URI stuff or violating really good industry standard best practice rules we can point to."

## 2. The rule

A word is still 1 to 255 bytes of well-formed UTF-8, its ASCII only `a`-`z`, `0`-`9`, `-`, `_`, `.`, in NFC,
holding no scalar of the word table, and passing the three shape rules. Four things are new.

### 2.1 The joiner U+200D between pictographs (R1)

U+200D is admitted when both hold:

- **before it**: a pictograph; or a skin tone (U+1F3FB to U+1F3FF) directly after a pictograph; or the end tag
  U+E007F of a flag that §2.3 admits;
- **directly after it**: a pictograph.

A *pictograph* is a scalar with the Unicode property Extended_Pictographic in the pinned table (§4). There is no
list of approved sequences: any pictograph joined to any pictograph is a word.

Decided while building (2026-12-11), each bound by a vector:

- A skin tone counts before U+200D only directly after a pictograph. A skin tone after a letter, after another
  skin tone or first in the word, then U+200D, is refused.
- Directly after U+200D only a pictograph counts. A skin tone or a regional indicator there is refused (neither is
  Extended_Pictographic; the generator checks that), and so is a second joiner.
- U+200D between two joining letters is refused: the joining rule of §2.2 is U+200C's alone.
- The end tag counts before U+200D only as the last scalar of a flag that §2.3 admits. The scan of §2.7 has
  already refused any other end tag by the time it reaches the joiner.

Sources: the structure is UTS #51 (ED-16, §1.4.9) and the grapheme rule UAX #29 GB11. UAX #31 §7.2 (the Emoji
Profile) is the precedent for keeping the joiner and the tag characters inside an emoji and nowhere else. UAX #31
R8 (hashtags) is the precedent for admitting Extended_Pictographic and Emoji_Component in an id. ENSIP-15 is the
precedent for treating emoji apart from text and for dropping U+FE0F.

**The list-free recogniser is this project's own design, assembled from those parts. No standard defines one.**
The reason for no list: an unchangeable rule cannot follow a list that changes every year, and Unicode says the
recommended (RGI) list has no stability policy. ENS can use a list only because its normaliser lives off chain and
follows the latest Unicode.

**Where this departs from UAX #31 R8, on purpose.** R8 says to compare hashtags after NFKC_Casefold. That fold
deletes U+200D and the tag characters, so three national flags would become one black flag and a family would
become four people. The fold of a word (§3) keeps them inside an emoji.

Do not cite UAX #31 R2 (immutable identifiers) for emoji: its Pattern_Syntax exclusion covers many emoji of the
symbol blocks (the heart, the skull).

### 2.2 The joiners in a word of letters (R2)

The two rules of IDNA2008 (RFC 5892 appendix A.1 and A.2; UTS #39 §3.1.1 carries the same contexts), in full:

- U+200C or U+200D is admitted directly after a virama (a scalar of canonical combining class 9);
- U+200C is also admitted where `(L or D) T* U+200C T* (R or D)` matches around it: looking back over any
  number of Transparent scalars there is a Left_Joining or Dual_Joining scalar, and looking forward over any number
  of Transparent scalars there is a Right_Joining or Dual_Joining scalar. The classes are Unicode's Joining_Type in
  the pinned table (§4).

Decided while building (2026-12-11), each bound by a vector:

- For U+200D either rule is enough: directly after a virama, or R1 (§2.1). For U+200C: directly after a virama,
  or the joining rule.
- After a virama nothing is asked of what follows the joiner, as in RFC 5892. So a joiner may be the last scalar
  of a word when it directly follows a virama (a Malayalam chillu written the old way, U+0D28 U+0D4D U+200D). In
  every other case a joiner that is the first or the last scalar of a word is refused: R1 and the joining rule
  each need a scalar on both sides.
- A joiner directly after a joiner is refused, in all four orders. A joiner is not a virama, not a pictograph and
  has no joining class (the generator checks that U+200C and U+200D are in no row of the joining table).
- `T*` walks over Transparent scalars only. Any other scalar ends the walk: a letter that does not join, a joiner,
  a Join_Causing scalar. The walk reads a neighbour's class whether or not the word table admits that neighbour;
  if it does not, the scan refuses the word there when it reaches it.

This is the Persian case (two words that differ only by U+200C) and the Indic conjunct case. IDNA2003 removed both
joiners; IDNA2008 put them back in these contexts, at a real cost of migration. A joiner anywhere else, for
example between two Latin letters, is refused in a stored word.

A limit to state plainly: a script encoded after the pin has no joining types and no virama in the table, so a
joiner inside a word of that script is refused until a new word Type. Words of that script without a joiner work
from the first day (unassigned code points are admitted).

### 2.3 Tag characters only as a flag (R3)

A tag character is admitted only inside this sequence:

    U+1F3F4, then 3 to 7 scalars each in U+E0030..U+E0039 or U+E0061..U+E007A, then U+E007F

The black flag, tag digits and small tag letters, the end tag. The shape is a CLDR subdivision id (a region of two
letters or three digits, then one to four letters or digits) or a three-digit region code: UTS #51 annex C. The
code is not checked against a list, so a valid flag that vendors do not draw yet (California, `usca`) and a
subdivision created later are words. A tag character anywhere else is refused: a capital tag letter, a sequence
with no end tag, fewer than 3 or more than 7 tag characters, a tag character after any scalar but U+1F3F4 or
another tag character of the same flag. The black flag alone stays a word, different from every flag made with it.

Decided while building (2026-12-11): the tag characters a flag can hold (U+E0030..U+E0039, U+E0061..U+E007A,
U+E007F) are the ones the context rule judges. Every other tag character (a capital tag letter, U+E0001,
U+E0020..U+E002F, U+E003A..U+E0060, U+E007B..U+E007E) is never in context, and stays a plain scalar of the word
table (§2.7 gives the codes).

### 2.4 U+FE0F and U+FE0E stay out of a word (R4)

The variation selectors are refused in a stored word, and the fold removes them. So an emoji has one id: a heart
typed with U+FE0F and without it are the same word. This is ENSIP-15's choice (U+FE0F is stripped from the hashed
name and a display step puts it back) and the U+FE0F-dropping variant of UAX #31 §7.2.

A reader may put U+FE0F back when it shows a word: after a pictograph (Extended_Pictographic) with
Emoji_Presentation=No that is not followed by a skin tone, and between a digit and U+20E3 (a keycap). Or it shows
the `label:und`, which holds the form that was typed. This is display, and the reader's choice.

### 2.5 No other new rule

A lone regional indicator, three in a row, a skin tone after a letter, a skin tone after a pictograph that is not
a person: admitted, as before. None makes a second spelling of an id.

### 2.6 Unchanged, with the reason written down

- **Private use stays refused in a word.** IDNA2008 and UAX #31 exclude it, and RFC 3987 excludes private use from
  an IRI path. It can never become a letter, so refusing it never refuses the future. (A text and a name admit
  it.)
- **Unassigned code points stay admitted in a word** (the founder, 2026-12-10). A code point is judged forever by
  this Realm's pinned table, never by a newer one; a word holding a code point that Unicode later assigns keeps the
  id it has. That is the only way "a word equals its own fold" and "unassigned code points are admitted" fit
  together.

### 2.7 The refusal code

Code **15** (new) is given for exactly these scalars, when one stands outside the contexts of §2.1 to §2.3: U+200C,
U+200D, and the tag characters a flag can hold, which are U+E0030..U+E0039, U+E0061..U+E007A and U+E007F. For no
other scalar. Code 7 stays "a scalar of the word table", and every other tag character is code 7: a capital tag
letter (U+E0041..U+E005A), U+E0001, U+E0020..U+E002F, and the rest of the block. U+FE0F is code 7, as before.

Decided while building (2026-12-11), each bound by a vector:

- **One scan, front to back; the first scalar that fails decides the code.** For each scalar in turn: ASCII outside
  a word's set is 3; U+200C, U+200D or a tag character a flag can hold (§2.3) that is out of context is 15; any
  other scalar of the word table is 7. Then, as before: a malformed byte is 2 (after the codes of the scalars before
  it), not NFC is 14, and the shape rules are 4, 9 and 6. Length is 1, first.
- **Code 15 is for U+200C, U+200D and a flag's tag characters only.** A tag character no flag can hold is code 7
  where the scan meets it, as before. So a flag whose first tag character is a capital is 7 (the scan meets the
  capital first), and a flag with a capital after small tag letters is 15 (the scan meets the small letters first,
  and they are not a flag). The vectors keep words with one kind of fault (`refused15`, `refused7`) apart from
  words with several (`mixed15`, `mixed7`), so the order is bound and can be seen.
- **A joiner is judged where the scan meets it,** by looking behind and ahead. Looking ahead reads nothing at or
  past a malformed byte: U+200D followed by a pictograph cut short is 15, not 2.

## 3. The fold (what a writer does to a typed word before it stores it)

The fold is NFKC_Casefold then NFC, as before, with three exceptions that make emoji survive it. The chain checks
the result (a word must equal its own fold); the fold itself runs off chain (`fold.json` is its data; the SDK and
`tools/unicode/` each implement it; the vectors bind them).

1. **Every emoji is a word character, and is not folded as text** (ruled 2026-12-11). An emoji here is a scalar
   above U+007F with Emoji=Yes in the pinned `emoji-data.txt`: the property, not a list. The word table admits
   every one, and the fold maps every one to itself. For most emoji that changes nothing. It changes 31 scalars at
   18.0.0, the *kept emoji* (`emojiKept` in `fold.json`), which the word table's definition would otherwise refuse
   by one of two rules:
   - 22 that NFKC_Casefold would change (rule 6): U+203C, U+2049, U+2122 (trade mark, which would become `tm`),
     U+2139, U+24C2, U+3297, U+3299, U+1F201, U+1F202, U+1F21A, U+1F22F, U+1F232 to U+1F23A, U+1F250, U+1F251
     (the squared ideographs, which would become plain ideographs);
   - nine whose general category is a math symbol or punctuation (rule 5), and which no mapping changes: U+2194,
     U+25FB, U+25FC, U+25FD, U+25FE, U+2934, U+2935 (`Sm`), U+3030 (`Pd`), U+303D (`Po`).

   The reason: the acceptance the integration owner ruled is "every RGI sequence folds to an admitted word", with
   the keycaps of `#` and `*` as the only named exceptions (they are ASCII delimiters). Without the nine, ten RGI
   sequences were not words (the nine as basic emoji, and head shaking horizontally, U+1F642 U+200D U+2194 U+FE0F).
   And U+203C and U+2049, punctuation among the 22, had already shown that general category does not keep an emoji
   out. The generator computes the set from the data, stops if it is not exactly these 31 at 18.0.0, and stops,
   naming the scalar, if any emoji above U+007F is still refused by a rule other than those two (a noncharacter, a
   default-ignorable, rule 3 or rule 4). At 18.0.0 none is. The ASCII scalars with Emoji=Yes (the digits, `#`, `*`)
   are the byte rule's, as before.
2. **A flag keeps its tag characters.** A sequence of the shape of §2.3 in the typed word is kept whole. A tag
   character outside such a sequence refuses the input, as before (`never`).
3. **A joiner is kept where it shows.** U+200D and U+200C are not removed by the NFKC_Casefold step. After that
   step and NFC, each joiner is judged by §2.1 and §2.2 in the string as it then stands (so U+FE0F between a
   pictograph and a joiner is already gone); a joiner that fails is removed. If any was removed, NFC runs again
   and the joiners are judged again, until nothing changes.

Decided while building (2026-12-11), each bound by a vector:

- **A typed word is refused, not cleaned, in the same cases as before**: a tag character outside a flag of §2.3, a
  bidi control, an invisible character (the `never` groups of `fold.json`, where the mapping would change the
  scalar). The fold looks for flags in the word as typed, before it maps anything. So U+FE0F typed inside a flag's
  tag characters refuses the input, and so does a flag with a capital tag letter: neither is repaired.
- **All failing joiners of one pass are removed together**, then NFC runs, then every joiner left is judged again.
  Two passes are needed for U+0915 U+0301 U+200D U+094D U+200D: the first pass removes the first joiner (it
  follows an accent) and keeps the last (it follows the virama); NFC then moves the virama before the accent, the
  last joiner now follows the accent, and the second pass removes it. The fold is U+0915 U+094D U+0301.
- **A doubled joiner loses both.** Between two pictographs, U+200D U+200D folds to nothing between them: neither
  joiner has a pictograph on both sides.
- **U+FE0F after a kept emoji is removed like any other**: U+2122 U+FE0F folds to U+2122.
- **The fold does not cure a scalar the word table refuses and no mapping changes** (private use, a symbol that
  is not an emoji and is outside the admitted set). The reference fold in `tools/unicode/` reports it
  (`refused-character`); the chain's answer for the word is code 7.
- **An unassigned default-ignorable code point is deleted from a typed word without a refusal, while an assigned
  invisible character refuses the input. Left as it was before this note.** NFKC_Casefold itself removes every
  default-ignorable code point, so that removal is Unicode's mapping at work. The fold refuses only what it would
  otherwise have to clean by a rule of its own: the `never` groups, which hold assigned code points only.

The fold must be idempotent (`fold(fold(x)) = fold(x)`), and the chain must admit `fold(x)` unless a shape rule,
the length or an ASCII rule refuses it. Both are tested on the vectors and by a random search.

Two RGI keycaps cannot be words, for a reason older than this note: keycap `#` and keycap `*` fold to `#` and `*`
followed by U+20E3, and neither ASCII character is in a word (`#` is the URI fragment delimiter).

## 4. Data, pinned at Unicode 18.0.0

| Table | From | Size |
|---|---|---|
| PICTOGRAPH | Extended_Pictographic, `emoji/emoji-data.txt` | 156 rows of 6 bytes: 936 bytes |
| JOINING | Joining_Type D, L, R, T, `extracted/DerivedJoiningType.txt` | 528 rows of 7 bytes: 3,696 bytes |
| virama | canonical combining class 9; already in the NFC table | 69 scalars, no new table |

Row formats: PICTOGRAPH is lo (3) | hi (3); JOINING is lo (3) | hi (3) | class (1), class 1 D, 2 L, 3 R, 4 T.
Sorted, disjoint, adjacent ranges of one class merged. `src/profiles/TopicContextTables.sol` holds both.

The generator makes both tables from the pinned files (`tools/unicode-tables.mjs`; `tools/unicode/README.md`), and
`--check` holds `src/profiles/TopicContextTables.sol` to it. The generated tables equal, byte for byte, the ones
first made by hand:

| | Rows | Bytes | keccak256 |
|---|---|---|---|
| PICTOGRAPH | 156 | 936 | `0x9af73f3e24e6de0ddad1ba711676c066f894898e13d2ecad74719400465cd24a` |
| JOINING | 528 | 3,696 | `0x2229aa727d7ee8aa5e3bab5105fdfe089e81473a56bec46c6c2a608624183001` |
| the table contract's code, `0x00` then both | | 4,633 | `0x3818fda8f200a8594d9c62287ffa1ae39b8095568aa90c324c57a536d9165009` |

The word table changes by the 31 kept emoji of §3 and by nothing else (checked): 1,194 ranges in 685 rows, 4,110
bytes, keccak256 `0x9ab311a2c849f439095ee2f6f652753a7a2d6d97bdf3894ade34a418772e401e` (before: 1,183 ranges in
674 rows, 4,044 bytes). U+200C, U+200D, the variation selectors and every tag character are still rows of it. The
text table and the three NFC tables are the same bytes as before.

Stated from the data by the generator (`tools/unicode/out/emoji-facts.txt` has each list in full):

**(i) Reserved ranges that are pictographs.** Extended_Pictographic covers 2,830 code points. 1,426 of them are
unassigned at 18.0.0, in 34 ranges: 33 gaps inside the emoji blocks from U+1F02C to U+1FAFF (404 code points), and
U+1FC00..U+1FFFD (1,022). The word table admits an unassigned code point and the context rule reads PICTOGRAPH
alone, so each of these is a word character today and U+200D joins it as it joins any pictograph. It keeps that
reading in this Realm whatever a later Unicode version puts there. No other unassigned code point is a pictograph:
an emoji encoded later outside these ranges is a word character from the first day, and cannot be joined by U+200D
until a new word Type.

**(ii) Reserved ranges that are default-ignorable.** 3,769 unassigned code points carry
Default_Ignorable_Code_Point, in 6 ranges: U+2065, U+FFF0..U+FFF8, U+E0000, U+E0002..U+E001F, U+E0080..U+E00FF and
U+E01F0..U+E0FFF. NFKC_Casefold maps every one of them to nothing, so the fold deletes one from a typed word
(without refusing: `never` holds assigned code points only). The word table refuses every one of them (rule 2 of
the definition: every default-ignorable, assigned or not; code 7). So no stored word holds one, and "a word equals
its own fold" holds for them as for every other code point. They are the one kind of unassigned code point a word
does not admit, with the noncharacters.

**(iii) The emoji files.** 3,970 of the 3,972 RGI sequences fold to an admitted word; the two that do not are the
keycaps of `#` and `*` (§3). No two RGI sequences fold to one word; typed forms that fold to one word differ only
by U+FE0F (1,410 pairs among the 5,244 lines of `emoji-test.txt`). No scalar above U+007F with Emoji=Yes is a row of
the word table (1,435 scalars), and no assigned pictograph is.

Checked by the generator on every run, because the rules above rely on it: each of the 69 viramas is admitted by
the word table and reads as class 9 from the NFC table; U+200C and U+200D are in no JOINING row; no skin tone and
no regional indicator is in PICTOGRAPH, and U+1F3F4 is; every element of every RGI zwj sequence starts with a
pictograph, and the fold takes nothing from any sequence of the emoji files but U+FE0F; each kept emoji is its own
NFC in every word (U+2194 composes only with the overlay U+0338, which no word holds).

## 5. Where the tables live on chain

`TopicWordRule` is 22,747 bytes of the 24,576 a contract may hold, so the 4,632 bytes of new table do not fit in
it. They are the code of a second contract, the context table: `0x00 | PICTOGRAPH | JOINING` (a STOP byte, then
data; it can never run, so it can never change or be destroyed).

- `TopicWordRule`'s constructor creates the table (a plain CREATE, in the constructor only: the rule's runtime
  holds no CREATE, as the kernel's code scan requires).
- The rule finds its table at run time from its own address: the CREATE address of (the rule, nonce 1). No
  immutable and no storage, so the rule's runtime code, and with it the Type's id, is the same bytes on every
  chain (the profile immutables gate stays green).
- The rule reads the table with EXTCODECOPY only when a word holds U+200D or U+200C in a context that needs a
  table (R1, or R2's second rule). A word with no joiner pays nothing new.

## 6. Acceptance (the integration owner's list)

- Every RGI sequence in the pinned emoji files folds to an admitted word, and no two different RGI sequences fold
  to the same word unless they differ only by U+FE0F. (Named exceptions: keycap `#` and keycap `*`, §3.)
- England, Scotland and Wales are three ids, each different from the bare black flag. A valid non-RGI subdivision
  (California, `usca`) is admitted. A flag tag sequence with no terminator, with a capital tag letter, or over the
  length is refused.
- Rainbow flag differs from white flag then rainbow; a family differs from its separate people; a heart with and
  without U+FE0F is one id; a keycap works.
- A Persian word with U+200C keeps it and differs from the same letters without it; an Indic conjunct with U+200D
  after a virama keeps it; a joiner between two Latin letters is refused as stored and removed by the fold as
  typed.
- A flag (two regional indicators), a family with skin tones and the flag of Scotland are each a valid id and a
  valid text.

## 7. Cost

To be filled from measurement when built: gas per joiner and per flag, the dearest 255-byte word against the
grammar's gas ceiling, the rule's and the table's size, the deploy cost of the table.

## 8. A later word Type

The law (ruled 2026-12-11; `docs/EVOLUTION.md` has it with what a later Type needs on a live Realm):

**A later word Type is accepted as a topic only for bytes that every earlier word rule refuses. A word that an
earlier rule admits keeps its one id forever.**

This rule's reach, so the law is rarely needed: a new emoji of a shape §2 knows (a new pictograph in the reserved
ranges, a new family, a new subdivision flag) is a word on the contracts as deployed. A later Type is needed only
for a new kind of sequence, a joiner in a script encoded after the pin, or a newer table. The earlier rule is an
immutable contract the later validator can ask, which is what makes the law checkable.
