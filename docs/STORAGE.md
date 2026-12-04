# Storage

How the contracts lay out state, what is fixed forever, and how to change it. The design is
[DESIGN.md](DESIGN.md) §4; this note records what the implementation does with it.

## Namespaces

Every table is an ERC-7201 namespaced struct declared in an abstract storage contract that the
implementation inherits, so `@openzeppelin/upgrades-core` validates it across upgrades:

| Contract | Namespaces (`efs.<unit>.<table>`) |
| --- | --- |
| `src/core/storage/LedgerStorage.sol` | `ledger.realm`, `ledger.counters`, `ledger.records`, `ledger.subjects`, `ledger.admissions`, `ledger.publications`, `ledger.bindings`, `ledger.principals`, `ledger.revisions`; reserved `ledger.source` (S4) and `ledger.staging` (stage-then-commit); `ledger.lock`, the publication lock (one word, ordinary storage since the Shanghai port) |
| `src/types/storage/RegistryStorage.sol` | `registry.types`, `registry.declarations`, `registry.policy`, `registry.roles`, `registry.bindings`, `registry.wrappers`, `registry.catalog`, `registry.control` |
| `src/index/storage/StoreStorage.sol` | `index.store.posting` (`PostingStore`), `index.store.bitmap` (`BitmapStore`) |
| `src/index/storage/GenerationStorage.sol` | `index.gen` (one per generation, in its own context) |

Root = `keccak256(abi.encode(uint256(keccak256(id)) − 1)) & ~0xff`; `test/unit/StorageRoots.t.sol` asserts
every constant against the formula and that no two roots collide.

## Packing

