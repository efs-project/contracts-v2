# EFS contracts (v2)

The smart contracts and the data model of EFS v2: the ledger every write goes through, the rules that
check each kind of record, and the on-chain readers that list folders and serve files.

## What EFS is

EFS, the Ethereum File System, is a shared file system on a blockchain. People publish files, folders and
tags under their own address, in named places anyone can use. Nobody overwrites anybody else: each reader
chooses whose entries count, and a file's contents are checked against the chain before they are shown.

## Status

**Status, December 2026:** EFS v2 works end to end on a public test network. Try it at
https://humanode.efs.eth.limo. Nothing is final yet: it is not audited and not on mainnet, and contracts,
ids and APIs can still change.

In this repository today:

- **The contracts are built and tested.** The ledger, the Type registry, the index, the readers, a
  `web3://` gateway, and the Solidity libraries another contract uses to write and read EFS.
- **A release record pins the build.** [`release/release.json`](release/release.json) names every contract's
  code for two build targets: `prague`, the default, and `shanghai`, for chains whose EVM stops at the
  Shanghai upgrade. The SDK is built against it.
- **The live deployment is not recorded here.** The demo site reads a deployment on a public test network;
  the deployment documents under `release/` are samples from a local chain.

## Try it

**In a browser:** open https://humanode.efs.eth.limo.

