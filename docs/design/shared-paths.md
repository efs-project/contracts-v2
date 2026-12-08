# Shared paths: the chain side (design note, 2026-12-08)

Status: a design note with options. Nothing is built. Written against `main` at 2a89a4d, for the integration owner to
turn into an options paper for James. The SDK's side is sdk-v2 `docs/design/shared-paths.md` (f2ac892); section 13
answers its seven chain points one by one.

Sources for James's direction, read in the planning vault: `Designs/efsv2/owner-rulings.md` at 3b2daca ("Folders
belong to no one; one view model; build it right before Sepolia") and at fc29c6a ("Answers on the shared-paths
model").

Scope: `main` only. Nothing of v2 is deployed from `main`, so every change here is a change to the first release
itself, not an upgrade. The Shanghai edition follows later (section 14).

## In plain words

- **Most of this is already built.** The chain has two kinds of place today. Topics (`/cars/tesla`) are shared and
  owned by nobody. Folders are records that one person creates. James's model is the first kind, for everything.
- **A named file can sit directly under a shared path with one small change.** `/humanode/test.txt` is one position on
  the chain: (the path `/humanode`, the name `test.txt`). Each person's file there is their own entry at that
  position. The lists and the readers already work at any place. Only one rule of the validator stands in the way: it
  accepts a named entry under a created folder or an address, and not under a path.
- **A folder becomes a path.** Its id comes from its words, so nobody owns it and two people who write to
  `/humanode/projects/` write to the same place. Created folders (the records with a creator) go away.
- **A tag stays nameless** (ruled). A tag and a named file are two shapes of one act, "attach this to this place".
  They are keyed differently, and each key answers one question in one read: "is this thing here?" and "what is at
  this name here?".
- **The name lives on the attachment.** That is the only option under which `/humanode/test.txt` is one lookup. A file
  may also carry a name of its own, for views of a nameless tag.
- **The lens decides everything a reader sees**, as today: which file is at a name, which sub-folders show, which view
  config applies. "Everyone" is one more tier below the lens.
- **No kernel change in any option.** The ledger, the Type registry, the stores, files, versions, tags and numbers
  stay as they are. What moves: the validator, the list of Types, the index's walk up a path, the readers' rules, the
  gateway and the seed.
- **Three things a reader of this model should know.** A shared folder cannot be renamed or moved (ruled: it gets an
  alias). A folder's name is a tag word, so lower case with no spaces; a pretty name is a label. And under an address,
  sub-folders need one new record Type (section 6).

Recommendations, one line each (the forks are sections 3 to 10):

| Fork | Recommendation |
|---|---|
| A. What a folder is | A path. It shows in its parent through an entry someone made, read through the lens. |
| B. Where a file's name lives | On the attachment. The file's own name is an optional extra, for nameless tags. |
| C. One segment, two meanings | A trailing `/` means a folder. Otherwise the name is tried first, then the sub-folder. |
| D. Addresses | An address is the top of its own tree. One new record Type makes `/0x…/notes/` a path. |
| E. Created folders | Remove them and their alias Type. |
| F. "This place and below" for files | Keep the two roll-up lists for named files too, from the start. |
| G. The top of the tree | One fixed root place that holds only sub-folders. |
| H. View config, poll, community | A property at the path, key `efs/view`. The community is a second property, `efs/community`. No chain change. |

## 1. What is built today

Two place models sit side by side in the Files profile.

| | The owned one | The shared one |
|---|---|---|
| The place | A folder record `files-directory/1` = (creator, salt). Only its creator can publish it. Or an address (a "home"). | A topic: a word page `topic-word/1`, or a path record `topic/1` = (parent, last word's page). Its id is a hash of the words. |
| An attachment | A named entry: position (FOLDER, place, hash of the name), pointing at a file or at a folder record. | A tag: position (TAG, place, the thing), pointing at the thing, with a number. |
| Keyed by | The name. One thing per name per author. | The thing. One statement per thing per author. |
| Sub-places | A folder record entered under a name. | Child paths. Anyone can register one. |
| Rules | `files-name/3`: byte-exact, case-sensitive. | Words: lower case, digits, `-` `_` `.`, folded. |

What the lists already do for a named entry, at any place id: every author's own list at the place; one all-authors
list of the place's entries; one all-authors list per (place, name) with an exact count of who says yes now; and a
list per file of where it is entered. `FilesPageReader` pages the names at a place under a lens;
`TopicEveryoneReader.everyone` reads the all-authors list for named entries; `TopicLookupReader.byName` lists
everyone's entry at one name. None of them asks what Type the place is.

So the only thing that refuses `/humanode/test.txt` today is the validator's law 2 (`FilesFinalValidator`, refusal
code 2): the parent of a named entry must be a folder record or an address.

