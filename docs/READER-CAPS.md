# Fixed caps in the EFS v2 read path, measured against "no fixed read limits"

Research note, 2026-12-04. Nothing was built, compiled or changed. Only small arithmetic was run.

- Snapshot read: `contracts-v2` main `b2b7e21`, at `/Users/james/Code/EFS/contracts-v2/.claude/worktrees/hunt`. Every path below is relative to that folder unless it says otherwise.
- This note is saved at `/Users/james/Code/EFS/contracts-v2/.claude/night-1204/reader-caps/NOTE.md` (a git-ignored folder).
- The ruling, as recorded for v1 in planning `Decisions.md:45`: "No read has a fixed look-ahead limit: the caller chooses and pages. Defaults exist only for callers that can't choose, such as a link."

## Summary

1. There are 37 fixed caps on the v2 read path. The write-path limits are a different matter and are listed apart at the end.
2. 9 of them are not read limits at all (chunk sizes, array sizes, copies of write rules). 18 already meet the ruling: the caller pages or splits the request, and the answer says where it stopped.
3. 6 are one cap seen six times: a lens holds at most 64 accounts. 4 truly cut a read off: history depth 64 in `LensReader`, the `web3://` folder listing (64 rows, no next page), its fixed gas reserve, and path depth 32.
4. No cap protects anything that pays gas, because no state-changing contract calls a reader. The caps do not keep a call inside an RPC limit either: today's own maxima allow one call of about 38M gas (computed), and far more in the worst case.
5. Recommendation: extend the ruling to v2. It costs one reader release and touches neither the kernel, the index nor the Realm limits. Fix the four true cuts and three reporting defects, publish the defaults in `gas/model.json`, and treat lens width as a separate question (I would keep 64 for now).

## How to read the numbers

- **computed** means worked out from the code and the gas schedule. Nothing was run. Unit prices: a cold storage read 2,100 gas, a warm one 100, a cold account 2,600 (EIP-2929). Memory costs `3w + w²/512` gas for `w` words of 32 bytes.
- **repo-measured** means a figure the repo itself publishes in `gas/model.json` or `gas/report.json`.
- **Facet overhead per key** is 4,500 gas. It is the repo-measured 6,617 gas for reading one head word through a facet (`gas/model.json`, `reads.schedules.prague.terms.mineExact.perLensIndex`) minus the 2,100 storage read. I use it to turn storage counts into whole-call estimates. Other small overheads (1,300 to 2,500 gas per item) are my estimates and are shown inside each formula.
- **Fits 30M / 300M** is the largest n with `fixed + perItem × n + memory(n × bytesKept / 32) ≤ budget`. Readers never free memory, so the memory term grows with the square of the page. That is why 300M never holds ten times what 30M holds.
- The repo says reads cost the same on both gas schedules (`gas/model.json`, `reads.note`). I did not recheck that.

## Every cap

Kinds: "Realm limit" is a value in the Realm's `Limits` (`src/interfaces/Limits.sol:11-29`), set at genesis to 64 / 256 / 8,192 (`tools/deploy-plan.mjs:146`, `docs/DESIGN.md:251`) and changed only by a controller activation. "Reader constant" is compiled into a reader. `LIMIT_EXCEEDED`, `UNKNOWN` and the scan statuses are values the reply carries as data.

