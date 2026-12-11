# Folder marks: the statement that shows a sub-folder in its parent

**Status (2026-12-10).** The integration owner ruled, reversibly by James: a folder mark is a statement of a purpose
of its own. This document is the spec of that statement. Everything in it works on the current release with no
contract change: [`test/readers/FolderMarks.t.sol`](../../test/readers/FolderMarks.t.sol) runs it, and
[`test/vectors/folder-marks.json`](../../test/vectors/folder-marks.json) holds the ids for the SDK.

- The purpose word `efs/purpose/child-mark/1` is the working word. James confirms the name.
- The root's id is confirmed in form: a bare constant, the same on every chain, never registered.
- The laws and lists that a lasting Realm needs are in
  [first-lasting-release-plan.md](first-lasting-release-plan.md).

**The next release (branch `fable/2026-12-10-places-release`), step by step.** Where this document says "today" or
"the current release" it describes the release before that branch. What the branch has changed so far:

- **Ruled (integration owner, 2026-12-10, reversibly by James):** the purpose word is `efs/purpose/child-mark/1`; the
  root is one constant on every chain and the seeded root folder goes; the root holds files, marks and settings and
  no tags; no top-level name is reserved; a tag at a path counts as data inside it.
- **Step 1, landed: the root and the laws.** `Purpose.CHILD_MARK` and `Place.ROOT` are constants of the source
  (`src/interfaces/Actions.sol`); `EfsTopics.mark`, `denyMark` and `releaseMark` build the statements. The
  validator refuses a mark that is not "a child in its own parent" (codes 17, 18, 19:
  [TAG-DESIGN.md](../TAG-DESIGN.md) section 2) and admits a named entry at the root. So on a Realm of that release:
  - section 5's reader check never finds a bad row among first statements made under the laws. Laws 17 and 18 judge
    only a position's first statement. A later statement at a position first stated before the laws (a new number,
    a hide, a release, saying it again) meets only law 19 on a bind (the target is the role, and a record), so a
    mark that names no child of its parent can go on being said under the laws
    ([`test/integration/MarkLawsFromHistory.t.sol`](../../test/integration/MarkLawsFromHistory.t.sol),
    `test_an_author_keeps_control_of_what_they_said_before_the_laws`). The readers' row check is therefore
    permanent, not a step to drop later;
  - a file may be named at the root (section 2's "Today" paragraph no longer holds);
  - the count of marks that name a child (section 5) is exact for positions first stated under the laws: only the
    child's own parent can hold one. A position first stated before the laws may still name the child elsewhere;
  - a first yes and a first "not this" cost about 20,000 gas more than the same statement at `PROPERTY` (the laws'
    reads); the seven later statements cost the same within 500. Section 8's rows are remeasured in the gas step.
- **Step 2, landed: everyone's marks.** The index keeps for marks the two all-authors lists it keeps for named
  entries, from genesis: `place` at `(CHILD_MARK, parent)` (everyone's marks at a parent, each child once and again
  for each later author's first yes) and `position-authors` at the `(CHILD_MARK, parent, child)` position (everyone
  who marked or refused that child, with the yes-count). No roll-up above the parent and no list by role. So:
  - section 5's "at the root there is no good source" no longer holds: `place` at `(CHILD_MARK, ROOT)` lists every
    top-level place anyone marked;
  - a first mark costs about 72,000 gas more than the same statement at `PROPERTY` (20,000 for the laws, 52,000 for
    the two lists), and a later statement that changes who says yes about 14,500 more (one counter). The kernel
    floor's first-statement row covers a first mark at 1.03 or better (`FloorSplit.t.sol`); the laws' reads run at
    1.76 times the final reserve for 64 first marks at one parent, which the planner's gas covers, as for a first
    "not this" about a file (`IndexFloor.t.sol`).
- **Step 3, landed: the readers.**
  - Law 19 also asks that the target be a record, on every BIND. An author never chooses a target's kind: the
    kernel derives it from what the 32 bytes are (a record, else a created subject, else an address-shaped word).
    Under laws 17 and 18 a mark's role is a registered record, so the kind was already always 1; the added check
    closes the one other case, a position older than the laws whose role is a subject or an address
    (`test_a_mark_whose_target_is_no_record_cannot_be_said_again`). So section 5's check 2 holds for every mark
    stated after the laws are active, with no condition.
  - A yes about a child that is not registered yet never reaches the validator: the kernel refuses it first with
    `E_TARGET_MISSING(leaf, target)`, because a BIND's target must exist. Law 18's "registered strictly before"
    is what refuses a first "not this" (which has no target) about such a child, with code 18. A child registered
    earlier in the same publication is registered before the mark: registrations first (section 7.7) always
    works.
  - `TopicEveryoneReader.everyone` serves a place's marks (`purpose = CHILD_MARK`, no `below`): one row a child, with
    who marked it and who says yes now, the lens deciding each row as for a named entry. At `ROOT` it lists every
    top-level place anyone marked. `TopicLookupReader.placeCount`, `authorCount` and `byName` answer for marks with
    no change.
  - Every page of `LensReader.list` and of `FilesPageReader.listDirectory` carries `scopesComplete`: the index
    vouches for every lens author's list. A listing paged from the origin to an EXHAUSTED last page, every page
    saying so, is whole; no other read is needed to learn it. Both page structs grew by this one field at the end,
    so their ABI changed.

How the choice was made (a tag at the parent, a named entry, or this) is not repeated here. The comparison and its
reviews are with the integration owner.

## In plain words

- **A folder at a shared path is the path.** `/humanode/projects/` exists once someone registers it, for everyone,
  empty or not. Nobody owns it.
- **Whether it shows in `/humanode/` is each author's own statement: a mark.** A reader sees a sub-folder when an
  author in their lens marks it and no earlier author in the lens says "not this".
- **James's rule (2026-12-08):** a sub-folder shows for a lens when a lens author pinned it there or has data
  inside it; a pinned folder shows even when empty; every folder shows only in the everyone view. The chain does not
  work out "has data inside". The client writes the marks: one when a person makes a folder, and one per level on a
  save, up to the root. This is what v1 settled on (ADR-0038), on v2's records.
- **A first mark costs about 0.63M gas at any depth** by the gas model (2.23M on Glamsterdam). A first save into a
  new depth-5 folder adds about 1.3M to 1.7M for its marks.

## Words used here

- **The root** is `/`, the place above every one-word path. It is a constant (section 2).
- **A top-level place** is a one-word path such as `/humanode/`. Its id is the page of its word.
- Older text in this repository says "root place", "root-level topic" or "root word" for a top-level place
  (`DESIGN.md` section 12.5, `Readers.sol`, `EfsTopics.sol`, `FilesFinalValidator.sol`). That wording predates the
  root. This document never uses it for `/`. The plan lists the renames.
- **A place** is the root, a top-level place, or a longer path (a `topic/1` record).

## 1. The statement

| Part | Value |
|---|---|
| Purpose | `CHILD_MARK = keccak256("efs/purpose/child-mark/1")` = `0x0c9529e9ba2f514b9c55e4fcd3b569a378863b403b03b5359c2f8bee7a4301f2` |
| Subject | the parent place |
| Role | the child place |
| Target | the child place again (a record, target kind 1) |
| Number | bit 0 says "pinned" (section 3) |

- Ids are in `EfsTopics`: `wordPageId` (a top-level place), `childId` and `pathId` (a longer path).
- **The position** is `Keys.position(CHILD_MARK, parent, child)`. Each author has one head there: never said, yes,
  "not this", or "I say nothing".
- **Homes and created folders have no marks.** An address's home has no parent path. A created folder
  (`files-directory/1`) is entered under a name.

**The purpose word is named once for good.** Three candidates:

| Word | For | Against |
|---|---|---|
| `efs/purpose/child-mark/1` (the working word) | Says what a place's list of these holds: its sub-folders. Sits beside `folder`, the purpose of a place's named entries. | A place can be shown as something other than a folder (an album). `folder` already has that flaw. |
| `efs/purpose/shown/1` | Says what the author states. | Says nothing about what is shown, or where. |
| `efs/purpose/child/1` | Short. | Child-ness is a fact of the ids, not what the author states. `files-child/1` already uses the word for something else. |

Not `pin`: this repository uses "pin" for code hashes and SDK versions, and v1 used PIN for placing a file.

## 2. The root

`ROOT = keccak256("efs/place/root/1")` =
`0x81e7cd723585d98f97fc0d866b6437b847896328a8301d77fac943899a0a96e4`

- **It is derived from its name and nothing else**: no Type id, no Realm, no chain. A path's id does not depend on
  the chain, and neither does the place above every path.
- **It is the parent of every top-level place.** `/humanode/` is marked at (`CHILD_MARK`, `ROOT`, page of
  `humanode`).
- **It needs no registration.** It is a constant, so it always exists.
- **It cannot be mistaken for anything else.** Its top 96 bits are not zero, so it is not an address's home (the
  test asserts it). A record id and a created subject's id are hashes of longer, differently shaped input.