## 2. What does not change

- The kernel: `LedgerCore`, `LedgerIngress`, `LedgerApply`, `LedgerControl`, the Type registry, the two stores, the
  storage layout.
- Files: a file's permanent id, its versions, HEAD, external locations, Swarm, content reads.
- Tags: topics, word rules, numbers, "not this", the tag lists and roll-ups, labels, `same`, `broader`, `property`.
- The lens law: an earlier lens author beats a later one, and an earlier author's "not this" stops the search.
- The name rule `files-name/3` and the word rule.

## 3. Fork A: what a folder is

James: "Folders are just some kind of typed thing made from a tag or our type system... not sure, need info on this
and options. But users can share folders too."

| | A1. Just a path | A2. A path, plus an entry in its parent (recommended) | A3. A typed item with its own id, entered under a name |
|---|---|---|---|
| What it is | `/humanode/projects/` is the path record. Creating it is registering it. | The same path. "Create folder" also makes one entry at the parent, by the person who made it. | A record (creator, salt), as today, entered at a path under a name. |
| Do two people's contents merge | Yes. One place. | Yes. One place. | No. Alice's `projects` and Bob's are two objects. The lens shows one of them, and sharing stops at the first such folder. |
| Empty folders | Exist as soon as registered, for everybody, for ever. | Show for the readers whose lens holds the person who entered it, and in "everyone". | Exist as objects. |
| Who decides which sub-folders show | Nobody. The raw list of children holds every path anyone ever registered. It cannot be filtered by the lens, and nothing in it can be hidden. | The lens, with the same rules as files: an earlier author wins, and "hide" works. | The lens. |
| A folder's own config | A property at the path, per author, read through the lens. | The same. | A property at the object, or fields in its record. |
| Filter by type | By what a row points at: a sub-folder or a file, known from the row itself. A file's media type from its version. | The same. | The same, and the folder's own Type could say "album" or "project". |
| Rename, move | No (ruled). An alias. | No (ruled). An alias. | Yes, by its owner. |
| Name | A tag word: lower case, no spaces. A label gives the pretty name. | The same. | Any file name, capitals and spaces included. |
| Chain work | None beyond section 1. | One validator law. | Only the law of section 1: it is today's model, with a path as the parent. |

**Recommendation: A2.** A1 alone is not safe: anyone can register `/humanode/<anything>` a thousand times, and every
reader would see a thousand sub-folders with no way to hide one. A3 is the model James set aside: a folder that
belongs to its creator, where two people's contents never merge.

How A2 is stored. Two ways, and both work with the lists as built:

- **A2-name (recommended): the sub-folder is a named entry.** Position (FOLDER, the parent path, hash of the word),
  pointing at the child path record. The validator checks that the record really is that child: its parent is this
  place and its last word is this name, byte for byte. So a row called `projects` can only ever lead to
  `/…/projects/`. One page then lists files and sub-folders together, `FilesPageReader` serves it unchanged, each row
  already says whether it is a file or a sub-folder (its target kind), and hide, everyone and "who entered it" work
  the same for both.
- **A2-tag: the sub-folder is tagged into its parent.** This needs no chain change at all (the tag design already says
  "curating a topic's children uses TAG itself"). The price: a folder view is always two lists merged, and telling a
  sub-folder from any other tagged record costs one read per row.

A typed folder ("this path is an album") is a property at the path, per author. It needs no chain change and can come
when a view wants it.

## 4. Fork B: where a file's name lives

Ruled: a normal tag has no name. "This image is tagged 'clouds'" is valid. Open: how file names work. James's
instinct: "This file is tagged 'humanode' and also tagged via a name tag with value 'test.txt'".

