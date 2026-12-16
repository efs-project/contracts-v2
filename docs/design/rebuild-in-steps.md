# Rebuilding an index in small steps

**Status: PROPOSAL for review (issue #27). Nothing here is built.** The figures come from a throwaway prototype that
is not in this branch. "Main" is `7eeadf7`.

## In plain words

The ledger keeps every record for good. The index is the set of lists that makes those records quick to find, and it
can be replaced. A replacement with empty lists has to read the whole history again and refill them. Today it must
redo each past publication in one transaction. A large publication can cost more to redo than it cost to write, so it
may not fit, and then that replacement can never be finished. No data is lost and the working index stays in use, but
we could be stuck with an index we want to replace.

I propose letting the rebuild stop in the middle of a publication and carry on in the next transaction. The largest
single step I could construct costs about 0.57 million gas, whatever the size of the publication. The new index cannot
be switched on, and says it is not ready, until every publication is complete.

What it costs: the next index contract grows by 792 bytes on Shanghai, which leaves it 2 bytes under our own size
budget. Ordinary writes cost the same to within 0.03%. The ledger, its stored data, every ID and every signature stay
as they are. The index running today does not change; the next one gets this.

## What goes wrong today

`RealmIndex.build` and `replayNextPublication` decode one whole publication and fold it in one call (`_replayOne`).
Live, the ledger calls the index once per leaf (`LedgerIngress.dispatchIndex`), so memory is released after each leaf.
In a rebuild all leaves share one call's memory, whose price grows with its square. First tags on a deep topic use the
most, because each one files two list entries at every ancestor.

Reproduced on main, Shanghai target, one cold call each (Foundry, not mined transactions):

| Topic depth × first tags | Transaction limit | Live write | Rebuild in one call | Fits the limit |
|---:|---:|---:|---:|---|
| 55 × 7 | 16,777,216 | 16,380,711 | 15,312,565 | yes |
| 68 × 11 | 30,000,000 | 29,090,137 | 29,797,591 | **no** |
| 81 × 17 | 48,000,000 | 47,194,634 | 53,181,503 | **no** |
| 78 × 20 | 52,000,000 | 50,771,066 | 59,368,416 | **no** |

The 68 × 11 case uses less than its limit and still fails: a transaction needs more gas available than it finally uses.

## The proposal

### One budget, counted in units

`build(0, maxFacts)` keeps its signature. `maxFacts` becomes a number of **units**: one for each leaf and one for each
ancestor level of a tag's walk. The call works in history order until the units run out, then records where it stopped.
Any budget of 1 or more makes progress. `E_BUILD(6)` remains for a budget of 0 with work pending.

Within one leaf, the ancestor entries are filed first and everything else last. That order matters. Whether a tag is
the first at its position is read from the position's own list, and that list changes only in the leaf's last step, so
every step of the walk reads the same answer. No list gets two entries from one leaf's walk, so the order between
lists changes nothing in the result.

### Where the stop is kept

In the generation's own storage (`efs.index.gen`):

- `progress.partThrough`: the last admission folded inside an unfinished publication, or 0. It fits in the existing
  progress word.
- `walkAt`: the next ancestor to file, or a marker that the walk is done.

The ledger's `LAYOUT_ID` does not cover this namespace (`tools/layout.mjs` hashes the ledger section only), so it does
not move.

### Decoding only what the step needs

`IndexReplayDecoder.payload` takes a start and a maximum, and decodes at most as many leaves as there are units left.
Without this, every step pays to decode the whole publication. With 64 records of a Type that has the largest allowed
descriptor (4,096 bytes), a one-unit step then cost 9,581,900 gas instead of 565,872.

### One entry point

`replayNextPublication` goes. `build` on two fresh stores does the same work, and the bytes are needed.

## Is there a bound?

Yes, for this fold. One unit does a fixed amount of work at most:

| Part of a one-unit step | Why it is bounded |
|---|---|
| The gates and the carried check | Fixed by the manifest; does not depend on history |
| Decoding one leaf | A fixed number of ledger reads, at most 8 references, one descriptor of at most 4,096 bytes |
| One ancestor level | Two ledger words and at most two list entries |
| The rest of a leaf | A fixed set of lists, at most 8 reference entries, and the generation's digest entries |
| Finding a scope entry | A halving search over a 48-bit count: at most 48 probes |

A list entry writes at most two storage slots. Measured, the most gas in any one-unit step:

| Case | Shanghai | Prague | Amsterdam, regular gas |
|---|---:|---:|---:|
| First tags, any depth tried (8 to 300) | 405,059 | 396,417 | 334,516 |
| 64 records, largest descriptor, 8 references each | 565,872 | 528,959 | 521,359 |
| Bitmap store fresh, posting store carried | 511,562 | 502,873 | 477,273 |
| Posting store fresh, bitmap store carried | 438,647 | 429,958 | 389,717 |

Amsterdam also charges state gas for new storage, which is counted apart. The last two rows and the matching case with
both stores fresh reached 881,280 in one step. I did not record state gas for the other two rows.

The bound does not cover three things:

1. **A hook.** A unit's fold hook runs whole, once per leaf, and its cost is its author's. Generation 1 has none.
2. **A later generation's extra lists** (`_foldMore`). They must do fixed work per leaf or take units for a walk of
   their own. `docs/INDEX-BUILD.md` would say so as a rule.
3. **The number of steps.** It grows with history. Each step is bounded; the total bill is not.

### What a refusal looks like

If even a one-unit step does not fit, the upgrade tool stops before signing it and names the publication, the leaf and
the estimate. It sends no activation. The kernel refuses independently: an unfinished publication `n` leaves
`completedPublication` at `n − 1` or lower, and `LedgerControl._checkIndex` refuses with `E_INDEX_NOT_READY(8)` unless
it equals the ledger's count. The live index is not touched in either case.

## What must stay true

- **Never shown as complete.** `lastProcessed` and `lastPublication` move only when a publication's last leaf is
  folded. While one is unfinished, `progress()` reports `gapped`, readiness is false, and coverage of a list in a fresh
  store answers PARTIAL from 1 through 0. It claims nothing, because the lists already hold entries past the frontier.
- **Counts and withdrawals.** The per-leaf fold is the code the live path runs. A withdrawal is one leaf and is never
  split.
- **Hook order.** Live, a leaf's hooks run right after that leaf. Today's rebuild runs them after the whole
  publication, unit by unit, so with several units the order already differs from live. The proposal runs them after
  each leaf, as live does. A hook must not read `progress()`: live it would see its own leaf, in a rebuild the last
  whole publication.
- **Writes between steps.** New publications may land while one is half folded. Every fact the fold reads is
  write-once or read as of the leaf's admission (`docs/INDEX-BUILD.md` §4.3).
- **Carried stores.** Which stores are fresh is judged on every call, as now. It cannot change inside a publication:
  only a live index's write attaches a store, and the kernel refuses to make an index live over another generation's
  fresh store once the Realm has admissions.
- **The next live write.** Activation needs every publication complete, so the first live call always finds
  `partThrough` at 0.
- **Strangers.** `build` stays open to anyone. A stranger's call can only move the same work forward.

## What it costs

**Code size** (our budget is 19,660 bytes; the EVM's limit is 24,576):

| `RealmIndex` runtime | Shanghai | Prague |
|---|---:|---:|
| Main | 18,866 | 18,829 |
| Proposal, including a small view of the stop position | 19,658 | 19,621 |

Two bytes is not a margin. If review adds a check, the view goes first: the tool can read the two words from storage
instead. I have not measured what that frees.

**Ordinary writes**, one cold `execute`, proposal against main:

| Write | Shanghai main | Shanghai change | Prague main | Prague change |
|---|---:|---:|---:|---:|
| Publish one record | 564,867 | +148 | 535,993 | +136 |
| One first tag, depth 1 | 817,889 | +118 | 788,975 | +94 |
| One first tag, depth 8 | 1,198,663 | −337 | 1,168,643 | −361 |
| One first tag, depth 64 | 4,757,289 | −3,989 | 4,718,409 | −4,001 |
| Seven first tags, depth 8 | 4,717,674 | −2,983 | 4,639,690 | −2,995 |

The small increase moved to +85 (publish) and +55 (tag) on Shanghai when I only renamed an internal function, so at
least part of it is the compiler's order of function selectors. The acceptance line for the real change is **no shape
dearer than main by more than 200 gas**, and the declared work model must still cover every shape.

**The rebuild itself**, Shanghai, all calls together:

| Case | 128 units per call | Largest call | One unit per call |
|---|---|---:|---|
| 55 × 7 | 4 calls, 17,965,140 gas | 7,745,804 | 385 calls, 85,946,313 gas |
| 68 × 11 | 6 calls, 35,638,515 gas | 8,613,321 | 748 calls, 165,263,671 gas |
| 81 × 17 | 11 calls, 65,281,985 gas | 8,854,943 | 1,377 calls, 300,915,237 gas |
| 78 × 20 | 13 calls, 70,581,766 gas | 8,950,003 | 1,560 calls, 338,814,162 gas |

Tiny steps are the fallback, not the plan: the tool starts large and halves only when an estimate does not fit.

## Rejected

**A fresh call per tag, still one transaction per publication.** This is the repair tried in the December 13
engineering review: it recovered all seven failing cases there, with a runtime of 19,457 bytes on Shanghai. I did not
rerun it. It removes the memory cost, but the whole publication must still fit one transaction. Its own figure for
68 × 11 is 26,717,771 gas. A chain that later caps a transaction at 2^24 gas (EIP-7825) could never rebuild that
publication, and a later index with more lists meets the same wall sooner. The proposal costs 201 bytes more and
removes the wall.

**Stopping only between leaves.** Simpler, but a single tag has no depth limit. One tag at depth 300 took 19,737,315
gas to rebuild on main, which is over 2^24 by itself.

**Stopping when gas runs low.** The result would depend on the gas supplied, so an estimate would find the smallest
amount that does something, not the amount that does the work. A counted budget gives the same result every time.

**Limiting topic depth or publication size, or charging writers more.** That puts a permanent cost on every writer to
solve an operator's problem.

**Only ever carrying old stores forward.** Carrying stays the cheaper route where it applies. It cannot help when the
rule for a list changes, which is when a fresh store is needed.

## How each item in issue #27 will be proven

| Checklist item | Proof in the implementation PR |
|---|---|
| Direct-writer regression and a planner control | The four direct-writer shapes above and the planner's largest publications, as mined transactions on a local chain, with main's failure recorded beside the new result |
| Fresh against carried stores, same budget and profile | All four store combinations on Shanghai and Prague, with equal transaction limits |
| An independent fold | A new checker in JavaScript that computes the lists from the ledger's rows without the Solidity fold, then compares counts, live counts, entries and order |
| Withdrawals, ordering, hooks, next live write | The existing history suites run one unit at a time, a two-unit hook test that records the order live and rebuilt, and a live write after activation |
| A partial publication is never shown as complete | After every stop: readiness false, coverage claims nothing, activation refused with reason 8. Random budgets, with live writes landing between steps |
| Recovery or refusal before activation | The upgrade tool walks down to one unit, then refuses by name with the live index unchanged. Interrupted and restarted runs send nothing twice |
| Budgets, sizes and write gas reported | Both targets and the Amsterdam schedule, against main, with the 200 gas line above |

The upgrade tool needs one more change. It decides that a build has stalled when `lastProcessed` does not move, which
is normal inside a large publication. It must read the stop position too.

## What the prototype has shown so far

- With random budgets, all three store layouts and live writes landing between steps, the rebuilt lists equalled the
  live ones in 24 runs on Shanghai. Activation was refused at every stop inside a publication, and the next live write
  folded. This compares against the live fold, **not** an independent one.
- The index suites and one topic-list history suite on Shanghai, adapted to the new shape: 169 passed and 16 failed.
  The failures I read are tests of what this changes on purpose: the removed entry point, `E_BUILD(6)` for a budget
  smaller than a publication, and a budget of 64 finishing a whole publication.
- Not done: mined transactions, an independent fold, the upgrade tool, and the full test suite.

## Does this need a joint design?

I don't think so. It adds no permanent bytes, IDs, signatures or authority, and no meaningful cost for writers. It
changes the index generation and its decoder, which are replaced together in an index upgrade.
