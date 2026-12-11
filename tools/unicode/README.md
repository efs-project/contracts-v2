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
node --test tools/test/unicode-tables.test.mjs
```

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
5. **The classes.** Assigned, general category none of `L*`, `M*`, `N*`, not an emoji, and not left to the SDK.
   - An **emoji** is any of: `Extended_Pictographic` with a category outside `P*`, `Sm`, `Sc` and `Z*`;
     `Regional_Indicator`; or `Emoji_Modifier`.
   - **Left to the SDK** is `left-to-sdk.json`, 93 code points.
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
- every code point left to the SDK must be admitted, and its category must equal `left-to-sdk.json`'s;
- `Full_Composition_Exclusion` must equal `CompositionExclusions.txt` plus singletons plus non-starter decompositions.

**Unassigned code points are admitted** (QUESTIONS item 53). That is option (i), which the owner ruled on 2026-12-10
("admit"). Option (ii), refusing every code point Unicode 18.0 leaves unassigned, was ruled out, and its outputs are
no longer emitted. `fold.json` keeps `unassigned` because the SDK uses it.

**The text rule** refuses, for a scalar from U+0080, the regenerated `TopicProfile` classes 1, 2, 3 and 5:
- C1 controls;
- `Bidi_Control`;
- `Cf`, `Zl`, `Zp` and `Default_Ignorable_Code_Point`, minus the joiners and variation selectors a text admits
  (`Join_Control`, `Variation_Selector`, U+034F);
- noncharacters, U+FFFC and U+FFFD;
- every scalar `FilesName.excluded` refuses.

The text set must be a subset of the word table (checked). On 18.0.0 it equals today's hand-written classes 1, 2, 3
and 5 exactly.

## Inputs

| Path | What |
| --- | --- |
| `18.0.0/UnicodeData.txt`, `DerivedCoreProperties.txt`, `PropList.txt`, `DerivedNormalizationProps.txt`, `CompositionExclusions.txt`, `emoji/emoji-data.txt`, `NormalizationTest.txt` | As published under `https://www.unicode.org/Public/18.0.0/ucd/` (same relative paths). |
| `18.0.0/SOURCES.json` | `{ unicode, files: [{ name, sha256, bytes }] }` for the seven files. |
| `left-to-sdk.json`, `vectors.json` | Byte-for-byte copies of sdk-v2 `docs/design/word-characters/` at the commit `SDK-INPUTS.json` names, which also pins their sha-256. |

The generator refuses to run when a file is missing or its size or sha-256 differs from the pin.

To move to a new Unicode version:
1. Place the files in `<version>/`.
2. Check them against unicode.org.
3. Change `UNICODE` in `derive.mjs`.
4. Run `node tools/unicode-tables.mjs --pin` once. It writes `SOURCES.json` after checking that each versioned file's
   first line names the version.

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
| `TopicTables.sol` | A complete Solidity source: library `TopicTables` with `REFUSED_WORD` and `REFUSED_TEXT`, six-byte entries `lo (3) \| hi (3)`. ASCII only, at most 120 columns, unchanged by `forge fmt` | Copied unchanged to `src/profiles/TopicTables.sol`. `--check` compares that copy byte for byte when it exists |
| `WordTable.sol.txt`, `TextTable.sol.txt` | The same two tables as fragments | Review |
| `tables.json` | `{ word, text }`, each `{ count, bytes, probes, keccak256, packed }` | The Solidity test and the vector tool |
| `fold.json` | The SDK's fold data (see below) | Rides the vendored bundle to the SDK |
| `fold-vectors.json` | Every NormalizationTest row as source → NFC, plus per-code-point NFKC_CF samples | The SDK's NFC and fold tests |
| `nfc-check.json` | What an exact on-chain "already NFC" check would need (see below) | Sizing only, no code |
| `summary.txt` | Counts, sizes, the combined tables' keccak256 | Review |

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

`tools/unicode/.gitignore` re-includes `out/`, which the repository's `.gitignore` would otherwise ignore.