The three options, and what the chain has to key on to open `/humanode/test.txt`:

| | (a) The name is on the attachment | (b) The name is a statement on the file | (c) Both: the file has its own name, an attachment may carry another |
|---|---|---|---|
| The statements | One: (FOLDER, `/humanode`, hash of `test.txt`) → the file. | Two: (TAG, `/humanode`, the file), and a name statement on the file. | (a)'s where an attachment has a name; (b)'s name statement as the file's own name. |
| The key for `/humanode/test.txt` | That one position. One read over the whole lens. Exact and bounded. | There is none. The place is in one statement and the name in the other. | (a)'s key for a named attachment. No key for a file that is only tagged. |
| How a lookup runs | Read the position for each lens author, in order. | A join: list what each lens author calls `test.txt` (their list of files with that name), then check each for a tag at `/humanode`. Short for a rare name. Without bound for `README.md` or `index.html`. | As (a), or as (b) for tag-only files. |
| One name everywhere | No. Each attachment has its own name. A second place means a second entry. | Yes. | The own name is the default; an attachment may differ. |
| Rename | One statement, at that place only. | One statement, everywhere at once. | Either. |
| Everyone's versions at a name | A list that exists today (per place and name, with an exact yes-count). | Not available: it would be the same join, across all authors. | As (a). |
| The gateway (`web3://…/humanode/test.txt`) | One bounded read on the chain. | Cannot promise an answer inside a gas limit. | As (a). |
| Chain work | The one validator law of section 1. | A new purpose and its laws, and still no (place, name) key. | (a), plus a property key for the own name: no chain change. |

Why (b) cannot be given a (place, name) key. The index writes a list entry once, at an author's first statement at a
position, and never rewrites it. A key over two separate statements would have to be rewritten whenever either one
changes: a rename would touch every place the file is tagged. That is work without bound inside one transaction, so
the index does not do it.

**Recommendation: (a), with the own name of (c) as an optional extra.**

- A path with a name in it always resolves through a named attachment. That keeps every path one lookup.
- James's sentence still describes it. "Tagged 'humanode', with the name 'test.txt'" is one statement here and not
  two. A nameless tag is the same act with no name.
- **The file's own name** is a property on the file: position (PROPERTY, the file, key `efs/name`) → a `files-name/3`
  record, one per author. It exists for views of a nameless tag and for a download's file name. It costs one more
  statement, so the writer adds it only when it is needed: when a file is uploaded with a tag and no named attachment
  anywhere. For every other file the reader derives the name from the file's named attachments (the list "where this
  file is entered" exists today), the tagger's own first, then the creator's.

**A nameless tag as a folder.** The view of `/clouds` lists the things tagged there. Each row shows the file's own
name, found as above, or no name. A row links to the file by its id (`~efs/o/<id>`), not by a path, because no name is
attached at `/clouds`. Someone who wants `/clouds/sunset.jpg` to open makes a named attachment there. That is one
statement, and anyone may make it.

**When two authors disagree.**

- The same name, two files (Alice's and Bob's `test.txt` at `/humanode`): the lens decides. The first lens author with
  an entry at that name wins, and an earlier author's "not this" hides the name. Everyone's versions come from the
  list at that position, each with its author. With "everyone" on, a name no lens author has is filled from that list.
- The same file, two names (Alice enters it as `test.txt`, Bob as `notes.txt`): they are two positions, so a reader
  with both in the lens gets two rows. The chain sets no rule. A client may fold rows that lead to the same file and
  show the first author's name.
- Two own names for one file: one per author, and the lens order picks, with the person who tagged it first and the
  file's creator after.

## 5. Fork C: one segment as both a sub-folder and a file name

Path words fold (`Tesla` and `tesla` are one place). File names are byte-exact (`README.md` and `readme.md` are two
names). Every valid word is also a valid name, so `projects` can be a sub-folder of `/humanode` and a file there at
once. No rule on the chain can prevent that across authors.

The chain's part is fixed by fork B: a path segment's id is a word page, and a file name's id is a name record. They
never collide, because the two are different Types.

