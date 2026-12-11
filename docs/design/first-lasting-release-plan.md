# The first lasting release: a scoped plan

**Status (2026-12-10): being built on the branch `fable/2026-12-10-places-release`.** Landed there so far: item 1's
root constant and the named entry at the root, item 2 (the mark laws, codes 17 to 19) and item 3 (the two
all-authors lists for marks, and the everyone view of them). The integration owner
ruled the open points of items 1 to 3 on the recommendations (reversibly by James); item 4 (names) waits. It lists what must be in the release that creates the first
Realm whose data is kept, with a size for each item and the decisions each one needs. The current release is
unchanged by it.

## The answer first

- **Six items change the laws or the lists of a Realm, so they ship together, in the release that creates the first
  lasting Realm.** They are: the root, the mark laws, the mark lists, the name characters, the gas refit, and the
  small items already owed.
- **Two design notes await James** (posting keys and copied authorship; Type versions and families). They gate the
  freeze. Whether they also gate the first lasting Realm is his decision.
- **Why together and not later.** A validator cannot refuse a statement after the fact, and a list built later
  inherits history as it was admitted ([INDEX-BUILD.md](../INDEX-BUILD.md) section 2.2). A Realm that runs a week
  without the mark laws keeps that week's junk for good. The lists of the genesis store cannot be widened later
  either: nobody can build into that store (same section).
- **Every item changes the release digest and needs a new Realm.** None applies to a Realm already deployed.

Sizes: **S** is one or two source files and their tests. **M** is several files, a reader or vectors, and a
gas-model row. **L** needs a design round before code.

Ruled by the integration owner on 2026-12-10, reversible by James: the root's id is a bare constant; marks keep the
same two all-authors lists as named entries (item 3, option A); the mark law does not judge the number.

## 1. The root (M)

The spec is [folder-marks.md](folder-marks.md) section 2: `ROOT = keccak256("efs/place/root/1")`, the place `/`.

**What changes**

- `Keys` (or `EfsTopics`) names the constant. Vectors move from `folder-marks.json` into the release's set.
- The files law, code 2: a named entry's parent may be `ROOT`. This is James's ruling of 2026-12-08, "Files may
  sit at the root".
- The mark laws accept `ROOT` as a parent (item 2).
- **No walk up a path reaches the root**, in the index or in any reader: a path's records end at its first word.
  That stays. Each read that should include `/` adds it as one more level: the walk on save, a setting resolved
  nearest folder first, a breadcrumb. The readers that resolve settings get a test that `/` is the last level.
- Lists of "this place and below" do not get a root level. Every tag in the Realm is below the root, so every tag
  would pay for one more entry and nobody could page the result.
- The gateway does not serve shared paths today (it answers 501 for them). Serving `/` and shared paths, with
  named entries as files and marks as folders, is a piece of work of its own (M) that this item makes possible.
- The gas model: no new row. A named entry at the root prices as one at a path.

**What may sit at the root**

| Statement at `/` | Today | Recommended | Who decides |
|---|---|---|---|
| A named entry (a file) | refused, code 2 | yes | James ruled yes, 2026-12-08 |
| A mark (a top-level folder) | admitted, unjudged | yes | integration owner: yes |
| A setting (a `PROPERTY` whose subject is the root) | admitted, unjudged | yes. James ruled settings nearest folder first, and `/` is the last folder | integration owner: yes |
| A tag | refused, code 9 | no. It would mean "this thing is about everything". Refusing costs nothing and can be relaxed in a later Realm | James |

