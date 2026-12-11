# The Unicode generator

`tools/unicode-tables.mjs` makes, from one pinned Unicode version (**18.0.0**), every Unicode-derived table the
Topics rules and the SDK need:
- the chain's refused-character table for topic words;
- the text rule's refused set;
- the one combined table `TopicProfile` carries;
- the two context tables that say where a joiner is admitted in a word (`TopicContextTables.sol`);
- the SDK's fold data;
- the vectors.

It also holds the two reference implementations of the joiner, flag and emoji rules of a word
(`docs/design/emoji-ids.md`): the chain's twin and the fold ("Joiners, flags and emoji in a word" below).

It reads the Unicode Character Database's text files and UTS #51's emoji files, uses Node built-ins only, and is
deterministic: two runs are byte-identical. Run it from the repository root:

```
node tools/unicode-tables.mjs            # write tools/unicode/out/
node tools/unicode-tables.mjs --check    # fail when tools/unicode/out/ differs from a fresh run
node tools/unicode-tables.mjs --against src/profiles/TopicProfile.sol   # compare with a hand-written class table
node --test tools/test/unicode-tables.test.mjs tools/test/unicode-nfc-chain.test.mjs tools/test/unicode-word.test.mjs
```

The tests that read the real Unicode files fail when `18.0.0/SOURCES.json` is absent: a checkout or a CI job without
the files has not checked the tables. Only `EFS_UNICODE_REAL_DATA=skip` in the environment skips them, for a person
working on the parsers with the mini fixture alone.

## The definition

The definition is the SDK's, agreed with the contracts dev on 2026-11-26: sdk-v2
`docs/design/word-characters/generator/README.md`, "The definition". Its reference run was ICU 79.1 (`analyze.py`
beside it). This generator reaches the same tables from the UCD text files: computed with that definition, its run
on 18.0.0 is byte-identical to the SDK's `chain-table.txt`, `chain-table-without-fold.txt`,
`chain-table-refuse-unassigned.txt` and `table-vectors.txt`.

Since 2026-12-11 the word table differs from that definition in one way (`docs/design/emoji-ids.md` section 3,
ruled that day): **every emoji is a word character**. An emoji here is a scalar above U+007F with `Emoji=Yes` in
the pinned `emoji-data.txt` (`isWordEmoji`): the property, not a list. Rules 5 and 6 do not refuse it, and the fold
maps it to itself. The *kept emoji* are the ones for which that changes anything, the scalars the SDK's definition
refused: 31 at 18.0.0 (`fold.json` `emojiKept`, listed with the rule that refused each in `out/emoji-facts.txt`
and `out/summary.txt`). 22 of them `NFKC_CF` would change (rule 6). Nine have a general category of `Sm`, `Pd` or
`Po` and are changed by no mapping (rule 5): U+2194, U+25FB–U+25FE, U+2934, U+2935, U+3030, U+303D.

The reason for the nine: the acceptance ruled for the word rule is "every RGI sequence folds to an admitted word",
with the keycaps of `#` and `*` as the only named exceptions (they are ASCII delimiters); and U+203C and U+2049,
punctuation among the 22, had already shown that general category does not keep an emoji out.

The generator derives the kept emoji from the data and stops when:
- the set is not exactly the 31 of `EMOJI_KEPT_18` (a tripwire, so a change of data is seen; a fixture that does
  not assign all 31 passes when its set holds nothing else);
- any scalar above U+007F with `Emoji=Yes` is still refused, which can only be by a rule the exception does not
  lift (a noncharacter, a default-ignorable, rule 3 or rule 4); it names the scalar and the rules. At 18.0.0 there
  is none;
- a kept emoji is not its own NFC in every word (it has a canonical decomposition or a combining class, or it
  composes with a scalar a word admits; U+2194 composes only with the overlay U+0338, which rule 4 refuses);
- the emitted table is not the SDK's definition less exactly the kept emoji.

So the four SDK files are compared with tables computed in memory from the SDK's definition
(`rulesOf(d, c, { sdk: true })`), which are not emitted. `chain-table.txt`, `chain-table-without-fold.txt` and
`table-vectors.txt` in `out/` are today's and no longer equal the SDK's copies.

The word table refuses a scalar `c` in U+0080–U+10FFFF when any of these rules holds. ASCII is the byte rule's.

1. **Noncharacters:** U+FDD0–U+FDEF, and every U+xFFFE and U+xFFFF.
2. **Default-ignorables:** every `Default_Ignorable_Code_Point`, assigned or not.
3. **Never in a stored word.** These apply to assigned code points:
   - `Cc`, `Co` and `Cs`;
   - the bidi controls U+061C, U+200E, U+200F, U+202A–U+202E and U+2066–U+2069;
   - the invisibles U+200B, U+2060–U+2064, U+FEFF, U+00AD and U+180E;
   - the tag characters U+E0001 and U+E0020–U+E007F.
4. **Cosmetic letters and delimiter overlays.** These apply to assigned code points:
   - U+0640, U+07FA, U+3031–U+3035 and U+303B;
   - U+0337, U+0338, U+20D2, U+20D3, U+20E5, U+20E6 and U+20EB.
