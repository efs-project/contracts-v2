# All-authors lists, a tag at the root, Lists and kept-list coverage: measured prices

Answers G1, G2 and G7 of the on-chain use-case matrix (planning `Reviews/2026-12-10-onchain-use-case-matrix.md`,
sections 3 to 5) with figures measured by the tests named beside them. Nothing under `src/` changed. Base:
`ab941683e4e6e8d1adbee499368f8b14df33638a`.

**How every figure was taken.** A write is one `ILedger.execute` from a cold Realm: every account the publication can
touch is cooled, storage included (`test/consumer/PricesBase.sol`, `_gas`). The figure is that publication as a
transaction of its own: forge's isolate mode, which is on in this repository's profiles, runs a test's
state-changing call as one and charges the caller its gas, so the 21,000 base, the calldata and a transaction's cold
accesses are in every write figure (corrected 2026-12-10: this page first said they were not; a call that does
nothing measures 26,248, `WordPricesTest.test_what_a_figure_includes`). Differences between two rows are unaffected.
A read is one call, or one stated sequence of calls, from the same cold state (the probe above covers writes; whether
isolate mode also adds a base cost to a view call was not measured). Prague only (`FOUNDRY_PROFILE=ci`). **Shanghai: not measured** (the coordinator measures it once at the end).
**Glamsterdam (amsterdam profile): not measured** (the testing rule of 2026-12-10 18:45 allows no amsterdam run from a
builder).

## 1. What is kept today

`RealmIndex._authorsList` and `_firstStatementLists` keep the two all-authors lists, `position-authors` (everyone who
made a statement at one position, with a yes-count) and `place` (every position at a place), for TAG, FOLDER and the
folder mark only, and `head-authors` for HEAD only. Every other purpose word (PROPERTY, SAME, BROADER, an app's own
word) gets neither list.

Two facts measured on today's index (`AllAuthorsPricesGen1Test`, `AllAuthorsPricesTodayTest`):

- The raw index read of a list that is not kept answers like an empty kept list. `postingSliceOf(place, PROPERTY, S)`
  returns coverage COMPLETE and no entries, though twenty authors made PROPERTY statements at S: coverage is per
  family, not per purpose. **Flag: a silent absence at the raw read.** (The coordinator reports that on their line the
  count reads `placeCount` and `authorCount` now refuse a purpose whose list is not kept; these suites call neither.)
- `TopicEveryoneReader.everyone` refuses any purpose but TAG, FOLDER and CHILD_MARK with INVALID, whether or not the
  index keeps the list (`TopicEveryoneReader._page`). So a wider list also needs that reader changed before the
  packaged everyone view can read it; the wider harness below shows the same INVALID.

## 2. G1: the price of wider all-authors lists

**The harness.** `test/harness/WiderLists.sol`, `WiderListsIndex`: generation 1 plus, through the extension point
`_foldMore` only, the same `position-authors` and `place` rules for more purposes, in the same posting store under
the same family ids. Modes: TODAY (adds nothing), PROPERTY, SAME and BROADER, EVERY (every purpose generation 1 does
not already list; HEAD is left out, it has `head-authors`).

**What the proxy adds.** The appends go in a second `appendBatch` CALL to the (warm) posting store with its own writer
check; folded in place they would join the effect's one batch. So each wider figure is at or above the in-place cost
by that CALL and check, which these tests do not separate. The in-place version needs two private parts of
`RealmIndex` made virtual: `_authorsList` and the purpose test at the top of `_firstStatementLists`. The harness in
mode TODAY costs 685 to 718 gas more per statement than generation 1 itself (the override runs for every effect); the
deltas below are taken against mode TODAY, so that cancels.

**Workload** (`test/consumer/AllAuthorsPrices.t.sol`, one suite per index, the same statements in each): 22 authors,
each of whom published once before. At the place `full` twenty of them made one first statement each (20 positions);
at `crowd` the same twenty stated at one position; `empty` has none. Then, each from a cold Realm:

- **B**: author 20's first statement at a fresh position at `empty` (the first entry of every list);
- **A**: author 20's first statement at a fresh position at `full` (a place already holding 20 positions);
- **C**: author 20's later statement at that position (a new value; for SAME, whose target the law fixes, a new
  number);
- **D**: author 21's first statement at that same position (a second author, an existing position).

Statement kinds: a PROPERTY setting (role = a property key, target = a created subject); a SAME statement between
two word-page topics (target = role); an app's own purpose word `example/purpose/review/1` (role = a created subject).

