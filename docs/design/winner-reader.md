# The winner reader: what a name shows when the Lens ends with everyone

**Status (2026-12-12).** A reader contract built on a branch for review. It is not in `ReaderDirectory`, the deploy
plan, the release record or `EfsRead`, and it has no ABI snapshot yet. It changes no existing contract.

- Contract: [`src/readers/WinnerReader.sol`](../../src/readers/WinnerReader.sol), interface
  [`src/interfaces/IWinnerReader.sol`](../../src/interfaces/IWinnerReader.sol).
- The rule's table: [`test/vectors/everyone-winner.json`](../../test/vectors/everyone-winner.json), a byte copy of the
  SDK's (27 name rows, 7 file rows). [`test/readers/WinnerTable.t.sol`](../../test/readers/WinnerTable.t.sol) writes
  every row through the kernel and compares the reader's answer field by field.
- Other tests: [`WinnerReader.t.sol`](../../test/readers/WinnerReader.t.sol) (refusals, continuations, bounds, more
  than 64 authors, the work of a call, incomplete lists), [`WinnerMalformed.t.sol`](../../test/readers/WinnerMalformed.t.sol)
  (statements that are not well-formed), [`WinnerProperty.t.sol`](../../test/readers/WinnerProperty.t.sol) (random
  worlds against an oracle without bounds), [`test/consumer/WinnerReader.t.sol`](../../test/consumer/WinnerReader.t.sol)
  (a contract that acts on the answer, and the gas rows below).

## 1. The rule in plain words

A caller reads through a Lens: a list of authors in order. The Lens may end with "everyone". The listed authors
always come first, and everyone is asked only where every listed author is silent.

**A file's version.** Take the listed authors in order. The first one whose head on the file is BOUND gives the
version. The first one whose head is MASKED hides the file's version, and the read stops there. An author whose head
is unset or RELEASED is silent and the next author is asked. If all are silent and the Lens ends with everyone, the
version is the newest save from anyone: the BOUND head with the highest admission. If nobody has one, the file has no
content.

**A name.** Take the listed authors in order, the same way: the first BOUND entry is what the name shows, the first
MASKED entry hides the name. If all are silent and the Lens ends with everyone:

1. The candidates are the files that anyone's BOUND entry at the name names. Two entries naming one file are one
   candidate.
2. The winner is the candidate with the newest save from anyone. A head's admission moves on every bind, so saving
   the same revision again counts as a new save. No two statements have the same admission, so there is no tie.
3. The winner's entry is the newest of the BOUND entries that name it.
4. The winner's version is read as any file's version: the listed authors' heads on it first, then the newest save.
   A listed author's head on a file gives that file no extra rank; it only decides the version once the file has won.
5. Only when no candidate has a save does the newest BOUND entry at the name answer. It may be a folder. A file found
   this way has no content from anyone.
6. On a folder step (a step of a path that must be a folder), only folder entries are candidates and the newest one
   answers. If there are only files, the answer is "not a folder", with the newest file entry. No file's saves are
   read on a folder step.

A stranger's mask or release never hides anything and never wins anything. Only a listed author's mask hides.

**Well-formed statements only.** Under everyone, a statement counts only if `FilesFinalValidator` would have admitted
it:

- a save is a BOUND head whose target is a `files-root/1` or `files-child/1` record that names this file;
- a file entry names a created subject;
- a folder entry names a `files-directory/1` record;
- no entry names its own parent (a direct self-link).

Anything else gives no rank, is never shown, and is never a fault: the read goes on as if it were not there. The
kernel itself already refuses a target that is neither a record, a created subject nor shaped like an address, so the
only entry "on no created subject" a chain can hold is one on an address.

A listed author's own malformed statement is different: the caller chose to listen to that author. The reader
reports it with status INVALID and its fields, never as content, and does not fall through to everyone. Apply the same directory Type
check to a listed record as to everyone's. A self-link, revision, name record or address is INVALID, even on a last step;
a created file subject on a folder step remains NOT_APPLICABLE. Neither condition consults another author.

## 2. The interface

