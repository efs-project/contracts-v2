# Contributor tools

Run these from the repository root under the pinned Node runtime (`.node-version`, 24.21.0).

## checks.mjs

The contributor policy gate, run with `pnpm check`. It asserts the pinned Node and Foundry versions and
the compiler identity policy (solc 0.8.37, EVM `prague`, via-IR, 200 optimizer runs,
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

## gas-plan.mjs

The planning rule of `gas/model.json` (design §10.4; [RELEASE.md](RELEASE.md) "The floor and the planning rule"): a
reference implementation for the SDK's planner that reads only the model it is given (`planner(model, schedule)`:
`quote`, `check`, `largest`), the first-use terms of a publication (`firstUse`, `firstClass`) and the list-search
probes of a short-tier later statement (`laterProbes`), the history-word correction of a later statement that carries
`revisionBefore` (`historyWordAdds`, symmetric, from `laterRows`), the deepest path one first TAG statement is
planned for (`deepestPaths`, `DEPTH_CASES`; the only action with a depth term), and the thirty-five shapes
`test/integration/FloorPlan.t.sol` proves. `pnpm release` writes `test/vectors/floor-plan.json` from it
(`planVectors`), `pnpm release:check` compares it byte for byte, and `tools/test/gas-plan.test.mjs` tests the rule.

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
`pnpm gas:report -- --fixture N` writes `gas/report.json` under both gas schedules with that instance's receipts. The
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
checks and writes the `efs-deployment.json` manifest and a per-step gas table. On a rehearsal that answers a real network's chain id (a fork) it signs only with a public anvil/hardhat key
(`REAL_KEY_ON_FORK`). Off loopback it also refuses, before anything is sent, a public anvil/hardhat account as signer or owner,
a missing `--priority-fee`, `--no-verify`, a weak estimate (unless `--accept-weak-estimate`), and any step the
reference shows over the cap; the manifest is renamed to `efs-deployment.json` only once verify passes, and
`--resume --replace` sends a stuck transaction again at its nonce with a higher fee. `--dry-run` reads the chain and
sends nothing, and needs no key when `--owner` is given; `--no-seed` leaves out the sample files; `--stop-after STEP` stops
early. With this build, Humanode Testnet 5 needs `--factory arachnid`; `auto` (Safe) is refused before anything is
sent until the registry takes its factory as a constructor value, and Humanode mainnet cannot be deployed at all. It
reuses the fixture's code (`runPlanSteps`, `deploymentDocument`, `verifyChain` in `efs-fixture.mjs`). Rehearse on a
local anvil before any network; nothing in this repository authorizes a deployment.

## efs-upgrade.mjs

Fixes the core of a Realm that is already deployed, without deploying it again. A Realm has two proxies, the ledger
and the Type registry. What sits behind them can change only through one call, `RealmController.activate`, sent by
the controller's owner (design §8.3). This command makes that call.

**What it can replace.** `--swap` names one or more of `ingress` (LedgerIngress), `apply` (LedgerApply), `control`
(LedgerControl), `ledger` (LedgerCore) and `registry` (TypeRegistry), or `none`. Some parts hold the address of
others, so the command adds what must come along and says so: a new ingress or apply delegate needs a new
LedgerControl, and any of those three needs a new LedgerCore. The registry stands alone. `none` sends only the
activation: the same code, the next revision.

**What it never touches.** The two proxies, the index, the Types, the readers and the `web3://` gateway keep their
addresses. Everything already written stays readable.

**How it works.** It reads the Realm's current manifest (`efs-deployment.json` from `efs-deploy.mjs`, or from the last
upgrade) and checks the chain against it. It creates each new contract through the deployment's CREATE2 factory, from
this checkout's artifacts, then sends one activation with the next revision. It then reads the chain back (46 checks,
and one simulated publication under the new execution set, never sent) and writes a new `efs-deployment.json` to
`--out`. Every activation changes the Realm's execution set, so the SDK and the client need that new manifest: a
publication built for the old execution set is refused afterwards.

Gas limits and fees follow `efs-deploy.mjs`, under the fee schedule the manifest records (`amsterdam` for a Sepolia
deployment). On amsterdam the 2^24 cap bounds execution gas only, so a new contract's gas limit is above it (most of a
creation's gas is its code deposit, state gas). A step that cannot fit one transaction is refused before anything is
sent. Off a local anvil, `--priority-fee WEI` is required (1 gwei suits Sepolia).

**What it refuses, before it sends anything:**

- an RPC that is not a local anvil or Hardhat node, unless the chain is Sepolia (11155111) and
  `--i-understand-this-is-a-live-network` is given; off a local node only the committed `artifacts/` are used;
