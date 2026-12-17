# Testnet 5: what each contract costs and how each one changes

## Release of 2026-12-17 · local measurement, not a funding instruction

Release `f1f9e390…6efd`, measured as the one below was. The code checks now refuse any code that starts `0xef`; the four
contracts that use them are a few bytes smaller, and the deploy uses 17,199 gas less.

| Alternative | Transactions | Receipt gas | At 715,000 gwei (eHMND) | Balance (eHMND) |
|---|---:|---:|---:|---:|
| Include sample files | 78 | 122,665,235 | 87,705.64 | 109,633 |
| Omit the samples | 73 | 97,357,424 | 69,610.56 | 87,014 |

## Release of 2026-12-16 · local measurement, not a funding instruction

Release `1a349d71…c441`, measured as the Dec 13 candidate below was. The index that can be rebuilt in small steps adds
882,671 gas to the deploy, most of it for a larger history decoder (step G7, 2,006,270 gas, was 1,268,823). The figures
without samples are the total less the five sample steps.

| Alternative | Transactions | Receipt gas | At 715,000 gwei (eHMND) | Balance (eHMND) |
|---|---:|---:|---:|---:|
| Include sample files | 78 | 122,682,434 | 87,717.94 | 109,648 |
| Omit the samples | 73 | 97,374,659 | 69,622.88 | 87,029 |

## Dec 13 candidate · local measurement, not a funding instruction

Release `e43e11f9…8e07` (and the same gas, step by step, on `d390bb44…b74c` of 2026-12-15). Loopback Shanghai, chain id 14853, preloaded factory, initial 715,000 gwei.
Estimates use that constant price, not the sum of locally varying receipt fees. The full table is
[`deploy/gas-shanghai.json`](../deploy/gas-shanghai.json). Both alternatives were also dry-run against
this reference; the required balance is 125% at the fee ceiling, rounded **up** here to whole eHMND.

| Alternative | Transactions | Receipt gas | At that price (eHMND) | Balance (eHMND) |
|---|---:|---:|---:|---:|
| Include sample files | 78 | 121,799,763 | 87,086.83 | 108,859 |
| Omit the samples | 73 | 96,480,142 | 68,983.30 | 86,230 |

The five sample publications alone account for 25,319,621 gas. The largest full step used 12,592,747
gas; without samples the largest was 6,512,958. The seeded Directory is distinct from the shared root
place. Do not assume the browser needs these samples. Confirm the selected client seed works on the
chosen variant. Reprice the separate app content and test poll before budgeting; the older estimates
below are not a measurement of this release. Live timing, code already present and fees may differ.

## Historical measurements and component breakdown · Dec 8–12

For the PM and James, 2026-12-08. James has 200,000 eHMND on loan and returns what is left after the Dec 15
sprint. This note says what the deploy spends, what a later change to each contract costs, and where to save.

Every figure is gas measured on a local chain shaped like Testnet 5 (`deploy/gas-shanghai.json`, head `46e0a6d`),
priced at 715,000 gwei: **1 million gas is 715 HMND**. A keyless dry run against the real Testnet 5 on 2026-12-08
gave the same total. Figures marked *(estimate)* are sums of measured parts for a step nobody has run yet.

Updated later on 2026-12-08: the upgrade command now exists (`tools/efs-upgrade.mjs`) and the swap costs in
section 1 are measured. One earlier figure was wrong and is corrected: a new `LedgerIngress` also needs a new
`LedgerControl`, so that swap is about 8,800 HMND, not 5,900.