```solidity
struct WinnerQuery  { bytes32 place; bytes32 nameRole; bool folderStep; bool everyone; }
struct WinnerBounds { uint32 budget; uint16 page; uint256 gasReserve; }
struct WinnerPick   { Status status; uint8 by; bool fromEveryone; uint8 targetKind;
                      bytes32 target; bytes32 principalId; uint64 revision; uint64 admission; }
struct WinnerInfo   { Qualified q; uint8 scanStatus; bool startsAtOrigin; uint32 reads; bytes next; }

function winnerAt(WinnerQuery query, bytes32[] lens, BasisCommit expected, bytes trustedSameTxContinuation, WinnerBounds bounds)
    returns (WinnerInfo info, WinnerPick entry, WinnerPick version);
function versionAt(bytes32 file, bool everyone, bytes32[] lens, BasisCommit expected, bytes trustedSameTxContinuation,
    WinnerBounds bounds) returns (WinnerInfo info, WinnerPick version);

function winnerAtOnce(WinnerQuery query, bytes32[] lens, BasisCommit expected, WinnerBounds bounds)
    returns (WinnerInfo info, WinnerPick entry, WinnerPick version);
function versionAtOnce(bytes32 file, bool everyone, bytes32[] lens, BasisCommit expected, WinnerBounds bounds)
    returns (WinnerInfo info, WinnerPick version);
```

**Contract default.** The two `Once` methods run one bounded call from origin, with no caller-supplied
continuation (including any trailing calldata). Return only if the call is served and exhausted. Otherwise revert
`E_WINNER_INCOMPLETE(Status status, uint8 scanStatus)`; a refusal or unfinished scan is never absence. The same
pick statuses apply: check PRESENT before using a target. An INVALID pick is evidence of a malformed statement,
not a usable result. A gas reserve cannot guarantee enough gas to encode an answer; out-of-gas also fails closed.

**Approaches.** Both paths share the same scan. Automatically draining pages would make work unbounded in a
transaction. Treating a cursor or query hash as authentication cannot protect a caller against a counterfeit
running maximum. Contract callers that need multiple pages must own their own bounded loop (section 4).

