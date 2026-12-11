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
subdivision created later are words. A tag character anywhere else is refused in a stored word: a capital tag
letter, a sequence with no end tag, fewer than 3 or more than 7 tag characters, a tag character after any scalar but
U+1F3F4 or another tag character of the same flag. (In a typed word the fold removes such a tag character: §3.) The
black flag alone stays a word, different from every flag made with it.

Decided while building (2026-12-11): the tag characters a flag can hold (U+E0030..U+E0039, U+E0061..U+E007A,
U+E007F) are the ones the context rule judges. Every other tag character (a capital tag letter, U+E0001,
U+E0020..U+E002F, U+E003A..U+E0060, U+E007B..U+E007E) is never in context, and stays a plain scalar of the word
table (§2.7 gives the codes).

### 2.4 U+FE0F and U+FE0E stay out of a word (R4)

The variation selectors are refused in a stored word, and the fold removes them. So an emoji has one id: a heart
typed with U+FE0F and without it are the same word. This is ENSIP-15's choice (U+FE0F is stripped from the hashed
name and a display step puts it back) and the U+FE0F-dropping variant of UAX #31 §7.2.

**The display rule** (2026-12-11). A reader that shows a word puts U+FE0F back, by this rule and from the word
alone. It shows each scalar of the word in turn, and U+FE0F directly after it in two cases:

- a. the scalar is an emoji with text presentation by default (Emoji=Yes and Emoji_Presentation=No, above U+007F),
  and the scalar after it is not a skin tone (U+1F3FB to U+1F3FF);
- b. the scalar is an ASCII digit and the scalar after it is U+20E3 (a keycap).

Nowhere else: not after an emoji that shows as an emoji by default (the black flag of a flag among them:
Emoji_Presentation=Yes), not after a scalar that is not an emoji (a letter, a joiner, a tag character), not after
any other ASCII character, and never U+FE0E. So a heart U+2764 is shown as U+2764 U+FE0F; the rainbow flag U+1F3F3
U+200D U+1F308 as U+1F3F3 U+FE0F U+200D U+1F308; U+261D U+1F3FD as it is; a face, the flag of England and a word of
letters as they are.

This is display. It never changes an id: the fold removes every U+FE0F again, so `fold(show(word)) = word` for
every word (tested on every admitted word of the vectors and by a random search). The reference function is
`tools/unicode/word-show.mjs`; it reads three tables of `fold.json` (§4) and nothing else, and the `shown` pairs of
`test/vectors/emoji.json` bind any other implementation to it.

The rule follows the fully-qualified form of UTS #51 (ED-18) as far as a rule with no list can. For every
sequence of the pinned `emoji-test.txt` marked fully-qualified whose fold is a word (3,961 of the 3,963; the other
two are the keycaps of `#` and `*`), and for every RGI sequence that is a word, the rule gives that sequence back
from its word. The generator checks each one and stops if one differs. Chosen where UTS #51 or the earlier text of
this section said nothing:

- **Which scalars count.** "An emoji with text presentation by default" is read from `fold.json` as a scalar of
  `extendedPictographic` that is in neither `emojiPresentation` nor `unassigned`. At the pin that is Emoji=Yes and
  Emoji_Presentation=No above U+007F, scalar for scalar: 207 scalars (the generator checks it, and stops if a later
  data set breaks it; the list is in `tools/unicode/out/emoji-facts.txt`). The earlier text said "a pictograph with
  Emoji_Presentation=No", which also covers the 1,426 reserved code points of the emoji blocks (§4 (i)). A
  reserved code point is not an emoji, and UTS #51 defines a presentation sequence for an emoji only, so the rule
  puts nothing after one.
- **No selector before any skin tone,** whatever the emoji before it. UTS #51 puts none between a person and its
  skin tone (U+261D U+1F3FD) and would put one after an emoji that is no person (a heart, then a skin tone, are two
  emoji). Telling the two apart needs Emoji_Modifier_Base, a table the rule does not read. No sequence of the emoji
  files has a skin tone after a text-presentation emoji that is no person, and the word is an odd one; such a heart
  is shown without its selector.