### 2.1 Gas per statement (prague)

| kind | index (test) | B | A | C | D |
|---|---|---:|---:|---:|---:|
| PROPERTY | generation 1 (`AllAuthorsPricesGen1Test::test_property`) | 633,584 | 633,575 | 484,867 | 574,598 |
| PROPERTY | harness TODAY (`AllAuthorsPricesTodayTest::test_property`) | 634,269 | 634,261 | 485,573 | 575,283 |
| PROPERTY | + PROPERTY (`AllAuthorsPricesPropertyTest::test_property`) | 695,758 | 701,079 | 486,172 | 629,990 |
| PROPERTY | + SAME, BROADER (`AllAuthorsPricesSameBroaderTest::test_property`) | 634,292 | 634,296 | 485,608 | 575,319 |
| PROPERTY | + every purpose (`AllAuthorsPricesEveryTest::test_property`) | 695,782 | 701,103 | 486,196 | 630,014 |
| SAME | generation 1 (`AllAuthorsPricesGen1Test::test_same`) | 647,176 | 647,143 | 440,601 | 588,165 |
| SAME | harness TODAY (`AllAuthorsPricesTodayTest::test_same`) | 647,883 | 647,850 | 441,317 | 588,871 |
| SAME | + PROPERTY (`AllAuthorsPricesPropertyTest::test_same`) | 647,859 | 647,826 | 441,293 | 588,847 |
| SAME | + SAME, BROADER (`AllAuthorsPricesSameBroaderTest::test_same`) | 709,421 | 714,705 | 441,953 | 643,614 |
| SAME | + every purpose (`AllAuthorsPricesEveryTest::test_same`) | 709,396 | 714,692 | 441,940 | 643,601 |
| APP | generation 1 (`AllAuthorsPricesGen1Test::test_app`) | 633,568 | 633,547 | 484,837 | 574,568 |
| APP | harness TODAY (`AllAuthorsPricesTodayTest::test_app`) | 634,253 | 634,244 | 485,555 | 575,265 |
| APP | + PROPERTY (`AllAuthorsPricesPropertyTest::test_app`) | 634,229 | 634,220 | 485,531 | 575,241 |
| APP | + SAME, BROADER (`AllAuthorsPricesSameBroaderTest::test_app`) | 634,288 | 634,279 | 485,590 | 575,300 |
| APP | + every purpose (`AllAuthorsPricesEveryTest::test_app`) | 695,766 | 701,074 | 486,166 | 629,983 |

### 2.2 What the lists add (the row above minus harness TODAY, same kind)

| kind | lists kept for it by | B | A | C | D |
|---|---|---:|---:|---:|---:|
| PROPERTY | + PROPERTY | 61,489 | 66,818 | 599 | 54,707 |
| PROPERTY | + every purpose | 61,513 | 66,842 | 623 | 54,731 |
| SAME | + SAME, BROADER | 61,538 | 66,855 | 636 | 54,743 |
| SAME | + every purpose | 61,513 | 66,842 | 623 | 54,730 |
| APP | + every purpose | 61,513 | 66,830 | 611 | 54,718 |

A purpose a variant does not add moves by -24 to +36 (the `added` test on every effect).

So, measured: a first statement at a fresh position pays 61,489 to 66,855 more (two new list entries: a new
`position-authors` key and a `place` entry); a second author's first statement at an existing position 54,707 to
54,743 more (the second `position-authors` entry opens the key's first storage word; the later yes adds an UNCOUNTED
`place` filing); a later statement by the same author 599 to 636 (a re-bind writes no list; that is the check alone).

**Surprising:** the first entry of each list (B) is not the dearest case. A place that already holds 20 positions
costs 5,284 to 5,321 more (A − B), because its 21st entry starts a new storage word (five entries a word) and rewrites
the head, where B's first entry sits in the head word itself.

### 2.3 Pages of 20 (prague, from the same suites)

| read | kept (PROPERTY, `AllAuthorsPricesPropertyTest::test_property`) | not kept (PROPERTY, `AllAuthorsPricesTodayTest::test_property`) |
|---|---:|---:|
| `place` at `full`, raw slice of 20 (`postingSliceOf`) | 86,319 | 48,557 (empty answer, COMPLETE) |
| then `LedgerViews.bindingCells` of the 20 | 343,988 | (nothing to read) |
| `position-authors` at `crowd`'s position, raw slice of 20 | 86,747 | 48,929 (empty answer, COMPLETE) |
| then `LedgerViews.authorHeads` of the 20 | 418,310 | (nothing to read) |
| `TopicEveryoneReader.everyone` at `full`, limit 20 | 71,377 (INVALID) | 71,189 (INVALID) |

