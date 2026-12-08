# A Shanghai build of the contracts (design note, and what was built on the proposal branch)

Status: decided on 2026-12-06 (section "The decision"). The core build stays modern (Prague, and later forks) on
`main`; the Shanghai build is a derived edition for chains like Humanode, kept on this branch and never merged into
`main`. The note was written 2026-12-01 as a proposal for the Humanode question; on `main` it changes no file under
`src/`.

On 2026-12-04 the note was built on a branch, `fable/2026-12-04-shanghai-port`, so the decision can be made on
measurements and not on a crude patch. That branch compiles the default profile for Shanghai. **"As built"**, the last
section, says what was built and measured there. The sections before it are the note as it was written and are not
changed: where it says "nothing is built", read "nothing is built on main".

## Why

Some EVM chains stop at Shanghai. Humanode (mainnet chain id 5234, testnet5 14853; Substrate Frontier) is one:
`PUSH0` works; `MCOPY`, `TSTORE`, `TLOAD`, `BLOBHASH`, `BLOBBASEFEE` and `CLZ` are invalid there (measured by the
integration owner against the public RPCs on 2026-12-01). The release is compiled for Prague and uses two Cancun
opcodes directly, so it cannot be deployed on such a chain as it is.

## What was measured (a throwaway worktree at main `62ca981`, solc 0.8.37, via-IR, `evm_version = "shanghai"`)

- **The source does not compile for Shanghai.** Two things stop it: `mcopy` in assembly (16 sites under `src/`:
  `LedgerReads` 8, `IndexDeployer` 2, and one each in `LedgerCore`, `EfsWeb3Gateway`, `EfsWeb3Content`, `CodeScan`,
  `LensReader` and `FilesPageReader`; 8 more in three test files) and the publication lock's `tload` and `tstore`
  (`LedgerStorage._lockWord`, `_setLockWord`, and the hot getter `exttload`).
- **With a crude patch it compiles and passes.** The lock in an ordinary storage slot, each `mcopy` replaced by a
  word-copy loop: every contract under `src/` stays inside the 19,660-byte budget (largest: `LedgerIngress` 19,058,
  `LedgerViews` 18,867, `RealmIndex` 18,770, `LedgerControl` 18,387, `LedgerCore` 15,124), and the suite runs 146
  suites, 1,616 passed, 1 failed, 1 skipped. The one failure is a gas band (a plain publish's per-leaf execution gas,
  30,549 against 30,200): the patch's extra cost, not a change of behaviour. One test contract
  (`DescribedTypeRule.t.sol`) no longer fits the stack without `MCOPY` and was left out.
- **Every Type id is unchanged.** All 13 rule contracts compile to byte-identical runtime for Shanghai and for
  Prague. A Type id is `keccak(domain, shape, refs, rule runtime codehash)`, so the Type ids, and with them every
  record id, are the same on a Shanghai chain as on any other. Ids stay portable (design E9).

## The changes

### 1. The publication lock in ordinary storage

The lock is one word at the `efs.ledger.lock` root: `phase | stagedPublication | admissionFrontier |
mutationsSnapshot`. It is the kernel's re-entrancy lock and what `phase()` and `exttload` show a callback while a
publication runs. Today it is transient (EIP-1153).

The port keeps the slot and the word and changes only the two opcodes: `sload` and `sstore`. The code already clears
it: `_run` sets it, `_begin` and `_final` update it, and `_final` ends with `_setLockWord(0)`. There is exactly one
successful return from `_run`, after that clear; every other exit is a revert, which restores the word.

**The new failure mode, and its test.** With transient storage a missed clear heals itself at the end of the
transaction. With ordinary storage it would leave the Realm locked for good. No such path exists today. The port adds
an invariant, checked after every call in the suite that returns (publications, every control function, every refused
call that is caught): the lock word is zero. It also adds the same check to the fixture's `verify`.

