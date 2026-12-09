# One person, one vote on a folder, with Humanode's Biomapper

**Status (2026-12-08): option (a) was chosen by the PM and is built, on this branch only, in `integrations/poll/`
(Part 3). Nothing is deployed. Parts 1 and 2 are the research and the proposal as they were written.** Written for the
PM after James's ruling of 2026-12-08: Biomapper must work from the single-page client with no central backend, for
"one person one vote folder governance for something like the background and maybe data shown". Testnet 5 only for
now. Nothing was sent to any network for this document.

## Part 1. What Biomapper is, as found

"On chain" means I read it from the chain on 2026-12-08 with `eth_getCode` or `eth_call`
(`integrations/biomapper/research/`, output in `probe-2026-12-08.log`). "Read" means the source says so and I did
not test it.

| Fact | Source | Checked |
|---|---|---|
| Testnet 5 (chain 14853): `Biomapper` `0x82309C161eD219A0f36C5915A4a3e710B1141C7C`, `BiomapperLog` `0x3f2B3E471b207475519989369d5E4F2cAbd0A39F` | [contract addresses](https://docs.biomapper.hmnd.app/contract-addresses/) ([data file](https://github.com/humanode-network/biomapper-docs/blob/master/src/data/stages.ts)) | On chain: code at both (2,148 bytes each, a proxy), and the reads below answer. |
| Humanode mainnet (chain 5234): `Biomapper` `0x45E7F628eFd31774De8299EABC80D73Be3E751B3`, `BiomapperLog` `0x877Bb6c2d22918563c4688e68b62c2F678Cc0BFD` | same | On chain: code at both, reads answer. |
| Bridged copies (`BridgedBiomapper`) on 31 other chains, among them Ethereum `0x8AeF4C03D8CcA88387b9228869FdDEeb40eE5926`, Base `0x31e98F489ad65dF5Ee43CBe06e4f35557Cd0abb2`, and for Testnet 5 the test networks, Sepolia `0x16F2a7AC67B6aC1E57dD5528A24b1fC689902Be2` | same; [bridging](https://docs.biomapper.hmnd.app/bridging/) | On chain: code at those three. The other 28 not checked. A person carries their own mapping across with a transaction; a bridged copy can lag. |
| The question "is this address a unique human" is two reads of `BiomapperLog`: `generationsHead()`, then `generationBiomapping(account, generation)`; 0 means no, otherwise the block it happened in | [`IBiomapperLogRead`](https://github.com/humanode-network/biomapper-sdk/blob/master/core/IBiomapperLogRead.sol), [`BiomapperLogLib.isUniqueInLastGeneration`](https://github.com/humanode-network/biomapper-sdk/blob/master/libraries/BiomapperLogLib.sol) | On chain, both networks: a biomapped account answers its block, an unused address answers 0. About 11,300 gas for a call (from `eth_estimateGas`). |
| A generation is a span of blocks in which one person can map one address. A new generation voids every mapping; people scan again and may pick another address. Old generations stay readable | [generations](https://docs.biomapper.hmnd.app/generations/) | On chain: Testnet 5 has 5 generations (2025-01-29, 2025-04-03, 2025-10-10, 2026-04-07, 2026-10-13), mainnet 10. They change about every six months, so the next would fall around April 2027. I found no published date. |
| The library warns that "unique in the last generation" alone lets one person vote again after a change, from another address. A check must name its generation | `BiomapperLogLib` (above) | Read. |
| `BiomapperLog.listAddressesPerGeneration` lists a generation's accounts | [`IBiomapperLogAddressesPerGenerationEnumerator`](https://github.com/humanode-network/biomapper-sdk/blob/master/core/IBiomapperLogAddressesPerGenerationEnumerator.sol) | On chain: 6 accounts in Testnet 5's current generation, 60 in mainnet's. |
| Getting biomapped: Humanode's app (<https://testnet5.biomapper.hmnd.app/>), a face scan, a signature, then one transaction, `proveUniqueness`, from the person's own wallet | [user flow](https://docs.biomapper.hmnd.app/user-flow/) | On chain: the six Testnet 5 transactions each paid 1.337 eHMND to the contract and about 242,400 gas, which is **173.3 eHMND** at today's fee. The latest was 2026-11-27. The app's page loads. **Not tested: an enrollment today.** That needs a person's face. |
| Test eHMND comes from a Telegram bot | [get eHMND](https://docs.biomapper.hmnd.app/get-ehmnd/testnet/) | Read. **Unknown: how much it gives.** A tester needs about 175 for the biomapping, plus the vote. |
| A browser can do the whole check with RPC reads | | On chain: Testnet 5's public RPC answers browsers from any site (`access-control-allow-origin: *`), serves state a million blocks back, and has Multicall3 at `0xcA11bde05977b3631167028862bE2a173976CA11` for grouped reads. |

Three things follow.

- **The check is decentralized today.** It is two chain reads. No server of ours or Humanode's is asked.
- **The enrollment is not, and cannot be ours.** Only Humanode's service can scan a face and sign the attestation.
  The client can only link to their app and then read the result. That is what "using Biomapper" means for anyone.
- **Biomapper is not tied to Humanode's chain or its older EVM.** The same answer is readable on Ethereum through
  the bridged copy. So a design built on it is not a Humanode-only design.

## Part 2. The proposal

### What both options share

- **A poll is an ordinary EFS file in the folder**, published by whoever curates the folder's default view. It
  names the question, the candidates (the record ids of three image files), the gate that decides who may vote
  (Biomapper's address on this chain) and the generation it counts in. Its record id is the poll's id, so a poll cannot be edited after people have voted: a changed file is a new
  poll.
- **"Is this account a unique human"** is the two reads above, done in the browser.
- **The winner is shown by the client**: the candidate with the most counted votes becomes the folder's background
  in the default view. With no votes, the curator's first candidate shows.
- **A poll counts in one generation.** When Humanode starts a new generation the curator publishes a new poll, and
  the old result stays as it was. Mixing generations would let one person count twice.

### (a) A counter contract that checks Biomapper when the vote is cast

One small contract with no owner and no upgrade. `vote(poll, choice)` asks a gate "may this account vote in this
poll", records one choice per account per poll, and keeps a count per choice. A voter can change their choice. The
gate is a second, tiny contract: for Biomapper it is one call, `generationBiomapping(voter, generation) != 0`.

### (b) Votes as ordinary records, counted by every reader

A vote is a tag the voter puts on the poll file, with the choice as the tag's number. EFS already keeps one such
statement per author and lists the authors (`TopicLookupReader.byName`). The client reads the list, asks Biomapper
about each author, and counts those who were biomapped in the poll's generation. No new contract.

### Compared

| | (a) counter contract | (b) ordinary records |
|---|---|---|
| Gas for a vote | about 60,000 to 90,000 **(estimate, not built)**: about **45 to 65 HMND** | about 820,000 (the tag figures of `TAG-DESIGN.md`, measured on the Prague build; Shanghai prices storage the same): about **590 HMND**; a change of mind about 450,000: **320 HMND** |
| A tester's whole cost on Testnet 5 | about 240 eHMND (175 to biomap, then the vote) | about 765 eHMND |
| Who enforces one person, one vote | the chain: a second or ineligible vote is refused in the wallet | each reader, by arithmetic; an ineligible vote is stored and then not counted |
| Reading the result | one call, whatever the turnout; another contract can read it | work grows with every vote ever cast, counted or not: one call per 64 voters plus the Biomapper reads |
| Junk votes from accounts that are not people | impossible | accepted, and every reader pays to skip them |
| New contract code | about 100 lines and a 20-line gate, with tests and a review | none |
| Needs from James | one more command after his deployment (two small transactions, roughly 400 to 500 eHMND, an estimate) | nothing |
| Needs from the SDK | the Biomapper check; three reads and one plain contract call outside the EFS gas model | the Biomapper check; the tag write and `byName` it already has; the counting rule |
| Needs from the client | poll file, candidates, a "verify with Biomapper" link, vote button, winner as background | the same, plus "your vote is stored but not counted" states |
| Touches the EFS core | no | no |

### Recommendation: (a), with (b) as the fallback

1. **Build (a).** One person, one vote is the claim being demonstrated, so it should be enforced where nobody has
   to trust a reader's arithmetic. It costs a tenth as much per vote at Humanode's fee. The result is one cheap read,
   so opening a folder stays fast, and the on-chain gateway can use it later.
2. **Keep (b) as the fallback for the 15th.** It needs nothing deployed. If the contract is not on Testnet 5 in
   time, the same poll file and the same screen work with tags, at the higher cost per vote. The client should keep
   "where the count comes from" behind one function so the switch is small.
3. **Start tonight on what both need:** the Biomapper check in the SDK, the poll file, and the screen. The local
   stand-in below is enough for that.

### How it stays out of the core

- **Nothing in the kernel, no new Type, no change to the release.** The kernel keeps treating every author alike
  and never learns who is "eligible". The contracts live in a new top-level folder, `integrations/`, outside
  `src/`: they are not in `release/release.json`, so the release digest, the Type ids and the deployment plan do
  not move, and the core's checks do not depend on them.
- **A generic seam, yes, and it belongs on `main`, but only as this outside folder and after the demo.** The seam
  is one interface, `eligible(account, scope) → bool`, and the counter that calls it. Neither knows about Humanode:
  a gate could as well ask a fixed allow list or another proof of personhood. A gate must be per-scope and
  non-transferable (the right to vote cannot pass from one account to another within a scope); a vote counts if the
  account was eligible when it voted, and eligibility is never checked again. That is Ethereum-aligned
  and is not edition work. The Humanode-specific part is the Biomapper gate (and a second gate for the bridged
  copies), which is an integration, not an EVM edition: it sits beside the seam, not in the Shanghai branch's delta.
- **For now everything is on a branch.** `main` is held and the port branch takes only docs until James's run. So
  the work goes on `fable/2026-12-08-biomapper` (based on the port, compiled for Shanghai, which also runs on
  modern Ethereum unchanged). Moving `integrations/` to `main` later is a file move, and a decision for the PM.

### The local stand-in (ready now)

`integrations/biomapper/standin/` puts Humanode's own mock contracts (MIT) at the real Testnet 5 addresses on a
local anvil, so the SDK and the client read the same addresses with the same calls as on the real chain. One
command installs it and marks test accounts as unique humans; another starts a new generation. Tested on a
Humanode-shaped anvil. See its `README.md`.

### What could block the decentralized path

Nothing found blocks it. Open risks, in order:

1. **Made-up test accounts cannot be biomapped.** Each biomapped address needs a different real person's face, and
   one person gets one address per generation. James can biomap one account. So on the real Testnet 5, three
   counted votes need three real people; six accounts are biomapped there today and none is ours. Two ways through,
   and both can be used: real people vote at the event, which is the better demo; and for rehearsal the poll names
   a test gate (Humanode's mock, deployed as an ordinary contract and labelled as a test) in place of the real one.
   The gate being a named part of the poll is what makes that an honest switch and not a hidden one.
2. **Enrollment on Testnet 5 is untested by us.** The last one on chain was 2026-11-27. One person should try it
   before the 15th. If it fails, the demo can only show accounts that are already biomapped, or the stand-in.
3. **Test eHMND per tester.** About 175 to biomap, and the faucet's amount is unknown. James may need to hand
   testers eHMND from his grant.
4. **A generation change before the 15th** would empty the list of unique humans. None is announced, and the
   current one is two months old.
5. **Sending from a new account on Testnet 5 is unproven** until James's first transaction.

## Part 3. What was built

The PM chose (a), the counter with a Biomapper gate, and kept (b), tags, as the fallback. It is in
[`integrations/poll/`](../integrations/poll/README.md): a Foundry project of its own, compiled for Shanghai, outside
`src/` and outside the release. `release/release.json` is unchanged.

**The rule that makes a tally impossible to forge.** There is no registration. A poll's id is

```text
pollId = keccak256(abi.encode(POLL_DOMAIN, bytes32 author, address gate, bytes32 scope, uint16 choices, bytes32 subject))
```

with `author` the principal id of the poll file revision's publisher, `subject` the `keccak256` of the poll file's
bytes, and the other three from the file. Every vote carries the five values; the counter computes the id itself,
asks that gate about that scope, and refuses a choice outside that range. A reader recomputes the id from the poll
file, its bytes and its publisher, and reads only that tally. A vote cast under any other gate, generation, number
of choices, author or file lands under another id that no reader of the real file looks at. The tests
`test_hijack_*` and the hijack step of `integrations/poll/tools/integration.mjs` try each variation.

**Gates.** `BiomapperGate` holds the `BiomapperLog` address as an immutable and has no owner and no upgrade; the
generation is the poll's `scope`, so the rule is fixed in the poll, not in the gate. `TestGate` says TEST in its
`KIND` and `WARNING`, and anyone can make any account eligible in it. A reader calls a gate "verified humans" only
when its chain, address and runtime code hash are on the list it ships; the labels are a courtesy. Addresses and
code hashes are in the README and in `integrations/poll/artifacts/poll-artifacts.json` (`pins`).

**Rules for the reader that the contracts cannot enforce** (found in review, then ruled by the PM on 2026-12-08;
the SDK enforces them, the client shows the SDK's label; the README has the detail). "Verified humans" needs all
of: the chain on the list; the counter pinned by address and code hash, because a poll file can name any contract
as its counter; the gate pinned the same way; the code at `BiomapperLog` being Humanode's own proxy, by its code
hash, so the stand-in at the same address never earns the badge; a node that does not say it is anvil or Hardhat;
and a scope that is a real generation. The TEST gate always shows TEST, beside the result and on the vote button.
Any other gate is a "custom gate": counts, and no claim about who voted. A failed read is unknown, with no badge.

**What "unique humans" rests on.** One account, one vote is the counter's. One person, one account in a generation
is Humanode's: the mock behaves so, the real contract's source is not public, and `BiomapperLog` is a proxy that
its owner can upgrade.

**Choices.** A poll has 1 to 256 choices. A vote outside the range is refused on chain (`ChoiceOutOfRange`).

**What changed from the proposal.**

| Proposal (Part 2) | As built |
|---|---|
| "Its record id is the poll's id" | The poll's id is a hash of five values: the publisher, the gate, the generation, the number of choices and a digest of the file's bytes. The counter enforces the gate, the generation and the number of choices; the publisher and the digest tie the id to one file, and the reader checks those. The counter never reads an EFS record. A changed file is still a new poll |
| "About 60,000 to 90,000 gas for a vote" | Measured: about 91,100 gas (65 HMND) for the first vote in a poll, 74,000 (53 HMND) after that, 57,800 to 62,600 (41 to 45 HMND) for a change, 29,500 (21 HMND) to take a vote back |
| Deployment cost not stated | 1,139,479 gas measured locally (815 HMND); Testnet 5's own estimate is 1,216,429 gas (870 HMND) |

The gas was measured on local anvils, not on Humanode; only the Biomapper read and the deployment estimate come
from Testnet 5 itself. On a chain with the new storage prices (Sepolia today) a first vote would cost several times
more gas.

**The poll file**, as agreed with the SDK session (the SDK owns the format):

```json
{
  "format": "efs-poll/1",
  "question": "…",
  "choices": [ { "label": "…", "target": "<a REVISION record id>" } ],
  "count": { "kind": "counter", "chainId": 14853, "counter": "0x…", "gate": "0x…", "scope": "0x…32 bytes" }
}
```

For the fallback (b) `count` is `{ "kind": "tags", "chainId", "gate", "scope" }` with no counter. Readers refuse
unknown fields in `count`. The file never contains its own id.

**Still open, unchanged from Part 2:** made-up accounts cannot be biomapped (the TEST gate is for them, and shows as
TEST); nobody on the team has enrolled a face on Testnet 5 yet; a voter needs test HMND for the vote and for
`proveUniqueness` (about 173 HMND); a poll counts in the generation it names, so a poll made just before Humanode
starts a new generation keeps counting the old one's humans.

**Mainnet (ruled 2026-12-09).** The demo's votes are counted on Humanode mainnet (chain 5234) by the real Biomapper;
everything else stays on Testnet 5. Arachnid's proxy cannot exist on mainnet; the Safe singleton factory, the same
proxy, is there, so the deploy tool sends the Biomapper gate and the counter through it (two transactions, never the
TEST gate), and both addresses are known before the deployment. A reader pins each contract by address and runtime
code hash together, never by the hash alone. The
detail is in `integrations/poll/README.md`, "Humanode mainnet (5234)".

**For James:** the Testnet 5 deploy command is section 8 of
[`HUMANODE-TESTNET5-RUNBOOK.md`](HUMANODE-TESTNET5-RUNBOOK.md); the mainnet one is
[`HUMANODE-MAINNET-POLL-RUNBOOK.md`](HUMANODE-MAINNET-POLL-RUNBOOK.md).