- **A keycap gets its selector** (case b), though the scalar before it is ASCII. The ten digit keycaps are words
  (§6), and their fully-qualified form is digit, U+FE0F, U+20E3. No other ASCII character is followed by a selector:
  `#` and `*` are in no word.
- **An emoji inside a word of letters is treated like any other.** The rule reads no context but the next scalar,
  so the trade mark sign in a word of letters is shown with U+FE0F too. A person who types an emoji into a tag
  meant an emoji, and a rule that looked at the neighbours would need a rule for every script.

**When the typed form is kept** (a working ruling of the integration owner, 2026-12-11; the founder may strike
it). The typed form is kept as a label (the `und` label of `docs/design/display-name.md`) whenever its NFC differs
from `show(word)`: from what this display rule gives a reader for the word alone. One rule, no table of characters
and no exception. What it means here:

- A fully-qualified emoji stores no label: it is exactly `show` of its own fold (the generator proves it for the
  3,961 fully-qualified sequences that are words). So what an emoji keyboard is meant to send costs nothing more:
  a first typed form adds 585,059 gas on prague to a save in which a tag costs 393,075 to 705,204
  (`docs/design/display-name.md`, "What a write costs").
- A symbol typed bare that the rule shows in emoji style (the trade mark sign in a word of letters, a bare
  heart), and a form with U+FE0E, are kept like a capital letter: the typed form is the only way back to what the
  person typed.
- A character the fold removed (a direction mark, a joiner out of context, U+180E) is a difference too, and the
  typed form is kept.

An earlier form of the rule the same day ("not kept when it differs only by variation selectors") is replaced by
this one. A writer's default has one structural exception (selectors absent next to a joiner or in a keycap are not
kept unless asked for); `docs/design/display-name.md`, "When the typed form is kept", has it and the counts.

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

**The fold removes where Unicode removes** (working ruling of 2026-12-11; until then the fold refused these). A
bidi control, an invisible character and a tag character outside a flag are removed from a typed word, and the
typed word is never refused for one. These are three groups of `never` in `fold.json` (`bidiControls`, 12 code
points; `invisibles`, 9; `tagCharacters`, 97), and NFKC_Casefold maps every one of their 118 code points to
nothing: the removal is Unicode's own mapping, as it already was for every other default-ignorable code point
(the combining grapheme joiner, the variation selectors, U+206A to U+206F). The fold removes nothing that
NFKC_Casefold does not. A control, a private-use character and a surrogate still refuse the typed word: no mapping
removes or changes one. `fold.json` says which, group by group, in `neverAction` (§4); an implementation reads the
action from there and hard-codes none.

The steps, in order:

1. **Flags.** Find every flag of the shape of §2.3 in the word as typed. Its tag characters are kept as they are
   (exception 2 below).
2. **Refuse or remove, by group.** For each other scalar of a group of `never`: if the group's action is `refuse`
   (`controls`, `privateUse`, `surrogates`), the typed word is refused (`control`, `private-use`, `surrogate`).
   If it is `remove` (`bidiControls`, `invisibles`, `tagCharacters`), the scalar is dropped.
3. **Map.** Every other scalar is mapped by NFKC_Casefold, except an emoji and the two joiners, which are kept
   (exceptions 1 and 3). Then NFC.
4. **Joiners.** Each U+200D and U+200C is judged by §2.1 and §2.2 in the string as it now stands; the ones that
   fail are removed together, NFC runs again, and the rest are judged again, until nothing changes.
5. **Empty.** If nothing is left, the typed word is refused (`empty`). The chain's code for an empty word is 1.
6. **What no mapping cures.** If the result holds a scalar of the word table, the fold has no word
   (`refused-character`); the chain's code for that result is 7.

The exceptions:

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
   character outside such a sequence is removed (step 2).
