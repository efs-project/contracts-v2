# Contributor tools

Run these from the repository root under the pinned Node runtime (`.node-version`, 24.21.0).

## checks.mjs

The contributor policy gate, run with `pnpm check`. It checks one build target (`compat/targets.json`,
docs/design/compat-targets.md): `prague` under the default and `ci` profiles, `shanghai` under
`FOUNDRY_PROFILE=shanghai`. It asserts the pinned Node and Foundry versions and the compiler identity policy
(solc 0.8.37, the target's EVM version, via-IR, 200 optimizer runs, `bytecode_hash = "none"` with the CBOR
trailer kept). It also checks the MIT SPDX header on every original `.sol` and `.mjs` source (`compat/`
included), the dependency pins in `soldeer.lock` and their retained licenses, and the import direction between
`src/` layers. The script calls `forge --version` and `forge config --json` (once per target, for the out/
directories and the shanghai profile's `skip` list) but never compiles. A failure is an `AssertionError` that
names the file or setting; success prints four `checks:` lines with the versions and counts it verified.

The target seam's source checks:

- with comments stripped, `tload(`, `tstore(`, `mcopy(`, `blobhash(`, `blobbasefee(` and the `transient` keyword
  appear nowhere under `src/`, `test/`, `script/` or `compat/target/`: only in `compat/impl/`, and in `test/compat/`
  files that `[profile.shanghai]` skips (the differential tests that import both implementations);
- no chain name or chain id (`humanode`, `sepolia`, `mainnet`, `14853`, `5234`, `11155111`) under `src/` or
  `compat/`, comments included: chains live in `chains/*.json`;
- `src/interfaces/` and `src/lib/Keys.sol` (the consumer closure) import nothing from `efs-target/`, and no `src/`
  file imports `efs-target/Target.sol`, which is for tests.

Its artifact checks need a build, in the target's own out/ directory (`out/`, or `out/shanghai`): the two opcode
lints, the rule that profile rules carry no immutables, and the bytes gate, which walks the runtime and creation
code of every `src/` unit with CodeScan's reachability rule (`tools/opcodes.mjs`) and refuses a reachable opcode the
target lacks (`missingOpcodes` in `compat/targets.json`; `tools/test/target-gate.test.mjs` proves it fires). Before
a build they are only reported as pending, so the source checks can run first. `pnpm check --built` fails when any
of them did not run; CI runs the plain form before the build and `--built` after it.

The id-code check (`tools/id-code.mjs`) compares the runtime AND creation code of every unit in `compat/id-code.json`
across every target's out/ directory, finding each by name: the 13 rules (runtime hash = the rule codehash, creation
code hash = the descriptor's `auxHash`) and `DescribedTypeRule` (its runtime hash is in every STRUCTURAL and CUSTOM
Type id), so Type ids are the same on every chain. `FilesFinalValidator` is held to the same rule though no id carries
its hash, so one review of its bytes covers every chain. A difference names the unit, the two targets and whether the
runtime or the creation code differs. It runs whenever every target has these units built and is otherwise reported
as pending; `pnpm check --built --all-targets` fails when it is pending. CI's `shanghai` job builds the 15 units under
the default profile for it. `forge fmt --check` with no paths covers `src/`, `test/` and `script/`; run
`forge fmt --check compat` for the seam (the `shanghai` job does).

## vectors.mjs

Writes the golden identity vectors for `src/lib/Keys.sol` to `test/vectors/ids.json`. Run it with
`pnpm vectors` after `pnpm install --frozen-lockfile`. It is the one tool with a dependency: viem's
`keccak256` and ABI encoder. The vectors come from an implementation independent of Solidity: `forge test`
reads the file, and the SDK's `Keys` twin must reproduce it bit for bit. Commit the regenerated file with any
change to a derivation. The output line names the file, the number of outputs and the vector `typeId`.

## topic-vectors.mjs

Topics vectors (`test/vectors/topics.json`, `efs/vectors/topics/1`): the `topic-word/1` and `text/1` grammars' verdicts on
about 200 words and 25 texts (every refusal code, the boundaries, multi-byte words and the first, middle and last code
point of every range of the refused table), the refused table itself (entries and the packed bytes of
`TopicProfile.REFUSED`), the ids of paths of 1, 2, 3 and 64 words with every record on the way, the `PROPERTY` key
derivation, the purposes, and the ABI encodings (`actionsHash`, `bodiesHash`) of every `EfsTopics` builder. Computed in JS
(viem, and the grammars written from the NatSpec of `src/profiles/TopicProfile.sol`). `pnpm release` writes it,
`pnpm release:check` compares it byte for byte, and `test/profiles/TopicVectors.t.sol` asserts every vector against the
rules, `TopicProfile`, `EfsTopics` and `Keys`; `node tools/topic-vectors.mjs` writes it alone from the current build.

## folder-mark-vectors.mjs