5. **The classes.** Assigned, general category none of `L*`, `M*`, `N*`, not an emoji in either sense below, and not
   one of the 93 admitted punctuation marks and symbols.
   - An **emoji**, since 2026-12-11, is any scalar above U+007F with `Emoji=Yes`.
   - An **emoji** of the SDK's definition, which still applies beside it, is any of: `Extended_Pictographic` with a
     category outside `P*`, `Sm`, `Sc` and `Z*`;
     `Regional_Indicator`; or `Emoji_Modifier`.
   - **The 93 admitted** are `left-to-sdk.json`. The file's name, and the key `leftToSdk` of `fold.json`, are kept
     from an earlier plan in which the SDK would hold a context rule for them. No such rule is in use: the chain
     admits them, the SDK writes them, a reader shows the word (docs/DESIGN.md §12.5). The name stays because the
     file is a byte-for-byte copy and the key is read by the SDK's loader.
6. **The fold:** assigned, `NFKC_CF(c)` is not `c`, and `c` is not an emoji (above U+007F with `Emoji=Yes`).

U+200C, U+200D, the variation selectors and every tag character stay rows of the word table. The chain asks its
context rule first for U+200C, U+200D and a flag's tag characters (U+E0030–U+E0039, U+E0061–U+E007A, U+E007F), and
the table for every other scalar; the generator checks that those scalars are rows, have no NFC properties and are
in no `JOINING` row.

"Assigned" means general category other than `Cn`. Some properties also list unassigned code points:
- `Default_Ignorable_Code_Point` (U+2065, U+FFF0–U+FFF8, U+E0000–U+E0FFF);
- `Extended_Pictographic` (1,426 reserved emoji code points);
- `NFKC_CF` (the unassigned default-ignorables map to nothing);
- `Noncharacter_Code_Point`.

Rules 3 to 6 apply to assigned code points only, so those lists never refuse an unassigned code point except
through rules 1 and 2.

The generator checks the explicit lists against Unicode and stops when one disagrees:
- rule 3's bidi controls must equal `Bidi_Control`;
- rule 1 must equal `Noncharacter_Code_Point`;
- `analyze.py`'s whitespace step must equal `White_Space`;
- every code point of rules 3 and 4 must be assigned;
- every code point of `left-to-sdk.json` must be admitted, and its category must equal the file's;
- `Full_Composition_Exclusion` must equal `CompositionExclusions.txt` plus singletons plus non-starter decompositions;
- `NFC_Quick_Check=No` must equal `Full_Composition_Exclusion`, code point for code point (the word table refuses
  every No scalar only because each is excluded from composition, so the fold changes it);
- `NFC_Quick_Check=Maybe` must equal the scalars that can join a scalar before them: the second of a primary
  composite, the Hangul vowel and trailing jamo (U+1161–U+1175, U+11A8–U+11C2), and a scalar outside
  `Full_Composition_Exclusion` whose full canonical decomposition starts with one of those that is a starter (the
  twelve maybe-start scalars at 18.0.0). The chain searches `PAIRS` only for a Maybe scalar, so this is what makes
  that search complete.

**Unassigned code points are admitted** (QUESTIONS item 53). That is option (i), which the owner ruled on 2026-12-10
("admit"). Option (ii), refusing every code point Unicode 18.0 leaves unassigned, was ruled out, and its outputs are
no longer emitted. `fold.json` keeps `unassigned` because the SDK uses it.

