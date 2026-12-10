# Folder marks: the statement that shows a sub-folder in its parent

**Status (2026-12-10).** The integration owner ruled, reversibly by James: a folder mark is a statement of a purpose
of its own. This document is the spec of that statement. Everything in it works on the current release with no
contract change: [`test/readers/FolderMarks.t.sol`](../../test/readers/FolderMarks.t.sol) runs it, and
[`test/vectors/folder-marks.json`](../../test/vectors/folder-marks.json) holds the ids for the SDK. The purpose word
and the root place id are proposals until the integration owner confirms them. The laws and lists that a lasting
Realm needs are in [first-lasting-release-plan.md](first-lasting-release-plan.md); none of them is built.

How the choice was made (a tag at the parent, a named entry, or this) is not repeated here. The comparison and its
independent review are with the integration owner.

## In plain words

- **A folder at a shared path is the path.** `/humanode/projects/` exists once someone registers it, for everyone,
  empty or not. Nobody owns it.
- **Whether it shows in `/humanode/` is each author's own statement: a mark.** A reader sees a sub-folder when an
  author in their lens marks it and no earlier author in the lens says "not this".
- **James's rule (2026-12-08):** a sub-folder shows for a lens when a lens author pinned it there or has data
  inside it; a pinned folder shows even when empty; every folder shows only in the everyone view. The chain does not
  work out "has data inside". The client writes the marks: one when a person makes a folder, and one per level on a
  save, up to the root. This is what v1 settled on (ADR-0038), on v2's records.
- **A mark costs about 0.63M gas at any depth** (2.23M on Glamsterdam). A first save into a new depth-5 folder adds
  about 1.3M to 1.7M for its marks.

## 1. The statement

| Part | Value |
|---|---|
| Purpose | `SUBFOLDER = keccak256("efs/purpose/subfolder/1")` = `0xd49ef1bedf006cf50b1c57805c61a000e9925e634e49c1c5aea1d0a902c84018` |
| Subject | the parent place |
| Role | the child place |
| Target | the child place again (a record, target kind 1) |
| Number | bit 0 says "pinned" (section 3) |

- **A place** is the root place (section 2), the page of a word (a one-word path such as `/humanode/`), or a
  `topic/1` record (a longer path). Ids are in `EfsTopics`: `wordPageId`, `childId`, `pathId`.
- **The position** is `Keys.position(SUBFOLDER, parent, child)`. Each author has one head there: never said, yes,
  "not this", or "I say nothing".
- **Homes and created folders have no marks.** An address's home has no parent path. A created folder
  (`files-directory/1`) is entered under a name.

**The purpose word is named once for good.** Three candidates:

| Word | For | Against |
|---|---|---|
| `efs/purpose/subfolder/1` (my pick) | Says what a place's list of these holds: its sub-folders. Sits beside `folder`, the purpose of a place's named entries. | A place can be shown as something other than a folder (an album). `folder` already has that flaw. |
| `efs/purpose/shown/1` | Says what the author states. | Says nothing about what is shown, or where. |
| `efs/purpose/child/1` | Short. | Child-ness is a fact of the ids, not what the author states. `files-child/1` already uses the word for something else. |

Not `pin`: this repository uses "pin" for code hashes and SDK versions, and v1 used PIN for placing a file.

## 2. The root place

`ROOT = keccak256("efs/place/root/1")` =
`0x81e7cd723585d98f97fc0d866b6437b847896328a8301d77fac943899a0a96e4`

- **It is derived from its name and nothing else**: no Type id, no Realm, no chain. A path's id does not depend on
  the chain, and neither does the place above every path.
- **It is the parent of every one-word path.** A top-level folder `/humanode/` is marked at
  (`SUBFOLDER`, `ROOT`, page of `humanode`).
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
- **Today** a mark at the root is admitted, because nothing judges marks. A tag at the root and a named file at the
  root are refused: the release has no root place (codes 9 and 2). The plan gives files and marks the same root id.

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
- **Showing again** is a BIND at the same position, with the head's revision as the expected revision.
- Every change is one admission with its own history entry, as for any statement.

## 5. What every reader checks

A mark is a sub-folder row only when all of these hold. A row that fails is not a sub-folder: skip it without an
error and never show it as broken.

1. **The lens decided yes.** Read with `LensReader.list(lens, SUBFOLDER, parent, cursor, budget, 1, basis)`. Policy 1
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
- The backlink list, keyed by (`SUBFOLDER`, child), counts the marks that name a child, and how many stand now. It
  counts marks from any parent, junk included, so it is an upper bound. It cannot list the marks at one parent.
- The all-authors lists of a place are not kept for marks.
- **At the root there is no good source today.** The only public list is every word ever registered.