Folder-mark vectors (`test/vectors/folder-marks.json`, `efs/vectors/folder-marks/1`; the spec is
[docs/design/folder-marks.md](../docs/design/folder-marks.md)): the working `CHILD_MARK` purpose word and the root's id,
the number values, the ids and keys of sample marks (a root child, `/humanode/projects/`, every level of `/a/b/c/d/`), the
walk on a first save as planner actions, the reader's child check on children and non-children, and which gas-model row
prices each mark statement. Computed in JS (viem)
from the Type ids in `test/vectors/topics.json`, so it needs no build. **Not part of the release**: `tools/release.mjs`
neither writes nor hashes it, and the two constants are proposals until a release names them. `node
tools/folder-mark-vectors.mjs` writes the file and `--check` compares it; `tools/test/folder-mark-vectors.test.mjs` does
the same in `pnpm test:tools`, and `test/readers/FolderMarks.t.sol` asserts every id against `Keys` and `EfsTopics`.

## name-vectors.mjs

File name vectors (`test/vectors/names.json`, `efs/vectors/names/1`): the `files-name/3` grammar's verdict on about
600 names (every ASCII byte alone and at the start, middle and end of a name, the trailing `.` cases, the examples of
the 2026-11-26 rulings, Windows device names as ordinary names, the `~efs` prefix, the length boundaries, and the 50
naming-experiment vectors of `test/profiles/FilesNameVectors.sol`, which it reads and refuses to contradict), with each
name's role and each admitted name's record id for the release Type id. Computed in JS (viem's keccak256, and the
grammar written from the NatSpec of `src/profiles/FilesNameRule.sol`). `pnpm release` writes it, `pnpm release:check`
compares it byte for byte, and `test/profiles/NameVectors.t.sol` asserts every vector against `FilesName.valid`,
`FilesNameRule` and `Keys`; `node tools/name-vectors.mjs` writes it alone from the current build and `--check 1`
compares it.

## media-vectors.mjs

Media-type vectors for the two content descriptors (`test/vectors/media.json`, `efs/vectors/media/1`): encoded
`files-content/1` and `files-external/1` bodies with their inputs, release Type ids and record ids, and about forty
media strings with the grammar's code and each rule's refusal code. Computed in JS (viem, and the grammar written from
the NatSpec in `deploy-plan.mjs` `mediaTypeRefusal`). `pnpm release` writes it, `pnpm release:check` compares it byte
for byte, and `test/profiles/FilesMediaType.t.sol` asserts every vector against the rules, `EfsFiles` and `Keys`;
`node tools/media-vectors.mjs` writes it alone from the current build. The Type ids are the release's, so the file
changes whenever a Files rule's code does.

## locator-vectors.mjs

