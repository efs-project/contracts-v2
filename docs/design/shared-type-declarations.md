# The same standard Types on someone else's deployment

**Status: PROPOSAL for review (issue #28). Nothing here is built.** The checks below ran on local chains and offline
plans, with a throwaway change to the planner that is not in this branch. "Main" is `7eeadf7`.

## In plain words

EFS has thirteen standard Types: text, names, topics, file revisions and so on. Each has an ID, and the same text or
topic gets the same ID on two deployments only if their Type IDs match. Today they match only when the same person
deploys both, because the deployer's own address is part of each Type's ID. A second operator gets thirteen different
IDs, and nothing warns them.

The fix is to reuse our signed public statements of those Types instead of signing new ones. They hold no secret, and
our release already contains them. I propose publishing them as one small file (about 19 KB) and letting the deploy
tools accept it. The tools check everything in the file before they ask for a key or send anything, and they stop if
any ID would come out different.

It costs nothing on chain: no contract changes, the same 72 setup transactions, and no change to how IDs are made.
One choice is left for James, and it does not block this work: which key should sign the lasting set. The statements
in today's release are signed with a test key that everyone knows.

## What happens today

The planner writes the owner's address into every Type descriptor as the declaring key (`computePlan`, the `rule`
helper in `tools/deploy-plan.mjs`). The descriptor is hashed into the Type ID, so a new owner means new IDs.

| Plan for a second operator | Type IDs equal to the release's |
|---|---:|
| Today's default | 0 of 13 |
| With the declarations already in `release/release.json` | 13 of 13 |

I checked both rows on the Prague and the Shanghai artifacts. The two targets' declarations are identical in every
field.

## The proposal

### The file

`release/type-declarations.json`, schema `efs-type-declarations/1`, written by the release tool. Its SHA-256 goes in
`release.json`. One file serves both targets.

- `declarationKey`: the address that signed all thirteen.
- For each Type, in the release's order: name, Type ID, referenced Type IDs, rule code hash, rule creation-code hash,
  descriptor bytes and the 65-byte signature.

An operator needs this file and the matching release source, and nothing from us at deploy time.

### The input

`buildPlan({ declarations })`, and `--type-declarations <file>` on the plan, fixture and network deploy commands. The
plan then uses the file's key and signatures for the Types. The operator's own address is still the owner, the
controller and the author of the seed files.

Without the option, every command does what it does now and produces the same bytes.

### The checks, before any key is read or anything is sent

The planner derives each Type from this checkout's own source and compiled rules, then compares. The file is never
trusted for an ID.

| Check | Refusal |
|---|---|
| Exact schema, all thirteen Types, in order, no unknown fields | `DECLARATIONS_SHAPE` |
| The rule's code hash and creation-code hash equal this build's | `DECLARATION_RULE` |
| The descriptor bytes and references equal what this source produces for that key | `DECLARATION_DESCRIPTOR` |
| The Type ID recomputed from those parts equals the file's | `DECLARATION_TYPE_ID` |
| The signature passes the registry's own rule and recovers the declaring key | `DECLARATION_SIGNATURE` |

Every refusal names the Type and shows both values. It is all or nothing: the tool never keeps some declarations and
signs the rest itself.

The signature check must copy `TypeRegistry._recoverMismatch`: 65 bytes, low `s`, `v` of 27 or 28. The prototype only
recovered the signer, and it accepted two forms the registry refuses: the high-`s` twin of a valid signature, and `v`
written as 0 or 1. A plan built from either would fail at its first Type registration, after the operator had paid
for most of the deployment.

### The checks on the chain

The deploy tool already checks each rule contract's code hash, each descriptor blob and each registered rule. It would
also read `declaration(typeId)` and the stored blob, and require the intended key and signature hash.

Registration is open to anyone, so a stranger may register one of these Types on the new ledger first. The ID and rule
are then the same, and the tool carries on. If the stranger used a different valid signature by the same key, the tool
reports the difference and does not call the deployment a mismatch. Only someone holding the declaring key can do that.

### Places that assume the owner signed

`deploymentDocument` and `checkManifest` in `tools/efs-fixture.mjs`, and `deploy` in `tools/efs-deploy.mjs`, write or
expect the owner as `declarationKey`. They must use the plan's. The deployment manifest should also record the file's
SHA-256. Today it drops the descriptors and signatures, so a deployment that signed its own Types leaves no easy copy
behind.

