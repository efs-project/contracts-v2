# Shared paths: the chain side (design note, revision 3, 2026-12-08)

Status: a design note with options, plus one small spike. Written against `main` at 2a89a4d, for the integration owner
to turn into an options paper for James. The SDK's side is sdk-v2 `docs/design/shared-paths.md` (f2ac892); section 6
answers its seven chain points.

Sources for James's direction, read in the planning vault, `Designs/efsv2/owner-rulings.md`: at 3b2daca ("Folders
belong to no one; one view model; build it right before Sepolia"), at fc29c6a ("Answers on the shared-paths model")
and at 7351a02 ("Layers, names per folder, folders as typed items, and settings that cascade").

What revision 2 changes. The note now follows James's four layers ("Bottom is EFS v2 data model > tags > app concepts
(files and folders) > complex app stuff"), so a reader sees what each layer adds. It adds the bottom layer's answer on
bytes (section 1.2), which he cares most about. It records what he has since decided, says how his "typed item
attached to a path" relates to the folder options, gives the read count for settings that cascade, answers what the
"everyone" tier of a setting needs from the chain (section 4.3), and folds in the spike's result.

What revision 3 changes. Step 1 of section 8 is built and on `main` at 382ca33 (a registered path is a place for named
entries; `docs/TAG-DESIGN.md` section 1 describes what is built). Section 10 is new: it checks this note against six
earlier designs. Four recommendations change because of it, and section 9 marks them: the bytes record is on hold and
is the Exact Blob of the media design, a tag attaches to the file by default, created folders stay, and the authors
list for properties is dropped. Sections 1 to 8 are left as revision 2 wrote them.

Scope: `main` only. Nothing of v2 is deployed from `main`, so every change here is a change to the first release
itself, not an upgrade. The Shanghai edition follows later (section 8).

## In plain words

- **The four layers are already separate on the chain, with one exception.** The data model and the tag layer know
  nothing of files. The exception is bytes: they are stored as shared, deduplicated records, but there is no single id
  that means "these bytes" whoever stored them and however. Section 1.2 proposes one.
- **Tags are the general layer.** A tag attaches any thing to a path: a file, some bytes, an address, another path, a
  record of any kind. `/clouds/` lists all of it. Nothing in this note narrows that.
- **Files and folders are an app layer on top, made of one more kind of statement: a named entry.**
  `/humanode/test.txt` is one position on the chain: (the path `/humanode`, the name `test.txt`). Each person's entry
  there is their own, and the lens picks.
- **Proved by a spike.** Named entries under a shared path work today with the lists and the readers as they are. One
  rule of the validator refused them. With that rule widened, `/humanode/test.txt` is created, listed and looked up
  through the existing readers (section 7).
- **A name is per folder, and a thing may also have a global name** (ruled in direction). The per-folder name is the
  named entry. The global name is a property on the thing.
- **A folder is a typed item attached to a path, and may be empty** (direction). The note's recommended folder (a
  named entry in the parent that points at the child path) is that, with the path record as the item. Section 3.3 says
  what a separate folder Type would add.
- **No kernel change in any option.** The ledger, the Type registry, the stores, versions, tags and numbers stay as
  they are.

The forks, with the state of each:

| Fork | Recommendation | State |
|---|---|---|
| Bytes on their own (1.2) | One small record that stands for the bytes: (hash, length). Tags, names and files link to it. | New in this revision. James: "the file bytes should definitely live on their own". |
| What a tag attaches to (1.2) | The chain allows anything. Default to the bytes; use the file when the thing is a document with versions. | Open with James. |
| D. Addresses (2.3) | An address is the top of its own tree. One new record Type. | Open with James. |
| G. The top of the tree (2.4) | One fixed root place. | Open with James. |
| B. Where a name lives (3.2) | Per folder, on the entry. A global name as a property. | Decided in direction. The data model below is the proposal. |
| A. What a folder is (3.3) | A named entry in the parent that points at the child path. | Direction given: "a typed item attached to a path". Folder names as lower-case tag words: open. |
| C. One segment, two meanings (3.4) | A trailing `/` means a folder. Otherwise the name first, then the sub-folder. | The SDK's proposal, with two additions. |
| E. Created folders (3.5) | Remove them and their alias Type. | Open with James. |
| F. "This place and below" for files (3.6) | Keep the roll-up lists for named entries too. | Open with James. |
| H. Views, settings, community (4) | Properties at the path. Settings walk up the path and end at the root. An all-authors list for properties, for the "everyone" tier. | Saving and the cascade are ruled. The list and a place naming its community are open. |

## The four layers

| Layer | What it holds | Built today | What this note changes |
|---|---|---|---|
| 1. The data model | Records (their id is a hash of their content), things someone creates, statements (one author says one thing at one position), the lists, the lens law. Bytes. | All of it. | One new record for "these bytes" (1.2). |
| 2. Tags | Paths of words that nobody owns. A tag: "this thing is in this path, with this number". Labels, `same`, properties. | All of it. | Paths under an address (2.3). A root place (2.4). |
| 3. Files and folders | A file with versions. A named entry: "at this place, this name is this thing". Folders. | Files, versions and named entries, but under created folders and addresses only. | Named entries under any path. Folders become paths. Created folders go. |
| 4. Apps | A place's view, settings, a poll, a community. | Properties, which carry all of these. | Four key names. One list, for the "everyone" tier (4.3). |

Each layer uses only the ones below it. A tag never needs a file. A view never needs anything but properties and the
lens.

## 1. Layer 1: the data model

### 1.1 The parts, in one paragraph

A **record** is a typed body whose id is a hash of its Type and its bytes: the same content has the same id for
everyone, on every chain, and publishing it twice stores nothing again. A **subject** is a thing someone creates, with
an id of (creator, salt); a file that has versions is one. A **statement** is one author's entry at one position
(purpose, subject, role), pointing at a target: tags, named entries, versions and properties are all statements. The
**lists** are written once, at an author's first statement at a position. The **lens** is an ordered list of authors:
the first one with a statement at a position decides, and an earlier author's "not this" stops the search.

### 1.2 Bytes

James: "The file bytes should definitely live on their own and be linked from elsewhere for deduplication and
schelling point reasons. And that binary can be tagged with a name and other metadata without being put into a
folder."

**(i) Are bytes content-addressed and shared across authors today?** Yes for the bytes, no for files and versions,
with one exception.

| Thing | Its id | Shared across authors |
|---|---|---|
| A chunk of bytes, `files-bytes/1` = sha256 of the bytes, then the bytes | A hash of the content | Yes. The same bytes are the same record for everyone. A second upload stores nothing. |
| A large file's tree of chunks, `files-span/1` | A hash of its chunks | Yes, for the same chunk size. Another chunk size gives another tree for the same bytes. |
| A content descriptor, `files-content/1`: where the bytes are (on the chain, on Swarm, a tree), their length, their sha256, the cipher, the media type | A hash of all of that | Yes when everything matches. The same bytes with another media type or another carrier is another descriptor. |
| A location elsewhere, `files-external/1` (a URI, length, sha256) | A hash of that | Yes when the same. |
| A file | (creator, salt) | No. Each file is its own thing, so that it can have versions. |
| A version, `files-root/1` or `files-child/1` | A hash that includes its file's id | No. The same bytes in two files are two version records. |

