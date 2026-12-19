# One codebase, several chains: compile targets and chain profiles

Status: approved to build by the PM (planning `Decisions.md` at `d6f0b0b`), with the answers and conditions
in section 12. Written against main `615b511`, the port branch
`fable/2026-12-04-shanghai-port` at `cc1c3f4` and the Biomapper branch at `c8c197e`.

James's ruling (planning vault `4151516`, `Designs/efsv2/owner-rulings.md`): one codebase on main that uses the newest EVM fully, with patches or
special builds for old or unusual chains, and no chain branch. Humanode is the first such chain.

## 1. Summary

- The PM's frame holds, with five corrections (section 2).
- The source delta is small and already written: 13 `src/` files, +176/−34 lines, two primitives
  (the publication lock and a memory copy). No new post-Shanghai opcode has reached main since.
- A build profile that picks one implementation per primitive through a remapping works. I built
  it in a scratch project (section 3).
- Almost every contract's bytes still differ on the older target, because solc itself emits
  `MCOPY` for byte copies on newer targets. So the whole suite has to run per target; a test of
  the two libraries alone would not cover it.
- The Dec 15 date is at risk if this and the gateway are two separate releases. It is not at risk
  if they ship as one release and three items wait until after the demo (section 9).

## 2. Corrections to the frame

1. **Gas pricing is a second axis, separate from the target.** Sepolia runs the default bytes
   under Amsterdam prices; mainnet would run the same bytes under Prague prices. A gas model, a
   set of vectors and a rehearsal belong to a (target, schedule) pair. I propose three pairs, and
   only pairs that a chain profile names are measured and gated: `prague/prague`,
   `prague/amsterdam` and `shanghai/shanghai`. The port's model also carried Prague and Amsterdam
   rows for the Shanghai bytes; those go.
2. **There is a fourth kind of difference: prices the kernel holds.** `floorFreshGas`,
   `floorRewriteGas` and `kernelTail` are Realm limits written at genesis, and
   `tools/deploy-plan.mjs` already derives the first two from a schedule. A chain with other
   prices gets other limits from its profile, with no source change. Today `kernelTail` is 20,000
   on every schedule, and on the Shanghai bytes the measured tail passes it above about 8 actions
   (16 on the default bytes), so those batches fail late by running out of gas. That is a tuning
   item for the compatibility tier, recorded here so it is not lost.
3. **CodeScan stays one rule on every target.** It refuses only code that can delegate, create or
   self-destruct; nothing in it depends on a fork. What needs a per-target rule is a new off-chain
   scan in `tools/checks.mjs` over every built unit (section 6).
4. **Name targets by the oldest fork they need, not "modern".** `prague` and `shanghai`. A target
   called "modern" changes meaning without notice the day main adopts a newer opcode. With fork
   names that day is an explicit event. **The day main adopts an opcode from a fork after Prague,**
   the default target takes that fork's name in the same change, and `prague` is either kept as a
   compatibility target (with its own implementation of the new primitive and its CI job) or
   dropped. Which of the two is the PM's explicit decision, made before that change merges.
5. **"Adding a chain is adding a file" holds only for a fee model the tools already implement.**
   A fee model is code plus a name in the profile. Provider limits (publicnode's 50M estimate cap,
   a `getLogs` time limit) belong to a provider, not a chain; the tools should probe for them and
   the chain profile should not carry them.

## 3. Layout

```
compat/
  impl/MemMcopy.sol  MemLoop.sol            one file per implementation, named for the capability
  impl/LockTransient.sol  LockStorage.sol
  target/prague/Mem.sol  Lock.sol           each a two-line file that re-exports one implementation
  target/shanghai/Mem.sol  Lock.sol
chains/
  efs-chain-1.schema.json
  sepolia.json  humanode-testnet5.json      data only
```

- `foundry.toml`: the default profile adds `remappings = ["efs-target/=compat/target/prague/"]`.
  A new `[profile.shanghai]` sets `evm_version = "shanghai"`, its own `out/` and `cache/`
  subdirectories, and `efs-target/=compat/target/shanghai/`. Source imports
  `efs-target/Mem.sol`.
- **Measured in a scratch project (solc 0.8.37, via-IR):** the per-profile remapping selects the
  implementation, and the profile's list merges with `remappings.txt`. The Shanghai build has no
  `MCOPY`; the default build has it.
