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
  length is refused.
- Rainbow flag differs from white flag then rainbow; a family differs from its separate people; a heart with and
  without U+FE0F is one id; a keycap works.
- A Persian word with U+200C keeps it and differs from the same letters without it; an Indic conjunct with U+200D
  after a virama keeps it; a joiner between two Latin letters is refused as stored and removed by the fold as
  typed.
- A flag (two regional indicators), a family with skin tones and the flag of Scotland are each a valid id and a
  valid text.

## 7. Cost

Measured on the prague build (`FOUNDRY_PROFILE=ci`), with the word table as it stood before the emoji rows of §4
were added to it (674 rows), so that "before" and "now" differ only by the scan. A figure is the gas of one call
of the rule's `accept` (what the kernel pays the rule for one word; the transaction's own cost and the record are
not in it), each word as the first of its transaction that needs the table. `test/profiles/EmojiIds.t.sol` prints
every figure (`test_log_the_cost_of_the_named_words`,
`test_the_dear_words_of_the_context_scan_are_within_the_ceiling`, `test_log_the_deploy_gas`).

**The named words.** "Before" is the same word without its joiners or tag characters, which is the nearest word
the old rule admitted (it refused the joined word with code 7).

| Word | Bytes | Before, without joiners | Now, without joiners | Now, as written | An ASCII word of that length, now |
|---|---|---|---|---|---|
| woman, U+200D, laptop (one joiner) | 11 | 14,253 (8 bytes) | 14,591 | 25,466 | 2,571 |
| family of four (three joiners) | 25 | 17,669 (16 bytes) | 18,007 | 45,635 | 4,265 |
| family of four with skin tones (three joiners) | 41 | 24,503 (32 bytes) | 24,841 | 55,361 | 6,201 |
| flag of England, of Scotland, of Wales (each) | 28 | 12,420 (the black flag alone, 4 bytes) | 13,304 | 23,596 | 4,628 |
| rainbow flag (white flag, U+200D, rainbow) | 11 | 15,557 (8 bytes) | 16,332 | 28,238 | 2,571 |
| a Persian word with U+200C (U+0645 U+06CC U+200C U+062E U+0648 U+0627 U+0647 U+0645) | 17 | 29,755 (14 bytes) | 30,382 | 46,026 | 3,297 |
| ka, virama, U+200D, ssa | 12 | 20,445 (9 bytes) | 20,582 | 29,883 | 2,692 |

**What a joiner costs.** From the table: one U+200D between two emoji 10,875 gas (woman, U+200D, laptop); the
three of a family 27,628 (9,209 each); one U+200C in the Persian word 15,644; U+200D after a virama 9,301; the six
scalars of a flag after the black flag 10,292. A joiner between pictographs copies the pictograph table (936
bytes) and searches it twice; a U+200C between letters copies the joining table (3,696 bytes) and searches it for
each scalar it looks at; both pay their own share of the normal-form check. A joiner directly after a virama and a
flag read no table. The first joiner of a transaction that needs the table pays 2,500 of its cost for the cold read
of the table's account (2,600, against 100 for a later read). In a word of many, each further U+200C between
letters with a mark on each side costs about 10,050 (measured from 6 to 24 of them), and each Transparent scalar a
walk passes about 665: a run of scalars of one row of the joining table is searched for once (the scan keeps the
row it found last).

**A word with no joiner and no tag character** costs what it did, plus the tests that send a joiner to its rule
and cut the remembered stretch at the black flag: an ASCII word 13 gas more at every length (1 byte: 1,348 to
1,361; 255 bytes: 32,082 to 32,095); 240 bytes of Latin-1 241,827 to 241,964 (137 more); 254 bytes of Arabic
161,044 to 161,181 (137 more); 240 bytes of CJK 135,741 to 136,107 (366 more); 240 bytes of emoji 113,309 to
113,647 (338 more); a keycap 12,765 to 13,131 (366 more). The black flag alone costs 884 more (12,420 to 13,304):
the scan looks at what follows it. Such a word reads nothing outside the rule.

**The dearest word.** The grammar's gas ceiling is 2,600,000 for an admitted word of 255 bytes
(`test/profiles/TopicNfcVectors.t.sol`, `GRAMMAR_GAS_CEILING`); it is unchanged. These figures are one call of the
grammar in the tests' own contract, which holds the word grammar alone; they move by a few hundred gas with the
contract the grammar is compiled into. The dearest word found was 2,539,590 before; under the new rule it is
2,579,952, which is 20,048 under the ceiling (0.77 per cent): U+0626
(a composed Arabic letter), then U+16127 sixty-two times, U+200C, U+076B. U+16127 is the dearest scalar of the
normal-form check and is Transparent, so the one U+200C makes the scan walk all sixty-two. It was found by
search and is not proved to be the dearest: every joining letter of U+0600 to U+07FF on each side of that run,
1,500 random words of the family, and the named shapes of the test. The old dearest word costs 2,540,115 now. The
scan is linear in the word's length: one U+200C with 15, 30, 45 and 60 marks on each side costs 31,453, 51,251,
71,261 and 91,271 gas more than the same word with a letter in its place, and 6, 12, 18 and 24 of them in one
word cost 63,142, 123,285, 183,670 and 244,060.

**Sizes.** `TopicWordRule`'s runtime code was 22,747 bytes and is 24,279 with the 674-row word table (297 under
the 24,576 limit); it grows byte for byte with the word table (24,349 measured with a 683-row table of 4,098
bytes). The context table is 4,633 bytes. The rule's creation code was 22,773 bytes and is 35,571: it holds the
context table, and a second copy of the word table for the constructor's check (§5). `TopicRule` (620 bytes) and
`TextRule` (1,370) are unchanged.

**Deploying the rule.** One creation, table included, costs 6,486,008 gas where the rule alone cost 4,924,829
(the creation frame: the code deposits of the rule and of the table, the table's creation, and the constructor's
check of the word table, which is 167,119 of it and 5,313 bytes of the creation code). The calldata of the larger
creation code adds 184,284 (309,552 to 493,836 at 4 gas a zero byte and 16 a non-zero one).
