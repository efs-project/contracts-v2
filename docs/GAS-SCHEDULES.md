# Gas schedules

EFS contracts are priced on **three** schedules: two because the chain is changing under the design, and a third
for chains that stop at Shanghai (Humanode is one), which the `shanghai` build target serves
([design/compat-targets.md](design/compat-targets.md)):

| Schedule | Status (verified 2026-10-13) | Fresh storage slot | Rewrite of an existing slot (cold) | Code deposit | New account |
| --- | --- | ---: | ---: | ---: | ---: |
| Prague/Osaka (Fusaka) | mainnet and Sepolia | 22,100 | 5,000 | 200 / byte | 25,000 |
| Glamsterdam (EIP-8037 + EIP-8038, with EIP-7954 and EIP-7997) | **live on Sepolia since 2026-10-06; no Hoodi or mainnet date; EIPs in Last Call** | ≈ 110,020 (97,920 state gas + 12,100) | 12,100 | 1,530 / byte state gas | 183,600 state gas |
| Shanghai (a chain that stops there) | the schedule of the `shanghai` target's chains | 22,100 | 5,000 | 200 / byte | 25,000 |

The Shanghai row has Prague's numbers: storage has been priced this way since Berlin, and neither Cancun nor Prague
changed it. What differs is around the prices. There is no state-gas dimension, and there is **no EIP-7825**: nothing
caps one transaction's gas but the block gas limit, so the planning cap on this schedule is a parameter, the chain's
own per-transaction limit (the chain profile's `txGasCap`; `gas/model.json` `planning.txGasCapBySchedule
["shanghai/shanghai"]` has `cap: null` and gives planned batch sizes at 16,777,216, 30,000,000 and 60,000,000).
`tools/deploy-plan.mjs` `GAS_SCHEDULES` names each schedule's `hardforks` and its `txGasCap` (`null` on shanghai).

**Target and schedule are two things.** A build target (`prague`, `shanghai`) is what the bytes are compiled for; a
schedule is how the chain prices them. Gas is measured per pair `"<target>/<schedule>"`, and three pairs are measured:
`prague/prague` (reference `gas/report.json`), `prague/amsterdam` (`deploy/gas-amsterdam.json`) and
`shanghai/shanghai` (`deploy/gas-shanghai.json`). Every per-pair figure in `gas/model.json` (`efs-gas-model/3`),
`test/vectors/floor-plan.json` and the release is keyed by one of these three. Any other combination (the prague
bytes on a Shanghai-priced chain, say) has no key: a deployment document records it with `pair: null` and a
`pairNote`, and `tools/efs-deploy.mjs` refuses it off loopback. `gas/model.json` `targetDelta` states what the
shanghai bytes cost over the prague bytes: shanghai/shanghai minus prague/prague per measured row (min, median, max
and the worst row), and the same for the frame gas.

The table is the docs copy of one machine-readable table, `tools/deploy-plan.mjs` `GAS_SCHEDULES` (mirrored for the
Solidity suites in `test/vectors/gas-schedules.json`). The Realm's floor prices are read from it (`floorFreshGas` = the
fresh slot's execution gas, `floorRewriteGas` = the cold rewrite: 22,100 / 5,000 on prague, 12,100 / 12,100 on
Glamsterdam) and checked against it: `tools/test/gas-schedules.test.mjs` checks this table, the mirror and the tool
constants, and `test/integration/FloorPrices.t.sol` checks the Solidity harness against the mirror and measures both
prices on each profile (prague 22,100 and 5,000; amsterdam 12,100 + 97,920 state gas and 12,100). A "rewrite" here is
the first write in a transaction of a slot that already holds a nonzero value, cold or read first (a later write of the
same slot in the same transaction is 100 on both schedules).

Facts from EIP-8037 that matter for the design (read from the EIP text):

- State gas is a second dimension. EIP-7825's 16,777,216 cap applies to **execution gas only**; a transaction's
  total `tx.gas` may exceed it, drawn from a state-gas reservoir, up to `TX_MAX_TOTAL_GAS_LIMIT` (2^32 − 1) and the
  block's per-dimension gas limit. An 8,192-byte inline body (≈ 28M of state gas as 256 fresh slots) is therefore
  still *sendable* after Glamsterdam, but costs about thirteen times more than today.
- **What counts against the 2^24 cap, and where state gas comes from** (re-read from the EIP pages on 2026-11-26,
  EIP-8037 in Last Call; quoted lines are the EIP's):
  - Intrinsic gas counts. It is "charged entirely in execution-gas (base transaction cost, calldata, access lists,
    …)", and the budget is `execution_gas_budget = TX_MAX_GAS_LIMIT - intrinsic_gas`. So the 21,000 and the calldata
    (16 gas per nonzero byte, 4 per zero byte) come out of the 16,777,216.
  - The EIP-7623 calldata floor is a separate condition, not a charge on top. Validity needs
    `max(intrinsic_gas, calldata_floor_gas_cost) <= TX_MAX_GAS_LIMIT`, and at the end the transaction's execution-gas
    part is at least the floor ("compared against the transaction's execution-gas portion alone"). A publication's
    execution gas is far above its floor, so the floor does not bind in practice; a planner checks "floor ≤ cap"
    once and budgets calldata at the ordinary price.
  - The reservoir is only the overflow above the execution budget: `gas_left = min(execution_gas_budget,
    tx.gas - intrinsic_gas)` and `state_gas_reservoir = (tx.gas - intrinsic_gas) - gas_left`. **A transaction whose
    `tx.gas` is at or below 2^24 has an empty reservoir**, and its state gas is drawn from ordinary gas ("When the
    reservoir is exhausted, the remainder deducts from `gas_left`"). `GAS` "returns `gas_left` only".
  - Consequences for EFS. (1) A sender must be free to set `tx.gas` ABOVE 2^24 on Glamsterdam: `tx.gas = 2^24 +
    state gas` gives the whole execution budget and pays state gas from the reservoir. Capping the gas limit at 2^24
    makes every unit of state gas eat the execution budget; a first tag on a depth-64 topic (about 3.3M execution
    and 14.4M state gas) then cannot be sent at all. The bound a planner respects is on execution gas (the cap less
    intrinsic gas), never on `tx.gas`. (2) The kernel's index reservation is quoted in execution gas and checked with
    `GAS`. With state gas funded from the reservoir that quote is exactly what the callbacks draw from `gas_left`.
    Under the cap the callbacks' state gas comes out of the same `gas_left`, which the quote does not count, so a
    transaction sent near the quote can be refused with `E_INDEX_GAS`; it is never admitted unindexed
    (`test/integration/FloorReconcile.t.sol`). (3) Foundry's amsterdam profile has no reservoir, which matches the
    chain for a transaction at or below the cap and is harsher than the chain above it. The above-cap path is
    confirmed on Sepolia by simulation (next item).
  - **Decision (integration owner, 2026-11-26):** the floor quote stays in execution gas and is not changed to count
    state gas. A transaction with much state gas funds it through the reservoir (`tx.gas` above 2^24); a small one
    takes its gas limit from `eth_estimateGas`, which already includes the state gas it will draw. A consumer's
    state-gas figure per shape is `gas/model.json` → `profiles.amsterdam.split.stateGas` (the same keys and formula
    as `constants`).
  - **Confirmed on Sepolia, 2026-11-26** (`tools/state-gas-probe.mjs`; read-only: code placed by a state override,
    nothing deployed or sent). Both clients serving the endpoint, Geth 1.17.9 and reth 2.11.0, price by EIP-8037: a
    fresh slot draws about 110,020 gas from a transaction under the cap (measured 110,068 with the probe's loop),
    where Prague draws 22,100. Under `eth_simulateV1` with validation on, which applies the real transaction rules,
    both clients agree: a transaction at or below 2^24 starts with its gas limit less intrinsic gas and pays state gas
    out of it (100 fresh slots at a limit of 16,777,216: 11,006,640 drawn from ordinary gas); the same code at a limit
    of 30,000,000 or 60,000,000 starts with exactly 16,762,214 of ordinary gas (the cap less intrinsic gas) and draws
    only 1,214,640 from it (12,146 a slot), the 97,920 a slot of state gas coming from the reservoir. Gas used is the
    same either way (11,021,663): the reservoir changes where gas is drawn from, not what is paid. Mined
    transactions agree: in 200 recent blocks 185 transactions had a gas limit above 2^24 (the largest 74,270,700),
    and one used 35,021,153 gas.
  - **Two cautions for a planner, from the same probe.** (1) Plain `eth_call` is not the real rule on every client:
    Geth 1.17.9 does not cap ordinary gas at 2^24 there (at a limit of 30,000,000 the call starts with 29,984,998 and
    pays state gas out of it), while reth does. Read the cap and the reservoir from `eth_simulateV1` with validation,
    or from the rule itself, never from `eth_call`. (2) The intrinsic cost of a plain call on that chain is 15,000,
    not 21,000 (the probe's call starts 15,002 below its gas limit, 2 of that the first opcode); the 21,000 used in
    this repository's headroom arithmetic is therefore on the safe side there.
  - **Sepolia's block gas limit** (read from blocks, 2026-11-26): about 200,000,000 now (199,804,689 at the head;
    it moves a little with validators' votes), and already 199,999,809 on 2026-10-26; it was 60,000,000 on
    2026-09-26 and through the first half of 2026. A transaction's whole gas limit, state gas included, must fit a
    block, so this, not 2^24, is the ceiling on a reservoir-funded transaction there.
  - **`eth_estimateGas` counts state gas, on both clients** (same probe, same day): it returns the gas limit a sender
    needs, execution plus state gas, a little above the gas used: 2,235,141 for 20 fresh slots (2,216,383 used),
    11,110,304 for 100 (11,021,663 used) and 22,204,258 for 200, which is above 2^24. Geth and reth gave the same
    figures. So a gas limit taken from the estimate is sufficient and must not be clamped at 2^24. With such a
    limit the reservoir (the limit less 2^24, when positive) may be smaller than the state gas; the rest is then
    drawn from ordinary gas, which the rules allow, and the estimate already accounts for it.
  - The EIP text is not consistent on one point that does not touch EFS: it says account-creation costs are no
    longer part of intrinsic gas, and elsewhere that a value transfer to a new account adds to it.
- A slot set and reset within one transaction, a reverted frame, or a failed `CREATE` produces a state-gas
  **refill**. On the default target the kernel's publication lock is transient storage, so this does not touch it.
  On the `shanghai` target the lock is ordinary storage, but Shanghai has no state gas, so no refill applies there
  either; it pays Shanghai's own set-and-clear price, which `targetDelta` includes.
- Code deposit is state gas at 1,530 gas per byte: a 24 KiB implementation costs ≈ 37.8M to deploy, and every
  "data as code" carrier (descriptor blobs, read-set preimages, signature bytes, per-binding rule instances) is
  repriced 7.65× per byte plus 183,600 per account. Per 32-byte word, code is cheaper than a fresh slot above
  roughly three words (48,960 + amortized account cost versus 110,020).
- EIP-7954 raises the runtime code limit to 65,536 bytes and initcode to 131,072 bytes on chains that adopt it.
  This repository still gates every unit at 24,576 / 49,152 so the same bytes deploy on chains without 7954
  and stay affordable under 8037.

## Known gaps in the model

Three things the model does not capture. None is new in the build-targets release and it fits none of them. The
measurements are in [`tools/RELEASE.md`](../tools/RELEASE.md), "Planned gas: what this release measured".

1. **Memory growth in the kernel's own frame.** The kernel keeps about 200 words of memory per action for the whole
   publication (105 + 200·k words at k actions), so its gas has a quadratic part the model's linear K and E do not
   have: about 80·(k − 1)(k − 2) gas for `creates`, 311,495 at k = 64, the same on all three pairs.
2. **The posting store's packed words.** A list opens a new storage word on every fifth entry, and a fresh record
   appends to three lists. The model has no term for those slots, and its `files-name/3` constant is two fresh slots
   low. On prague/amsterdam the model's state gas is low (64 new names: 35,936,640 measured against 19,779,840). On
   prague/prague and shanghai/shanghai the model's E for 64 new names is 20.5% and 19.7% low, more than the
   headroom; that shape is still planned safely because the floor's figure V is above E for it, which is not
   proven for every mix of actions.
3. **The amsterdam schedule is measured in Foundry only.** Every prague/amsterdam figure assumes state gas is drawn
   from the reservoir above the 2^24 cap, at 97,920 gas a fresh slot. Foundry draws it from the call's gas. Neither
   has been checked against a chain in this release.

Keep `eth_estimateGas` as the authority for a gas limit. On prague/amsterdam treat the model's whole-gas figure as
low for batches of new names or records when showing a cost.

## How we measure

- Release bytes, sizes and identities come from both target builds: `prague` (`out/`) and `shanghai`
  (`FOUNDRY_PROFILE=shanghai`, `out/shanghai/`), each recorded under `targets.<t>` of `release/release.json`. The
  prague bytes are measured on the prague and amsterdam schedules, the shanghai bytes on the shanghai schedule
  (an anvil started with `--hardfork shanghai`). `FOUNDRY_PROFILE=amsterdam` recompiles with
  solc's experimental `amsterdam` target (`experimental = true`) and runs the same suites under the repriced
  schedule; forge-std 1.17.0 exposes `vm.lastFrameGas()` with `gasStateUsed` there (it is zero under prague).
  Those bytes are never shipped or size-gated.
- **anvil 1.8.3 does not measure Glamsterdam.** It accepts `--hardfork amsterdam` and a gas limit above 2^24, but
  applies prague pricing: no state gas and no reservoir (measured on this machine). So a fixture run there records
  prague receipts. Glamsterdam figures come from the amsterdam profile above, which draws state gas from the same
  gas as execution (the rule of a transaction at or below 2^24); the above-cap path is confirmed against a real
  chain by `tools/state-gas-probe.mjs` (the item above), which any reader can re-run against a Sepolia endpoint.
- The gas report in every release bundle records, per supported operation: fresh slots, rewritten slots,
  cleared slots, code bytes deployed and accounts created, so either schedule can be applied without
  re-measuring. "Within ±10k of the prototype" statements are meaningless as Glamsterdam statements.

## Baselines carried from the prototype (today's schedule, receipts)

| Operation (prototype, lab-b at `4fbea63a`) | Receipt gas | Fresh slots | Estimated under 8037/8038 |
| --- | ---: | ---: | ---: |
| Named inline file create (5 leaves, guarded 2×1, Files index) | 2,169,867 | 56 | ≈ 7.9M |
| Edit (publish child + head rebind) | 1,327,787 | 29 | ≈ 4.6M |
| Rename (publish name + mask + bind) | 1,535,870 | 35 | ≈ 5.5M |
| Mask one placement | 869,189 | 16 | ≈ 2.9M |
| Fresh 64×4 guarded read set (carrier 10,593 B) | 5,539,847 | 17 + carrier | ≈ 21M |

Source: the 2026-10-13 slot accounting (follow-up 6 of the design analysis), derived from the prototype sources
and cross-checked against the retained known-key classification of the create and the 64×4 fresh-versus-dedup
delta (−0.4%).

## Measured on 2026-10-20 (first-time writes; `forge test`, default profile = prague, `--profile amsterdam` = EIP-8037/8038 regular + state gas)

Whole `execute` calls measured from the caller in `test/integration/FilesRecipes.t.sol` against the kernel, the real registry and the real generation-1 index with `FilesFinalValidator` pinned. First-time writes (fresh folder scopes, fresh postings), so 5–17 % over the §14 steady-state estimates.

| Step | prague | amsterdam | §14 estimate (today / Glamsterdam) |
| --- | ---: | ---: | --- |
| Root seed (CREATE + PUBLISH files-directory/1) | 769,256 | 2,710,108 | — |
| Create folder | 1,391,205 | 4,864,205 | ≈ 1.2M / ≈ 4.0M |
| Create file | 1,669,939 | 5,854,065 | ≈ 1.5M / ≈ 5.4M |
| Edit (files-child/1 + HEAD CAS) | 890,351 | 2,801,025 | ≈ 0.76M / ≈ 2.45M |
| Rename + move (UNBIND + BIND) | 1,079,612 | 3,378,054 | ≈ 1.0M / ≈ 3.2M |
| Remove (UNBIND) | 445,671 | 1,197,698 | ≈ 0.38M / ≈ 1.07M |
| Restore (BIND) | 487,069 | 1,253,629 | ≈ 0.40M / ≈ 1.18M |
| Release | 428,836 | 1,100,176 | ≈ 0.38M / ≈ 1.07M |
| Bytes + content + empty sentinel + external | 1,859,163 | 6,636,253 | — |

`files-name/2` validation: 3,400 gas for a 10-byte name, 43,580 for 255 ASCII bytes, 113,077 for 255 bytes of CJK. `FilesFinalValidator`: ≈ 5.3k gas per additional FOLDER bind. `LedgerViews.publication()`: 118k–225k gas per call. The C1 closure rewrites design §14 with these rows and adds `gasStateUsed` and the two sides of 2^24.

## Measured on 2026-11-25 (the single release: a folder is its creator's record; remove releases)

The GasModel fixture (`test/integration/GasModel.t.sol` setUp: every account cooled before the measured `execute`, a
principal that has written before, a steady folder scope), `gasleft()` delta around `execute`; main `49e606c`
against this change. Create folder is `PUBLISH(files-directory/1, (creator, salt))`, `PUBLISH(files-name/3)` (`files-name/2` until the list release),
`BIND(FOLDER)` (main: the same after a `CREATE`); "per extra" is `(x8 − x1) / 7` folders in one publication.

| Step | prague main → now | amsterdam main → now |
| --- | ---: | ---: |
| Create folder, alone | 1,284,071 → 1,207,295 (−6.0 %) | 4,191,743 → 3,938,927 (−6.0 %) |
| Create folder, per extra in one publication | 877,027 → 795,678 (−9.3 %) | 3,101,702 → 2,844,338 (−8.3 %) |
| Remove (main: UNBIND; now: RELEASE) | 449,707 → 449,898 | 1,201,721 → 1,201,924 |
| Hide (UNBIND, new recipe) | — → 449,707 | — → 1,201,733 |
| Rename + move (main: UNBIND + BIND; now: RELEASE + BIND) | 1,080,214 → 1,080,393 | 3,371,522 → 3,371,725 |

RELEASE and UNBIND write the same slots; RELEASE measures about 190 gas more. The recipe rows of `gas/report.json` carry the same operations as `FilesRecipes.t.sol` runs them.