**Cost.** A transient write is 100 gas. The stored lock costs 22,100 for the first write of a publication (zero to
nonzero, cold), about 100 for each of the two updates, and 100 for the clear, which earns a 19,900 refund (capped at
one fifth of the transaction's gas by EIP-3529, always met here). Net: about 2,300 more per publication, and about
20,000 more that the transaction must be given up front. `kernelTail` (20,000 today) covers the kernel's work after
the index callback, which now includes the clear; it and every measured row are re-measured.

### 2. A copy helper for the 16 `mcopy` sites

One internal function, `Mem.copy(dst, src, length)`, reviewed once and used at every site: whole words in a loop,
then the last partial word under a mask, so it never writes past `dst + length`. It is `pure` (several sites are in
`pure` functions, so the identity precompile cannot be used). It copies forward, so it requires that `dst` is not
inside `(src, src + length)`; each of the 16 sites is checked against that and the check is written beside it. A unit
test compares it with a reference for every length from 0 to 96 and for a long buffer, with canaries before and after
the destination.

The one test contract that no longer fits the stack is split.

### 3. The layout id

`vectors/layout.json` marks `efs.ledger.lock` as `transient: true`. In this build it is a persistent slot, so the
manifest changes and the layout id with it. Nothing else in the layout moves. The hot ABI keeps `exttload(bytes32)`
with its selector; in this build it reads storage. Whether to keep that name or add a plainly named getter is a small
question for the review.

### 4. Gas rows

Every row of `gas/model.json` moves: the lock by a few hundred to a few thousand gas a publication, every copy by a
little. The model, the floor constants and the planned batch sizes are regenerated from this bytecode, and the
intrinsic-gas and calldata clean-up (tools/RELEASE.md §15) should be done in the same pass.

A chain like Humanode also needs a third schedule beside `prague` and `amsterdam`: no state-gas dimension and no
EIP-7825 cap (the ceiling is what one transaction may use on that chain, to be measured). The Realm's floor prices
are `Limits` fields set at activation, so they need no code. The profile must be calibrated on the chain itself: the
floor relies on exact `gasleft` arithmetic, the 63/64 rule, cold and warm slot prices and `SSTORE` refunds, and
Frontier's EVM is not Geth's.

### 5. Deployment

The plan deploys by CREATE2 through Arachnid's proxy at `0x4e59…956C`. On Humanode it is absent and cannot be
created: its presigned transaction offers 100 gwei a gas, below the chain's fixed 715,000 gwei base fee. The Safe
singleton factory (`0x914d…43d7`, present) has the same code and calling convention; the plan takes the factory as a
parameter, with its code hash checked. Addresses then differ from the fixture's; Type ids do not.

The only deployer today is the fixture tool, which drives anvil with a public key. A tool that deploys to a real
network with a real key, resumes after a failed step and verifies afterwards does not exist and is not part of this
note.

## The decision: one bytecode, or two editions

**Decided by James on 2026-12-06: two editions, Ethereum first.** His words: "I'd rather EFS v2 be modern and try to
use all new EVM features but Humanode is a thing I'm targeting to see if any opportunities come from it. So if we
need Humanode / old EVM stuff then lets try to design it in a way where it's somewhat hidden and doesn't cause too
much grief to the "real" codebase. And yes, this might cause bugs but I'd rather EFS v2 be Ethereum aligned with
forks for alternatives than compromise the core project for Humanode or other non-Ethereum chains."

What follows from it:

- The core build on `main` is compiled for the current Ethereum fork and may use every new EVM feature. It takes no
  cost, in code or in gas, for an older chain's sake.
- The Shanghai build is a derived edition. It lives on this branch, `main` never builds it by default, and `main`'s
  required checks do not depend on it. A bug that exists only in the edition is an accepted risk.
- The 13 Type ids are the same in both (section "What did not move"), so a record id means the same thing on every
  chain. The layout id, the release digest and the addresses differ by edition.
- The first release of the edition is this branch's build (release digest `0xe1fea933…bb81`), deployed to Humanode
  Testnet 5 with `docs/HUMANODE-TESTNET5-RUNBOOK.md`. How the edition is kept after that is in `docs/EDITIONS.md`:
  a fork branch with a guarded delta, and tags for its releases.
- The recommendation below, one Shanghai bytecode on every chain, was the contracts dev's and the integration
  owner's. It is overruled. The two options are kept as they were written, for the record.

**One bytecode.** Compile the release for Shanghai on every chain. Shanghai bytecode runs on Prague and Amsterdam
chains unchanged.
- For: one kernel to review, audit, measure and keep; one layout id and one execution set definition; every chain's
  deployment is the same code.
- Against: every publication pays about 2,300 gas more on chains that have transient storage (on Amsterdam the lock
  is one slot that is set and cleared in the same transaction, so it should cost no state gas, but that must be
  measured); the copy loops cost a little more than `MCOPY`.

**Two editions.** Prague for Ethereum, Shanghai for chains like Humanode.
- For: Ethereum deployments keep the cheaper opcodes.
- Against: two kernels and two layouts to review and keep in step for as long as both exist; every later change is
  made, measured and released twice; a difference between them is a bug nobody is looking for.

**Recommendation (overruled on 2026-12-06, see above): one bytecode, compiled for Shanghai.** The cost is about 0.1% of a typical publication (2,300 gas
in 2.3 million). The saving is half the surface that has to be right before a freeze. Record ids are portable either
way, so this is a choice about engineering cost, not about users' data. It should be made before the first lasting
deployment anywhere, because the layout id is a one-way door.

## What this note does not do

It builds nothing. It does not settle the open pre-freeze gates (tools/RELEASE.md §15): the provisional Topics Type
ids, the freeze and upgrade machinery, the signed lane, the model's known gaps. A Shanghai build makes a deployment
on Humanode possible; it does not make a lasting one ready.

## As built (branch `fable/2026-12-04-shanghai-port`, 2026-12-04, against main `b2b7e21`)

The kernel's behaviour changed in two places and nowhere else: the publication lock is read and written with
`SLOAD` and `SSTORE`, and every `mcopy` is a call of `Mem.copy`. Nothing under `src/profiles/` changed.

### The seed's remote file (2026-12-08)

On main the seed's `remote.txt` names `web3://0x0000000000000000000000000000000000000000:31337/remote.txt`, a
constant: the zero address on anvil's chain id. On any other chain a reader has no endpoint for chain 31337, so the
sample file could not be read (`UNSUPPORTED_LOCATOR`), and on chain 31337 there is no contract at the zero address.
This edition's seed (`efs-fixture-seed/6`) builds the locator from the deployment:

```text
web3://<the deployment's EfsWeb3Gateway, lowercase>:<the deployment's chain id>/~efs/v/<revision record id>
```

The revision is a second `files-root/1` record of `remote.txt`'s own subject, form 0, holding the 74 bytes of the
text. `G22.remote` publishes it before the location record and never binds it as the HEAD; the HEAD stays the form-1
revision naming the `files-external/1` record. A revision link is fixed bytes and has no folder name in it, so the
sha256 in the location record holds whatever is renamed or republished later. The gateway cannot serve
`/remote.txt` or `/humanode/remote.txt`: a first segment that is a plain word is a topic path (501), and the file's own
path is the location itself (307).

`tools/deploy-plan.mjs` (`remoteLocator`, `seedRootDirectory`, `seedPlan`), no contract and no artifact: the
release digest did not move. Verify follows the locator as a `web3://` client does and compares the body with the
length, sha256 and text the location record claims (two more checks: 741 on a network deployment). The step is one
action longer (34 admissions, 21 records): 2,764,499 gas, was 2,447,073; `G22.swarm` after it is 2,240,666, was
2,218,766; the whole plan 114,869,074, was 114,529,772 (`deploy/gas-shanghai.json`, measured again). Main still
has the constant: the same change there waits on the SDK's fixtures, which pin the old file as their "no contract
at a `web3://` address" case.

### The seed's folder (2026-12-08)

On main the seed's folder is `docs/` and its first file is `readme.txt`, 18 bytes. In this edition the folder is
`humanode/` and the file is `README.md`, 508 bytes (James, 2026-12-08: on Testnet 5 the root sample folder is
`humanode/` and it leads to the library). The folder holds four files:

| File | What it is |
|---|---|
| `README.md` | Kept inline (form 0). It says the folder is the Humanode community library, names the two collections ("Humanode projects", "Getting started on Humanode"), says they are opened from the links the library's seed prints, and names the three samples below. |
| `big.bin` | 20,000 bytes kept on the chain in chunks. Unchanged. |
| `remote.txt` | Read through the deployment's own `web3://` gateway (the section above). |
| `kite.txt` | Kept on Swarm. Unchanged. |

The README holds no object id and no link: the collections' ids do not exist until the library is seeded, by the
curators' accounts and after this deployment. `tools/deploy-plan.mjs` (`SEED_FOLDER`, `README_FILE`), still seed
version `efs-fixture-seed/6`, which no deployment had used.

What moved and what did not. The seed's salts are the same as main's, so the folder's `files-directory/1` record
(`0xbc585abf…0443`), its scope key and the README's subject id (`0xb77c10b5…4065`) are main's. The folder's name
record and binding key moved with the name, and the README's name record and HEAD record with its name and bytes.
`big.bin`, `remote.txt` and `kite.txt` kept every id. No contract and no artifact changed: the release digest did
not move. `test/vectors/locators.json` still labels one vector "the fixture seed's docs/kite.txt": it is a label in
a file the release hashes, and the record it describes is the same.

Gas (`deploy/gas-shanghai.json`, measured again): `G22.folder` 1,336,598, was 1,335,918; `G22.file` 2,084,051, was
1,737,021 (the 490 more bytes of the README, about 248 HMND at 715,000 gwei); the whole plan 115,216,784, which is
687,012 above the plan before both seed changes. Verify still has 741 checks on a network deployment and 744 on the
default fixture.

Two things a reader should know. The gateway's extension table has `txt` and no `md`, so the gateway serves
`README.md` as `application/octet-stream`: the file is inline and has no descriptor to carry a media type. And
`gas/report.json`'s fixture journal is the Prague reference run of main's seed; it was not measured again for this
edition's seed.

### The lock: every path that sets it

`LedgerStorage._lockWord` is an `SLOAD` and `_setLockWord` an `SSTORE` at the same slot
(`0x4c4f67d8…2c00`, the ERC-7201 root of `efs.ledger.lock`). The word and its packing did not change.

Who writes the word: `LedgerCore._run` (twice: PREPARING with a zero snapshot, then with the registry's mutation
count), `_begin` (APPLYING), `_final` (FINAL, then zero). Nothing else. `LedgerControl` reads it once
(`_checkIndex`, the kept-index branch of an activation) and never writes it. `LedgerIngress` has no `SSTORE` at all
(`tools/checks.mjs` lints its bytecode) and reads the phase only as the index echoes it. `LedgerApply` does not touch
it. `TypeRegistry`, `RealmController`, `RealmIndex`, `IndexReads` and the stores read `phase()` on the ledger.

Why no returning path leaves it set (the comment at the clear in `_final` says the same):

- only `_run` takes the word from zero, and `_run` is private, reached from `execute` and `executeSigned`, each
  `return _run(...)`;
- `_run` has one `return`, on the line after `_final`. `_begin`, `_applyOne`, `_notifyIndex`, `_recheck`,
  `_emitAdmitted` and `_final` have none;
- the only assembly in `LedgerCore` that ends a call is the `revert` in `_bubble`;
- a delegate runs in its own `DELEGATECALL` frame, so what it does ends that frame and not the kernel's; a failed
  delegate call is bubbled as a revert;
- every other exit between the first write and the clear is a revert or running out of gas. Both undo the frame's
  writes, the lock's among them, back to the zero the call started from.

No returning path with the word nonzero was found.

### The copy helper: the 16 sites

`src/lib/Mem.sol`, `Mem.copy(dst, src, length)`: whole words in a loop, then the last partial word under a mask. It
writes exactly `[dst, dst + length)`. It copies forward, so it is right when the regions do not overlap or when
`dst <= src`, and wrong when `dst` is inside `(src, src + length)`. `MCOPY` is a memmove; none of the sites needed
one:

| Site | Destination | Source | Why they do not overlap |
|---|---|---|---|
| `LedgerCore._applyOne` | a slot of the `effects` buffer | the apply delegate's reply | `effects` is allocated before the loop, the reply after it |
| `LedgerReads.describe` (2) | the free memory pointer | the `Description` struct, then its `limits` | every allocated object ends at or below the free pointer |
| `LedgerReads._slice` | `out`, a new `bytes` | the body words read after it | `out` is allocated first and ends below `words` |
| `LedgerReads._return` (4) | the free memory pointer | the `Revision` struct, its `components`, its `limits` | as `describe` |
| `LedgerReads._returnFlat` | the free memory pointer | a struct | as `describe` |
| `IndexDeployer._createReads` (2) | `code`, a new `bytes` | the initcode, then the encoded arguments | `code` is allocated after both |
| `EfsWeb3Gateway._cut`, `EfsWeb3Content._cut` | `out`, a new `bytes` | a range of `b` | `out` is allocated after `b` |
| `CodeScan.scan` | scratch reserved at the free memory pointer | the runtime | the scratch is above the runtime |
| `LensReader` (the record body) | `body`, a new `bytes` | the facet's reply | `body` is allocated after the reply |
| `FilesPageReader._bytes` | `out`, a new `bytes` | the facet's reply | `out` is allocated after the reply |

The 8 `mcopy` calls in tests were four copies of one pattern (initcode, then constructor arguments). They now call
`test/harness/MemJoin.sol`, which calls `Mem.copy`.

### The invariant: the lock word is zero after every call that returns

Checked in three places.

- `test/invariant/LockInvariant.t.sol`: a stateful invariant over a handler with one function per kind of call:
  PUBLISH, REUSE, CREATE, BIND, UNBIND, RELEASE, WITHDRAW, a mixed batch, guarded publications (a fresh and a stale
  read set), signed publications (plain, guarded and with a wrong nonce), key principals, refused calls caught with
  `try` (a refusing rule, a wrong nonce, an empty batch, a bad shape, the wrong body), publications cut short at a
  random gas limit, a rule that re-enters `execute`, activations over every malicious index double of the suite
  (it re-enters `execute`, `abortTransition` and `activate` from both callbacks; it refuses, writes, burns its
  budget or answers badly in the final call), transitions begun and aborted, and control calls by a stranger. After
  every inner call it reads the word through `exttload`, `extsload` and `vm.load`, and the phase. Under
  `FOUNDRY_PROFILE=ci`: 24 runs of depth 96, 2,304 calls, no violation. A fixed walk beside it proves that every
  kind of call lands at least once and that a callback reads a nonzero stored word (phase APPLYING) while a
  publication runs.
- The shared execute helpers every suite goes through call `LockCheck.assertClear` after each `execute` and each
  refused call: `KernelFixture._exec`, `_execAs` and `_expectNoChange`, `GuardBase`, `ControlFixture`,
  `DescribedRealm`, `FilesRecipesBase._exec` and `_execAs`, `FilesPageHarness`, `LensHistory`. So the full suite
  checks it after every publication it makes.
- `tools/efs-fixture.mjs verify` reads the word three ways (`exttload`, `extsload`, `eth_getStorageAt`) and the
  phase on the deployed Realm, and fails unless the word is zero and the phase IDLE.

### What the first run found (fixed in the tests, not in `src/`)

The wip was committed without a run. The first full Shanghai run had 49 failures: 45 read the `shanghai` rows of
`test/vectors/floor-plan.json`, which did not exist yet, and four were test bugs. `Mem.t.sol` kept the buffers of
2,425 cases and ran out of gas; the lock-pattern probe in `FloorPrices.t.sol` measured four stores in one assembly
block and the optimizer removed the two that a later store overwrote; the invariant's handler ran the fixture's
setUp in its constructor, where a contract has no code and its publications are refused `E_NATIVE_AMBIGUOUS`; and
`BuildGas.t.sol`'s per-leaf bands were set from Prague figures (below, "Gas"). Two more came out of the next runs:
the invariant's key-principal call read the nonce after `vm.prank`, so the read used up the prank; and the fixed
walk's bound counted more calls than it makes (87; it now asks for 80). On amsterdam `FloorReconcile` needed the
lock's state gas (below, "Gas").

`DescribedTypeRule.t.sol` was split at one expression, not into two contracts: the eight-part `bytes.concat` that no
longer fit the stack without `MCOPY` is now two, the second taking the first's result, with the same bytes. No
assertion was removed (the diff against `b2b7e21` is 7 lines added, 1 changed).

### Sizes

Runtime bytes of the release units, this build against main `b2b7e21` (budget 19,660):

| Unit | This build | `b2b7e21` | Change |
|---|---:|---:|---:|
| `LedgerIngress` | 19,058 | 19,027 | +31 |
| `RealmIndex` | 18,770 | 18,733 | +37 |
| `LedgerControl` | 18,387 | 18,363 | +24 |
| `LensReader` | 17,507 | 17,399 | +108 |
| `TopicLookupReader` | 17,111 | 17,081 | +30 |
| `RealmController` | 17,040 | 17,013 | +27 |
| `TopicEveryoneReader` | 16,714 | 16,688 | +26 |
| `EfsWeb3Gateway` | 15,618 | 15,565 | +53 |
| `TypeRegistry` | 15,548 | 15,516 | +32 |
| `TopicMineReader` | 15,487 | 15,461 | +26 |
| `LedgerCore` | 15,083 | 15,029 | +54 |
| `LedgerReads` | 14,585 | 14,286 | +299 |
| `IndexReads` | 13,245 | 12,960 | +285 |
| `FilesPageReader` | 12,787 | 12,676 | +111 |
| `EfsWeb3Content` | 9,566 | 9,371 | +195 |
| `IndexReplayDecoder` | 5,611 | 5,578 | +33 |
| `RealmGenesis` | 5,157 | 5,121 | +36 |
| `ProxyAdmin` | 865 | 838 | +27 |

The other 23 units are the same size as on `b2b7e21`: LedgerViews, BitmapStore, PostingStore, LedgerApply, FilesFinalValidator, FilesExternalContentRule, TopicWordRule, FilesContentRule, TextRule, FilesNameRule, KeysView, ReaderDirectory, RealmNoticeRule, FilesChildRule, FilesRootRule, DirectoryAliasRule, FilesSpanRule, DescriptorStore, TransparentUpgradeableProxy, TopicRule, FilesBytesRule, FilesDirectoryRule, RefuseAllPolicy.

Four units are over 18,000 B, all under the 19,660 B budget: `LedgerIngress` 19,058 (602 to spare), `LedgerViews`
18,867, `RealmIndex` 18,770 and `LedgerControl` 18,387. The loops cost at most 299 B (`LedgerReads`).

### Test totals

| Target | How | Suites | Passed | Failed | Skipped |
|---|---|---:|---:|---:|---:|
| Shanghai (the release bytes) | `FOUNDRY_PROFILE=ci forge test` | 152 | 1,657 | 0 | 1 |
| Prague | `FOUNDRY_PROFILE=ci FOUNDRY_EVM_VERSION=prague`, its own `out/prague` | 152 | 1,656 | 0 | 2 |
| amsterdam | `FOUNDRY_PROFILE=amsterdam`, its own `out/amsterdam` | 152 | 1,655 | 0 | 3 |

The skips: `KernelGrowth`'s memory trace (opt-in, on every target); `OneBytecode` runs only on the Shanghai build,
since it compares the Shanghai bytes under later rules; and on amsterdam the check that the vectors' Type ids are the
release's, since that build's rules are not the release bytes. `pnpm test:tools`: 68 tests, 68 passed.

### Gas

All figures are measured gas before refunds. The model rows are each row's callee frame gas (397 rows of
`gas/model.json`). "Prague now" is this branch's source built for Prague (`out/prague`). It splits the change into
the lock (Prague then against Prague now) and the copy loops (Prague now against Shanghai now).