> **Status (2026-12-09).** Every figure here was measured on the port branch (`deploy/gas-shanghai.json` there),
> before the targets layout put the shanghai target on main and before the seed ruling of 2026-12-09. Two things have
> changed since: the deploy uses the chain profile (`--chain humanode-testnet5`, docs/HUMANODE-TESTNET5-RUNBOOK.md),
> and the sample seed has no folder: the four files (`readme.txt`, `big.bin`, `remote.txt`, `kite.txt`) are bound at
> the root, so the `humanode/` and `README.md` row below becomes one small inline `readme.txt` and the plan has one
> step fewer.
>
> **Measured again on 2026-12-09, on main `e51cfe9`** (docs/HUMANODE-TESTNET5-RUNBOOK.md "What was rehearsed"): the
> whole deploy is 78 transactions, 113,682,623 gas, **81,283 HMND**, in place of 79, 115,216,784 and 82,380 below;
> `--no-seed` is 73 transactions, about 63,180 HMND, in place of 63,113. 67 of the 78 steps cost the same to the gas.
> The rows below are still the port branch's; the runbook lists the three that moved by more than 1%.
>
> **The release on main `cc2411b` (2026-12-11), from `deploy/gas-shanghai.json`:** the whole deploy is 78
> transactions, 121,639,862 gas, **86,973 HMND**; the tool asks for 108,716 before it starts. `--no-seed` is 73
> transactions, about 68,872 HMND. The raw-text release added 6,372,565 gas (4,556 HMND) and the emoji word rule
> 1,584,578 (1,133 HMND; `TopicWordRule`, step G10.10, is now 6,512,958 gas, 4,657 HMND). What one write costs moved
> too (`gas/model.json`, the shanghai profile): a file bound in a folder is about 9% cheaper than on 2026-12-09, a
> new name record about 18% dearer. The emoji word rule moved no write of an ASCII word by more than 84 gas; a word
> with wide characters is planned at the rule's own constants, which rose (tools/RELEASE.md).
>
> **Earlier Testnet 5 budget (2026-12-12, the node guard
> release, whose deploy costs to the gas what the fold pin's and `cc2411b`'s do).** About **183,600 eHMND** of the 200,000 lent: the deploy 108,716 (what the
> tool asks for; it spends about 86,973), the two library seeds 51,901 and 22,155 (the client's figures for its
> seed at this pin, as the integration owner gave them on 2026-12-11; this repository does not measure them), and
> about 870 for the test vote contracts. So the loan covers one run that can stop and resume, not two runs.
> The optional transfer of the runbook's step 3 (`smoke-send`) adds 15.015 eHMND each time it is sent (21,000 gas).
> Testnet 5 reported a block gas limit of 60,000,000 and a base fee of 715,000 gwei at block 17,456,676
> (2026-12-11); the largest step of the run is 12,592,277 gas (the first half of `big.bin`) and the largest
> without the sample files 6,512,958 (`TopicWordRule`).

## The short version (historical port build)

- The whole deploy is 115.2M gas, **82,380 HMND**. Core is 39,663, the readers and gateway 22,971, the sample
  folder 19,746.
- **Only two contracts sit behind a proxy:** the ledger and the Type registry. James's deploy account upgrades
  them, in one transaction, with no delay. A swap of the ledger's main contract or of the registry costs about
  **2,900 HMND**; one that reaches the ledger's helpers costs **8,800 to 9,700 HMND** (measured).
- **Everything else is fixed code.** Readers, the gateway and the poll are replaced by deploying a new copy and
  pointing the client at it. The index is replaced through the same upgrade transaction as the ledger.
- **There is a command for upgrades: `tools/efs-upgrade.mjs`.** It was rehearsed on a local chain on 2026-12-08
  (five cases, each verified). The runbook's section "Fixing the core after the deploy" says what James runs.
- **Recommended saving: deploy with `--no-seed`, and leave the gateway for later.** That is about 59,100 HMND in
  place of 82,380. `--no-seed` alone needs no tool change and gives 63,113.
- **James's folder-tag-community model needs no change to the ledger or the registry.** One part of it could need a
  new index generation (named entries directly under a topic). Details in the last section.

## 1. Every contract, by how it changes

### Group A: behind a proxy (2 contracts)

| Contract | Step | Gas | HMND | What it is |
|---|---|---:|---:|---|
| `LedgerCore` | G13 | 3,361,823 | 2,404 | the ledger's code; the ledger's address is a proxy that points at it |
| `TypeRegistry` | G14 | 3,449,092 | 2,466 | the registry's code, behind its own proxy |