- **Why not a record of a root Type.** It would have to be registered once per Realm before anything at the root, and
  its id would move with a Type id. A constant has neither problem.
- **Why not today's seed root folder.** Each Realm is seeded with a created folder (`files-directory/1`) whose id
  holds the seeder's address and a salt. It differs on every chain, so a mark at it could not be copied to another
  chain, and it is not above the one-word paths. What happens to it once `/` is this constant is a decision in the
  plan.
- **Registration means nothing at the root.** Every word ever used has a page, so `tesla` has one because
  `/cars/tesla/` exists. Only a mark says a word is a top-level folder.
- **No walk up a path reaches the root.** A path's records end at its first word: `RealmIndex._walk` and every
  reader that climbs a path stop at the top-level place. So every read that should include `/` adds the root
  itself, as one more level after the top-level place. That covers the walk on save (section 7.2), a setting
  resolved nearest folder first, and a breadcrumb.
- **Today** a mark at the root is admitted, because nothing judges marks. A tag at the root and a named file at the
  root are refused (codes 9 and 2; both tested). The plan gives files and marks the same root id.

## 3. The number

A BIND carries a strength from 0 to 65,535, and the number is the strength. An UNBIND of strength `s` states
`-1 - s`.

| Statement | Kind | Strength | Meaning |
|---|---|---:|---|
| Added by the walk on save | BIND | 0 | Shown while the author has data inside. The cascade may take it back. |
| Made on purpose (New folder, "show this folder here") | BIND | 1 | Pinned. Shown even when empty. Only the author's own act removes it. |
| "Not this" | UNBIND | 0 | Hidden for the author's readers (section 4). |