Fields are typed with **byte-aligned widths** and the compiler packs each word; nothing in the
contracts shifts or masks a storage word by hand. Where the design's §4.3 drew a sub-byte field
(`kind u4`, `withdrawn u1`, `frozen u1`, `proofKind u4`, `principalKind u4`) the implementation uses
`uint8`, and the reserved bits shrink accordingly; the design's byte offsets are otherwise the
compiler's. Widths: 48-bit admission, record, binding and publication ordinals and counters in storage
(`uint64` in every ABI; saturation threshold 2^48 − 64), 32-bit revisions, 48-bit block numbers in the
transition word, 64-bit chain ids and deadlines, 40-bit timestamps (the revision row's activation time), and in the
head row a 32-bit `notAfter` (reserved zero; unix seconds to 2106) beside the 16-bit `strength`.

Two words are full to the last bit and say so in the generated layout: the head row's meta word (`state u8 | revision
u48 | admission u48 | targetKind u8 | prevAdmission u48 | bindingOrdinal u48 | notAfter u32 | strength u16`) and the
admission row's meta word (`kind u8 | leaf u8 | publication u48 | bindingOrdinal u48 | expectedRevision u48 |
prevAdmission u48 | withdrawn u8 | policyRowOrStrength u16 | roleRow u16 | targetKind u8`). `policyRowOrStrength` is
one field with two uses by kind (the policy row of a PUBLISH/REUSE row, the strength of a BIND/UNBIND/RELEASE row; the
two never share a row), so the binding number took no slot and no bit from `withdrawn`.

The realm namespace lands on the design's eighteen slots (identity +0..+2, control +3, authority +4,
registry +5, index +6, executionSet +7, layoutId +8, domainSeparator +9, indexObligations +10, steward
+11, limitsProfileId +12, limits +13..+14, transition +15, readerDirectory +16, noticePrincipal +17); a
revision row is twenty-five words; an admission row is two; a head row two (meta, target); an
evidence cell thirteen, written sparsely (five words for a native publication).

The publication lock is one word at the `ledger.lock` root: `phase u8@0 | stagedPublication u48@8 |
admissionFrontier u48@56 | mutationsSnapshot u48@104`, packed by `LedgerStorage._packLock`. It has no struct: the
slot is the root, and `Layout.unpackLock` reads the word.

**The lock is ordinary storage** (the Shanghai port, [SHANGHAI-PORT.md](SHANGHAI-PORT.md)). It was transient storage
(EIP-1153); it is now read with `SLOAD` and written with `SSTORE` at the same slot, so the same bytes run on a chain
that has no transient storage. Three things follow.

- **Nothing clears it at the end of a transaction.** `LedgerCore._final` does, on the one path that returns; every
  other exit is a revert, which restores the zero word. The comment at that clear lists why no returning path skips
  it. The rule a reader may rely on: the word is zero whenever no publication is running. The suites check it after
  every call the shared helpers make (`test/harness/LockCheck.sol`), over random call sequences
  (`test/invariant/LockInvariant.t.sol`) and on a deployed instance (`efs-fixture verify`).
- **`exttload` reads storage.** `ILedgerHot.exttload(slot)` keeps its name and selector and returns what
  `extsload(slot)` returns. A callback that read the lock through it reads the same word as before.
- **The manifest changed.** `vectors/layout.json` listed the namespace with `transient: true`; it now lists it with
  `slots: 1`, so `Layout.LAYOUT_ID` moved (`0xb4f18ab4…4baa`, was `0xc59a1669…b212`). No slot of any other
  namespace moved.

## The generated `Layout`

`src/core/layout/Layout.sol`, `vectors/layout.json` and `test/snapshots/layout/*.json` are
**generated** by `pnpm layout` from the compiler's storage layout of the probes in
`test/harness/LayoutProbe.sol`; `pnpm layout:check` runs in CI. The library carries every root,
member slot, mapping and array derivation and one unpacker per packed word. Readers that have only
raw slots (the two facets, the replay decoder, `StateDigest`, the SDK twin) go through it; the
kernel, the delegates, the registry and the stores read their typed structs directly. Only `core/`,
`control/`, `index/` and the two facets may import it (`tools/checks.mjs`).

`Layout.LAYOUT_ID = keccak256("efs/ledger-layout/1" ‖ canonical JSON of the ledger section of
vectors/layout.json)` is the implementation's `LAYOUT_ID` immutable, a realm word and a revision-row
field (design §4.1). `test/unit/Layout.t.sol` pins the current value; a change means a one-way door
moved and must be deliberate: a layout change before genesis re-versions the id, a layout change
after genesis is an additive upgrade with `PREDECESSOR_LAYOUT_ID` and a second replay decoder.

## Width-bearing identities and what the binding number moved

Design §4.3 lists the identities that are re-versioned when a width changes. The number on every binding (the head
row's `notAfter` narrowed from 40 to 32 bits and `strength u16@240` added; the admission row's `policyRow` renamed
`policyRowOrStrength` and given the strength on bind rows; target kind 3 ADDRESS; transition kind 6 FIRST_MASK)
moved these, before genesis, so each is simply a new value:

| Identity | Moved? | Why |
| --- | --- | --- |
| `Layout.LAYOUT_ID` | yes | the head row's fields and the admission row's field name are in the canonical manifest |
| `HOT_ABI_ID` (`efs/ledger-hot/2`) | yes | `ILedgerHot.head` returns `strength` as an eighth word |
| callback profile (`efs/index-callback/4:…`) | yes | `Effect/3` carries transition kind 6 and target kind 3 (same 24 words) |
| the replay decoder's bit offsets | regenerated | it reads every packed word through `Layout`; no offset of an existing field moved |
| head-snapshot profile (`headSnapshotHash`, read-set preimages) | no | it hashes `(state, revision, admission, canonical target)`; a number change bumps the revision |
| index physical profile, manifest header guard, store ABI ids | no | no index or store storage changed |
| `LedgerReads.head` / `admission` hand-encoded lengths | yes | 10 and 13 words (a `Head` is nine words, an `AdmissionRow` twelve) |

### The head-snapshot profile after the guard release

The table above is what the binding number moved. The guard release then moved one identity and no storage:

| Identity | Moved? | Why |
| --- | --- | --- |
| head-snapshot profile (`headSnapshotHash`, read-set preimages) | **yes: profile 2** | it hashes `(state, revision, admission, stored target word)`. The stored word is the current target of a BOUND head, the last bound target of a MASKED or RELEASED head, and 0 for a head never bound. Profile 1 hashed the canonical target (0 unless BOUND), so only the hash of a once-bound MASKED or RELEASED head differs |
| `Layout.LAYOUT_ID`, `HOT_ABI_ID`, the callback profile, the index and store identities | no | no storage, hot read or callback changed. The head row's second word was always kept on MASK and RELEASE; it is now compared, so the state digest of the test harness hashes it as stored |

No Realm had the guard capability (b0) before this profile, so no guarded publication was ever made under profile 1
and nothing needs to tell the two apart on chain. A later change of what the snapshot hashes is a new ingress build
and a new activation; the revision row's ingress codehash says which profile a guarded publication was checked under.

The facet-layout rule (design §5.7) follows from `LAYOUT_ID`: every facet, reader and decoder built against the old id
returns `UNSUPPORTED` against a ledger with the new one.

## Initializer versions

OpenZeppelin's `initializer` sets `_initialized = 1` and `reinitializer(v)` requires `_initialized < v`,
so revision `n` of either proxied contract runs under initializer version `n + 1`; the genesis test
asserts `_getInitializedVersion() == revision + 1`.

## Changing storage

1. Edit the storage contract; keep fields byte-aligned and append within a struct, never reorder.
2. Run `pnpm layout`, read the diff of `vectors/layout.json`, commit the three generated outputs
   together with the change.
3. Update the `LAYOUT_ID` pin in `test/unit/Layout.t.sol` and this note's slot counts if they moved.
4. Before genesis that is all; after genesis the change is an activation with a layout id and a
   decoder of its own (design §8.3 step 5d, §19 E12).