Locator vectors for `files-external/1` (`test/vectors/locators.json`, `efs/vectors/locators/1`; docs/LARGE-FILES.md
"One spelling per location"): 152 locators, each with the rule's refusal code, one of three classes (`accepted`,
`refused`, and `never-publish`: admitted on chain, never written by an SDK, with the `reason` token of the rule
that says so) and, when accepted, the one spelling an SDK writes for that location (`efs/locators/1`); the
key-shape rule of an encrypted Swarm reference, whose verdict every case carries as `keyShaped` (computed by
`carriesKey`, alone in `locator-key-shape.mjs`: the twin of the SDK's `carriesEncryptedReference`, with its own
test, so a change of the rule is that function, that test and a regeneration); `sdkSupported`, false on a scheme
the SDK has no reader for; `totals`; the media type's canonical form for a list of spellings; and the encoded
bodies, Type id and record ids of the canonical Swarm, IPFS and Arweave locations and of the seed's
`kite.txt` (bound at the root since seed /6). Computed in JS (viem; the locator law is `locatorRefusal` in `deploy-plan.mjs`, written from the
rule's NatSpec, and the media canonical form is `mediaTypeCanonical` there).

Every row's class, reason and canonical spelling are computed by `locatorSpelling`, the reference implementation of
the convention, and checked against the table of expectations; the generator fails when they disagree.
`locatorSpelling` is a port of the v2 SDK's writer (`checkLocator` and `canonicalLocator`, sdk-v2 `e65d0b5`):
the writer never repairs a locator, it converts a short list of spellings and refuses the rest. The reason tokens
are the SDK's `LocatorRule` names where it reports one. A differential run of the SDK's own writer over every
vector and a probe list shows no difference; it is not part of this repository (it runs the SDK's source), so when
the SDK's writer changes, run it again before regenerating.

`pnpm release` writes the file, `pnpm release:check` compares it byte for byte,
`test/profiles/FilesLocatorVectors.t.sol` asserts every code against the real `FilesExternalContentRule` and the
cases against the file's `totals`, and `tools/test/locator-vectors.test.mjs` tests the twin, the canonical forms and
the bound (`LOCATOR_MAX`, 2,048, the one place the tools take it from); `node tools/locator-vectors.mjs` writes the
file alone from the current build.

## gas-suites.mjs

`pnpm test:gas` (`node tools/gas-suites.mjs [forge test arguments]`): runs the suites a plain `forge test` leaves out,
which are the three gas suites `test/integration/FloorSplit.t.sol`, `GasModel.t.sol` and `LoneNoGas.t.sol`. The list
has one source, `no_match_contract` in foundry.toml (with the reason: they are about 94% of the suite's test time);
the tool asks forge for that pattern and runs exactly what it leaves out, under the profile in `FOUNDRY_PROFILE`
(`shanghai`, `ci`, `amsterdam` with its `FOUNDRY_OUT` and `FOUNDRY_CACHE_PATH`). When they run: in CI on every push
to main and on a pull request whose diff can move a measured figure (`.github/workflows/check.yml`, the `gas` job,
lists the paths); locally at a review step that touches the kernel, the index, the laws, a profile or the model's
inputs, and always before a release is regenerated. `tools/gas-model.mjs` runs `GasModel.t.sol` itself whatever the
default leaves out.

## gas-plan.mjs

The planning rule of `gas/model.json` (design §10.4; [RELEASE.md](RELEASE.md) "The floor and the planning rule"): a
reference implementation for the SDK's planner that reads only the model it is given (`planner(model, pair,
{txGasCap})`, where `pair` is a measured `"<target>/<schedule>"` key of `profiles` and the cap defaults to the
model's `planning.txGasCapBySchedule[pair].cap`:
`quote`, `check`, `largest`), the first-use terms of a publication (`firstUse`, `firstClass`) and the list-search
probes of a short-tier later statement (`laterProbes`), the history-word correction of a later statement that carries
`revisionBefore` (`historyWordAdds`, symmetric, from `laterRows`), the deepest path one first TAG statement is
planned for (`deepestPaths`, `DEPTH_CASES`; the only action with a depth term), and the thirty-five shapes
`test/integration/FloorPlan.t.sol` proves. `pnpm release` writes `test/vectors/floor-plan.json`
(`efs/vectors/floor-plan/2`) from it (`planVectors`): every per-pair figure (`schedules`, `caps`, `deepestPaths`,
`txGasCap`) is keyed `"<target>/<schedule>"`; shanghai/shanghai has no cap of its own (`cap: null`) and is planned at
each of `planning.txGasCapBySchedule["shanghai/shanghai"].plannedAt`; `pnpm release:check` compares it byte for byte, and `tools/test/gas-plan.test.mjs` tests the rule.

## gas-plan-later.mjs

The planning rule of `gas-plan.mjs`, unchanged, on a copy of `gas/model.json` whose `floor.workModel` is that of a
generation that adds one list later (the `file-versions` example of docs/INDEX-BUILD.md §2.2, a test harness: a second
copy of generation 1's `head-authors`, whose reservation it adds to generation 1's HEAD surcharge), for the
reservation part of that list's price (docs/INDEX-BUILD.md §6.2): the largest planned publication of five shapes under
generation 1's model and under the example's. `node tools/gas-plan-later.mjs [--json]`; it writes nothing and no gate
runs it.

## state-gas-probe.mjs

A read-only probe of how an RPC endpoint's chain charges for fresh storage slots and from where (docs/GAS-SCHEDULES.md,
"What counts against the 2^24 cap"): whether the node prices by EIP-8037, and whether a transaction above 2^24 pays
state gas from the reservoir. It deploys and sends nothing: it asks the node to run a few bytes of code placed by a
state override, with `eth_simulateV1` (validation on) and with plain `eth_call` for comparison.
`node tools/state-gas-probe.mjs <rpc url> [--json]`; no gate runs it (it needs a network), and
`tools/test/state-gas-probe.test.mjs` tests its code and its reading of replies offline.

## gas-fit.mjs

The shared arithmetic of `gas/model.json`'s fit and its stated bound. `median` is what `tools/gas-model.mjs` takes of
each class of `cross` rows (`fit.sharedByPair`) for the first-use terms `first.anyIndexed`, `anyPublish` and `anyBind`;
`fixed` itself is the CREATE pair's implied fixed cost (`fit.fixedFrom`), so a row added to the model is fitted as its
own constant and first-use term and never changes `fixed` or the price of any existing action. The stated bound
(`overBound`, `allGasOverBoundPercent`): under-predictions above 15% are refused everywhere, over-predictions above 15%
of the gas the 2^24 cap counts, and amsterdam's all-gas over-prediction per composite above 15% plus its later
statements × one fresh slot's state gas over its measured gas. `tools/gas-model.mjs` imports it;
`tools/test/gas-fit.test.mjs` checks `fixed` and the shared first-use terms against the committed model's `fit`, and
tests the bound at its edge.

## attrib.mjs

Attributes a compiled contract's runtime bytes to source functions, selector wrappers and overhead, using
Foundry artifacts only. It needs ASTs, which the default profile does not emit, so build with
`forge build --ast` or `FOUNDRY_PROFILE=ci forge build`. Then run
`node tools/attrib.mjs out/<File>.sol/<Contract>.json [--out out] [--json report.json] [--diff old.json] [--top N]`.

The script decodes the source map, splits the code into basic blocks and names each block after the
function, modifier or public getter that owns most of its source-mapped bytes. Blocks with no named
instruction (contract-level or compiler-generated code) get an owner by reachability:

- **functions**: a definition's named blocks plus the helper blocks only it reaches.
- **selectors**: wrapper blocks that only one dispatcher entry reaches.
- **shared**: blocks with several owners.
- **unreached**: blocks with no owner.
- **dispatcher prefix**: blocks reached only from pc 0.
- **trailer**: bytes after the last mapped instruction. This is embedded data plus the CBOR metadata,
  whose length is read from the last two bytes.

The `reconciliation` line must show that the categories sum to the runtime length; on a mismatch the
script exits 1. `--json` writes `{contract, runtimeBytes, functions, selectors, shared, unreached,
dispatcherPrefix, trailer, detail}`. `--diff` compares the current build against such a file and lists
added, removed and changed functions and selectors, largest delta first, so a PR can quote its size
change. `--top 0` prints every row.

Read the numbers as source attribution, not call-graph cost. Via-IR inlines small functions, and an
inlined copy keeps its callee's source location. So `Keys.posting` counts every inlined copy across its
callers, and the callers' rows exclude it. Most via-IR instructions map to the whole contract or to no
source at all, and only blocks with at least one named instruction can carry a name. The
`source-map coverage` line shows how much of the code the source map resolved directly.

## layout.mjs

Generates the storage layout artifacts from the compiler, never by hand. Run `pnpm layout` after changing
any storage contract; `pnpm layout:check` (also run in CI) regenerates in memory and fails when a committed
file is stale. It runs `forge inspect` on the test-only probes in `test/harness/LayoutProbe.sol`, combines
each struct's member offsets with the ERC-7201 namespace roots, and writes `src/core/layout/Layout.sol`
(roots, member slot constants, mapping and array slot derivations, one unpacker per packed word,
`LAYOUT_ID` over the canonical ledger manifest), `vectors/layout.json` (the same manifest for the SDK's slot
codecs and the oracle) and the raw snapshots under `test/snapshots/layout/`. The generated Solidity is
passed through `forge fmt` so the check mode compares formatted output. A changed `LAYOUT_ID` means a
one-way door moved; `test/unit/Layout.t.sol` pins the id and proves typed writes and raw reads agree.

## Release tools (`deploy-plan.mjs`, `efs-fixture.mjs`, `fixture-registry.mjs`, `artifacts-snapshot.mjs`, `release.mjs`, `gas-report.mjs`)

The deployment and release surface the SDK consumes (design §13), documented step by step in
[RELEASE.md](RELEASE.md). In short: `pnpm release` writes `release/release.json`, `release/errors.json` and
`artifacts/<target>/` from the identity build of each target; `pnpm plan` computes `deploy/<target>/plan.json`
offline (every address, initcode hash and post-check). The layout and the regeneration procedure are in "Build
targets and the release" below. `pnpm fixture:up -- --json` starts a **named instance**: it leases a free port in the machine-wide
registry (`$EFS_FIXTURE_HOME`, else `~/.local/state/efs/fixtures`), starts its own anvil under a TTL watchdog, runs the
plan with locally signed transactions, registers the thirteen Types (ten Files, three Topics), seeds the root and four files bound at it (`readme.txt` inline, `big.bin` chunked, `remote.txt` a `web3://`
location this deployment's gateway serves, `kite.txt` a Swarm `bzz://` location; seed `efs-fixture-seed/6`), runs every
verify check, and prints one JSON object with its name, port, RPC URL, addresses and seed ids. Any number of instances,
from any number of checkouts, run at once; each keeps its pid, log, journal and documents in its own state directory,
never in a tracked file. `pnpm fixture:verify -- --name N` re-derives every address, runtime, `describe()` field,
execution set, manifest, Type id and seed row (exit 1 on any mismatch); `fixture:list`, `fixture:status`,
`fixture:reset` and `fixture:gc` manage instances; `pnpm fixture:down -- --name N` stops only the anvil that
instance's lease records, after checking its start time and command line. `--artifacts DIR` deploys from another
build, a snapshot (`pnpm fixture:snapshot -- --to DIR`) or a committed `artifacts/` directory without a forge build.
`pnpm gas:report -- --fixture N` writes `gas/report.json` (the prague/prague and prague/amsterdam pairs; its columns
keep the names `prague` and `amsterdam`) with that instance's receipts. The committed samples
`release/<target>/efs-deployment.json` and `release/<target>/expected.json` are written only by
`fixture:up -- --write-release` on the default configuration of that target. Exit codes: 0 ok, 1 mismatch, 2 usage, 3 port or lease
conflict, 4 not found or dead, 5 other failure. `pnpm test:tools` runs the registry and concurrency tests.

## efs-deploy.mjs

The network deployer: the same plan run against a JSON-RPC endpoint, documented in [RELEASE.md](RELEASE.md) "The
network deployer". `pnpm deploy:network -- --key-file ~/.config/efs/deploy.key --rpc URL --chain-id N --realm-salt
0x… --out deploy-out/<chain>`. It refuses to send to an RPC that is not loopback without
`--i-understand-this-is-a-live-network` (a rehearsal is a loopback host whose node answers `web3_clientVersion` as
anvil or Hardhat; a loopback port that leads anywhere else gets the rules for a network), takes its key only from `--key-file` (a file of mode 600, refused inside
this repository unless git ignores it) or the `EFS_DEPLOY_KEY` variable (for CI or a secrets manager, not for typing:
it would land in the shell history), never from the command line (the owner is the signer); the RPC URL from `--rpc` or `EFS_DEPLOY_RPC`; off loopback
it accepts only a chain whose profile (`chains/<name>.json`, `--chain NAME`) is a real network, and only the
committed `artifacts/<target>/` of the profile's target; a target and fee schedule that are not one of the three
measured pairs (prague/prague, prague/amsterdam, shanghai/shanghai) are refused off loopback (`UNMEASURED_PAIR`); uses a CREATE2 factory that is already on the chain
after checking its runtime code hash, sizes each gas limit for the fee schedule (under the cap on prague and
shanghai; on amsterdam the cap bounds execution gas only, and state gas comes from `debug_traceCall` or the measured
split in `deploy/gas-amsterdam.json`), sends the first transaction above 2^24 as a proof step, checks the signer's
balance first, journals every transaction before sending it, resumes with `--resume`, verifies with the fixture's
checks and writes the `efs-deployment.json` manifest and a per-step gas table. Off loopback it also refuses, before anything is sent, a public anvil/hardhat account as signer or owner,
a missing `--priority-fee`, `--no-verify`, a weak estimate (unless `--accept-weak-estimate`), and any step the
reference shows over the cap; the manifest is renamed to `efs-deployment.json` only once verify passes, and
`--resume --replace` sends a stuck transaction again at its nonce with a higher fee. `--dry-run` reads the chain and
sends nothing, and needs no key when `--owner` is given; `--no-seed` leaves out the sample files; `--stop-after STEP` stops
early. With this build, Humanode Testnet 5 needs `--factory arachnid`; `auto` (Safe) is refused before anything is
sent until the registry takes its factory as a constructor value, and Humanode mainnet cannot be deployed at all. It
reuses the fixture's code (`runPlanSteps`, `deploymentDocument`, `verifyChain` in `efs-fixture.mjs`). Rehearse on a
local anvil before any network; nothing in this repository authorizes a deployment.

## Build targets and the release

Two build targets, one source (docs/design/compat-targets.md): `prague` (the default profile, `out/`) and `shanghai`
(`FOUNDRY_PROFILE=shanghai`, `out/shanghai/`), named in `tools/targets.mjs`. A chain profile names its target and its
fee schedule; gas is measured per pair, and only three pairs are measured: `prague/prague` (reference
`gas/report.json`), `prague/amsterdam` (`deploy/gas-amsterdam.json`) and `shanghai/shanghai`
(`deploy/gas-shanghai.json`). A figure is never keyed by any other pair.

| Per target `t` | What |
|---|---|
| `artifacts/<t>/` | the deploy units and `index.json` (`efs-artifacts-index/2`, with `target`) |
| `deploy/<t>/plan.json` | the offline plan from that target's build |
| `release/<t>/efs-deployment.json`, `release/<t>/expected.json` | the fixture's committed samples for that target |
| `release/release.json` `targets.<t>` | the target's code hashes, sizes, toolchain, files, deploy plan, sample and its own `digest` |

`release/release.json` is `efs-contracts-release/2`: a `shared` block (Type ids, ABIs, errors, limits, layout id,
hot ABI id, store ABI ids, index profiles, privileged roles and `idCode`), recorded once; `targets.<t>` per target, each
with a digest over its own canonical JSON; and one release digest over the whole file. Machine facts
(`machine`: platform, reproducibility, cross-check) are recorded and never digested. `shared.idCode` records, for
every unit in `compat/id-code.json` (`efs-id-code/1`: the thirteen rules and `DescribedTypeRule`), its
`runtimeCodehash`, `initcodeHash` and `runtimeBytes`. These units fix the Type ids, so they must be byte-identical
on every target. `DescribedTypeRule` is not a deploy unit: it is read from `out/DescribedTypeRule.sol/` and
`out/shanghai/DescribedTypeRule.sol/`, and a missing one stops the release with "build that target".

`tools/release.mjs` builds one part per target in a child process (`--part <t>`, with that target's
`FOUNDRY_PROFILE`, `EFS_ARTIFACTS_DIR` and AST directory), then joins them (`tools/release-shared.mjs` `joinParts`).
It refuses to write when any shared field differs between targets (it names the field and the two targets), and when
any `idCode` unit's runtime or creation code differs (it names the unit, the two targets and which code).
`--check 1` compares the stable parts of every built target; `--target <t>` limits a check to one target.
`tools/test/release-shared.test.mjs` doctors one byte of a runtime and of a creation code, and one shared field per
test, and checks that every name of `compat/id-code.json` is in the committed `shared.idCode`.

`gas/model.json` is `efs-gas-model/3`: `profiles` keyed by pair, `reads.recommended` by pair,
`planning.txGasCapBySchedule` by pair (`{cap, parameter, rule, plannedAt}`), `plannedAtCaps` for a pair without a
cap of its own, and `targetDelta`: shanghai/shanghai minus prague/prague per row (`minGas`, `medianGas`, `maxGas`,
the worst row), for the measured rows, the frame gas and the kernel frame gas.

### Regenerating a release

For both targets, in this order. Each step reads what the one before wrote; none sends to a network.

1. `forge build` (prague, `out/`) and `FOUNDRY_PROFILE=shanghai forge build` (`out/shanghai/`).
   Then the whole suite on each, the three gas suites included: `forge test` and `pnpm test:gas`, and the same two
   under `FOUNDRY_PROFILE=shanghai`. A plain `forge test` leaves the gas suites out (foundry.toml,
   `no_match_contract`); a release is never regenerated without them.
2. The AST builds the release reads immutable layouts from: `FOUNDRY_OUT=out/release-ast forge build --ast`, and
   `FOUNDRY_PROFILE=shanghai FOUNDRY_OUT=out/shanghai/release-ast FOUNDRY_CACHE_PATH=cache/shanghai/release-ast forge
   build --ast`.
3. `pnpm layout`, `pnpm abi:snapshot` (unchanged unless the sources changed; the release refuses differing ABIs).
4. `pnpm gas:model` (all three pairs; a partial run refuses to write): `gas/model.json` (`efs-gas-model/3`).
5. `pnpm release`: `release/release.json` (`efs-contracts-release/2`), `release/errors.json`, `artifacts/<t>/`,
   `deploy/<t>/plan.json` and the vectors, among them `test/vectors/floor-plan.json` (`efs/vectors/floor-plan/2`).
6. `pnpm fixture:up -- --write-release` on the default configuration, once per target (`--artifacts out` for prague,
   `--artifacts out/shanghai` for shanghai), then `pnpm fixture:down -- --name N`: rewrites
   `release/<t>/efs-deployment.json` and `release/<t>/expected.json`. After the release, not before: the samples
   record the release's digest, and the fixture verifies itself against `deploy/<t>/plan.json`, which the release
   has just written. Run before it, the fixture fails its own verify against the stale plan.
7. `pnpm gas:report -- --fixture N` on a prague instance: `gas/report.json` (prague/prague, prague/amsterdam).
8. The two reference tables, from a rehearsal of each pair on the release just written: `deploy/gas-amsterdam.json`
   (prague target on a forked anvil with `--hardfork amsterdam`) and `deploy/gas-shanghai.json` (shanghai target on
   `anvil --hardfork shanghai`). After the release, not before: a table names the release it measured
   (`releaseDigest`), and efs-deploy uses its state and execution split only on that release. No release document
   reads these tables, so writing them does not change the release.
9. `pnpm release:check` (every built target; `--target t` checks one target completely and fails when it is not
   built, as each CI job runs it; with `--target`, `EFS_AST_DIR` may name the build that carries the ASTs, which is
   how CI's shanghai job checks from its one build), `node tools/gas-model.mjs --check 1` (every pair) and `pnpm test:tools`: all pass
   with nothing skipped for want of a regenerated file.

## efs-upgrade.mjs

Fixes the core of a Realm that is already deployed, without deploying it again. A Realm has two proxies, the ledger
and the Type registry. What sits behind them can change only through one call, `RealmController.activate`, sent by
the controller's owner (design §8.3). This command makes that call.

**What it can replace.** `--swap` names one or more of `ingress` (LedgerIngress), `apply` (LedgerApply), `control`
(LedgerControl), `ledger` (LedgerCore), `registry` (TypeRegistry) and `index` (a new index generation, below), or
`none`. Some parts hold the address of
others, so the command adds what must come along and says so: a new ingress or apply delegate needs a new
LedgerControl, and any of those three needs a new LedgerCore. The registry stands alone. `none` sends only the
activation: the same code, the next revision.

**A new index generation: `--swap index`.** The index holds the laws (FilesFinalValidator) and the lists. It is not
behind a proxy: a new generation is a new contract, and the activation points the ledger at it. The command builds
the generation for the Realm's own Types and decides store by store what happens to the lists:

- **Carried.** The live index keeps every list of the store the same way the new generation does: the same family,
  from the first admission, under the same recipe (what the generation's code files under it;
  [INDEX-BUILD.md](../docs/INDEX-BUILD.md) §3.5). Then the new generation writes on in the same store. With both
  stores carried the run is two creations, one `build` call that moves the generation's frontier, and the
  activation. This is the case for a release that changes only laws.
- **Fresh, built from history.** Some list is kept another way (the places release files marks in `place` and
  `position-authors`). The store cannot be carried: old entries of the new kind would be missing from lists that
  say they are complete. One `IndexDeployer.run` creates the fresh store, the reads contract and the generation, and
  `build` then folds every publication since the first into the fresh store, one transaction per walk of at most
  `--build-facts` facts (default 64, halved when a walk cannot fit one transaction). The Realm keeps working on the
  old index meanwhile; the activation is sent once the generation has caught up.

The command prints which case each store is, and why. The chain makes the same choice on its own: a generation that
carries a store it may not carry never reports ready, and the activation is refused. `index` can be combined with the
other units.

What an operator sees. The dry run (and the start of a real run) prints one line per store, `the posting store is
FRESH, built from the whole history: the live index does not keep place, position-authors as this generation does (another recipe, or not from admission 1)`
or `the bitmap store is carried (0x…)`, then one row per step. With a fresh store the steps are: `validator` (a new
FilesFinalValidator, when the laws changed; the decoder likewise, only when its code changed), `deployer` (an
IndexDeployer created for this one plan), `run` (its one `IndexDeployer.run`), `build` and `activate`. The dry run
estimates only the creations: `run` and `build` cannot be estimated before the contracts they call exist (and the
number of walks shows only as the build goes); until the generation is built the activation shows the figure of the
gas reference for the deployment's target and schedule (its step G20b) when there is one. A step with no figure is
never left out silently: its row says `NOT PRICED`, one line per such step says
`efs-upgrade: NOT PRICED: <id> (<what>): <why>. It is estimated when it is sent.`, and the total line says
`about N gas for the priced steps only, EXCLUDING K step(s) not priced (run, build)` and that the balance asked for
does not count them. With `--json` the same is in `estimate.notPriced` (`id`, `what`, `why` for each) and
`estimate.totalExcludes` (their ids; empty when every step is priced). Each of them is estimated when it is sent; a run
that stops for funds, or for any other reason, goes on from where it stopped when the same command is run again. A real run then
logs every transaction (`build the generation (walk N, from admission A, at most F facts)` for each walk) and the
summary's `index` field (`fresh`, `notCarried`, `deployer`, the new stores) and the journal's `transactions` (`id`,
`gasUsed`, `status`) say what was done. Every step is held to the single-transaction rule; `IndexDeployer.run` with a
fresh posting store is the largest (14,760,113 gas on prague, measured by the rehearsal below, under the 15,978,300
the tools allow), and a walk that would not fit is retried with half the facts.

The deployer comes from the committed artifacts like every other contract (`IndexDeployer` is a release unit), so on a
network the fresh-store case uses only this checkout's `artifacts/<target>/`.

**What it never touches.** The two proxies, the Types, the readers and the `web3://` gateway keep their addresses,
and so does the index unless `--swap index` is given. Everything already written stays readable. Readers that a new
release adds or changes are deployed and listed on their own; this command does not do it.

**How it works.** It reads the Realm's current manifest (`efs-deployment.json` from `efs-deploy.mjs`, or from the last
upgrade) and checks the chain against it. It creates each new contract through the deployment's CREATE2 factory, from
this checkout's artifacts, then sends one activation with the next revision. It then reads the chain back (46 checks, 50 with
`--swap index`, the last of them one simulated publication under the new execution set, never sent) and writes a new `efs-deployment.json` to
`--out`. Every activation changes the Realm's execution set, so the SDK and the client need that new manifest: a
publication built for the old execution set is refused afterwards.