- **Zero or above is a yes, as for tags** ([TAG-DESIGN.md](../TAG-DESIGN.md)). A mark of number 0 shows.
- **Bit 0 of a BIND's strength is PINNED.** Every other bit is reserved and written as zero today.
- **A reader shows a mark whatever its strength.** It reads bit 0 and ignores the rest, so a later meaning for
  another bit never hides old marks.
- **A writer that changes the number changes bit 0 only** and carries the other bits over as it found them.
- **Only a mark whose strength is exactly 0 is the walk's to take back.** A mark with any other strength was made
  by a person, or by a client that knows a bit this one does not. The cascade leaves it (section 7.5).
- **Why one bit and not a second for "has data inside".** Whether the author has data inside is a fact the chain
  already holds (section 7.1). A stored copy would go stale the first time another client removed a file.
- **Why it must be set from the first mark.** If every mark were written 0, a folder made on purpose and a folder
  marked by a save could never be told apart again, and the cascade could not remove one without the other.

## 4. Hide, release, restore

- **"Not this" is an UNBIND.** It may be said about a folder the author never marked. In a lens, the first author
  in order whose head is yes or "not this" decides, so an earlier author's "not this" hides a later author's mark.
  A stranger's "not this" hides nothing.
- **"I say nothing" is a RELEASE.** The lens then falls through to the next author.
- **An author takes back their own mark with a RELEASE, never an UNBIND.** Released, the folder still shows when a
  later lens author marks it. Masked, it would not.