**The text rule** is RFC 9839 "Unicode Assignables" (section 4.3), less the four line breaks (LF, CR, U+2028,
U+2029). For a scalar from U+0080 it refuses:
- the C1 controls, U+0080 to U+009F;
- U+2028 LINE SEPARATOR and U+2029 PARAGRAPH SEPARATOR (the owner's ruling: a short text is one line);
- the 66 noncharacters: U+FDD0 to U+FDEF, and U+xFFFE and U+xFFFF of each of the 17 planes.

Nothing else: 100 scalars, 20 rows. Below U+0080 the grammar itself refuses the C0 controls other than tab (LF and
CR among them) and DEL (`TopicProfile.TEXT_ASCII_OK`). Until 2026-12-10 the set also held the bidi controls, `Cf`,
the default ignorables, U+FFFC and U+FFFD; James ruled that visible text is kept as raw as it can be, so they are
admitted.

The generator checks three things about the set: it is a subset of the word table; it holds every `Cc` from U+0080 and
nothing assigned that is neither a `Cc` nor one of the two line breaks; and it is exactly the set of scalars
`FilesName.excluded` refuses from U+0080 (a name and a text refuse the same code points there).

## Inputs

| Path | What |
| --- | --- |
| `18.0.0/UnicodeData.txt`, `DerivedCoreProperties.txt`, `PropList.txt`, `DerivedNormalizationProps.txt`, `CompositionExclusions.txt`, `emoji/emoji-data.txt`, `NormalizationTest.txt`, `extracted/DerivedJoiningType.txt` | As published under `https://www.unicode.org/Public/18.0.0/ucd/` (same relative paths). `DerivedJoiningType.txt` gives `Joining_Type` for the `JOINING` table. |
| `18.0.0/emoji/emoji-sequences.txt`, `emoji/emoji-zwj-sequences.txt`, `emoji/emoji-test.txt` | UTS #51's files, as published under `https://www.unicode.org/Public/18.0.0/emoji/` (beside `ucd/`, not inside it). They make no table: every sequence in them is a vector, and the generator stops if one does not fold to an admitted word (the named exceptions apart). |
| `18.0.0/SOURCES.json` | `{ unicode, license, files }`. Each of the eleven files has `name`, `url` (the address it was downloaded from), `retrieved` (the date), `sha256`, `bytes` and, once it has been downloaded a second time, `checkedAgain` (the dates of later downloads that gave the same bytes). `license` is the same record for the licence notice. |
| `18.0.0/LICENSE-UNICODE.txt` | Unicode's licence notice for its data files (Unicode License v3), byte for byte as published at `https://www.unicode.org/license.txt`. The eleven files are Unicode's, redistributed here under it; the notice must stay beside them, and the generator refuses to run when it is missing or changed. `THIRD_PARTY_NOTICES.md` lists it. |
| `left-to-sdk.json`, `vectors.json` | Byte-for-byte copies of sdk-v2 `docs/design/word-characters/` at the commit `SDK-INPUTS.json` names, which also pins their sha-256. |

The generator refuses to run when a file is missing or its size or sha-256 differs from the pin.

To move to a new Unicode version:
1. Change `UNICODE` in `derive.mjs`.
2. Download the eight UCD files from `https://www.unicode.org/Public/<version>/ucd/` (same relative paths) and the
   three sequence files from `https://www.unicode.org/Public/<version>/emoji/` into `<version>/` (the sequence files
   go in `<version>/emoji/`, beside `emoji-data.txt`), and the licence notice from
   `https://www.unicode.org/license.txt` into `<version>/LICENSE-UNICODE.txt`. A person does this; no tool here
   touches the network.
3. Run `node tools/unicode-tables.mjs --pin --date <YYYY-MM-DD>` with the day of the download. It checks that every
   file is present and says it is this version's, and writes `SOURCES.json`: per file the address, the date, the
   sha-256 and the size.
   - Six files name the version in their first line (`# PropList-18.0.0.txt`).
   - `emoji-data.txt` has a `# Version: 18.0.0` line in its header; the three sequence files have
     `# Version: 18.0` (UTS #51 numbers its files with two parts).
   - `UnicodeData.txt` has no header, no version and no date, so nothing inside it can be checked this way. Its pin
     is its sha-256, and every run ties it to the versioned files: the generator stops unless
     `Full_Composition_Exclusion` and `NFC_Quick_Check` of `DerivedNormalizationProps.txt` equal what its
     decompositions and classes give, and unless the NFC built from it passes every row of `NormalizationTest.txt`.
4. Check the files against unicode.org a second time: on another day, and better from another machine or network,
   download the files again over the ones in `<version>/` and run `--pin --date <that day>` again. It refuses a file
   that differs from its record (Unicode never changes a published version, so a difference is a bad download or a
   bad record) and otherwise adds the date to each file's `checkedAgain`.

For 18.0.0 this was done twice for the first seven files: they were first downloaded on 2026-12-10, and downloaded
again from the same addresses on 2026-12-11 (03:52 UTC), when all seven sha-256 values equalled the recorded ones.
The licence notice is the text published on 2026-12-11.

**The four files added on 2026-12-11** (`extracted/DerivedJoiningType.txt` and the three sequence files) have been
downloaded once: their records have no `checkedAgain`. Step 4 is owed for them. Until it is done, what ties them to
Unicode is this: the `JOINING` and `PICTOGRAPH` tables made from the pinned data equal, byte for byte, the tables
made by hand before the generator had the files (the keccak256 values in `docs/design/emoji-ids.md` section 4 and
in `tools/test/unicode-word.test.mjs`).

A new version is a new table, and so new Type ids.

## Outputs (`out/`)

| File | What | Consumer |
| --- | --- | --- |
| `chain-table.txt` | Word table, rules 1–6, option (i): one `lo hi` pair per line | The SDK, at its next re-vendor (it differs from the SDK's copy by the 31 kept emoji) |
| `chain-table-without-fold.txt` | Rules 1–5 | Same |
| `table-vectors.txt` | The word table's vectors, in the SDK's format: 7 a scalar of the table, 0 none of it. It holds no word with U+200C, U+200D or a flag's tag character, because the table alone does not say what the chain does with one | Solidity and SDK tests |
| `text-table.txt` | The text rule's refused set | Review |
| `RefusedTable.sol.txt` | The combined table as a `bytes internal constant` (see below) | `TopicProfile` (the coordinator wires it in by hand) |
| `RefusedTable.json` | The same table as JSON | Vectors |
| `TopicTables.sol` | A complete Solidity source: library `TopicTables` with `REFUSED_WORD` and `REFUSED_TEXT`, six-byte rows `lo (3) \| hi (3)`; `REFUSED_WORD` also has step rows (see below). ASCII only, at most 120 columns, unchanged by `forge fmt` | Copied unchanged to `src/profiles/TopicTables.sol`. `--check` compares that copy byte for byte when it exists |
| `WordTable.sol.txt`, `TextTable.sol.txt` | The same two tables as fragments | Review |
| `NfcTables.sol` | A complete Solidity source: library `NfcTables` with `PROPS`, `PAIRS` and `BY_COMPOSITE` (see "The NFC check"). Same emit rules as `TopicTables.sol` | Copied unchanged to `src/profiles/NfcTables.sol`; `--check` compares that copy when it exists |
| `TopicContextTables.sol` | A complete Solidity source: library `TopicContextTables` with `PICTOGRAPH` (six-byte rows `lo (3) \| hi (3)`: `Extended_Pictographic`), `JOINING` (seven-byte rows `lo (3) \| hi (3) \| class (1)`, class 1 D, 2 L, 3 R, 4 T: `Joining_Type`) and their byte lengths. Same emit rules as `TopicTables.sol`. Its header states each table's rows, bytes and keccak256, and the keccak256 of the table contract's code, `0x00 \| PICTOGRAPH \| JOINING` | Copied unchanged to `src/profiles/TopicContextTables.sol`; `--check` compares that copy when it exists |
| `tables.json` | `{ word, text, nfc: { props, pairs, byComposite }, context: { pictograph, joining, code } }`, each `{ count, bytes, probes, keccak256, packed }`; `word` adds `ranges`, and its `count` is rows; `context.code` is `{ bytes, keccak256 }` of the table contract's code | The Solidity test, the vector tool and the chain's twin |
| `emoji-vectors.json` | Stored words and typed words for the joiner, flag and emoji rules (see "Joiners, flags and emoji in a word") | The Solidity test, the JS twin, the SDK's fold; a release carries it as `test/vectors/emoji.json` |
| `emoji-facts.txt` | The facts those rules rest on, stated from the data: the 69 viramas, the 31 kept emoji with the rule that would refuse each, that the table refuses no emoji, the unassigned ranges that are pictographs, the unassigned ranges that are default-ignorable, the groups of `never` with what the fold does with each, the format characters the fold still refuses, the emoji with text presentation by default | Review; `docs/design/emoji-ids.md` section 4 quotes it |
| `nfc-vectors.json` | Words split into `nfc` and `notNfc` (see "The NFC check") | The Solidity NFC test and the JS twin |
| `fold.json` | The SDK's fold data (see below) | Rides the vendored bundle to the SDK |
| `fold-vectors.json` | Every NormalizationTest row as source → NFC, plus per-code-point NFKC_CF samples. Unicode's own answers: the word fold's three exceptions are not in it (its `nfkcCf` sample of U+2122 is `tm`); the word fold's vectors are `emoji-vectors.json` `folds` | The SDK's NFC and fold tests |
| `nfc-check.json` | What an exact on-chain "already NFC" check would need (see below) | Sizing only, no code |
| `summary.txt` | Counts, sizes, the combined tables' keccak256 | Review |

The word table's packed form (`REFUSED_WORD` in `TopicTables.sol` and `WordTable.sol.txt`, `word.packed` in
`tables.json`) has step rows; `chain-table.txt` and the SDK acceptance keep the plain ranges. Scalars need 21 bits, so
bit 23 of a row's `lo` field (0x800000) is a flag: set means the row refuses every second scalar `lo, lo+2, ..., hi`
(`hi - lo` even and at least 2); clear means every scalar `lo..hi`. The generator builds the rows greedily from the
ranges in ascending order: a maximal run of two or more consecutive single-scalar ranges exactly two apart becomes one
step row, and every other range stays a plain row. Rows are sorted by `lo` with the flag masked and their spans do not
overlap. The chain's test: take the last row whose masked `lo` is <= s; s is refused when s <= hi and either the flag is
clear or `s - lo` is even. At 18.0.0: 1,194 ranges become 685 rows (4,110 bytes, at most 10 probes; before the kept
emoji, 1,183 ranges and 674 rows of 4,044 bytes). The tests expand
the rows back to the ranges and sweep every scalar from U+0080 to U+10FFFF both ways. `REFUSED_TEXT` has no step rows.

`RefusedTable.sol.txt` holds sorted, disjoint seven-byte entries `lo (3) | hi (3) | flags (1)`. Flags bit 0 means
refused in a word, bit 1 refused in a text. Entries split only where the flags change. Each line carries a comment,
and the header gives the entry count, the byte size, the binary-search depth and the keccak256 of the table bytes.

`fold.json` has these fields:
- `nfkcCasefold`: rows ascending by `lo`, whose code points never overlap; a code point in no row maps to itself.
  There are two row forms:
  - `[lo, hi, [mapped...]]` maps every code point `lo..hi` to the same list. An empty list means removed.
  - `[lo, hi, [first], step]` (step >= 1) is a run covering `lo`, `lo+step`, ... up to `hi`, where code point `c` maps
    to `first + (c - lo)`. With step 2, the code points in between are not in the row.

  A run row can have single rows inside its gaps: 15 step-2 runs do, for example `[688, 690, [104], 2]` with
  `[689, 689, [614]]` between. So rows ascend by `lo` and never overlap in the code points they cover, but a consumer
  must not assume a run's `[lo, hi]` span is free of other rows.

  The generator picks, at each code point, the longest of the three (identical lists, step 1, step 2), and checks that
  the rows expand back to the property file's map.
- `decomposition`: canonical mappings, fully expanded.
- `ccc`: non-zero classes only.
- `composition`: primary composites.
- `whiteSpace`, `refusedWord`, `refusedText`, `leftToSdk`.
- `unassigned`: every `Cn` code point at the pin, noncharacters included. The SDK uses it only if the owner rules
  "refuse".
- `never`: rule 3's groups, assigned code points only, from U+0000: `controls`, `privateUse`, `surrogates`,
  `bidiControls`, `invisibles` and `tagCharacters`, each a list of ranges `[lo, hi]`. From U+0080, their union
  equals rule 3 (checked). No code point is in two groups (checked).
- `neverAction`: what the fold of a typed word does with a scalar of each group of `never`, one entry for each
  group and in the same order, `"refuse"` or `"remove"`:
  `{ "controls": "refuse", "privateUse": "refuse", "surrogates": "refuse", "bidiControls": "remove",
  "invisibles": "remove", "tagCharacters": "remove" }`. A reader takes the action from this key and hard-codes
  none. `remove`: the scalar is dropped from the typed word, which is never refused for it (a tag character inside
  a flag typed whole is kept). `refuse`: the typed word is refused. The generator holds each group to its action
  (`checkNever`): it stops if a group marked `remove` holds a code point that `NFKC_CF` does not map to nothing
  (no Unicode mapping removes it, so it belongs in a group marked `refuse`), if a group marked `refuse` holds one
  that `NFKC_CF` changes, or if `NFKC_CF` maps anything to a code point of a group. At 18.0.0 all 118 code points
  of the three groups marked `remove` are mapped to nothing.
- `extendedPictographic`: `Extended_Pictographic` as ranges `[lo, hi]` from U+0000 (the `PICTOGRAPH` table's rows).
- `emojiPresentation`: `Emoji_Presentation` as ranges `[lo, hi]` from U+0000, the shape of `extendedPictographic`
  (80 ranges, 1,228 code points; `[[8986, 8987], ...]`). The display rule reads it (below). No contract holds it.
- `joiningType`: rows `[lo, hi, "D" | "L" | "R" | "T"]` (the `JOINING` table's rows); a code point in no row is none
  of them.
- `emojiKept`: the 31 kept emoji. The word fold maps each to itself (as it maps every emoji; for 22 of these that
  differs from `nfkcCasefold`), and the word table admits each.

`nfkcCasefold` stays Unicode's own mapping (U+2122 maps to `tm` in it): the word fold's three exceptions are the
algorithm's, and `notes` states them under `wordContext`. `refusedWord` is today's word table, so it no longer
holds the 31 kept emoji.

Hangul syllables are algorithmic and have no rows.

`tools/test/unicode-nfc-ref.mjs` holds two test references, not shipped code:
- a reference NFC and `toNFKC_Casefold` (each scalar of X as typed mapped through NFKC_CF, then NFC, per UAX #44), built only from `fold.json`. It passes every NormalizationTest row.
- a reference `isNfc`, built only from `nfc-check.json`.

`tools/unicode/nfc-reference.mjs` is the generator's own textbook NFC (decompose, order, compose, Hangul by
arithmetic) over the same plain data as `fold.json`. It gives the expected answers of the named and random words of
`nfc-vectors.json`, and the generator runs it on every row of `NormalizationTest.txt` first and stops if one fails. It
shares no code and no table with the chain's check. It is not independent of the generator, though: its
decomposition, class and composition data are the plain fields of `fold.json`, which the same `derive.mjs` helpers
parse from the Unicode files as parse them for the chain's packed tables. A mistake in that parsing would be in
both. What makes one unlikely to go unseen is the run through every row of `NormalizationTest.txt`, whose answers
are Unicode's own and pass through none of those helpers' tables.

## The NFC check

The chain checks that a word is already NFC exactly, from three tables in `NfcTables.sol` (also in `tables.json`
under `nfc`). They cover only scalars the word table admits (ASCII: a word's 39 bytes).

- `PROPS`: sorted, disjoint nine-byte entries `lo (3) | hi (3) | ccc (1) | trail (1) | flags (1)`.
  - `trail` is the class of the last scalar of the full canonical decomposition (the scalar's own class if it has none).
  - flags bit 0: NFC_Quick_Check=Maybe, which includes the Hangul V and T jamo.
  - flags bit 1: the scalar's decomposition starts with a starter that is NFC_QC=Maybe, so it can compose with the
    starter before it. At 18.0.0 there are twelve: U+113C5, U+113C7, U+113C8, U+16121..U+16128, U+16D68.
  - Only rows whose (ccc, trail, flags) is not (0, 0, 0). A row may span a gap only when every scalar in the gap is
    refused by the word table and assigned. No row covers an unassigned code point. A scalar in no row reads (0, 0, 0).
- `PAIRS`: nine-byte entries `first (3) | second (3) | composite (3)`: the primary composites whose first and second
  are admitted, sorted by (first, second).
- `BY_COMPOSITE`: two-byte big-endian indices into `PAIRS`, sorted by composite.

The generator refuses to emit unless:
- every admitted scalar with a canonical decomposition is a `PAIRS` composite (Hangul is algorithmic);
- composites are unique;
- decomposing through `PAIRS` recursively (`decompose(first) + [second]`) gives the full decomposition for every
  entry;
- no `PAIRS` first, second or composite is refused by the word table;
- every admitted non-starter has a trailing class equal to its own;
- the full decomposition of every composite has at most 4 scalars (3 at 18.0.0): `MAX_DECOMPOSITION` in
  `src/profiles/TopicNfc.sol` sizes a buffer by it, and a longer one would make the contract revert with a panic
  instead of answering;
- every scalar a `PROPS` row covers is refused, or has exactly that row's values.

The algorithm, which `tools/unicode/nfc-chain.mjs` implements over the packed bytes only:

```
props(c)     = (ccc, trail, flags) of the covering PROPS row, else (0, 0, 0)
composes(a,c): Hangul L+V (a in 1100..1112, c in 1161..1175); LV+T (a in AC00..D7A3, (a-AC00)%28==0,
               c in 11A8..11C2); else PAIRS has (a, c). In the main loop PAIRS is searched only when flags(c)&1.
isNfc(s): starter = none; starterAt = 0; prevCc = 0; prevTrail = 0
  for i, c: (cc, tr, fl) = props(c)
    if cc != 0 and prevCc > cc: return false
    if (cc != 0 and i > 0 and prevCc == 0 and prevTrail > cc) or ((fl & 2) and starter != none):
      a = starter != none ? starterAt : i      (always starterAt: both conditions above imply a starter was seen)
      b = i + 1; while b < n and ccc(s[b]) != 0: { if ccc(s[b]) < ccc(s[b-1]) and ccc(s[b-1]) != 0: return false; b++ }
      if nfcOf(s[a..b)) != s[a..b): return false
    if starter != none and (prevCc == 0 or prevCc < cc) and composes(starter, c): return false
    if cc == 0: starter = c; starterAt = i
    prevCc = cc; prevTrail = tr
  return true
nfcOf(seg): decompose each x (a PAIRS composite, found through BY_COMPOSITE, becomes decompose(first) + [second];
  anything else, Hangul included, stays whole); stable insertion sort by ccc (a non-starter moves left past
  greater classes, never past a starter); UAX #15 composition (last starter; adjacent or not blocked, blocked
  meaning an intervening class 0 or >= its own; on composing replace the starter, drop the scalar, and leave the
  last class unchanged).
```

The limit: the check is exact for scalars assigned at Unicode 18.0.0. An unassigned code point is admitted by the word
table (ruled 2026-12-10) and is treated as ccc 0 with no pairs. If a later version assigns it a class or a
composition, a word containing it may be judged differently than that version's NFC would judge it.

`tools/test/unicode-nfc-chain.test.mjs` requires the twin to agree with both references (`isNfcExact` over
`nfc-check.json`, and "NFC(s) == s" from `fold.json`) on every NormalizationTest c1..c5 string whose scalars are all
admitted, on 300,000 seeded random strings from the pools of `nfcPools` (admitted marks, Maybe scalars, `PAIRS`
firsts, seconds and composites, the twelve, Hangul L, V, T, LV, LVT, and a-z), on 300,000 strings built to compose
and reorder, and on every entry of `nfc-vectors.json`.

`nfc-vectors.json` is `{ unicode, note, nfc, notNfc }`, each entry `0x` + UTF-8 hex of a word that passes the word
rule, each list de-duplicated and sorted by hex. At 18.0.0 it holds 33,813 words (17,698 `nfc`, 16,115 `notNfc`):
- the 30,785 distinct NormalizationTest c1..c5 strings that pass the word rule (22 more than before the kept emoji:
  each of the 22 that the fold would change is a string of Part 1, and is its own NFC; the nine others have no
  decomposition, so the file has no string made of one);
- the 58 named cases below, 30 of which are also conformance strings;
- 3,000 seeded random words (1,500 of each answer), none of them a conformance string or a named case.

**No answer in the file comes from the chain's check.** A conformance string's answer is the file's: its header
states `c2 == NFC(c1) == NFC(c2) == NFC(c3)` and `c4 == NFC(c4) == NFC(c5)`, so c1, c2 and c3 are their own NFC
exactly when equal to c2, and c4 and c5 exactly when equal to c4. A named or random word's answer is
`nfc-reference.mjs`'s ("is NFC(s) equal to s"), after that reference has passed every row of the conformance file; a
named case also states its answer by hand, and a word that is also a conformance string must get the file's answer.
Then the JS twin of the chain's check is asked every word, and **the generator stops when one answer differs**
and writes nothing. So a wrong table or a wrong algorithm cannot reach the committed file, and
`test/profiles/TopicNfcVectors.t.sol` holds the Solidity to Unicode's answers, not to the twin's.

The generator also stops if the file would pass 1,500,000 bytes (`NFC_VECTORS_MAX_BYTES`; it is 835,517 at 18.0.0).
It never drops conformance strings to fit: a later version that outgrows the limit needs a decision (raise it, or
split the file).

The named cases:
- U+00E9 U+0323 (not NFC); U+00E9 U+0316, U+00E9 U+0329, U+1EBF U+0329 (NFC); U+1EBF U+0323 (not);
- e U+0301; e U+0316 U+0301; e U+0301 U+0316; e U+0329 U+0301 (all not);
- words that start with a mark: U+0301, U+0301 e, U+0323 U+0301 (NFC); U+0301 U+0323 (not);
- Hangul L+V, LV+T, L+V+T (not); LVT+T, L+L (NFC);
- U+09C7 U+09BE (not); U+09CB (NFC);
- each of the twelve alone (NFC), after the starter it joins (not), and after a starter it does not join (NFC);
- 255 bytes: U+1EBF and 126 two-byte marks in order of class, from U+0334 to U+0360 (NFC: the marks below 230 move
  before U+0302 U+0301 under NFD, and composition takes both back into U+1EBF);
- 255 bytes: 85 three-byte CJK scalars U+4E00..U+4E54 (NFC).

## Joiners, flags and emoji in a word

`docs/design/emoji-ids.md` is the specification. Two implementations of it live here, written two ways from two
forms of the data, so that the tests can hold one to the other:

- **`word-chain.mjs`, the chain's twin.** `makeChainWord(tables.json)` reads only the packed tables the chain holds
  (`word`, `nfc`, `context`) and gives `wordRefusal(bytes)`, the chain's refusal code: 0 admitted, 1 length, 2
  malformed UTF-8, 3 ASCII, 15 a joiner or a flag's tag character out of context, 7 a scalar of the word table, 14
  not NFC, 4, 9 and 6 the shapes. It is one forward scan that stops at the first scalar that fails; a joiner or a
  tag character is judged where the scan meets it, by looking behind and ahead (`contextAt`). A Solidity port can
  be read against it line by line.
- **`word-fold.mjs`, the reference fold.** `makeWordFold(fold.json)` reads only the plain data and gives
  `fold(typed scalars)`: `{ ok: true, word }`, or `{ ok: false, rule, ... }`. It judges a joiner by matching
  patterns over the classes of the scalars before and after it, and shares no code with the twin. It has no
  white-space step (the SDK's fold runs one before and after). `removedAt(typed scalars)` gives the indices the
  fold removes by their group.
- **`word-show.mjs`, the reference display rule.** `makeWordShow(fold.json)` reads `extendedPictographic`,
  `emojiPresentation` and `unassigned` and gives `show(word scalars)`: the scalars a reader shows, with U+FE0F put
  back where an emoji needs it (`docs/design/emoji-ids.md` section 2.4).

The fold removes where Unicode removes, and refuses only what no mapping removes or changes (ruled 2026-12-11;
`docs/design/emoji-ids.md` section 3 has the steps in order). It finds the flags in the word as typed, and keeps
their tag characters. Then, for every other scalar of a group of `never`, it does what `neverAction` says for the
group: it drops a bidi control, an invisible character and a tag character outside a flag, and never refuses the
typed word for one; it refuses a control or a private-use character before it maps anything
(`{ ok: false, rule: "control" | "private-use" | "surrogate", at, char }`, `at` an index of the typed word).
After the mapping and the joiners, it refuses a typed word of which nothing is left (`{ ok: false, rule: "empty" }`;
the chain's code for an empty word is 1), and a result that still holds a scalar of the word table
(`{ ok: false, rule: "refused-character", at, char, word }`, with the word it reached and `at` an index of that
word): a symbol rule 5 refuses, a noncharacter. No fold cures such a scalar, and the chain would refuse the word
with code 7. So what `fold` returns with `ok` is a word, never empty, that the chain admits unless its length (1),
its ASCII (3) or a shape rule (4, 9, 6) refuses it. The rule names `bidi-control`, `invisible` and `tag-character`
are still in the file, for data that marks those groups `refuse`; the pinned data does not. A fold step that
refuses nothing by itself and leaves a control, a private-use character, an empty result or a scalar of the
`refused-character` kind for its word check (the SDK's `foldWord` and `checkWord`) agrees with this one: it gives
the same word on every pair of `emoji-vectors.json` `folds`, whose folded forms are all admitted, and its word
check refuses every entry of `foldRefuses` (code 1, 3 or 7).

The display rule: `show` gives each scalar of the word in turn, and U+FE0F directly after it when the scalar is an
emoji with text presentation by default (a scalar of `extendedPictographic` in neither `emojiPresentation` nor
`unassigned`: at the pin exactly `Emoji=Yes` and `Emoji_Presentation=No` above U+007F, 207 scalars) and the next
scalar is not a skin tone U+1F3FB..U+1F3FF, or when the scalar is an ASCII digit and the next is U+20E3. Nowhere
else. `fold(show(word))` is the word, for every word.

`emoji.mjs` makes `emoji-vectors.json` and `emoji-facts.txt`. The vector file:

```
{ "unicode", "note",
  "admitted":    ["0x..."],   stored words, code 0
  "refused15":   ["0x..."],   stored words whose one fault is a joiner or a flag's tag character out of context
  "refused7":    ["0x..."],   stored words whose one fault is a scalar of the word table (U+FE0F among them)
  "mixed15", "mixed7":        stored words with more than one kind of fault, under the code of the first
                              refused scalar in scan order
  "folds":       [["0x typed", "0x folded"]],   the word fold; every folded form is in "admitted"
  "foldRefuses": ["0x typed"],                  typed words the fold gives no word for: it holds a control or a
                                                private-use character, nothing is left of it, or its fold
                                                holds a scalar of the word table that no mapping changes
  "shown":       [["0x word", "0x shown"]],     the display rule; every word is in "admitted", and the fold of
                                                every shown form is its word
  "keycapsRefused": { reason, code: 3, words, typed }   the keycaps of # and *: the only sequences of the
                                                        emoji files that are not words
}
```

Every list is 0x + UTF-8 hex, de-duplicated and sorted, so a Solidity test reads one with
`vm.parseJsonBytesArray`. `refused15` and `refused7` do not depend on the order in which an implementation asks
its checks, because each word has one kind of fault; `mixed15` and `mixed7` bind the order (the first refused
scalar in a forward scan decides). One word of `refused15` is there by name although it has two kinds of fault: a
flag with a capital tag letter after two small ones (`CAPITAL_FLAG`; the acceptance list of the specification
places it there, and the scan meets the small letters first). Three words of `mixed15` end in bytes that are not
UTF-8: a joiner whose look-ahead meets a malformed byte is refused with 15 before the byte is refused with 2.

Its contents: every sequence of `emoji-sequences.txt` and `emoji-zwj-sequences.txt` and every line of
`emoji-test.txt`, as typed and as folded; about 300 named cases, each with its answer stated by hand in `emoji.mjs`
(the generator stops when the twin, the fold or the display rule gives another); seeded random words and folds
from `hurtPool`; each of the 118 code points the fold removes by its group, alone (`foldRefuses`: nothing is left)
and between two letters (`folds`); and 236 `shown` pairs (39 named, and the words of 197 fully-qualified sequences
of `emoji-test.txt`, evenly spread over the file: 148 the rule changes and 49 it does not).

The seeded part draws the same strings as before the fold removed anything. The 100 typed words that hold a bidi
control, an invisible character or a tag character outside a flag were all in `foldRefuses`; each is now filed by
what the fold makes of it: 85 in `folds`, 10 in `foldRefuses` (a control beside it, or nothing left), and 5 in
neither, because the chain refuses their fold for an ASCII character or a shape rule, which neither list holds.

The generator also stops when:
- a sequence of the emoji files does not fold to an admitted word, unless it is a keycap of `#` or `*` (3,970 of
  the 3,972 RGI sequences are words at 18.0.0);
- the fold takes anything but U+FE0F from a sequence of the emoji files (so every joiner of every RGI sequence is
  one rule R1 admits);
- an element of an RGI zwj sequence does not start with a pictograph, or holds anything after it but a skin tone,
  U+FE0F or a flag's tag characters;
- two typed forms fold to one word and differ by more than U+FE0F;
- a fold is not its own fold, or the chain refuses it for anything but its length, its ASCII or its shape;
- a virama (class 9; 69 scalars) is refused by the word table or does not read as class 9 from `NfcTables.PROPS`;
  U+200C or U+200D is in a `JOINING` row; a skin tone or a regional indicator is in `PICTOGRAPH`; U+1F3F4 is not;
  `NFKC_CF` maps anything to a joiner, a tag character or U+1F3F4; a kept emoji is not its own NFC;
- the word table and the SDK's definition differ by anything but the kept emoji;
- the fold of a curated vector of `vectors.json` differs from the file's and `CURATED_OVERRIDES` does not list it
  with exactly the old and the new fold (`vectors.json` is a byte-for-byte copy and is never edited; six vectors
  are listed: the Persian word with U+200C, the family, the trade mark sign and the three flags);
- a group of `never` does not fit its action in `neverAction` (above), or the fold of a typed word is empty and
  not refused;
- the display rule's reading of "an emoji with text presentation by default" from `fold.json` differs from
  `Emoji=Yes` and `Emoji_Presentation=No` above U+007F for any scalar (the rule would then need `Emoji` as a table
  of its own); a code point has `Emoji_Presentation` and not `Emoji`; U+1F3F4 has no `Emoji_Presentation`;
- the display rule does not give back, from its word, a sequence of `emoji-test.txt` marked fully-qualified or an
  RGI sequence (3,961 fully-qualified sequences and 3,970 RGI sequences are words at 18.0.0); or the fold of a
  shown form is not its word;
- `emoji-vectors.json` would pass 1,500,000 bytes (`EMOJI_VECTORS_MAX_BYTES`; it is about 585,000 at 18.0.0).

`tools/test/unicode-word.test.mjs` states the acceptance list of the specification item by item, checks every
entry of the vector file with a twin and a fold it builds itself from `tables.json` and `fold.json`, and searches
two properties over seeded random strings (half from `hurtPool`, half from `randomShaped`: strings built from the
shapes the rules admit, then damaged in one place):
- the twin's scan and the fold's pattern match name the same first scalar out of context, on 200,000 strings;
- the fold is idempotent, and the chain admits what it returns unless the length, an ASCII rule or a shape rule
  refuses it (never 2, 7, 14 or 15), on 200,000 strings that reach the mapping; and a word the chain admits is its
  own fold.

It then holds the removals and the display rule:
- each of the 118 code points the fold removes, in twelve fixed places, each answer stated by hand: alone
  (`empty`), between two letters, before a capital, between a base and a combining mark, on each side of a joiner
  between two emoji, after a virama, between a virama and a joiner, before a flag, after a flag, and at two places
  inside a flag (a small tag letter or a tag digit there makes a flag of six tag characters, which is kept; any
  other breaks the flag, and the black flag is left);
- every control, and private use and the surrogates by the ends of their ranges, refuse wherever they stand;
- on 100,000 seeded strings with one to four such code points put in at random places: the fold never refuses for
  one, gives the same answer as the fold of the string with them taken out first, and its word is its own fold,
  holds nothing left to remove, and is admitted by the chain unless the length, an ASCII rule or a shape rule
  refuses it;
- the action is the data's: the same file with a group marked `refuse` refuses with that group's rule name, and a
  missing or unknown action stops the loader;
- the display rule gives back every fully-qualified sequence and every RGI sequence from its word; each `shown`
  pair is the rule's; and `fold(show(word))` is the word for every admitted word of the vectors and 50,000 seeded
  random words.

`tools/topic-vectors.mjs` still has its own `wordRefusal`, written before the context rule; it knows nothing of
code 15 and should come to call `makeChainWord` when the chain rule is merged.

`tools/unicode/.gitignore` re-includes `out/`, which the repository's `.gitignore` would otherwise ignore.
