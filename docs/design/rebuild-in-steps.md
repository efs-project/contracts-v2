# Rebuilding an index in small steps

**Status: built (issue #27).** The rules are in [INDEX-BUILD.md](../INDEX-BUILD.md) §3.2–3.4; this note says why, what it
costs and how it was checked. "Main" is `7eeadf7`, the code before this change.

## In plain words

The ledger keeps every record for good. The index is the set of lists that makes those records quick to find, and it
can be replaced. A replacement with empty lists has to read the whole history again and refill them. Until now it had to
redo each past publication in one transaction. A large publication can cost more to redo than it cost to write, so it
might not fit, and then that replacement could never be finished. No data was lost and the working index stayed in use,
but we could be stuck with an index we wanted to replace.

Now a rebuild can stop in the middle of a publication and carry on in the next transaction. The dearest single step
costs under 0.75 million gas on Prague and Shanghai, and under 2 million with Amsterdam's charge for new storage,
whatever the size of the publication. The new index cannot be switched on, and says it is not ready, until every
publication is complete.

What it costs: the next index contract is 659 bytes larger on Shanghai, which leaves 135 under our own size
budget. Ordinary writes cost slightly less than today. The ledger, its stored data, every ID and every signature
stay as they are. The index running today does not change; the next one gets this.

## What went wrong

`RealmIndex.build` and `replayNextPublication` decoded one whole publication and folded it in one call. Live, the ledger
calls the index once per leaf (`LedgerIngress.dispatchIndex`), so memory is released after each leaf. In a rebuild all
leaves shared one call's memory, whose price grows with its square. First tags on a deep topic use the most, because each
one files two list entries at every ancestor.

Reproduced on main, Shanghai target, one cold call each (Foundry, not mined transactions):

| Topic depth × first tags | Transaction limit | Live write | Rebuild in one call | Fits the limit |
|---:|---:|---:|---:|---|
| 55 × 7 | 16,777,216 | 16,380,711 | 15,312,565 | yes |
| 68 × 11 | 30,000,000 | 29,090,137 | 29,797,591 | **no** |
| 81 × 17 | 48,000,000 | 47,194,634 | 53,181,503 | **no** |
| 78 × 20 | 52,000,000 | 50,771,066 | 59,368,416 | **no** |

The 68 × 11 case uses less than its limit and still fails: a transaction needs more gas available than it finally uses.

## What was built

**One entry point, `buildUnits(uint32 maxUnits)`,** in place of both. A unit is one leaf, or one ancestor level of a tag's
topic walk. The call goes on from where the last one stopped, and any budget of 1 or more makes progress. Nothing keeps the
old selectors alive: the meaning of the number changed, so a tool built for the old call must fail, not half-work.

**The order inside a leaf.** The ancestor entries are filed first and everything else last. Whether a tag is the first at
its position is read from the position's own list, and that list changes only in the leaf's last unit, so every step of the
walk reads the same answer. The next ancestor cannot change between two steps either: the subject's parent is read as of
the tag's admission, a parent link is written once, and the ledger admits a topic only after its parent.

**Where the stop is kept.** Two words of the generation's own storage: `progress.partThrough`, the last admission folded
inside an unfinished publication, and `walkAt`, the next ancestor. The ledger's `LAYOUT_ID` does not cover them and did not
move.

**No getter for it.** An earlier version of this proposal had a small view of the stop, which left 2
bytes under the budget. The upgrade tool reads the two words from storage instead, both at one block, through a decoder tied to a
named build profile (`IndexProfiles.BUILD`, `shared.indexProfiles.build` in the release). It checks them against what the
generation answers itself and refuses (`BUILD_PROFILE`) an index of any other profile, before sending anything when it can
tell from the artifacts.

**Decoding only what the step needs.** The decoder takes a start and a maximum. Without this every step paid to decode the
whole publication: 9,581,900 gas for one unit among 64 records of the largest Type.

## What a half-finished rebuild says

**The first version of this note was wrong here, and the review caught it.** It said every list in a fresh store would
answer PARTIAL from 1 through 0. The code I had only marked the progress as `gapped`, so a list answered PARTIAL through the
last whole publication while it already held entries of the next one: a certified range that was not true. The test came
first (`test/index/BuildStops.t.sol`, six failures, starting with the first leaf unfinished and nothing of its publication
folded), then the rule in `IndexReads._coverage`:

- a list in a **fresh** store answers **PARTIAL (1, 0)** while a publication is unfinished: no certified range;
- a list in a **carried** store goes on answering through the frontier, because the rebuild never writes it;
- `progress()` stays on the last whole publication and answers `gapped`, readiness is false, and the ledger refuses an
  activation on its own, because both completed counts are behind.

## The bound on one step

One unit does a fixed amount of work at most, whatever the history holds:

| Part of a one-unit step | Why it is bounded |
|---|---|
| The gates and the carried check | Fixed by the manifest; does not depend on history |
| Decoding one leaf | A fixed number of ledger reads, at most 8 references, one descriptor of at most 4,096 bytes |
| One ancestor level | Two ledger words and two list entries |
| The rest of a record's leaf | At most 12 list entries: 3 fixed, 8 references, 1 digest |
| The rest of a statement's leaf | At most 6 list entries, two counters, one scope entry or one bit |
| Finding a scope entry | A halving search over a 48-bit count: 48 probes |

A list entry writes at most two storage slots, one of them new. `test/index/BuildBound.t.sol` sets all of these to their
worst **together**, instead of looking for the dearest step in a history: it takes every kind of action under every purpose
and transition, finds the lists that the next unit will touch, and writes them to the state in which touching them costs
most (an entry that opens a new word; a scope list of 2^48 − 1 entries with the wanted one at the far end of the search;
every slot cold). No real history could hold such lists. The figures:

| `buildUnits(1)`, the most it can take | Prague | Shanghai | Amsterdam, execution | Amsterdam, state |
| --- | ---: | ---: | ---: | ---: |
| a record (largest descriptor, 8 references, a digest) | 685,842 | 722,849 | 659,042 | 1,175,040 (12 new slots) |
| a statement, or one ancestor | 658,651 | 667,340 | 660,399 | 783,360 (8 new slots) |
| the least gas limit the dearest of them succeeds with | 686,176 | 723,201 | | |

The transaction itself adds 21,000 gas and its calldata. The test holds these ceilings: 730,000 gas and 12 new slots.

The bound is on this fold. A unit's hook costs what its author wrote (generation 1 has none). A later generation that files
more per leaf must do fixed work per leaf, or count its own walks in units, and run this test again.

**What is not bounded is the number of steps.** It grows with history. A rebuild of deep tags costs more than writing
them did, up to 1.4 times in the cases below, because each call pays again for the first touch of every ancestor. On a
chain where strangers fill every block with such tags, a rebuild would need more gas per block than they use. The transition pause (§5.4 of INDEX-BUILD.md) closes the last gap; it cannot shorten the bulk.

## When something does not fit

The tool starts at 64 units (`--build-units`). When an estimate does not fit, or the node says its own estimate cap is
lower, it halves, down to one unit, and raises the number again later. A refusal by the contract is never retried. If one
unit does not fit, it stops with `GAS_CAP` or `ESTIMATE_CAP`, names the publication and the admission, and sends no
activation. The old index stays in service and the same command goes on later with more room.

A stranger may continue the build, and publications keep landing. The tool reads the position before each step, sends a
step again when the build or the history moved under it, and builds a late publication before it activates.

## What it costs

**Code size** (our budget is 19,660 bytes; the EVM's limit is 24,576):

| Runtime | Prague, main | Prague | Shanghai, main | Shanghai |
|---|---:|---:|---:|---:|
| `RealmIndex` | 18,829 | 19,488 | 18,866 | 19,525 |
| `IndexReplayDecoder`, which can now decode part of a publication | 5,578 | 8,983 | 5,611 | 9,015 |

135 bytes are left in `RealmIndex`. There is no view of the position inside a publication: the upgrade tool reads its two
storage words at one pinned block and refuses an index of another build profile. The next thing the index must do needs
room found first.

**The first deployment of a Realm** uses 882,671 gas more on Shanghai (122,682,434 in all, 0.7%), most of it for the
larger decoder.

**Ordinary writes**, one cold `execute` against main. The acceptance line was "no shape
dearer by more than 200 gas"; none of the eight below is dearer at all. The loop that a live write shares with a rebuild had added up to
0.1%, which took one planned publication on Shanghai below the 2% margin its gas floor keeps (`FloorPlan`). Four
overflow checks on counters that cannot overflow paid for it.

| Write | Prague, main | Change | Shanghai, main | Change |
|---|---:|---:|---:|---:|
| Publish one record | 535,993 | −353 | 564,867 | −365 |
| Publish 64 records | 13,828,401 | −26,057 | 14,287,817 | −26,069 |
| One first tag, depth 1 | 788,963 | −286 | 817,901 | −322 |
| One first tag, depth 8 | 1,168,643 | −456 | 1,198,675 | −468 |
| One first tag, depth 64 | 4,718,409 | −1,700 | 4,757,289 | −1,700 |
| One first no, depth 8 | 917,161 | −456 | 947,193 | −468 |
| 7 first tags, depth 8 | 4,639,690 | −3,654 | 4,717,674 | −3,666 |
| 64 first tags, depth 8 | 37,755,829 | −34,035 | 38,289,357 | −34,047 |

**The rebuild itself**, at 128 units per call, with the dearest call against the 15,978,300 gas our tools allow in a 2^24
transaction (`test/index/BuildDirect.t.sol`):

Shanghai, both stores fresh (a fresh posting store alone costs at most 1.3% more; a fresh bitmap store alone takes one
call of at most 1,503,020 gas):

| Topic depth × first tags | Written with | Calls | Dearest call | All calls |
|---|---:|---:|---:|---:|
| 55 × 7 | 16,373,166 | 4 | 7,739,198 | 17,945,097 |
| 68 × 11 | 29,075,010 | 6 | 8,606,803 | 35,600,403 |
| 81 × 17 | 47,166,569 | 11 | 8,848,425 | 65,211,701 |
| 78 × 20 | 50,739,611 | 13 | 8,943,485 | 70,501,716 |
| 300 × 1 | 20,136,542 | 3 | 8,156,780 | 19,379,432 |
| 8 × 20, a planner's, the control | 12,445,517 | 2 | 6,992,238 | 8,540,525 |

The same publications as mined transactions on a local Prague chain, written at the limit named and rebuilt by the
upgrade tool (`tools/test/efs-upgrade.test.mjs`). The tool's calls also fold the history that registers the topics, so
there are more of them:

| Topic depth × first tags | Written with (limit) | Build transactions | Dearest |
|---|---:|---:|---:|
| 55 × 7 | 16,176,138 (2^24) | 5 | 12,683,230 |
| 68 × 11 | 28,790,198 (30 million) | 8 | 11,862,844 |
| 81 × 17 | 46,736,632 (48 million) | 13 | 12,566,440 |
| 78 × 20 | 50,257,896 (52 million) | 14 | 12,346,415 |
| 8 × 20, the control | 12,185,002 (2^24) | 2 | 9,785,517 |

## What checks it

| Question | Test |
|---|---|
| Are the rebuilt lists right, by an account that shares no code with the fold? | `BuildModel`: lists computed from the actions sent and the family table of DESIGN §10.2 (`test/harness/ListModel.sol`), compared entry by entry with the live lists and with each choice of fresh and carried stores; random histories with withdrawals, restores, releases, late registrations and shared ancestors; every possible stop; publications landing between stops; no slot written outside those lists; and the next live writes after activation |
| Would it notice a mistake? | I planted five, one at a time: a restore that raises no count, a resume that starts the walk again, a walk position kept after its leaf, a topic registered later treated as a topic, a stop that is forgotten. Each was caught |
| What does it claim at each stop? | `BuildStops` |
| Do hooks run once, in the live order? | `BuildHooks`: two units' hooks, each call compared with the live index's, at 1, 3 and unlimited units |
| What can one step cost? | `BuildBound` |
| Do a direct writer's publications fit now? | `BuildDirect`, and as mined transactions through the upgrade tool in `tools/test/efs-upgrade.test.mjs`, with a planner's publication beside them |
| Does the tool recover? | The same file: halving, one unit that does not fit, a node's estimate cap, a refusal that must not be retried, a second caller, a publication before the activation, an index of another profile |

## Rejected

**A fresh call per tag, still one transaction per publication.** This is the repair tried in the December 13 engineering
review: it recovered all seven failing cases there, with a runtime of 19,457 bytes on Shanghai. I did not rerun it. It
removes the memory cost, but the whole publication must still fit one transaction. Its own figure for 68 × 11 is 26,717,771
gas. A chain that later caps a transaction at 2^24 gas (EIP-7825) could never rebuild that publication, and a later index
with more lists meets the same wall sooner.

**Stopping only between leaves.** Simpler, but a single tag has no depth limit. One tag at depth 300 took 19,737,315 gas to
rebuild on main, which is over 2^24 by itself.

**Stopping when gas runs low.** The result would depend on the gas supplied, so an estimate would find the smallest amount
that does something, not the amount that does the work. A counted budget gives the same result every time.

**Limiting topic depth or publication size, or charging writers more.** That puts a permanent cost on every writer to solve
an operator's problem.

**Only ever carrying old stores forward.** Carrying stays the cheaper route where it applies. It cannot help when the rule
for a list changes, which is when a fresh store is needed.