| Comparison | Rows | Min | Median | Max (row) | Max % |
|---|---:|---:|---:|---:|---:|
| the release bytes: Prague at `b2b7e21` against Shanghai now | 397 | +28,756 | +35,496 | +456,312 (validate create 16 files at fresh names) | 7.92 |
| the lock: Prague at `b2b7e21` against Prague now | 397 | +23,561 | +25,235 | +128,279 (the same row) | 6.49 |
| the copy loops: Prague now against Shanghai now | 397 | +5,183 | +10,261 | +328,033 (the same row) | 3.05 |
| amsterdam at `b2b7e21` against amsterdam now, execution gas | 397 | +13,649 | +15,323 | +118,379 (validate create 16 files at removed names) | 4.66 |
| amsterdam, state gas | 397 | 0 | 0 | 0 | 0 |

By row group, the release bytes (Prague at `b2b7e21` against Shanghai now):

| Group | Rows | Min | Median | Max | Max % |
|---|---:|---:|---:|---:|---:|
| later rows (masks, releases, restores, re-binds, tiers) | 166 | +28,756 | +35,484 | +35,508 | 6.73 |
| first statements, levels, create, reuse, withdraw | 34 | +28,756 | +28,780 | +35,832 | 7.92 |
| guard rows and guarded composites | 58 | +28,768 | +28,768 | +445,904 | 7.92 |
| publish rows | 46 | +28,862 | +35,720 | +67,328 | 5.98 |
| validation composites | 93 | +28,768 | +237,336 | +456,312 | 5.01 |