3. **A joiner is kept where it shows.** U+200D and U+200C are not removed by the NFKC_Casefold step. After that
   step and NFC, each joiner is judged by §2.1 and §2.2 in the string as it then stands (so U+FE0F between a
   pictograph and a joiner is already gone); a joiner that fails is removed. If any was removed, NFC runs again
   and the joiners are judged again, until nothing changes. So a joiner out of context never refuses a typed word:
   a Persian word typed with a trailing U+200C folds to the word without it, and Arabic heh typed with U+200D after
   it (to ask for the initial form) folds to heh, the typed form keeping the joiner as the label
   (`docs/design/display-name.md`). Only a stored word is refused for one, by the chain (code 15). One pass is not
   enough: removing a joiner can let NFC reorder the marks around it and put another joiner out of context (`ka`,
   U+0951, U+200C, virama, U+200D: the U+200C goes, NFC puts the virama before U+0951, and the U+200D no longer
   follows the virama). The loop ends because each pass removes at least one joiner. The vectors name both shapes.

Decided while building (2026-12-11), each bound by a vector:

- **A flag is looked for in the word as typed, before anything is removed or mapped** (step 1 before step 2).
  So the black flag, a zero width space, the tag letters of England and the end tag (U+1F3F4 U+200B U+E0067 U+E0062
  U+E0065 U+E006E U+E0067 U+E007F) is not a flag: the zero width space and all six tag characters go, and the fold is
  the black flag U+1F3F4. The other order (remove first, then look for flags) would give the flag of England. The
  reason for this order is structural: tag characters are themselves a removed group, so a flag's own tag
  characters must be found before the removal step or they would go with the stray ones; and removal is one step
  that reads each group's action from the data, not one step per group, so flags are found before all of it. What
  follows from it: the fold never builds a flag that was not typed as one, and step 1 reads the typed word once and
  nothing later can make or unmake a flag (no mapping gives a tag character or the black flag; the generator checks
  that). No sequence of the emoji files has anything between the black flag and its tag characters. U+FE0F typed
  there has the same effect. The other odd case goes the other way and is as intended: a man, a zero width space,
  U+200D, a woman folds to the family (man, U+200D, woman), because a removed scalar leaves no trace and the joiner
  is judged where it then stands. Both are named in `namedFolds` of the vectors.
- **A broken flag folds to what is left around its tag characters.** A flag with no end tag, with a capital tag
  letter, or with fewer than 3 or more than 7 tag characters is not a flag: every tag character is removed. U+1F3F4
  U+E0067 U+E0062 U+E0065 U+E006E U+E0067 (England without its end tag) folds to the black flag U+1F3F4, and the
  letter `a` followed by the same tag characters folds to `a`. A tag character after a whole flag is removed and
  the flag stays whole.
- **A removed scalar leaves no trace.** What stood on its two sides meets: `e`, a zero width space, U+0301 folds to
  U+00E9; a pictograph, a zero width space, U+200D, a pictograph keeps its joiner (step 4 judges the joiner after
  the removal).
- **A typed word of which nothing is left is refused with `empty`**: a zero width space alone, tag characters
  alone, U+FE0F alone, a joiner alone. The fold never returns an empty word.
- **A removal can change what a person saw.** A right-to-left override (U+202E) changes the order letters are
  drawn in, and the fold removes it: the word is the letters in the order they were typed. A writer's interface
  should show the word it will store.
- **All failing joiners of one pass are removed together**, then NFC runs, then every joiner left is judged again.
  Two passes are needed for U+0915 U+0301 U+200D U+094D U+200D: the first pass removes the first joiner (it
  follows an accent) and keeps the last (it follows the virama); NFC then moves the virama before the accent, the
  last joiner now follows the accent, and the second pass removes it. The fold is U+0915 U+094D U+0301.
- **A doubled joiner loses both.** Between two pictographs, U+200D U+200D folds to nothing between them: neither
  joiner has a pictograph on both sides.
- **U+FE0F after a kept emoji is removed like any other**: U+2122 U+FE0F folds to U+2122.
- **The fold does not cure a scalar the word table refuses and no mapping changes** (a symbol that is not an
  emoji and is outside the admitted set). The reference fold in `tools/unicode/` reports it
  (`refused-character`); the chain's answer for the word is code 7.