**With the lists of the first lasting release:** the marks at one parent across all authors, and for each (parent,
child) an exact count of who says yes now. The everyone view then shows the folders somebody marks, with the count,
unless a lens author says "not this".

## 7. The rules the SDK implements

Two clients that walk differently would show different trees, so these are rules, not advice. A reader never relies
on another writer having followed them.

### 7.1 Definitions

- **parent(X)** of a path X: the path one word shorter, or the root place when X has one word.
- **The chain of X**: the positions (parent(X), X), (parent(parent(X)), parent(X)) and so on, ending at
  (`ROOT`, the first word).
- **The author has data at X** when at least one of the author's own lists at X has a live entry:
  named entries (`FOLDER`), tags (`TAG`), marks (`SUBFOLDER`). Each is one count:
  `TopicLookupReader.entryCount(author, purpose, X, false, basis)`, field `live`. A folder deep inside counts through
  the mark of the level in between, so the test is local to X.

### 7.2 The walk on save

When a publication puts the author's data at a path P (a named entry at P, or a tag at P):

1. Read the author's own head at every position of P's chain, in one call (`LensReader.resolveManyAt` with the
   author as the only lens entry).
2. Never said, or released: add a BIND of strength 0, with the head's revision as expected.
3. Yes already: add nothing, whatever its number.
4. "Not this" by the author: add nothing, and tell the caller which level is hidden. Only the person may unhide.
5. Put the marks in the save's own publication, after the path's registration.

The walk does not stop at the first level that is already marked. All levels come from one read, and a level above
may be missing even when a level below is present.

### 7.3 New folder

1. Register the path's missing records, earlier in the same publication.
2. BIND the mark (parent(X), X) with bit 0 set. If the author's mark is there with bit 0 clear, this is a change of
   number.
3. Run the walk for the levels above X.

### 7.4 Unpin

- The author has data at X: BIND with bit 0 cleared (a change of number). The folder stays shown.
- Otherwise: RELEASE, then run the cascade from parent(X).

### 7.5 The cascade when data is removed

When a publication makes one of the author's statements at a path P stop standing (a named entry or tag removed or
moved away), then, counting the publication's own actions:

1. X = P.
2. X is the root, or the author still has data at X: stop.
3. The author's mark (parent(X), X) is yes with bit 0 clear: RELEASE it, set X = parent(X), go to 2.
4. Anything else (pinned, hidden, or no mark): stop.

So an emptied folder nobody pinned stops showing for that author, level by level, and a pinned one stays.

### 7.6 Removing a folder

Two different acts. The client names them differently.

- **Hide it:** UNBIND (parent(X), X). Nothing inside is touched. A RELEASE takes it back.
- **Remove what is mine in it:** release the author's own entries, tags and marks inside X, deepest first, found
  through the author's own lists. Release the author's mark of X **last**, pinned or not. Then run the cascade from
  parent(X). It may take several publications. Because X's own mark goes last, a run that stops halfway leaves X
  shown with what remains, never data inside a folder that no longer shows.
- Neither touches another author's statements.

### 7.7 Order inside a publication

Registrations first, then the statements. The first lasting release will refuse a mark whose child was not
registered strictly before it, as a tag's topic is refused today.

## 8. Cost

From the gas model; a mark is priced with the constant `bindPropertyFresh`, which it matches exactly on the current
release (690,206 gas both, measured in one harness).

| | Today | Glamsterdam, all gas |
|---|---:|---:|
| One first mark alone, any depth | 0.63M | 2.23M |
| Four marks added to a save (a file in a depth-4 folder, nothing marked) | 1.34M | 5.32M |
| Five marks alone | 1.95M | 7.45M |

With the all-authors lists of the first lasting release a first mark costs more: about 80k today and about 330k
on Glamsterdam, if it keeps the same two lists as a named entry (the plan, item 3; to be measured).

## 9. Not decided

- **The purpose word and the root place id**: proposed here; the integration owner confirms.
- **Whether a setting at a place counts as data inside it.** Here it does not.
- **Lists of "this place and below" for marks** (an author's whole folder tree in one list). They would cost about
  35k per level on every first mark. They can only be decided at genesis. The plan recommends against.
- **Whether a law should refuse the reserved bits of the number.** The plan recommends against.
- **Aliases.** A mark does not follow `same` between two places: a child's id fixes its parent.
- **A mark that names a path which is not a child.** Readers ignore it today. Whether it should ever mean a
  shortcut is open, and the first lasting release refuses it.
- **The order of sub-folders** beyond "by name".
- **The gateway's folder listing** for a shared path.
- **For James:** whether top-level names are ever reserved for other data; whether tags are allowed at the root.