- **Showing again** is a BIND at the same position. It expects the revision of the author's own head, read raw
  (section 7.1). A lens read gives no revision for a released head.
- Every change is one admission with its own history entry, as for any statement.

## 5. What every reader checks

A mark is a sub-folder row only when all of these hold. A row that fails is not a sub-folder: skip it without an
error and never show it as broken.

1. **The lens decided yes.** Read with `LensReader.list(lens, CHILD_MARK, parent, cursor, budget, 1, basis)`. Policy 1
   makes an earlier author's "not this" hide the position.
2. **The target is the role**, and the target kind is 1 (a record).
3. **The role is the parent's child, by id.**
   - At the root: the role is a `topic-word/1` record.
   - Elsewhere: the role is a `topic/1` record whose body word 0 is the parent.
   - With the word already known: the role equals `childId(parent, wordPageId(word))`.
4. **The parent is a place**: the root, or a path the reader navigated to.

Also:

- **The row's name** is the child's word: the body of the word page (a `topic/1` record's body word 1 is its
  page). A display name is a label property, as for any place.
- **A page is not the whole list unless it says so.** `budget` is at most 256 entries. A short or empty page is not
  the end; `scanStatus` and `next` say where the list stands, as in every lens listing.
- **The list is in the order of each author's first statement.** Sorting by name is the reader's.
- **Counts are not row counts.** An author's list length includes hidden and released marks.

Why a reader must check: nothing on the current release judges a mark. The test
`test_current_release_admits_marks_a_reader_must_ignore` writes a mark that names a path which is no child, a mark
at a made-up parent, and a mark whose role is not its target. All are admitted and listed. The check costs nothing
extra, because a reader reads the child's record anyway to show its name.

## 6. The everyone view

**Today.**

- `TopicLookupReader.children(parent)` lists every registered child path. That is James's "every folder shows only
  in the everyone view". A stranger can register a thousand, and nothing there can be hidden.
- The backlink list, keyed by (`CHILD_MARK`, child), counts the marks that name a child, and how many stand now. It
  counts marks from any parent, junk included, so it is an upper bound. It cannot list the marks at one parent.
- The all-authors lists of a place are not kept for marks.
- **At the root there is no good source today.** The only public list is every word ever registered.

**With the lists of the first lasting release** (ruled: the same two lists as named entries): the marks at one
parent across all authors, and for each (parent, child) an exact count of who says yes now. The everyone view then
shows the folders somebody marks, with the count, unless a lens author says "not this".

## 7. The rules the SDK implements

Two clients that walk differently would show different trees, so these are rules, not advice. A reader never relies
on another writer having followed them.

### 7.1 Definitions

- **parent(X)** of a path X: the path one word shorter, or the root when X is a top-level place.
- **The chain of X**: the positions (parent(X), X), (parent(parent(X)), parent(X)) and so on. The last one is
  (`ROOT`, the top-level place). The writer adds it; no record leads there.
- **The author's own head** at a position is read raw: `LedgerViews.heads(ledger, keys)` with
  `key = Keys.binding(author, position)`. It gives the state (0 never set, 1 yes, 2 "not this", 3 released), the
  revision and the strength. A state above 3 is unknown to this spec: stop and write nothing.
  - One call takes at most `limits.maxReadIds` keys (64 today; read the limit, do not assume it). A longer chain is
    read in several calls.
  - **Never read the author's own head through a lens reader.** `LensReader.resolveManyAt` passes over a released
    head as it does one never set and gives no revision. A BIND written from that read expects revision 0, and the
    kernel refuses the whole publication (`E_CAS`). Tested:
    `test_the_walk_re_marks_a_released_level_from_raw_heads`.
