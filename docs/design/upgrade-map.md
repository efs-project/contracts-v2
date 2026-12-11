# Upgrade map: what can change on a deployed Realm

One page. For a Realm that is deployed and not frozen: what can change in place and by what step, what can never
change, what each change costs the data already there, and where a reset is the honest answer. The detail is in
[DESIGN.md](../DESIGN.md) §8, [EVOLUTION.md](../EVOLUTION.md), [INDEX-BUILD.md](../INDEX-BUILD.md) and
[ONE-WAY-DOORS.md](../ONE-WAY-DOORS.md).

**The short answer.** Code and rules can be replaced. Names cannot: an id is a hash of what it names, so changing
what goes into the hash makes new ids, and data under the old ids stays where it is. And nothing admitted is ever
removed. A reset is the honest answer when a change moves the ids of data people already have, or when the Realm
holds little worth keeping.

## Can change in place

| What | The step | Costs existing data | Ready today? |
|---|---|---|---|
| The core behind the two proxies: ledger (core, control, ingress, apply) and Type registry | One activation by the controller's owner | Nothing. The Realm gets a new revision, so a publication prepared for the old one is refused and the SDK and client need the new manifest | Yes: `tools/efs-upgrade.mjs`, rehearsed on a local chain |
| Limits, lanes, gas floors | The same activation | Nothing | Yes, same tool |
| **The laws** (`FilesFinalValidator`), a fix to how the index files a statement, the index's gas quote | A new index generation that keeps both stores, then an activation | Nothing is rewritten. **A new law applies from the activation on. What the old law admitted stays admitted,** so readers keep ignoring it | Contracts yes (`test/index/Carried.t.sol`). **No network command yet:** `efs-upgrade` does not touch the index |
| **A new list, or more kinds of statement in an existing list** | A new generation with a fresh store for that list, built from the whole history by a walk anyone can run, then an activation | No data lost. The walk is paid in gas, by history size: adding one list to a Realm of a million files measured about 479,000 gas a file, nine times what keeping it from genesis costs | Contracts yes, writes landing meanwhile included (`test/index/BuildWalk.t.sol`, `HeadAuthorsBuild.t.sol`). No network command |
| A full rebuild of the index (a store found wrong) | A new generation with all fresh stores, replayed from history | No data lost. Gas, by history size | Contracts yes (`test/index/Replay.t.sol`; one store alone in `BuildWalk.t.sol`). No network command |
| **Readers and lens rules** | Deploy the new reader. It is listed in the `ReaderDirectory`. No activation | Nothing. Old readers keep answering. The SDK and client point at the new address | Yes |
| The web3:// gateway | Deploy a new one | Nothing on chain. A link names its gateway's address, so old links keep the old gateway and its old behaviour. A link stored inside a record is admitted data and stays | Yes |
| A new Type, or a new version of one | Anyone registers it. The controller can close the old one to new records | Old records keep the old Type's id. Readers read both, or authors publish again under the new one | Yes |
| A new purpose word | Nothing: a statement under a new word is admitted today, with no law and no all-authors list | Laws and lists for it are the two rows above | Yes |
| Owner, controller | An activation | Nothing | Yes |
| The deploy and upgrade tools, the gas model, the SDK's constants | Off chain | Nothing, as long as the bytes that enter ids stay the same | Yes |

## Cannot change

| What | Why | What a "change" really is |
|---|---|---|
| Every id rule (`Keys`): record, subject, position, binding, principal, Realm | They are the names of the data | A different Realm |
| A Type's id | It is a hash of the Type's shape, its referenced Types and its rule's code. **The description text is inside the shape** | A new Type with a new id. Everything named through the old one keeps the old id |
| A registered Type's rule code | The rule lives at an address fixed by its code | A new Type |
| Purpose words, list family ids, action kinds, the signing domains | Constants inside ids and signatures | New words beside the old; the old data stays under the old |
| An admitted record or statement | Nothing admitted is removed or rewritten. A later law does not un-admit | Readers ignore it; authors state again |
| What the genesis stores hold: their list families, and which statements were filed in them | A genesis store cannot be built into and its family set is fixed | A fresh store built from history (the row above) |
| The store contracts' code | They are plain contracts, not proxies | Fresh stores and a full rebuild |
| The seed: the Realm's first records | Admitted data | Ignored by newer readers |
| The storage layout's widths | Fixed by the layout id; one widening step exists, before freeze only | |
| After a freeze: the core, the laws, the lists | That is what frozen means | Readers and new Types still change |

## The next release, item by item, on a Realm that already exists

| Item | On an existing Realm |
|---|---|
| The root as one constant; marks and settings at "/" | In place. A setting at "/" is admitted today; so is a mark |
| A file at "/" | In place: it needs the new laws (a new generation, stores kept) |
| Laws 17 to 19 for marks | In place, same generation. Marks the old release admitted without them stay |
| Marks in the two all-authors lists | A fresh store for those two lists, built from the whole history. Or a reset |
| The seed's root folder dropped | New Realms only. An existing Realm keeps the record; nothing reads it once the gateway is replaced |
| Renaming "root place" in comments and docs | Free |
| **Rewording the `topic-word/1` description** | **Not made** (ruled 2026-12-10). It is the one item that could not reach an existing Realm in place: it moves that Type's id, so every word, path, tag and mark would get a new id. The description stays; the renames are comments and documents only |
| The `TopicEveryoneReader` gate; `LensReader.list` reporting coverage | In place: new readers |
| Gas rows for marks | Off chain |

## Where a reset is the honest answer

- **A change that moves ids of data people already have**: a Type's description, shape or rule, a purpose word that
  already has statements, anything in `Keys`. The alternative is to carry two names for the same thing for good.
- **A bug in a store contract or in the layout**, on a Realm small enough that a rebuild costs more than it keeps.
- **Lists wanted from genesis** on a Realm whose history is short: a reset is cheaper than building the tooling for
  a walk, and the result is the same.
- **A Realm that is an experiment.** Testnet 5 is one. A reset there costs one deploy and its seed.

What a reset costs: the Realm's id changes, and **only an author can make their own statements again**. Record ids
do not depend on the Realm, so the same content published again gets the same ids, as long as the Types are
unchanged. The deployer can republish its own library. It cannot republish anyone else's work.

## What is missing for "everything is upgradable"

1. **A network command to activate a new index generation** (laws, fold fixes, kept stores). The contracts and
   tests exist. This is the gap that matters most: every law change needs it.
2. **A network command to run a build walk** and activate the result. The contracts are tested for it, with
   writes landing meanwhile; nothing drives them on a network.
3. **An upgrade rehearsal in the gate**: deploy the last release, write data, upgrade to the new one, read the data
   back. Today each path is tested alone.
4. **A rule for the SDK and client when a Realm's revision moves**: they pin a manifest, and every activation
   needs the new one.
