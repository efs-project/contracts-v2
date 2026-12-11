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

A joiner or a tag character outside the contexts of §2.1 to §2.3 is refused with code **15** (new). Code 7 stays
"a scalar of the word table". U+FE0F is code 7, as before.

## 3. The fold (what a writer does to a typed word before it stores it)

The fold is NFKC_Casefold then NFC, as before, with three exceptions that make emoji survive it. The chain checks
the result (a word must equal its own fold); the fold itself runs off chain (`fold.json` is its data; the SDK and
`tools/unicode/` each implement it; the vectors bind them).

1. **Emoji are not folded as text.** A scalar with Emoji=Yes that NFKC_Casefold would change maps to itself. At
   18.0.0 these are 22 scalars: U+203C, U+2049, U+2122 (trade mark, which would become `tm`), U+2139, U+24C2,
   U+3297, U+3299, U+1F201, U+1F202, U+1F21A, U+1F22F, U+1F232 to U+1F23A, U+1F250, U+1F251 (the squared
   ideographs, which would become plain ideographs). The word table admits them.
2. **A flag keeps its tag characters.** A sequence of the shape of §2.3 in the typed word is kept whole. A tag
   character outside such a sequence refuses the input, as before (`never`).
3. **A joiner is kept where it shows.** U+200D and U+200C are not removed by the NFKC_Casefold step. After that
   step and NFC, each joiner is judged by §2.1 and §2.2 in the string as it then stands (so U+FE0F between a
   pictograph and a joiner is already gone); a joiner that fails is removed. If any was removed, NFC runs again
   and the joiners are judged again, until nothing changes.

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

To be stated here from the data by the generator (the research could not confirm either from a policy):
(i) which reserved (unassigned) ranges of the emoji blocks carry Extended_Pictographic; (ii) which reserved ranges
are Default_Ignorable and so deleted by the fold.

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
