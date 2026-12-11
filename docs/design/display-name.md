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