**The lock costs 23,561 per publication** on Prague prices, at least: a cold read of the zero slot (2,100), the set
(20,000), three more writes of a slot already written, and the clear. The clear earns a refund of 19,900 at the end
of the transaction (EIP-3529, at most a fifth of the gas used); the model counts no refunds. Most later rows pay
about 1,700 more than the least (median +25,235); the cause was not split further. On amsterdam
the lock costs 13,649 in execution gas, and its fresh slot draws 97,920 state gas while the publication runs. The
clear refills it, so the net state gas did not move (0 on every row), but a sender must carry it (below).

**The copy loops cost 5,183 to 328,033** on top. Most of it is not the 16 `Mem.copy` sites: solc itself emits
`MCOPY` on Cancun and later for memory-to-memory copies of `bytes` and arrays, and on Shanghai it emits a loop in
their place. That is why `RealmIndex`, `IndexReplayDecoder` and `IndexReads` cost more per leaf
(`test/index/BuildGas.t.sol` leaf bands, re-measured), and why the copy share grows with the number of leaves and
effects.

**The fixed cost per publication** (`fixed`, all gas): Prague 311,804 at `b2b7e21`, 333,691 now; Shanghai 333,844.
The kernel's own share: 262,384 at `b2b7e21`, 284,271 on Prague now, 284,424 on Shanghai. On amsterdam, all gas
895,724 → 907,723, execution 289,897 → 301,896.

**The model's fit:** Shanghai max |error| 10.64% (under-prediction at most 9.31%); Prague 10.90% (was 11.15%);
amsterdam 18.35% (was 18.42%). `pnpm gas:model:check` passes on Shanghai.

The §14 rows of `gas/report.json` (all gas, no intrinsic cost):

| Row | `b2b7e21` prague | shanghai (release bytes) | change | amsterdam all gas, `b2b7e21` → now |
|---|---:|---:|---:|---:|
| Root seed (PUBLISH files-directory/1), first write of the principal | 665,467 | 694,571 | +29,104 (4.4%) | 2,430,933 → 2,444,606 |
| Native 1-leaf PUBLISH, steady | 569,991 | 599,096 | +29,105 (5.1%) | 1,850,438 → 1,864,112 |
| M1 create folder (PUBLISH dir, PUBLISH name, BIND FOLDER), native | 1,318,912 | 1,361,728 | +42,816 (3.2%) | 4,792,824 → 4,809,821 |
| M1 create file (5 leaves), native, no guard | 1,707,515 | 1,763,999 | +56,484 (3.3%) | 6,156,646 → 6,176,968 |
| Edit (PUBLISH child + BIND HEAD rebind) | 861,961 | 898,148 | +36,187 (4.2%) | 2,773,301 → 2,788,625 |
| Rename / move (PUBLISH name + RELEASE + BIND), native | 1,117,029 | 1,159,553 | +42,524 (3.8%) | 3,606,736 → 3,623,721 |
| Remove (RELEASE from BOUND; target word kept, no clear) | 448,161 | 476,961 | +28,800 (6.4%) | 1,208,121 → 1,221,794 |
| Restore (BIND to a released key, same target) | 482,817 | 511,630 | +28,813 (6.0%) | 1,257,278 → 1,270,951 |
| RELEASE from mask, native | 397,263 | 426,063 | +28,800 (7.2%) | 1,062,103 → 1,075,776 |
| Hide (UNBIND from BOUND: a mask, which stops the lens search) | 432,363 | 461,165 | +28,802 (6.7%) | 1,111,605 → 1,125,279 |
| Restore a released placement (BIND from RELEASED; §14 'Move-back' analog) | 497,724 | 526,536 | +28,812 (5.8%) | 1,352,893 → 1,366,577 |
| WITHDRAW, native | 440,805 | 469,605 | +28,800 (6.5%) | 1,281,052 → 1,294,725 |

**The kernel tail** (`test/integration/KernelTail.t.sol`): the gas the kernel spends after the index's final callback
returns, which `Limits.kernelTail` (20,000) keeps back for it.

| Actions | Shanghai | Prague build | amsterdam |
|---:|---:|---:|---:|
| 1 | 7,443 | 6,014 | 6,014 |
| 5 | 15,030 | 7,649 | 7,649 |
| 16 | 38,801 | 15,052 | 15,052 |
| 64 | 192,443 | 97,270 | 97,270 |

The lock adds nothing to the tail: the clear writes a slot the transaction already wrote, back to its original
zero, for 100 gas. But the tail grows with the publication (the kernel copies and hashes 24 words of Effect per
action), and on Shanghai those copies are loops. Above about 8 actions on Shanghai, and above 16 on the Prague
build, the tail is more than the 20,000 kept back. This is not new in kind. (Not measured at `b2b7e21`, where the test did not exist. After the callback the Prague build
runs the same code as `b2b7e21` except the clear, which costs what `TSTORE` did, so the Prague column stands for
it.) It is safe: the tail is a part of E and of K, so a planner already counts it, and a transaction
that runs out of gas in the tail reverts whole, the lock with it. What it costs is precision: such a transaction is
refused late, by running out, and not early with `E_INDEX_GAS`. `kernelTail` was not changed (it is a limits value,
and the floor suites pass with it); raising it is a choice for the owner.

**The floor.** `FloorSplit`, `FloorPlan`, `FloorPrices`, `FloorStates` and `FloorReconcile` pass on all three
targets: every quote covers its spend (P / spend ≥ 1) and the planned batches are admitted with exactly the planned
gas. One amsterdam assertion needed the lock's peak: in `FloorReconcile`, one create-file recipe sent with exactly
the plan plus the net state gas was 2,461 short. The net state gas leaves out the lock, whose 97,920 is drawn while
the publication runs and refilled at the clear. With it the recipe has 95,459 to spare (it had 114,791 before the
port). **On a Glamsterdam chain a sender must carry one fresh slot's state gas (97,920) above the net state gas of
the publication.** It is state gas, so it does not count against the cap, and no planned batch size changes.

