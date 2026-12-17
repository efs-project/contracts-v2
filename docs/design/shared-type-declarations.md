# The same standard Types on someone else's deployment

**Status: BUILT (issue #28), as an option. The default is unchanged.** The release carries the file,
`release/type-declarations.json`. The lasting key and the standard Type set are not chosen here; they are James's.

## In plain words

EFS has thirteen standard Types: text, names, topics, file revisions and so on. Each has an ID, and the same text or
topic gets the same ID on two deployments only if their Type IDs match. By default they match only when the same person
deploys both, because the deployer's own address is part of each Type's ID. A second operator gets thirteen different
IDs, and until this change nothing warned them.

The fix is to reuse our signed public statements of those Types instead of signing new ones. They hold no secret. The
release now publishes them as one small file (about 19 KB), and the deploy tools accept it. The tools check everything
in the file before they ask for a key or send anything, and they stop if any ID would come out different.

It costs nothing on chain: no contract changes, the same 72 setup transactions, and no change to how IDs are made.
One choice is left for James, and it does not block this work: which key should sign the lasting set. The statements
in today's release are signed with a test key that everyone knows.

## What happens by default

The planner writes the owner's address into every Type descriptor as the declaring key (`computePlan`, the `rule`
helper in `tools/deploy-plan.mjs`). The descriptor is hashed into the Type ID, so a new owner means new IDs.

| Plan for a second operator | Type IDs equal to the release's |
|---|---:|
| The default | 0 of 13 |
| With the declarations already in `release/release.json` | 13 of 13 |

I checked both rows on the Prague and the Shanghai artifacts. The two targets' declarations are identical in every
field.

## What was built

### The file

`release/type-declarations.json`, schema `efs-type-declarations/1`, written by the release tool. Its SHA-256 is in
`release.json` (`shared.typeDeclarations`). One file serves both targets.

- `declarationKey`: the address that signed all thirteen.
- For each Type, in the release's order: name, Type ID, referenced Type IDs, rule code hash, rule creation-code hash,
  descriptor bytes and the 65-byte signature.

Each target's release part builds the complete file from its own artifacts and reads it back through the same check an
operator runs. The join refuses a difference of one byte between targets. It then compares the file with a digest
written in the source (`RELEASE_DECLARATIONS_SHA256` in `tools/type-declarations.mjs`), so the standard Types cannot
change without a line of code saying so.

That digest is also what "the release's set" means to the tools. A complete set signed by someone else is consistent
in itself, so consistency proves nothing about whose it is. Such a set is accepted when an operator names it, and the
tools say it is not the pinned file. The digest is about the file and not about the IDs: another valid signature by the
same key gives another file with the same thirteen IDs, so IDs are what to compare.

An operator needs this file and the matching release source, and nothing from us at deploy time.

### The input

`buildPlan({ declarations })` takes the file's text. The plan, fixture and network deploy commands take
`--type-declarations FILE`. The plan then uses the file's key and signatures for the Types. The operator's own address
is still the owner, the controller and the author of the seed files.

Without the option, the plans are the same bytes as before. The one addition is a printed line: how many of the plan's
Type IDs match the release's.

**The exact input is kept.** The fixture keeps it in its state directory and the deployer in `--out`, both as
`type-declarations.json`, and the journal, plan and manifest hold its digest. Resume, a dry run over a journal, the
fixture's `verify` and `reset`, and verifying a deployment without the owner's key all use that copy. A missing or
changed copy, or another file named later, is refused (`DECLARATION_INPUT`). Nothing falls back to the default Types.

### The checks before any key, RPC, owner or factory

`preflightDeclarations` derives each Type from this checkout's own source and compiled rules, then compares. The file
is never trusted for an ID. All three commands run it first, and tests run them with no key and no node to prove it.

| Check | Refusal |
|---|---|
| The file can be read | `DECLARATION_FILE` |
| Exact schema, all thirteen Types, in order, no unknown fields, hashes and the key of exact length, and the canonical bytes | `DECLARATION_SHAPE` |
| The rule's code hash and creation-code hash equal this build's | `DECLARATION_RULE` |
| The descriptor bytes and references equal what this source produces for that key | `DECLARATION_DESCRIPTOR` |
| The Type ID recomputed from those parts equals the file's | `DECLARATION_TYPE_ID` |
| The signature passes the registry's own rule and recovers the declaring key | `DECLARATION_SIGNATURE` |
| A continued or repeated run has the input it began with | `DECLARATION_INPUT` |

A refusal about one Type names it and shows both values. It is all or nothing: the tool never keeps some declarations
and signs the rest itself. The shape is checked by its own code because the tools' small schema validator does not
enforce unknown fields, lengths or patterns.