Three more contracts are fixed code but are swapped only together with `LedgerCore`, because `LedgerCore` holds
their addresses as constants:

| Contract | Step | Gas | HMND | What it does |
|---|---|---:|---:|---|
| `LedgerIngress` | G1 | 4,183,075 | 2,991 | checks a publication before anything is written |
| `LedgerApply` | G2 | 1,267,045 | 906 | writes the rows |
| `LedgerControl` | G2c | 4,041,456 | 2,890 | the upgrade and freeze logic |

**Who signs.** The owner of the `RealmController`, which is the account that deployed. Nobody else can. The owner
can hand over to another account (a Safe, for example) in two transactions.

**Delay.** None. One transaction, `RealmController.activate`. It only needs no publication to be half-way, which is
always true between transactions.

**What a swap costs.** New code is deployed first, then one `activate` call.

| Swap | Gas | HMND | |
|---|---:|---:|---|
| The `activate` call alone, same code | 674,971 | 483 | measured, 1 transaction |
| New `LedgerCore` only | 4,036,406 | 2,886 | measured, 2 transactions |
| New `LedgerIngress` (brings a new `LedgerControl` and `LedgerCore`) | 12,260,961 | 8,767 | measured, 4 transactions |
| New `LedgerCore` and all three helpers | 13,528,018 | 9,673 | measured, 5 transactions |
| New `TypeRegistry` | 4,125,890 | 2,950 | measured, 2 transactions |

The helpers hold each other's addresses as constants: `LedgerControl` holds the ingress and the apply delegate,
and `LedgerCore` holds all three. So a new ingress or apply delegate always brings a new `LedgerControl` and a new
`LedgerCore`, and a new `LedgerControl` brings a new `LedgerCore`. An earlier version of this table left
`LedgerControl` out of the ingress row and said 5,880.

**Every upgrade changes the execution set.** A save built for the old one is refused, so the SDK and the client
need the new deployment file straight after each upgrade. The command writes it.

**One swap is expensive: a change to the storage layout.** Every reader, the gateway and the index hold the layout's
id as a constant. If an upgrade changes how the ledger stores its rows, all of them are deployed again: about
31.8M gas, **22,750 HMND**, on top of the swap. An upgrade that leaves the layout alone does not touch them.

**The command.** `tools/efs-upgrade.mjs` reads the deployment file and the chain, creates the new code, sends the
`activate` call, checks the result (46 checks) and writes the new deployment file. It was rehearsed on a local
Humanode-shaped chain for the five rows above. No fix exists yet, so the rehearsal swapped in the same code at
new addresses; a real fix follows the same steps. It has not run on Testnet 5, where nothing is deployed yet.

### Group B: fixed code, replaced through the controller (the index)

| Contract | Step | Gas | HMND |
|---|---|---:|---:|
| `RealmIndex` (generation 1) | G19 | 5,058,646 | 3,617 |
| `IndexReads` | G19a | 6,076,717 | 4,345 |
| `FilesFinalValidator` | G12 | 1,171,761 | 838 |
| `PostingStore` | G16 | 1,917,724 | 1,371 |
| `BitmapStore` | G17 | 1,869,949 | 1,337 |
| `IndexReplayDecoder` | G7 | 1,268,823 | 907 |

The index keeps the lists (a folder's entries, a topic's tags, who said what). The validator holds the rules for
folders and tags, for example "a folder entry's parent is a folder or an address".

A change to a list or to one of those rules is a **new index generation**: new `RealmIndex`, `IndexReads` and
validator, the two stores kept, switched on by one `activate` call. About 16.7M gas, **12,000 HMND** *(estimate;
the activation is priced as the genesis one, 4.44M)*. A new list that must be filled from history costs more, by
how much has been written: about 479k gas for each file already in the Realm on main's figures.

A new generation is new code. The design allows it and a test generation proves the mechanics, but each real one
needs writing and review. Readers find the live index at each call, so they are not deployed again.