- **What ties the same bytes together today is a list, keyed by the sha256.** Every descriptor and every outside
  location of the same bytes sits in one list, `digest(sha256)`, whoever published it. That is the deduplication and
  the meeting point, and it is built. What is missing is an id that a statement can point at.
- **The exception: small inline files.** A version may carry its bytes inside itself (form 0). Those bytes have no id
  of their own, no sha256 on the chain, and are stored again in every file that holds them.

**(ii) What does a tag attach to?** Whatever id the tagger names. The chain accepts any record, any created thing, or
an address. The SDK tags the file today, so a tag follows new versions. A tag on a version or on a content descriptor
is admitted today as well, and then it is about fixed bytes. A named entry is narrower: it may point only at a file
(or, today, a created folder).

**(iii) Where does a global name live?** A property on the thing: position (PROPERTY, the thing, key `efs/name`) → a
name record, one per author, read through the lens. The chain accepts a property on any id today. So a name can sit on
the file, or on the bytes. Which of the two is James's "binary" is the next point.

**(iv) What it takes for the bytes to stand alone.** One id that means "these bytes" and depends on nothing else: not
on who uploaded them, where they are stored, the chunk size or the media type. Today there is none:

- the descriptor's id changes with the media type and the carrier;
- a bytes record exists only for bytes stored in one chunk on the chain;
- the sha256 is the real shared key, but it is not a record, so nothing can be tagged with it (the kernel refuses a
  target that is not a record, a created thing or an address).

| | V1. The descriptor is "the binary" | V2. A record that stands for the bytes (recommended) |
|---|---|---|
| What | Tag and name the `files-content/1` record. | A new record, `blob/1` = (hash algorithm, sha256, length). Its id comes from the bytes alone. |
| One meeting point per bytes | No. A JPEG stored on the chain and the same JPEG on Swarm, or with and without a media type, are different descriptors. Tags and names split between them. | Yes. Anyone computes the id from the bytes with no chain read. |
| Who publishes it | Whoever stores the bytes. | Anyone, once ever. It is one small record. |
| What it proves | Its bytes were hashed when they were stored on the chain. | Nothing by itself. It is the name of the bytes, as a word page is the name of a word. The descriptors behind it hold or locate the bytes, and each one says whether its hash was checked on the chain. |
| From the bytes to where they are | It is the descriptor. | The `digest(sha256)` list, which exists: every descriptor and location with that hash. |
| Chain work | A named entry may point at a descriptor. | One Type and its rule (three words, nothing read). A named entry may point at a blob. |

With V2 the links run one way, up from the bytes:

- **Tags, the global name and other metadata** attach to the blob. They survive a second upload by anybody, a move
  from the chain to Swarm, and a new media type.
- **A file** is the thing with versions. Each version names a descriptor, and a descriptor's (sha256, length) gives
  its blob id by arithmetic. So "the current bytes of this file" already leads to the blob with no new statement.
- **A named entry** points at a blob (this name is these exact bytes) or at a file (this name is this document,
  whatever its current version).
- **Small inline files.** For the bytes to stand alone, a file's bytes must be a bytes record with a descriptor, and
  not live inside a version. Either form 0 goes, or it stays as a cheaper form for throwaway files that cannot be
  tagged by their bytes. That is a cost question for deploy time: a small file pays for two more small records.

Where this sits in the layers: `blob/1`, the bytes records and the descriptors are the data model's, whatever their
Type names say today. A file with versions is an app concept.

v1 had this shape: a DATA stood alone ("file identity, not file location"), MIRRORs said where its bytes were, and a
PIN placed it at a path. Its content hash was a claim attached afterwards. With `blob/1` the id itself is the hash.

**The open question it leaves for James: what does a tag attach to by default?** The chain allows both, per tag.

| | A tag on the bytes | A tag on the file |
|---|---|---|
| "This image is tagged clouds" | True of the image wherever it is and whoever uploaded it. Two people who tag the same image meet. | True of one person's file. Another upload of the same image is another thing. |
| The file gets a new version | The tag stays with the old bytes. | The tag follows the file. |
| Fits | Pictures, music, PDFs, anything finished. | A document someone keeps editing. |

Recommendation: the bytes by default, and the file when the user is tagging a document that has versions. The client
decides per case; the chain needs nothing for it beyond V2.

### 1.3 Who said what

Three facts are permanent for every attachment, and each is a separate read. Nothing new is needed.

| Who | Where it is |
|---|---|
| Who attached it (the author of the tag or entry) | The statement's own key: every binding is one author's. Every list row carries it. |
| Who created the file | The file's id is a hash of (creator, salt), and the ledger keeps when it was created. |
| Who first published a version's bytes | The version record's first admission. The SDK reads this today as `revisionPublisher`. |

A page row gives the first for nothing. The other two are one read each per row today; a reader that returns them with
the page is a small later addition.

## 2. Layer 2: tags

### 2.1 What is built, and stays

- **A topic is a path of words**, `/cars/tesla`. Its id is a hash of the words. Nobody owns it. Anyone registers it;
  registering is permanent.
- **A tag has no name** (ruled). It is the statement (TAG, path, thing) → thing, with a number. "Not this" is a tag
  below zero.
- **`/clouds/` lists every thing tagged there, of any kind** (James: "more than just files and folders"). The tag
  lists hold whatever was tagged: bytes, files, paths, addresses, records of any Type. A row's kind is the Type of its
  thing, one read per row today.
- **Lists:** per author and for all authors, at the path and at every path above it. Exact counts of who says yes.
- **Labels, `same`, `broader` and properties** attach to a path or to any thing.

### 2.2 A shared folder is aliased, never renamed (ruled)

Built today: `same` between two path records joins those two places, per author, read through the lens. `same` between
two word pages is a synonym for the word wherever it is used. A property with the key `moved-to` says "this place
moved there". Readers bound the hops, since a loop cannot be refused when it is written. Not built: the chain's
gateway does not follow an alias; that is the SDK's read for now.

### 2.3 Fork D: addresses, and the SDK's point 4

**Point 4, answered: no, not today.** A `topic/1` record's parent must be a record that exists, and the rule accepts
only a path record or a word page. An address is not a record. So `/0x7099…/` works today as a place (tags and named
entries sit directly at an address), and `/0x7099…/notes/` does not exist as a path.