**How the seeded root folder goes.** Today two things still stand beside `ROOT`: every deploy publishes a root
folder (a `files-directory/1` record holding the seeder's address and a salt, plan step `G22.root`) and binds the
sample files in it, and the gateway is constructed with that record's id (`ROOT_DIRECTORY`, also the deployment
record's `seed.root`). Nothing on chain registers `ROOT`, so nothing has to be migrated; the seeded folder is
retired by no longer making it, in the regeneration that ends this plan:

1. The seed stops publishing the root folder. The sample files are bound at `ROOT` with FOLDER statements by the
   fixture principal, and the seed's first statement is the one that makes the Realm's first position.
2. The gateway loses `ROOT_DIRECTORY`. `/~efs/o/<id>` goes on serving any folder record by id, so a link to an
   old seeded folder on an existing chain still opens it as an ordinary folder.
3. `efs-deployment.json` loses `seed.root` and `expected.root`; the SDK and the client read `ROOT` as a constant
   from the vendored bundle.
4. A chain deployed before this (Testnet 5 under the current release) keeps its seeded folder as what it is, a
   folder its seeder made. It is not `/` there or anywhere: no upgrade step moves its entries to `ROOT`, and
   the people who filed there re-file at `ROOT` if they want them at `/`.

Until that regeneration the gateway and the deployment record still name the seeded folder, and the documents that
say "the Realm's root `files-directory/1` record" describe the current release.

**The renames.** "Root" today names a top-level place in comments and documents. After this item "the root" means
`/` only, and a one-word path is "a top-level place".

- Comments only, no bytes of any id: `src/lib/EfsTopics.sol` (lines 9, 53, 106, 214), `src/index/RealmIndex.sol`
  (583, "a root word"), `src/profiles/FilesFinalValidator.sol` (84 to 86), `src/interfaces/Readers.sol` (255, 433),
  `src/readers/TopicLookupReader.sol` (67, 344, "root row"), `src/profiles/TopicWordRule.sol` (9),
  `src/profiles/TopicProfile.sol` (12, 145), `src/profiles/TopicTypes.sol` (110).
- Documents: `docs/DESIGN.md` section 12.5 (lines 1453, 1536, 1547, 1600, 1601) and `docs/TAG-DESIGN.md`
  (56, 86, 401).
- **One rename would move an id, and is not made** (ruled by the integration owner, 2026-12-10). The description
  of `topic-word/1` reads "a word's page and the root-level topic /<word>" (`src/profiles/TopicTypes.sol` line 63
  and `tools/deploy-plan.mjs`). A Type's description is inside its id. Changing it would give `topic-word/1` a new
  id, and with it `topic/1` and every word, path, tag and mark, so the same path would have a different id from one
  Realm to the next and an existing Realm could not follow. The string stays as it is. It is also not wrong under
  the new words: a topic at the root level is a top-level place. The renames are comments and documents only; no
  id moves.
- Not renamed: `files-root/1` (a file's root record), `EfsFiles.rootSeed` and the gateway's `ROOT_DIRECTORY`
  (the seed folder, decision 1 below).

**Decisions**

1. **One root or two (James).** Today each Realm is seeded with its own root folder, a created folder whose id
   holds the seeder's address and a salt. The gateway and the deployment record point at it. With `ROOT`, `/` is one
   place with one id on every chain. My recommendation: `ROOT` is `/`. The seeded folder is no longer created, and
   the gateway's `ROOT_DIRECTORY` setting and the deployment record's `root` go away. The alternative keeps the
   seeded folder as `/` and leaves shared paths with nothing above them. Then a top-level folder cannot be marked,
   and the root's id differs per chain.
2. **Tags at the root (James).** Recommend no (the table above).
3. **Top-level names kept for other data (James's own open point, 2026-12-08).** Nothing in this plan reserves a
   name. If `/addresses/`, `/ens/` or `/blocks/` are ever to show other data, the list of reserved words belongs in
   the word rule before the first lasting Realm, or those names can be taken first by anyone.

## 2. The mark laws (S)

New codes in `FilesFinalValidator`, for purpose `CHILD_MARK`. Codes 1 to 16 are in use.

| Code | Law | Applies to |
|---|---|---|
| 17 | The parent is `ROOT`, or a `topic/1` or `topic-word/1` record registered strictly before the statement. | An author's first statement at the position, yes or "not this" |
| 18 | The role is the parent's child. At `ROOT`: a `topic-word/1` record registered strictly before. Elsewhere: a `topic/1` record registered strictly before, whose body word 0 is the parent. | The same |
| 19 | The target is the role. | Every BIND |

- Code 18 is the integration owner's "a first 'not this' names a registered child", and the same law for a first
  yes.
- A position never changes, so 17 and 18 are checked once per author and position. A later re-bind pays for code
  19 only.
- Code 17 is implied by code 18 everywhere but at the root (a `topic/1` child's parent is registered before it).
  It is kept as a code of its own so a refusal names the reason.
- Cost: two record reads on a first statement, a few thousand gas. No new storage.
- Tests: each code refused and admitted, live and from history, in the style of `HeadLaw.t.sol`. The
  `current_release` tests of `FolderMarks.t.sol` flip from "admitted" to "refused".
- The SDK's reader checks stay (folder-marks.md section 5). A reader may be pointed at a Realm without the laws.
- **The law does not judge the number** (ruled). A law that refused the reserved bits would have to be replaced, in
  a new Realm, to give any bit a meaning later. Unjudged, the bits stay usable; the spec makes readers ignore them
  and writers carry them over.

## 3. The mark lists at genesis (S)

Kept for marks today, as for every purpose: each author's own list at a place, the history of each head, and the
backlink list by (purpose, target). Not kept: the two all-authors lists of a place.

**Ruled: option A.**

| Option | What a first mark also writes | Cost per first mark | What the everyone view gets |
|---|---|---|---|
| **A (ruled): the same two lists as named entries** | `place` and `position-authors` | about +80k today, about +330k on Glamsterdam (a named entry's figures; to be measured) | Marked children of a place, in order, with an exact count of who says yes. The existing readers, with one purpose gate widened. |
| B: `place` only | `place`, with a filing rule of its own | roughly half of A (one list, not two; to be measured) | The same list. The count comes from the backlink list, which is exact only because code 18 holds. |
| C: none | nothing | 0 | Below the root: every registered child plus the backlink count. At the root: nothing usable. |

- **Which family, given one spare id: none is needed.** The keys of `place` and `position-authors` already hold the
  purpose or the position. Option A is one condition in `RealmIndex` (`_authorsList` and `_firstStatementLists`).
  The spare id stays spare.
- **Why A and not B.** A validator's law is never a source of facts for the index (INDEX-BUILD section 4.3). B's
  count would be right only while a law holds, and wrong in any Realm or build where it did not. A's count is
  right by construction.
- **Why not C.** The root has no list of children, so an everyone view of `/` would have to page every word ever
  registered.
- **No "this place and below" lists for marks.** They would cost about 35k per level on every first mark, to answer
  "an author's whole folder tree in one list", which no screen needs today. They cannot be added to this store
  later. A later generation can keep them in a new store, built from history, and with the laws of item 2 in place
  from genesis that history is clean.
- Also in this item: `TopicEveryoneReader` accepts the purpose for an exact place; a gas-model row for a first mark;
  the vectors.

## 4. The name characters (S to build, a decision first)

- Refused today by `files-name/3`: `/ \ # ? % < > " | : * ;`, every control character, U+2028 and U+2029, the
  noncharacters, the whole names `.` and `..`, and the `~efs` prefix. (A trailing `.` on any other name is admitted since 2026-12-10.)
- The integration owner's reading of James's link ruling (2026-12-08) adds `@ $ ! = ( ) [ ] ' , & +` and a leading
  `~`, so every character a link reserves stays free as a delimiter. James marked the list "to be revisited before
  the freeze".
- **Folder words already refuse all of these.** A word (`topic-word/1`) allows only `a` to `z`, `0` to `9`, `-`,
  `_` and `.` of ASCII (ruled 2026-11-26; QUESTIONS-FOR-JAMES 51). So the open list is about file names only. A
  folder's display name with capitals or spaces is a label, not its word.
- A change is a new name Type (`files-name/4`): a new Type id, so new ids for every name, and a new validator pin.
- Build: the rule, its vectors, the SDK's copy of the grammar.

**Decisions (James):** the final refused list for file names; what a person sees when a name they type is refused
(the ruling says a plain id plus a display name).

## 5. The gas refit (L)

Already owed, and it gates Sepolia ([tools/RELEASE.md](../../tools/RELEASE.md), "Owed after this release", item 1).
Its scope there: the kernel's memory growth, the posting store's words, the name constant, the Glamsterdam figures
checked on a chain, and `kernelTail`.

Added by this work:

- **Three terms a lone first statement can pay that its row does not carry**
  ([first-statement-cost.md](first-statement-cost.md), measured). The store's attach, once per Realm: 60,179, no
  term today. The author's first publication: 17,088, where the model says 11,786. The state of each list the
  statement files in: up to 17k a list on Prague, where each row is measured in one state (a lone tag at an
  untouched place is 3.3% above its row). The rows themselves are right to 0.1% in the state they were measured
  in. An earlier version of this item read the first two as an 11% gap in first statements. The note proposes
  the terms; the first of them is best removed by having the deploy's seed make the Realm's first statement,
  which is a change to the seed and so belongs to this release.
- **Rows that do not exist:** a change of number at `PROPERTY` (the re-bind row over-prices it by about 43k), and a
  first "not this" at `PROPERTY`. Marks need both, under their own purpose once item 3 gives them lists.
- A row for a first mark with the lists of item 3, and for the cascade's release.
- **`LensReader.list` has no row** (found by the SDK dev). Its cost per entry grows with the lens. Their figures on
  the fixture: about 74k per entry at 1 author, 163k at 8, 566k at 32, 1.26M at 64. They ask for
  `reads.recommended` per lens size. These figures are theirs; the refit measures its own.

No decision needed. It is a new model schema and an SDK re-vendor.

## 6. The two design notes awaiting James (L each)

Both are drafts in the planning vault, reviewed, not adopted. Each ends with his choices.

- **Posting keys and copied authorship.** Signed publication that survives a copy to another chain; one identity
  with several scoped keys, rotation and revocation. Touches what a person signs, which is a one-way door per
  record.
- **Type versions and families.** A compatible and an incompatible revision of a Type found together and by exact
  id; creator-declared lists; the reference cap of 8 (RELEASE.md item 6).

Not sized further here: each is a design round, then a kernel or registry change, then every vector.

**Decision (James):** whether the first lasting Realm waits for them. Marks do not depend on either. A Realm
created before them keeps records that were not signed for copying.

## 7. Small items already owed (S each)

RELEASE.md, "Owed after this release", items 2 to 5 and 7: the lock's comment in `ILedgerHot`; the bytes gate over
the OpenZeppelin units; a test for `efs-upgrade`'s target refusal; `efs-deploy` tests that fail instead of skip in
CI; the lock-at-rest checks in `efs-deploy` verify. No decision.

## 8. The signed lane stays off for Testnet 5

Ruled by the integration owner on 2026-12-10: the Testnet 5 Realm runs with the native lane only. Two things to
keep straight when it is turned on later. A capability bit set in a Realm (b1) says the lane is allowed; it is not
the signed path having been exercised on that chain: only a signed publication admitted there shows that. And
`tools/RELEASE.md` K-1 is still open: a Realm with the signed lane cannot be frozen with the canary the design
names. K-1 is to be closed, and the session-key question ruled, before the first Realm meant to last is given the
bit (layer check, G6).

## What James must decide

1. Is `/` one place for everyone on every chain (recommended), or each Realm's own seeded folder as today?
2. May a thing be tagged at the root? Recommended: no.
3. Are any top-level names kept for other data (`/addresses/`, `/ens/`, `/blocks/`)? If yes, which, before the
   first lasting Realm.
4. The final list of characters a file name refuses.
5. Does the first lasting Realm wait for the two design notes?
6. Is the Testnet 5 Realm kept? The integration owner has asked. If it is kept, items 1 to 3 must ship before it
   is created.
7. The name of the mark's purpose word (working word: `efs/purpose/child-mark/1`).
8. Does tagging a thing at a path count as data inside it, so the path shows as a folder in the tagger's view?
   The spec says yes until he answers.

These are also in [QUESTIONS-FOR-JAMES.md](../QUESTIONS-FOR-JAMES.md), 55 to 58.

## Order of work once decided

1. The root and the mark laws, with their tests and the renames (items 1 and 2).
2. The lists and the reader gate (item 3).
3. The name Type, if the list changes (item 4).
4. The gas refit over the result (item 5), then the release and the SDK re-vendor.

Items 6 and 7 run beside these and merge before the release is cut.