The signature check copies `TypeRegistry._recoverMismatch`: 65 bytes, low `s`, `v` of 27 or 28. A check that only
recovered the signer would accept the high-`s` twin of a valid signature, and `v` written as 0 or 1. A plan built from
either would fail at its first Type registration, after the operator had paid for most of the deployment.

### Planned and installed are two different facts

Registration is open to anyone, and the first registration fixes a Type's stored blob. A stranger can therefore
register one of these Types first. If they used the published signature, nothing differs. If they used another valid
signature by the same key, the ID and rule are still the same, but the blob's address and contents are not. Only
someone holding the declaring key can make one, and for today's test key that is everyone.

So the tools keep both facts and do not merge them. `typeDeclarations` in the deployment manifest has:

- `planned`: the input file's digest, and whether it is the release's set or another. It is null when the deployment
  signed its own Types.
- `installed`: for each Type, what the chain holds: the declaring key, the bound rule and its code hash, the blob's
  address and code hash, the signature, and whether the blob is the planned one. One more field, `callTxHash`, is not
  read from the chain's Types: it is this deployment's own registration call, from its journal, or null when the
  journal has none.

**A successful call is not proof of who installed a Type** (issue #39). The registry answers a repeated registration
with success and changes nothing. So when two operators submit the same one, both calls succeed and only the first
installs. `callTxHash` is therefore named and described as a call, and `verify` says it did not check who installed
anything. The proof would be the registry's `TypeRegistered` event for that ID and blob, in the transaction that
emitted it. The tools do not look for it: checking what is installed needs no history.

`verify` looks each expected ID up by itself, at one pinned block. It reads the installed blob and checks that its
address follows from its code, that its descriptor is the intended one, that its signature is valid for the ID
recomputed from the installed parts, and that the key, bound rule and references are right. Another valid signature
is reported as a note. Anything else is a failure. Other people's Types in the catalog are not a failure.

The closed fixture stays strict. Nobody else writes there, so its catalog must hold exactly the thirteen planned Types
with the planned blobs.

### A useful side effect

A dry run without a key used to be incomplete, because the Type signatures were placeholders. With the file it is
exact: every address and every call match the plan built with the key, on both targets. That says nothing about whether
the sender has the right to activate; only the owner's key does.

## Should reuse become the default?

**Recommendation: yes for real networks, but not yet.** Separate IDs are the surprising result, and they arrive
with one printed line. A default that shares them fits a system where the same text should have the same ID everywhere.

Two things should come first:

1. **A key chosen for the purpose.** The release's set is signed by the public test key. In the registry's code, a
   declaring key has no power over these thirteen Types: it is used to check declarations, and to approve custom
   rules, which none of them has. But a signature anyone can make says nothing about who declared the Types.
2. **A decision on which release's Types are the standard ones.** Changing the key or a description changes the IDs.

Until then the default stays as it is, as issue #28 asks, and the printed line makes the difference visible.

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

## How each item in issue #28 is proven

The tests are `tools/test/type-declarations.test.mjs` (offline), `tools/test/type-declarations-chain.test.mjs` (local
chains) and `tools/test/release-shared.test.mjs` (the release join).

| Checklist item | Proof |
|---|---|
| A supported local input with descriptors, references, rule identities and signatures | On both targets the file gives 13 of 13 IDs for a second operator, and the plan is the same with and without a key |
| Verified before installation, with no secret from the original operator | Each refusal runs with a key reader and a network client that fail the test if touched. The chain tests' controllers do not hold the declaring key |
| Two controllers, one record, a shared topic path | Two local chains, Prague and Shanghai: the same text record and `efs/notes` topic, different publication authors, and each chain holds only its own author's binding |
| A changed descriptor, wrong signature or incompatible rule is refused | One test or more for each row of the checks table, including one changed byte in a compiled rule, a swapped signature, the high-`s` twin and `v` of 0 or 1 |
| The default is preserved | The plans for both targets equal the committed files byte for byte without the option |
| The evidence a future operator needs | The file, its digest in the release, the kept copy, the manifest's planned and installed facts, and a section in `tools/RELEASE.md` |

The Prague run also stops before the first registration, lets a stranger register one unrelated Type, one standard
Type with the published signature and one with another valid signature, and then resumes from the kept copy. It is
verified, with the one difference reported. While it resumes, the stranger registers a third one just ahead of the
deployment's own call. That call succeeds without installing, and the deployment gets no credit for it.

## What is left

- **The set is tied to this release's source and rules.** A later release that changes a rule refuses the older file by
  name. How an older Type stays usable after its rule's successor is a separate question under issue #28, to settle
  before anyone relies on one set indefinitely.

## Does this need a joint design?

No. It adds no permanent bytes, IDs, signature formats or authority, and no cost for writers. Choosing the lasting
key and Type set would fix permanent IDs, so that decision stays with James and outside this change.