### A useful side effect

A dry run without a key is incomplete today, because the Type signatures are placeholders. With the file it is exact:
every address and every call matched the plan built with the key, on both targets.

## Should reuse become the default?

**Recommendation: yes for real networks, but not yet.** Separate IDs are the surprising result, and today they arrive
silently. A default that shares them fits a system where the same text should have the same ID everywhere.

Two things should come first:

1. **A key chosen for the purpose.** The release's set is signed by the public test key. In the registry's code, a
   declaring key has no power over these thirteen Types: it is used to check declarations, and to approve custom
   rules, which none of them has. But a signature anyone can make says nothing about who declared the Types.
2. **A decision on which release's Types are the standard ones.** Changing the key or a description changes the IDs.

Until then, keep the default as it is and have the tools print one line when a plan signs its own Types: how many IDs
match the release. This is a recommendation; issue #28 asks for the current default to be preserved, and this design
preserves it.

The Testnet 5 preview is a separate case. Its runbook has the deploying account sign the declarations, so its Type IDs
should not match the release file. A deployment that wants to share IDs with it needs the declarations recorded
there. They are public on that chain. I have not read them.

## What matching does not prove

- **Who published something.** Two people who post the same text get the same record ID. Each is recorded as the
  author of their own post, and neither post shows that the other agreed.
- **That a path means the same in every release.** A topic's ID depends on the Types that define words and topics. If
  a later release changes one, the same path gets a new ID there. The older file is then refused by name.
- **Anything about custom Types.** This covers the thirteen standard ones.

## Rejected

- **Take the deployer's address out of the ID.** That changes Type identity, which the issue rules out.
- **Copy the Types from a running deployment during a deploy.** The operator would depend on our network and on a node
  telling the truth. A file checked against source needs neither. Reading a chain's declarations into a file can be a
  separate, later tool.
- **Point operators at `release.json`.** It works today, but it is 402 KB and mixes these facts with artifacts for two
  targets. A separate file is easier to review, keep and pass on.
- **Trust the file's IDs and skip the source check.** A changed rule could then be installed under a familiar name.
- **Mix reused and newly signed Types.** Some IDs would match and some would not, which is the silent problem again.

## How each item in issue #28 will be proven

| Checklist item | Proof in the implementation PR |
|---|---|
| A supported local input with descriptors, references, rule identities and signatures | Tests on both targets: the file gives 13 of 13 IDs for a second operator, and the plan is the same with and without a key |
| Verified before installation, with no secret from the original operator | Each refusal runs with a key reader and a network client that fail the test if touched. The test process never holds the declaring key |
| Two controllers, one record, a shared topic path | Two local chains, Prague and Shanghai, with different owners and posters: same text record, same topic, different authors and files |
| A changed descriptor, wrong signature or incompatible rule is refused | One test for each row of the checks table, including one changed byte in a compiled rule, a swapped signature, the high-`s` twin and `v` of 0 or 1 |
| The default is preserved | The committed plans for both targets stay byte-identical without the option |
| The evidence a future operator needs | The file, its hash in the release and the manifest, and a short section in `tools/RELEASE.md` that also says what matching does not prove |

## What has been run so far

**By me, on main:**

- The December 13 two-chain experiment, rerun with its planner change applied in memory: 0 of 13 by default and 13 of
  13 with reuse, 72 setup transactions on each chain, the same text record and `/efs/notes` topic on both, and
  different authors and files. It refused a swapped signature and a replaced descriptor.
- Offline plans from the declarations in `release.json`, on both targets: the figures above, the exact keyless plan,
  and refusal of a changed descriptor byte, a different declaring key and a missing Type.
- One changed byte in the compiled name rule. With the declarations, the plan was refused. Without them, the release's
  own operator silently got 12 of 13 matching IDs.

**Not done:** the file, the option, the named refusals and the on-chain signature check are all still to be built.

## Does this need a joint design?

No. It adds no permanent bytes, IDs, signature formats or authority, and no cost for writers. Choosing the lasting
key and Type set would fix permanent IDs, so that decision stays with James and outside this change.