- **The author has data at X** when at least one of the author's own lists at X has a live entry:
  named entries (`FOLDER`), tags (`TAG`), marks (`CHILD_MARK`). Each is one count:
  `TopicLookupReader.entryCount(author, purpose, X, false, basis)`, field `live`.
  - `live` counts yes heads only. A "not this" and a released entry are entries and are not data (tested).
  - A folder deep inside counts through the mark of the level in between, so the test is local to X.
  - **A count is usable only when its status is PRESENT and its coverage is COMPLETE.** Anything else means
    "unknown", and unknown is treated as "has data".
  - Whether a tag counts as data inside is with James. Until he answers, it does.

### 7.2 The walk on save

When a publication puts the author's data at a path P (a named entry at P, or a tag at P):

1. Read the author's own head at every position of P's chain, the root's included, raw and in batches (7.1).
2. Never set, or released: add a BIND of strength 0, expecting the head's revision.
3. Yes already, and its target is the child: add nothing, whatever its number.
   Yes already, but its target is not the child (a statement from before law 19, on a Realm upgraded from an
   earlier release): it is NOT marked, because every reader hides that row (section 5). Bind the child again at
   that head's revision.
4. "Not this" by the author: add nothing, and tell the caller which level is hidden. Only the person may unhide.
5. Put the marks in the save's own publication, after the path's registration.
6. When the marks and the save do not fit one publication, the marks go first, from the top level down, and the
   data last. A run that stops halfway then leaves marked folders with nothing in them yet, never data in a folder
   that does not show.

The walk does not stop at the first level that is already marked. A level above may be missing even when a level
below is present.

**The walk also repairs.** A client that finds the author's own live data at a place whose chain has an unmarked
level (never set, or released) runs the walk for that place. It need not wait for a save.

### 7.3 New folder

1. Register the path's missing records, earlier in the same publication.
2. BIND the mark (parent(X), X) with bit 0 set. If the author's mark is there with bit 0 clear, this is a change of
   number: the other bits are carried over.
3. Run the walk for the levels above X.

### 7.4 Unpin

Let `s` be the mark's strength with bit 0 cleared.

- The author has data at X, or `s` is not 0: BIND with strength `s` (a change of number). The folder stays shown.
- Otherwise (`s` is 0 and the author has no data at X): RELEASE, then run the cascade from parent(X).

### 7.5 The cascade when data is removed

When a publication makes one of the author's statements at a path P stop standing (a named entry or tag removed or
moved away), the same publication carries the cascade:

1. X = P.
2. X is the root, or the author has data at X (7.1, counting this publication's own actions, below): stop.
3. The author's mark (parent(X), X) is yes with strength exactly 0, and the publication itself makes no statement
   at that mark: add a RELEASE expecting its revision, set X = parent(X), go to 2.
4. Anything else (any other strength, hidden, released, never set, a mark the publication itself states, or a
   state this spec does not know): stop.

**Counting this publication's own actions.** The counts of 7.1 are the chain's, read before the publication. The
author has data at X when `live(X) + delta(X) > 0`:

- `live(X)` is the sum of the three counts of 7.1. Any of them unknown: the author has data (stop).
- `delta(X)` goes over every action of the publication whose subject is X and whose purpose is a named entry, a
  tag or a mark, in order:
  - a BIND at a position whose head is not a yes before it: +1;
  - an UNBIND or RELEASE at a position whose head is a yes before it: -1;
  - anything else: 0. A BIND over a yes (a change of number, a re-bind) adds nothing.
- "Before it" is the result of an earlier action of the same publication at the same position, else the author's
  head on the chain, read raw (7.1).
- The cascade's own releases count as they are added: the release of (X, child) is -1 at X.

What the publication adds counts as much as what it removes. The author's only file moves from `/a/b` to `/a/x` in
one publication: at `/a/b`, 1 - 1 = 0, so its mark is released. At `/a`, the chain's count is 1 (the mark of
`/a/b`), the release is -1 and the walk's new mark of `/a/x` is +1: 1, so `/a` stays. A writer that counted
removals only would release `/a` while `/a/x` holds the file. Tested for a move to a sibling, into a sub-folder and
up one level, and for a tag added where the last file is removed (`test/consumer/FolderCascade.t.sol`).

