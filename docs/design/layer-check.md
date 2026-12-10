# Layer check: what sits in which layer, and where a file idea limits the graph

**Status (2026-12-10).** A check asked for by the integration owner after James set out EFS in layers (planning
`Designs/efsv2/owner-rulings.md`, 2026-12-10 evening and night). Three or four layers is not ruled; this page uses
the four the integration owner recommends. It describes the places release branch. Nothing here is built by this
page: each row says leave, rename now, or change later in place, and names the row of
[upgrade-map.md](upgrade-map.md) that makes "later" possible.

The four layers. Dependencies point down only.

1. **Data.** Records, Types, bytes, subjects, principals, the ledger.
2. **Graph.** Places (the root, topics, homes), statements at a position, tags, properties, same, broader, the mark
   of a child place, lenses.
3. **File system.** Named entries, files, versions, folders owned by an author, content carriers. Shipped with EFS
   on every chain, with the same ids, checked by the chain.
4. **App schemas.** Whatever a third party registers.

## 1. Where each thing sits

| Thing | Layer | Note |
|---|---|---|
| Kernel: actions, admission, heads, target kinds (record, subject, address), the lock, limits | 1 | Names no purpose and no Type. The floor's one purpose surcharge is a number in the work model, not code |
| Type registry, descriptors, rules, `DescribedTypeRule` | 1 | Anyone registers a Type; its rule judges each record |
| Stores, generations, the build walk, coverage | 1 | |
| Lists every purpose gets: an author's scope at a subject, history, `role-scope`, `backlink` by (purpose, target), `by-type`, `by-author`, `by-record` | 1 and 2 | From genesis, for any purpose word, an app's included |
| Purposes `tag`, `property`, `same`, `broader`, the mark (`subfolder`, word reopened) | 2 | |
| `Place.ROOT`, `topic-word/1`, `topic/1`, `text/1` (namespace `efs/topics/1`) | 2 | |
| Laws 9 to 15 (tag, same, broader) and 17 to 19 (mark) | 2 | Need only the two topic Types |
| Lists `place`, `place-below`, `scope-below`, `position-authors`, `role-places` | 2 | Kept for TAG; `place` and `position-authors` also for FOLDER and the mark |
| `LensReader`, `TopicMineReader`, `TopicEveryoneReader`, `TopicLookupReader`, `KeysView` | 2 | `LensReader` has one file check (a HEAD's revision names its file) |
| Purposes `folder` (a named entry) and `head` (a file's current version) | 3 | |
| The ten Types of namespace `efs/files/1` (`files-root`, `-child`, `-directory`, `-name`, `-bytes`, `-span`, `-content`, `-external`, `directory-alias`, `realm-notice`) | 3 | `realm-notice/1` is the Realm's own, not a file's |
| Laws 1 to 8 and 16 (named entry, HEAD) | 3 | Law 2 reads topics: a dependency downward, as it should be |
| Lists `head-authors`, `digest` (sha256 of `files-content/1`) | 3 | Each is a family a later generation can stop keeping |
| `FilesPageReader`, the `web3://` gateway and content server, `EfsFiles` | 3 | Readers and the gateway are replaced by deploying new ones |
| The seed's sample files | 3 | |

## 2. Where a file idea limits layer 1 or 2 today

| # | What | Verdict | Why, and how it changes |
|---|---|---|---|
| a | **One validator unit, named for Files, holds the graph's laws too** (`efs/unit/files-final/2`, error `E_FILES_FINAL`) | **Rename now, split later if wanted** | The unit's name and the number of units are in no data id: they are in the index manifest only, so both change in place (map: "the laws"). Two units work today: the index calls every unit's final hook with the whole publication. A second unit costs every publication one more call carrying every effect (estimate 5,000 to 15,000 gas; not measured) whether or not it has anything to judge, for good. Recommended: one unit named for what it holds (`efs/unit/laws/1`), its code in two parts, graph and file system, so a split is a move of code. Renaming the error to match is an SDK change, not a chain change; do it with this release or never |
| b | **A named entry may point only at a created subject or a folder record** (codes 4 to 6) | **Leave; widen later in place** | An app's versioned thing is a subject, so `/games/chess/game-1` works today. Its plain record cannot be named. Widening code 5 to "any record" is a law relaxed: in place, and the safe direction (refused now, allowed later leaves nothing behind). Not wanted yet: a file listing would meet rows it cannot open, and the gateway answers 501 for them. Widen when the first app needs it, with the reader rule for such a row written first |
| c | **HEAD admits only file revisions** (code 8) | **Leave** | HEAD is the file system's word. Another app's "current version of my thing" is its own purpose word: admitted, unjudged, resolved by `LensReader.select` like any position. It gets no `head-authors` list |
| d | **Which purposes have all-authors lists by place: TAG, FOLDER and the mark only** | **Leave, with the rule in section 3** | Decided before the release is regenerated, because a genesis store cannot be widened |
| e | **Type names that say "files" for things any app would use**: `files-name/3` (every name), `files-bytes/1`, `files-span/1`, `files-content/1`, `files-external/1` | **Leave** | A Type's name is inside its id. Renaming moves the id of every name, chunk and descriptor, and with them every file of a library copied between Realms. With four layers the names are right: these are the file system's Types, and an app that wants bytes or a name depends on layer 3 on purpose. With three layers the same Types sit in layer 1 under a file name; that is a label, and still not worth new ids |
| f | **The mark's purpose word is a file word** (`subfolder`) | **Rename now** (reopened by the integration owner) | A purpose word can never change once a Realm is kept. It is one constant in the source |
| g | **The index names the file system's purposes** (`FOLDER`, `HEAD`) beside the graph's when it picks lists | **Leave** | A generation is replaceable (map: "the laws", and "a new list"). The stores do not know purposes |
| h | **The work model's surcharge purpose is HEAD** | **Leave** | A manifest number, set per generation |
| i | **`LensReader` checks that a HEAD's revision names its file** | **Leave** | One branch on `Purpose.HEAD` in a layer-2 reader. A reader is replaced by deploying a new one |
| j | **The gateway serves files only** and answers 501 for topic paths and for any other record | **Leave; its own piece of work** | Layer 3, outside the execution set. Serving shared paths, with named entries as files and marks as folders, is already listed as work the root makes possible |
| k | **The root took no tag** (law 9) while every other place does | **Open with the integration owner** | See the report of the same date: no hazard found in the chain; the roll-up lists do not reach the root, so "at the root and below" must be refused by the readers or it would read as the whole Realm and return almost nothing |

## 3. All-authors lists for any purpose (item d)

What an app's own purpose word gets today, with no chain change:

- **Through a lens: everything.** `LensReader.list` and `select` take any purpose word.
- **From everyone, by target: yes.** `backlink` lists every author's BIND under (purpose, target), for any
  purpose, from genesis. It holds yes statements only and an author can move their own entry to the front by
  stating again.
- **From everyone, by place (the subject): no.** `TopicEveryoneReader` answers INVALID for it. A list added later
  is built from history in a fresh store (map: "a new list"): one list added to a Realm of a million files was
  measured at about 479,000 gas a file, several times what keeping it from the start costs.

**What a general list would cost.** Filing every purpose in `place` and `position-authors` is two conditions in
the index. Each first statement at a position then pays for two more list entries: measured for the mark at about
52,000 gas on prague, 16% on top of a statement that costs about 330,000; on the Glamsterdam schedule the same two
entries are about 250,000 on top of about 1,300,000 (scaled from the model's FOLDER and PROPERTY rows, 1,634,521
against 1,304,568; not measured for a general list). Every setting, label, same and broader statement would pay
it for good, to keep a list that for most of them nobody reads. The lists that exist would not change: their keys
hold the purpose, so TAG and FOLDER lists stay as they are. Widening later, on a Realm that is kept, is not a
switch: the two lists get a new recipe, and the new generation must build a fresh posting store from the whole
history ([INDEX-BUILD.md](../INDEX-BUILD.md) section 3.5). So this is decided once, before the release.

**Recommended: do not widen.** The rule for an app is: *tag your thing at the place where everyone should find
it, and use your own words for structure.* A tag has every list (the place, the roll-up above it, the thing's
places, the position's authors). An app pays for a list only for the things it wants found, one tag each (about
415,000 gas for a first tag on prague). Where an app wants everyone's statements about one target, it shapes its
statement so that target is the target and reads `backlink`. Cost to an app author, in one line: one more
statement per thing that everyone should find at a place.

## 4. A second app's own laws

- **Record laws: yes, today, by anyone.** An app registers its Types; each Type's rule judges every record of it at
  admission.
- **Statement laws: no.** A law over statements (what may be bound where) lives in a unit that the index
  generation pins. Only the Realm's controller can activate a generation, so an app cannot bring one. The plain
  answer for an app: its statements under its own purpose words are admitted unjudged, and its readers check.
- A second unit can sit beside the Files unit without touching it, by a new generation (map: "the laws"). That is
  a decision of the Realm's owner about what the Realm enforces, never something an app does for itself.

## 5. What layer 3 has that a layer-4 app cannot get

| Power | An app today | Verdict |
|---|---|---|
| Statement laws in the validator | No (section 4) | Deliberate. A law binds every author of the Realm |
| All-authors lists by place | Only for its tags | Deliberate (section 3) |
| `head-authors`: everyone's versions of one thing | No. Its own version word has `backlink` by target only | Fine until an app needs "all versions by anyone"; then a new family in a fresh store |
| The gateway | No: 501 for its records | An app should be able to get this. A gateway is a contract anyone deploys; nothing stops an app's own |
| The HEAD word | No, by law 8 | Deliberate |
| Present on every EFS chain with the same ids | Its Types have the same ids wherever the same rule code is registered; nobody registers them for it | Deliberate: that guarantee is what layer 3 is |

## 6. Sizes, in my hours

| Piece | Hours |
|---|---|
| One unit renamed for what it holds, error renamed, tests and tools | 1 to 2 |
| Two units instead (split the contract, the plan, the floor and final reserve remeasured) | 4 to 6 |
| Widen code 5 to any record, with the reader rule | 2 to 3 |
| The Solidity half of the experiment: a consumer that reads a config file at a shared path under a fixed list of authors, then the review-record case, with the gas of each read | 3 to 4 |
