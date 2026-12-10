# The first lasting release: a scoped plan

**Status (2026-12-10): a plan. Nothing here is built.** It lists what must be in the release that creates the first
Realm whose data is kept, with a size for each item and the decisions each one needs. The current release is
unchanged by it.

## The answer first

- **Six items change the laws or the lists of a Realm, so they ship together, in the release that creates the first
  lasting Realm.** They are: a root place, the mark laws, the mark lists, the name characters, the gas refit, and the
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

## 1. A root place (M)

The spec is [folder-marks.md](folder-marks.md) section 2: `ROOT = keccak256("efs/place/root/1")`.

**What changes**

- `Keys` (or `EfsTopics`) names the constant. Vectors move from `folder-marks.json` into the release's set.
- The files law, code 2: a named entry's parent may be `ROOT`. This is James's ruling of 2026-12-08, "Files may
  sit at the root".
- The mark laws accept `ROOT` as a parent (item 2).
- Lists of "this place and below" do not get a root level. Every tag in the Realm is below the root, so every tag
  would pay for one more entry and nobody could page the result.
- The gateway does not serve shared paths today (it answers 501 for them). Serving `/` and shared paths, with
  named entries as files and marks as folders, is a piece of work of its own (M) that this item makes possible.
- The gas model: no new row. A named entry at the root prices as one at a path.

**Decisions**

1. **One root or two (James).** Today each Realm is seeded with its own root folder, a created folder whose id
   holds the seeder's address and a salt. The gateway and the deployment record point at it. With `ROOT`, `/` is one
   place with one id on every chain. My recommendation: `ROOT` is `/`. The seeded folder is no longer created, and
   the gateway's `ROOT_DIRECTORY` setting and the deployment record's `root` go away. The alternative keeps the seeded
   folder as `/` and leaves shared paths with no root. Then a top-level folder cannot be marked, and the root's id
   differs per chain.
2. **Tags at the root (James).** Recommend no. A tag at the root would mean "this thing is about everything".
   Refusing it costs nothing and can be relaxed in a later Realm.
3. **Top-level names kept for other data (James's own open point, 2026-12-08).** Nothing in this plan reserves a
   name. If `/addresses/`, `/ens/` or `/blocks/` are ever to show other data, the list of reserved words belongs in
   the word rule before the first lasting Realm, or those names can be taken first by anyone.

## 2. The mark laws (S)

New codes in `FilesFinalValidator`, for purpose `SUBFOLDER`. Codes 1 to 16 are in use.

| Code | Law | Applies to |
|---|---|---|
| 17 | The parent is `ROOT`, or a `topic/1` or `topic-word/1` record registered strictly before the statement. | An author's first statement at the position, yes or "not this" |
| 18 | The role is the parent's child. At `ROOT`: a `topic-word/1` record registered strictly before. Elsewhere: a `topic/1` record registered strictly before, whose body word 0 is the parent. | The same |
| 19 | The target is the role. | Every BIND |

- Code 18 is the integration owner's "a first 'not this' names a registered child", and the same law for a first
  yes.
- A position never changes, so 17 and 18 are checked once per author and position. A later re-bind pays for code
  19 only.
- Cost: two record reads on a first statement, a few thousand gas. No new storage.
- Tests: each code refused and admitted, live and from history, in the style of `HeadLaw.t.sol`. The
  `current_release` tests of `FolderMarks.t.sol` flip from "admitted" to "refused".
- The SDK's reader checks stay (folder-marks.md section 5). A reader may be pointed at a Realm without the laws.

**Decision (integration owner):** the law does not judge the number. Recommended. A law that refused the reserved
bits would have to be replaced, in a new Realm, to give any bit a meaning later. Leaving the bits unjudged keeps
them usable; the spec already makes readers ignore them.

## 3. The mark lists at genesis (S for my pick, M for the alternative)

Kept for marks today, as for every purpose: each author's own list at a place, the history of each head, and the
backlink list by (purpose, target). Not kept: the two all-authors lists of a place.

| Option | What a first mark also writes | Cost per first mark | What the everyone view gets |
|---|---|---|---|
| **A (my pick): the same two lists as named entries** | `place` and `position-authors` | about +80k today, about +330k on Glamsterdam (a named entry's figures; to be measured) | Marked children of a place, in order, with an exact count of who says yes. The existing readers, with one purpose gate widened. |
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

**Decision (integration owner, before genesis):** A, B or C.

## 4. The name characters (S to build, a decision first)

- Refused today by `files-name/3`: `/ \ # ? % < > " | : * ;`, a trailing `.`, and the `~efs` prefix.
- The integration owner's reading of James's link ruling (2026-12-08) adds `@ $ ! = ( ) [ ] ' , & +` and a leading
  `~`, so every character a link reserves stays free as a delimiter. James marked the list "to be revisited before
  the freeze".
- A change is a new name Type (`files-name/4`): a new Type id, so new ids for every name, and a new validator
  pin. Topic words (`topic-word/1`) need the same decision, because a folder at a shared path is named by its word.
- Build: the rule, its vectors, the SDK's copy of the grammar.

**Decisions (James):** the final refused list; whether words and names share one list (recommend yes); what a
person sees when a name they type is refused (the ruling says a plain id plus a display name).

## 5. The gas refit (L)

Already owed, and it gates Sepolia ([tools/RELEASE.md](../../tools/RELEASE.md), "Owed after this release", item 1).
Its scope there: the kernel's memory growth, the posting store's words, the name constant, the Glamsterdam figures
checked on a chain, and `kernelTail`.

Added by this work:

- **A lone statement measures 6 to 12% above the model.** One tag alone: 789,228 gas measured in the repository's
  harness against 705,775 modelled. The client's live run of one mark was about 60k above the model and inside the
  planned gas. Not explained yet. The refit must explain it or add a term.
- A row for a first mark with the lists of item 3.
- A row for the cascade's release.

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

## What James must decide

1. Is `/` one place for everyone on every chain (recommended), or each Realm's own seeded folder as today?
2. May a thing be tagged at the root? Recommended: no.
3. Are any top-level names kept for other data (`/addresses/`, `/ens/`, `/blocks/`)? If yes, which, before the
   first lasting Realm.
4. The final list of characters a name refuses, and whether folder words follow the same list.
5. Does the first lasting Realm wait for the two design notes?
6. Is the Testnet 5 Realm kept? The integration owner has asked. If it is kept, items 1 to 3 must ship before it
   is created.

## What the integration owner decides

- The purpose word and the root place id (folder-marks.md sections 1 and 2).
- The lists option (item 3) and that the law leaves the number unjudged (item 2).

## Order of work once decided

1. The root place and the mark laws, with their tests (items 1 and 2).
2. The lists and the reader gate (item 3).
3. The name Type, if the list changes (item 4).
4. The gas refit over the result (item 5), then the release and the SDK re-vendor.

Items 6 and 7 run beside these and merge before the release is cut.
