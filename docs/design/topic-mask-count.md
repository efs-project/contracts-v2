# Topic readers: page-local mask counts (isolated /2 candidate)

A return type is not part of a function selector. Widening TopicPageInfo can silently
corrupt an old reader's cursor or interpret its byte length as a count. The candidate
keeps that common type unchanged, including lookup. Use a new address and selector
for each counted reader. Verify directory, code and realm pins independently.

| Reader | Selector name | Kind preimage | Query domain preimage |
| --- | --- | --- | --- |
| TopicMineReaderV2 | mineV2 | efs/reader/topic-mine/2 | efs/topic-mine/query/2 |
| TopicEveryoneReaderV2 | everyoneV2 | efs/reader/topic-everyone/2 | efs/topic-everyone/query/2 |

Keep the /1 inputs. Return (TopicPageInfo info, rows, uint64 maskedSkipped).
Continuation version 2 and new query domains; old and new cursors are invalid
across versions. The /1 and /2 contracts expose only their own query selectors
on top of IReader. Both use the same internal scanner for each view. No new
storage, external calls, lens lookups, kernel fields or unbounded transaction helper.
Previously deployed /1 readers stay pinned; recompilation can change bytecode
even when selectors and continuation bytes are unchanged. This is not a release.

## Count the consumed entries

The number of otherwise eligible list entries this page consumed and skipped
because the deciding lens author said no at the filing or a lens author said no
at the viewed place. For mine the entry must be its author's live yes; a higher
yes is not a mask. For everyone at least one yes is needed. Exclude an author's
own withdrawal in mine, nobody saying yes in everyone, raw, and any refused
page. Do not count prefetched entries left for a later page. On every page:

    rows.length + info.repeatsSkipped + maskedSkipped <= info.scanned

Count entries, not distinct things. Three yes filings hidden at a place count
three. A newer hidden filing then an older visible filing of the same thing
counts one mask and returns one row. Reverse the order: one row, one repeat,
no mask. Once shown on a page, a repeat takes precedence over a mask; never
fetch a position that the /1 scan could skip. An own no alone counts zero.
Counts can be added for that traversal, not as a folder-wide hidden total:
page boundaries reset deduplication, and the read block matters. The count
identifies no hidden entries or authors. Returning those details is separate work.

## Local proof and possible integration

Fail first on the old selectors. Verify both versions, both ordering examples,
limits, refusals, raw, and mixed-version calls and cursors. Mutate the count to
break the page law. Compare /1 and /2 runtimes and cold read gas on both targets.

For a later compatibility rehearsal, keep all /1 names, kinds and steps intact.
Append the new sends **after the existing seed calls** to preserve seed nonces:
R12 deploys WinnerReader with ledger, views, reads, root, child and directory
Type pins; R13 lists it under `efs/reader/winner/1`. R14/R15 deploy counted
mine/everyone; R16/R17 list them separately under their /2 kinds above.
This is not a release. Keep existing deployment documents and pins unchanged.

Recompilation changes /1 creation code, so CREATE2 addresses and code hashes
are not promised to match. Compare both unsigned plans, including addresses.
Verify document entries, deployed code, immutables and selectors on both deploy
and fixture paths; a directory listing alone is not authentication. Coordinate
separate optional keys and ABIs with the SDK and client. An old reader's count
is unavailable, not zero. Never infer the version from return bytes or silently
retry a failed /2 call on /1. Omitting /1 needs prior schema and SDK support.

### Unsigned wiring rehearsal

The opt-in `buildPlan({ key: null, owner, readerRehearsal: true })` is for a
local Forge build only. It adds no release units or CLI flag. The normal step
runner refuses unsigned plans. The proof compares each target's original and
extended plan using the **same** artifact build, exercises the last six steps
against in-memory before/after states, and rejects altered documents, code,
Type pins and listings. A separate zero-account Anvil check runs constructor
bytes, getters and directory calls via `eth_call` with code overrides (a fixed
ledger layout reply). No send, persisted listing, receipt or live Realm is proved.
The rehearsal document marks this explicitly and has no release digest.
Verification covers the known /1 bindings and, for this rehearsal, the three
candidate bindings. It makes no claim about unrelated optional readers. A signed
gas-cap probe is incompatible with rehearsal inputs. This is neither a network
deployment nor a check of a complete deployed Realm.

After the normal identity builds, use the machine's shared heavy slot and
watchdog for each command. Run once per target with `profile=ci`, `artifacts=out`
then `profile=shanghai`, `artifacts=out/shanghai`. Use a fresh scratch directory
for each target. The AST build must match the identity bytecode and offsets.

```sh
scratch=$(mktemp -d)
FOUNDRY_PROFILE="$profile" FOUNDRY_OUT="$scratch/ast" FOUNDRY_CACHE_PATH="$scratch/cache" \
  forge build --ast src/readers/WinnerReader.sol src/readers/TopicMineReaderV2.sol src/readers/TopicEveryoneReaderV2.sol
EFS_AST_DIR="$scratch/ast" EFS_ARTIFACTS_DIR="$artifacts" node --test tools/rehearsal/reader-wiring.test.mjs
```

## Local measurements

Using Foundry 1.8.3 and solc 0.8.37. The page cost is cold call-frame gas, no
intrinsic transaction cost: four things each filed by the second lens author,
then the first author masks two. Measured by `test_cold_pages_without_and_with_masks`
in [TopicMasked.t.sol](../../test/readers/TopicMasked.t.sol), like
[TopicReadMeasure.t.sol](../../test/integration/TopicReadMeasure.t.sol).
The /1 columns are recompiled using the shared scanner; figures are examples,
not limits.

| Target | Masks | mine /1 | mine /2 | everyone /1 | everyone /2 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Prague | 0 | 319,008 | 319,539 | 466,630 | 466,599 |
| Prague | 2 | 332,213 | 334,027 | 459,639 | 460,128 |
| Shanghai | 0 | 323,386 | 323,914 | 472,430 | 472,396 |
| Shanghai | 2 | 336,591 | 338,402 | 465,439 | 465,925 |

Compared with commit 71cd6da, the 32 mine and 6 everyone Prague call-frame
measurements in TopicReadMeasure (10 and 50 entry pages) increased by 154–1,690
and 920–1,798 gas respectively. At a gas-reserve boundary a recompiled reader
may stop earlier. The old deployed reader is not replaced by this experiment.

| Runtime bytes | Mine baseline | Mine /1 | Mine /2 | Everyone baseline | Everyone /1 | Everyone /2 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Prague | 17,681 | 17,714 | 17,993 | 19,079 | 19,123 | 19,191 |
| Shanghai | 17,707 | 17,740 | 18,016 | 19,105 | 19,149 | 19,214 |

Both /1 runtime templates changed. SHA-256 prefixes of the unlinked Prague
runtime bytes (not deployed code hashes): mine `bf832c11` → `9e7b6faf`,
everyone `d92ed4fe` → `70af2e7a`. Lookup remained `4c2e590f`.

The three initial order/viewed-mask cases reverted on the old readers. A local
mutant incrementing the public exclusion count by two failed five tests, four
on the disjoint page law (including six exclusions for three scanned entries).
The restored readers passed the cases.