Gas limits and fees follow `efs-deploy.mjs`, under the fee schedule the manifest records (`amsterdam` for a Sepolia
deployment). On amsterdam the 2^24 cap bounds execution gas only, so a new contract's gas limit is above it (most of a
creation's gas is its code deposit, state gas). A step that cannot fit one transaction is refused before anything is
sent. Off a local anvil, `--priority-fee WEI` is required (1 gwei suits Sepolia).

**What it refuses, before it sends anything:**

- while the hold is set (below): every RPC that is not a rehearsal, with any flags (`NETWORK_HOLD`). Once it is
  lifted: an RPC that is not a local anvil or Hardhat node, unless the chain is Sepolia (11155111) and
  `--i-understand-this-is-a-live-network` is given; off a local node only the committed `artifacts/` are used;
- a manifest whose index is not the one the chain recorded (`STALE_DEPLOYMENT`): before any plan is made, the
  manifest's `index.address` and `index.manifestHash` are compared with the index and the index manifest hash the
  kernel pinned in the revision row of the manifest's revision (`LedgerReads.revisionAt`). A difference is refused
  with both values shown, so a stale file never pays for creations and a deployer run before a build that stalls;
- a manifest that is not the Realm's live state (an older manifest after an upgrade, or one that was edited), and a
  chain whose live parts are not the ones the manifest names;
