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
and a poll file can name any address. So a reader decides what a gate is by what is on the chain, not by what the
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

`KIND()` (`"efs.gate.biomapper/1"`, `"efs.gate.TEST/1"`) and the TEST gate's `WARNING()` are a courtesy for people
reading the chain. A hostile gate can return the same strings; it cannot have the same address and code hash.

The contracts are deployed through Arachnid's proxy with the salt `keccak256("efs.integrations.poll/1")`, so their
addresses follow from their bytes:

| Contract | Address | Runtime code hash |
|---|---|---|
| `GatedPoll` (any chain) | `0x9011B7C70D4E433251d37be9Bde23AE90e4C20e8` | `0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9` |
| `TestGate` (any chain) | `0x1cD163bebB14Fa3BDe75a290A32e15E8b1FF6270` | `0x1c475f5b5cc4f29425cfc9b9a9d32ea9641abde1e5f3f9dc60df002b2e56395f` |
| `BiomapperGate`, Humanode Testnet 5 (14853), `BiomapperLog` `0x3f2B3E471b207475519989369d5E4F2cAbd0A39F` | `0x4741486A36483d4DE6f42cd57F5FD9e712EA90E6` | `0xf97cb0177c5ed7c14b236eab632f27f0389d01f138ea6aef00fe8e58f5997b0c` |

They are not deployed anywhere yet. After James's run the same values are in `poll-deployment.json`, read back from
the chain.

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

## Working on it

```bash
cd integrations/poll && forge test
```

```bash
node integrations/poll/tools/build-artifacts.mjs
```

```bash
node --test integrations/poll/test/deploy.test.mjs
```

```bash
node integrations/poll/tools/integration.mjs
```

The first needs Foundry and the repository's `dependencies/` (`forge soldeer install` at the root). The second
rewrites `artifacts/poll-artifacts.json` from that build (`--check` compares instead). The third runs the deploy
command against a fake node. The fourth starts two local anvils, installs the Biomapper stand-in
([`../biomapper/standin`](../biomapper/standin/README.md)), deploys with `deploy.mjs`, votes, tries every refusal and
the hijack, and prints the gas table (`--write` replaces `gas.json`).

`deploy.mjs` sends only to a chain whose profile (`chains/<name>.json`) is a real network with a
`modules.biomapper` block (`log`, the BiomapperLog address, and `logRuntimeHash`, its proxy's runtime code hash) and
for which `artifacts/poll-artifacts.json` has a Biomapper gate built; any other chain is refused before anything is
fetched. Today that is Humanode Testnet 5 alone. A rehearsal uses `chains/local.json`'s `log` address.

Deploying to Humanode Testnet 5 is James's to run: the steps are in
[`docs/HUMANODE-TESTNET5-RUNBOOK.md`](../../docs/HUMANODE-TESTNET5-RUNBOOK.md), section 8.