`lens` is the listed authors (at most 64). "Everyone" is the `everyone` flag, not an entry of `lens`. An empty
`lens` is allowed only with everyone. `place` and `nameRole` are the subject and role of a FOLDER statement
(`nameRole` is the keccak of the name's bytes).

`by` says how a pick was chosen: 0 not chosen, 1 LENS (a listed author's own statement), 2 SAVE (from everyone, by the
newest save), 3 PLACEMENT (from everyone, by the newest entry). `fromEveryone` is true for 2 and 3.

How the table's fields map to the answer:

| The table | The reader |
| --- | --- |
| `status` PRESENT, MASKED, ABSENT_PROVEN | `entry.status` |
| `status` NOT_A_FOLDER | `entry.status` NOT_APPLICABLE, with the file entry's fields |
| `hiddenBy` | `entry.principalId` when the name is hidden; `version.principalId` when the version is |
| `entry.target` | `entry.target`: the file subject (`targetKind` 2) or the directory record (`targetKind` 1) |
| `entry.author`, `version.author` | `principalId` |
| `entry.by`, `version.by` | `by`: lens 1, save 2, placement 3 |
| `fromEveryone` | `fromEveryone` |
| `version.revision` | `version.target`: the revision record |
| `version` null or absent | `version.status` NOT_APPLICABLE |
| `version.status` ABSENT_PROVEN | `version.status` ABSENT_PROVEN: a file with no content |
| `firstCall` UNFINISHED | the first call's `scanStatus` is 2 (LIMIT), its picks are UNKNOWN, `next` is not empty |
| `budget`, `page` | `bounds.budget`, `bounds.page` (absent in the table: 0, which means no budget and 64) |
| `reads` | the sum of `info.reads` over the calls of the read |

The pick also carries the head's own `revision` and `admission`, which the table does not ask for.

**What a call returns.** `info.q.status` is PRESENT when the call was served. Then `scanStatus` says whether the read
is finished: 1 (EXHAUSTED) means the picks are the answer. 2 (LIMIT: the budget or a page ran out) or 3 (GAS: the
gas reserve was reached) means the read is not finished: both picks have status UNKNOWN and nothing else, and `next`
continues the read. The reader never returns a winner from lists it has not read to the end.

A call that is not served carries the reason in `info.q.status`, no reads, no continuation and UNKNOWN picks:

| Status | When |
| --- | --- |
| INVALID | an empty Lens without everyone; a continuation that is malformed, belongs to another query, or holds a state its lists cannot be in |
| LIMIT_EXCEEDED | more than 64 listed authors |
| BASIS_STALE | the expected basis names another execution set or index generation; or anything was admitted since the continuation was made |
| UNSUPPORTED | another storage layout or index profile; or the live index generation does not keep a list the read needs |
| UNKNOWN | a list the read needs is not reported COMPLETE, or its recipe is one this reader cannot name (section 6) |

Faults of the contracts the reader reads (a reply that is too short, a list whose BOUND heads do not add up to its
live count, a basis that changes inside the call) are the named reverts of `TopicReaderBase`. Only the single-call methods add the incomplete-read error.

## 3. The bounds of one call

- **`budget`**: the most reads the call makes; 0 means no budget. A **read** is one of: one list opened for the
  first time in the read; one list entry (one author of the name, or of a file); one read of the listed authors'
  heads at a file. This is the table's unit. The listed authors' heads at the name are not counted (one call, at
  most once per read, on the first call).
- **`page`**: the most entries the call reads of any one list, 1 to 64. 0 and anything above 64 mean 64. So a name or
  a file with more than 64 authors always takes more than one call.
- **`gasReserve`**: the call stops before a read when less gas than this is left. It must cover one read and the
  return. 0 means no such stop.

A served call always makes at least one read whatever the bounds, so every call moves the read forward. The budget
and the gas reserve stop a call in the same way and leave the same continuation
(`test_the_gas_reserve_stops_a_call_with_the_same_continuation`).

Both lists are in the order of each author's first statement, which is not the order of the newest save. So a list
is read from its newest end until the BOUND authors found equal the list's live count, or to its start. A list with
no BOUND author is opened and not read. A list is exact only once it has been read that far, which is why an
unfinished call answers nothing.

## 4. The continuation

A continuation is 33 words of plain data (1,056 bytes), `abi.encode` of:

| Word | Field | Meaning |
| --- | --- | --- |
| 0 | version | 1 |
| 1 | queryHash | keccak of (a domain word, the ledger, which read, the place and name or the file, `folderStep`, `everyone`, the Lens in order) |
| 2 | executionSet | the execution set the read was made under |
| 3 | indexGeneration | the live index generation |
| 4 | origin | the chain's admission count when the read began |
| 5 | phase | 1 reading the name; 2 the entry is chosen, the listed heads at the file are still to read; 3 reading the chosen file's savers |
| 6 to 8 | nameOpen, nameHi, nameFound | the name's list: opened or not; how many entries are still unread (the read goes from the end down); how many BOUND authors were found |
| 9 to 11 | fileList, fileHi, fileFound | the list of the file being read: 0 none, 1 still to open, 2 open; unread entries; BOUND authors found |
| 12 | entryBy | how the entry was chosen, once it is |
| 13 to 16 | cand | the name entry that named the file being read: author, target, admission, revision |
| 17 to 20 | entry | the best candidate so far (or the chosen entry): the newest entry naming the file of the newest save |
| 21 to 24 | save | the newest save so far: author, revision record, admission, the head's revision |
| 25 to 28 | dir | the newest well-formed folder entry so far |
| 29 to 32 | placed | the newest file entry so far |

So it carries the three things a paged read needs: the position in the name's authors, the best candidate so far
with its admissions, and the position in a candidate's savers.

It is bound to its query by `queryHash`: a continuation handed to another place, name, file, step kind, Lens (also
the same authors in another order), everyone flag or to the other read is refused INVALID. The budget, the page and
the gas reserve are not part of the query: a caller may change them between calls.

It is bound to one state of the chain by `origin`: if anything at all was admitted since the read began, the
continuation is refused BASIS_STALE and the caller starts again. A winner is never put together from two states. A
contract reads on inside one transaction, where the state cannot move. An off-chain caller pins the block of its
first call.

It is not signed, and it carries the best candidate so far, not only a cursor. So an edited continuation can make
the reader return a winner the chain does not have. The reader checks what it can (every cursor against the lists,
every admission against the chain's count, the phase against the query), but it cannot check a made-up "best so
far". **A continuation is only as good as where it came from.** A contract must use only continuations it got from
the reader itself, in the same transaction, and never one handed in by a caller. An off-chain caller that edits its
own continuation only misleads itself.

The reader keeps no memory between calls. Within one call it remembers up to 64 files it has read to the end, so a
second entry naming one of them costs nothing. Across calls a second entry naming a file that is not the leading one
makes the reader read that file's savers again; that costs reads and never changes the answer. A second entry naming
the leading file never costs a read.

## 5. The work of one call

With budget B (0 for none) and page P:

- **Reads.** At most B when B is not 0. Never more than `P * P + 3 * P + 3` (with P = 64: 4,291): the file left open
  by the call before (P), the name's list and a page of it (1 + P), a list and a page for each of those entries
  (P * (1 + P)), and the listed heads at the winner (1).
- **Calls.** At most `10 + 4 * reads` calls to other contracts. The 10 are fixed: the gate (the basis, the layout,
  the index and its two profiles: 5), the recipes of the lists (at most 3), then either the listed authors' heads at
  the name (1, first call) or the heads of the two lists a continuation left open (2); a listed record costs one header alongside the first call instead of those two list heads. A read costs at most 4: its
  share of one `postingSliceOf` and one `authorHeads`, and one well-formed check of two calls (`recordHeader`,
  `bodyWord`). Opening a list is 1 call. The check runs only on a statement that would take the lead, so at most
  once per BOUND statement read.
- **Gas.** At most `260,000 + 60,000 * reads + 20,000 * (listed authors)` for a call from cold accounts. These are
  ceilings with room; section 7 has the measured figures.

How this is proved. `test_the_work_of_one_call_is_bounded_by_its_reads` records every call the reader makes
(`vm.startStateDiffRecording`) over 32 budget and page pairs, each read to its end, and for every single call checks:
`reads <= budget`; `reads <= P * P + 3 * P + 3`; the reader's calls `<= 10 + 4 * reads`; every read is exactly a list
opened, an entry asked of `postingSliceOf`, or a `headsAt` at a file, and nothing else is charged or left uncharged
except the two list heads a continuation re-reads; the reader makes no call that is not a static call. The most it
saw above 4 calls a read was 8. `test_the_gas_of_one_call_is_bounded_by_its_reads` asserts the gas ceiling for every
call of 21 budget and page pairs with 1 and with 64 listed authors, each call from cold accounts.

The bound on reads without a budget is large because a name's page of 64 entries can name 64 files with 64 savers
each. A caller that cannot afford that sets a budget or a gas reserve; the answer is the same, in more calls.

## 6. When a list is not complete

The reader answers from a list only when the index reports that list COMPLETE and the live generation keeps it for
the purpose, exactly as the topic readers do (`TopicReaderBase._keeps`, `_listHead`). Otherwise the whole call is
refused as data, never answered from part of a list:

- the list is reported UNKNOWN or PARTIAL, or the index does not declare it: `info.q.status` UNKNOWN;
- its recipe is one this reader cannot name (a later release's): UNKNOWN;
- the live generation says it does not file that purpose under the list: UNSUPPORTED.

The reader checks a list when it opens or resumes that list. A later phase can use a completed
list's result without reopening it: for example, after the name scan, PHASE_LENS can finish a
version choice without querying the name list again. That result is valid only with the original
trusted continuation at the same pinned state (same transaction for on-chain callers).

Which lists a read needs:

| Read | `position-authors` at the name | `head-authors` at a file |
| --- | --- | --- |
| a listed author answers alone (entry, and version if a file) | no | no |
| a name through everyone, file step | yes | yes |
| a name through everyone, folder step | yes | no |
| a file's version through everyone (also for a listed author's entry) | no | yes |

A read that needs no list is served whatever the lists' coverage. `WinnerCoverageTest` runs each cell.

## 7. Gas

Measured by [`test/consumer/WinnerReader.t.sol`](../../test/consumer/WinnerReader.t.sol): the gas of one reader
call as a calling contract pays it, measured inside that contract around the call, every account cold before the
contract's transaction. The figures are logged, not asserted. Read A is `versionAt`; read B is `winnerAt` on a file
step where every candidate is a file of its own with one save by its own author.

The well-formed check runs only on a statement that would take the lead, so the cost depends on the order the lists
happen to be in. "Best" is the newest save read first (one check in the whole call). "Worst" is every statement read
newer than the one before (a check for each).

| One call | Reads | prague, best | prague, worst | shanghai, best | shanghai, worst |
| --- | ---: | ---: | ---: | ---: | ---: |
| A, a listed author present | 1 | 120,261 | | 122,688 | |
| A, everyone, 1 author | 2 | 191,492 | | 194,077 | |
| A, everyone, 8 authors | 9 | 339,412 | 372,560 | 344,209 | 377,357 |
| A, everyone, 64 authors | 65 | 1,545,866 | 1,853,497 | 1,568,359 | 1,875,990 |
| A, 70 authors: the first call | 65 | 1,548,379 | | 1,575,459 | |
| A, 70 authors: one further page | 6 | 228,367 | | 232,578 | |
| B, everyone, 1 candidate | 4 | 294,195 | | 297,254 | |
| B, everyone, 8 candidates | 25 | 1,054,468 | 1,130,238 | 1,063,057 | 1,138,827 |
| B, everyone, 64 candidates | 193 | 7,539,644 | 8,257,844 | 7,592,473 | 8,310,673 |
| B, 8 candidates, one silent listed author in front | 26 | | 1,202,774 | | 1,211,995 |
| B, 64 candidates, one silent listed author in front | 194 | | 8,335,268 | | 8,388,729 |
| B, 70 candidates: the first call | 193 | 7,544,026 | | 7,601,442 | |
| B, 70 candidates: one further page | 18 | 759,049 | | 766,104 | |

Read B costs about 118,000 to 129,000 gas a candidate: the entry, the candidate file's list, and its one saver, each
from cold storage. Most of that is the three reads, not the check.

**The well-formed check.** The same reads were run through a copy of the reader with the check taken out (every BOUND
record head counts as a save, every non-self record entry as a folder; a test double, `WinnerUnchecked`). The difference is
the check, and it is the same on both targets:

| The check | Gas |
| --- | ---: |
| the first check of a call (a record not yet read in the call) | 10,429 (A), 10,462 (B) |
| each candidate, when each has a revision record of its own (B, worst order) | 10,452 (8 candidates), 10,904 (64) |
| each head, when the heads name a record already read in the call (A, worst order) | 5,118 (8 authors), 4,576 (64) |

Without the check the reader would cost, per call (prague): A with 64 authors 1,535,656 (best order) or 1,560,629
(worst) instead of 1,545,866 or 1,853,497; B with 64 candidates 7,526,941 or 7,559,954 instead of 7,539,644 or
8,257,844. So the check is under 1% of a read in the common order and at most 16% (A) or 9% (B) in the worst.

The listed authors cost about 9,600 gas each for every `headsAt` (one at the name, one at the chosen file): 64 silent
listed authors add about 1.2 million gas to a call (`test_the_gas_of_one_call_is_bounded_by_its_reads`).

For the bounded methods, the cold examples in `test/readers/WinnerReader.t.sol` cost 438,531 / 442,649
gas for `winnerAtOnce` (two files, three savers) and 217,256 / 220,110 for `versionAtOnce` (two savers),
prague / shanghai. These are examples, not upper bounds.

Runtime size: 19,586 bytes on prague and 19,619 on shanghai (the limit is 24,576; spare 4,990 and 4,957).

## 8. Review decisions for this candidate

1. A listed malformed entry or head is INVALID with its evidence; never fall through.
2. Check the directory Type of listed record entries too.
3. Keep the explicitly trusted, unauthenticated continuation for same-transaction contract use; offer single-call alternatives.
4. Every admission invalidates a continuation, even one unrelated to this read.
5. NOT_A_FOLDER is NOT_APPLICABLE on the entry, with the file entry's fields.
6. A zero budget is accepted; the page bound still applies. Never loop over pages in the reader.
7. Across calls, re-read a non-leading file instead of carrying an unbounded seen-set.
8. Only one path step or one file. No whole-path, tag or mark walker.
9. Keep read-ahead at one third of the budget so the shared table's read counts remain stable.

Directory listing, deployment and verification, consumer helpers, snapshots and release are separate review work.