- **Every default-ignorable code point is deleted from a typed word without a refusal**, assigned or not.
  NFKC_Casefold itself removes each of them (and nothing else), so the removal is Unicode's mapping at work. Until
  2026-12-11 the fold refused the assigned ones of the three groups and deleted the rest.

The fold must be idempotent (`fold(fold(x)) = fold(x)`), and the chain must admit `fold(x)` unless a shape rule,
the length or an ASCII rule refuses it. Both are tested on the vectors and by a random search; and each of the 118
code points the fold removes is tested alone, between two letters, before a capital, between a base and a combining
mark, on each side of a joiner between two emoji, after a virama, between a virama and a joiner, before a flag,
after a flag, and at two places inside a flag (`tools/test/unicode-word.test.mjs`).

**What the fold still refuses.** The reference fold answers one of five rules, and each has one cause:

| Rule | The typed word holds | Example | Can a person see it? |
|---|---|---|---|
| `control` | a control: U+0000 to U+001F, U+007F to U+009F (65 code points) | the escape character U+001B | No, but for the ones that are white space (tab, line feed), which a writer's white-space step takes before the fold |
| `private-use` | a private-use character (137,468 code points) | U+E000 | Sometimes: a font may draw it, or it shows as an empty box |
| `surrogate` | a lone surrogate (2,048 code points) | U+D800 | No. It cannot be in well-formed UTF-8; only a program's malformed string holds one |
| `empty` | nothing after the removals | a zero width space alone | No |
| `refused-character` | a scalar of the word table that no mapping changes (7,065 code points from U+0080, below) | the arrow U+2190 | Mostly yes |

No Unicode mapping removes or changes a control, a private-use character or a surrogate, so the fold has nothing
to do with one but refuse. An implementation whose fold step refuses nothing by itself, and leaves these for its
check of the folded word, gives no word either: the chain's code is 3 or 7 for a control, 7 for a private-use
character or another scalar of the word table, 1 for an empty word (tested on every `foldRefuses` entry). The
scalars behind `refused-character`, by kind, each with one example:

- punctuation and symbols that are not emoji (general categories Pc, Pd, Pe, Pf, Pi, Po, Ps, Sc, Sk, Sm, So: 6,949
  code points): the arrow U+2190, the section sign U+00A7. Visible, with a few that are drawn blank (the blank
  braille pattern U+2800);
- the 15 cosmetic letters and overlays of rule 4: the tatweel U+0640. Visible;
- format characters that are not default-ignorable (32 code points: U+0600 to U+0605, U+06DD, U+070F, U+0890,
  U+0891, U+08E2, U+FFF9 to U+FFFB, U+110BD, U+110CD, U+13430 to U+1343F): the Arabic number sign U+0600 is drawn;
  the interlinear annotation characters U+FFF9 to U+FFFB and the Egyptian hieroglyph format controls U+13430 to
  U+1343F are not;
- the 66 noncharacters: U+FDD0. Not drawn;
- the line and paragraph separators U+2028 and U+2029 and the Ogham space mark U+1680: white space, which a
  writer's white-space step takes before the fold.

So a refusal whose cause a person cannot see remains in these cases: a control that is not white space, a
noncharacter, U+FFF9 to U+FFFB, U+13430 to U+1343F, a symbol that is drawn blank, a private-use character no font
draws, and a typed word made only of characters the fold removes. An interface should name the character (the
reference fold returns its index and its code point). None of them is a character a keyboard sends or that
copying a word from a page carries along, which the three groups were: the marks U+200E and U+200F a right-to-left
keyboard can send, a zero width space or a byte order mark from a page, a soft hyphen.

After the fold the chain may still refuse the word, as before and for causes a person can see: an ASCII character
outside a word's set (a space, `#`: code 3), a final full stop (4), a first hyphen (9), the shape of an address
(6), more than 255 bytes (1).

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

Two more tables are data of the fold and of the display rule only. No contract holds them and the chain reads
neither (`fold.json`, pinned at the same version):