**One bounded step.** A publication has room for only so many releases. The cascade is a step: it releases the
deepest levels that fit, in order, and reports the place it had reached without examining it. That is not a
failure: an empty folder that still shows hides nothing.

- A later step is the same rule started at that place with no other actions, from a fresh read. It is safe on its
  own at any place and at any time, because it releases only "the author has no data here and their mark here is
  yes with strength 0". The repair of a half-finished cascade is therefore not a second rule, and any client may
  run it for any empty folder nobody pinned.
- **The one exception: a save sent in parts.** A save that does not fit one publication sends its marks first and
  its data last (7.2 step 6). Between the two, the marks stand over folders that hold nothing yet. A step of the
  cascade run then (by the same author's other client, or by a repair) releases them, and the data lands in a
  folder that does not show. So the part that carries the data must not rely on marks it read earlier. It does one
  of two things: reads them again and adds what is missing (the walk of 7.2, which returns nothing when all are
  there), or states the marks again expecting the revisions the first part left, so that a release in between
  makes the kernel refuse the part (`E_CAS`) and the writer plans it again. A contract does the same with
  `EfsFolders.walk` in the transaction that sends the data.
- At a home or in a folder made by name there is no mark to tidy. The step returns nothing there and reports no
  place to continue from, so a writer runs "remove, then cascade" the same way everywhere. On chain
  (`EfsFolders.cascade`) the same answer is given for any id that is not a shared place: a file's record, a
  mistyped id, an id nothing was published at. The step cannot tell a home from a mistake, so "nothing released"
  never proves the id was a place.
- Nothing planned from an earlier read is ever sent later. What did not ride with the removal is computed again.

Rules on the reads:

- The counts and heads are read at the latest admission, immediately before the publication is built. Never from an
  older cached basis.
- A count that is not PRESENT and COMPLETE stops the cascade (7.1): never release on unknown.
- The step's releases ride in the same publication as the removal. A release is never sent from counts read
  earlier.

So an emptied folder nobody pinned stops showing for that author, level by level, and a pinned one stays.

On chain this is `EfsFolders.cascade(places, author, place, others, maxLevels)`: `others` is the publication's other
actions, the library does the count, and `next` is the place a later step starts from (0 when the cascade ended by
its own rule). The SDK's plans carry the same step, and its repair is the same step from a fresh read.

**What can still go wrong, and what it costs.** The RELEASE is guarded by the mark's own revision, not by the
counts. One author with two clients: client 1 saves a new file into `/a/b/` (the mark is already yes, so it writes
none) in the moment between client 2's reads and client 2's publication, which removes the last old file and
releases the mark of `/a/b/`. Both are admitted. The new file then sits in a folder that does not show for its own
author. Nothing on the chain can refuse this today. The damage is one missing mark: no data is lost, the file is
still reachable by its path, and the author's next save at or below that folder, or any client that runs the
repair in 7.2, restores it. The rules above keep the window as short as the time between a client's reads and its
publication.

### 7.6 Removing a folder

Two different acts. The client names them differently.

- **Hide it:** UNBIND (parent(X), X). Nothing inside is touched. A RELEASE takes it back.
- **Remove what is mine in it:** release the author's own entries, tags and marks inside X, deepest first, found
  through the author's own lists. Release the author's mark of X **last**, whatever its strength: this is the
  person's own act. Then run the cascade from parent(X). It may take several publications. Because X's own mark
  goes last, a run that stops halfway leaves X shown with what remains, never data inside a folder that no longer
  shows.
- **X's own mark is not released while the author has data at X**, counting the publication's own actions (7.5).
  A writer that asks for it gets a refusal, not a release: on chain `EfsFolders.removeOwnMark` reverts
  `E_FOLDERS_HAS_DATA`. To put a full folder out of sight, hide it.
- A list of any length is paged, never refused for its length: `EfsFolders.releaseMine` returns what one call
  read, whether there is more, and where to go on. A continuation is refused once the list has changed, so the
  list is read to its end before the releases are sent.
- Neither touches another author's statements.

### 7.7 Order inside a publication

Registrations first, then the statements. The first lasting release will refuse a mark whose child was not
registered strictly before it, as a tag's topic is refused today. Which error an SDK sees (places release): a yes
about a child that is not registered yet is the kernel's `E_TARGET_MISSING(leaf, target)`, raised before any law
runs; a first "not this" about one is `E_FILES_FINAL(18, leaf)`.

## 8. Cost on the current release

**Since the gas model has rows for marks, the SDK prices a mark with them, not with the `PROPERTY` rows below.** The
index now keeps the two lists a named entry has for a mark (everyone's marks at a parent, and everyone who marked or
refused one child), so a first mark costs more than the table below says, and the test this section cites no longer
exists. The rows, the rule that selects them and how they were measured are in
[tools/RELEASE.md](../../tools/RELEASE.md), "Folder marks"; `gas/model.json` `method.keys` and `method.lists` carry
the rule. In short, on prague (measured on the branch that added the rows; a publication of that one statement by an
author who has written before is the row, its first use and the shared terms on top of `fixed`):

| Statement | The author's head before | Row | Row, prague |
|---|---|---|---:|
| A first yes (the walk, New folder), nobody has stated anything about the child there | never set | `bindMarkFreshTopic` (`bindMarkFreshRoot` for a top-level folder) | 391,788 (362,431) |
| A first yes, another author has | never set | `bindMarkSecondAuthorTopic` (`...Root`) | 337,731 (308,398) |
| A first "not this", nobody has stated anything about the child there | never set | `unbindMarkLoneTopic` (`...Root`) | 326,692 (297,335) |
| A hide: a first "not this" about a child another author marked | never set | `unbindMarkLoneSecondAuthorTopic` (`...Root`) | 254,032 (234,311) |
| Added to a first statement when the author's own list at the parent is empty (when its next entry opens a word: 1, 6, 11, ... entries) | | `lists.ownNew` (`lists.ownOpen`) | 11,503 (19,100) |
| Added to it when it files and the shared list at the parent is empty (opens a word: 1 entry, or a multiple of 5) | | `lists.postingNew` (`lists.postingOpen`) | 11,771 (17,100) |
| A change of number (pin, unpin) | yes | `bindMarkNumberChange` | 152,377 |
| "Not this" on a yes | yes | `unbindMark` | 156,871 |
| Release of a yes (the cascade), or of a first "not this" | yes, or "not this" | `releaseMark` | 155,551 |
| Yes again (after a release, or after a "not this" that followed a yes) | released or "not this", was yes once | `restoreMark` | 185,407 |
| Yes after a first "not this" | "not this", never yes | `bindMarkAfterNo` | 228,581 |

Whole publications, measured on prague: the walk of a new five-word path (five first marks) 2,314,328; a file saved
into a new four-word folder with its four marks 3,284,683; a new folder (its word page, its path record and its
pinned mark) 1,305,816. The model predicts each within 2.1%. The Glamsterdam and Shanghai figures come with the
regenerated model.

What follows is the earlier measurement, from before the index kept lists for marks. It is kept for the record.

**A mark statement costs what the same statement costs at `PROPERTY`.** Both are purposes nothing judges and no
all-authors list is kept for. `test_a_mark_statement_costs_what_a_property_statement_costs` asserts it for each
statement below: the same kernel floor, and the same gas within 100 (measured 12 apart). So the SDK prices a mark
with the gas model's `PROPERTY` rows. The vectors carry this table (`pricing`).

| Statement | The author's head before | Planner row | Model, prague | Measured, prague |
|---|---|---|---:|---:|
| A first yes (the walk, New folder) | never set | `bindPropertyFresh`, `first: true` | 630,027 | 629,459 |
| A change of number (pin, unpin) | yes | `bindPropertyRebind` | 481,357 | 438,554 |
| "Not this" on a yes | yes | `unbindProperty` | 428,997 | 428,465 |
| Release of a yes (the cascade) | yes | `releaseProperty` | 427,763 | 427,195 |
| Yes again (after a release, or after a "not this" that followed a yes) | released or "not this", was yes once | `restoreProperty` | 460,437 | 456,940 |
| A first "not this" | never set | **no row**: use `bindPropertyFresh`, `first: true` | 630,027 | 562,872 |
| Yes after a first "not this" | "not this", never yes | `bindPropertyAfterNo` | 494,610 | 488,740 |
| Release of a first "not this" | "not this", never yes | `releaseProperty` | 427,763 | 409,856 |

- "Model" is the planner's execution gas for a publication of that one statement
  (`tools/gas-plan.mjs` over `gas/model.json`; later statements with one entry at the place). "Measured" is the
  `execute` frame's gas, every account cooled, logged and not asserted. The two first-statement rows are for an
  author that has published, in a Realm that already holds a statement
  (`test/readers/FirstStatementCost.t.sol`); the other rows are from the test named above.
- **Two statements have no honest row today.**
  - **A change of number.** `bindPropertyRebind` is measured on a change of target, which a change of number is
    not. It over-prices by about 43k. Safe to use; the refit adds a row.
  - **A first "not this".** No `PROPERTY` row exists. `bindPropertyFresh` is the row to use: the kernel floor is
    the same (asserted). It over-prices by about 67k.
- **Two things add to a first statement, each once.** An author's first publication ever adds 17,088 (the
  planner's `firstWrite`, which carries 11,786 of it). The Realm's first statement, whoever makes it, adds 60,179:
  the index's bitmap store attaches. The test named above measures its first rows in exactly that state, so it
  logs 706,726 and 640,139 for them. An earlier version of this section read that as first statements running
  11% above the model. They do not: [first-statement-cost.md](first-statement-cost.md) takes it apart. The
  planned gas (843,396 for a first yes) covers both additions.
- **A mark's cost moves with how many marks the author has at the parent.** The row is measured on none. With
  two to five it is about 11k less; with exactly one, 5k more; with six, 8k more.
- On Glamsterdam and Shanghai the same rows apply. By the model a first yes is 2.23M all gas on Glamsterdam and
  0.66M on the Shanghai target.

| Walks, by the model | Today | Glamsterdam, all gas |
|---|---:|---:|
| Four first marks added to a save (a file in a depth-4 folder, nothing marked) | 1.34M | 5.32M |
| Five first marks alone | 1.95M | 7.45M |

With the all-authors lists of the first lasting release a first mark costs more: about 80k today and about 330k
on Glamsterdam (a named entry's figures; to be measured).

## 9. Not decided

- **The name of the purpose word**: James confirms. The working word is `efs/purpose/child-mark/1`.
- **Whether a tag at a place counts as data inside it** (tag a photo "cats" and `/cats/` shows as a folder in your
  view): with James. Here it does.
- **Whether a setting at a place counts as data inside it.** Here it does not.
- **Whether a reader should hide a strength-0 mark whose author has no data at the child.** The stated meaning of
  0 is "shown while the author has data inside", and a walk that stopped halfway (7.2 rule 6) or a missed cascade
  leaves such marks. It needs no chain change. It costs a reader three counts per strength-0 row, for the author
  who decided the row. It does not catch a chain of stale marks: each stale mark is live data at the level above
  it, so only the deepest one fails the test. Catching the rest means walking down to the bottom of every row.
- **Lists of "this place and below" for marks** (an author's whole folder tree in one list). They would cost about
  35k per level on every first mark. They can only be decided at genesis. The plan recommends against.
- **Aliases.** A mark does not follow `same` between two places: a child's id fixes its parent.
- **A mark that names a path which is not a child.** Readers ignore it today. Whether it should ever mean a
  shortcut is open, and the first lasting release refuses it.
- **The order of sub-folders** beyond "by name".
- **The gateway's folder listing** for a shared path.
- **For James:** what may sit at the root, and whether top-level names are ever kept for other data (the plan,
  item 1).

Decided since the first draft (integration owner, reversible by James): the root's id is a bare constant; the
first lasting release keeps the same two all-authors lists for marks as for named entries; its law does not judge
the number.
