# EFS contracts (v2)

The smart contracts of EFS v2. They record files, folders and tags on chain, check each write against its
rules, and let anyone list a folder or read a file back.

## What EFS is

EFS, the Ethereum File System, is a shared file system and a way for people and smart contracts to publish
and connect data. Two people can each publish a different `guide.md` in `/ethereum/` without overwriting
each other. You choose whose entries to see. Apps can follow links between files, tags and other records to
build different views of the same data.

You can check a file's contents against a fingerprint recorded on-chain, even when the file itself is stored
elsewhere.

## Status

**Status, December 2026:** [Browse the public demo](https://humanode.efs.eth.limo/) without a wallet. The
EFS v2 file system runs on Humanode Testnet 5. The demo's community votes run separately on Humanode mainnet
and cost real network fees. EFS v2 is experimental and unaudited. Contracts, identifiers and APIs can change,
and testnet data may be reset.

In this repository today:

- **The contracts are built and tested:** the ledger that records every write, the rules for files, folders,
  names, tags and text, the on-chain lists and readers that make a folder readable straight from the chain, a
  `web3://` gateway, and Solidity libraries for a contract that wants to write and read EFS itself.
- **A release record pins the build.** [`release/release.json`](release/release.json) names every contract's
  code for two build targets: `prague`, the default, and `shanghai`, for chains whose EVM stops at the
  Shanghai upgrade. The SDK is built against it.
- **The demo's file system is deployed on Humanode Testnet 5.** This repository carries the
  [runbook](docs/HUMANODE-TESTNET5-RUNBOOK.md) and the [chain profile](chains/humanode-testnet5.json) for it,
  but not that deployment's document: the deployment documents under `release/` are samples from a local
  chain. The demo is a published build; main moves ahead of it.
- **The poll contracts are in [`integrations/poll`](integrations/poll/README.md):** one account, one vote,
  behind a gate, with their own build, outside the EFS release.

## Try it

**In a browser:** [Browse the public demo](https://humanode.efs.eth.limo/) without a wallet.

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
| `src/index` | **The index.** The on-chain lists that let a contract or a client find records without an indexing service: `RealmIndex`, `PostingStore`, `BitmapStore`. |
| `src/control` | **The control plane.** How a deployment is created, upgraded and frozen: `RealmGenesis`, `RealmController`, `IndexDeployer`. |
| `src/readers` | **The readers.** Read-only contracts that answer "what is in this folder, according to these authors?": `LensReader`, `FilesPageReader`, three topic readers, `LedgerReads`, `LedgerViews`. |
| `src/periphery` | **The `web3://` gateway**, which serves a file or a folder listing from a URL (`EfsWeb3Gateway`, `EfsWeb3Content`), with `KeysView` and `ReaderDirectory`. |
| `src/lib`, `src/interfaces` | **What your contract imports.** Libraries to write files, folders, tags and properties and to read them back (`EfsNative`, `EfsFiles`, `EfsFolders`, `EfsTopics`, `EfsProperties`, `EfsRead`), and the interfaces. |
| `examples/` | Four small contracts that use EFS (below). |
| `release/`, `artifacts/`, `deploy/` | **The release record** and what it names, for each target: the compiled contracts and the deployment plan. [tools/RELEASE.md](tools/RELEASE.md) describes them. |
| `chains/` | One profile for each chain the tools know: its build target, gas rules and limits. |
| `integrations/poll` | The demo's vote: a one-account-one-vote counter with its own build, outside the EFS release. [Its readme](integrations/poll/README.md) says how it is kept apart from EFS. |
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
tools. Both are slow the first time: the build compiles everything through the optimizer's IR pipeline,
and the tests compile it again under the `ci` profile. On a recent laptop that took about 14 minutes and
then about 19 minutes, measured once. After that only changed files are compiled.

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

**Security:** see [SECURITY.md](SECURITY.md). To report a problem, use the **Report a vulnerability** button
under this repository's Security tab, not a public issue.

**License:** the original software is MIT-licensed ([LICENSE](LICENSE)). The license does not cover
content that people store through EFS. Dependencies keep their own licenses; see the
[notices](THIRD_PARTY_NOTICES.md).