| Key of `fold.json` | From | Shape |
|---|---|---|
| `neverAction` | this note, §3; held to NFKC_Casefold by the generator | one entry for each group of `never`, `"refuse"` or `"remove"`: `{"controls": "refuse", "privateUse": "refuse", "surrogates": "refuse", "bidiControls": "remove", "invisibles": "remove", "tagCharacters": "remove"}` |
| `emojiPresentation` | Emoji_Presentation, `emoji/emoji-data.txt` | ranges `[lo, hi]` from U+0000, the shape of `extendedPictographic`: 80 ranges, 1,228 code points |

`never` keeps its shape (ranges by group) and no code point is in two groups. The generator stops if a group marked
`remove` holds a code point that NFKC_Casefold does not map to nothing, if a group marked `refuse` holds one that
NFKC_Casefold changes, or if NFKC_Casefold maps anything to a code point of a group. At 18.0.0 every code point of
the three groups marked `remove` is mapped to nothing, so none of them stays a refusal. A reader of the file that
does not know `neverAction` and refuses all six groups is stricter and never computes a different id: where it
gives a word, it is the same word (tested on every `folds` pair).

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
without refusing, as it deletes the assigned ones (§3). The word table refuses every one of them (rule 2 of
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
NFC in every word (U+2194 composes only with the overlay U+0338, which no word holds); the groups of `never`
against their actions, as above; and for the display rule of §2.4, that its reading of "an emoji with text
presentation by default" equals Emoji=Yes and Emoji_Presentation=No above U+007F for every scalar, that U+1F3F4 has
Emoji_Presentation, and that it gives back every fully-qualified sequence of `emoji-test.txt` and every RGI
sequence from its word.

## 5. Where the tables live on chain

`TopicWordRule` was 22,747 bytes of the 24,576 a contract may hold, so the 4,632 bytes of new table do not fit in
it. They are the code of a second contract, the context table: `0x00 | PICTOGRAPH | JOINING`, 4,633 bytes (a STOP
byte, then data; a call to it runs nothing and returns nothing, and it can never change or be destroyed). Its code
hash is `0x3818fda8f200a8594d9c62287ffa1ae39b8095568aa90c324c57a536d9165009`.

- `TopicWordRule`'s constructor creates the table with a plain CREATE, as its first creation
  (`TopicProfile.createContextTable`). The constructor stops when the creation fails, when the table did not land
  where the rule will look for it, or when its code is not the stated length. CREATE stands in the constructor
  only: the rule's runtime holds no CREATE, as the kernel's code scan requires.
- The rule finds its table at run time from its own address: the CREATE address of (the rule, nonce 1)
  (`TopicProfile.contextTableOf`; a contract's nonce is 1 when its constructor starts). No immutable and no
  storage, so the rule's runtime code, and with it the Type's id, is the same bytes on every chain and on every
  build target (the profile immutables gate and the id-code gate stay green).
- The rule reads the table with EXTCODECOPY only when a joiner needs a pictograph or a joining answer: U+200D that
  is not directly after a virama and has a scalar from U+0080 after it (R1), and U+200C the same (R2's second
  rule). It copies the one table the joiner needs (936 bytes for U+200D, 3,696 for U+200C) and gives the memory
  back after the answer. A word with no joiner, a flag, and a joiner directly after a virama read nothing outside
  the rule (the virama test reads the canonical combining class from the normal-form tables the rule already
  holds).
- A rule without its table fails loudly. When the scan needs a table answer and the account at the table's address
  does not hold 4,633 bytes of code, the rule reverts `E_TOPIC_NO_TABLE(address table)`; it never returns a refusal
  code for the word and never admits it. Through the kernel the writer sees `E_REJECTED`, as for any rule revert.
  Only a rule put in place without its constructor (its runtime code copied to an address: a test's `vm.etch`, a
  genesis allocation, a state override) can be in that state: the registry admits a native rule only at the
  CREATE2 address of its creation code, so a registered rule ran its constructor. A word that needs no table
  answer is judged as usual by such a rule.
- Every deploy path runs the constructor, so every one creates the table: the registry's factory path (CREATE2
  through the deterministic deployment proxy), the Solidity fixtures, the Genesis script, and the deployer tool's
  plan step for `TopicWordRule` (`tools/deploy-plan.mjs` is unchanged: the plan sends the rule's creation code as
  before). The deployer checks the table after it creates the rule, and again in `verify`: code at the CREATE
  address of (the rule, nonce 1) with the hash above (`tools/efs-fixture.mjs`, `TOPIC_CONTEXT_TABLE`).
- The scan remembers the stretch of admitted scalars its last word-table search found and passes the next scalar
  of that stretch without a second search. It relies on the word table refusing the two joiners and a flag's tag
  characters, so that no stretch holds one and each comes to the context rule; the stretch is cut at U+1F3F4 by
  the scan itself, so every black flag is met. The constructor checks that the word table of the build does
  refuse them (`TopicProfile.refusesContextScalars`) and stops if not: a build whose word table admits one of
  them cannot be deployed.

## 6. Acceptance (the integration owner's list)

- Every RGI sequence in the pinned emoji files folds to an admitted word, and no two different RGI sequences fold
  to the same word unless they differ only by U+FE0F. (Named exceptions: keycap `#` and keycap `*`, §3.)
- England, Scotland and Wales are three ids, each different from the bare black flag. A valid non-RGI subdivision
  (California, `usca`) is admitted. A flag tag sequence with no terminator, with a capital tag letter, or over the
  length is refused. (As stored. As typed, the fold removes its tag characters and the black flag is left: §3,
  2026-12-11.)
- Rainbow flag differs from white flag then rainbow; a family differs from its separate people; a heart with and
  without U+FE0F is one id; a keycap works.
- A Persian word with U+200C keeps it and differs from the same letters without it; an Indic conjunct with U+200D
  after a virama keeps it; a joiner between two Latin letters is refused as stored and removed by the fold as
  typed.
- A flag (two regional indicators), a family with skin tones and the flag of Scotland are each a valid id and a
  valid text.

## 7. Cost

Measured on the prague build (`FOUNDRY_PROFILE=ci`) with the final tables (the 685-row word table of §4). A figure
is the gas of one call of the rule's `accept` (what the kernel pays the rule for one word; the transaction's own
cost and the record are not in it), each word as the first of its transaction that needs the table.
`test/profiles/EmojiIds.t.sol` prints every figure (`test_log_the_cost_of_the_named_words`,
`test_the_dear_words_of_the_context_scan_are_within_the_ceiling`, `test_log_the_deploy_gas`). The "before" column
is the rule before this note, on its 674-row table; the old rule refused the joined word (code 7), so "before" is
the same word without its joiners or tag characters.