- **`compat/` must sit outside `src/`.** Inside `src/`, the Shanghai profile tries to compile the
  `mcopy` file and fails. That is why it is a top-level directory.
- A third target, say one without `PUSH0`, is two two-line files that reuse `MemLoop` and
  `LockStorage`.
- `src/` changes are the port's 13 files, with the lock and the copy behind the two imports. The
  consumer closure (`src/interfaces/` and `Keys.sol`) does not touch the seam, so a consumer
  needs no remapping. The import-direction check gains one line: `lib/` and `core/` may import
  `efs-target/`.
- No runtime switch. solc refuses `tload`, `tstore` and `mcopy` on an older target even in a
  branch that is never taken, so a compile target is the only clean way. I know of no other.
- **Chain profile fields:** chain id, name, target, schedule, hard fork, block gas limit, fee
  model and its parameters, the transaction gas cap and whether it is the protocol's (EIP-7825)
  or the chain's own, whether the EIP-7623 calldata floor applies, the factory, the coin's
  symbol, whether it is a real network (a label only; it unlocks nothing), a sample pack, and
  optional modules (for Biomapper: the log's address and pinned runtime hash, the Biomapper
  address and Multicall3). These replace
  `NETWORK_CHAINS`, `CHAIN_RULES`, `UPGRADE_NETWORKS`, the poll tool's `NETWORKS` and the
  real-chain list in the parked efs-upgrade follow-up.

Two changes to the port's code, both small and both consensus-level:

- **`exttload` on the storage lock returns the word only for the lock's slot, and zero for any
  other.** The port returns storage for every slot, so the two targets disagree on every slot but
  one. With this change a reader sees the same answer on both targets.
- **`extsload` and `extsloadBatch` answer zero for the lock's slot on every target** (added after
  review, 2026-12-09). On the storage lock the word lives in that slot during a publication; a raw
  read would show it on one target and zero on the other. The lock is read through `exttload`
  only. `test/compat/LockExt.t.sol` and `LockInvariant.t.sol` assert it mid-publication.
- **One layout id for both targets.** The manifest entry for `efs.ledger.lock` changes from
  "transient" to "reserved in both spaces: a target with transient storage keeps the word there,
  any other keeps it in storage and clears it before return". Reserving the slot on the default
  target costs no gas and no bytes, since it is an ERC-7201 root that nothing else can reach. The
  cost is one move of main's layout id (section 7).

A useful property follows: the storage lock is zero between calls, so a chain that later gains
the opcodes can move to the default target by an ordinary upgrade.

## 4. Type ids, and the code that enters them

**Rule (a permanent choice, `docs/ONE-WAY-DOORS.md`).** Code whose hash enters a chain-free id is
built once, at the oldest supported target, and is the same bytes on every chain. Everything else
is built per target.

What enters a Type id (`TypeRegistry.sol:193-194`: `Keys.typeId(Keys.shape(descriptor), refs,
h.ruleCodehash)`, and the descriptor carries `ruleCodehash` and `auxHash`):

| Grade | Hash in the id | Whose code | Held equal by |
|---|---|---|---|
| NATIVE | the rule's runtime code hash, and its creation code hash (`auxHash`) | the 13 rules | this repo: `compat/id-code.json` |
| STRUCTURAL | the wrapper's runtime code hash (`w.codehash == h.ruleCodehash`, `TypeRegistry.sol:236`) | `DescribedTypeRule`, each wrapper version | this repo: `compat/id-code.json` |
| CUSTOM | the wrapper's runtime code hash, and the custom rule's (`auxHash`) | the wrapper, and a third party's rule | the wrapper: this repo. The custom rule: its author (below) |

A record id is `Keys.record(typeId, body)`, so it follows the Type id and nothing else.