- a key that is not the controller's owner, and on a network one of the public anvil/hardhat keys;
- code that is already live ("nothing to swap": a fix changes the code, and with it the address);
- a change of storage layout or of the hot ABI (those need more than this command);
- a frozen Realm, a retired controller, a ledger that is busy (a build in progress), and a balance that cannot pay.

A run that stops is run again with the same arguments: a contract that is already there is not created again, and an
activation that is already live is only checked. `--out` keeps a journal (`upgrade-journal.json`), the record of the
run (`efs-upgrade.json`) and the new manifest. Exit codes: 0 ok, 1 a check failed or the chain is not what the
manifest says, 2 usage, 3 `--out` holds another upgrade's journal, 5 any other failure.

**Rehearse first, on a local anvil.** Deploy there with `efs-deploy.mjs`, then swap the same code at another address
with `--salt`, which is how a swap is rehearsed before any fix exists:

```sh
node tools/efs-upgrade.mjs --deployment deploy-out/local/efs-deployment.json --rpc http://127.0.0.1:PORT \
  --chain-id N --swap ledger --salt 0x0000000000000000000000000000000000000000000000000000000000000001 \
  --out upgrade-out/local
```

A fork of Sepolia (`anvil --fork-url <a Sepolia RPC> --hardfork amsterdam`) rehearses it at Sepolia's prices.