### 2.4 The work model

`WorkModel` has one purpose surcharge (`surchargePurpose`, set to HEAD in the default model). Lists for more than one
further purpose cannot each have a surcharge of their own in this shape: they would be quoted through the base
first-statement row (paid by every purpose) or need a new model shape. A fact of the struct, not measured. The
harness keeps generation 1's model; the tests run with ample gas, so the quote does not limit them.

## 3. G1b: a tag at the root

`FilesFinalValidator` refuses a TAG whose subject is `Place.ROOT` (code 9): `TagAtRootRefusedTest::
test_the_validator_refuses_a_tag_at_the_root` asserts `E_INDEX_CALL(E_FILES_FINAL(9, 0))`. To see what the lists do,
`TagAtRootTest` runs generation 1 with its topic lists under a final hook that judges nothing
(`test/harness/TopicsOnlyHook.sol`). Workload: Alice and Bob published once and each made one unmeasured first tag at
a topic of its own (so no measured tag pays the Realm's first-TAG cost); each measured tag is a first tag at a fresh
position at an empty place.

| write (prague) | gas | test |
|---|---:|---|
| tag at the root | 719,635 | `TagAtRootTest::test_tag_at_the_root_price_and_lists` |
| tag at a one-word topic | 719,637 | same |
| tag at a two-word topic (one roll-up level) | 779,835 | same |
| a second author's tag of the same thing at the root | 645,285 | same |
| tag at a one-word topic under `FilesFinalValidator` | 732,265 | `TagAtRootRefusedTest::test_the_validator_refuses_a_tag_at_the_root` |

A tag at the root costs what a tag at a one-word topic costs (−2 gas). **Surprising:** before the unmeasured first
tags were added, the root tag measured 779,822 as the Realm's first TAG statement; in that run the Realm's first statement
under TAG cost 60,187 more. Its cause was not looked into.

What each list does (asserted in `TagAtRootTest::test_tag_at_the_root_price_and_lists`):

- `place` (TAG, ROOT): filed like any place. Two filings (Alice's fresh one, Bob's later yes), one distinct position.
- `position-authors` at (TAG, ROOT, thing): both authors, yes-count 2.
- `role-places` (TAG, thing): the root position is filed once, so the thing reaches its root tag.
- Roll-ups: none reach the root. `place-below` (TAG, ROOT) and `scope-below` (Alice, TAG, ROOT) stay empty: the walk
  stops at a word page (a root of the topic tree), the root itself is no record, so a tag at the root rolls up nowhere
  and nothing below rolls into the root. The two-word topic's tag rolls into its one-word parent only.
- `TopicEveryoneReader.everyone(TAG, ROOT)`: PRESENT, 1 row, COMPLETE, 315,371 gas; with `below`: PRESENT, 1 row,
  COMPLETE, 337,807 gas (the place's own list only; nothing is below).
- `TopicMineReader.mine([Alice], ROOT)`: PRESENT, 1 row, 196,575 gas; with `below`: PRESENT, 1 row, 222,662 gas.

No hazard was found in the lists or the two readers: the root behaves as a place with no parent and no roll-up.
"Everything tagged anywhere" is not what `below` at the root gives; it gives the root's own tags.

## 4. G2: Lists from kept lists

A membership is the curator's statement `BIND(LIST, L, role = X -> X)` under an app's word
(`example/purpose/list-member/1`), L a subject the curator created. Workload (`ListsFromKeptListsTest::
test_lists_from_kept_lists`): Alice created 20 lists; L0 holds 26 members; X is on L0..L19 and on Bob's one list (21
lists).

**All three reads work from families kept today, with no new list.**

| read (prague) | calls | gas |
|---|---|---:|
| write: add a member (first statement) | 1 execute | 621,991 |
| write: remove a member (RELEASE) | 1 execute | 429,147 |
| (1) is X on L1: `ILedgerHot.head` | 1 | 18,855 |
| (1) is X on L1: `LensReader.resolve([Alice])` | 1 | 108,703 |
| (2) L0's members, page 1: `LensReader.list([Alice], LIST, L0)`, budget 20 (20 rows) | 1 | 1,814,764 |
| (2) L0's members, page 2 from the cursor (6 rows) | 1 | 808,643 |
| (3) how many lists hold X now: `postingHeadOf(backlink, LIST, X)` live count | 1 | 46,212 |
| (3) raw `backlink` slice of 20 | 1 | 88,857 |
| (3) a page of 20 entries turned into statements | 43 | 2,546,343 |

Read (3) per page: one slice; per entry `LedgerReads.admission` (binding ordinal, publication) and
`LedgerReads.evidence` (the publication's principal); per page one `LedgerViews.bindingCells` (each entry's list) and
one `LedgerViews.headStates` (is that author's head BOUND now). No reader contract packages it: it is the raw index
read plus ledger readers.

After the release of X from L1:

- (1) the head is RELEASED (state 3); `resolve` answers ABSENT_PROVEN (105,379 gas; head read 16,907).
- (2) L1's list shows no row.
- (3) the backlink entry stays (count 21) and the live count drops to 20; the page still serves the dead entry and its
  head says RELEASED, so the reader must check each head.

Re-adding X to L1 appends a second backlink entry for L1 (count 22, live 21), and the old entry now reads the restored
head too: a reader removes repeats by position.

## 5. G7: coverage of the kept lists

### 5.1 `backlink` to an address and to a file subject (`KeptListCoverageTest::test_a_backlink_to_an_address_and_to_a_file_subject`)

Both are filed. Workload: Alice states 20 settings pointing at Bob's address; Alice creates a file at her home (its
FOLDER entry points at the file subject); Bob states one setting pointing at the file.

| (prague) | gas |
|---|---:|
| write: a setting whose target is an address (the Realm's first PROPERTY statement; not separated) | 693,543 |
| write: a setting whose target is a file subject | 633,531 |
| read: `backlink` (PROPERTY, address) raw slice of 20 | 83,564 |
| read: one entry's admission row (`LedgerReads.admission`; target kind ADDRESS) | 26,226 |

`backlink` (FOLDER, file) holds the FOLDER entry that names the file; `backlink` (PROPERTY, file) holds Bob's setting,
its row's target kind SUBJECT.

### 5.2 From a hash to a file (`KeptListCoverageTest::test_b_hash_to_file`)

Workload: Alice stores bytes in one publication and makes the file naming them in a later one; Bob stores other bytes
and makes his file in the same publication; then Alice makes 18 more files (20 `files-root/1` records in all).

| step (prague) | calls | gas |
|---|---|---:|
| hash to the descriptor record: `digest` slice + admission row | 2 | 82,702 |
| descriptor to file, same publication: evidence + the publication's admission rows + a record header per PUBLISH row up to the root (3) + root body word 0 | 6 | 276,451 |
| descriptor to file, otherwise: one page of a walk of `unique-by-type(files-root/1)`, 20 roots, each an admission row and three body words | 41 | 1,515,091 |
| file to its folder and name: `backlink` (FOLDER, file) + admission row + `bindingCells` + name body | 4 | 202,571 |

**Flag: no kept list goes from a descriptor to the file that names it.** `files-root/1` declares no references, so no
`reference-position` entry names the descriptor (asserted zero), and the HEAD statement points at the root record,
not the descriptor (`backlink` (HEAD, descriptor) asserted zero). The digest finds the descriptor in one step; the file
is found only when it was made in the descriptor's own publication, or by walking every root record of the Realm (a
cost that grows with the Realm's files). `files-child/1` (later revisions) was not tested.

### 5.3 Everything one author stated (`KeptListCoverageTest::test_c_everything_an_author_stated`)

Workload: one author makes 20 publications, each a `text/1` record and a label (PROPERTY) pointing at it.

- **No index list is keyed by the author alone for statements.** `by-author` holds records only (21 entries: a word
  page and the 20 text records, all PUBLISH rows, asserted); `history` needs the position, `scope` the purpose and
  subject, `role-scope` the purpose and role.
- The ledger's own per-author chain gives them: publication by nonce (`LedgerViews.publication`), its admission rows,
  then `LedgerViews.bindingCells` for the BIND rows.

| read (prague) | calls | gas |
|---|---|---:|
| `by-author` raw slice of 20 (records) | 1 | 83,820 |
| the author's 20 statements: 20 × `LedgerViews.publication` + one `bindingCells` | 21 | 4,040,721 |

The second figure walks every publication of the author, statements or not.