### The `shanghai` schedule

Berlin's storage prices, which are Prague's: a fresh slot 22,100, a cold rewrite 5,000, code 200 per byte, a new
account 25,000. No state gas. No EIP-7825 cap: the planning cap is the chain's own per-transaction gas limit, a
parameter (`planning.txGasCapBySchedule.shanghai`). The budget is 85% of the cap. Planned batch sizes (k; in
parentheses the bound when it is not gas):

| Shape | 16,777,216 | 30,000,000 | 60,000,000 |
|---|---:|---:|---:|
| budget (85%) | 14,260,633 | 25,500,000 | 51,000,000 |
| `loneNegatives` | 37 | 64 (maxActions) | 64 (maxActions) |
| `firstTagsDepth8New` | 18 | 34 | 64 (maxActions) |
| `firstTagsDepth64New` | 3 | 7 | 15 |
| `firstTagsDepth8Existing` | 22 | 39 | 64 (maxActions) |
| `firstTagsDepth64Existing` | 4 | 8 | 16 |
| `secondAuthorDepth8` | 21 | 39 | 64 (maxActions) |
| `tagMasks` | 53 | 64 (maxActions) | 64 (maxActions) |
| `tagReleases` | 53 | 64 (maxActions) | 64 (maxActions) |
| `tagRestores` | 47 | 64 (maxActions) | 64 (maxActions) |
| `tagNumberChanges` | 60 | 64 (maxActions) | 64 (maxActions) |
| `masksOfMasks` | 53 | 64 (maxActions) | 64 (maxActions) |
| `folderRebinds` | 60 | 64 (maxActions) | 64 (maxActions) |
| `repeatPublishes` | 64 (maxActions) | 64 (maxActions) | 64 (maxActions) |
| `nameRecords` | 59 | 64 (maxActions) | 64 (maxActions) |
| `publishesAndTags` | 20 | 32 (maxActions) | 32 (maxActions) |
| `registrationChunk` | 63 | 64 (maxActions) | 64 (maxActions) |
| `tagYesesAfterLoneNoes` | 44 | 64 (maxActions) | 64 (maxActions) |
| `createFilesAtRemovedNames` | 10 | 12 (maxActions) | 12 (maxActions) |
| `createFilesAtRemovedNamesNoName` | 12 | 16 (maxActions) | 16 (maxActions) |
| `movesIntoRemovedNames` | 18 | 21 (maxActions) | 21 (maxActions) |
| `movesIntoRemovedNamesNoName` | 24 | 32 (maxActions) | 32 (maxActions) |
| `movesToFresh` | 20 | 32 (maxActions) | 32 (maxActions) |
| `movesToFreshGuarded` | 19 | 32 (maxActions) | 32 (maxActions) |
| `folderMasks` | 53 | 64 (maxActions) | 64 (maxActions) |
| `folderMasksGuarded` | 52 | 64 (maxActions) | 64 (maxActions) |
| `folderRestores` | 46 | 64 (maxActions) | 64 (maxActions) |
| `folderRestoresGuarded` | 46 | 64 (maxActions) | 64 (maxActions) |
| `tagNumberChangesGuarded` | 59 | 64 (maxActions) | 64 (maxActions) |
| `edits` | 24 | 32 (maxActions) | 32 (maxActions) |
| `editsLensGuarded` | 4 (maxReadCount) | 4 (maxReadCount) | 4 (maxReadCount) |
| `editsLensOneGuarded` | 1 (fixedK) | 1 (fixedK) | 1 (fixedK) |
| `creates` | 64 (maxActions) | 64 (maxActions) | 64 (maxActions) |
| `createsGuarded1x128` | 64 (maxActions) | 64 (maxActions) | 64 (maxActions) |
| `createsGuarded2x128` | 64 (maxActions) | 64 (maxActions) | 64 (maxActions) |
| `createFiles` | 9 | 12 (maxActions) | 12 (maxActions) |

At 16,777,216 the sizes are Prague's or one less, two less for `tagNumberChanges` (60, Prague 62) and
`tagNumberChangesGuarded` (59, Prague 61): 19 of 35 shapes lose one or two to the copy loops. The lock itself moved
5 Prague sizes and 10 amsterdam sizes down by one against `b2b7e21` (`test/vectors/floor-plan.json`). At 30,000,000 almost every shape reaches its action bound; at
60,000,000 every shape does except the deep first tags (`firstTagsDepth64New` 15, `firstTagsDepth64Existing` 16).

### What did not move: the 13 Type ids

Every Type id and every rule's runtime code is `b2b7e21`'s. Checked three ways: the profile of the sample
`release/efs-deployment.json` (Type id and `ruleCodehash` of each of the 13) equals `b2b7e21`'s; the 13 rule
contracts in `out/` (Shanghai) and `out/prague` hash to the same runtime code hashes (the amsterdam build differs on
all 13, as an experimental target that never ships release bytes); and `artifacts/` for the 13 rules,
`test/vectors/ids.json` and the seed's records did not change. For these 13 contracts solc emits the same bytes
for Shanghai as for Prague.

| Type | Type id | Rule | Rule runtime code hash |
|---|---|---|---|
| `files-root/1` | `0xc0cd1cb0ae8a822b60380bdc63e7359005c642c9c5b758f436e1bc8ef7bad41c` | `FilesRootRule` | `0xcb7ba484cea9625fa2a8cbc35f81b312a1c936f2c69339e325fa5c4a7b5a9f39` |
| `files-child/1` | `0xac734de0aa9841fab3eb4903db9ac72ff7fcdb722838b85978106322acf04120` | `FilesChildRule` | `0x38d96ac3bc562bdc7adf3708808ab74c2420b46a2df59af8107e4e952f90f9d4` |
| `files-directory/1` | `0xc1416234ef270e67d4ea6797f53f8f4e221bf6da1adb57f192220ae108dabcba` | `FilesDirectoryRule` | `0xaea9d912818cd9f49a7b8426807494ca91551040ec499ec6dfaec6e40ad6bfd2` |
| `files-name/3` | `0x20665824055a0b9a5221ba5bdb118fdb3b827a6399d1cc4afed4ac2398298c8d` | `FilesNameRule` | `0x80c8f4aa1066d240d09f1c110c60a94cdbf16e157d5f5721116e00077d169308` |
| `files-bytes/1` | `0x9e6efb2374eb521d6f32e828be5cfc1b801c3d139bd0d65fe20c03123bb938f0` | `FilesBytesRule` | `0x26b7e1529674fd83c36fbe5ccc9dab915a2f1821d853c707a2cd187e68066d2c` |
| `files-content/1` | `0xca1cd7e79576ec700b74d301e12f0ada3c15fe92727cfd1ca6853dda1bbb5dfe` | `FilesContentRule` | `0x9989c5027fc25da8bceb23b0b5dab216bb1f33c2f8b8fd5d04bc8485bcc712a9` |
| `files-external/1` | `0xb7c77ee54932f287dbd1d65f78662e9e63a8d80d9364c12616f4b76783350386` | `FilesExternalContentRule` | `0x637f6861202f82a7432588841d9a5544375dac5d0e77710db9b7b986f7f06f55` |
| `directory-alias/1` | `0x0c48b987487897968c6b3688da60e3c6db8e645aac2b481b3a1cc36789aecb61` | `DirectoryAliasRule` | `0xc10493df425c8ccfa89ee4f6948a0a85bacc0426127510fa337562fe68ddb667` |
| `realm-notice/1` | `0xc9efe343865f6f02915f75a1793e2a303b257cbe4bbd4a128ab936cc18cf5c24` | `RealmNoticeRule` | `0x52b5a16a788796687ec4607ff1ef59c4d99140c5eea9f583e8239b9d79b0ddcc` |
| `files-span/1` | `0xda1abbbbdcaac315756b708a21cb7bcab21bdca7ddcf994eca8597d20fa2debd` | `FilesSpanRule` | `0x15a6e10285c6953d9157a023a600f567b5cd2dfb807070c85517f6774fb8e5f6` |
| `topic-word/1` | `0xe742938125784d985d5eab20872be5045976e9fc0807804f173ece59a3fb3859` | `TopicWordRule` | `0xee656292391d6fd99176abf04a8875989c323535087836c801e6a24d15c7edac` |
| `topic/1` | `0x275a99cc5a7334c2ffd88257784015ec18f18ec8ffcd6b3e12233e5e3f67bfde` | `TopicRule` | `0x6c3de3abe7422d0f0150b084e5a14ea4918c75f7f681ba9da0424f2460b6d69a` |
| `text/1` | `0x0b71fa4391f889f8a5c5b80499ad7b3921ec96111ed99aa0d60410a3bdb26a06` | `TextRule` | `0xb839d97202882243312d2792eebda9be94bb272490e3d652c73f2a1a9a0661a5` |