| # | Cap | Where | Value | What it bounds | At the cap today | Kind | Recommendation |
|---|---|---|---|---|---|---|---|
| 1 | `extsloadBatch` | `src/core/LedgerCore.sol:764` | 256 slots | raw slots per call | revert `E_RESERVED(30, n)` | kernel constant, Etched (`src/interfaces/ILedgerHot.sol:119`) | Keep. A batch size; the facets chunk it. |
| 2 | `LedgerRows.BATCH` | `src/readers/LedgerReads.sol:45` | 256 | chunk size toward #1 | nothing visible (`loadAll` chunks, `:99`) | facet constant | Keep. Not a limit. |
| 3 | `record` body | `src/readers/LedgerReads.sol:567` | `maxBody`, 8,192 B | body bytes in one reply | `LIMIT_EXCEEDED` with the header, no body | Realm limit | Keep. Paged by `bodySlice`. |
| 4 | `bodySlice` length | `src/readers/LedgerReads.sol:616` | `maxBody` | bytes per reply | `LIMIT_EXCEEDED` | Realm limit | Meets (page by offset). Next facet: the caller's length. |
| 5 | `bodyWords` count | `src/readers/LedgerReads.sol:595` | `maxReadCount`, 256 | words per reply | `LIMIT_EXCEEDED` | Realm limit | Same as #4. |
| 6 | `admissions` count | `src/readers/LedgerReads.sol:771` | `maxReadCount` | rows per page | clamps with no status; `next` is returned (`:785`) | Realm limit | Meets by paging. Add a status (soft silent cut). |
| 7 | `principalsOf` | `src/readers/LedgerReads.sol:829` | `maxReadIds`, 64 | accounts per call | revert `E_RESERVED(31, n)` | Realm limit | Remove in the next facet. It protects nothing. |
| 8 | `records` | `src/readers/LedgerViews.sol:209` | `maxReadIds` | ids per call | `LIMIT_EXCEEDED` on every id | Realm limit | Meets (split). Next facet: the caller's array. |
| 9 | `heads` | `src/readers/LedgerViews.sol:249` | `maxReadIds` | keys per call | revert `E_RESERVED(31, n)` | Realm limit | Same as #8. |
| 10 | `headStates` | `src/readers/LedgerViews.sol:267` | `maxReadIds` | keys per call | revert `E_RESERVED(31, n)` | Realm limit | Same as #8. |
| 11 | `headsAt` accounts | `src/readers/LedgerViews.sol:301` | `maxReadIds`, and 255 | lens width | `LIMIT_EXCEEDED`, no heads | Realm limit and ABI type | Lens width. See #36. |
| 12 | `bindingCells`, `lensRule`, `authorHeads` | `src/readers/LedgerViews.sol:578` (used at `:387`, `:428`, `:534`) | `maxReadIds` | entries per call; in `lensRule` also lens width | `LIMIT_EXCEEDED` on every entry | Realm limit | Same as #8. |
| 13 | `headSnapshots` | `src/readers/LedgerViews.sol:343-345` | 64 accounts, 4 positions, 256 heads | the shape of a write guard | revert `E_READSET_SHAPE(1, 2 or 5)` | Realm limits (write side) | Keep. It must mirror the write guard. |
| 14 | `historyAt` `maxHops` | `src/readers/LedgerViews.sol:696`, `:721` | the caller's `uint16` | history rows walked | `History.UNKNOWN`, the same value a fault gets | caller argument | Already caller-chosen. Publish a default, name the stop, allow a resume. |
| 15 | `LensReader.MAX_PRINCIPALS` | `src/readers/LensReader.sol:53`, `:613` | 64 | lens width | `LIMIT_EXCEEDED` | reader constant | Lens width. See #36. |
| 16 | `MAX_COORDINATES` | `src/readers/LensReader.sol:55`, `:285` | 64 | coordinates per `resolveManyAt` | `LIMIT_EXCEEDED` on every selection | reader constant | Meets (split). Drop at the next redeploy. |
| 17 | `MAX_HOPS` | `src/readers/LensReader.sol:57`, `:727` | 64 | history depth per account in `resolveAt` and `resolveManyAt` | `UNKNOWN` selection (`:709`); reads as a fault | reader constant | **True cut.** Make it a caller argument, default 64. |
| 18 | `MAX_BUDGET` | `src/readers/LensReader.sol:59`, `:372` | 256 | entries scanned per `list` page | clamps; the page says scan status LIMIT and gives a cursor (`:530`) | reader constant over a caller argument | Meets by paging. Keep the clamp until `list` has a gas stop. |
| 19 | `FilesPageReader.MAX_PRINCIPALS` | `src/readers/FilesPageReader.sol:99`, `:337` | 64 | lens width | `LIMIT_EXCEEDED` page | reader constant | Lens width. |
| 20 | `NAME_MAX` | `src/readers/FilesPageReader.sol:100`, `:577`, `:807` | 255 B | name bytes read | revert `E_FILES_INCONSISTENT(7)` or `E_FILES_REPLY` | reader constant | Keep. A copy of the name rule (`src/profiles/FilesNameRule.sol:36`). |
| 21 | `ROW_GAS_FLOOR` | `src/readers/FilesPageReader.sol:103`, `:279` | 20,000 gas | size of the row array | scan status GAS and a continuation (`:434-441`) | reader constant | Keep. Sizing only. |
| 22 | topic `MAX_PRINCIPALS` | `src/readers/TopicReaderBase.sol:53`, `:192` | 64 | lens width | `LIMIT_EXCEEDED` page | reader constant | Lens width. |
| 23 | `WINDOW` | `src/readers/TopicReaderBase.sol:55` | 16 | entries per internal batch | nothing visible | reader constant | Keep. |
| 24 | `MAX_KEYS` | `src/readers/TopicReaderBase.sol:57`, `:625` | 64 | keys per internal round | nothing visible | reader constant | Keep. It assumes `maxReadIds` is at least 64. |
| 25 | topic `ROW_GAS_FLOOR` | `src/readers/TopicReaderBase.sol:63`, `:312` | 15,000 gas | size of the row array | scan status GAS and a continuation (`:331`) | reader constant | Keep. |
| 26 | `sample` | `src/readers/TopicReaderBase.sol:436` | 64 | authors sampled per row | clamps; the row says `sampled` and `incomplete` (`:444-445`) | literal | Keep. `byName` pages every author. |
| 27 | `BY_NAME_MAX` | `src/readers/TopicLookupReader.sol:71`, `:111`, `:156`, `:335` | 64 | rows per `byName`, `about`, `wordPage`, `children` page | clamps; scan status LIMIT and a continuation (`:460`) | reader constant | Meets by paging. Could follow the caller's limit. |
| 28 | slice width `uint16 n` | `src/index/IndexReads.sol:550`; `src/index/PostingStore.sol:215`, `:229`; `src/index/BitmapStore.sol:275`, `:294` | 65,535 | entries or words per slice | no check: the type is the only bound; a slice ends where the list ends | ABI type in an Etched store ABI | Keep. Paged by `from`. Fix the doc, which says `maxReadCount`. |
| 29 | `occurrencesOf` | `src/index/IndexReads.sol:595` | 65,535 | entries returned | cuts with no status; `count` is returned beside it | literal in the index generation | Document it. Long lists go through `postingSliceOf` (soft silent cut). |
| 30 | gateway `MAX_NAMES` | `src/periphery/EfsWeb3Gateway.sol:106`, `:433` | 32 | names in a URL path | HTTP 400 "too many segments" | gateway constant | **True cut (mild).** Raise or drop at the next gateway redeploy. |
| 31 | `MAX_NAME_BYTES` | `src/periphery/EfsWeb3Gateway.sol:107`, `:437` | 255 | bytes per name | HTTP 400 | gateway constant | Keep. A copy of the name rule. |
| 32 | gateway `MAX_PRINCIPALS` | `src/periphery/EfsWeb3Gateway.sol:108`, `:456` | 64 | lens width in `?lens=` | HTTP 400 "too many principals" | gateway constant | Lens width. |
| 33 | `LISTING_LIMIT` | `src/periphery/EfsWeb3Gateway.sol:109`, `:356` | 64 | rows in a folder listing | body says `"complete":false`, header says `partial`; no next page exists | gateway constant | **True cut.** Add `?limit=` and a next-page link. 64 stays the default for a bare link. |
| 34 | `LISTING_GAS_RESERVE` | `src/periphery/EfsWeb3Gateway.sol:111`, `:356` | 300,000 gas | the pager's stop margin | a partial listing; or HTTP 500 "listing failed" when one row costs more | gateway constant | **True cut (tied to #33).** Scale it with the lens. |
| 35 | `MAX_HEADERS` | `src/periphery/EfsWeb3Gateway.sol:119`; `src/periphery/EfsWeb3Content.sol:83` | 3; 7 | header array size | nothing visible | constants | Keep. Internal. |
| 36 | lens index is a `uint8` | `src/interfaces/Readers.sol:37`, `:289`, `:309`; `src/interfaces/ILedgerViews.sol:44`, `:87` | 254 accounts (255 means "none") | lens width, structurally | `LIMIT_EXCEEDED` (`src/readers/LedgerViews.sol:301`) | ABI type | The ceiling if #11, #15, #19, #22, #32 are lifted. |
| 37 | `ReaderDirectory` | `src/periphery/ReaderDirectory.sol:45`, `:86` | 65,535 listings per kind; the caller's `max` per page | reader discovery | listing reverts `E_READER(reader, 4)`; pages carry `next` | constant and caller argument | Keep. |