**Recommendation: the SDK's rule.** A trailing `/` means a folder. Without it, the last segment is looked up as a name
at the parent first, and read as a sub-folder if no name is there. Every segment before the last is a folder. Two
additions from the chain side:

- **Only a lens author's name may win over a sub-folder.** A name that only the public tier holds must not: otherwise
  a stranger enters a file called `projects` and takes over every link to the folder that lacks its `/`. Registering a
  path is open to anyone as well, so looking for the folder first would be worse: a stranger registers the words
  `test.txt` and shadows the file.
- **A folder's canonical link ends in `/`.** Links the SDK writes are then never ambiguous.

With A2-name, the folder row `projects` and a file `projects` are the same position, so one author cannot hold both.
That removes the clash inside one author's entries and leaves the rule above for the rest.

Not reopened here: whether file names should fold too, so that `Test.txt` and `test.txt` meet at one shared name.
Names were ruled byte-exact. The chain cannot fold Unicode, so a change would be an SDK rule over a folded key, and a
separate decision.

## 6. Fork D: addresses, and the SDK's point 4

**Point 4, answered: no, not today.** A `topic/1` record's parent must be a record that exists, and the rule accepts
only a path record or a word page. An address is not a record. So `/0x7099…/` works today as a place (named entries
and tags sit directly at an address), and `/0x7099…/notes/` does not exist as a path. Today the level below an address
can only be a created folder, and fork E removes those.