| Word | Bytes | Before, without joiners | Now, without joiners | Now, as written | An ASCII word of that length, now |
|---|---|---|---|---|---|
| woman, U+200D, laptop (one joiner) | 11 | 14,253 (8 bytes) | 14,623 | 25,499 | 2,571 |
| family of four (three joiners) | 25 | 17,669 (16 bytes) | 18,040 | 45,668 | 4,265 |
| family of four with skin tones (three joiners) | 41 | 24,503 (32 bytes) | 24,873 | 55,394 | 6,201 |
| flag of England, of Scotland, of Wales (each) | 28 | 12,420 (the black flag alone, 4 bytes) | 13,336 | 23,629 | 4,628 |
| rainbow flag (white flag, U+200D, rainbow) | 11 | 15,557 (8 bytes) | 16,364 | 28,271 | 2,571 |
| a Persian word with U+200C (U+0645 U+06CC U+200C U+062E U+0648 U+0627 U+0647 U+0645) | 17 | 29,755 (14 bytes) | 30,230 | 45,874 | 3,297 |
| ka, virama, U+200D, ssa | 12 | 20,445 (9 bytes) | 20,614 | 29,915 | 2,692 |

**What a joiner costs.** From the table: one U+200D between two emoji 10,876 gas (woman, U+200D, laptop); the
three of a family 27,628 (9,209 each); one U+200C in the Persian word 15,644; U+200D after a virama 9,301; the six
scalars of a flag after the black flag 10,293. A joiner between pictographs copies the pictograph table (936
bytes) and searches it twice; a U+200C between letters copies the joining table (3,696 bytes) and searches it for
each scalar it looks at; both pay their own share of the normal-form check. A joiner directly after a virama and a
flag read no table. The first joiner of a transaction that needs the table pays 2,500 of its cost for the cold read
of the table's account (2,600, against 100 for a later read). In a word of many, each further U+200C between
letters with a mark on each side costs about 10,050 (measured from 6 to 24 of them, on the 674-row table), and each
Transparent scalar a walk passes about 665: a run of scalars of one row of the joining table is searched for once
(the scan keeps the row it found last).