**On your machine:** start a local chain with EFS on it. You need Node 24.21.0, pnpm 12.6.0 and Foundry
1.8.3 (see [Build and test](#build-and-test)). Nothing is compiled; it takes a few seconds.

```sh
pnpm install --frozen-lockfile
pnpm fixture:up -- --name demo --artifacts artifacts/prague --json
```

This starts a local chain (anvil), deploys EFS from the committed build, puts four sample files in a
folder and checks the result: every address, the deployed code and the files. It ends with one JSON object:
`"ok": true`, the chain's `rpcUrl`, and a `web3Url` of the form
`web3://<gateway>:31337/~efs/o/<folder>/`.

Read a file straight from the chain, with those three values filled in:

```sh
cast call <gateway> "request(string[],(string,string)[])(uint16,string,(string,string)[])" \
  '["~efs","o","<folder>","readme.txt"]' '[]' --rpc-url <rpcUrl>
```

The answer is `200`, the file's text and its headers. Put `""` in place of `"readme.txt"` to list the
folder. The chain stops by itself after 15 minutes, or at once with:

```sh
pnpm fixture:down -- --name demo
```

## What is in this repo

| Path | What it is |
|---|---|
| `src/core` | **The ledger** (the kernel). Every write goes through it: `LedgerCore` behind a proxy, with `LedgerIngress`, `LedgerApply` and `LedgerControl`. |
| `src/types` | **The Type registry.** Which kinds of record exist, and the rule that checks each one: `TypeRegistry`, `DescriptorStore`, `DescribedTypeRule`. |
| `src/profiles` | **The standard rules:** files, folders, names, topics (tags) and text. |
| `src/index` | **The index.** The on-chain lists that let a contract or a client find records without a server: `RealmIndex`, `PostingStore`, `BitmapStore`. |
| `src/control` | **The control plane.** How a deployment is created, upgraded and frozen: `RealmGenesis`, `RealmController`, `IndexDeployer`. |
| `src/readers` | **The readers.** Read-only contracts that answer "what is in this folder, according to these authors?": `LensReader`, `FilesPageReader`, three topic readers, `LedgerReads`, `LedgerViews`. |
| `src/periphery` | **The `web3://` gateway**, which serves a file or a folder listing from a URL (`EfsWeb3Gateway`, `EfsWeb3Content`), with `KeysView` and `ReaderDirectory`. |
| `src/lib`, `src/interfaces` | **What your contract imports.** Libraries to write files, folders, tags and properties and to read them back (`EfsNative`, `EfsFiles`, `EfsFolders`, `EfsTopics`, `EfsProperties`, `EfsRead`), and the interfaces. |
| `examples/` | Four small contracts that use EFS (below). |
| `release/`, `artifacts/`, `deploy/` | **The release record** and what it names, for each target: the compiled contracts and the deployment plan. [tools/RELEASE.md](tools/RELEASE.md) describes them. |
| `chains/` | One profile for each chain the tools know: its build target, gas rules and limits. |
| `integrations/poll` | A one-account-one-vote poll with its own build, outside the EFS release. [Its readme](integrations/poll/README.md). |
| `test/`, `tools/`, `schemas/` | The test suites, the Node tooling ([tools/README.md](tools/README.md)) and the formats of the release documents. |

No sibling checkout is needed to build or test.

### Write a contract on EFS

A contract writes to EFS as itself: the ledger records the contract as the author. Start from an example;
each has a test under `test/consumer/` that runs it.

- [`examples/OnchainFiles.sol`](examples/OnchainFiles.sol): a contract that keeps files and folders in its
  own home, and reads them back.
- [`examples/OnchainProperties.sol`](examples/OnchainProperties.sol): a contract that sets properties, such
  as a display name.
- [`examples/Reviews.sol`](examples/Reviews.sol): an app's own data with no file in it: a Type, a rule and
  a word of its own.
- [`examples/NativeApp.sol`](examples/NativeApp.sol): the smallest one: a rule, and one write.

In your own project, use [`@efs/solidity`](https://github.com/efs-project/sdk-v2/tree/main/packages/solidity/src)
from sdk-v2: the same libraries and interfaces as a package for Foundry and Hardhat. It has not been
published yet.

## The other repos

| Repo | What it is |
|---|---|
| [contracts-v2](https://github.com/efs-project/contracts-v2) | The contracts and the data model |
| [sdk-v2](https://github.com/efs-project/sdk-v2) | The SDK: TypeScript for apps, Solidity for contracts |
| [client-v2](https://github.com/efs-project/client-v2) | The web client |
| [planning](https://github.com/efs-project/planning) | Designs, decisions and the work board |
| [content](https://github.com/efs-project/content) | Sample content |

The older `contracts`, `sdk` and `client` repos are EFS v1, kept for reference.

## Build and test

Use Node **24.21.0**, pnpm **12.6.0**, Foundry **1.8.3** and solc **0.8.37**. Foundry selects and
downloads solc. Install the pinned Foundry release with `foundryup --install v1.8.3`
([Foundry installation](https://getfoundry.sh/introduction/installation)) and pnpm with
`npm install --global pnpm@12.6.0`.

Run these from the repository's root:

```sh
pnpm install --frozen-lockfile
forge soldeer install
pnpm check
forge fmt --check
forge build --sizes
FOUNDRY_PROFILE=ci forge test
```

The build and the tests need Foundry alone; Node and pnpm run the policy check (`pnpm check`) and the
tools. The first build compiles everything through the optimizer's IR pipeline and takes several minutes.

CI runs these on pull requests and on pushes to main, for both targets, with the release record checked
against the build. A second workflow runs the whole suite under the `amsterdam` gas schedule
([docs/GAS-SCHEDULES.md](docs/GAS-SCHEDULES.md)); it runs only after a push to main that changes the
release, or when started by hand.
[AGENTS.md](AGENTS.md) has the rules for contributors and agents.

## Docs

**Current: how it works**

- [docs/DESIGN.md](docs/DESIGN.md): the specification the contracts are built from. Long, and the one
  document everything else defers to.
- [docs/LARGE-FILES.md](docs/LARGE-FILES.md): large files, files kept elsewhere (Arweave, IPFS, Swarm) and
  `web3://`.
- [docs/TAG-DESIGN.md](docs/TAG-DESIGN.md): topics and tags, with their measured costs in
  [docs/TAG-NUMBERS.md](docs/TAG-NUMBERS.md). [docs/design/folder-marks.md](docs/design/folder-marks.md):
  how a sub-folder shows in its parent.
- [docs/design/compat-targets.md](docs/design/compat-targets.md): one codebase for several chains, and the
  two build targets.
- [docs/design/upgrade-map.md](docs/design/upgrade-map.md): one page on what can change on a deployment
  and what never can.
- [tools/RELEASE.md](tools/RELEASE.md): the release record, the deployment plan and the local chain used
  in "Try it".

**Current: reference**

- [docs/ONE-WAY-DOORS.md](docs/ONE-WAY-DOORS.md): every value that enters a permanent id.
- [docs/LIMITS.md](docs/LIMITS.md): every fixed number in the contracts and why it is there.
- [docs/BUILD-IDENTITY.md](docs/BUILD-IDENTITY.md), [docs/STORAGE.md](docs/STORAGE.md),
  [docs/GAS-SCHEDULES.md](docs/GAS-SCHEDULES.md), [docs/EVOLUTION.md](docs/EVOLUTION.md),
  [docs/RECOVERY.md](docs/RECOVERY.md): the policies on compiled code, storage layout, gas pricing, change
  and a write whose answer was lost.
- The other notes under [docs/design/](docs/design/) each cover one feature, plan or measurement; most say
  at the top whether it is built.
- [docs/BIOMAPPER-VOTE.md](docs/BIOMAPPER-VOTE.md): the design of the poll in `integrations/poll`.

**For the operator, not a first stop**

- [docs/HUMANODE-TESTNET5-RUNBOOK.md](docs/HUMANODE-TESTNET5-RUNBOOK.md) and
  [docs/HUMANODE-MAINNET-POLL-RUNBOOK.md](docs/HUMANODE-MAINNET-POLL-RUNBOOK.md): step-by-step runbooks the
  project owner follows with their own key. [docs/TESTNET5-COST-MAP.md](docs/TESTNET5-COST-MAP.md) is the
  cost table beside them.
- [docs/QUESTIONS-FOR-JAMES.md](docs/QUESTIONS-FOR-JAMES.md): the working list of product choices put to
  the project owner, with the rulings so far.
- [docs/IMPLEMENTATION-PLAN.md](docs/IMPLEMENTATION-PLAN.md): the order the first stages were built in.

**Proposals and history**

- Proposals, not built or built in part: [docs/SESSION-LANE.md](docs/SESSION-LANE.md),
  [docs/WORK-MODEL-V3.md](docs/WORK-MODEL-V3.md), [docs/INDEX-BUILD.md](docs/INDEX-BUILD.md),
  [docs/design/markdown-comment.md](docs/design/markdown-comment.md). Each states its status at the top.
- Kept for the record: [docs/foundation.md](docs/foundation.md) (the scaffold, before the contracts),
  [docs/TAG-OPTIONS.md](docs/TAG-OPTIONS.md) (superseded by the tag design),
  [docs/READER-CAPS.md](docs/READER-CAPS.md) (a research note of 2026-12-04).

## Community, security, license

**Community:** [X (@efs_project)](https://x.com/efs_project) · [Discord](https://discord.gg/yREVdeC5U5) ·
[GitHub (efs-project)](https://github.com/efs-project)

**Security:** see [SECURITY.md](SECURITY.md). Report a concern to the repository owner privately, and put
no secret or key in a public issue.

**License:** the original software is MIT-licensed ([LICENSE](LICENSE)). The license does not cover
content that people store through EFS. Dependencies keep their own licenses; see the
[notices](THIRD_PARTY_NOTICES.md).
