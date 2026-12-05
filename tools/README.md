# Contributor tools

Run these from the repository root under the pinned Node runtime (`.node-version`, 24.21.0).

## checks.mjs

The contributor policy gate, run with `pnpm check`. It asserts the pinned Node and Foundry versions and
the compiler identity policy (solc 0.8.37, EVM `shanghai` on the Shanghai port branch and `prague` on main, via-IR, 200 optimizer runs,
`bytecode_hash = "none"` with the CBOR trailer kept). It also checks the MIT SPDX header on every original
`.sol` and `.mjs` source, the dependency pins in `soldeer.lock` and their retained licenses, and the import
direction between `src/` layers. The script calls `forge --version` and `forge config --json` but never
compiles. A failure is an `AssertionError` that names the file or setting; success prints two `checks:`
lines with the versions and counts it verified.

Its artifact checks (the two opcode lints and the rule that profile rules carry no immutables) need a build. Before
one they are only reported as pending, so the source checks can run first. `pnpm check --built` fails when any of
them did not run; CI runs the plain form before the build and `--built` after it.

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
`docs/kite.txt`. Computed in JS (viem; the locator law is `locatorRefusal` in `deploy-plan.mjs`, written from the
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

## gas-runs.mjs

How each fee schedule is measured (the Shanghai port, [docs/SHANGHAI-PORT.md](../docs/SHANGHAI-PORT.md)): the Foundry
environment of its forge run, shared by `gas-model.mjs`, `gas-reads.mjs` and `gas-report.mjs`. `shanghai` is the
default profile, the release bytes, in `out/`. `prague` is the same source built with `FOUNDRY_EVM_VERSION=prague`
into `out/prague` and `cache/prague`. `amsterdam` is the `amsterdam` profile in `out/amsterdam` and `cache/amsterdam`.
No tool builds one target into another's output directory. `--skip-prague 1` and `--skip-amsterdam 1` leave a
schedule out; `shanghai` is always measured. `EFS_GAS_ALARM` (seconds, at most 3300) sets the watchdog of each forge
run. Build each target before measuring it, under your own watchdog, so a tool's run only tests:

```sh
perl -e 'alarm 3300; exec @ARGV' forge build
FOUNDRY_EVM_VERSION=prague FOUNDRY_OUT=out/prague FOUNDRY_CACHE_PATH=cache/prague perl -e 'alarm 3300; exec @ARGV' forge build
FOUNDRY_PROFILE=amsterdam FOUNDRY_OUT=out/amsterdam FOUNDRY_CACHE_PATH=cache/amsterdam perl -e 'alarm 3300; exec @ARGV' forge build
```

## gas-plan.mjs

The planning rule of `gas/model.json` (design §10.4; [RELEASE.md](RELEASE.md) "The floor and the planning rule"): a
reference implementation for the SDK's planner that reads only the model it is given (`planner(model, schedule, {
txGasCap })`: `quote`, `check`, `largest`; `txGasCap` is the chain's per-transaction gas limit, required on
`shanghai`, which has no EIP-7825 cap, and refused on the other schedules unless it repeats theirs), the history-word correction of a later statement that carries `revisionBefore`
(`historyWordAdds`, symmetric, from `laterRows`), and the twenty-two shapes `test/integration/FloorPlan.t.sol` proves. `pnpm release` writes
`test/vectors/floor-plan.json` from it (`planVectors`), `pnpm release:check` compares it byte for byte, and
`tools/test/gas-plan.test.mjs` tests the rule.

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

The anchor rule of `gas/model.json`'s `fixed` term: `FIXED_ANCHORS` (the k1/k2 pairs the model had at `899767e`) and
`fixedFrom(impliedFixedByPair)`, the median of `2·k1 − k2` over the anchors only. A row added to the model is fitted
as its own constant and keeps its implied fixed cost in `fit.impliedFixedByPair`, but it is not an anchor, so it never
changes `fixed` or the price of any existing action. It also holds the stated bound (`overBound`,
`allGasOverBoundPercent`): under-predictions above 15% are refused everywhere, over-predictions above 15% of the gas the
2^24 cap counts, and amsterdam's all-gas over-prediction per composite above 15% plus its later statements × one fresh
slot's state gas over its measured gas. `tools/gas-model.mjs` imports it; `tools/test/gas-fit.test.mjs` fails if a
non-anchor pair moves `fixed` and tests the bound at its edge.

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
`artifacts/` from the identity build; `pnpm plan` computes `deploy/plan.json` offline (every address, initcode hash
and post-check). `pnpm fixture:up -- --json` starts a **named instance**: it leases a free port in the machine-wide
registry (`$EFS_FIXTURE_HOME`, else `~/.local/state/efs/fixtures`), starts its own anvil under a TTL watchdog, runs the
plan with locally signed transactions, registers the thirteen Types (ten Files, three Topics), seeds the root, a folder and four files (inline, a chunked large file, a `web3://` location and a Swarm `bzz://` location), runs every
verify check, and prints one JSON object with its name, port, RPC URL, addresses and seed ids. Any number of instances,
from any number of checkouts, run at once; each keeps its pid, log, journal and documents in its own state directory,
never in a tracked file. `pnpm fixture:verify -- --name N` re-derives every address, runtime, `describe()` field,
execution set, manifest, Type id and seed row (exit 1 on any mismatch); `fixture:list`, `fixture:status`,
`fixture:reset` and `fixture:gc` manage instances; `pnpm fixture:down -- --name N` stops only the anvil that
instance's lease records, after checking its start time and command line. `--artifacts DIR` deploys from another
build, a snapshot (`pnpm fixture:snapshot -- --to DIR`) or a committed `artifacts/` directory without a forge build.
`pnpm gas:report -- --fixture N` writes `gas/report.json` under every gas schedule with that instance's receipts.
`up` takes the chain's rules as optional flags, all passed to anvil and none of them on by default: `--hardfork
osaka|prague|shanghai` (default `osaka`), `--chain-id N`, `--base-fee WEI`, `--gas-limit N` and, on `shanghai` only,
`--tx-gas-cap N` (the cap the chain is planned at: 30,000,000 unless the flag or a lower block gas limit says
otherwise). With a base fee the instance funds its accounts for it. `verify` also reads the publication lock and
fails unless it is zero. The
committed sample `release/efs-deployment.json` / `release/expected.json` is written only by
`fixture:up -- --write-release` on the default configuration. Exit codes: 0 ok, 1 mismatch, 2 usage, 3 port or lease
conflict, 4 not found or dead, 5 other failure. `pnpm test:tools` runs the registry and concurrency tests.

## efs-deploy.mjs

The network deployer: the same plan run against a JSON-RPC endpoint, documented in [RELEASE.md](RELEASE.md) "The
network deployer". `pnpm deploy:network -- --key-file ~/.config/efs/deploy.key --rpc URL --chain-id N --realm-salt
0x… --out deploy-out/<chain>`. It refuses to send to an RPC that is not loopback without
`--i-understand-this-is-a-live-network` (a rehearsal is a loopback host whose node answers `web3_clientVersion` as
anvil or Hardhat; a loopback port that leads anywhere else gets the rules for a network), takes its key only from `--key-file` (a file of mode 600, refused inside
this repository unless git ignores it) or the `EFS_DEPLOY_KEY` variable (for CI or a secrets manager, not for typing:
it would land in the shell history), never from the command line (the owner is the signer); the RPC URL from `--rpc` or `EFS_DEPLOY_RPC`; off loopback
it accepts only Sepolia (11155111) and Humanode Testnet 5 (14853) and the committed `artifacts/`; uses a CREATE2 factory that is already on the chain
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