### The identity table (this build against `b2b7e21`)

Read from `release/release.json`, `deploy/plan.json`, `release/efs-deployment.json` and `release/expected.json` of
this branch (default fixture configuration), against the same files at `b2b7e21`. The same table is in
tools/RELEASE.md "The identity table of the Shanghai port".

| pin | this build | moved against `b2b7e21` |
|---|---|---|
| release digest (sha256(release/release.json)) | `0xe1fea933a4bde44c094ce2639f22c7230f7aa4474c075874606d782c38c6bb81` | yes (was `0xf4f74273…851f`) |
| plan hash | `0xa12a330f878dd392eaa53316fcb3bb463b300a9e2fc16b61ea89ead9b5176c94` | yes (was `0x01266b40…981c`) |
| execution set (the live set: revision 2, capability b0) | `0x6093881a53a2377d033a8784e9f1c049b950dbaedd8708ff51d606e0b347d851` | yes (was `0xbc587f0e…3b75`) |
| genesis execution set (revision 1) | `0x5dee4fb7089dd87993b05c3b5857845e6fd082dba3258057b17db94ea7fbe8bd` | yes (was `0x35a59781…9854`) |
| index obligations | `0x250ed2fe377f6b489284b3642e0434fb8c2b66c56bfb5b0dd600a62eda783598` | yes (was `0xa1a5dfec…40b9`) |
| index manifest hash | `0x6c46dec3d88cf20d4230bf246dad2e2148ced3c768961a1ccb284cd4f45976e7` | yes (was `0xfc9d3bb3…4ecb`) |
| layout id | `0xb4f18ab464b00018ebb5333980f5fa22156f24cd372554c87045e490ba9b4baa` | yes (was `0xc59a1669…b212`) |
| ABI id efs/ledger-hot/2 | `0xf37d24d0ced96ce84fa2a8dd011fc0594eec8f33e3212c27762b76fc9e469856` | no |
| store ABI ids (posting / bitmap) | `0x420c69c26d04ae5ba1cacc694d440d5257b35567851f953775e889406066128a / 0x2d01560e82c334b2278e6228309ae5d2129bc4d82e60e7111ee8b9276987ba36` | no |
| status vocabulary id | `0xd873af00e96f1b685c8cf256f1c6cdd79cc546a37704b0b913b514bfdb690f87` | no |
| index profiles (physical / callback) | `0xf1a66910b8581e422a4a869642fe887d6c155cc77ef864866a30f805a9ab9844 / 0x0170a72e63033910e7e9aa5fbd48365d7106fe7a86d547762cebeaf2e533929c` | no |
| limits profile id | `0xb52ff16cc1562ad12f4db14bdf87874da17a06b33eb927deb9ee890a2bd21183` | no |
| realm id | `0x2c3845775f6e693cc7ed1ec2b0a37a439258be026f3b7558affd5e78c059d6ad` | yes (was `0xb0bc374c…1d0e`) |
| realm origin | `0x2b95b741d86cef794adcb64093aa806ad1b01d72c719b0fecec8b7e88ebebc66` | yes (was `0x04508ea4…6d65`) |
| domain separator | `0x3b9d1b22894e9e6bfc971b91072871777998b93e85a18dc10a0b0f1b922fe76a` | yes (was `0xdd27eb3c…42f9`) |
| ledger proxy | `0x7a9A496390A13935166f242cc01Bb1665196cb30` | yes (was `0xBfe0D63f…03C5`) |
| registry proxy | `0xb468B9b3fb177AF09015Fc66965f5EBe14c35C17` | yes (was `0x2286f131…074D`) |
| `gas/model.json` sha256 | `0x47b1de60602002ca20e7b47a92abd8742514d198133769769c6a0bec4c5572bd` | yes (was `0x8c054dcc…08fa`) |
| `release/errors.json` sha256 | `0x6f74cddca908d1110cce98dc57ee46473b799c5092efb84c85f67c90fe951500` | no |
| `vectors/layout.json` sha256 | `0xb1f6f58a2c55b36e58476fd5d02adcb5dff8cbc8eaca4424b051f42161e737a8` | yes (was `0xfaf24b13…07e8`) |
| `test/vectors/ids.json` sha256 | `0xd20b4f83d59eae8341bf52358ab351b64d123f5489cb4a90213d5a88a3949df1` | no |
| `test/vectors/floor-plan.json` sha256 | `0xe00e91614df6ac44673dc72e26aeb0f225bbb25c87342e9109570856ee76b921` | yes (was `0x5d397bc3…1431`) |
| `test/vectors/gas-schedules.json` sha256 | `0x4912d7ffee41a51de96f4b6b4e36fbcaea2df143e2e9ac21759dca1223568795` | yes (was `0xe1c5d225…6170`) |
| `test/vectors/media.json` sha256 | `0x5bab21ac11d16645abd04c71ec40324d32e6b9a4e998b28806cb8aa5a6616206` | no |
| `test/vectors/names.json` sha256 | `0x5f39d18c2cc1b05adba8ae0f92236c46d5ed1c1bcb879f989798ed021cf2cf70` | no |
| `test/vectors/numbers.json` sha256 | `0x32239292bbf0733f1ef315d2407c9a772ebd6485803835269da5a82d81d67ccf` | no |
| `test/vectors/topics.json` sha256 | `0xbc9d4b6ba113385ed3c04d10400be860320a827869c211d91b3669b5e04a9692` | no |
| `test/vectors/locators.json` sha256 | `0x8a3d153bbd76219cc98a51bc618e85bc401e3d5e9ed947e07463072290cda41c` | no |
| Type id `files-root/1` | `0xc0cd1cb0ae8a822b60380bdc63e7359005c642c9c5b758f436e1bc8ef7bad41c` | no |
| Type id `files-child/1` | `0xac734de0aa9841fab3eb4903db9ac72ff7fcdb722838b85978106322acf04120` | no |
| Type id `files-directory/1` | `0xc1416234ef270e67d4ea6797f53f8f4e221bf6da1adb57f192220ae108dabcba` | no |
| Type id `files-name/3` | `0x20665824055a0b9a5221ba5bdb118fdb3b827a6399d1cc4afed4ac2398298c8d` | no |
| Type id `files-bytes/1` | `0x9e6efb2374eb521d6f32e828be5cfc1b801c3d139bd0d65fe20c03123bb938f0` | no |
| Type id `files-content/1` | `0xca1cd7e79576ec700b74d301e12f0ada3c15fe92727cfd1ca6853dda1bbb5dfe` | no |
| Type id `files-external/1` | `0xb7c77ee54932f287dbd1d65f78662e9e63a8d80d9364c12616f4b76783350386` | no |
| Type id `directory-alias/1` | `0x0c48b987487897968c6b3688da60e3c6db8e645aac2b481b3a1cc36789aecb61` | no |
| Type id `realm-notice/1` | `0xc9efe343865f6f02915f75a1793e2a303b257cbe4bbd4a128ab936cc18cf5c24` | no |
| Type id `files-span/1` | `0xda1abbbbdcaac315756b708a21cb7bcab21bdca7ddcf994eca8597d20fa2debd` | no |
| Type id `topic-word/1` | `0xe742938125784d985d5eab20872be5045976e9fc0807804f173ece59a3fb3859` | no |
| Type id `topic/1` | `0x275a99cc5a7334c2ffd88257784015ec18f18ec8ffcd6b3e12233e5e3f67bfde` | no |
| Type id `text/1` | `0x0b71fa4391f889f8a5c5b80499ad7b3921ec96111ed99aa0d60410a3bdb26a06` | no |
| `LedgerIngress` (address, runtime codehash) | `0x6e7090aA6981C4225904Ecc8e2b77e9edF700679 / 0xb8be4c743e4064ff92fae39ec90b71e34bd6ec71d7a36186dd0578796bb63e23` | yes (was `0x30C74eB1…2D58 / 0x66e46be6…041f`) |
| `LedgerApply` (address, runtime codehash) | `0x4Eb1ab68E26a13a5aFB7dc4866eEAd6d6eA88343 / 0x7d788fac98935e8c48d36d9e4886246093bef0a0eb20d445a7d28db275637669` | no |
| `LedgerControl` (address, runtime codehash) | `0x6c4528193c77Df171b1a7481750DfF57ec094237 / 0xea50e8d101759318132970ee3be3c6c092fbacccdde2a88aac95300b301b702e` | yes (was `0xE7535F4D…6B5d / 0xe8684aee…c106`) |
| `LedgerCore` (address, runtime codehash) | `0x205195E847A66adD2A30398bff614557528CF313 / 0x2d39307da28e76cf5460966d0e01cc96afa9f2f766250454a307fcda38becef8` | yes (was `0x16aCCC3F…2692 / 0x08060600…b5a1`) |
| `LedgerReads` (address, runtime codehash) | `0xe289F49A25808e46c103d2D210f2f0D6FE4E232a / 0xc359019bc1d5968282e0644d1633e8b03c87dae072f4bb7cd4829e88f1c8f21c` | yes (was `0x76E3Fb2D…9366 / 0x7aafb133…1657`) |
| `LedgerViews` (address, runtime codehash) | `0xC70CC125b1BEb69ed0bC67dB35e764CD21dbEcF8 / 0x8bf30389f4ac927c5f3af6c7d421589417c5e534249fbdbcb282517147c57c25` | yes (was `0x54d177c7…D4cB / 0x24642309…16e7`) |
| `DescriptorStore` (address, runtime codehash) | `0xdD13148b5d7cbFdE29C52a1D3C9D22e969BDE71c / 0x96d412de94866a8ce21410434df2a38eb4e3573169f024ddf9669887df72f5dc` | no |
| `IndexReplayDecoder` (address, runtime codehash) | `0xa61EBb49d040389E8452F99FD8c42E1fec591792 / 0x31a6e9c628e98bd06781b7fbff5b5aab21b22c5c4f98d668a791283f378bfe5c` | yes (was `0x5fdA1ac3…d3f4 / 0xf183f5c8…dd03`) |
| `ReaderDirectory` (address, runtime codehash) | `0x77865D8B084589021D9695865475cBED4fc16c31 / 0xb929f9e1714d97a570f12cf66daeeff6f06cfb10b373c1a1b22cc51238c31b5f` | no |
| `TypeRegistry` (address, runtime codehash) | `0x728d9DA0A50C9d3A53971442111Bd9b152233C61 / 0xaeda341c9f5145aca9254560dcd78e29f852f946c1f04c62ac20362d788651e0` | yes (was `0x0A5eFCc7…08C9 / 0xa7e9307a…78d3`) |
| `RealmGenesis` (address, runtime codehash) | `0x700344C89C3878C159AA1877FeeD2C2323275DEB / 0xa6a4a4cf2c9240849e7234a0752d5b6d600893fc5e34f3e0781fbc1ca67ca5a9` | yes (was `0x1B23A404…7457 / 0x38095a53…9528`) |
| `RealmController` (address, runtime codehash) | `0xdC46F91723963263983B231cc68f7F7bF3B8DeEb / 0x654c3c6dba7451a4e3cb95263e2b5699c6a1e12751cbf6c90b47190a9ac0eabd` | yes (was `0x96d683FE…E898 / 0x9bca8d25…d157`) |
| `PostingStore` (address, runtime codehash) | `0x7efA7143c9677d4A21Ed8Ae3Cd025a0eea83Dd84 / 0x52767efdb87748b4b6eb2ddba06e30664a8108247459d9b36504b537a942c57a` | yes (was `0x445Adc28…87C9 / 0x256dff59…4ee5`) |
| `BitmapStore` (address, runtime codehash) | `0x40551d56E41374049Af952691652106a9F7E0C10 / 0x92f9f1ce289cff0ccfdda9c6ca72926749719f4eaaba97d8fa9e51b92eb55f6d` | yes (was `0x05864467…9a5F / 0xb60edaff…5084`) |
| `IndexReads` (address, runtime codehash) | `0xe91A615b999960DA5A76Bbbcdbefaf4FaacE9691 / 0xe02a1325795895209704d2ee3132c5c184eccde9cd8d32cec11aebc4c6a2264d` | yes (was `0xCd1C862A…Aa69 / 0x37a201ce…368a`) |
| `RealmIndex` (address, runtime codehash) | `0x3FB544A97De3172fED776FE34b437B51FB9D8862 / 0xa850084d87739a6244f8df6cb4d858a605b2172ec0c733cc349cbfc36da10ecc` | yes (was `0x37A79310…D568 / 0x3dd317e6…1b92`) |
| `FilesFinalValidator` (address, runtime codehash) | `0x5232Bb9c585F8d992d80dA5f477371bFEe49182B / 0xeb744b64ca0d1d994bc0a1b260382c55b768b53fbbc55ba7bbac9fa7e1cb1619` | no |
| `FilesRootRule` (address, runtime codehash) | `0xd65df37B79581dEdC752ECDf3325bD91e54c561E / 0xcb7ba484cea9625fa2a8cbc35f81b312a1c936f2c69339e325fa5c4a7b5a9f39` | no |
| `FilesChildRule` (address, runtime codehash) | `0x4d670A2Ef8915ccb1347b6BcC01C1efd073fB6A8 / 0x38d96ac3bc562bdc7adf3708808ab74c2420b46a2df59af8107e4e952f90f9d4` | no |
| `FilesDirectoryRule` (address, runtime codehash) | `0x5A266C0a5428e3caDe9F4c5a8B830DCBDf478615 / 0xaea9d912818cd9f49a7b8426807494ca91551040ec499ec6dfaec6e40ad6bfd2` | no |
| `FilesNameRule` (address, runtime codehash) | `0x0558440B6fb7A98665c3Ff1b2eDC4830C135aE7F / 0x80c8f4aa1066d240d09f1c110c60a94cdbf16e157d5f5721116e00077d169308` | no |
| `FilesBytesRule` (address, runtime codehash) | `0xdD9AE013bf2CCaf784626D70bcab5Be307b07e40 / 0x26b7e1529674fd83c36fbe5ccc9dab915a2f1821d853c707a2cd187e68066d2c` | no |
| `FilesContentRule` (address, runtime codehash) | `0x24a5E41C539FB0e1FF5924239fE23D3bF86De11E / 0x9989c5027fc25da8bceb23b0b5dab216bb1f33c2f8b8fd5d04bc8485bcc712a9` | no |
| `FilesExternalContentRule` (address, runtime codehash) | `0x9A0B471E27F1CDC8478E214c301aA6Aa4F189FaF / 0x637f6861202f82a7432588841d9a5544375dac5d0e77710db9b7b986f7f06f55` | no |
| `DirectoryAliasRule` (address, runtime codehash) | `0x60B6B7611961E258dC8FF63b37830281Ce0F4bDa / 0xc10493df425c8ccfa89ee4f6948a0a85bacc0426127510fa337562fe68ddb667` | no |
| `RealmNoticeRule` (address, runtime codehash) | `0xB0be8d1E04D0B5D5268C05a6330c3254d6e5df34 / 0x52b5a16a788796687ec4607ff1ef59c4d99140c5eea9f583e8239b9d79b0ddcc` | no |
| `RefuseAllPolicy` (address, runtime codehash) | `0xeba0FBaa0F4bE2a8444C994783120094fFe2BBB1 / 0xefcebe5a8ee27ed2e419e3753d17a6ad67a87fe257797ad10652bd3bc44b2a44` | no |
| `TransparentUpgradeableProxy` (address, runtime codehash) | `0x7a9A496390A13935166f242cc01Bb1665196cb30 / 0x1a244284914541f330ec9194d9587ea1dff874fee4c33fda5e1f37e26ad273b0` | yes (was `0xBfe0D63f…03C5 / 0x63a4ca1c…1664`) |
| `ProxyAdmin` (address, runtime codehash) | `0xb2C8247E09fAac350a1dB389fEdc6803f2973b13 / 0x13021671104ae49d9e2b17f95c714a8df8afa7eb69989abcec6034501241a0b8` | yes (was `0x7b58aB6F…2eEd / 0xf32a01cd…52b2`) |
| `LensReader` (address, runtime codehash) | `0xF32a1AcC647Aa37B5dA0397ACBc89181a1FABB59 / 0x5bab016f6ea108b76b8900aba3eb4e2c991e674fad486b27d897b56652cf6b22` | yes (was `0x76aC4EaE…3a13 / 0xe273b886…f4c3`) |
| `FilesPageReader` (address, runtime codehash) | `0xF72EE3855824294fec10085537A4b16a68A9fA02 / 0x70c15784edd33b21b9aac7af095b122ac1710c31d7a90388fe1318f30fa7e2cf` | yes (was `0x16Fb0a61…2dEf / 0xcace635e…a48f`) |
| `TopicMineReader` (address, runtime codehash) | `0xdE1674a43728686479F2ed3f040e0EA3cdfcb4E7 / 0x3859f4ee6d135e67d594caf2cd2a60d94641a4e528d18ef0849c9bce1122f7f5` | yes (was `0x6DaF20f4…aA38 / 0x7e75f416…40ee`) |
| `TopicEveryoneReader` (address, runtime codehash) | `0xea41843a91E7cEbFdde319DF76a54be1447DDB7f / 0x753b37119d6ac5e4ecbc0ca61ee2c0585dd7e7db35450c97fdd1b849bac8d0e3` | yes (was `0x7d97EA09…Cd98 / 0xffd8db4d…6187`) |
| `TopicLookupReader` (address, runtime codehash) | `0x22C215e716EEeeC52D88A2C749B9f67238E6922F / 0x61b49f3b0af730b0e72367445209be3f5b88f1057be2746fcc423d954130f7b9` | yes (was `0x06d4E948…aE20 / 0x32ae3d9d…3555`) |
| `FilesSpanRule` (address, runtime codehash) | `0x248C3f75c03d525c1813e6dCeDFAd10E2193a8b7 / 0x15a6e10285c6953d9157a023a600f567b5cd2dfb807070c85517f6774fb8e5f6` | no |
| `KeysView` (address, runtime codehash) | `0x50dE57E374C6a44B18b28Cdc5092EeC45e74757F / 0xaede6581bd6c30cad13acfdab4ccf0792e45c4e1686c453545d4559831201ab3` | no |
| `EfsWeb3Content` (address, runtime codehash) | `0x0F9ee67AcF5e893781f5B987015E20E2704FAED6 / 0x46a2b2caf90a23d6ff2134b98f28c16a4a07e643a2ebd6cf7f330db24bfdf06e` | yes (was `0x185F202D…81F1 / 0x4fa72b62…19ea`) |
| `EfsWeb3Gateway` (address, runtime codehash) | `0x77118B9A38e43CDD59260514E73437AefBe494A7 / 0x1ab154f0d799d4dc83a12a23d4636868855d5c0ef6e121649a1a7a2379f4d791` | yes (was `0x012d9f83…181E / 0x3a949bc0…5354`) |
| `TopicWordRule` (address, runtime codehash) | `0x131C5d9fEf6aa4477bFBDD3EdDf4B4D3F9F21450 / 0xee656292391d6fd99176abf04a8875989c323535087836c801e6a24d15c7edac` | no |
| `TopicRule` (address, runtime codehash) | `0x7fb25Cdd0840Fcd5dB5b6eFE32cC80A99336aeda / 0x6c3de3abe7422d0f0150b084e5a14ea4918c75f7f681ba9da0424f2460b6d69a` | no |
| `TextRule` (address, runtime codehash) | `0xD10088139D60Be3faB03FD3012F3706C3Ac69485 / 0xb839d97202882243312d2792eebda9be94bb272490e3d652c73f2a1a9a0661a5` | no |
| seed version | `efs-fixture-seed/6` | yes (was `efs-fixture-seed/5`; the remote file and the folder, "As built") |
| seed folder `humanode` (directory record / name record) | `0xbc585abf66f2338a3ff8654e00874fac3ff3903adfdf0d9c198de470d8da0443 / 0x3285c73acb4ccb392b22b4ad66eac2869b38b01dba1caaceaff0b7d425c316d7` | yes (was `docs`, name record `0xa660acc2…820e`; the directory record did not move) |
| seed root directory record / principal | `0xf7547aa65ac7374a944085cc67bd05c48c17a2fef819390b06350f8d4a76c037 / 0x000000000000000000000000f39fd6e51aad88f6f4ce6ab8827279cfffb92266` | no |
| seed counts (admissions / records / bindings / publications) | `34 / 21 / 9 / 7` | yes (was `33 / 20 / 9 / 7`) |
| seed file `README.md` (subject / HEAD record / location record) | `0xb77c10b50e2745da91a49ed0e29b8d99d985c611eace13656fb442bde9b94065 / 0x42864f4a2b67cfd83aae8e2a93d1e21ad8a595c7206d7c1183b224cf621b5d22` | yes (was `readme.txt`, HEAD record `0x6ccd600c…1eb6`; the subject did not move) |
| seed file `big.bin` (subject / HEAD record / location record) | `0xe160669d4003ff28eb89269245d4f43af8047579e0acf409c35130523007c12e / 0xebc3a9818efbd7ddc6404e9631df1e819575aa221e4ee32ee7d32b8ce1a70953` | no |
| seed file `remote.txt` (subject / HEAD record / location record) | `0xf9ad02bbc5ce96d4893b1357b259e0321d7ae7b0418a38f43ec323106dc88385 / 0x89d4a683fc15ace98a12ab415a7441c418d98094fc1e442aa361d3281b0bec2a / 0xaa6723885fa446acd3d11011320f32fabcef3cd2a3ffad6c970d3107759b21c6` | yes (was `0x376647d8…49f3 / 0x92b89d01…3034`) |
| seed file `kite.txt` (subject / HEAD record / location record) | `0x38faddda0dc4d3e0313816d152101fd3f5fa579c0b75aedf3a7d9580d00e881f / 0x08b32c083ba98e19d9f2cf312aa5a43ca5aebea422d80589e1386e4d30286d1a / 0x02f86b9cb69629877c1fe38471f5314e4610894149802efcc731f777c3773acf` | no |
| plan steps | `80` | no |
| toolchain evmVersion | `shanghai` | yes (was `prague`) |