### Group C: fixed code, replaced at a new address (the periphery)

Nothing on the chain points at these except where the last column says so. The SDK and the client take every
address from `efs-deployment.json`, so a replacement means a new line in that file and a new client build.

| Contract | Step | Gas | HMND | Who must point at a new one |
|---|---|---:|---:|---|
| `LedgerReads` | G3 | 3,213,000 | 2,297 | every reader and the gateway hold its address: they are deployed again with it |
| `LedgerViews` | G4 | 4,141,299 | 2,961 | the same |
| `LensReader` | R1 | 3,861,751 | 2,761 | the deployment file; one listing call (118 HMND) |
| `FilesPageReader` | R2 | 2,838,914 | 2,030 | the deployment file; the gateway holds its address; one listing call |
| `TopicMineReader` | R6 | 3,422,908 | 2,447 | the deployment file; one listing call |
| `TopicEveryoneReader` | R7 | 3,688,910 | 2,638 | the same |
| `TopicLookupReader` | R8 | 3,774,362 | 2,699 | the same |
| `EfsWeb3Gateway` | R5 | 3,465,440 | 2,478 | the deployment file; every `web3://` link already handed out names the old address |
| `EfsWeb3Content` | R5a | 2,140,606 | 1,531 | the gateway holds its address: they go together (4,008 for both) |
| `KeysView` | R0 | 381,713 | 273 | the deployment file |
| `ReaderDirectory` | G8 | 377,313 | 270 | nothing; it is a public list anyone adds to |
| The five listing calls | R3, R4, R9 to R11 | 821,668 | 587 | |

An old copy keeps working after it is replaced. The old gateway keeps serving the links that name it.

The poll is separate from this deploy (runbook section 8): `GatedPoll`, `BiomapperGate` and `TestGate`, 1.22M gas,
**870 HMND** for all three. They have no owner. A new `GatedPoll` starts every count at zero. A new gate changes
every poll id that names it. The client reads their addresses from `poll-deployment.json`.

### Group D: fixed, where a change means new data or a new deploy

| What | Why |
|---|---|
| The ledger's and registry's addresses | The Realm's id is made from the ledger's address, the chain id and the salt. A new address is a new Realm. |
| How ids are made (record, file, folder entry, tag, topic) | The code can be upgraded, but changing a rule gives every existing thing another id. That is a new Realm in practice. |
| The 13 Types and their rules (2 to 3 small transactions each, 390 to 740 HMND a Type) | A rule never changes. A corrected rule is a new Type with a new id, and nothing already written moves to it. For the Files and Topic Types the validator and the readers hold the ids, so a new one also means a new index generation and new readers, and the demo content is written again. |
| `DescriptorStore` (G5, 155 HMND), `RealmGenesis` (G15 and G18, 4,536 HMND) | Used once. Nothing is expected to change. |
| The freeze | One-way. After it nothing in group A or B can change. Do not call it on Testnet 5. |

A new Type for something new (a view-config Type, say) is not in this group: anyone registers one, for the cost
in the table, and nothing else moves.

## 2. HMND by group

| Group | Transactions | Gas | HMND |
|---|---:|---:|---:|
| **Core** | **56** | **55,472,119** | **39,663** |
| Ledger and registry code (G13, G14) | 2 | 6,810,915 | 4,870 |
| The ledger's three helpers (G1, G2, G2c) | 3 | 9,491,576 | 6,786 |
| Genesis, controller, the two activations (G15, G18, G20, G20b) | 4 | 11,460,061 | 8,194 |
| Index (G7, G12, G16, G17, G19a, G19) | 6 | 17,363,620 | 12,415 |
| The 13 Types (store, rules, policy, blobs, registrations) | 41 | 10,345,947 | 7,397 |
| **Periphery** | **16** | **32,127,884** | **22,971** |
| Read facets (G3, G4) | 2 | 7,354,299 | 5,258 |
| Files readers, directory, keys (G8, R0 to R4) | 6 | 7,788,791 | 5,569 |
| Topic readers (R6 to R11) | 6 | 11,378,748 | 8,136 |
| Gateway (R5a, R5) | 2 | 5,606,046 | 4,008 |
| **Sample folder** | **7** | **27,616,781** | **19,746** |
| The root folder (always published) | 1 | 670,106 | 479 |
| `humanode/` and `README.md` (port seed; now `readme.txt` at the root, one step) | 2 | 3,420,649 | 2,446 |
| `big.bin` | 2 | 18,520,861 | 13,242 |
| `remote.txt` | 1 | 2,764,499 | 1,977 |
| `kite.txt` | 1 | 2,240,666 | 1,602 |
| **Total** | **79** | **115,216,784** | **82,380** |

