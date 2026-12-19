# GatedPoll: one account, one vote, behind a gate

A small counter contract and two gates, for the one-person-one-vote folder poll of the HumanodeCon demo. It is
**outside the EFS release**: nothing here is in `src/`, in `release/release.json` or in `artifacts/`, and the EFS
contracts do not know it exists. It has its own Foundry project, compiled for Shanghai so that the same bytes run on
Humanode and on a modern chain. The design and the research behind it are in
[`docs/BIOMAPPER-VOTE.md`](../../docs/BIOMAPPER-VOTE.md).

| Contract | What it does | Owner, upgrade |
|---|---|---|
| `GatedPoll` | Counts one vote for each account that the poll's gate calls eligible. A vote can be changed or taken back. | None |
| `BiomapperGate` | Eligible means: Humanode's `BiomapperLog` says the account is a unique human in the generation the poll names. | None. The `BiomapperLog` address is an immutable. |
| `TestGate` | **TEST.** Anyone can make any account eligible. For rehearsals and for accounts that cannot be biomapped. | None |

## The rule that ties a poll to its tally

There is no registration. A poll is five values, and its id is their hash:

```text
pollId = keccak256(abi.encode(POLL_DOMAIN, bytes32 author, address gate, bytes32 scope, uint16 choices, bytes32 subject))
POLL_DOMAIN = keccak256("efs.integrations.GatedPoll.poll/1")
            = 0x7394dfd87266b670bbea713d82e39abb635aca47dea9d994711eb0bf57b4f1d5
```

| Value | For an EFS poll file |
|---|---|
| `author` | The 32-byte principal id of the **publisher of the poll file's revision**, taken from the record, never from the file. |
| `gate` | `count.gate` in the poll file. |
| `scope` | `count.scope` in the poll file: for the Biomapper gate, the generation (the block it began in) as 32 bytes. |
| `choices` | The length of the file's `choices` list, 1 to 256. A vote is an index, 0 to `choices − 1`. |
| `subject` | `keccak256` of the exact bytes of the poll file. |

Every `vote` and `retract` carries the five values. The contract computes the id from them itself, asks **that**
gate about **that** scope, and refuses an index that is not below **that** number of choices. So a count stored
under an id can only have been written under exactly the gate, scope and number of choices inside the id.

A reader never takes an id from anyone. It recomputes the id from the poll file's own fields, the file's bytes and
the file's publisher, and reads that tally and no other. Someone who votes "in the same poll" through another gate,
another generation or another number of choices writes to another id, which no reader of the real poll file ever
looks at. There is nothing to register first, so there is nothing to register before the real author does. The
tests named `test_hijack_*` and the hijack step of `tools/integration.mjs` try each of these.

The id has no chain id and no contract address in it. The poll file names both (`count.chainId`, `count.counter`),
and they are part of the file's bytes, so they are inside `subject`.

## Calls

```solidity
struct Poll { bytes32 author; address gate; bytes32 scope; uint16 choices; bytes32 subject; }

function vote(Poll calldata poll, uint16 choice) external returns (bytes32 id);   // vote, or move a vote
function retract(Poll calldata poll) external returns (bytes32 id);               // take a vote back; asks no gate
function tally(Poll calldata poll) external view returns (bytes32 id, uint64[] memory counts, uint256 total);
function choiceOf(bytes32 id, address voter) external view returns (bool voted, uint16 choice);
function pollId(Poll calldata poll) external pure returns (bytes32);
```

| Refusal | Selector | When |
|---|---|---|
| `BadChoices(uint16)` | `0x7f347bd4` | The poll names 0 choices or more than 256. |
| `ChoiceOutOfRange(uint16,uint16)` | `0x37e7a261` | The vote is not an index below the poll's number of choices. |
| `NotEligible(address,address,bytes32)` | `0xa3f957e3` | The poll's gate does not call the sender eligible in the poll's scope. |
| `SameChoice(uint16)` | `0xa9761d33` | The sender already votes for this choice. |
| `NoVote()` | `0x358f80a2` | `retract` from an account with no vote in the poll. |

`Voted` repeats the poll's five values, so the id can be recomputed from the log alone. The ABIs, every selector and
event topic, the bytecode and the id vectors are in [`artifacts/poll-artifacts.json`](artifacts/poll-artifacts.json).

