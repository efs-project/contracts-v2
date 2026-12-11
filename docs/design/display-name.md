# The name to show for a subject (`EfsProperties.displayName`)

Built 2026-12-11. The integration owner ruled the rule and its one added step (step 3). The SDK's reader mirrors
this order and these outputs; the table below is the vector set both sides are tested against
(`test/consumer/DisplayName.t.sol` asserts every row).

## What it is for

An app shows a topic under a name: a label in the reader's language, else what the person typed, else the word
itself. A contract that shows a name (an on-chain page, a gateway, another contract's message) must show the same one.
`displayName` is that fallback as one read, in `src/lib/EfsProperties.sol`.

```solidity
uint8 internal constant NAME_NONE = 0;   // no label, and the subject is not a topic: `text` is empty
uint8 internal constant NAME_LABEL = 1;  // a label in `languages[language]`
uint8 internal constant NAME_TYPED = 2;  // the "und" label (the typed form)
uint8 internal constant NAME_WORD = 3;   // the word's own bytes (the subject is a word page or a path)

function displayName(
    EfsRead.Realm memory r,
    EfsTopics.Types memory t,
    bytes32 subject,
    bytes[] memory languages,
    bytes32[] memory authors,
    uint32 maxBytes
) internal view returns (bytes memory text, uint8 source, uint256 language, bytes32 author);
```

## The convention it reads

- A label is the property `EfsTopics.labelKey(language)` whose value is a `text/1` record. The language is a BCP 47
  tag, lowercased before the key is derived.
- **The typed form.** A word is stored folded (`café` for "Café"). When what a person typed differs from the stored
  word, the writer also stores the typed form as the label of the language `und` ("undetermined", BCP 47) **on the
  word's own page**, once per word and author. It is never stored on the paths that use the word.
- **When the typed form is kept** (a working ruling of the integration owner, 2026-12-11; the founder may strike
  it). One rule, with no table of characters and no exception: the typed form is kept as the label whenever it is
  an admitted `text/1` and its NFC differs from `show(word)`, which is what a reader shows for the word when it has
  no label (the display rule, `docs/design/emoji-ids.md` §2.4). An earlier form of the rule the same day compared
  the typed form with the word after U+FE0F and U+FE0E were taken out; this one replaces it.
  - A fully-qualified emoji (what an emoji keyboard is meant to send; a heart typed with U+FE0F) is **not**
    stored, because it is exactly `show` of its own fold: all 3,961 fully-qualified sequences of Unicode 18.0's
    `emoji-test.txt` that are words store nothing. A first typed form would add 585,059 gas on prague to the save
    of an emoji tag (row (a) below).
  - A symbol typed **bare** that the display rule shows in emoji style is **kept**: the copyright sign or the
    trade mark sign in a word of letters, a heart typed with no selector. So is a form with U+FE0E, which asks for
    text style. Each would otherwise be shown differently from what was typed, with no way back. In ordinary text
    these symbols are always typed bare, so a name that holds one carries a typed form unless the writer declines.
  - Known cost: `emoji-test.txt` lists 1,270 forms that are not fully qualified (every way a recommended emoji can
    miss a selector), and each is kept under this rule: 207 single symbols typed bare (the case above), 1,053 joined
    sequences with a selector missing inside, where the missing selector changes nothing a person sees, and 10
    digit keycaps. The rule itself does not tell them apart; the default does.
  - **The default** (the same working ruling). When the typed form differs from `show(word)` only because
    selectors are absent that `show` adds next to a joiner (the scalar has U+200D directly before or after it in
    the word) or between a digit and U+20E3, a writer does not keep the typed form unless it is asked to
    (`keepTyped: true` still stores it), and a review says nothing. Everything else is kept by default, as for a
    capital: a single symbol typed bare, a U+FE0E anywhere (inside a joined sequence too), a selector typed where
    `show` puts none, a removed character. The reason for the line: in ordinary text a single symbol is always
    typed bare, so the missing selector is the person's text style; inside a joined sequence or a keycap nobody
    types a selector by hand, so its absence says nothing about the person, and both forms name the same emoji.
    The exception is structural (the fold already knows a joined sequence and a keycap) and needs no list.
  - A typed form that differs by a character the fold removed is **kept**: a capital letter, and also a direction
    mark, a joiner out of context, the Mongolian vowel separator, a zero width space. Some of these change what is
    drawn and some do not, and the rule does not try to tell them apart: visible text is kept as raw as it can be,
    and nobody decides for the person. The cost is the writer's to decline (the SDK's `keepTyped: false`), and a
    client's review can say that the text holds characters that do not show and offer to drop them.