The tool asks for 1.25 times the expected cost in the account before it starts.

## 3. Changes we already expect

| Change | Group | Cost when it comes |
|---|---|---|
| Gateway: paths from the shared root, `?lenses=`, `.md` as text | C | a new gateway, 4,008 HMND, and the old 4,008 is spent |
| Links from `humanode/` to the collections (held) | data | two folder entries, about 1,000 to 1,500 HMND *(estimate)* |
| The poll, if a gate or the counter changes | C, separate | 870 HMND for all three; counts start again |
| Humanode replaces its Biomapper contract | C, separate | a new `BiomapperGate`, part of the 870 |
| The word rule's non-ASCII table (waits on James's Unicode answer) | D | the three Topic Types get new ids: about 13,700 HMND and every tag written again *(estimate)*. **Recommend: do not do it on Testnet 5.** ASCII words behave the same before and after; only ids differ, and those matter for a lasting network, not for this one. |
| Named entries directly under a topic, if the tag talk wants them | B | a new index generation, about 12,000 HMND *(estimate)* |
| A session key, so that saves need no wallet prompt (a proposal, not built) | A | new ingress, with the `LedgerControl` and `LedgerCore` it brings: about 8,800 HMND (measured for code of today's size) |

## 4. Ways to save

What the money buys today: the deploy 82,380, the library seed 58,900 (the PM's figure) and the poll 870 come to
142,150 of 200,000. That leaves 57,850 for demo writes, votes, mistakes and upgrades.

| Option | Saves | Needs | |
|---|---:|---|---|
| **1. `--no-seed`** | 19,267 | nothing; the flag exists and is rehearsed | **Recommended** |
| **2. Leave the gateway out, deploy it once its changes are decided** | 4,008 now, and 4,008 not spent twice | a small tool change and one rehearsal; the SDK dev must confirm a deployment file with no gateway is read | **Recommended** |
| 3. Keep the sample folder but drop `big.bin` | 13,242 | a seed change and one rehearsal | Only if option 1 is refused |
| 4. Drop `kite.txt` or `remote.txt` | 1,602 or 1,977 | the same | Small |
| 5. Leave the topic readers for later | 8,136 now, nothing in the end | a tool change | No: the client's tag views need them |

**Why `--no-seed`.** Nothing in the core depends on the sample folder. Each of its files can be written later for
the same price, so waiting costs nothing. `big.bin` is 20,000 random bytes that show chunked storage, and it is
two thirds of the folder's cost. And the place of `/humanode/` is being decided: if it becomes a topic, a folder of
that name in the root is 2,446 HMND spent on the wrong shape.

**`README.md` alone, later:** creating `humanode/` and its `README.md` costs 2,446 HMND (956 and 1,490), the same
as in the deploy. It is written from the deploy account, in the client, or by a small seed option I can add.

**Why wait with the gateway.** Three changes to it are already held for the tag talk, and it cannot be upgraded,
only replaced. As far as I know the demo's client does not read through it (the client dev should confirm).
`remote.txt` is the one sample file that needs it, and `--no-seed` leaves that file out.

**With options 1 and 2:** the deploy is 82.66M gas, **59,105 HMND** (73,881 in the account to start). Deploy,
library and poll then come to 118,875, leaving about 81,000.

**For the content plan.** Cost follows records, as the PM measured, with two additions from the gas model:

- **Bytes kept on the chain are not free: about 0.5 HMND a byte** (22,791 gas for each 32 bytes). The 490 extra
  bytes of `README.md` cost 248 HMND. A 20 KB file costs about 13,000. Anything larger than a few hundred bytes
  belongs on Swarm, where a file costs the same whatever its size (`kite.txt`: 1,602).
- **Each transaction carries a fixed 239 HMND** (333,844 gas). Files written in one publication share it. One
  publication holds up to 64 actions and 16,384 body bytes, by one author.

Rough marginal prices, from `gas/model.json`: a small inline file about 860 HMND plus its bytes; a first tag about
300; a property on a thing (a view setting, a label) about 240 plus its value.

## 5. Does James's model need a core change?

His model, as relayed: `/humanode/` is at once a folder, a tag and a community-owned space. The "directory" is the
items tagged `humanode`, filtered to files and folders. A view-config file in the folder, read through lenses,
holds theme, filters and sorting. The order is the user's saved view, then the community vote, then everyone, then
EFS defaults.

**Answer: no change to the ledger or the registry.** Most of it is reading. I worked from the two sentences above,
not from his full text, so treat the "one part" below as the place to look when the tag talk has notes.

| Part of the model | Where it lives today | Needs |
|---|---|---|
| `/humanode` as a place nobody owns | The topic `/humanode`. Its id comes from the word alone. Anyone registers it once. | nothing |
| Items tagged `humanode` | Built: a tag on any file, folder or address, with a number. The lists per topic exist from the first deploy, per author and across all authors. | nothing |
| "Filtered to files and folders" | A tag row gives the thing's id. Telling a file from a folder from another record is one more read per row. | SDK or client; a small reader contract later if it is slow (about 2,500 HMND) |
| A view-config file read through lenses | Built: the `property` purpose. One value per author per key on any thing, and the lens reader picks the first author in the lens who set it. | SDK and client |
| The user's saved view first | The user's own account first in the lens. | client |
| The community vote | Two kinds exist. The index counts, for each tagged item, how many accounts say yes now (exact, but one person can use many accounts). `GatedPoll` counts one vote per person through Biomapper. | client; the poll is periphery |
| Everyone, if on | Built: the all-authors lists and readers. | client |
| EFS defaults | A constant in the client, or a last account in the lens. | client |

**The one part that is not there: a name directly under a topic.** A tag files a thing under a topic; it carries no
name. A named entry (`README.md` in `humanode/`) is a folder entry, and the validator accepts a folder entry only
under a folder or an address (rule 2). So today:

- `/humanode/README.md` as one lookup under the topic `/humanode` cannot be written.
- What works instead: the file keeps its name where its author filed it (their own folder or address), and is
  tagged into `/humanode`. The client shows the tagged files with those names. A lookup by name means reading the
  topic's list, which is fine at demo size.

If the tag talk decides that named entries must sit directly under a topic, that is a new validator, so a new
index generation (group B, about 12,000 HMND, and new code to write and review). It is not a ledger upgrade.
Doing it before the deploy would cost no HMND, but it would move the release and need its own review in the week
before the demo. **Recommend: deploy on the current release, and decide after the tag talk.**

Three smaller limits, none of them core:

- The gateway does not serve topic paths or root paths (group C, already listed).
- The exact count per item is of yes votes. A "half or more say yes" rule needs the no votes too, which the index
  does not count exactly once someone withdraws. The Biomapper poll gives exact counts for the demo.
- Sorting by votes or by number is the client's work; the chain lists in first-stated order.

## 6. What I need decided

1. **`--no-seed` for the Testnet 5 deploy?** Recommend yes.
2. **Leave the gateway out for now?** Recommend yes, if the SDK dev confirms the deployment file reads without it.
   It needs a tool change and one more rehearsal from me.
3. **Build and rehearse the upgrade command now?** Done on 2026-12-08: section 1 has the measured figures.
