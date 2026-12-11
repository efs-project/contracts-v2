# What a first statement costs that the gas model does not count

Status: a finding and proposed terms for the gas refit ([first-lasting-release-plan.md](first-lasting-release-plan.md),
item 5). Nothing in `gas/model.json` or `src/` changes here. The measurements are a kept test,
`test/readers/FirstStatementCost.t.sol`.

Every model figure quoted below is as of `gas/model.json` sha256
`07cdf736eaf70ff782b2fdaf1fcdadc95fa63ec6cbfcbed8b35c7e84912c1b47` (`efs-gas-model/3`). The figures are history: a
refit moves them and this note is not rewritten for it. `tools/test/first-statement-cost.test.mjs` checks them while
the committed model is that one, and checks what the note says about the model's shape on every model.

**Since `efs-gas-model/4`** two of the three things are in the model. Item 2: the measurements the constants are
fitted on have their list terms taken off first, so `firstWriteSurcharge` no longer loses "one entry, not new" of a
list (on prague it is within 30 gas of the kernel's own figure). Item 3: `constants.lists` prices an empty list and a
new word for the two lists of a first TAG, FOLDER or folder-mark statement and for a record's lists
(`tools/RELEASE.md`, "Lists"); where this note says `tagLists.priceAsNew`, read `lists`. Item 1, the store's attach,
is still not in the model.

## In plain words

[folder-marks.md](folder-marks.md) reported that a first mark measures 11% above the gas model, a first
"not this" 1.6% above, and that a lone tag shows the same. **The model's rows are right. The gap was the state my
measurements were taken in.** A lone first statement can pay three things the row for it does not carry:

1. **The store's attach, once per Realm.** The Realm's first statement, whoever makes it, sets up the index's
   bitmap store. The model has no term for it.
2. **The author's first publication.** The model has the term. Its figure is a little low.
3. **The state of each list the statement files in.** Appending to a list costs least into a part-filled word,
   more into a new list, and most where an existing list needs a fresh word. Each model row is measured in one of
   these states.

With the three taken out, a first mark measures 629,459 against a modelled 630,027, and a first tag 705,231
against 705,775: within 0.1%.

## The three terms, measured

All gas of the `execute` call as a transaction of its own, every account cooled. Prague and Shanghai give the same
differences. On Glamsterdam the figure is execution gas + state gas.

| Term | Paid | Prague, Shanghai | Glamsterdam |
|---|---|---:|---:|
| 1. Store attach (bitmap) | once per Realm, by its first statement | 60,179 | 30,379 + 293,760 = 324,139 |
| 2. Author's first publication | once per author | 17,088 | −12 + 97,920 = 97,908 |
| 3. The author's own list at the place: new | per statement, by the list's state | +11,503 | +85,123 |
| 3. The same list holding one entry | | +16,957 | +97,777 |
| 3. The same list holding six entries | | +19,100 | +99,920 |
| 3. The place's list of every author: new | | +11,771 | +85,391 |
| 3. The same list holding one entry | | +17,073 | +97,793 |
| 3. The same list holding five entries | | +17,100 | +97,920 |

The rows of term 3 are over the same append into a part-filled word.

**Terms 1 and 2 are the same for every kind of statement.** A mark, a setting, a tag, a lone "not this" and a named
file (five actions) each show 60,179 and 17,088 to the unit
(`test_a_first_statement_pays_two_terms_once`).

### 1. The store's attach

The first live write to an index store sets its `attached` flag and pushes its first writer range
(`StoreBase._attach`): three fresh storage slots where every later write reads the same three.
`test_the_attach_is_three_fresh_slots_in_the_bitmap_store` counts them.

A record writes only the posting store; a statement writes both (`RealmIndex._fold`). So:

- The **posting store** is attached by the Realm's seed record, in the deploy. No user pays it.
- The **bitmap store** is attached by the Realm's first BIND, UNBIND or RELEASE. The deploy makes none, so the
  first statement after the deploy pays it, whoever makes it
  (`test_the_seed_attaches_the_posting_store_only`).

A new index generation attaches again on its first live write (one more writer range). Not measured.

### 2. The author's first publication

The kernel sets the author's nonce slot: 17,088. The model's `firstWriteSurcharge` says 11,786 on Prague and
Shanghai, and 85,506 on Glamsterdam against a measured 97,908. It is 5,302 low (12,402 on Glamsterdam).

The model measures it as "a new author's first publication, less the same shape by an author that has written
once". That shape publishes a record. The second author had exactly one record, so one of its lists held one entry,
which is the dearest state a list can be in (term 3). The difference between "one entry" and "new" for a posting
list is 5,302 on Prague and 12,402 on Glamsterdam: the shortfall, to the unit. The model's own kernel-only figure
(`floor.kernel.firstWriteSurcharge`) is already 17,088. Which of the author's lists it was is not traced.

### 3. The state of each list

A list's entries are packed several to a storage word. An append is cheapest when it rewrites a word that is
already in use. A new list sets a fresh word. An existing list at a word's end sets a fresh word and rewrites the
list's head as well, which is the dearest. Measured turns: the place's list (posting store) at one entry and at
five; the author's own list (bitmap store) at one entry and at six. By the layout they recur every five entries
(10, 15 and 11, 16); those were not measured.

The model already knows this for a tag's roll-up lists (`tagLists.priceAsNew`). It does not apply it to the two
lists every statement files in. Each row carries whichever state its setup left:

| Row | Measured with | So a lone first statement is |
|---|---|---|
| `bindPropertyFresh` (and a mark today) | the author's list new | exact at a parent the author has no mark in; 11,503 high into a part-filled list; 5,454 low at one entry; 7,597 low at six |
| `bindTagFresh` | both lists part-filled, the cheapest state | 23,274 low (3.3%) where nobody has tagged; 34,030 low (4.8%) at worst, the author holding one tag there. Glamsterdam: 170,514 (7.0%) and 195,570 (8.1%) |
| a named file (five actions) | lists holding several entries | between 1,612,280 and 1,728,053 by list states, against a modelled 1,671,797: 3.3% low to 3.7% high |

`test_a_first_mark_by_the_state_of_its_list`, `test_a_first_tag_by_the_state_of_its_lists` and
`test_a_first_named_file_by_the_state_of_its_lists` log each state. A named file also files in the lists of its
two records; those are not separated here.

## The earlier figures, taken apart

| Reported | Is |
|---|---|
| First mark 706,726 against 630,027 | 629,459 + 17,088 (a new author) + 60,179 (the Realm's first statement) |
| First "not this" 640,139 against 630,027 | 562,872 + 17,088 + 60,179. The stand-in row (`bindPropertyFresh`) over-prices a first "not this" by 67,155 |
| Lone tag 789,228 against 705,775 | a gap of 83,453 = 60,179 + 11,503 + 11,771: the Realm's first statement, at a place nobody had tagged. That harness is not kept; the sum is exact |

The test in folder-marks.md measured the Realm's very first statement, by an author that had never written. Its
comparison between a mark and a setting stands: both were measured in the same state.

## Proposed terms for the refit

1. **`storeAttach`, a new constant per schedule** (60,179; Glamsterdam 30,379 execution + 293,760 state), added
   once to the publication that holds the Realm's first statement. The planner learns it from one read,
   `IBitmapStore.attached()`.

   Better, and it makes the read unnecessary: **the deploy's seed makes the Realm's first statement.** Then no
   user's publication ever pays it and no planner needs to ask. That is a change to the seed, so it belongs to the
   first lasting release. Keep the constant either way: it explains every measurement on a fresh fixture.

2. **`firstWriteSurcharge` re-measured free of list states**: the pair's two authors with their lists in the same
   state, or a shape that files in no list (a `CREATE` alone). Expected 17,088; Glamsterdam −12 execution and
   97,920 state.

3. **A list-state term for first statements.** Constants for an append to each list kind (the author's list, the
   place's list) in three states over a part-filled word: new, one entry, a word's end. Every first-statement row
   re-measured with its lists part-filled, and naming the lists it files in. The planner prices a list by its
   count when the caller gives it, and at the dearest state when it does not.

   The planner already takes the author's count at the place (`entries`) for later statements. A first statement
   would take the same number (`TopicLookupReader.entryCount`), and for a tag or a named entry the length of
   the place's list.

   The smaller alternative: re-measure each first-statement row in its dearest state. It never under-prices and
   needs no new input. It over-prices an ordinary tag by about 34k (5%).

4. **The missing rows**, with their honest figures now known: a first "not this" at `PROPERTY` (562,872 on Prague
   in the row's state), and a change of number.

## Until the refit

- **Nothing here is unsafe today.** The planner's planned gas carries 15% headroom, and `eth_estimateGas` stays the
  authority before sending. The worst lone cases measured, a new author making the Realm's first statement:
  a mark 706,726 against 843,396 planned; a tag 805,772 against 845,604; a named file 1,805,320 against 1,870,819.
  The named file's margin is thin (3.6%).
- **Pass `firstWrite` for an author that has never published.** It adds 11,786 of the 17,088.
- **A measurement on a fresh fixture reads high.** Before comparing one with the model, check that the Realm
  already holds a statement and that the author has published.

## Not measured

- The Glamsterdam figures are from the amsterdam profile in forge, not a chain.
- A new index generation's attach.
- The word turns past six entries, and the lists a record files in.
- Whether the model's batch marginals already carry the average of the every-fifth-append cost. For tags at one
  place it would be about 7k a tag.