| | D1. An address is the top of its own tree (recommended) | D2. An address segment only picks the lens | D3. One level only |
|---|---|---|---|
| `/0xA/notes/todo.md` | The path `notes` under the address A. Its own place, apart from the shared `/notes`. | The shared `/notes/todo.md`, read with A first in the lens. | Not possible. Only `/0xA/todo.md`. |
| Does anyone own it | No. Anyone may attach there. By default A's entries show first, since A joins the lens right after the reader (ruled). | No. | No. |
| What goes wrong | Nothing found. | Bob opens Alice's home, and his own notes at the shared `/notes` show on top, because the reader comes first in the lens (ruled). And every personal folder name lands in a shared place. | People cannot have folders under their address. |
| Chain work | One new record Type, `home-path/1` = (the address, the word's page), for the first level under an address. `topic/1` accepts it as a parent. The index's walk up a path ends at the address. | None. | None. |

**Recommendation: D1.** Deeper levels are ordinary `topic/1` records below the `home-path/1` record. The id of
`/0xA/notes` is a hash of the address and the words, so anyone computes it with no chain read. The address itself
stays the place for its top level, as today. Until D1 is built, the SDK's MISUSE for "an address path with words below
it" is the right answer.

### 2.4 Fork G: the top of the tree

What does `/` list? The top has no place id to say anything at (the kernel refuses a zero subject).

- **G1 (recommended): one fixed root place.** A constant id that is neither a record nor an address; proposed
  `keccak256("efs/place/root/1")` = `0x81e7cd723585d98f97fc0d866b6437b847896328a8301d77fac943899a0a96e4`. Statements
  at it are read through the lens like any others.
  - **Settings may sit on the root.** James's own example of the cascade ends at `root/lensList`. A property is
    accepted at any place id today, the root included, with no validator law involved, so the walk of section 4.2 ends
    there. G1 restricts named entries and tags at the root, never properties.
  - **Named entries at the root:** only a word page with the same word, `humanode` → `/humanode/`. That is the list of
    top-level places. No files and no tags at the root in a first release; a later release can allow more and cannot
    take a permission back.
- **G2: no root on the chain.** The client's default config names the starting places. Then the top of the tree is the
  one listing a community cannot shape with ordinary statements, and settings have no last level on the chain. James's
  `root/lensList` rules this out in direction.

## 3. Layer 3: files and folders

This layer adds one kind of statement to the tag layer: the **named entry**. Position (FOLDER, place, hash of the
name) → a thing. A tag is keyed by the thing ("is this thing here?" is one read). A named entry is keyed by the name
("what is at this name here?" is one read).

### 3.1 A named entry under a shared path

Built today for created folders and addresses. Under a path it was refused by one law of the validator
(`FilesFinalValidator`, code 2: the parent must be a folder record or an address).

The lists and readers do not ask what kind of place they are given. For any place id there is: every author's own list
of entries; one all-authors list of the place's entries; one all-authors list per (place, name), with an exact count
of who says yes now; and a list per file of where it is entered. `FilesPageReader` pages the names at a place under a
lens, `TopicEveryoneReader.everyone` reads everyone's, and `TopicLookupReader.byName` lists every author at one name.

**The spike proved this** (section 7): with the law widened to "or a path registered strictly before the entry",
`/humanode/test.txt` is created by two authors, listed, looked up and hidden through those readers, with no other
change.

### 3.2 Fork B: names

Decided in direction. James: "Names are per 'folder'", and "It could have both a global name and a folder specific
name. And we have a hierarchy to show the file name the same way we have a hierarchy to show the display name of
addresses (ENS > EFS names > raw address)."

**The data model proposed for it:**

| Name | The statement | Read |
|---|---|---|
| The folder's name for a thing | The named entry itself: (FOLDER, `/humanode`, hash of `test.txt`) → the thing. | One read over the lens. This is what the path `/humanode/test.txt` resolves through. |
| The thing's global name | A property: (PROPERTY, the thing, key `efs/name`) → a name record. One per author. The thing is the bytes (section 1.2) or a file. | One read over the lens. No path resolves through it. |

**The display order**, the same shape as ENS > EFS name > address:

1. in a folder's view, the name of the entry in that folder;
2. the thing's global name, by the lens order;
3. a name the thing has in some other folder, the viewer's own first (the list "where this thing is entered" exists);
4. no name: its kind and the start of its id.

In the plain view of a tag such as `/clouds/`, rows start at step 2, as James describes ("the image tagged with
'cloud' won't really have a 'name' in the generic tag view").

**Why the name on the entry is the only key for a path.** The alternative was a name statement on the thing alone,
joined with a tag at lookup:

| | The name is on the entry (proposed) | The name is only on the thing |
|---|---|---|
| The key for `/humanode/test.txt` | One position. Exact and bounded. | None. The place is in one statement and the name in another. |
| How a lookup runs | Read that position for each lens author, in order. | A join: list what each lens author calls `test.txt`, then check each for a tag at `/humanode`. Short for a rare name, without bound for `README.md` or `index.html`. |
| Everyone's versions at a name | A list that exists, with an exact yes-count. | The same join, across all authors. |
| The gateway (`web3://…/humanode/test.txt`) | One bounded read on the chain. | Cannot promise an answer inside a gas limit. |

The index cannot keep a (place, name) key over two separate statements: it writes a list entry once, at a first
statement, and a key over two statements would have to be rewritten whenever either changes. A rename would touch
every place the thing is tagged.

**When two authors disagree.**

- The same name, two things (Alice's and Bob's `test.txt` at `/humanode`): the lens decides. The first lens author
  with an entry at that name wins, and an earlier author's "not this" hides the name. Everyone's versions come from
  the list at that position, each with its author.
- The same thing, two names (Alice enters it as `test.txt`, Bob as `notes.txt`): two positions, so a reader with both
  in the lens gets two rows. The chain sets no rule. A client may fold rows that lead to the same thing.
- Two global names for one thing: one per author, and the lens order picks.

**What a named entry may point at.** Today: a file. Proposed: a file, the bytes (`blob/1`, section 1.2), or the child
path of the place it is in (a folder, 3.3). Nothing else in a first release.

### 3.3 Fork A: what a folder is

James, 2026-12-08: "Folders are just some kind of typed thing made from a tag or our type system". Later the same
night: "I feel like folder as a typed item attached to a path can have items and be empty both just fine. We ran into
this problem in v1 and solved it. We just need a clever way that keeps the data model clear and simple."

How v1 solved it, for comparison: a folder there is an anchor, a name under a parent with a field for the kind of
thing it holds. It exists once someone creates it, empty or not, it belongs to nobody, and anyone attaches to it. A2
below is that anchor on v2's records: the name under the parent is the named entry, and the kind is the Type of what
it points at.

| | A1. Just a path | A2. A named entry in the parent that points at the child path (recommended) | A3. A folder record of its own Type, for the path | A4. A created item with its own id |
|---|---|---|---|---|
| What it is | `/humanode/projects/` is the path record. Creating it is registering it. | The same path. "Create folder" also makes one entry at `/humanode`: the name `projects` → the path record `/humanode/projects`. | As A2, and the entry points at a `folder/1` record whose content is the path id. The same record for everyone. | A record (creator, salt), as today, entered under a name. |
| Is it "a typed item attached to a path" | No item. | Yes. The item is the path record, its Type is the kind, and it is attached at the parent under its name. | Yes, with a Type that says "folder" and nothing else. | Yes, but it belongs to its creator. |
| Empty folders | Exist for everybody, for ever, as soon as registered. | Exist for the readers whose lens holds whoever entered it, and in "everyone". | The same. | Exist as objects. |
| Do two people's contents merge | Yes. | Yes. One place. | Yes. One place. | No. Alice's `projects` and Bob's are two objects, and sharing stops there. |
| Who decides which sub-folders show | Nobody. The raw list of children holds every path anyone ever registered, and nothing in it can be hidden. | The lens, with the same rules as files. "Hide" works. | The lens. | The lens. |
| Other kinds (album, project) | A property at the path. | A property at the path. | Another Type beside `folder/1`, entered the same way. | Fields in the record. |
| Rename, move | No (ruled). An alias. | No (ruled). An alias. | No. | Yes, by its owner. |
| Chain work | None beyond 3.1. | One validator law. | A Type, a rule and the validator law. | None beyond 3.1. |

**Recommendation: A2.** It is James's typed item in its simplest form: the item is the path itself, and no second
record stands beside it. The validator checks that an entry which points at a path really is that child: its parent is
this place and its last word is this name, byte for byte. So a row called `projects` can only lead to `/…/projects/`.
One page then lists files and sub-folders together, `FilesPageReader` serves it unchanged, and each row already says
"file" or "folder" by its target kind.

- **A1 alone is not safe.** Anyone can register `/humanode/<anything>` a thousand times, and every reader would see a
  thousand sub-folders with no way to hide one.
- **A3 is A2 plus a wrapper.** Take it if "folder" must be a Type of its own, told apart on the chain from an album or
  a project. It costs one more small record per folder and a Type per kind. Without it, a kind is a property at the
  path, per author, which needs no chain change.
- **A4 is the model the ruling set aside.**

**Still a question for James: folder names.** Under A1, A2 and A3 a folder's name is a tag word: lower case, digits,
`-`, `_` and `.`, no spaces. `/humanode/Meeting Notes/` is not a path; it is `/humanode/meeting_notes/` with the label
"Meeting Notes". That is what makes a folder a meeting point: `Projects` and `projects` cannot split it. The other
choice is to let a folder segment be a byte-exact name, and then every capital and space makes another folder. v1's
anchors were of that second kind: `Meeting Notes` was a name (stored as `Meeting%20Notes`), and `meeting notes`
another.

### 3.4 Fork C: one segment as both a sub-folder and a file name

Path words fold (`Tesla` and `tesla` are one place). File names are byte-exact (`README.md` and `readme.md` are two
names). Every valid word is also a valid name, so `projects` can be a sub-folder of `/humanode` and a file there at
once. No rule on the chain can prevent that across authors. A sub-folder segment's id is a word page and a file name's
id is a name record, so the two never collide as ids.

**Recommendation: the SDK's rule.** A trailing `/` means a folder. Without it, the last segment is looked up as a name
at the parent first, and read as a sub-folder if no name is there. Every segment before the last is a folder. Two
additions from the chain side:

- **Only a lens author's name may win over a sub-folder.** A name that only the public tier holds must not: otherwise
  a stranger enters a file called `projects` and takes over every link to the folder that lacks its `/`. Looking for
  the folder first would be worse, since registering a path is open to anyone: a stranger registers the words
  `test.txt` and shadows the file.
- **A folder's canonical link ends in `/`.**

With A2, the folder row `projects` and a file `projects` are the same position, so one author cannot hold both.

Not reopened here: whether file names should fold too. Names were ruled byte-exact, and the chain cannot fold Unicode.

### 3.5 Fork E: created folders and their records

`files-directory/1` is a record of (creator, salt) that only its creator can publish. It is the owned folder (A4).

**Recommendation: remove it, and `directory-alias/1` with it.**

- If it stayed, there would be two kinds of folder with two sets of rules, and the contents of one kind would never
  merge.
- What goes with it: "only the creator can publish a folder", moving and renaming a folder, a folder's object link
  (`~efs/o/<folder id>`), and the validator's "the parent is a folder record" and "a record target must be a folder
  record".
- `directory-alias/1` aliases an object id, and no rule admits one as an entry's target today.
- The seed: its root folder `docs/` becomes the path `/docs/`, and its files are named entries there.

What is lost, said plainly: a person cannot rename or move a folder in one step any more, under their own address
either. They alias it, or they attach the files again at the new path.

Kept as a later option: an owned, movable bundle as a Type of its own. It would be a deliberate product decision, and
it can be added later.

### 3.6 Fork F: "this place and below" for named entries

Tags are listed at their path and at every path above it. That makes "everything under `/cars`" one read. Named
entries have no such roll-up today, because a created folder has no parent to walk to. Under a path they can have it.

- **Recommendation: keep both roll-up lists for named entries from the start.** A view of `/humanode` "and below" that
  shows the tags from below and not the files from below would be two models.
- Cost, measured for tags and the same code path: per level above the place, about 35k gas for an author's first entry
  (23k when the list exists) and about 27k (15k) for the all-authors list. A file at depth 3 pays about 0.12M on top
  of about 1.6M.
- Adding the lists later is possible and dear: a later index generation builds them from history at about nine times
  the cost (INDEX-BUILD.md §6), and only while the Realm is not frozen.
- The spike already uses the law this needs: the place is registered strictly before the entry, as for a tag.

This fork is separable. Without it everything else works, and "below" covers tags only.

## 4. Layer 4: views, settings and communities

This layer is properties, read through the lens. It needs one thing from the chain, and only for the "everyone" tier:
a list of who has stated a property (section 4.3).

### 4.1 The view of a place

- One statement: (PROPERTY, the place, key `efs/view`) → a file. One value per author.
- **The keys: `efs/view` and `efs/lenslist`, as the SDK proposes. Both confirmed.** The chain only sees a key's hash
  (`EfsTopics.propertyKey`). The three keys built so far (`label:<language>`, `definition`, `moved-to`) keep their
  text. New system keys take the `efs/` prefix, which leaves bare words to apps: `efs/view`, `efs/lenslist`,
  `efs/name` (section 3.2), `efs/community` (section 4.4). The key hashes go into the test vectors.
- The value is a file, so a config is edited like any file. **The config's bytes must be read through the HEAD of the
  author whose property it is**, never through the reader's lens. Otherwise another lens author's version of that file
  could stand in for the community's config.
- The first lens author with a value decides, and an earlier author's "not this" stops the search. That is the SDK's
  rule and the chain's.

**The poll.** James: "The vote is just data attested to the folder by the lens." The community's config file says
"show this poll" and names it. The poll and its votes are the community's own statements and contracts. The place
holds nothing for it beyond the config.

### 4.2 Settings that cascade

Ruled: a setting is saved on the device, and may also be saved to the chain as the user's default. Direction:
`loadConfig(key)` looks on the device first, then on the chain; on the chain it starts at the deepest folder and walks
up to the root; at each level it asks each lens author in order; the first setting found wins.

**The chain part is one property position per level:** (PROPERTY, the place, the key's hash). The place ids come from
the path's words with no chain read.

| | Count |
|---|---|
| Levels for `/efs/foo/bar`, with the root | 4: `bar`, `foo`, `efs`, the root |
| Lens authors | 3 |
| Positions to resolve | 4 |
| Head reads inside the chain | 12 (4 levels × 3 authors), all at one block. Each level reads every lens author's head and returns the first that has a value or a "not this". |
| Calls from the client | **1.** `LensReader.resolveManyAt(lens, positions)` takes the four positions and the lens and returns one answer per level, in order. The client takes the first level with a value. |
| Then, to read the setting | One more call when the value is a file (its bytes, through that author's HEAD). None when the value is a small record. |

- A stored lens list (`efs/lenslist`) is one setting among the others. It has to be read with a lens that does not
  depend on itself: the reader's own address, then the client's built-in list.
- The root level is the root place of section 2.4. A property may be written at any place id today, so no chain change
  is needed for it beyond fixing the constant.
- Under an address path the walk goes up through that address's tree to the address (section 2.3), and then to the
  root, so the root is the last level of every path.
- "Not this" at a level: the natural rule is that it stops the walk, so a folder can refuse a setting it would
  inherit. That is an SDK rule; the chain returns each level's state.
- One call takes at most 64 positions and 64 lens authors. A deeper path is split by the SDK.

### 4.3 The "everyone" tier of a setting

The integration owner's interim rule: for a setting, "everyone" is asked only after the whole walk up finds nothing
from any lens author, and before the app's default. That needs "who has stated this key at this place", for all
authors.

**The SDK dev is right: the chain does not keep that list for properties.** The list of a position's authors
(`position-authors`, family 20) is written for tags and named entries only. A property writes its author's own lists
and the list of what points at its value, and nothing keyed by the position for all authors.

| | P1. Keep the authors list for every property (recommended) | P2. A separate purpose for settings, which keeps it | P3. No chain change |
|---|---|---|---|
| What | `position-authors` is written for PROPERTY as for TAG and FOLDER: one entry at each author's first statement at a (thing, key), with the exact count of who has a value now. | A new purpose, say `efs/purpose/setting/1`, with the list. `property` stays without. | "Everyone" for a setting comes from an indexer that reads events, or does not exist. |
| Cost per write | About 26k gas at an author's first statement at a position (measured for the same list on HEAD: 26,054 today; 16,154 of execution plus 97,920 of state gas on Glamsterdam). Nothing on an edit. About 4% on a first property statement of 0.65M. | The same, for settings only. | None. |
| Who gets it | Settings, and also labels and global names: "what does anyone call this thing" is the same question. | Settings only. A global name's public tier would need the list a second time. | Nobody. |
| Chain work | `RealmIndex`: one more purpose in two places. `TopicLookupReader.byName` reads the list by position and does not ask the purpose, so it should serve a property's authors as it is; to be tested. | A purpose constant, the same index change, and every writer and reader of settings learns a second purpose. | None. |

**Recommendation: P1.** The need is not special to settings, the cost is small and paid once per author per position,
and adding the list later means building it from history at several times the price.

**A warning that matters more than the list.** The public tier of a setting is open to anyone with a fresh account.
So:

- **Never read `efs/lenslist` or `efs/community` from "everyone".** Those two settings decide whose statements are
  trusted. A stranger who sets one at a place that no lens author has configured would put themselves into the
  reader's lens for that place.
- **A view from "everyone" is a stranger's config file rendered by the client.** It should need the reader's own act,
  as "view everyone" does for a listing, and not load by default.
- **There is no cheap "most common value".** The list gives the authors, newest first, and the count of how many have
  a value. It does not group by value. Picking the newest is picking the last spammer. A rule for which value wins is
  an SDK decision, and it should be made before "everyone" is switched on for any key.

### 4.4 How a place finds its community

Open. For the demo, the DAO's address goes in the default lens list.

| | H1. The lens only | H2. A property that names the community (recommended after the demo) | H3. The place belongs to a DAO on the chain |
|---|---|---|---|
| How | A reader sees a community's view when that community is in the reader's lens. | (PROPERTY, the place, key `efs/community`) → an address. It is a setting like any other, so it cascades as in 4.2: a sub-folder inherits its parent's community unless it names its own. That address then joins the lens for this place, after the reader. | A registry that maps a path to an owner. |
| Who decides | Whoever writes the lens list. | Whoever the reader already trusts. The demo's shortcut becomes one statement by the EFS defaults account, which anyone can replace in their own lens. | The registry's rules. |
| Chain work | None. | None: a property may point at an address today. | A new contract. |
| Fits "folders belong to no one" | Yes. | Yes. It is one more opinion, read through the lens. | No. |

A community can also tag its own address at a place, which a client may show as "claims this place". Anyone can make
that statement, so it must never decide a view on its own.

## 5. What does not change

- The kernel: `LedgerCore`, `LedgerIngress`, `LedgerApply`, `LedgerControl`, the Type registry, the two stores, the
  storage layout.
- Versions, HEAD, the content descriptors, external locations, Swarm, content reads.
- Topics, word rules, tags, numbers, "not this", the tag lists and roll-ups, labels, `same`, `broader`, `property`.
- The lens law. The name rule `files-name/3`.

## 6. The SDK's seven chain points

1. **Where a named attachment lives.** Purpose FOLDER, unchanged: position (FOLDER, place id, keccak of the name's
   bytes), pointing at the thing. The place id is a path's topic id, an address, a `home-path/1` id, or the root
   place. On `main` this is the first generation's own validator, not a second generation: nothing is deployed. The
   12,000 HMND in the cost map applies only to a Realm that is already live.
2. **Is a tag a nameless attachment?** Yes, ruled. Two purposes stay, TAG keyed by the thing and FOLDER keyed by the
   name, so `planTag` and `planAttach` are two planners. `tags/filenames.ts` stays and follows the display order of
   section 3.2.
3. **Case.** A sub-folder segment's id is a word page (folded). A file name's id is a name record (byte-exact). The
   link rule is section 3.4.
4. **Address paths.** Not today. Recommended: `home-path/1` (section 2.3). MISUSE until it is built.
5. **Readers.** A page of names at a path under a lens: `FilesPageReader.listDirectory`, as it is. Everyone's entries
   at a place: `TopicEveryoneReader.everyone` with FOLDER, as it is. Everyone's versions at one (place, name):
   `TopicLookupReader.byName`, as it is. All three are exercised at a path id by the spike. The author is on every
   row; the publisher is one read per row (section 1.3). New reads come only with forks F and D.
6. **The view config's key and the place's entry.** `efs/view`, confirmed. "The place's entry" is the address named by
   `efs/community`, read as a setting (section 4.4); for the demo it is the DAO's address in the default lens list.
7. **Per-row kind.** With A2 a named row's target kind says file or sub-folder with no further read. A tagged thing's
   Type stays one read per row; a small reader can batch it later.

## 7. The spike: what proved true

On this branch only, commit 3c40a14. It is not for `main`, and it moves no release file: the release snapshot, the
artifacts and the gas model on this branch still describe `main`'s build.

**The change.** `FilesFinalValidator`, the parent law: the place of a named entry may also be a `topic/1` or
`topic-word/1` record registered strictly before the entry. Nothing else in `src/` changed: no index, reader, Type or
kernel code.

**The test** (`test/readers/SharedPaths.t.sol`, seven cases on the real kernel, registry, index and validator, with
the readers as they are on `main`). All pass:

- `/humanode/test.txt` created by two authors. `FilesPageReader.lookupName` returns the lens's pick, and the other
  author's with the lens reversed. `listDirectory` pages the names at the path. `TopicEveryoneReader.everyone` lists
  everyone's entries there with their counts. `TopicLookupReader.byName` lists both authors at the name.
- A first "not this" by an earlier lens author hides the name.
- `/humanode/projects/plan.md` is its own place and is not listed at `/humanode` (no roll-up for names, fork F).
- A tag and a name at one place are two lists; the tag roll-up is unchanged.
- A file at a brand-new path: the word page, the file and its entry in one publication.
- Refused with code 2: a path never registered, a path registered later in the same publication, a file's id as the
  place, a name record as the place.

**The control.** The same test against `main`'s validator: every case that creates an entry fails with code 2 at the
entry's own action, and with nothing else. So law 2 was the only thing in the way. Nothing besides it refused.

**The rest of the suite on the spike:** `forge test` on the default profile: 1,660 tests passed, none failed, 1
skipped, in 154 suites. No existing test expected a path to be refused as a place, so none had to change. The
validator's runtime is 4,802 bytes. Not run, because they compare with `main`'s committed snapshot and cannot hold on
a spike: `release:check`, `gas:model:check`, the tool tests, and the amsterdam profile.

## 8. What changes, and the effort

Sizes are estimates: S is a day of one session, M two to three, L more. Every step ends with the full test suite and a
new release snapshot.

| Step | What | Where | Size |
|---|---|---|---|
| 1 | A named entry's place may be a path registered strictly before it. | `FilesFinalValidator`, tests. **Spiked** (section 7); what remains is the release snapshot, the gas rows and the docs. | S |
| 2 | Folders (A2) and the root place: an entry that points at a record must point at the child path of its place; the root accepts word pages only. | Validator, `EfsFiles`, tests. | S |
| 3 | `blob/1`, and a named entry may point at one. | A Type and its rule, `FilesTypes`, validator, `EfsFiles`, vectors. | S to M |
| 4 | Remove created folders and the alias Type. | `FilesTypes`, `FilesProfile`, two rules deleted, validator, `FilesPageReader`'s wording, the gateway's object links, `script/Genesis.s.sol`, the seed in `tools/deploy-plan.mjs` and `tools/efs-fixture.mjs`, the gas tools. Folder records appear in 22 files, 126 mentions. | M |
| 5 | `home-path/1`. | A new rule, `TopicRule` (one more parent Type), `TopicTypes`, the index's walk, validator, the topic readers, `EfsTopics`, vectors. | M |
| 6 | Roll-ups for named entries, and the authors list for properties (section 4.3). | `RealmIndex` (the walk for FOLDER; PROPERTY in the authors list), `TopicMineReader` and `TopicEveryoneReader` ("below" for FOLDER), a test of `byName` at a property position, the rebuild-equals-live tests. | M |
| 7 | The gateway serves shared paths: `/humanode/test.txt`, `/humanode/`, `/0x…/notes/x`. | `EfsWeb3Gateway` (a topic path answers 501 today), with the rule of section 3.4 on the chain. | M to L |
| 8 | Measure and document. | The gas model, `test/vectors` (home path ids, the blob id, property keys, the root id), the deploy plan, `docs/TAG-DESIGN.md`, `docs/DESIGN.md` §12. | M |

- **The release.** `release.json` moves at step 1 and at every later step: the validator's address and code hash are
  part of the index manifest and of the execution set. Type ids move at steps 3, 4 and 5. The SDK vendors again after
  each release it wants to build on.
- **A sensible order.** Steps 1 and 2 first, as one small release: the SDK and the client can then build attach, list
  and lookup at shared paths against real contracts. Then 3, then 4 and 5 together (both move Type ids), then 6 and 7,
  with 8 at each release.
- **Not touched.** The kernel, the stores, the registry, the layout. The upgrade tool needs no change.
- **The edition.** The Shanghai port and the poll follow `main` once this lands. If Testnet 5 is deployed before then,
  bringing this there is a new index generation and new Types on a live Realm, or a fresh deploy. The cost map prices
  both.
- **One-way doors.** The purpose keeps its constant (`efs/purpose/folder/1`); only its documented meaning widens to "a
  named entry at a place". The root place's id, the bodies of `blob/1` and `home-path/1`, and the property key texts
  are permanent once a Realm uses them.

## 9. Where James stands, and what is still asked

**Decided or directed** (owner-rulings, 2026-12-08):

- Folders belong to no one. A tag has no name. A shared folder is aliased, never renamed.
- The layers are kept apart, and `/clouds/` lists every thing tagged there.
- Names are per folder; a thing may also have a global name; the display follows a fixed order.
- A folder is a typed item attached to a path, and may be empty.
- The bytes live on their own and are linked from elsewhere.
- A view and the lens list are saved on the device and may be saved to the chain. Settings cascade: device, then
  chain, then up the path, each lens author in order.

**Still asked**, each with a recommendation. Revision 3 changed asks 1, 2, 5, 9 and 10 after the check against earlier
designs (section 10); each says how.

1. **One record that stands for the bytes (`blob/1`), with tags, names and files linking to it.** Recommended: yes. It
   is the one addition to the bottom layer.
   *Revision 3: on hold. It is the Exact Blob of the media design, and the link from a descriptor to its versions
   comes first (section 10.1).*
2. **What a tag attaches to by default: the bytes, or the file that has versions.** Recommended: the bytes, and the
   file when the user is tagging a document they keep editing.
   *Revision 3: withdrawn. The file by default, the exact version for a tag about content, the bytes as a third
   choice (section 10.2).*
3. **The folder is the path itself, shown in its parent through a named entry (A2),** with no separate folder Type.
   Recommended: yes. A separate Type (A3) only if "folder" must be told apart from "album" on the chain.
4. **Folder names are tag words: lower case, no spaces, with a label for the pretty name.** Recommended: yes. It is
   what keeps a shared folder one place.
5. **Created folders go away entirely.** Nobody can then rename or move a folder in one step, under their own address
   either. Recommended: yes.
   *Revision 3: withdrawn. Created folders stay for trees that one address owns (section 10.4).*
6. **Under an address, sub-folders are that address's own tree,** not the shared tree seen through that address.
   Recommended: yes.
7. **"This place and below" covers named files as well as tags.** About 0.06M gas more per folder level for each new
   file. Recommended: yes.
8. **The top of the tree is one fixed place,** for top-level folders and for the settings of last resort. His
   `root/lensList` example settles this in direction; what is asked is only that the root holds sub-folders and
   settings, and no files or tags, in a first release. Recommended: yes.
9. **After the demo, a place names its community with a setting read through the lens,** in place of a list inside the
   client. Recommended: yes.
   *Revision 3: as a working default the community is a setting read from the fixed list, not through the lens
   (section 10.7).*
10. **Every property keeps a list of who has stated it, for all authors,** so that settings, labels and global names
    can have an "everyone" tier. About 26k gas at an author's first statement at a position. Recommended: yes, and the
    lens list and the community are never read from that tier.
    *Revision 3: dropped. Settings are read from a fixed list by ruling, so nothing needs this list (section 10.7).*

## 10. Prior designs

Added in revision 3. James said this note redesigns things that were already written, and he was right about parts of
it. This section takes the six places where an earlier design covers the same ground. For each it gives what the
earlier design says, what is built at `main` 382ca33, and a recommendation. Quotes are from the planning vault at
115f7f2 unless a commit is named. Where a recommendation of sections 1 to 9 changes, section 9 is marked.

### 10.1 `blob/1` is the Exact Blob under a new name

What was already written:

- `Designs/media-library/media-infrastructure.md`, MEDIA-02: "Every Exact Blob binds algorithm-tagged digest, exact
  length and, when needed, a chunk/range commitment independently of every Locator."
- This repository, `docs/LARGE-FILES.md`: "the file's identity is the descriptor's sha256 and length, and the
  carrier's own reference is only where to look."
- `Designs/efsv2/owner-rulings.md`, item 13: 'James wants "given a sha256, find the file on-chain."'

So `blob/1` = (hash algorithm, sha256, length) is the Exact Blob in its smallest form. It is not a new idea, and this
note stops using the name `blob/1`. What the earlier designs leave open is whether an Exact Blob is a record on the
chain: the media design calls its names "proposal-only engineering inputs until Stage B".

ChunkTree is named once in that design ("ByteDigest/ChunkTree proposal") and defined nowhere in `Designs/`. The built
thing that does its job is `files-span/1`, a tree over chunks stored on the chain, each chunk hashed when it is
admitted. That is MEDIA-02's "chunk/range commitment, when needed". It belongs to one way of holding the bytes, not to
the bytes: another chunk size gives another tree for the same file.

What is built, against the ruling's own words:

| Step | Built | How |
|---|---|---|
| sha256 → every descriptor and outside location of those bytes, whoever published it | Yes | The `digest` list, kept from the first block. |
| A descriptor → the versions that use it | **No** | A version names its descriptor inside its body and declares no reference (`FilesRootRule`: "refs none"), so no list is kept. |
| A version → its file | Yes | The file's id is the first word of the version. |
| The bytes of a small inline file → anything | No | Those bytes have no sha256 on the chain (section 1.2). |

So item 13 is half built: the chain answers "where are these bytes", and it does not yet answer "which files hold
them". I had not seen that gap when I wrote section 1.2.

Two small changes, each its own release:

| | L. The link from a descriptor to its versions | X. The Exact Blob record |
|---|---|---|
| What | A version that names a descriptor also declares it as a reference. The index then keeps the list (descriptor → versions) with code it already has. | One record Type, body (hash algorithm, sha256, length), three words. Its rule reads nothing. Anyone publishes it once. |
| Gives | "Given a sha256, find the file", all on the chain: the ruling as James worded it. | One id for the bytes that a tag or a name can attach to, the same for every uploader, carrier and media type. |
| Cost | About one fresh slot per version that names a descriptor. Two rules change (`files-root/1`, `files-child/1`). | One small record the first time anyone tags or names those bytes. |
| Needs the other | No. | No. |

Nothing smaller than X gives an id for the bytes. A sha256 by itself is not a record, so the kernel refuses it as the
thing a statement is about, and a descriptor's id changes with the carrier and the media type.

**Recommendation.** The hold stands; neither is needed for December 15. When this is taken up, L first, because it
finishes a ruling James already made. X second, when the first feature tags or names bytes, which section 10.2 makes
the less common case. The cost question about small inline files (section 1.2) stays as it was.

### 10.2 What a tag attaches to: September's rule

What was already written (`Reviews/2026-09-09-files-browser-mvp/tag-system-2026-09-10.md` at e6de414, from James's own
examples): "Three tag subjects, from the owner's own examples", with the rule "a tag follows its declared subject; an
indexing shortcut must never silently change what was tagged", and the defaults '"Tag file" = FILE; image-content
annotations = REVISION; LOCATION is an advanced option'. Those defaults are marked "Codex's, agreed". They were not a
ruling by James, and the November tag spec still lists "Tag targets: file or revision" as open.

On today's chain a tag names any record, any created thing or an address. So:

| Subject | The id the tag names | Admitted today |
|---|---|---|
| The file (the default) | The file's id. The tag follows new versions. | Yes. It is what the SDK does. |
| This version | The version record's id. The tag stays with those contents. | Yes. |
| The bytes, wherever they are | The Exact Blob's id (10.1 X). A descriptor's id works today but splits by carrier and media type. | A descriptor: yes. The Exact Blob: not built. |
| The location ("whatever is at `/docs/efs.doc`") | A position, which is not a record. | No. September called it advanced, and nothing asks for it now. |

**Recommendation.** I withdraw "the bytes by default" (section 1.2 and ask 2 of section 9). The file by default; the
exact version when the tag is about content that an edit could change; the bytes as a third choice once X exists. The
chain needs nothing for the first two. The location stays unbuilt.

### 10.3 A2 is not the dirnode

What was already written (`Designs/efsv2/efs-v2-holistic-redesign.md`, July): "an attester mints an empty DATA (their
dirnode) and PINs it at the folder anchor", "All mutable folder state (description, icon, sort preference, movedTo
provenance) binds to the dirnode", "Anchors stay pure deterministic path IDs", and "Children deliberately do NOT hang
off the dirnode".

| | The July dirnode | A2 (section 3.3) |
|---|---|---|
| Where a folder's children hang | At the path id, never at the dirnode. | At the path id. Step 1 built this for files. |
| What says "this folder exists" | Each author's own empty object, pinned at the folder's own path. | Each author's named entry in the parent, pointing at the child path. |
| An author's folder state (description, icon, sort) | Binds to that author's dirnode. | Properties at the path id, one value per author per key. |
| The state after a reorganisation | Moves: the author pins the same dirnode at another path, or at two. | Stays at the path. An alias joins the old place and the new one. |
| Listing children for a reader | Per-author lists merged across the lens. | The same. It is built, and step 1 uses it. A2 extends it to sub-folders. |
| Listing with no lens | "the global walk demotes to discovery". | The place's "everyone" list. |

They are the same family: children hang at a permanent shared path, and everything else is one author's statement.
A2 is not the dirnode, because A2 has no per-author folder object. Of the two things asked about:

- **Per-author folder state.** A2 has it, as properties at the path. What it lacks is the object: a folder's state
  cannot be moved or placed at a second path in one statement.
- **Child enumeration.** A2 has it. July's per-author lists are today's per-author lists at a place.

The v1 sentence "Paths are global; writes are attester-keyed. There is no clobbering — and that itself is the footgun"
(`Designs/sdk-architecture.md`) is about two apps writing a file at one path and each seeing its own. That is the lens
model itself, which shared paths keep on purpose. It is not a folder mechanism.

James's "we ran into this problem in v1 and solved it" I read as v1's anchor: a name under a parent that exists once
created, belongs to nobody and can be empty. A2 is that anchor on v2's records. I could not find a second candidate,
so this reading is worth one line of confirmation from him.

**Recommendation.** A2 as written, still held as step 2. No dirnode now. If a per-author folder object is wanted
later it needs no chain change: a property at the path that points at a thing the author created, and the state binds
to that thing.

### 10.4 Why the Files spine left the July path model

No document gives the reason. A search of the Files spine, the owner rulings, `Decisions.md`, the August reviews and
the commit that introduced the spine found none. Two `fs-pass` documents were not read in full.

The nearest text is Codex's, three weeks before the switch (`Designs/efsv2/mountable-filesystem-semantics.md`,
2026-07-23): "If a folder node's logical identity derives from its path lineage, moving the node cannot be modeled
solely as mutating a parent/name field", and "This is one of the strongest pressure points against the current
path-derived namespace design. It does not yet falsify it". Its open question, "Is path-derived TAGDEF identity worth
the redirect complexity once subtree rename is implemented against real applications?", was never answered in
writing. The spine then states the property as a requirement: "Renames must not re-identify descendants", and
"Rename/move is O(1) in subtree size because child and descendant Object IDs do not contain path names."

So the problem the spine solved is this one: when a folder's id comes from its path, renaming or moving it either
changes the id of everything below it or leaves a redirect at every path it vacated.

Do shared paths walk back into it?

| Case | Answer |
|---|---|
| A file | No. A file's id is (creator, salt), not its path. Step 1's entry is a placement, so moving or renaming a file is one release and one bind, as before. |
| A shared folder | Yes, on purpose. James ruled that a shared folder is aliased, never renamed. An alias joins two places and not their sub-paths; a word synonym covers one word wherever it appears, and every reader has to apply it. That is the redirect cost July accepted. |
| A folder in someone's own tree | It would, under ask 5 of section 9 ("created folders go away entirely"). |

**Recommendation.** I withdraw ask 5. Created folders are the spine's answer to exactly this problem and they are
built; step 1 accepts both kinds of place side by side. Keep created folders for trees that one address owns, where
rename and move matter, and shared paths for shared places, where meeting at one name matters more. Take it up again
after the demo, with whatever the Codex designers answer.

### 10.5 Aliases: "path moved to path" and the object-id rule

What was already written (`Reviews/2026-09-26-efs-v2-naming-reconciliation/README.md`): "aliases point at object ids,
never at names. So there are no redirect chains and no surprise retargeting". That document is my own proposal and
was not adopted. It is about an alias entry inside a created folder. James's later ruling on topics ("a new one is
aliased to it") is about paths.

Read by the letter, a path alias points at an id. Read honestly, a path's id is its words, so it points at a name.
The rule's two purposes have to be checked one at a time:

| Purpose of the rule | Holds for a path alias |
|---|---|
| No surprise retargeting: reusing a name must not change what an alias means. | Yes. A path id can never come to mean other words, and the alias is one author's statement, read through the lens. Nobody else can retarget it. What is listed at the target is lens-resolved for every reader anyway. |
| No chains, by construction. | **No.** `/a` → `/b` and `/b` → `/c` can both be written, by different authors, and a loop cannot be refused when it is written. Readers bound the hops (section 2.2). |

**Recommendation.** Keep both rules, each with its scope written down:

- A named entry points at the id of a thing (a file, or under A2 the child path that the validator checks). It never
  points at another name.
- A path alias is `same` or `moved-to` between two path records, one author's, read through the lens. The SDK follows
  a small fixed number of hops, stops at a loop and shows where it stopped. The chain's gateway does not follow an
  alias (unchanged).

### 10.6 A settings block: the statement for a PROPERTY

What was already written (`Ideas.md`, 2026-11-25, no ruling): 'A child can block inheritance. "No logo here, and
don't use my parent's" needs an explicit statement. T-4's negative number (it can stand alone with no earlier
positive) is the primitive.'

For a PROPERTY that statement exists today and needs no chain change. For the SDK:

| | |
|---|---|
| The position | (PROPERTY, the place, the key), the key as `EfsTopics.propertyKey` derives it. |
| The author never stated anything there | An UNBIND with expected revision 0: `EfsFiles.loneNegative(Purpose.PROPERTY, place, key, strength)`. The kernel records it as a first mask. |
| The author has a value there | The ordinary mask of their own value: `EfsFiles.unbind(Purpose.PROPERTY, place, key, expectedRevision)`. |
| Taking the block back | RELEASE. A released head falls through, so the place inherits again. |

What the walk reads, one `Selection` per level from `LensReader.resolveManyAt`:

| `status` at a level | The SDK's rule |
|---|---|
| `PRESENT` | Use the value. Stop. |
| `MASKED` | None here, and do not use the parent's. Stop with no value. `principalId` says who blocked it. |
| `ABSENT_PROVEN` | Nothing said here. Go up one level. |
| `UNKNOWN` | Stop and report unknown. Never skip past it. |

- Inside one level a mask by an earlier author hides a later author's value. With the fixed list (the user, the OS
  maintainer, the EFS defaults) the user's block beats the maintainer's value at that level.