Not in any chain-free id, by design: what a CUSTOM Type's creator signs (`BindingIds.authorizationId`
takes the chain id and the registry's address, so a CUSTOM Type needs one binding signature per
chain id and keeps one Type id) and the binding id its registry stores (`BindingIds.bindingId` takes
the registry's address and no chain id; DESIGN §9.3), the Realm id, the execution set, the descriptor blob's address, and
every kernel and periphery unit.

- **Measured (2026-12-09, the seam build):** the 13 rules and `DescribedTypeRule` have equal
  runtime AND creation code on the two targets (`DescribedTypeRule`: 6,611 B, no `0x5e` byte at
  all). So building the wrapper for the oldest target costs nothing on the default target today:
  it is the same bytes.
- No wrapper is deployed by today's release (`WRAPPER_V1` is the zero address in the plan), so no
  STRUCTURAL or CUSTOM Type exists anywhere yet. The rule binds the day one is activated.
- **Check:** `tools/checks.mjs` and the release tool compare runtime and creation code of every
  unit in `compat/id-code.json` across targets and refuse if any differ. The released bytes of
  these units are the oldest target's build.
- **Test:** `test/compat/DescribedIds.t.sol` registers one STRUCTURAL and one CUSTOM Type from a
  fixed signed declaration and asserts pinned Type ids and record ids; the same pinned values on
  every target's run.
- If a future change makes solc pick a newer opcode in one of these units under the default
  profile, the check fails and the remedy is in the source (or a per-file compiler setting), never
  a second id.
- **Freeze-list item: equal Type ids down to Shanghai; a chain without `PUSH0` gets other ids.**
  This becomes permanent at the freeze.
- A third party's custom rule is its author's code: to keep one Type id on every chain they must
  deploy the same runtime bytes everywhere, which means building for the oldest chain they want
  to reach. A rule that uses a newer opcode registers on a newer chain and reverts on an older
  one. This is documented and not policed on chain (the PM's condition 4).

**The amsterdam profile is not a build target.** `test/compat/DescribedIds.t.sol` runs on the two build targets
and skips itself under `FOUNDRY_PROFILE=amsterdam`. That profile is a pricing harness: it recompiles everything
with solc's experimental amsterdam setting, which gives `DescribedTypeRule` other bytes (6,625 against 6,611), and
`foundry.toml` forbids shipping from it. Sepolia's pair is prague/amsterdam: prague bytes under amsterdam prices, so
its ids are the default target's. If amsterdam ever becomes a build target, the rule above already says which bytes
enter an id: the ones built at the oldest target.

## 5. Build and CI matrix

| Job | When | What | Runner time |
|---|---|---|---|
| `check` (today) | every PR and main push | default target: build, whole suite, layout, ABI, release and gas-model checks, tools | about 40 min |
| `shanghai` (new) | every PR and main push | Shanghai target: build, whole suite, opcode scan, its release and gas-model checks | about 40 min (build 20, suite 17) |
| `amsterdam` (today) | main pushes that touch release or gas files | default bytes under Amsterdam prices | about 38 min |
| `poll` (new) | changes under the poll module | its own small project | minutes (not measured) |

- The jobs run side by side, so the wait stays about 40 minutes. Runner time per main push goes
  from 40 to about 80 minutes, and to about 118 when release files change.
- The local gate before a main push gains one build (about 5.5 minutes here) and one suite run.
- The release procedure roughly doubles in machine time: a second bytecode set, fixture, plan and
  gas-model profile.
- A target that has no CI job is not listed in `release.json` and the deploy tool refuses it.

## 6. Checks

- **Source:** `tload`, `tstore`, `mcopy` and any later gated opcode may appear only under
  `compat/impl/`. Chain names and chain ids may not appear under `src/` or `compat/`.
- **Bytes, per target:** after the build, every unit's runtime and creation code is walked with
  CodeScan's reachability rule and refused if it reaches an opcode the target lacks. For
  `shanghai` that is `TLOAD`, `TSTORE`, `MCOPY`, `BLOBHASH` and `BLOBBASEFEE`. This catches what
  solc and OpenZeppelin emit, which a source check cannot see.
- **Rules equal across targets** (section 4), and **shared ids equal across targets:** layout id,
  hot ABI id, limits profile id, ABIs and errors.
- **Differential tests,** in the default build, where both implementations compile:
  - `Mem`: fuzz both copies for equal results over lengths and offsets, and assert the loop writes
    nothing past the end.
  - `Lock`: the same word read back within a call, and zero after the outermost call on both the
    return and the revert path (the port's `LockInvariant`).
- **Size budgets and gas snapshots are per target** (`test/snapshots/<target>/`), since the
  Shanghai bytes are larger and dearer.

## 7. Release shape, and what moves

```
release/release.json             shared ids once; targets.prague and targets.shanghai, each with
                                 its code hashes and digest; one release digest over both
artifacts/<target>/              each target's bytecode set (today's layout, one level down)
deploy/<target>/plan.json        the rehearsal plan
release/<target>/efs-deployment.json
gas/model.json, test/vectors/floor-plan.json    profiles keyed "<target>/<schedule>"
chains/*.json
```

- **One deploy tool.** `efs-deploy` already knows Sepolia and Testnet 5 on main; it would read the
  chain profile and take that target's artifacts. It refuses an artifact set whose target is not
  the profile's, and `efs-upgrade` does the same, since one layout id no longer tells the targets
  apart.
- **One plan cannot serve two chains.** The chain id enters the execution set, the Realm id and
  the domain separator. The plan is a template; the plan hash is per chain.
- **What the SDK receives:** one bundle. ABIs, Type ids and errors once; per target the digest
  and code hashes; gas-model profiles by target and schedule; the chain profiles. It resolves
  chain id to profile to target and schedule. For a chain id with no profile the caller must
  supply one.
- **Confirmed by the SDK dev (2026-12-09).** The SDK's "edition" is both axes in one name today
  and the two axes replace it. Three things it asked for, all accepted:
  - `efs-deployment.json` names its `target` in the `chain` block next to `feeSchedule`. The SDK
    refuses a chain profile whose target or schedule differs from the deployment's.
  - Every per-pair figure uses the key `<target>/<schedule>`, `reads.recommended` and the vectors
    included.
  - The chain profile fields listed in section 3.

| Value | Default target | Shanghai target |
|---|---|---|
| 13 Type ids, hot ABI id, limits profile id, ABIs, errors | unchanged | same as default |
| Layout id | moves once (the lock entry) | same as default |
| Code hashes | units that embed the layout id move; the rest are expected to hold, measured first in the build | by the port's table: every unit differs from default but the rules, the validator, `LedgerApply`, `DescriptorStore`, `ReaderDirectory` and `KeysView` |
| Execution sets, plan hash, addresses, Realm id, release digest | move once | its own values |

- **Gas cost of the delta** (port's measurements, 397 rows, against `b2b7e21`): the lock adds a
  median 25,235 gas per publication at Prague prices, and the copy loops a median 10,261.
  - Create file: 1,707,515 on Prague bytes, 1,763,999 on Shanghai bytes (+3.3%).
  - Edit: 861,961 against 898,148 (+4.2%).
  - Remove: 448,161 against 476,961 (+6.4%).
  - Whole Sepolia-fork deploy: 673.4M gas on the port against 671.2M on main now (main has moved
    since, so this is not the delta alone).
  - The default target pays none of this.
- **Generated files** are about 4 MB per target (artifacts 1.9, vectors 0.7, snapshots 0.6, gas
  0.5, release 0.4), rewritten at each release. Per-target subdirectories keep the diffs apart.

## 8. Tiers

- `prague` is the first target and gets full review.
- A compatibility target is built and tested on every change, and a red compatibility job blocks
  main like any other. "Best effort" needs a precise meaning or it will be argued at each
  failure. I propose: no independent review of its bytes, no promise that its limits are tuned
  (the `kernelTail` item), and no promise of batch sizes. Everything the suite asserts still holds.
- This is the real cost of the ruling: every change pays two builds, and a release cannot be cut
  while the older target is red.

## 9. Path from the two branches to main, and the date

One reviewed branch off main, in this order:

1. The seam and the `shanghai` profile; the port's 13 files; the two changes in section 3.
2. The checks in section 6 and the `shanghai` CI job.
3. Chain profiles, read by `efs-deploy`; the port's Testnet 5 runbook and gas reference.
4. The release tools write the per-target shape.
5. The poll module: the Biomapper branch's `integrations/poll/` copied as it is. It imports
   nothing from `src/`, has its own project and deploy tool, and builds once for Shanghai on every
   chain. Its tool reads the chain profile and refuses a chain with no Biomapper entry.
6. `EDITIONS.md` is retired. The two branches are left in place and marked retired.

After the demo:

- **The factory as a constructor value in `TypeRegistry`.** Sepolia and Testnet 5 both have the
  Arachnid factory, so nothing before Dec 15 needs it. Humanode mainnet does. It moves the
  registry's address and is a consensus-level change with its own review.
- **One upgrade tool,** merged together with the parked follow-up batch.
- **The seed.** The port renamed the sample folder to `humanode/`. I propose main's seed stays as
  it is and a chain profile may name an extra sample pack.

**The date.** Each release costs about half a day of machine time and gates, then an SDK
re-vendor and a client re-pin. Two releases in a row (this, then the gateway) leave no slack
before Dec 15. My proposal:

- One release carries both this and the gateway, reviewed as two commit ranges. The gateway is
  built and waiting for my review; it has one `mcopy` site, which becomes `Mem.copy`.
- James's Testnet 5 run happens once, after that release. A full deploy costs about 82,000 of the
  200,000 HMND on loan, so there is room for two.

If the gateway must stay a separate release, I would say plainly that Dec 15 is at risk.

## 10. What a second unusual chain would break

- **A rollup's data fee.** On Arbitrum the gas limit itself covers the L1 data cost, so planning
  by execution gas and the 2^24 headroom rule are both wrong there. On an OP-stack chain the gas
  is right and the cost is not. Either needs fee-model code, not a file.
- **Prices no local tool reproduces.** A gas model needs a node that prices the way the chain
  does. Without one the chain gets estimates only and no planned batch sizes.
- **`block.number` on Arbitrum** follows L1. I have not checked which kernel uses of it would
  care.
- **A VM that is not the EVM** (zkSync Era): CREATE2 addresses, reading another contract's code,
  and code used as storage all differ. CodeScan, the Type cache and the registry's address
  prediction would not work. That is a port, not a target, and I would refuse it.
- **A chain without `PUSH0`:** a third target, with its own Type ids (section 4).
- **No usable factory:** covered by the factory change above.
- **Other size limits:** budgets are already per target.
- **A missing or dear precompile** (`sha256` on some zk chains): a one-time check at deployment,
  stored as an immutable. Nothing needs one today.

## 11. Not verified

- Whether the default target's bytes hold where the layout id is not embedded, once the 16 copy
  sites call a library. I expect via-IR to inline it; the build measures it first.
- How many tests assert a target-specific gas or size figure.
- The SDK side of section 7.
- The `poll` job's time.
- **The amsterdam schedule is measured in Foundry only.** Every prague/amsterdam gas figure assumes state gas is
  drawn from the reservoir above the 2^24 cap; Foundry draws it from the call's gas. Neither has been checked against
  a chain. The other two gaps in the gas model (kernel memory, the posting store's packed words) are listed with
  it in [`tools/RELEASE.md`](../../tools/RELEASE.md), "Known gaps in the gas model".

## 12. The PM's answers and conditions

- **One layout id for both targets:** yes.
- **`exttload` answers only for the lock's slot on the storage lock:** yes, with a test that
  asserts the same answers on both targets for the lock's slot and two other slots.
- **One release for the targets and the gateway:** yes, as two commit ranges. The targets range
  must be green on its own, on both jobs, before the gateway range goes on top.
- **After the demo, before Sepolia:** the factory as a constructor value. **After the demo:** the
  single upgrade tool.
- **Best effort** as in section 8, plus: on any pair a chain file names, a publication the planner
  plans must not fail.
- **`kernelTail`:** a planned batch must land on every pair, proven by a vector at the largest
  planned batch.
  *Outcome.* `test/integration/FloorPlan.t.sol` proves it for the 35 shapes at their largest planned size on all
  three pairs: admitted with max(E, V) × 100 / 85 gas (105 of 105; on prague/amsterdam plus the state gas measured).
  Sent with exactly the model's figure, 31, 32 and 26 of 35 are admitted on prague/prague, shanghai/shanghai and
  prague/amsterdam. `kernelTail` stays 20,000; a low tail fails closed. The measurements, the table and the three
  known gaps in the gas model are in [`tools/RELEASE.md`](../../tools/RELEASE.md), "Planned gas: what this release
  measured".
- **Sample content:** a chain file may name a sample pack. Testnet 5 and the local dev chain both
  name the Humanode library at the shared path `/humanode/`, so what is tested locally is what the
  demo shows. The pack is a name only: the client's seeder seeds it, not the contracts seed. The PM then
  decided (2026-12-09) that `docs` leaves the base seed in this release: seed `/6` binds the four sample
  files at the Realm root.
- **A third party's rule with a newer opcode:** documented, not policed.

