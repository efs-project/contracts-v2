# Layer check: what sits where, what a contract can use, and where a file idea limits the rest

**Status (2026-12-10, second revision).** A check asked for by the integration owner after James set out EFS in
layers and then said that anything vital must work on chain (planning `Designs/efsv2/owner-rulings.md`, three
sections dated 2026-12-10). This revision takes the corrected sort (Codex's answer on the layers, the same date) and
the owner's later asks. It describes the places release branch. Sections 6 and 9 describe code this branch adds
(`src/lib/EfsRead.sol`, `examples/OnchainFiles.sol`, `test/consumer/`); everything else is a verdict: leave, rename
now, or change later in place, with the row of [upgrade-map.md](upgrade-map.md) that makes "later" possible.

Four categories, not steps: an app may use any of the three below it directly.

1. **Data.** Typed records, publication, validation, byte storage, commitments, locators.
2. **Graph.** Places (the root, topics, homes), tags, same, broader, the mark of a child place, and the general
   mechanism under all of them: an attributed statement at a place, a named pointer whose head moves.
3. **File System.** The file rules on top: what a file name may be, what an entry may point at, that a file's head
   selects a valid revision, lookup, bounded file operations. Shipped with EFS on every chain.
4. **App schemas.** Whatever a third party registers.

A setting is all three: its value is Data, attaching it to a place is Graph, and what it means belongs to whoever
reads it.

## 1. Where each thing sits

| Thing | Category | Note |
|---|---|---|
| Kernel: actions, admission, heads, target kinds, the lock, limits | Data, and the Graph's mechanism | Names no purpose and no Type. A statement at a position with a moving head is the kernel's own; the Graph is what the words mean |
| Type registry, descriptors, rules (`IAcceptor`) | Data | Anyone registers a Type; its rule judges each record, with its typed references and their headers |
| Stores, generations, the build walk, coverage | Data | |
| `files-bytes/1`, `files-span/1`, `files-content/1`, `files-external/1` | Data | Chunks, the span tree, a content descriptor, a location outside the chain. Any app can use them today. Their names say "files" (section 2, row e) |
| Lists every purpose gets: an author's scope at a subject, history, `role-scope`, `backlink` by (purpose, target) | Graph | From genesis, for any purpose word, an app's included |
| Lists every Type gets: `by-type`, `by-author`, `by-record`, `reference-position` | Data | From genesis, for a Type registered at any later time |
| Purposes `tag`, `property`, `same`, `broader`, the folder mark (`efs/purpose/child-mark/1`) | Graph | |
| `Place.ROOT`, `topic-word/1`, `topic/1`, `text/1` (namespace `efs/topics/1`) | Graph | |
| Laws 9 to 15 (tag, same, broader) and 17 to 19 (mark) | Graph | Need only the two topic Types |
| Lists `place`, `place-below`, `scope-below`, `position-authors`, `role-places` | Graph | Kept for TAG; `place` and `position-authors` also for FOLDER and the mark |
| `LensReader`, `TopicMineReader`, `TopicEveryoneReader`, `TopicLookupReader`, `KeysView` | Graph | `LensReader` has one file check (section 8) |
| Purposes `folder` (a named entry) and `head` (a file's current revision) | File System | The words are the File System's; the mechanism under them is the Graph's |
| `files-root/1`, `files-child/1`, `files-directory/1`, `files-name/3`, `directory-alias/1` | File System | |
| Laws 1 to 8 and 16 (named entry, HEAD) | File System | Law 2 reads topics: a dependency downward, as it should be |
| Lists `head-authors`, `digest` | File System, Data | `digest` is keyed by the sha256 of a content descriptor |
| `FilesPageReader`, the `web3://` gateway and content server, `EfsFiles`, `EfsRead` | File System | |
| `realm-notice/1` | The Realm's own | In the Files namespace by history (section 8) |

## 2. Where a file idea limits Data or Graph today

| # | What | Verdict | Why, and how it changes |
|---|---|---|---|
| a | **One validator unit, named for Files, holds the Graph's laws too** (`efs/unit/files-final/2`, error `E_FILES_FINAL`) | **Rename now, split later if wanted** | The unit's name and the number of units are in no data id: they are in the index manifest only, so both change in place (map: "the laws"). Two units work today: the index calls every unit's final hook with the whole publication. A second unit costs every publication one more call carrying every effect (estimate 5,000 to 15,000 gas; not measured) whether or not it has anything to judge, for good. Recommended: one unit named for what it holds (`efs/unit/laws/1`), its code in two parts, graph and file system, so a split is a move of code. Renaming the error to match is an SDK change, not a chain change; do it with this release or never |
| b | **A named entry may point only at a created subject or a folder record** (codes 4 to 6) | **Leave, for good** | The idea of widening it is withdrawn: a file entry stays a file entry. Another app's thing gets a name through the Graph's mechanism: a statement under its own purpose word, whose role is the name. It is found by its tag or its typed reference (section 3) |
| c | **HEAD admits only file revisions** (code 8) | **Leave** | HEAD is the File System's word. Another app's "current version of my thing" is its own purpose word: admitted, unjudged, resolved by `LensReader.resolve` like any position. It gets no `head-authors` list |
| d | **Which purposes have all-authors lists by place: TAG, FOLDER and the mark only** | **Leave** | Section 3 |
| e | **Four Data Types carry a file word in their names** | **Keep (ruled by the integration owner, 2026-12-10)** | The serialized names `files-bytes/1`, `files-content/1`, `files-span/1`, `files-external/1` stay, and `efs/purpose/head/1` keeps its strict file meaning. Neutral names (byte body, content descriptor, span tree, external content descriptor) go in documents and library aliases only. No concrete harm found: nothing a user or a contract can do depends on the prefix |
| f | **The folder mark's purpose word** | **Ruled: `efs/purpose/child-mark/1`** (2026-12-10) | Not `subfolder` (a file word on a graph relation), not `child` (reads as creating parenthood), not `shown` (predicts the screen). One constant, `Purpose.CHILD_MARK` |
| g | **The index names the File System's purposes** (`FOLDER`, `HEAD`) beside the Graph's when it picks lists | **Leave** | Section 8 |
| h | **The work model's surcharge purpose is HEAD** | **Leave** | A manifest number, set per generation |
| i | **`LensReader.resolveRecord` checks that a HEAD's revision names its file** | **Leave; drop at the next reader** | Section 8 |
| j | **The gateway serves files only** and answers 501 for topic paths and for any other record | **Leave; its own piece of work** | File System, outside the execution set. Serving shared paths is already listed as work the root makes possible |
| k | **The root took no tag** (law 9) while every other place does | **Open with the integration owner** | No hazard found in the chain; the roll-up lists do not reach the root, so "at the root and below" must be refused by the readers or it would read as the whole Realm and return almost nothing |

**Shortcuts (v1's redirects): the Type exists, nothing uses it yet.** `directory-alias/1` is a genesis Type
(`abi.encode(target, kind)`), so a shortcut can be published today. It cannot be named: the law for a named entry
admits a created subject or a folder record as its target and refuses any other record (code 5), and
`FilesPageReader` documents its ALIAS row as "never produced in generation 1". Nothing follows one. Switching
shortcuts on later takes, in order: (1) a law set that admits a `directory-alias/1` record as a named entry's
target, in a new validator activated with a new index generation (it judges later statements only; no id moves);
(2) a new `FilesPageReader` that returns the ALIAS row and a read that follows exactly one hop, with the loop and
dangling cases as data (readers are replaceable deployments); (3) the gateway and `EfsRead` following the same one
hop; (4) the SDK twin. No Type is added and no stored data changes. About 8 of my hours.

**Row e, for the record: what a rename would have moved.** Six Type ids, not four: `files-root/1` and
`files-child/1` each pin the ids of the content and external Types in their rule's constructor, and the rule's
initcode hash is in the Type's descriptor (`FilesRootRule`, `FilesChildRule`). So the id of every chunk, descriptor
and file revision would move, and a Realm that exists could not follow (its root rule accepts only the old content
Types, for good). The names stay.

## 3. Three ways an app's data is found at a place by a reader who names no author

Through a lens everything is found: `LensReader.list` and `resolve` take any purpose word. The question is
discovery from everyone. Measured by `test/consumer/FoundByAnyone.t.sol` (twenty authors each put one thing at
`/games`; the write is the twentieth author's, the read one page of the twenty, both from cold accounts; prague,
with shanghai in brackets).

| | a. Typed reference | b. Tag at the place | c. A general all-authors list |
|---|---|---|---|
| Exists | Yes, from genesis, for any Type registered at any time (`reference-position`) | Yes (`place`, with roll-ups, counts and "not this") | No |
| What is listed | Every record of a known Type whose reference slot is the place | Every thing anyone tagged there, of any Type | Every statement anyone made at the place under any purpose word |
| A write | GAS_REFW (S_REFW): the record's own publication, nothing added for the list | GAS_TAGW (S_TAGW): one more statement per thing | GAS_LISTED (S_LISTED) for a first statement filed in the two lists against GAS_UNLISTED (S_UNLISTED) for one filed in neither; about 20,000 of the difference is the mark's laws, the rest the lists, on every first statement under every purpose, for good |
| A page of 20 | GAS_REFR (S_REFR) | GAS_TAGR (S_TAGR) | As b |
| Limits | The Type must be known. A reference is to a record: a place qualifies, a file (a subject), a home and the root do not. A record is shared by every author who publishes the same bytes, so "who stands behind it" is another read (`backlink`, or the author's own statement). The list holds admission numbers; the reader turns each into a record. No "not this": a record is withdrawn or it is there. No packaged reader for a Type other than topics | A tag needs a place that is a topic or a home. The thing's Type is a read per row | Adding it later is section 3.1 |

A fourth way exists and costs nothing more: **`backlink`** lists every author's BIND under (purpose, target), for
any purpose word, from genesis. An app that makes the thing the target of its statement has everyone's statements
about that thing. It holds yes statements only.

### 3.1 Adding a general list later

A list added later is built by walking the whole history, and the walk is nearly all of the cost: about 42,600 gas
a leaf of history on prague, whatever the list (479.32B over 11.26M leaves in the measured Realm of a million files,
[INDEX-BUILD.md](../INDEX-BUILD.md) section 6.2, of which the list's own entries are 34.5B). So for a Realm with H
leaves of history and S first statements under purposes that have no list today:

- kept from genesis: about 52,000 × S;
- added later: about 42,600 × H, plus 52,000 × S.

At the size of that Realm (H = 11.26M) with one app's 100,000 statements, that is 5.2B kept against about 485B
later. The ratio is not a constant: it is the Realm's whole history against one app's statements. Widening the two
lists that exist is worse than adding new ones: their recipe changes, so the posting store cannot be carried and
every list in it is built again ([INDEX-BUILD.md](../INDEX-BUILD.md) section 3.5).

### 3.2 Recommendation: which must exist from the first kept Realm

**a, b and `backlink`, which exist. Not c.** A general list makes every setting, label, same and broader statement
pay for two list entries nobody reads, and the app that wants to be found already has two ways that cost it one
record or one tag. The rule for an app: *publish a record of your own Type whose reference is the place, or tag
your thing there; make the thing the target where you want everyone's statements about it.* The one thing none of
the three gives is "every statement anyone made about a file or a home, under my word, with its not-this": a file
is no record, so it takes no typed reference. An app that needs it tags the file, or points its statement at it.

## 4. An app's own laws

- **Record laws: yes, today, by anyone.** An app registers its Types; each Type's rule (`IAcceptor`) runs at
  admission with the record's body, its typed references and the headers of the referenced records.
- **Statement laws for an app's own purpose word: no.** A law over statements (who may bind what to what) lives in
  a unit that the index generation pins, and only the Realm's controller activates a generation.
- **What that leaves an app.** Its statements under its own word are admitted unjudged. A statement is only ever
  its author's, at its author's own head, so a reader that asks named authors never meets a stranger's junk. Junk
  matters where everyone's statements are listed together, and an app's word has no such list (section 3). So the
  reader's check is one header read: the head's target is a record of the app's Type, and the Type's rule has
  already judged the record. The laws of tags, entries and marks exist because those words have all-authors lists
  to keep clean.
- **If it is wanted later**, in place, by the Realm's owner: a second unit, or one general law that reads a
  declared table ("a statement under word W must point at a record of Type T whose reference n is the subject").
  Either is a new generation (map: "the laws"). Not recommended for the first kept Realm: no app has asked, and a
  law can be added over a word that was unjudged (it judges from its activation on).

## 4a. Should a property stay unjudged by the chain?

A property is `BIND(PROPERTY, subject, key → value)`. Today no law reads it: any subject (the root included), any
key, a value that is a record, a file or an address.

**The case for one small law**, for example "a label's value is a `text/1` record": a display name is then always a
short, clean string, checked once at admission for every author, and no reader has to check it.

**Why it does not work as stated.** The chain cannot tell a label from any other property: the key is a hash
(`propertyKey("label:en")`), and a law that reads the role sees 32 opaque bytes. A law could only bite if label keys
were made recognisable (a marked bit in the role, or a purpose word of their own), and that is a permanent change
to how every key is derived, for the sake of one check.

**What a law would buy, and what already gives it.**

- Under authors a reader names, a statement is only ever that author's own. A wrong value is that author's mistake
  and harms nobody else. The reader's check is one header read (the value is a `text/1` record), and the library
  makes it: `EfsProperties.text` refuses any other Type with its own error.
- A law earns its cost where everyone's statements are listed together and junk from a stranger would show. A
  property has no such list today (section 3, and G1 below). If one is added for properties, the everyone view of
  display names needs the same one-read check per row that the named-author read makes, and the text rule has
  already refused control characters (all but tab), line breaks, the noncharacters and anything over 255 bytes in
  every `text/1` record. It admits direction controls and invisible characters (since 2026-12-10), so a reader that
  shows a display name escapes it and isolates its direction.
- A law binds every author and every app for the life of the Realm. Apps use properties for their own values
  (an address, a file, a record of their own Type). A law narrow enough to be safe says nothing about those; one
  wide enough to matter would refuse a use nobody has thought of yet.

**Recommendation: leave PROPERTY unjudged.** Keep the meaning with the reader and give the reader a library that
cannot get it wrong. A law can still be added later in place (a new generation's validator judges from its
activation on), so leaving it open now closes nothing. The reverse is not true: a law, once Realms have data under
it, cannot be loosened without older readers meeting values they were promised never to see.

## 5. What the File System has that an app cannot get

| Power | An app today | Verdict |
|---|---|---|
| Statement laws in the validator | No (section 4) | Deliberate. A law binds every author of the Realm |
| All-authors lists by place | For its tags and its typed references | Deliberate (section 3) |
| `head-authors`: everyone's versions of one thing | No. Its own version word has `backlink` by target only | Fine until an app needs "all versions by anyone"; then a new family in a fresh store |
| The gateway | No: 501 for its records | An app should be able to get this. A gateway is a contract anyone deploys; nothing stops an app's own |
| The HEAD word | No, by law 8 | Deliberate |
| Present on every EFS chain with the same ids | Its Types have the same ids wherever the same rule code is registered; nobody registers them for it | Deliberate: that guarantee is what the File System is |

## 6. What a contract can use today

"Contract" means a third party's contract calling EFS inside a transaction, with no off-chain help. Tests are in
`test/consumer/OnchainFiles.t.sol` unless named; gas is the whole call from another contract, every account cold,
prague (shanghai in brackets). `EfsRead` is the new read library (section 9).

| Core feature | A contract today | Gas | Vital or presentation |
|---|---|---|---|
| Save a file at a named shared place | Yes: `EfsFiles.createFile` + `EfsNative` (`test_a_contract_saves_a_file_and_another_contract_uses_its_value`) | GAS_SAVE (S_SAVE) | Vital |
| Save a new revision | Yes, same test. The writer reads its own two heads first (`EfsRead.own`) | GAS_REV (S_REV) | Vital |
| Save in its own folder | Yes, same test: its home needs no registration | GAS_HOME (S_HOME) | Vital |
| Resolve a name under a fixed list of authors and read the bytes | Yes: `EfsRead.read`, bytes or a named revert, same test | GAS_READ (S_READ) for 1 author and 32 bytes | Vital |
| Only the listed author is read | Yes (`test_an_author_outside_the_list_writing_the_same_name_changes_nothing`) | | Vital |
| Check a name exists | Yes: `EfsRead.exists` (`test_a_contract_makes_lists_renames_moves_and_removes`) | GAS_EXISTS (S_EXISTS) | Vital |
| List a folder page | Yes: `EfsRead.list`, same test | GAS_LIST (S_LIST) for 2 files | Vital |
| List a folder page inside a gas budget, where an author the caller does not control can write | Yes: `EfsRead.listWithin` (`test/consumer/ListWithin.t.sol`, issue 32). A page may have no row and still go on; only `done` ends the folder. `EfsRead.list` keeps no gas back and can run out on such a folder | about 757,000 for an entry behind a hidden name with 64 authors listed, about 83,000 with 2 (Prague schedule, every account cold, one run) | Vital |
| Make a folder | Yes: `EfsFiles.createFolder`, same test | GAS_MKDIR (S_MKDIR) | Vital |
| Rename, move | Yes: `EfsFiles.move`, same test | GAS_RENAME (S_RENAME), GAS_MOVE (S_MOVE) | Vital |
| Remove | Yes: `EfsFiles.remove`, same test | GAS_REMOVE (S_REMOVE) | Vital |
| Make a shared place and show it | Yes: `EfsTopics.registerChild` + `mark` (`test_a_contract_makes_a_shared_place_and_lists_the_places_shown`) | GAS_MKPLACE (S_MKPLACE) | Vital |
| List the sub-folders of a shared place | Yes after this release: `EfsRead.children` lists the marks of named authors, and the chain admits only a mark of the place's own child. A Realm upgraded from an earlier release may hold older marks; a reader that must be sure checks each child's parent word (two reads a row) | GAS_PLACES (S_PLACES) for 1 mark | Vital |
| Tag a thing; "is X tagged T by any of these authors" | Yes: `EfsTopics.tag`, `EfsRead.taggedByAny` and `tagged` (`test_is_a_thing_tagged_by_any_of_these_authors`) | write GAS_TAG (S_TAG); read GAS_TAG1 (S_TAG1) for 1 author, GAS_TAG2 (S_TAG2) for 2 | Vital |
| Read one setting at one place | Yes: `LensReader.resolve` at (PROPERTY, place, key); no library call yet (`test/readers/LensReader.t.sol`) | Not measured for a contract | Vital |
| Settings nearest-first (walk up the path until one is set) | TypeScript only. A contract can do it: one `resolve` per level, the parent read from the topic record's first word. It must bound the levels itself: a path has no depth limit | | Useful, not vital: a contract should name the place it trusts. A bounded helper is 2 to 3 hours |
| "Same as" merging of tag lists | TypeScript only. The statements are readable on chain (a list under SAME at the topic); the merge is unbounded hops with cycles | | Presentation: search quality. A contract names its topics |
| The everyone view (what anyone put at a place) | The list is on chain and a contract can call it (`TopicEveryoneReader.everyone`, `test/readers/TopicEveryone.t.sol`, `FolderMarks.t.sol`). Choosing among everyone's entries (newest file wins) is TypeScript only | GAS_TAGR (S_TAGR) a page of 20 | Presentation: discovery. A contract must not take a value from authors it did not name |
| Read a large file (chunks) | Not from the library: `EfsRead.read` reverts `E_EFS_NOT_INLINE`. The gateway's content server reads a chunk by offset on chain | | Vital for the guarantee; 2 to 3 hours for `EfsRead` |
| Read a file kept outside the chain | Never the bytes. Its hash, length and location are on chain | | By nature |

So of the four the owner listed as TypeScript only, two are (nearest-first, same-as merging), and two are not after
this release (sub-folder listing, the everyone list).

**Where a contract works around a reader shaped for off-chain callers** (each is wrapped by `EfsRead`, and each is
a finding):

1. **Statuses instead of answers.** Every reader returns a status the caller must interpret, and three of them
   (UNKNOWN, UNSUPPORTED, LIMIT_EXCEEDED) are "I cannot tell". A contract that reads `status != PRESENT` as "no"
   takes a refusal for an absence. `EfsRead` returns the answer or reverts with a named error.
2. **The basis.** Every read takes an expected basis; a contract passes all zeros. It costs calldata only.
3. **Listing fields nobody on chain uses.** A directory page returns fourteen fields (pins, counts, frontiers); a
   contract needs the rows, whether there is more, and whether the index vouches.
4. **`gasReserve`.** A page stops early when gas runs low and says so; a contract bounds rows and passes 0.
5. **A write must expect the head's revision.** `EfsFiles.createFile` and `createFolder` write 0, so saving a name
   the author removed before is refused (`E_CAS`) unless the caller patches the last action. Every writer needs
   "my own statement here" first; there was no call for it (`EfsRead.own` is one hot read).
6. **`reference-position` returns admission numbers**, so a list of records by reference is a second read per
   row. Only the topic reader wraps it.
7. **A contract cannot write from its constructor** (the ledger refuses a caller with no code,
   `E_NATIVE_AMBIGUOUS`): its first file is written by a later call.
8. **Type ids and reader addresses are the caller's to carry.** Nothing on chain hands a contract "the Files
   Types and readers of this Realm" in one read (section 7b).

## 7. The guarantee: "every full EFS deployment includes the File System at a stated version"

What it takes, in my hours:

| Piece | What | Hours |
|---|---|---|
| a. The written minimum | Which operations (section 6's vital rows), what each costs at most, and what "bounded" means: a contract states the most bytes, rows or levels it will pay for, and a read past the bound reverts with its own error; a file kept in chunks is read a chunk at a time; a file kept outside the chain is named by hash and never read | 2 to 3 |
| b. One on-chain read | A stateless contract, the same on every chain, with `fileSystem(ledger) → version` (0 for none). It reads the live index's manifest and checks the unit's identity, the lists a folder read needs, and that the file Types are registered under the release's rule code. It also returns the Type ids. Readers are outside the execution set and replaceable, so it does not vouch for a reader: a contract pins the readers it was built with, or takes them from the Realm's directory and checks their code | 4 to 6 |
| c. The Solidity library | `EfsRead`, beside `EfsFiles`, `EfsTopics` and `EfsNative`. Built here: a name, a file's bytes, a folder page, the places shown, a tag, an author's own statement. Left: chunked content, one setting and nearest-first, the everyone list, "does this Realm provide version N" over b | built; 4 to 6 for the rest |

## 8. Every place outside the File System that names a file word

"Data and Graph never need to know what a file is." Checked across `src/`:

| Place | What it names | Fine, or a leak |
|---|---|---|
| Kernel (`src/core/`) | Nothing: no purpose, no Type, no Files constant | Fine |
| `RealmIndex` (`_authorsList`, `_firstStatementLists`) | FOLDER and HEAD beside TAG and the mark, in the code that picks a statement's lists | **Fine as a part that serves both.** The index is one generation that keeps the Graph's lists and the File System's. The table of which word gets which list is code, so another word gets a list only by a new generation. A generation is replaceable |
| `IndexReads`, `Keys` | The family `head-authors` | Fine: a File System list |
| `IndexProfiles.requireTopicUnit` | The unit's topic Type getters | Fine: Graph |
| `LensReader.resolveRecord` | `Purpose.HEAD`: a record read through HEAD must name the subject in its first or second word | **A small leak.** A Graph reader knows a file word. The file reader makes the full check, and `EfsRead` reads files through it. Drop the branch when `LensReader` is next replaced (1 hour; readers are deployed again, nothing in a Realm moves) |
| `TopicEveryoneReader` | Accepts TAG, FOLDER and the mark, the words that have the lists | **A small leak**, of the index's table into a reader. Leave: it must match the generation it reads |
| The validator unit | One unit, named for Files, with the Graph's laws inside | **A leak in name and packaging** (section 2, row a) |
| `RealmController` | `Purpose.HEAD` for the position of the Realm's notice canary; `realm-notice/1` is in the Files namespace | **A small leak**: the Realm's own notice is written with a file word. Harmless, and its id would move if renamed. Leave unless names are reopened wholesale |
| `Actions.sol`, library `Purpose` | Every word in one list | Fine: source arrangement, no id |
| Gateway and content server | Wholly Files | Fine: File System parts |
| `EfsTopics` | Comments cite the unit's law numbers | Fine |

## 9. The on-chain SDK, and contracts as authors

**The library lives in `src/lib/`, versioned with the release** (the integration owner's ruling). `EfsRead` is
internal functions only, no storage, importing only `src/interfaces/` and `Keys`, like its three siblings. Its
errors are file-level, so they join `release/errors.json` when the release is regenerated.

**A contract author is a different principal in every Realm.** Trouble the docs did not already warn of (the
library's header now does):

1. **A list of authors is built on the Realm being read.** The same contract address is a different author on
   another Realm, on another chain, and after a Realm is reset. A list copied across reads nothing and says only
   "no entry". Key accounts are the same author everywhere, so a mixed list half works.
2. **It is built after the contract has code.** Computed for an address with no code yet (a planned CREATE2
   address, or inside the constructor), `principalOf` gives the key principal of that address, which nobody can
   write as. Again: "no entry", no error.
3. **A reset strands every reader contract that holds a list in immutables.** Each must be deployed again or be
   built so its list can be set by its owner.
4. **A contract's home is not its principal.** For a key account the two are the same word; for a contract the
   home is its padded address (the same everywhere) and the author is Realm-qualified. Reading "the contract's
   home" needs both.
5. **A link that names a contract author is good on one Realm only**; one that names a key author is good on all.

None of these breaks a law. All five are the same shape: a wrong list reads as an empty folder. A helper that
refuses a principal with no publication on this Realm would turn the first three into an error; it costs one read
per author and is not built.

## 9a. Properties from a contract

A property is `BIND(PROPERTY, subject, key → value)`. A display name is the property whose key is the label key
and whose value is a `text/1` record. What a contract can ask today, all from lists kept since admission 1:

| Question | How | Kept list | Reader |
| --- | --- | --- | --- |
| One property, under authors I name | `LensReader.resolve(authors, (PROPERTY, subject, key))` | none needed: the authors' heads | yes |
| A subject's keys, set by an author I name | `LensReader.list([author], PROPERTY, subject, …)`; each row's position cell gives the key | `scope` + `live-scope` | yes (generic) |
| Every subject where author A set key K | the list `role-scope(A, PROPERTY, K)` | `role-scope` | raw index read |
| Every subject whose value is V, by anyone | the list `backlink(PROPERTY, V)`, with a live count | `backlink` | raw index read |
| A subject's keys, set by **anyone** | not kept | — | — |
| **Everyone** who set key K on a subject | not kept | — | — |

The last two are the all-authors lists by place and by position. The index keeps them for TAG, FOLDER and the
folder mark, and for HEAD by position. For PROPERTY they would be the same two lists at the price in section 3
(about 60,000 gas more per first statement on prague, measured as a folder mark against a setting). They can be
added later by a new index generation that builds them from history (section 3.1), so nothing here is lost by
waiting; the price of waiting is the build walk over the history written meanwhile.

## 9b. The ten genesis questions (G1 to G10)

For each: **built** (works now, with its test), **reserved** (a place is kept, and how it is added later), or
**decide now** (cannot be added later without regenerating, backfilling or losing something).

**G1. All-authors lists beyond tags, entries and file versions: reserved, priced.** The integration owner's reading
of the fold is right with one update: the folder mark is now filed in `place` and `position-authors` beside TAG and
FOLDER (`RealmIndex._firstStatementLists`, `_authorsList`; `test/readers/FolderMarks.t.sol`,
`test_everyones_marks_at_a_place`). For PROPERTY, SAME, BROADER and an app's own word the two lists are not kept;
the list by target (`backlink`) is kept for every purpose and every target kind from admission 1. Adding the two
lists later is a new index generation with another recipe and a fresh posting store built from history: possible
at any time before a freeze, at a cost that grows with history (section 3.1). The prices for (a) PROPERTY, (b)
SAME and BROADER, (c) every purpose are in `docs/design/all-authors-prices.md` (figures follow from the prices
run).

**G2. Lists as the curator's statements: figures follow** (one test for the three reads, from the prices run).

**G3. Expiry on a statement: reserved, with two limits to accept.** Every head has a 32-bit `notAfter` field that
nothing writes (`LedgerStorage.HeadRow`). Turning it on is a new writing delegate and ingress by activation (the
strength word's free upper bits can carry it, so no action encoding changes) and new readers. Two things it can
never give without a layout change: the history of an expiry per step (the admission row has no spare bits), and
live counts that follow an expiry (a count moves only when a statement is admitted, and time passing admits
nothing). One reader, `LensReader`, already treats a nonzero `notAfter` as a corrupt head and answers UNKNOWN; the
Files and topic readers do not look at it. So all readers are replaced together when it is turned on. Today an app
that needs expiry puts the date in its record or in a property and its reader checks it.

**G4. Acceptance rules that change state: reserved.** A Type's rule is called read-only and only when a record is
published or reused (`LedgerIngress._accept`, STATICCALL; `test/unit/ingress/Acceptors.t.sol`). A descriptor byte
(`ruleMode` 2) and a capability bit (4) are reserved for rules that may write, and both are refused today. Adding
them is a new registry codec and ingress by activation; a writing rule is a new Type with a new id, so nothing
existing moves. What works today: the app's own contract checks, takes payment and then writes as itself, and its
Type's rule admits only that contract as author (`examples/NativeApp.sol`, `examples/Reviews.sol`). The limit that
stays: no app rule judges a statement (section 4).

**G5. Authorship: built for keys, contracts and delegated accounts; the rest reserved.** A key is the same author on
every Realm; a contract is an author of one Realm; an account with EIP-7702 code writes as its key
(`test/consumer/Attribution.t.sol`). The signed lane (a typed signature anyone may submit) is built and tested
and is **off** in the deploy plan, waiting on the session-key question. Reserved and refused today, each a
capability bit plus a new ingress by activation, none changing an existing id: ERC-1271 wallets signing, passkeys
(P-256), consent routed through another contract, and key history (the signed intent already carries
`authorityId` and `authEpoch`, refused when nonzero). A session key today lives inside a delegated account's or a
wallet contract's own code, and the chain does not record which key acted.

**G6. Cross-chain copy that keeps the author: reserved, and one thing to decide now.** The import entry point is a
stub behind a capability bit. Record ids and key authors are the same on every chain, so they carry; a contract
author does not (its id names its Realm). The decision: **only a publication made on the signed lane keeps a proof
of its author in state.** An ordinary transaction (the native lane, which every contract write and every plain
wallet write uses) stores no signature. Such history can later be copied with its author only by proving the
source chain's state to the destination (a bridge or light client), never by a signature that stands on its own.
That is true from the first write and cannot be repaired afterwards. So if copies that prove their author by
signature matter, two things must be true before real content is written: the signed lane is on, and the SDK
writes travelling content through it. Turning the lane on has one known blocker (`tools/RELEASE.md` K-1: a Realm
with the signed lane cannot be frozen with the canary the design names) and the open session-key question.
*Recommendation: keep it off for Testnet 5; rule on it before the first Realm meant to last.*

**G7. Coverage of the kept lists.**
- Backlinks to an address or a file subject: **built** (`test/integration/AddressTargets.t.sol`,
  `test/integration/FilesRecipes.t.sol`). An address key is the plain address, which equals a key author's id and
  not a contract author's.
- Hash to file: **the lookup is half built; nothing about it must be decided at genesis.** What a revision names
  is already checked: `FilesRootRule` and `FilesChildRule` refuse a revision whose descriptor is not an admitted
  `files-content/1` or `files-external/1` record (code 7; one hot read), so a missing or wrong descriptor cannot
  be saved. What is missing is discovery only: from a sha-256 the `digest` list finds every descriptor that claims
  those bytes, and no list goes from a descriptor to the revisions that use it. Two shapes, priced, neither chosen:
  - **(a) The descriptor as a typed leading reference.** The list `reference-position` (kind 11) then holds it
    from admission 1 with no new index code. But a Type's number of references is fixed in its descriptor, and an
    inline revision has no descriptor. So this needs two more revision Types (a root and a child "with content",
    references `[descriptor]` and `[parent, descriptor]`, one slot typed ANY and the rule accepting either
    descriptor Type from the reference header, which also saves today's hot read), the HEAD law and the child rule
    accepting four revision Types with the file word at two offsets, four layouts in the page reader, the content
    reader, the gateway and the SDK. About 12 of my hours and a like amount in the SDK, before the regeneration.
    A content save pays one list entry more: 30,000 to 45,000 gas on prague, 1 to 2% of a save (an estimate
    from G1's measured 55,000 to 67,000 for two list entries; this list was not measured); inline saves pay
    nothing. The four layouts stay for good.
  - **(b) A Files list of its own, in a later index generation.** A family keyed by descriptor, filed when a
    content-form revision is first admitted (the fold reads the revision's form and descriptor words from the
    ledger, as the tag fold already reads a topic's parent), a reader over it, and a build from history, which
    covers every revision back to admission 1. No Type id changes and nothing in the SDK's write path. About 6 of
    my hours, at any time after genesis; the same list entry per content save from the generation that turns it
    on, nothing before.
  - **Coverage, either way:** hash, to the descriptors that claim it, to the revisions that use each, to the file
    each revision names: many to many at every step. Bytes stored inline have no descriptor and are not found. An
    external file's declared hash is its author's claim and no proof of the bytes at the location.
  - *My lean: (b), later. It loses nothing by waiting, because the index is rebuilt from history, and (a) adds two
    permanent Types to save a build.*
- Everything an author stated: **built** on the ledger itself, one read per publication (`nonceOf`, then
  `publication(author, n)`). No test pages a whole history that way yet; one is owed.

**G8. Storage locations as statements: built as data, no reader yet.** A descriptor holds one location. More
locations need no Type change: anyone publishes another `files-external/1` with the same sha-256 and the `digest`
list groups them, by anyone, from admission 1; or a statement under a purpose word points a location at the
content and the list by target collects them. A reader for either can ship at any time.

**G9. Names: built; what is permanent once a Realm is kept.** The word rule and the file-name rule are constants of
their Types' code. A refusal can be loosened only by a new Type, and a refusal added later does not remove names
already admitted. Settled on 2026-12-10: the chain admits code points Unicode has not assigned yet (James), and a
word must be its own NFC (section 9c; to be confirmed in his walkthrough). Still open: the file-name refused list
owed by the owner. No list of reserved top-level names exists; room is kept structurally (`~` can never be in a
word, the gateway keeps every first segment that starts with `~` for the system, file names refuse the `~efs`
prefix, and a word shaped like an address is refused).

**G10. Replaceable in place: built.** Every reader, the gateway and the content server are plain deployments that
hold only addresses and Type ids; a new one is deployed and listed, and nothing on the Realm changes
(`docs/design/upgrade-map.md`). Old links name the old gateway and keep its behaviour. What they all rely on and
what therefore cannot change on a Realm: the key derivations, family ids and kinds, the layout id, the kernel's
hot reads, the meaning of a head and an admission row, the purpose words, and the body shapes of the release
Types.

**Corrections to the matrix (sections 3 and 4).**
1. Folder marks are in the two all-authors lists now (above).
2. `by-type` and `by-author` file every publication of a record, repeats included, and lose a live entry on a
   withdrawal; only `unique-by-type`, `reference-position` and `digest` are limited to fresh records. The section
   leaves out `digest`, `by-record`, `unique-by-type` and the ledger's own per-author publication index.
3. "By anyone works for anything that points at a known target" is right and wider than the examples: it covers a
   property's value, same-as and broader, and a mark's child.
4. The everyone view is TAG, FOLDER and the folder mark, and the code checks no kind of place: a FOLDER list at a
   directory record is a real list too.
5. Two count reads answered a confident zero for purposes whose lists are never filed (`placeCount`,
   `authorCount`). Fixed on the branch: they refuse those purposes, and `authorCount` answers a file's HEAD
   position from its own list (`test_counts_refuse_a_purpose_whose_list_is_not_kept`).

## 9c. Are names checked on chain?

Yes. The chain never trusts the client for a name. A file name is checked by `files-name/3` and a place's word by
`topic-word/1`, in the kernel's path, for every writer.

The Unicode tables are the chain's own check, not a client aid. The chain does not fold a word; it refuses one
that is not already folded, so the SDK's fold is a convenience and never a trust point. Two checks do it. A table
of refused code points, generated from the Unicode data files, holds every character the fold would have changed
(capitals of every script, width and compatibility forms and the like) together with controls, invisible
characters, direction overrides, punctuation and symbols: a client that skips the fold and sends `Tesla` or a
full-width `ｔesla` is refused, character by character. And the word must be its own composed normal form (NFC):
`é` typed as `e` followed by a combining accent is refused with its own code (14), and the one precomposed `é` is
the spelling. The second check is exact: it gives Unicode's answer on every string of Unicode's own conformance
file that a word can contain (30,785 strings), and on 58 named cases and 3,000 random words beside them (33,813
words, 0 wrong, the contract and its JS twin both). The expected answers are Unicode's, never the contract's or the
twin's: the generator stops when the twin differs on one word.

One class of characters has no rule beyond being admitted. The table leaves out 93 punctuation marks and symbols
that some language writes inside words (the Catalan middle dot is one). The chain admits them anywhere, the SDK
writes them, and every reader shows the word as written; no rule about their neighbours is built anywhere. So a
word of middle dots is a word, and look-alikes are left to how a reader displays them (docs/DESIGN.md §12.5;
question 59 of docs/QUESTIONS-FOR-JAMES.md).

What it costs. The rule's contract is 22,747 bytes of the 24,576 allowed, the same on both targets (the tables are
constants in its code, so they are part of the Type's identity and cannot be changed under it). A word is checked
once, when it is registered. Whole registrations, each a transaction of its own
(`test/consumer/WordPrices.t.sol`), before the check and with it:

| Word | prague before | prague with | shanghai before | shanghai with |
|---|---|---|---|---|
| `tesla` | 566,628 | 566,373 | 595,620 | 595,353 |
| 255 bytes of ASCII | 760,610 | 760,355 | 790,470 | 790,203 |
| `москва` | 574,015 | 583,998 | 603,007 | 612,978 |
| `café` | 567,713 | 580,479 | 596,705 | 609,459 |
| `日本語` | 570,278 | 580,047 | 599,270 | 609,027 |
| 85 Hangul syllables (255 bytes) | 848,675 | 871,966 | 878,535 | 901,814 |
| 85 Chinese characters (255 bytes) | 848,713 | 871,790 | 878,573 | 901,638 |
| a letter and 126 combining marks (255 bytes) | 897,974 | 1,596,398 | 927,834 | 1,626,246 |
| U+16127 sixty-three times and `aaa` (255 bytes) | not measured | 3,219,572 | not measured | not measured |
| the dearest word found (255 bytes) | not measured | 3,267,813 | not measured | not measured |

A word of ASCII alone pays nothing (it measures 255 gas less on prague, 267 on shanghai). An ordinary word outside
ASCII pays about 10,000 to 13,000 more, and a full-length one about 23,000.

A word built to be dear pays far more. A letter under 126 combining marks pays about 700,000 more: one check of the
whole word. A word in which every character starts a check of its own pays about 2.5 million more than 255 bytes
of ASCII: the dearest found is U+0626, then 62 copies of U+16127 (a Gurung Khema vowel sign, one of twelve
characters that are starters and can also join the character before them), then the joiner U+200C and U+076B.
It was found by
search over about 187,000 admitted words, and it is not proved that no admitted word costs more. The check alone
uses 2,579,861 gas on it, and `test/profiles/TopicNfcVectors.t.sol` fails if the check ever uses more than 2,630,000
on an admitted 255-byte word of the dear shapes. No one writes such a word by accident, and it fits one transaction
five times over. The last two rows were measured on prague only, after the check existed; the earlier rule was
not run on them.

One thing follows for the planner. The gas model prices a new word as a constant plus the cost of storing its
bytes (`publishNew["topic-word/1"]`, fitted on ASCII words of 12 and 40 bytes), with nothing for what the check
does outside ASCII. For a short ordinary word that is about 14,000 gas short, for 255 bytes of Chinese about
140,000, and for the dearest word 2.5 million. The estimate made on the exact call before sending catches it, so
nothing is lost, but a publication of six such words is planned as one transaction and cannot be sent as one.

What "exact for Unicode 18.0" leaves open, with an example from history. A code point Unicode 18.0 does not assign
is admitted and treated for ever as a plain letter: never a capital, never part of a composed form. Unicode keeps
assigning. Version 16.0 (2024) added the Garay script with capitals (U+10D50 GARAY CAPITAL LETTER A, folded to
U+10D70) and the Kirat Rai script with a composed vowel (U+16D68 is U+16D67 twice, and NFC composes the pair). A
chain whose tables were pinned one version earlier would admit a Garay word in capitals beside the same word in
small letters, and both spellings of the Kirat Rai vowel, as different words, while every newer library calls each
pair one word. The same will be true of this chain for scripts added after 18.0. What holds it together is the
writer's fold, from the same pinned data, and the fact that the chain's answer for an existing word never changes.
The other choice, refusing unassigned code points, would shut every later script out of names for good; James
ruled against it.

File names are different by ruling: they are byte-exact (case matters, as on a real file system), and the chain
refuses controls, line breaks, the 12 URI and delimiter characters, noncharacters and the names `.` and `..`, but
does not fold.
Invisible characters and direction controls are admitted in a name since 2026-12-10 (a reader escapes and isolates
them).

## 10. Sizes, in my hours

| Piece | Hours |
|---|---|
| One unit renamed for what it holds, error renamed, tests and tools | 1 to 2 |
| Two units instead (split the contract, the plan, the floor and final reserve remeasured) | 4 to 6 |
| Rename the four content Types (this repo only) | 3 to 4 |
| The rest of `EfsRead` (chunks, settings, the everyone list) | 4 to 6 |
| The version read (section 7b) | 4 to 6 |
| The written minimum (section 7a) | 2 to 3 |
| The review cases of the experiment (an app's own Type and word, two questions, gas of each) | 3 to 4 |