| | D1. An address is the top of its own tree (recommended) | D2. An address segment only picks the lens | D3. One level only |
|---|---|---|---|
| `/0xA/notes/todo.md` | The path `notes` under the address A. Its own place, apart from the shared `/notes`. | The shared `/notes/todo.md`, read with A first in the lens. | Not possible. Only `/0xA/todo.md`. |
| Does anyone own it | No. Anyone may attach there. By default A's entries show first, since A joins the lens right after the reader (ruled). | No. | No. |
| What goes wrong | Nothing found. | Bob opens Alice's home, and his own notes at the shared `/notes` show on top, because the reader comes first in the lens (ruled). A home that shows the visitor's files is wrong. And every personal folder name lands in a shared place. | People cannot have folders under their address. |
| Chain work | One new record Type, `home-path/1` = (the address, the word's page), for the first level under an address. `topic/1` accepts it as a parent. The index's walk up a path ends at the address. | None. | None. |

**Recommendation: D1**, in the same release as the rest, because the Type ids of the path records move in this release
anyway. Deeper levels are ordinary `topic/1` records below the `home-path/1` record. The id of `/0xA/notes` is a hash
of the address and the words, so anyone computes it with no chain read, as for a shared path. The address itself stays
the place for its top level, exactly as today.

One difference from a shared path: an address has no raw list of children (an address is not a record, so the kernel
keeps no reference list for it). Under A2 that list is not used for display in any case.

Until D1 is built, the SDK's MISUSE for "an address path with words below it" is the right answer.

## 7. Fork E: created folders and their records

`files-directory/1` is a record of (creator, salt) that only its creator can publish. It is the owned folder.

**Recommendation: remove it, and `directory-alias/1` with it.**

- A folder that belongs to its creator is what the ruling sets aside. If it stayed, there would be two kinds of folder
  with two sets of rules, and the contents of one kind would never merge.
- What goes with it: "only the creator can publish a folder", moving and renaming a folder, a folder's object link
  (`~efs/o/<folder id>`), and the validator's "the parent is a folder record" and "a record target must be a folder
  record". `~efs/o/<id>` then always means a file.
- What a named entry may point at afterwards: a file, or (A2-name) the child path of the place it is in. Nothing else.
- `directory-alias/1` aliases an object id, and no rule admits one as an entry's target today. With created folders
  gone it has no use. An alias for a shared folder is section 12.
- The seed: its root folder `docs/` becomes the path `/docs/`, and its files are named entries there.

Kept as a later option, not recommended now: an owned, movable bundle (an album, a project) as a Type of its own,
entered under a name. It would bring back A3's column, so it should be a deliberate product decision. It can be added
later: it is a new Type and one more validator law.

What is lost, said plainly: a person cannot rename or move a folder in one step any more, under their own address
either. They alias it, or they attach the files again at the new path (one statement per file).

## 8. Fork F: "this place and below" for named files

Tags are listed at their topic and at every topic above it, per author and for all authors. That is what makes
"everything under `/cars`" one read. Named entries have no such roll-up today, because a created folder has no parent
to walk to. Under a path they can have it.

- **Recommendation: keep both roll-up lists for named entries from the start.** James wants one view model. A view of
  `/humanode` "and below" that shows the tags from below and not the files from below would be two models.
- Cost, measured for tags and the same code path: per level above the place, about 35k gas for an author's first entry
  there (23k when the list exists) and about 27k (15k) for the all-authors list. A file at depth 3 pays about 0.12M on
  top of about 1.6M.
- Adding the lists later is possible and dear: a later index generation builds them from history at about nine times
  the cost of keeping them (INDEX-BUILD.md §6), and only while the Realm is not frozen.
- The work: the index walks up for FOLDER as it does for TAG, the "registered strictly before" law applies to a named
  entry's place as it does to a tag's, and the two tag readers take FOLDER in their "below" views.

This fork is separable. Without it everything else works, and "below" covers tags only.

## 9. Fork G: the top of the tree

What does `/` list? Under A2 a sub-folder shows where someone entered it, and the top has no place id to enter
anything at (the kernel refuses a zero subject).

- **G1 (recommended): one fixed root place.** A constant id that is neither a record nor an address. A named entry
  there may point only at a word page with the same word: `humanode` → `/humanode/`. So `/` under a lens lists the
  top-level places its authors entered, by the same rules as every other listing. No files and no tags at the root: a
  file belongs in a place or under an address. That is the safe direction for a first release, since a later release
  can allow more and cannot take a permission back.
- **G2: no root on the chain.** The client's default config names the starting places. It is simpler, but then the top
  of the tree is the one listing a community cannot shape with ordinary statements.

## 10. Fork H: the view config, the poll, and how a place finds its community

James: "The vote is just data attested to the folder by the lens. So the /humanode/ folder would be a normal folder
unless you view it via the '0x19289' lens which is the humanode community dao and then we load their config file and
show the poll."

**The view config. No chain change.**

- One statement: (PROPERTY, the place, key `efs/view`) → a file. One value per author. `property` accepts any subject
  and a file as its value today, and no validator judges it.
- **The key: `efs/view`, as the SDK proposes. Confirmed.** The chain only ever sees the key's hash
  (`EfsTopics.propertyKey`). The three keys built so far (`label:<language>`, `definition`, `moved-to`) keep their
  text. New system keys take the `efs/` prefix, which leaves bare words to apps. The key's hash goes into the test
  vectors so the SDK and the contracts cannot drift.
- The value is a file, so a config is edited like any file, with no new property statement. **The config's bytes must
  be read through the HEAD of the author whose property it is**, and never through the reader's lens. Otherwise
  another lens author's version of that file could stand in for the community's config.
- The lens rule is the SDK's and matches the chain's: the first lens author with a value decides, and an earlier
  author's "not this" stops the search.

**The poll. No chain change.** The community's config file says "show this poll" and names it. The poll and its votes
are the community's own statements and contracts, read like anything else. The place holds nothing for it beyond the
config.

**How a place finds its community** (open; for the demo the DAO's address goes in the default lens list):

| | H1. The lens only | H2. A property that names the community (recommended after the demo) | H3. The place belongs to a DAO on the chain |
|---|---|---|---|
| How | A reader sees a community's view when that community is in the reader's lens. | (PROPERTY, the place, key `efs/community`) → an address. Read through the lens: the first of the reader, `jamescarnley.eth` and the EFS defaults with a value decides. That address then joins the lens for this place, after the reader. | A registry that maps a path to an owner. |
| Who decides | Whoever writes the lens list. For the demo, the client. | Whoever the reader already trusts. The demo's shortcut becomes one statement by the EFS defaults account, and anyone can read and replace it in their own lens. | The registry's rules. |
| Chain work | None. | None: a property may point at an address today. | A new contract. |
| Fits "folders belong to no one" | Yes. | Yes. It is one more opinion, read through the lens. | No. |

Two smaller points for H2, both SDK rules and no chain work. A sub-folder may inherit its parent's community unless it
names its own (the reader walks up the path). And a community can claim a place by tagging its own address there,
which a client may show as "claims this place"; it is a public-tier signal that anyone can make, so it must never
decide a view on its own.

## 11. How author and publisher are kept

Nothing new is needed. Three facts are permanent on the chain for every attachment, and each is a separate read:

| Who | Where it is |
|---|---|
| Who attached it (the author of the entry or tag) | The statement's own key: every binding is one author's. Every list row carries it. |
| Who created the file | The file's id is a hash of (creator, salt), and the ledger keeps when it was created. |
| Who first published a version's bytes | The version record's first admission. The SDK reads this today as `revisionPublisher`. |

So "Alice attached Bob's file, at a version Carol first published" is three answers, and a view can show all three. A
row of a page gives the first for nothing; the other two are one read each per row today. A reader that returns them
with the page is a small later addition, the same kind as point 7 in section 13.

## 12. A shared folder is aliased, never renamed (ruled)

Built today, with no chain change: `same` between two path records joins those two places, per author, read through
the lens. `same` between two word pages is a synonym for the word wherever it is used. `property` with the key
`moved-to` says "this place moved there". Readers bound the hops, since a loop cannot be refused when it is written.

A file's second name is a second named entry.

What is not built: the chain's gateway does not follow an alias. Following one is the SDK's read for now.

## 13. The SDK's seven chain points

1. **Where a named attachment lives.** Purpose FOLDER, unchanged: position (FOLDER, place id, keccak of the name's
   bytes), pointing at the file. The place id is a path's topic id, an address, a `home-path/1` id, or the root place.
   The validator's law 2 widens to accept them. On `main` this is the first generation's own validator, not a second
   generation: nothing is deployed. The 12,000 HMND in the cost map applies only to a Realm that is already live.
2. **Is a tag a nameless attachment?** Yes, ruled. Two purposes stay, TAG keyed by the thing and FOLDER keyed by the
   name, so `planTag` and `planAttach` are two planners. `tags/filenames.ts` stays, and gains the own-name property of
   section 4.
3. **Case.** A sub-folder segment's id is a word page (folded). A file name's id is a name record (byte-exact). The
   link rule is section 5.
4. **Address paths.** Not today. Recommended: `home-path/1` (section 6). MISUSE until it is built.
5. **Readers.** A page of names at a path under a lens: `FilesPageReader.listDirectory`, as it is. Everyone's entries
   at a place: `TopicEveryoneReader.everyone` with FOLDER, as it is. Everyone's versions at one (place, name): the
   `position-authors` list through `TopicLookupReader.byName`, as it is. The author is on every row. The publisher is
   one read per row (section 11). New reads come only with fork F ("below" for named entries) and fork D.
6. **The view config's key and the place's entry.** `efs/view`, confirmed. "The place's entry" is the address named by
   `efs/community` at the place, read through the lens; for the demo it is the DAO's address in the default lens list
   (section 10).
7. **Per-row kind.** With A2-name a row's target kind says file or sub-folder with no further read: a record target
   can only be the child path. A tagged thing's Type stays one read per row; a small reader can batch it later.

## 14. What changes, and the effort

Sizes are estimates: S is a day of one session, M two to three, L more. Every step ends with the full test suite and a
new release snapshot.

| Step | What | Where | Size |
|---|---|---|---|
| 1 | A named entry's place may be a path registered strictly before it. | `FilesFinalValidator` (law 2 and its first-mask case), tests. | S |
| 2 | A2-name and the root place: a record target must be the child path of the place; the root accepts word pages only. | Validator (the record-target law), `EfsFiles`, tests. | S |
| 3 | Remove created folders and the alias Type. | `FilesTypes`, `FilesProfile`, two rules deleted, validator, `FilesPageReader`'s wording, the gateway's object links, `script/Genesis.s.sol`, the seed in `tools/deploy-plan.mjs` and `tools/efs-fixture.mjs`, the gas tools. Folder records appear in 22 files, 126 mentions. | M |
| 4 | `home-path/1`. | A new rule, `TopicRule` (one more parent Type), `TopicTypes`, the index's walk, validator, the topic readers, `EfsTopics`, vectors. | M |
| 5 | Roll-ups for named entries. | `RealmIndex` (the walk for FOLDER), `TopicMineReader` and `TopicEveryoneReader` ("below" for FOLDER), tests that compare a rebuild with the live lists. | M |
| 6 | The gateway serves shared paths: `/humanode/test.txt`, `/humanode/`, `/0x…/notes/x`. | `EfsWeb3Gateway` (a topic path answers 501 today), with the rule of section 5 on the chain. | M to L |
| 7 | Measure and document. | The gas model and its rows, `test/vectors` (topic ids for home paths, property keys, the root id), the deploy plan and its step count, `docs/TAG-DESIGN.md`, `docs/DESIGN.md` §12. | M |

- **The release.** `release.json` moves at step 1 and at every later step: the validator's address and code hash are
  part of the index manifest and of the execution set. Type ids move at steps 3 and 4 (the folder Types leave,
  `home-path/1` arrives, `topic/1`'s rule changes). The SDK vendors again after each release it wants to build on.
- **A sensible order.** Steps 1 and 2 first, as one small release: the SDK and the client can then build attach, list
  and lookup at shared paths against real contracts. Then 3 and 4 together (both move Type ids), then 5, then 6, with
  7 at each release.
- **Tests.** Law by law in the validator's suite; the integration suites for files, topics and the gateway; the
  rebuild-equals-live test for the new roll-ups; the deploy tool's tests for the new seed.
- **Not touched.** The kernel, the stores, the registry, the layout. The upgrade tool needs no change.
- **The edition.** The Shanghai port and the poll follow `main` once this lands. If Testnet 5 is deployed before then,
  bringing this there is a new index generation and new Types on a live Realm, or a fresh deploy. The cost map prices
  both.
- **One-way doors.** The purpose keeps its constant (`efs/purpose/folder/1`); only its documented meaning widens to "a
  named entry at a place". The root place's id, `home-path/1`'s body and the two property key texts are permanent once
  a Realm uses them.

## 15. What James is asked to decide

Each with a recommendation. The first three shape the product; the rest follow.

1. **A folder is a path, shown in its parent through an entry someone made (A2).** Yes or no. It means: two people's
   files in `/humanode/projects/` share one place; folder names are tag words (lower case, no spaces, a label for the
   pretty name); no rename, an alias. Recommended: yes.
2. **A file's name lives on its attachment (a), and a file may also carry its own name for nameless tags.** The other
   choice, a name tag on the file alone (b), makes `/humanode/test.txt` a search and not a lookup. Recommended: (a)
   with the optional own name.
3. **Created folders go away entirely (E).** Nobody can then rename or move a folder in one step, under their own
   address either. Recommended: yes. An owned, movable bundle can come back later as its own Type if it is wanted.
4. **Under an address, sub-folders are that address's own tree (D1),** not the shared tree seen through that address.
   Recommended: D1.
5. **"This place and below" covers named files as well as tags (F).** About 0.06M gas more per folder level for each
   new file. Recommended: yes.
6. **The top of the tree is a place like any other, holding only sub-folders (G1).** Recommended: yes.
7. **After the demo, a place names its community with a statement that is read through the lens (H2),** in place of a
   list inside the client. Recommended: yes.

Not asked, because it follows from what is ruled or from the SDK's proposal: tags stay nameless; a trailing `/` means
a folder; the view config's key is `efs/view`.

## 16. Checked, and not checked

- Checked against the code at 2a89a4d: the validator's laws and codes (`src/profiles/FilesFinalValidator.sol`); the
  lists a named entry writes and their keys (`src/index/RealmIndex.sol`, `_firstStatementLists` and `_walk`); that the
  readers take any place id (`FilesPageReader`, `TopicEveryoneReader`, `TopicLookupReader`); the path record's parent
  rule (`TopicRule`); the property keys (`EfsTopics`).
- Gas figures are the measured ones in `docs/TAG-DESIGN.md`. The sums built from them here are estimates. Nothing was
  measured for this note.
- Not built or run: any of the laws proposed here. The claim that a named entry under a path needs only the validator
  law is from reading the code, not from a test.