## Gates, and what a reader may call "verified humans"

A gate is any contract with `eligible(address account, bytes32 scope) view returns (bool)`. Anyone can write one,
and a poll file can name any address. A gate must be per-scope and non-transferable: within one scope, the right to
vote must not be able to pass from one account to another. A vote counts if the account was eligible when it voted;
eligibility is never checked again. So a reader decides what a gate is by what is on the chain, not by what the
gate says about itself:

| A gate whose chain, address **and** runtime code hash are | The reader shows |
|---|---|
| on the list it ships as Biomapper gates | "verified humans", if the three conditions below also hold |
| the TEST gate's | **TEST**, plainly: these votes are not people |
| anything else | "custom gate", with its address |

"Verified humans" needs all of the following (the PM's ruling of 2026-12-08; the SDK enforces it and the client
shows the SDK's label). They exist because a poll file is written by its author, and the id holds neither the chain
nor the counter:

1. **The chain is on the list.**
2. **The counter is pinned.** The poll file names the counter that holds its tally. A file can name any contract,
   and a contract can answer `tally` with any numbers. The counter's address and runtime code hash must match.
3. **The gate is pinned**: its address and runtime code hash match.
4. **`BiomapperLog` is Humanode's own.** The code at the address the gate asks must have the pinned hash,
   `0x0ab983579708e4fad917e40fe39d1bbb2d46f655090182bf2eff604aeba9642b` on Testnet 5. The local stand-in sits at
   the same address with other code, so it can never earn the badge. This pins the proxy's own code; Humanode can
   still change the implementation behind it (the one seen when the list was made is recorded beside the pin).
5. **The node is not a development node.** A local chain can be given chain id 14853, and these contracts then
   land at the same addresses with the same code. A node that answers `web3_clientVersion` as anvil or Hardhat is
   a rehearsal, whatever its chain id.
6. **The scope is a real generation** of that `BiomapperLog`. The gate answers for any generation the poll names,
   ended ones included.

If any of those reads fails, the result is unknown and carries no badge.

The list is `pins` in `artifacts/poll-artifacts.json`.

A reader identifies a contract by its chain, its **address and** its runtime code hash, together. A pin by code hash
alone is refused: creation code can write storage before it returns the same runtime, so a contract with the pinned
hash at another address can start with counts already in it. A pin says where a contract is or will be: it is
deployed only where a reader finds the pinned runtime code hash at that address on that chain, never because the file
lists it.

`KIND()` (`"efs.gate.biomapper/1"`, `"efs.gate.TEST/1"`) and the TEST gate's `WARNING()` are a courtesy for people
reading the chain. A hostile gate can return the same strings; it cannot have the same address and code hash.

The contracts are deployed through Arachnid's proxy with the salt `keccak256("efs.integrations.poll/1")`, so their
addresses follow from their bytes:

| Contract | Address | Runtime code hash |
|---|---|---|
| `GatedPoll` (any chain) | `0x9011B7C70D4E433251d37be9Bde23AE90e4C20e8` | `0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9` |
| `TestGate` (any chain) | `0x1cD163bebB14Fa3BDe75a290A32e15E8b1FF6270` | `0x1c475f5b5cc4f29425cfc9b9a9d32ea9641abde1e5f3f9dc60df002b2e56395f` |
| `BiomapperGate`, Humanode Testnet 5 (14853), `BiomapperLog` `0x3f2B3E471b207475519989369d5E4F2cAbd0A39F` | `0x4741486A36483d4DE6f42cd57F5FD9e712EA90E6` | `0xf97cb0177c5ed7c14b236eab632f27f0389d01f138ea6aef00fe8e58f5997b0c` |

This repository holds no recorded deployment of them yet: `poll-deployment.json` is written by the owner's run, with
the same values read back from the chain, and has not been committed.

### Humanode mainnet (5234): where the demo's votes are counted

The owner ruled on 2026-12-09 that the demo's votes are counted on Humanode mainnet, by the real Biomapper
(`BiomapperLog` `0x877Bb6c2d22918563c4688e68b62c2F678Cc0BFD`), while EFS stays on Testnet 5. Arachnid's proxy is
not on mainnet and cannot be (its presigned transaction offers 100 gwei a gas; the fee there is 715,000 gwei). The
Safe singleton factory is there, at `0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7`, with exactly the proxy's 69-byte
runtime (code hash `0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989`, read at block 21,041,034).
`deploy.mjs` sends two transactions to it, with the same salt:

| Step | Contract | Predicted address | Runtime code hash |
|---|---|---|---|
| `P3` | `BiomapperGate`, with mainnet's `BiomapperLog` | `0xb16A3a4a25B9E120239648F54633b7DbDb452154` | `0x33e4ce92e5f1c5bcb5b5c3529ebefaa1d1309e98acb9111305a42bab06e9734b` |
| `P1` | `GatedPoll` | `0xA2e2791F822607072ee58CA8F4B1Acb88dAc9de8` | `0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9` |

Each address is known before the deployment because it is CREATE2 of the factory's address, the salt and the
contract's published creation code (with the constructor argument): it proves where the contract will be and which
bytes created it, but not that it is there; that is only proved by finding its runtime code hash at that address.
The init code hashes are in `safeFactory.byChain["5234"]` (`initcodeHash`).

The factory is open to anyone. Anyone can create these same two contracts at these same addresses before the owner
does; that changes nothing (the same code, and no constructor state but the gate's `BiomapperLog` address), and the
tool then skips them. Anyone can also create the TEST gate through it: `deploy.mjs` never does (it refuses it by name
and by its bytes), and a reader gives the TEST gate its "test" label wherever it is. Sending on 5234 needs
`--i-understand-this-spends-real-money` as well as the live-network flag, on a rehearsal too. 5234 is a real-money
chain by a constant in `deploy.mjs`, not by the artifact file (which must agree), and a rehearsal of it signs only
with a public development key.

The most a run on 5234 can spend is fixed before it sends: it pays exactly the fee given with `--fixed-base-fee WEI`
(no tip, never a legacy transaction; a chain asking more is refused, `FEE_MOVED`), with the gas limits committed in
`gas.json` (`mainnetSafeFactory`: 304,025 and 847,089, the rehearsal's estimates × 1.25; a node estimating more is
refused, `GAS_ABOVE_LIMIT`). It prints `the most this run can spend is 823.04651 HMND` and refuses a balance below it.
Each transaction is written to `poll-sent.json` in `--out` before it is handed to the node (its hash is known once it
is signed), and the node's answer is then written into the same entry. A
written file records a transaction only when this chain confirms it (status 1, sent to the factory, its input the
salt and init code of that step); a contract another account created is recorded with `transaction: null`. If
another account's creation lands first and this run's transaction reverts, the tool finds the pinned code at the
address, says the fee was spent, and goes on.

The proof of each contract is state anyone can read with `eth_getCode` and arithmetic: the factory keeps and reads
no state, so its code hash alone proves what it does; each contract's address is CREATE2(factory, salt, its
published creation code with the real constructor argument); each runtime code hash matches. `--verify-only` checks
all of that (each address and init code hash against the values committed in the artifact file, worked out again
from the file's creation code and salt), plus what the constructor set (the gate's `BIOMAPPER_LOG`) and the counter's fixed values. The
transaction hashes are recorded as information, not as the proof.

The "verified humans" claim rests on Humanode's own contract and on whoever administers it: `BiomapperLog` is an
upgradeable proxy, the pin is of the proxy's code, and the implementation address and code hash the tool saw are
recorded beside the pin as information, so that a change can be noticed.

As committed, the artifact file still has these addresses in `pins` and in `safeFactory.byChain["5234"]` with
`predicted: true` and `transaction: null`: the confirmed file from the owner's mainnet run has not been committed yet
([issue 59](https://github.com/efs-project/contracts-v2/issues/59)). After the owner's run the tool writes the same
file with the confirmed transactions and `predicted: false` to `--out`. The owner's part ends at `--verify-only`: he hands the folder to the PM and copies or
commits nothing. The contracts dev checks the chain again, checks that `--digest <that file>` gives the build digest,
copies it over `artifacts/poll-artifacts.json` and commits it. No address can change. `tools/build-artifacts.mjs` keeps a recorded deployment, and refuses one marked
as a rehearsal's.

The steps for the owner are in [`docs/HUMANODE-MAINNET-POLL-RUNBOOK.md`](../../docs/HUMANODE-MAINNET-POLL-RUNBOOK.md).

One person, one vote rests on two things. The counter gives one vote to an account in a poll. Biomapper gives one
account to a person in a generation, and a poll names one generation, so a person who biomaps again in a later
generation gets no second vote in a poll of the earlier one (`test_generationChange_onePersonNeverCountsTwiceInOnePoll`).
The second half is Humanode's guarantee, not ours. Stated plainly, the count is of unique humans only as far as
these hold on the real chain; none of them is something this code can check:

- Biomapper lets one person hold one account in a generation, with no way to move it inside that generation.
  Humanode's mock behaves so (it is what the tests run against), and the real contract's source is not public.
- One person gets one biotoken from Humanode's face check.
- `BiomapperLog` is a proxy. Whoever can upgrade it can change what `generationBiomapping` answers. The gate being
  immutable does not cover the contract it asks.
- A generation that has ended still answers for the accounts that were in it. That is what lets an old poll keep
  its voters, and it is why a reader should say when a poll counts in a generation that is no longer current.

Eligibility is asked when a vote is cast or moved. `retract` asks no gate: a counted vote can always be withdrawn.

## What a hostile gate can do

It can lie about who is eligible, which only affects polls that name it. It cannot touch another poll: the gate is
called with `STATICCALL`, so it cannot write, cannot call back into `vote`, and a poll that names it has an id of
its own. A gate that tries to write, or that loops, makes the vote revert and uses up the gas the voter gave the
transaction. A wallet's simulation shows that revert before anything is sent.

Two things a reader must not conclude:

- **From an error, who refused.** A gate's revert data comes back to the voter unchanged, and a gate can revert with
  the counter's own error words (`NotEligible`, `BadChoices`, ...). An error says the vote did not count; only the
  counter's state (`choiceOf`, `tally`) says what did.
- **From a gate's answer, more than its first word.** The counter decodes the first 32 bytes of the answer as a `bool`
  (a word other than 0 or 1 makes the vote revert) and ignores the rest: extra bytes carry nothing, and a reader
  must not read meaning into them.

## Gas

Measured by `tools/integration.mjs` with these bytes on two local anvils: one with Shanghai rules and chain id
14853, one with anvil's default hardfork. The figures were the same on both. HMND is gas × 715,000 gwei, Humanode's
fixed fee. The real `BiomapperLog` is a proxy and its read costs about 8,000 gas more than the local stand-in's
(that one figure was read from Testnet 5 itself), so the last two columns add that. The whole table is in
[`gas.json`](gas.json).

What these figures are not: both nodes are anvil's EVM, not Humanode's runtime, and nothing has been sent to
Humanode. Anvil's default hardfork is before the repricing of new storage (EIP-8037), so this says nothing about a
chain that has it, such as Sepolia today, where a first vote would cost several times more gas.

| Step | Gas (stand-in) | Gas through the real gate, about | HMND, about |
|---|---|---|---|
| Deploy `GatedPoll` | 668,652 | | 478 |
| Deploy `BiomapperGate` | 240,545 | | 172 |
| Deploy `TestGate` | 230,282 | | 165 |
| Vote, the first in the poll | 83,026 | 91,100 | 65 |
| Vote, for a choice that already has votes | 65,926 | 74,000 | 53 |
| Change of vote | 49,742 to 54,542 | 57,800 to 62,600 | 41 to 45 |
| Take a vote back | 29,541 | (asks no gate) | 21 |

Counts are packed four to a storage word, so the first vote for any of choices 0 to 3 pays for a new word and the
next three choices do not. A vote as an EFS tag costs about 590 HMND by comparison.

## Poll file

Agreed with the SDK session; the SDK owns the format. For reference:

```json
{
  "format": "efs-poll/1",
  "question": "Which background?",
  "choices": [ { "label": "Dawn", "target": "<a REVISION record id>" } ],
  "count": { "kind": "counter", "chainId": 14853, "counter": "0x9011…20e8", "gate": "0x4741…90E6", "scope": "0x…32 bytes" }
}
```

The file never contains its own `pollId` or `subject`. Readers refuse unknown fields in `count`.

## Reading a decision poll from Solidity

[PollEffect](src/PollEffect.sol) is an internal, read-only library for **efs-poll/2**. It changes neither
the counter nor /1. A consumer first selects an immutable revision R from the winning decided-by
PROPERTY position under its own policy. Do not substitute a file HEAD, the binder, or an RPC caller.

- **Trusted inputs:** the selected R, the expected effect and count configuration, and a `Context` with
  the ledger, its compatible LedgerReads facet and the four Files Type ids (root, child, content, bytes).
  Pin these in the consuming contract from a verified deployment for that chain and Realm. Reconcile
  the Realm, addresses and code identities with the chain, and the exact descriptors and registered Type
  ids with that deployment's plan. The declaration key is part of the descriptors: a different owner
  can change the ids even for the same rules. The vector fixture's ids are **not universal**.
  Never forward those inputs unchecked from a caller. Independently approve the gate and generation;
  this library does not certify a human electorate.
- **Untrusted witness:** `Proof` supplies the file subject, parent (zero for root), payload (up to
  64 KiB, subject also to the Realm's smaller record limits), media and ordered values (2–256).
  Use empty media for inline. Form 1 reconstructs only a plaintext, single local chunk and descriptor.
  Span, remote, encrypted and external descriptors cannot match. `project` verifies R and the exact
  99-byte commitment prefix, checks the Realm, extracts the first publisher, and checks every record,
  created subject or nonzero padded address. It returns the original counter tuple, not a tally.
- **Result:** `read` additionally requires the published counter runtime and checks the response id,
  length and sum. Most votes wins; the earliest tied choice wins, including index zero with no votes.
  Another count chain, a tags count or an unreadable tally is **not** a zero tally and must not
  trigger a default. A vote already counted is not retested for eligibility.

The projection authenticates the committed words, **not canonical JSON**. Changed payload bytes cannot
prove the same R. A *new* R with inconsistent display fields under a valid prefix can prove those words
for a different poll id, even though the SDK refuses that file. A record word alone cannot distinguish
text, revision and other record subtypes. Do not auto-apply untrusted results: validate the ballot,
subtypes, allowed effect and authority separately.

[Shared vectors](vectors/poll-effect.json): exact SDK blob `f4ece76e853b835e6bbf171b57b9b013d47ffe88`
at `d10be27`, SHA-256 pinned by the poll suite. Run `FOUNDRY_PROFILE=ci forge test --match-contract
PollEffectPublisherTest -vv` from the repository root for the separate real-kernel measurement.
On Prague with Foundry 1.8.3, cooling the ledger and reader: 131,399 gas for the projection frame
(synthetic 1 KiB inline payload, two record values, excluding tally and transaction gas). The publisher
helper alone used 110,908 gas; a separate breakdown measured 12,858 for recordHeader, 25,989 for
admission and 71,496 for evidence before helper checks. These are local measurements, not network quotes.

## Working on it

```bash
cd integrations/poll && forge test
```

```bash
node integrations/poll/tools/build-artifacts.mjs
```

```bash
node --test "integrations/poll/test/*.test.mjs"
```

```bash
node integrations/poll/tools/integration.mjs
```

```bash
node integrations/poll/tools/two-chains.mjs start --testnet5-port 8751 --mainnet-port 8752 --biomap 0xYourTestAccount
```

```bash
node integrations/poll/tools/two-chains.mjs stop --testnet5-port 8751 --mainnet-port 8752
```

The first needs Foundry and the repository's `dependencies/` (`forge soldeer install` at the root). The second
rewrites `artifacts/poll-artifacts.json` from that build (`--check` compares instead). The third runs the deploy
command against fake nodes (Testnet 5's route and mainnet's Safe factory), checks the documents' figures and tests
an interrupted deployment on a temporary local Anvil (needs `perl` and a free loopback port in 18960–18979).
The forge suite also runs every test against contracts deployed from the committed creation code
(`test/Published.t.sol`), and the review's tests (`test/Review.t.sol`).

The fourth starts two local anvils, installs the Biomapper stand-in
([`../biomapper/standin`](../biomapper/standin/README.md)), deploys with `deploy.mjs`, votes, tries every refusal and
the hijack, and prints the gas table (`--write` replaces `gas.json`); then it rehearses Humanode mainnet on a third
anvil dressed as 5234 (refusals, a resume into another chain's folder after another account created the gate, a
resume after the gate, a vote) and runs the two-chain command above from start to stop (`--ports` names the five
local ports it may use; each must be free, and the tool talks only to its own child answering as anvil).

The two-chain command is for tools and node tests (the SDK's node tests and this module's own): it leaves two local
chains running on the ports you name,
one dressed as Testnet 5 (14853, where EFS lives) and one as mainnet (5234, where votes are counted: no proxy at
Arachnid's address and the proxy's runtime at the Safe factory's, as there). Each has the Biomapper stand-in at its own chain's addresses, the accounts given to
`--biomap` biomapped, and the poll contracts deployed by `deploy.mjs` as on the real chain (unless `--no-poll`). It
prints the RPC URLs and addresses and writes them to `chains.json` in its directory (`--dir`, by default a folder
named after the two ports in the system's temporary directory). `stop` stops those two anvils and nothing else; they
also stop by themselves after `--lifetime` seconds (four hours by default). Both chains answer as anvil, so a reader
gives them no "verified humans" badge.

A local chain dressed as 5234 is for tools and node tests only, never for a browser app that can reach a real
wallet: a wallet asked for chain 5234 switches to the real Humanode mainnet and sends there for real HMND. The
command prints that sentence when it starts. A rehearsal in a browser uses a chain id that no real network has.

`deploy.mjs` sends only to a chain whose profile (`chains/<name>.json`) is a real network with a
`modules.biomapper` block (`log`, the BiomapperLog address, and `logRuntimeHash`, its proxy's runtime code hash) and
for which `artifacts/poll-artifacts.json` has a Biomapper gate built; any other chain is refused before anything is
fetched. Today that is Humanode Testnet 5 and Humanode mainnet. A rehearsal uses `chains/local.json`'s `log` address,
or, on a chain dressed as mainnet (chain id 5234), mainnet's.

Use the same `--out` folder for a resume and only one writer at a time. Keep `poll-sent.json`: the tool records the
signed hash before sending, then the receipt and its finality. A malformed or changing journal stops the run
(`BAD_JOURNAL`); preserve the folder and reconcile it with the chain. Do not delete it to bypass a stop.
Empty code where the journal records a completed deployment is a conflict (`WRONG_CODE`), not permission to
deploy again. Use a fresh folder for a new local rehearsal if you reset the chain.
On a sending restart, a pending or legacy entry needs a receipt before another step can be sent. If only the
transaction is visible, the tool waits up to `--receipt-timeout` for the receipt. If the hash is unknown or its
receipt remains unavailable (`RECEIPTS_UNREAD`), keep the folder and check that hash against a synchronized node.
An advanced nonce does not prove this transaction was final, and the journal does not pin a sender. If the
transaction never landed, reconcile the signed attempt with the operator before deciding how to proceed.
Head reads reject a node behind a known receipt. Verification uses one block with the factory code as a witness;
the tool writes `poll-deployment.json` only after checking receipts and that block against the chain.

On `NOT_FINAL`, retry the same command later or extend `--finality-wait SECONDS` (per wait). A rehearsal uses
local depth zero. On `NODE_BEHIND`, `NODE_LACKS_BLOCK`, `NO_FINALITY_TAG` or `RECEIPTS_UNREAD`, retry on a
single node of the same chain that serves the required blocks and tags. On `REORG` or `DROPPED_BY_REORG`,
recheck the journal and retry against the settled chain. A stop can follow a paid transaction. On `TARGET_CODE`,
check the factory and chain before retrying. See [the node guard](../../docs/design/node-guard.md).

Deploying to Humanode Testnet 5 is James's to run: the steps are in
[`docs/HUMANODE-TESTNET5-RUNBOOK.md`](../../docs/HUMANODE-TESTNET5-RUNBOOK.md), section 8. Deploying to Humanode
mainnet is his too: [`docs/HUMANODE-MAINNET-POLL-RUNBOOK.md`](../../docs/HUMANODE-MAINNET-POLL-RUNBOOK.md).
