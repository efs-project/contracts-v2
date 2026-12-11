# The Unicode generator

`tools/unicode-tables.mjs` makes, from one pinned Unicode version (**18.0.0**), every Unicode-derived table the
Topics rules and the SDK need:
- the chain's refused-character table for topic words;
- the text rule's refused set;
- the one combined table `TopicProfile` carries;
- the SDK's fold data;
- the vectors.

It reads the Unicode Character Database's text files, uses Node built-ins only, and is deterministic: two runs are
byte-identical. Run it from the repository root:

```
node tools/unicode-tables.mjs            # write tools/unicode/out/
node tools/unicode-tables.mjs --check    # fail when tools/unicode/out/ differs from a fresh run
node tools/unicode-tables.mjs --against src/profiles/TopicProfile.sol   # compare with a hand-written class table
node --test tools/test/unicode-tables.test.mjs tools/test/unicode-nfc-chain.test.mjs
```

The tests that read the real Unicode files fail when `18.0.0/SOURCES.json` is absent: a checkout or a CI job without
the files has not checked the tables. Only `EFS_UNICODE_REAL_DATA=skip` in the environment skips them, for a person
working on the parsers with the mini fixture alone.

## The definition

The definition is the SDK's, agreed with the contracts dev on 2026-11-26: sdk-v2
`docs/design/word-characters/generator/README.md`, "The definition". Its reference run was ICU 79.1 (`analyze.py`
beside it). This generator reaches the same tables from the UCD text files, and its run on 18.0.0 is byte-identical
to the SDK's `chain-table.txt`, `chain-table-without-fold.txt`, `chain-table-refuse-unassigned.txt` and
`table-vectors.txt`. The refuse-unassigned table is computed in memory for that check only, and is not emitted.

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
5. **The classes.** Assigned, general category none of `L*`, `M*`, `N*`, not an emoji, and not one of the 93
   admitted punctuation marks and symbols.
   - An **emoji** is any of: `Extended_Pictographic` with a category outside `P*`, `Sm`, `Sc` and `Z*`;
     `Regional_Indicator`; or `Emoji_Modifier`.
   - **The 93 admitted** are `left-to-sdk.json`. The file's name, and the key `leftToSdk` of `fold.json`, are kept
     from an earlier plan in which the SDK would hold a context rule for them. No such rule is in use: the chain
     admits them, the SDK writes them, a reader shows the word (docs/DESIGN.md §12.5). The name stays because the
     file is a byte-for-byte copy and the key is read by the SDK's loader.
6. **The fold:** assigned, and `NFKC_CF(c)` is not `c`.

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
| `18.0.0/UnicodeData.txt`, `DerivedCoreProperties.txt`, `PropList.txt`, `DerivedNormalizationProps.txt`, `CompositionExclusions.txt`, `emoji/emoji-data.txt`, `NormalizationTest.txt` | As published under `https://www.unicode.org/Public/18.0.0/ucd/` (same relative paths). |
| `18.0.0/SOURCES.json` | `{ unicode, license, files }`. Each of the seven files has `name`, `url` (the address it was downloaded from), `retrieved` (the date), `sha256`, `bytes` and `checkedAgain` (the dates of later downloads that gave the same bytes). `license` is the same record for the licence notice. |
| `18.0.0/LICENSE-UNICODE.txt` | Unicode's licence notice for its data files (Unicode License v3), byte for byte as published at `https://www.unicode.org/license.txt`. The seven files are Unicode's, redistributed here under it; the notice must stay beside them, and the generator refuses to run when it is missing or changed. `THIRD_PARTY_NOTICES.md` lists it. |
| `left-to-sdk.json`, `vectors.json` | Byte-for-byte copies of sdk-v2 `docs/design/word-characters/` at the commit `SDK-INPUTS.json` names, which also pins their sha-256. |

The generator refuses to run when a file is missing or its size or sha-256 differs from the pin.

To move to a new Unicode version:
1. Change `UNICODE` in `derive.mjs`.
2. Download the seven files from `https://www.unicode.org/Public/<version>/ucd/` (same relative paths) into
   `<version>/`, and the licence notice from `https://www.unicode.org/license.txt` into
   `<version>/LICENSE-UNICODE.txt`. A person does this; no tool here touches the network.
3. Run `node tools/unicode-tables.mjs --pin --date <YYYY-MM-DD>` with the day of the download. It checks that every
   file is present and says it is this version's, and writes `SOURCES.json`: per file the address, the date, the
   sha-256 and the size.
   - Five files name the version in their first line (`# PropList-18.0.0.txt`).
   - `emoji-data.txt` has a `# Version: 18.0.0` line in its header.
   - `UnicodeData.txt` has no header, no version and no date, so nothing inside it can be checked this way. Its pin
     is its sha-256, and every run ties it to the versioned files: the generator stops unless
     `Full_Composition_Exclusion` and `NFC_Quick_Check` of `DerivedNormalizationProps.txt` equal what its
     decompositions and classes give, and unless the NFC built from it passes every row of `NormalizationTest.txt`.