**A word with no joiner and no tag character** costs what it did, plus the tests that send a joiner to its rule
and cut the remembered stretch at the black flag: an ASCII word 13 gas more at every length (1 byte: 1,348 to
1,361; 255 bytes: 32,082 to 32,095); 240 bytes of Latin-1 241,827 to 241,998 (171 more); 254 bytes of Arabic
161,044 to 161,211 (167 more); 240 bytes of CJK 135,741 to 136,241 (500 more); 240 bytes of emoji 113,309 to
113,681 (372 more); a keycap 12,765 to 13,158 (393 more). The black flag alone costs 916 more (12,420 to 13,336):
the scan looks at what follows it. Such a word reads nothing outside the rule.

**The dearest word.** The grammar's gas ceiling for an admitted word of 255 bytes
(`test/profiles/TopicNfcVectors.t.sol`, `GRAMMAR_GAS_CEILING`) was 2,600,000 and is 2,630,000. These figures are
one call of the grammar in the tests' own contract, which holds the word grammar alone; they move by a few hundred
gas with the contract the grammar is compiled into. The dearest word found was 2,539,590 before; under the new
rule it is 2,579,861: U+0626 (a composed Arabic letter), then U+16127 sixty-two times, U+200C, U+076B. U+16127 is
the dearest scalar of the normal-form check and is Transparent, so the one U+200C makes the scan walk all
sixty-two. That was 0.77 per cent under the old ceiling, so the ceiling was raised by 30,000 (1.9 per cent of
room; the test holds the ceiling within 2 per cent of the dearest word found). The ceiling is a planning bound:
`gas/model.json` prices a word with a joiner, a mark or an unknown scalar by it, and nothing on chain enforces it.
The word was found by search and is not proved to be the dearest: every joining letter of U+0600 to U+07FF on each
side of that run, 1,500 random words of the family, and the named shapes of the test. The old dearest word costs
2,540,029 now. The scan is linear in the word's length: one U+200C with 15, 30, 45 and 60 marks on each side costs
31,453, 51,251, 71,261 and 91,271 gas more than the same word with a letter in its place, and 6, 12, 18 and 24 of
them in one word cost 63,142, 123,285, 183,670 and 244,060 (these eight on the 674-row table).

**Sizes.** `TopicWordRule`'s runtime code was 22,747 bytes and is 24,373: 203 under the 24,576 limit. It grows
byte for byte with the word table, so a later table with more rows than this one needs code moved out of the rule
first (the flag reader or the U+200C walk, as a second code contract). The context table is 4,633 bytes. The
rule's creation code was 22,773 bytes and is 35,760: it holds the context table, and a second copy of the word
table for the constructor's check (§5). `TopicRule` (620 bytes) is unchanged.

**Deploying the rule.** One creation, table included, costs 6,506,941 gas where the rule alone cost 4,924,829
(the creation frame: the code deposits of the rule and of the table, the table's creation, and the constructor's
check of the word table, which is about 167,000 of it and 5,313 bytes of the creation code).

## 8. A later word Type

The law (ruled 2026-12-11; `docs/EVOLUTION.md` has it with what a later Type needs on a live Realm):

**A later word Type is accepted as a topic only for bytes that every earlier word rule refuses. A word that an
earlier rule admits keeps its one id forever.**

This rule's reach, so the law is rarely needed: a new emoji of a shape §2 knows (a new pictograph in the reserved
ranges, a new family, a new subdivision flag) is a word on the contracts as deployed. A later Type is needed only
for a new kind of sequence, a joiner in a script encoded after the pin, or a newer table. The earlier rule is an
immutable contract the later validator can ask, which is what makes the law checkable.