## The order

1. A label of `subject` in each of `languages`, in the caller's order: `NAME_LABEL`, `language` = the index.
2. The `und` label of `subject`: `NAME_TYPED`, `language` = `languages.length`. A caller who lists `und` has it tried
   in that place (a label found there is a `NAME_LABEL` of that index) and it is not read a second time.
3. When `subject` is a path (`topic/1`): the `und` label of its LAST word's page: `NAME_TYPED`, `language` =
   `languages.length`. Only `und`: a label in a language on that page names the top-level topic of the word, not this
   path. Never the first or a middle word's page.
4. The word itself: the bytes of `subject` when it is a `topic-word/1` record, of its last word's page when it is a
   path: `NAME_WORD`, 0, 0.
5. Any other subject (a file, a home, a folder, the root, an id nothing was published under): `NAME_NONE`, empty text,
   0, 0, no revert.

Within one key the authors are tried in list order. The first whose value is a `text/1` record gives the name. An
author who said nothing, took the value back, said "not this", or whose value is an address, a created subject or a
record of another Type is passed over and never stops the read. **This is not the rule of `label` and `text`**, where
the first author who has spoken decides and that author's "not this" hides the key. A caller who needs an author to
be able to hide a later author's label asks `label`.

Reverts, never a wrong name:

- `E_EFS_TOO_LONG(record, length, maxBytes)` when the text chosen, or the word, is longer than `maxBytes`. It is not
  passed over. A text and a word are at most 255 bytes, so `maxBytes` of 255 or more never reverts this way.
- `E_EFS_READ(WHAT_STATEMENT, status)` when the reader refuses (INVALID for an empty author list: "everyone" cannot
  be asked for here).
- `E_EFS_READ(WHAT_HEADER or WHAT_BYTES, status)` when a record could not be read.
- `E_EFS_NO_TYPES()` when an id of `t` is zero.

## What a caller should know

- The typed form is per author. A reader sees it only when its author is in the reader's list, and when two listed
  authors typed the word differently the first listed author's form names every path that ends in the word (row h9).
- A word nobody registered has no name: an id with no record answers `NAME_NONE`.
- The text is not safe to show as it is. It is a `text/1`: the reader escapes it for the place it is shown in, draws
  it in its own isolating element and balances its direction controls for display (DESIGN §12.5).

## Cost

One cold call, two listed authors, `prague` (logged by the test, not asserted):

| Case | Gas |
|---|---|
| a label in the first language by the first author | 165,608 |
| the typed form after one language with no text | 246,832 |
| the word of a word page, no label, one language | 231,029 |
| the word of a word page, `und` listed by the caller | 159,235 |
| the last word of a path, no label, one language | 339,060 |
| the typed form of a path's last word, one language | 362,663 |

Each further language is one more call to the lens reader, about 67,000 gas at two authors. A path with no label is
three such calls at one language.

## What a write costs

`test/consumer/TypedNameWrite.t.sol` measures the write the way the measuring suites do (`TagListsMeasure.t.sol`):
one publication through the ledger, every account cooled first, native lane, by an author that has written before.
Run it with `forge test --match-path test/consumer/TypedNameWrite.t.sol -vv` under `FOUNDRY_PROFILE=ci`, `shanghai`
and `amsterdam`; it prints every figure below (`tw ...`) and asserts only that `displayName` then answers the typed
form, and the one-transaction rule at one word. Gas is the frame's gas: execution gas, and on amsterdam the EIP-8037
state gas apart. "Added" is the publication less the same publication without the typed form, from the same state.

The baseline is one first tag of a file at the word page of `café` (the word exists, the author's own list and the
shared list there already hold seven tags), the shape `bindTagFresh` models. On prague it is 705,204 gas, and a second
tag in it adds 393,075 (the model: 705,796 and 393,105). Shanghai 734,130 and 399,961. Amsterdam 565,394 execution
and 1,860,480 state, and 264,065 and 1,272,960 for a second tag.