4. Check the files against unicode.org a second time: on another day, and better from another machine or network,
   download the files again over the ones in `<version>/` and run `--pin --date <that day>` again. It refuses a file
   that differs from its record (Unicode never changes a published version, so a difference is a bad download or a
   bad record) and otherwise adds the date to each file's `checkedAgain`.

For 18.0.0 this was done twice: the files were first downloaded on 2026-12-10, and downloaded again from the same
addresses on 2026-12-11 (03:52 UTC), when all seven sha-256 values equalled the recorded ones. The licence notice is
the text published on 2026-12-11.

A new version is a new table, and so new Type ids.

## Outputs (`out/`)

| File | What | Consumer |
| --- | --- | --- |
| `chain-table.txt` | Word table, rules 1–6, option (i): one `lo hi` pair per line | SDK acceptance (byte equality) |
| `chain-table-without-fold.txt` | Rules 1–5 | Same |
| `table-vectors.txt` | The word table's vectors, in the SDK's format | Solidity and SDK tests |
| `text-table.txt` | The text rule's refused set | Review |
| `RefusedTable.sol.txt` | The combined table as a `bytes internal constant` (see below) | `TopicProfile` (the coordinator wires it in by hand) |
| `RefusedTable.json` | The same table as JSON | Vectors |
| `TopicTables.sol` | A complete Solidity source: library `TopicTables` with `REFUSED_WORD` and `REFUSED_TEXT`, six-byte rows `lo (3) \| hi (3)`; `REFUSED_WORD` also has step rows (see below). ASCII only, at most 120 columns, unchanged by `forge fmt` | Copied unchanged to `src/profiles/TopicTables.sol`. `--check` compares that copy byte for byte when it exists |
| `WordTable.sol.txt`, `TextTable.sol.txt` | The same two tables as fragments | Review |
| `NfcTables.sol` | A complete Solidity source: library `NfcTables` with `PROPS`, `PAIRS` and `BY_COMPOSITE` (see "The NFC check"). Same emit rules as `TopicTables.sol` | Copied unchanged to `src/profiles/NfcTables.sol`; `--check` compares that copy when it exists |
| `tables.json` | `{ word, text, nfc: { props, pairs, byComposite } }`, each `{ count, bytes, probes, keccak256, packed }`; `word` adds `ranges`, and its `count` is rows | The Solidity test and the vector tool |
| `nfc-vectors.json` | Words split into `nfc` and `notNfc` (see "The NFC check") | The Solidity NFC test and the JS twin |
| `fold.json` | The SDK's fold data (see below) | Rides the vendored bundle to the SDK |
| `fold-vectors.json` | Every NormalizationTest row as source → NFC, plus per-code-point NFKC_CF samples | The SDK's NFC and fold tests |
| `nfc-check.json` | What an exact on-chain "already NFC" check would need (see below) | Sizing only, no code |
| `summary.txt` | Counts, sizes, the combined tables' keccak256 | Review |

The word table's packed form (`REFUSED_WORD` in `TopicTables.sol` and `WordTable.sol.txt`, `word.packed` in
`tables.json`) has step rows; `chain-table.txt` and the SDK acceptance keep the plain ranges. Scalars need 21 bits, so
bit 23 of a row's `lo` field (0x800000) is a flag: set means the row refuses every second scalar `lo, lo+2, ..., hi`
(`hi - lo` even and at least 2); clear means every scalar `lo..hi`. The generator builds the rows greedily from the
ranges in ascending order: a maximal run of two or more consecutive single-scalar ranges exactly two apart becomes one
step row, and every other range stays a plain row. Rows are sorted by `lo` with the flag masked and their spans do not
overlap. The chain's test: take the last row whose masked `lo` is <= s; s is refused when s <= hi and either the flag is
clear or `s - lo` is even. At 18.0.0: 1,183 ranges become 674 rows (4,044 bytes, at most 10 probes). The tests expand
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
  `bidiControls`, `invisibles` and `tagCharacters`. From U+0080, their union equals rule 3 (checked).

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
rule, each list de-duplicated and sorted by hex. At 18.0.0 it holds 33,791 words (17,676 `nfc`, 16,115 `notNfc`):
- the 30,763 distinct NormalizationTest c1..c5 strings that pass the word rule;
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

The generator also stops if the file would pass 1,500,000 bytes (`NFC_VECTORS_MAX_BYTES`; it is 835,135 at 18.0.0).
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

`tools/unicode/.gitignore` re-includes `out/`, which the repository's `.gitignore` would otherwise ignore.