- One call with the whole list resolves each level first and then walks up: the path decides before trust does. For
  the other order, trust before path, the SDK resolves each author's column separately. `Ideas.md` leaves that
  choice per kind of setting, and it is not ruled.
- Checked: a lone negative PROPERTY at a topic is admitted and is a measured row of the gas model.
- Tested: the whole table above, in one `resolveManyAt` call over `/humanode/projects`, `/humanode` and an untouched
  place, and the RELEASE that takes the block back (`test/readers/SharedPaths.t.sol`,
  `test_a_setting_block_at_a_path_reads_back_as_MASKED`, on branch `fable/2026-12-08-settings-block-test`; it goes to
  `main` with the next batch of tests). `UNKNOWN` is from the reader's code, not from this test.

### 10.7 Three more corrections

- **The authors list for properties (ask 10 of section 9) is dropped.** James ruled (planning 366e175) that settings
  are read from a fixed list: the user, the OS maintainer's address, the EFS defaults. They are never read from the
  lens list or from "everyone". So no setting needs that list, and data properties do not need it on their own. Only
  a later "everyone's value of a property" feature would.
- **Section 4.4, H2, was circular** as written: it found the community through the lens, and the community was to
  join the lens. As a working default, `efs/community` is a setting read from the fixed list, and `efs/view` is data
  read through the lens. Whether a folder's look is a setting or data is with James. No chain change either way.