The two examples below are how it would be run on Sepolia once the hold is lifted. While the hold is set, both are
refused with `NETWORK_HOLD` and nothing is fetched.

**The dry run** reads Sepolia, prints every step with its gas, gas limit and cost, and sends nothing. It needs no
key:

```sh
node tools/efs-upgrade.mjs --deployment deploy-out/sepolia/efs-deployment.json --rpc https://… \
  --chain-id 11155111 --swap ledger --priority-fee 1000000000 --dry-run
```

**The real run** is the owner's alone, with his own key (`--key-file`, mode 600, outside this repository; or the
`EFS_DEPLOY_KEY` variable, never the command line):

```sh
node tools/efs-upgrade.mjs --deployment deploy-out/sepolia/efs-deployment.json --rpc https://… \
  --chain-id 11155111 --swap ledger --priority-fee 1000000000 --key-file ~/.config/efs/deploy.key \
  --out deploy-out/sepolia-r3 --i-understand-this-is-a-live-network
```

Then give the new `deploy-out/sepolia-r3/efs-deployment.json` to the SDK and the client. Nothing in this repository
authorizes an upgrade of a live Realm.

**The hold: rehearsals only, in the code.** `NETWORK_HOLD = true` near the top of `tools/efs-upgrade.mjs`. While it is
set, a run is allowed only when its RPC is a rehearsal by the deploy tool's own test (`efs-deploy.mjs` `isLoopback`
and `isDevNode`): the host is loopback (`localhost`, `127.x.x.x` or `::1`) AND the node answers `web3_clientVersion`
as anvil or Hardhat. Everything else is refused with `NETWORK_HOLD` (exit 2), a `--dry-run` and
`--i-understand-this-is-a-live-network` too, whatever the other options: a host that is not loopback is refused before
anything is fetched from it; a loopback node is asked `web3_clientVersion` and nothing else before it is refused. The
check fails closed: a node that does not answer, times out, answers an error or something that is not a name is
refused. No flag or variable lifts the hold; the integration owner lifts it with a reviewed commit that sets it to
false. The network examples above say how it would be run then.

**The tests.** `tools/test/efs-upgrade.test.mjs` covers the hold (hosts that are not loopback, never fetched; loopback
nodes that are not anvil, a local fake node, and a closed port; every flag combination), the stale-file refusal (a
stale index address and a stale manifest hash, the signer's nonce unchanged), the dry run's `NOT PRICED` lines and JSON
fields, the other refusals, a swap of each kind, a run stopped before its
activation and resumed, a real publication under the new execution set, and a new index generation both ways
(carried stores; a fresh posting store, forced by the tests' switch). `tools/test/upgrade-rehearsal.test.mjs` moves a
Realm of the earlier release (deployed by that release's own tools, from a `git archive` of the pinned commit) to this
one with `--swap index`: data and folder marks by two authors, junk marks included, are written first; the posting
store is rebuilt from history in walks; everything is read back; and the new laws refuse from the activation on. Both
need the plan to build from the current artifacts: an `out/` build and the immutable names of its AST
(`out/release-ast`, or `EFS_AST_DIR` pointing at a build made with ASTs, such as the `ci` profile's `out/`).