- a manifest that is not the Realm's live state (an older manifest after an upgrade, or one that was edited), and a
  chain whose live parts are not the ones the manifest names;
- a key that is not the controller's owner, and on a network one of the public anvil/hardhat keys;
- on a local anvil or Hardhat node that answers a real network's chain id (a fork of Sepolia, say), any key that is
  not one of the public anvil/hardhat keys (`REAL_KEY_ON_FORK`): a transaction signed there is valid on the real
  network too, and the local node keeps it;
- code that is already live ("nothing to swap": a fix changes the code, and with it the address);
- a change of storage layout or of the hot ABI (those need more than this command);
- a frozen Realm, a retired controller, a ledger that is busy (a build in progress), and a balance that cannot pay;
- a transaction of the owner that is waiting to be mined and that the journal does not hold (`PENDING`).

**When a run stops after a send.** Every message says whether this run sent anything. Before the first send it ends
with "Nothing was sent by this run." After it, it names the last transaction that went out, with its hash, says it
may be mined, and says to run the same command again; the journal holds every hash. This holds when the node stops
answering (`NODE_UNREACHABLE`), keeps answering with its rate limit (`RATE_LIMITED`, after five tries), cannot yet
serve the block a transaction was mined in (`NODE_LAGS`), or the run meets an error it does not handle (`FAILURE`). A
reply that is not a JSON-RPC answer (a gateway's own "429 Too Many Requests" page, say) counts as no answer. While it
waits for a receipt, the command asks again through a rate limit and through up to 30 s without an answer.

A send the node refuses is said in the node's words. "already known" means the node holds the transaction, so the
command waits for its receipt. "nonce too low" or "replacement transaction underpriced" means another transaction of
the owner holds that nonce (an earlier run's, still pending or just mined, or one sent from elsewhere); the message
says so, and to run again.

**Running it again.** A run that stops is run again with the same arguments. It first looks up each transaction the
journal left as sent, and records what became of it: mined (with its block, gas and status), still waiting (it waits
up to `--receipt-timeout`, then stops with `NOT_MINED` and sends nothing), or unknown to the node (marked `unknown`,
with whether its nonce is used yet). The next transaction takes the first unused nonce, so a dropped transaction and
the one sent in its place can never both be mined. Then a contract that is already there is not created again, and an
activation that is already live is only checked. The new manifest carries the hash of every transaction the journal
saw mined, those of earlier runs included; it has `txHash: null` only for a step no journal in `--out` saw (a run
with a new, empty `--out` after the activation was live).

**Reads after a send.** The code of a new contract is read at the block of its creation's receipt, and every check
after the activation at the block of the activation's receipt (at the latest block when the activation was live
before the run). A node behind a load balancer can answer from a
backend that has not reached that block yet: such a read is asked again for up to 30 s (or `--receipt-timeout`, if
shorter), and then the run stops with `NODE_LAGS`, saying what was mined. If the checks fail, the log says at which
block they were read and that a lagging backend can show the state before the activation; run the same command
again: once the activation is live it sends nothing and checks again.

`--out` keeps a journal (`upgrade-journal.json`), the record of the run (`efs-upgrade.json`) and the new manifest.
Exit codes: 0 ok, 1 a check failed or the chain is not what the manifest says, 2 usage, 3 `--out` holds another
upgrade's journal, 5 any other failure.

**Rehearse first, on a local anvil.** Deploy there with `efs-deploy.mjs`, then swap the same code at another address
with `--salt`, which is how a swap is rehearsed before any fix exists:

```sh
node tools/efs-upgrade.mjs --deployment deploy-out/local/efs-deployment.json --rpc http://127.0.0.1:PORT \
  --chain-id N --swap ledger --salt 0x0000000000000000000000000000000000000000000000000000000000000001 \
  --out upgrade-out/local
```

A fork of Sepolia (`anvil --fork-url <a Sepolia RPC> --hardfork amsterdam`) rehearses it at Sepolia's prices. The
fork answers chain id 11155111, so a transaction signed there is valid on Sepolia too, and only a public
anvil/hardhat key signs there: deploy a Realm on the fork with the fixture key (`efs-deploy.mjs`, which has the same
rule) and upgrade that one. The live Realm's owner key is refused on a fork.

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
authorizes an upgrade of a live Realm. `tools/test/efs-upgrade.test.mjs` covers the refusals, a swap of each kind, a
run stopped before its activation and resumed, a real publication under the new execution set, and, through a
stand-in node in front of the anvil, a node that drops out, rate-limits, lags or refuses a send after a transaction
went out, and an earlier run's transaction that was mined later, is still pending or was dropped.