- Section 4.2's "asks each lens author in order" becomes "asks each address of the fixed list in order", by the same
  ruling. The read is the same call.

## 11. Checked, and not checked

- Checked against the code at 2a89a4d: the validator's laws and codes (`src/profiles/FilesFinalValidator.sol`); the
  lists a named entry writes and their keys (`src/index/RealmIndex.sol`, `_firstStatementLists` and `_walk`); the
  readers named in section 3.1; the path record's parent rule (`TopicRule`); the property keys (`EfsTopics`); the
  rules of the bytes, span, content and version records (`src/profiles/Files*Rule.sol`) and the digest list
  (`docs/LARGE-FILES.md`); `ILensReader.resolveManyAt`.
- Checked for section 10, against `main` at 382ca33: `FilesRootRule` ("refs none"), the digest specs and the family
  table (`docs/DESIGN.md` section 10.2), `docs/LARGE-FILES.md`, `EfsFiles.loneNegative`, `EfsTopics.propertyKey`, the
  `Selection` and `Status` shapes (`src/interfaces/Readers.sol`, `Results.sol`) and the lens reader's fall-through law.
  The quotes from the planning vault were collected by a search agent and not re-read line by line.
- Tested by the spike: section 7, and nothing more.
- Gas figures are the measured ones in `docs/TAG-DESIGN.md`. The sums built from them here are estimates. Nothing was
  measured for this note.
- Not built or run: folders as entries (A2), the root place, `blob/1`, `home-path/1`, roll-ups for names, the gateway
  at a shared path. The settings walk in one call is from reading the reader's code, not from a test. The cost of the
  authors list for properties is the measured cost of the same list on HEAD, not a measurement of its own.
