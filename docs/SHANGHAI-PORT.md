# A Shanghai build of the contracts (design note, and what was built on the proposal branch)

Status: a proposal for review, written 2026-12-01 for the Humanode question. On `main` it changes no file under
`src/`, and a decision is needed from James before it is merged anywhere (section "The decision").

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

**Recommendation: one bytecode, compiled for Shanghai.** The cost is about 0.1% of a typical publication (2,300 gas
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