Tally: not read limits #2, 13, 20, 21, 23, 24, 25, 31, 35 (9). Already meet the ruling #1, 3 to 10, 12, 14, 16, 18, 26 to 29, 37 (18). Lens width #11, 15, 19, 22, 32, 36 (6). True cuts #17, 30, 33, 34 (4).

Budgets that are already the caller's, so they are not in the table: `listDirectory` `limit` and `gasReserve` (`src/readers/FilesPageReader.sol:223-224`), `mine` and `everyone` `limit`, `maxRows`, `gasReserve` (`src/readers/TopicMineReader.sol:93-95`, `src/readers/TopicEveryoneReader.sol:102-104`), `LensReader.list` `budget` (`src/readers/LensReader.sol:331`), `resolveRecord` `maxBytes` (`:189`), `historyAt` `maxHops`, `ReaderDirectory.readers` `max`.

## Where a cap lives decides what a change costs

- **A reader constant** (LensReader, FilesPageReader, the three topic readers, the gateway, the content server). Changing it changes the bytecode, so the reader gets a new address. Then: list it in `ReaderDirectory` (anyone may), update `release.json` and the deployment manifest, re-vendor the SDK. No activation. Nothing signed is voided. It works even after a freeze. The design says so: "The read facets are not components: a facet fix is a redeploy plus a `ReaderDirectory` listing, it changes no execution set, voids no plan and no cursor" (`docs/DESIGN.md:1136`). The gateway and content server say the same of themselves (`src/periphery/EfsWeb3Gateway.sol:26`, `src/periphery/EfsWeb3Content.sol:27`).
- **A Realm limit** (`maxReadIds`, `maxReadCount`, `maxBody`). The value changes only by a controller activation (`docs/DESIGN.md:251`). The limits are hashed into the execution set (`docs/DESIGN.md:1130-1136`), so a change voids pending signed plans and cursors. After a freeze it can never change, and the freeze refuses any lower value (`src/core/LedgerControl.sol:138-151`). This is the most expensive place to keep a read knob. Two of the three are also write limits: `maxReadCount` bounds the write guard (`src/core/LedgerIngress.sol:271`) and `maxBody` bounds a record body (`src/core/LedgerIngress.sol:587`), so they cannot be loosened for reads alone. `maxReadIds` is read by the two facets only. A new facet can simply stop reading these values, which is a facet redeploy and nothing more.
- **The kernel constant (#1), the store ABI widths (#28) and `IndexReads` (#29)** sit inside the execution set or the Etched store ABI (`docs/DESIGN.md:841`). Changing them means a kernel upgrade or a new index generation. None of them cuts a read, so none needs to change.
- **A new function signature** is needed in only one place: the hop budget on `LensReader.resolveAt` and `resolveManyAt`. The gateway needs no ABI change: new URL parameters ride the existing `request(resource, params)` (`src/periphery/EfsWeb3Gateway.sol:200`, `:442-446`).
- **Size.** Every reader is held to 19,660 B of runtime (`tools/RELEASE.md:2987`). Headroom today: `LedgerViews` 1,085 B, the gateway 4,269 B, `TopicLookupReader` 2,710 B (`tools/RELEASE.md:2990-2992`). Removing a check frees bytes. Adding arguments to `LedgerViews` is tight.
- **SDK.** It hard-codes 64 for facet batches and the lens (sdk-v2 `origin/main` `8a7bf76`: `packages/sdk/src/files/entries.ts:236`, `files/edit.ts:357`, `files/folders.ts:330`, `tags/plan.ts:296`). It already vendors the published read defaults (`generated/gas.ts:1009-1026`) and sizes topic calls from them (`tags/read.ts:426-436`, `files/versions.ts:79`). The work would be: new ABIs, the hop argument, and reading the new default rows. I did not inspect the client.

## The facets: LedgerReads and LedgerViews

What the bounds are for: they limit the storage reads and the reply of one call. No contract that pays gas calls them. By search of `src`, the facet functions are called only from `src/readers` and `src/periphery`, which are view contracts, and the design forbids rules from depending on a facet (`docs/DESIGN.md:770`).

| Read | Gas per item (computed) | Bytes per item | At today's cap | Fits 30M | Fits 300M |
|---|---|---|---|---|---|
| `records` | 7,800 = 3 × 2,100 + 1,500 | 224 | 64 ids, 0.5M | about 2,900 | about 15,200 |
| `heads` | 5,700 = 2 × 2,100 + 1,500 | 288 | 64 keys, 0.36M | about 3,900 | about 19,700 |
| `headStates` | 6,617 (repo-measured term) | 32 | 64 keys, 0.42M | about 4,300 | about 32,800 |
| `bindingCells` | 10,400 = 4 × 2,100 + 2,000 | 160 | 64, 0.67M | about 2,500 | about 16,400 |
| `authorHeads` | 10,900 = 4 × 2,100 + 2,500 | 352 | 64, 0.7M | about 2,300 | about 14,300 |
| `admissions` | 5,500 = 2 × 2,100 + 1,300 | 384 | 256 rows, 1.4M, 98 KB | about 3,400 (1.3 MB) | about 15,100 (5.7 MB) |
| `bodyWords`, `bodySlice` | 2,400 per 32 B = 2,100 + 300 | 32 | 256 words, 0.6M | about 10,800 words (339 KB) | about 66,000 words (2 MB) |
| `principalsOf` | 2,900 = 2,600 + 300 (`src/lib/Keys.sol:94-106` reads the account's code) | 32 | 64, 0.19M | about 10,000 | about 84,000 |
| `historyAt` | 6,000 per hop = 2 × 2,100 + 1,800 | 0 | the caller's | about 4,100 hops | about 22,900 hops |
| `headsAt` | 15,000 + 9,000 × L, with 9,000 = 2 × 2,100 + 4,800 | 608 + 288 × L | L = 64: 0.59M, 19 KB | L = 254 (the ABI ceiling): 2.3M, 74 KB | same |

What this shows:

- Today's cap of 64 sits about 40 to 60 times below what a 30M call can carry. A caller-chosen batch is safe. Above a few thousand items the reply size (1 to 6 MB) and memory growth bind before gas does, so the real ceiling is the provider's response limit, which a constant in a contract cannot know.
- The natural published default is today's value: 64 ids, 256 rows or words.
- The stops are a mix. Views with a status answer `LIMIT_EXCEEDED`. Views without one revert (`heads`, `headStates`, `principalsOf`; `src/readers/LedgerViews.sol:35-36`). `admissions` clamps and says nothing (see "Silent cuts").
- A coupling to know about. An ordinary activation may lower a limit: only `maxActions` is checked (`src/core/LedgerControl.sol:156-170`). A `maxReadIds` below 64 breaks readers that assume 64: the topic readers say so in comments (`src/readers/TopicReaderBase.sol:54-57`) and would revert, and `FilesPageReader` reverts `E_FILES_STATUS` instead of answering (`src/readers/FilesPageReader.sol:685-687`). A lower `maxBody` makes older, larger records unreadable in one call (`src/readers/LedgerReads.sol:567`), and the gateway answers 503 for them (`src/periphery/EfsWeb3Content.sol:272`, `:288-292`). Reading a caller's budget instead of the Realm's value removes both traps.
- `historyAt` already works the way the ruling asks. Three gaps: there is no published default; `UNKNOWN` is also the answer for "no ledger", "foreign layout", "reserved state" and "unreadable chain" (`src/readers/LedgerViews.sol:682`, `:688`, `:706`), so a caller cannot tell "give me more hops" from a fault; and there is no resume, so a retry starts from the top.

Recommendation: no change needed to meet the ruling, because every one of these is a batch size the caller can split. When a facet is next redeployed, let the caller's array or count be the budget, keep only the structural ceilings (#36 and the `uint16` counts), and publish 64 / 256 as the defaults.

## LensReader

- **Point reads.** `resolve` at 64 accounts costs about 0.6M (computed: one `headsAt` at 591,000 plus the basis and one confirm). 256 bytes per selection.
- **The constants do not keep a call inside an RPC limit.** `resolveManyAt` at both maxima, reading current heads: 64 × (15,000 + 9,000 × 64) = about 38M (computed). That is over a 30M provider today. With history walks at their worst: 64 coordinates × 64 accounts × 64 hops × 6,000 = about 1.57 billion (computed). A caller already has to size its calls. The constants give no guarantee.
- **`MAX_HOPS` (#17) is a true cut.** If one account rewrote a position more than 64 times after `asOf`, the facet answers `UNKNOWN`, `_history` treats that as a failed read (`src/readers/LensReader.sol:729-736`), and the selection comes back `UNKNOWN` (`:709`). The caller cannot tell it was a limit and cannot ask this reader for more. The way round today is to call `LedgerViews.historyAt` directly with a larger `maxHops` and redo the lens rule off chain. Lifting it is safe: the cost is linear, 6,000 gas per hop (computed), and only the position's own author can make its history long. It needs a new argument on `resolveAt` and `resolveManyAt`, so a new ABI and a new reader address. Proposed default: 64.
- **`list` and `MAX_BUDGET` (#18).** `budget` is already the caller's; the reader clamps it to 256 and says so with scan status LIMIT and a cursor. Paging meets the ruling. Cost per scanned entry (computed): 21,000 + 9,000 × L, plus 14,000 when the entry becomes a row (one position read 6,000, one `headsAt`, one cell read 11,000, one confirm 3,000). 320 bytes per row.

| Lens | 256 entries cost (computed) | Fits 30M | Fits 300M |
|---|---|---|---|
| 1 | 11.8M | about 615 entries | about 4,100 |
| 8 | 32.7M (of which memory 5.4M) | about 235 | about 1,380 |
| 64 | 378M (reads 156M, memory 222M) | about 38 | about 220 |

  So at a lens of 8 or more, the present clamp of 256 already allows a call that fails. `list` has no gas stop (no `gasReserve` argument, `src/readers/LensReader.sol:326-334`), so an oversized page is a revert, not a short page.
- **Why the clamp exists, and why it cannot simply go.** `_scan` allocates all `cap` rows before it reads anything (`src/readers/LensReader.sol:485`), 12 words each (computed). A budget of 1,000,000 would allocate 12M words, which costs 3 × 12M + (12M)²/512 = about 281 billion gas, even for an empty list. `FilesPageReader` avoids this with a pointer-only array sized by the gas left (`src/readers/FilesPageReader.sol:279-286`). The slice count is also cast to `uint16` (`src/readers/LensReader.sol:498`).
- Recommendation: leave `list` as it is now. When the reader is redeployed for the hop argument, give `list` a `gasReserve` and the pointer-only array, then drop the clamp. Published default: `budget` 64, and `budget × (21,000 + 9,000 × L) ≤ 9M` for wide lenses.

## FilesPageReader

- This reader already is the ruling. `limit` and `gasReserve` are the caller's, 0 means no row limit (`src/readers/FilesPageReader.sol:278`), and every stop says LIMIT or GAS and hands back a continuation (`:305-317`, `:434-441`).
- **Repo-measured** (`gas/report.json`, from `test/readers/LargeDirectory.t.sol`): a 1,000-row folder, one account, every field. One 30M call returns 184 to 187 rows, about 157,000 gas and 389 bytes per row. Pages of 100 rows cost 15.1M to 15.6M.
- Of that 157,000, storage is only 29,400 (computed: 14 cold reads × 2,100). The rest is call plumbing: six facet calls per row, each re-checking the layout, two of them re-reading the basis. I did not derive that part opcode by opcode.
- **Lens.** Computed: row(L) = 157,000 + 18,000 × (L − 1), because a file row makes two `headsAt` calls at 9,000 per account.

| Lens | Gas per row (computed) | Fits 30M | Fits 300M |
|---|---|---|---|
| 1 | 157,000 (repo-measured) | about 176 rows, 67 KB | about 1,490 rows, 565 KB |
| 8 | 283,000 | about 90 | about 620 |
| 64 | 1.29M | about 19 | about 160 |

  At 300M, memory is the brake: the reader keeps about 3.9 KB per row at a lens of 1 and about 44 KB at 64 (computed from the replies it holds).
- With `limit` 0 and `gasReserve` 0, a big folder makes the call run out of gas and revert. So a published default matters here. Proposed: `limit` 50 rows at a lens of 1 (about 8M, inside the repo's 10M plan), in general `rows × (157,000 + 18,000 × (L − 1)) ≤ 9M`, and `gasReserve` equal to two rows at that lens. The repo's own test uses 1,500,000 (`test/readers/LargeDirectory.t.sol:127`).
- `NAME_MAX` (#20) is the name Type's own law, not a read cap. `ROW_GAS_FLOOR` (#21) only sizes an array; at 30M it allows 1,500 row slots, far above the 186 rows that fit.

## Topic readers

- **`mine` and `everyone` already meet the ruling.** `limit`, `maxRows` and `gasReserve` are the caller's, 0 means no bound, and the stops LIMIT, ROWS and GAS each carry a continuation (`src/readers/TopicReaderBase.sol:320-333`, `:254-274`). A page that is not refused always reads at least one entry (`:328`).
- **The published default already exists.** `gas/model.json`, `reads`: a 10,000,000 gas call with a 10% margin, `maxRows` 150, `limitEntries` 245, and `pageTimesLens` 768 / 416 / 688 / 408 for the four views (`docs/DESIGN.md:1434`). This is the model I propose for every other reader.
- **Lookups (#27).** `byName`, `about`, `wordPage` and `children` return at most 64 rows a page; `limit` 0 means 64. Repo-measured terms: `byName` 140,579 + 22,752 per row, 256 B per row; `about` 153,587 + 32,560, 384 B; `children` 143,198 + 47,233, 192 B. A full page of 64 costs about 1.6M, 2.2M and 3.2M. Computed from those terms plus memory: 30M would hold about 1,100, 820 and 600 rows; 300M about 7,100, 5,400 and 4,500. The 64 comes from the facet batch bound (#12). Lifting it means looping facet calls in rounds, as `_statesInRounds` already does (`src/readers/TopicReaderBase.sol:618-636`). Paging already meets the ruling, so this is optional.
- **What really limits a big page** is not a constant. The repeat check compares each entry with every row already on the page (`src/readers/TopicEveryoneReader.sol:367-376`, called at `:221` and `:275`; `src/readers/TopicMineReader.sol:425-434`). At about 100 gas per comparison (my estimate: two memory reads, a compare, loop overhead), `everyone` pays about 100 × rows² extra: 2.3M at 150 rows, 25M at 500, 100M at 1,000 (computed). The published `maxRows` 150 respects that.
- `sample` (#26) is clamped to 64 authors, and the row says how many were sampled and whether that was all of them. `WINDOW` and `MAX_KEYS` are internal batch sizes.

## Index reads and the stores

- **Slices have no cap in code.** The design and the interface say `n ≤ maxReadCount` (`docs/DESIGN.md:837`, `src/interfaces/IIndexReads.sol:82`). Nothing enforces it (`src/index/IndexReads.sol:544-569`, `src/index/PostingStore.sol:215-226`, `src/index/BitmapStore.sol:275-286`). The only bound is the `uint16` type. For the ruling that is good news: these reads are caller-chosen already, paged by `from`. The comment should be corrected.
- Cost (computed): about 900 gas per entry = 2,100 / 5 (five entries share a storage word, `src/index/PostingStore.sol:211`) + about 480 for the loop, key hashing and warm reads. 32 bytes per entry. 30M holds about 31,000 entries (1 MB). The type's maximum of 65,535 costs about 59M and returns 2.1 MB. `liveWords` costs about 2,350 per word of 256 entries; 30M holds about 12,600 words.
- **`occurrencesOf` (#29)** returns a whole list, clamps at 65,535 with no status, and has no `from`. At 900 gas per entry, a record with more than about 33,000 occurrences cannot be read through it on a 30M provider at all. The same list pages through `postingSliceOf`. Its length grows with other people's publications, so it is the one read here through which an on-chain caller could be made to pay more by a stranger.
- `liveAt` loops over a whole scope with no bound (`src/index/BitmapStore.sol:314-326`). No reader uses it.
- Nothing here needs to change, which is fortunate, because all of it sits behind an activation.

## web3:// gateway and content server

The ruling says defaults exist "for callers that can't choose, such as a link". The gateway is that caller. A compiled default of 64 is right. What is missing is the paging.

- **Listing (#33).** One page, limit 64, with the continuation always empty (`src/periphery/EfsWeb3Gateway.sol:353-357`). The pager's `next` is used only to work out `complete` and is then dropped (`:363`). The reply is honest: `"complete":false` and `x-efs-listing: partial` (`:363-366`), and a test pins this (`test/periphery/EfsWeb3Gateway.t.sol:859-866`). But entry 65 onward of a folder cannot be reached over `web3://` at all.
- Cost (computed): a row is about 120,000 + 9,000 × (L − 1), which is the repo-measured 157,000 less the file-version read the gateway does not ask for (about 37,000). 64 rows: 7.7M at a lens of 1, 11.7M at 8, 44M at 64.
- **The fixed reserve (#34).** The pager stops when less than 300,000 gas is left. From a lens of about 21 accounts, one row costs more than that (computed: 120,000 + 9,000 × 20). The pager then starts a row it cannot finish, the call reverts, and the gateway answers 500 "listing failed" (`src/periphery/EfsWeb3Gateway.sol:367-369`) where it should answer a partial listing. I did not run this; one test would settle it.
- **Lifting it.** Add `?limit=` and `?cursor=` (no ABI change) and a next-page header, as content already has `web3-next-chunk` (`:332`). A continuation is 288 bytes (`src/readers/FilesPageReader.sol:106`), so 576 hex characters in a URL. One thing breaks at large limits: the JSON builder copies the whole body again for every row (`src/periphery/EfsWeb3Gateway.sol:596-603`). Computed, at 45 bytes per row: 0.9 MB allocated and 1.6M gas at 200 rows, 61M gas at 500, 970M at 1,000. So either cap the URL limit near 200 or write the body in one pass. Headroom is 4,269 B.
- **Path depth (#30).** More than 32 names is a 400. Each name costs about 11,000 gas at a lens of 1 (computed: one head read 5,500 and one record header 5,200), so 32 protects nothing. A deeper folder is still reachable through an object link (`/~efs/o/<id>/…`, `src/periphery/EfsWeb3Gateway.sol:51-53`). Mild; raise it when the gateway is next redeployed.
- **Content meets the ruling.** A file is served one stored chunk at a time with a link to the next (`src/periphery/EfsWeb3Content.sol:218-220`, `src/periphery/EfsWeb3Gateway.sol:327-333`). The chunk size is whatever was stored (8,160 B of payload by convention, `src/lib/EfsFiles.sol:85`).

## Lens width (64 accounts)

- Five constants and one Realm limit agree on 64 (#11, 15, 19, 22, 32). The structural ceiling is 254, because the lens index is a `uint8` with 255 meaning "none" (#36).
- This is not a look-ahead limit, and paging cannot lift it. The ruling's words do not clearly cover it. It needs its own answer.
- Lifting it is safe but slow. The cost is linear, 9,000 gas per account per position read (computed). At 254 accounts one `headsAt` costs 2.3M and returns 74 KB, and one file row costs about 4.7M, so a 30M call returns 6 rows.
- For a single lookup the SDK can already split a longer lens into chunks of 64 and take the first chunk that has a winner. For a listing it cannot do that in one call.
- To lift it to 254: redeploy the five readers with a new constant, and either raise `maxReadIds` by activation or ship a facet that takes the caller's array. Beyond 254 the `uint8` fields in `Selection`, `MineRow`, `PlaceRow` and `lensRule` must widen, which breaks the ABI across the SDK.
- Recommendation: keep 64 until a product need appears. If it is lifted, lift it to 254 in the same reader release.

## Write-path limits (a different matter; no change proposed)

These enter validity and gas that a writer pays. They are inside the execution set. The ruling is about reads and should not be read as covering them.

| Limit | Where | Value | Note |
|---|---|---|---|
| read-set guard: accounts, positions, heads | `src/core/LedgerIngress.sol:268-271` | 64, 4, 256 | revert `E_READSET_SHAPE`. Worst case 256 × 2 × 2,100 = about 1.08M gas per guarded write (computed). Shares `maxReadCount` with #5 and #6. |
| actions per publication | `src/core/LedgerControl.sol:156-158` | at most 64, hard | replay depends on it |
| record body | `src/core/LedgerIngress.sol:587` | `maxBody` 8,192 B | shares the value with #3 and #4; meant to be raised on cheaper chains (`src/profiles/FilesProfile.sol:34`) |
| index replay and build budgets | `src/index/RealmIndex.sol:659-660`, `:769` | `maxFacts` at most 64; the caller's | state-changing; already caller-chosen where it can be |
| references per record | `src/index/IndexReplayDecoder.sol:41` | 8 | identity-bearing |

## Silent cuts found

No hard silent cut: nowhere does a read drop data and leave the caller no sign at all. Two soft ones, where the reply is cut with no status and the caller must compare two fields to notice:

1. **`LedgerReads.admissions`** clamps `count` to `maxReadCount` and returns fewer rows with no status (`src/readers/LedgerReads.sol:771`). The sign is `next` against the basis's high water (`:785`). A caller that reads "fewer rows than I asked for" as "the log ended" is wrong. Fix: a status or a `more` flag, at the next facet redeploy.
2. **`IndexReads.occurrencesOf`** cuts the list at 65,535 entries with no status (`src/index/IndexReads.sol:594-595`). The sign is `count` against the array's length. It lives in the index generation, so it cannot be fixed in a reader release. Document it and steer callers to `postingSliceOf`.

One more, next to the subject but not a cap:

3. **The gateway's JSON drops rows that are not plain entries** (`src/periphery/EfsWeb3Gateway.sol:595`) and can still say `"complete":true`. The pager returns INVALID rows on purpose, under any filter (`src/readers/FilesPageReader.sol:540-541`). The Files validator should make such rows impossible (`src/profiles/FilesFinalValidator.sol:91`), so this would hide a broken invariant, not ordinary data. It is still a silent drop.

Not silent, but wrongly labelled:

4. `LensReader` answers `UNKNOWN` when the 64-hop budget runs out (#17), and `historyAt` uses `UNKNOWN` for both "out of hops" and real faults (#14). A limit should say it is a limit.
5. The gateway listing says "partial" and offers no way to continue (#33).
6. The design and interface state a slice cap that the code does not have (#28).

Everything else names its stop: `LIMIT_EXCEEDED`, a named revert, or a scan status with a continuation.

## What I could not determine

- The true cost of `headsAt` at 64 or more accounts. The repo lists it as not covered (`gas/report.json`, `notCovered`). My 9,000 gas per account is derived, not measured. Every lens-scaled figure here rests on it.
- Where the other 80% of a file row's 157,000 gas goes, opcode by opcode.
- Whether Solidity allocates every row at `src/readers/LensReader.sol:485`. I am confident it does, and `FilesPageReader`'s workaround implies it, but I could not compile to confirm.
- Whether the gateway's 300,000 reserve really fails at wide lenses (#34). Computed only.
- The cost of one repeat-check comparison (I used 100 gas).
- Real provider limits on reply size and time. I used the figures in the brief and measured none.
- Whether any v2 Realm is deployed or frozen. That decides whether "raise a Realm limit" is cheap or impossible. The reader-only path I recommend does not depend on it.
- Whether an on-chain consumer of the readers is planned. The design names a `QueryAccumulator` library for paid multi-call reads (`docs/DESIGN.md:976`, `:1424`); it is not in `src/lib` at this commit.
- What the client would need to change. I looked at the SDK by search only.
- Whether the owner means the ruling to cover lens width.

## Decisions asked

1. **Extend the ruling to v2?** Recommended: yes, as one reader release. In it: a caller hop budget for `LensReader` (default 64), paging and a lens-scaled reserve for `web3://` listings (default 64 rows), a status on `admissions`, a distinct "limit" answer for hop exhaustion, the gateway's dropped rows, and two doc corrections. Defaults go in `gas/model.json` under `reads`, where the topic defaults already live and the SDK already reads them. No kernel, index or Realm-limit change.
2. **Lens width.** Recommended: keep 64 for now. The alternative is 254 in the same release.
3. **Path depth 32 on `web3://`.** Recommended: raise or drop it in the same gateway redeploy. Low priority.