The typed form is "Café" (5 bytes) on that page. Rewrites are to "CAFÉ" (5 bytes).

| Typed form in the save of a first tag, gas added | prague | shanghai | amsterdam execution | amsterdam state |
|---|---:|---:|---:|---:|
| (a) first: new `text/1` and a fresh `und` bind | 585,059 | 598,621 | 459,927 | 1,664,640 |
| (a2) the same, by an author who has labelled another word before | 607,461 | 621,023 | 472,329 | 1,762,560 |
| (a3) the same, the word new in the same save (added over the word and the tag) | 590,936 | 604,498 | 441,456 | 1,762,560 |
| (b) the text is on chain (another author wrote it), fresh bind only | 288,687 | 295,415 | 206,589 | 881,280 |
| (b') the same, the text published again | 497,650 | 511,212 | 412,218 | 1,272,960 |
| (c) rewrite to a new text | 453,458 | 467,020 | 426,714 | 979,200 |
| (d) rewrite to a text on chain, rebind only | 204,273 | 211,001 | 207,763 | 391,680 |

| The typed form alone, its own publication | prague | shanghai | amsterdam execution | amsterdam state |
|---|---:|---:|---:|---:|
| (a) first | 866,998 | 902,600 | 702,300 | 2,252,160 |
| (b) fresh bind to a text on chain | 570,523 | 599,303 | 448,837 | 1,468,800 |
| (c) rewrite to a new text | 735,397 | 770,999 | 669,087 | 1,566,720 |
| (d) rewrite to a text on chain | 486,109 | 514,889 | 450,011 | 979,200 |

- In the save of a tag a first typed form costs about 282,000 gas less on prague than its own save: the second save
  pays a publication's fixed cost again.
- Publishing a text that is already on chain is never free: it is a new occurrence and adds 208,963 gas on prague
  over the bind alone (row b' against b). A writer reads first and publishes only when the chain lacks the text.
- An ASCII form ("Paris" on `paris`) costs 1,118 gas less on prague than "Café" (case a: 583,941).
- Length: a 69-byte first typed form alone costs 54,443 gas more than the 5-byte one on prague (about 850 gas a
  byte; 54,567 on shanghai; 34,407 execution and 195,840 state on amsterdam). The text's words and its check grow
  with it.

**How many typed forms fit beside a tag.** A typed form sits on a word's page, so it costs the same at any depth.
What grows with depth is how many forms one save carries: a tag on a path of D words where every word was typed
with a capital writes D typed forms (D new texts, D fresh `und` binds, one on each word's page) and the tag. The
test sends it from a contract in one call (it reads its own `und` head on each page first). Words are `level-<i>`,
typed `Level-<i>` (7 to 8 bytes). The tag is the contract's first statement under the path, so every roll-up list is
new. The rule is (21,000 + calldata + execution gas) × 21 ≤ 2^24 × 20, that is 15,978,300; amsterdam state gas is
reported and not held to it. The kernel refuses more than 64 actions (`E_BATCH_SHAPE`), before gas.

| Words and path on chain (2D + 1 actions) | prague | shanghai | amsterdam execution | amsterdam state |
|---|---:|---:|---:|---:|
| D = 1 | 1,408,495 | 1,451,762 | 1,071,393 | 3,818,880 |
| D = 4 | 3,315,074 | 3,400,683 | 2,402,168 | 9,498,240 |
| D = 16 | 10,901,218 | 11,156,195 | 7,745,296 | 31,628,160 |
| D = 31 (the last D the action limit admits) | 20,559,874 | 21,026,561 | 14,605,132 | 59,241,600 |
| each further word | 638,379 | 652,493 | 451,124 | 1,847,424 |
| largest D that fits one transaction | 23 | 23 | 31 (the action limit) | |

| Path new in the same save | prague | shanghai | amsterdam |
|---|---:|---:|---:|
| the D − 1 path records new (3D actions): largest D | 16 | 15 | 21 (the action limit) |
| every page and record new (4D actions): largest D | 13 | 12 | 16 (the action limit) |

These figures are execution gas with 21,000 and the calldata. D = 32 and more is refused by the action limit on every
schedule, so D = 64 cannot be one save in any shape.

**A cheaper form, measured and not built.** The `text/1` record is about half of a first typed form: 296,372 gas
on prague, and about 253,000 execution and 783,000 state gas on amsterdam. When the typed form differs from the
word only by ASCII letter case, a 32-byte mask of the capitals under a key of its own (not `und`, whose value
`displayName` reads as a record) could stand in for the text, and a reader would rebuild the name from the word and
the mask: about 296,000 gas less a word on prague. It was not built (2026-12-11): a second encoding of one meaning
doubles the work of every reader, a contract's included, for good, and it helps only ASCII case. It is on the list
for the founder's walkthrough with these figures.

**Why 64 actions.** The 64 is a Realm limit (`limits.maxActions`), and the kernel refuses a limit above 64
(`LedgerControl._checkLimits`, `E_RESERVED` field 32). The reason is written there: a publication must be
replayable whole by a later index generation (`RealmIndex.replayNextPublication`, `maxFacts ≤ 64`; one batch read
of two slots a leaf), so a limit above it would admit publications no later generation could replay. It is a
replay bound and not a send bound, so it holds on amsterdam too, where gas no longer binds first; whether replay
itself could take more than 64 leaves in one call on any schedule has not been measured.

**Against the SDK's receipts** (prague fixture, sdk-v2 `packages/sdk/test/integration/typed-names.test.ts`: 553,193
for a first typed form, 458,194 for a rewrite). With 21,000 and calldata counted as a receipt does, the added
transaction gas here is 590,391 for (a), 612,793 for (a2), 596,340 for (a3) and 458,814 for (c). The rewrite agrees
to 620 gas. The first typed form does not: the receipt figure is 37,198 to 59,600 gas below these rows, and this test
does not account for it. Two things are measured and ruled out. An author who has labelled before does not pay less:
(a2) writes one more fresh slot than (a) (22,402 gas on prague; exactly 97,920 state gas on amsterdam), and so does
(a3). And a save that already holds a PUBLISH (a3) is not cheaper either. What differs is the method: the receipt
figure is the difference of two saves at two different new words, the typed one sent first, so it also holds
whatever the two words' registrations and first tags cost differently in that fixture's state, where one list word
opened or not is 22,100 gas. The gas model's constants predict 587,486 for (a), 2,427 above this measure. Plan with
the dearest row here, (a2).

## Vectors

A = alice, B = bob, C = carol (principal ids). Subjects: `apps` = the word page of "apps"; `market` = the path
`/apps/market`; `marketPage` = the word page of "market". `maxBytes` is 255 unless given. Source: 0 NONE, 1 LABEL,
2 TYPED, 3 WORD. A label is on the subject of the call unless the row says where.

| # | Who said what | subject, languages, authors | text | source | language | author |
|---|---|---|---|---|---|---|
| a1 | A: en "Market" | market, [en, fr], [A, B] | Market | 1 | 0 | A |
| a2 | a1 + A: fr "Marché" | market, [en, fr], [A, B] | Market | 1 | 0 | A |
| a3 | same | market, [fr, en], [A, B] | Marché | 1 | 0 | A |
| a4 | a2 + B: en "Bob's market" | market, [en, fr], [A, B] | Market | 1 | 0 | A |
| a5 | same | market, [en, fr], [B, A] | Bob's market | 1 | 0 | B |
| b | A: fr "Marché" | market, [en, fr], [A, B] | Marché | 1 | 1 | A |
| c | B: en "Bob's market" | market, [en], [A, B] | Bob's market | 1 | 0 | B |
| c2 | A: fr "Marché"; B: en "Bob's market" | market, [en, fr], [A, B] | Bob's market | 1 | 0 | B |
| c3 | same | market, [fr, en], [A, B] | Marché | 1 | 0 | A |
| d | A: "not this" at en; B: en "Market" | market, [en], [A, B] | Market | 1 | 0 | B |
| d' | same; `label(en, [A, B])` | | reverts `E_EFS_PROPERTY_HIDDEN(position)` | | | |
| d2 | A: en = address; B: "not this" at en; C: en "Carol's market" | market, [en], [A, B, C] | Carol's market | 1 | 0 | C |
| d3 | same | market, [en], [C, B] | Carol's market | 1 | 0 | C |
| d4 | same | market, [en], [A, B] | market | 3 | 0 | 0 |
| e1 | A: en = an address; B: en "Market" | market, [en], [A, B] | Market | 1 | 0 | B |
| e1' | same; `label(en, [A, B])` | | reverts `E_EFS_NOT_TEXT(position, A, address word, 3, 0)` | | | |
| e2 | A: en = the record `apps` (`topic-word/1`); B: en "Market" | market, [en], [A, B] | Market | 1 | 0 | B |
| e3 | A: en on `apps` = the record `marketPage` | apps, [en], [A, B] | apps | 3 | 0 | 0 |
| e4 | A: en = a created subject; B: en "Market" | market, [en], [A, B] | Market | 1 | 0 | B |
| f1 | A: "not this" at en; B: en = address; B: und "MARKET" | market, [en], [A, B] | MARKET | 2 | 1 | B |
| f2 | same | market, [en, fr], [A, B] | MARKET | 2 | 2 | B |
| f3 | f1 + A: und "Market" | market, [en, fr], [A, B] | Market | 2 | 2 | A |
| f4 | f3 + A: "not this" at und | market, [en], [A, B] | MARKET | 2 | 1 | B |
| g1 | nothing | apps, [en], [A, B] | apps | 3 | 0 | 0 |
| g2 | nothing | marketPage, [en, fr], [A, B] | market | 3 | 0 | 0 |
| h1 | nothing | market, [en], [A, B] | market | 3 | 0 | 0 |
| h2 | nothing | `/apps/market/stalls`, [en], [A, B] | stalls | 3 | 0 | 0 |
| h3 | nothing | `/apps/market/apps`, [en], [A, B] | apps | 3 | 0 | 0 |
| h4 | A: en "Market (the word)" on `marketPage` | market, [en], [A, B] | market | 3 | 0 | 0 |
| h5 | same | marketPage, [en], [A, B] | Market (the word) | 1 | 0 | A |
| h6 | nothing; the word is 66 bytes (`hexWord`) | its page and `/apps/market/<word>` | the 66 bytes | 3 | 0 | 0 |
| h7 | A: und "Market" on `marketPage` | market, [en], [A, B] | Market | 2 | 1 | A |
| h7b | same | market, [en, fr], [A, B] | Market | 2 | 2 | A |
| h7c | same | market, [], [A, B] | Market | 2 | 0 | A |
| h7d | same ("und" listed: still read on the page) | market, [und], [A, B] | Market | 2 | 1 | A |
| h7e | same (the page as the subject: its own "und", step 2) | marketPage, [en], [A, B] | Market | 2 | 1 | A |
| h7f | same (another path that ends in the word) | `/apps/market/stalls/market`, [en], [A, B] | Market | 2 | 1 | A |
| h7g | same (a path that only passes through the word) | `/apps/market/stalls`, [en], [A, B] | stalls | 3 | 0 | 0 |
| h8 | h7 + A: en "Marketplace" on `market` (the path) | market, [en], [A, B] | Marketplace | 1 | 0 | A |
| h8b | same | market, [fr], [A, B] | Market | 2 | 1 | A |
| h9 | h8 + A: "not this" at und on `marketPage`; B: und "MARKET" on `marketPage` | market, [fr], [A, B] | MARKET | 2 | 1 | B |
| h9b | h9 + A: und on `marketPage` = an address | market, [fr], [A, B] | MARKET | 2 | 1 | B |
| h9c | h9b + B takes und back on `marketPage` | market, [fr], [A, B] | market | 3 | 0 | 0 |
| h10 | A: und "Apps" on `apps` (the FIRST word's page) | market, [en], [A, B] | market | 3 | 0 | 0 |
| h10b | same | apps, [en], [A, B] | Apps | 2 | 1 | A |
| h10c | same (here "apps" is the last word) | `/apps/market/apps`, [en], [A, B] | Apps | 2 | 1 | A |
| h11 | A: und "Market" on `marketPage`; B: und "The Market Hall" on `market` (the path) | market, [en], [A, B] | The Market Hall | 2 | 1 | B |
| h11b | same | marketPage, [en], [A, B] | Market | 2 | 1 | A |
| i | nothing | a file's subject id, a home, `Place.ROOT`, a created subject, an unknown id, a `text/1` record's id; [en], [A, B] | (empty) | 0 | 0 | 0 |
| i2 | A: en "Q4 report" on a file | the file, [en], [A, B] | Q4 report | 1 | 0 | A |
| i3 | B: und "Alice" on a home | the home, [en], [A, B] | Alice | 2 | 1 | B |
| i4 | B: fr "Racine" on the root | `Place.ROOT`, [en, fr], [A, B] | Racine | 1 | 1 | B |
| i5 | C: en "Spam", und "SPAM" (C not listed) | market, [en], [A, B] | market | 3 | 0 | 0 |
| j1 | A: en "Market"; B: en "Bob's market"; A takes en back | market, [en], [A, B] | Bob's market | 1 | 0 | B |
| j2 | j1 + B takes en back | market, [en], [A, B] | market | 3 | 0 | 0 |
| j3 | j2 + A: en "Market again" | market, [en], [A, B] | Market again | 1 | 0 | A |
| k1 | nothing; maxBytes 3 | apps, [en], [A, B] | reverts `E_EFS_TOO_LONG(apps, 4, 3)` | | | |
| k2 | nothing; maxBytes 5 (6 answers "market") | market, [en], [A, B] | reverts `E_EFS_TOO_LONG(marketPage, 6, 5)` | | | |
| k3 | B: en "Bob's market" (12 bytes); maxBytes 11 (12 answers) | market, [en], [A, B] | reverts `E_EFS_TOO_LONG(text record, 12, 11)` | | | |
| k4 | k3 + A: en "Market"; maxBytes 6 | market, [en], [A, B] | Market | 1 | 0 | A |
| k5 | same; maxBytes 6 | market, [en], [B, A] | reverts `E_EFS_TOO_LONG(text record, 12, 6)` | | | |
| k6 | k4 + A: und "MARKET", A takes en back; maxBytes 6 | market, [en], [A, B] | reverts `E_EFS_TOO_LONG(text record, 12, 6)` | | | |
| k7 | A: und "The Stalls" (10 bytes) on the page of "stalls"; maxBytes 6 | `/apps/market/stalls`, [en], [A, B] | reverts `E_EFS_TOO_LONG(text record, 10, 6)` (not the word "stalls") | | | |
| k8 | same; maxBytes 10 | `/apps/market/stalls`, [en], [A, B] | The Stalls | 2 | 1 | A |
| l1 | nothing, or A: en "Market" only | market, [], [A, B] | market | 3 | 0 | 0 |
| l2 | A: en "Market"; B: und "MARKET" | market, [], [A, B] | MARKET | 2 | 0 | B |
| m1 | A: en "Market"; B: pt-BR "Mercado" | market, [EN] or [en], [A, B] | Market | 1 | 0 | A |
| m2 | same | market, [pt-br] or [PT-BR, en], [A, B] | Mercado | 1 | 0 | B |
| u1 | A: en "Market"; A: und "MARKET" | market, [und, en], [A, B] | MARKET | 1 | 0 | A |
| u2 | same | market, [en, und], [A, B] | Market | 1 | 0 | A |
| u3 | same | market, [fr, UND], [A, B] | MARKET | 1 | 1 | A |
| u4 | same | market, [fr], [A, B] | MARKET | 2 | 1 | A |
| u5 | nothing ("und" listed, read once) | apps, [und] or [UND, en], [A, B] | apps | 3 | 0 | 0 |
| u6 | nothing | market, [en, und], [A, B] | market | 3 | 0 | 0 |
| u7 | nothing | a home, [und], [A, B] | (empty) | 0 | 0 | 0 |
| u8 | A: en "Market" (a language listed after "und") | market, [und, en], [A, B] | Market | 1 | 1 | A |
| r1 | any; authors [] | market, [en] or [] | reverts `E_EFS_READ(7, 9)` (WHAT_STATEMENT, INVALID) | | | |
| r2 | any; `t.text`, `t.word` or `t.topic` zero | | reverts `E_EFS_NO_TYPES()` | | | |
| r3 | `r.ledger` an address with no code | market (labelled), a home, apps | reverts `E_EFS_READ(2, 1)` (WHAT_HEADER, UNKNOWN) | | | |

Also asserted: labels of 32, 33 and 40 bytes come back whole. The number of calls to the lens reader is pinned for
three calls with no label anywhere: `apps` under [und] is 1, `apps` under [en] is 2, `market` under [en] is 3.

Not tested, because the fixture cannot make them: a record on another carrier, a path over a page that is not a word
page (the Type's rule refuses it), a failing body read, more than 64 authors.
