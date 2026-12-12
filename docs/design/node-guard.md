# The node guard

How `tools/efs-deploy.mjs` and `tools/efs-fixture.mjs` keep a node's silent empty answer from being taken for
"nothing is there", and how a deployment step comes to be called done. Code: `rpcClient`, `pinGuard`, `headGuard`,
`verifyChain` (`tools/efs-fixture.mjs`); `creationBlock`, `readAgain`, `untilFinal`, `targetFault`, `deploy`,
`smokeSend` (`tools/efs-deploy.mjs`). Tests: `tools/test/node-guard.test.mjs` (a fake node), `efs-deploy.test.mjs`,
`efs-deploy-final.test.mjs` (a real EVM behind a fetch that can lie) and `efs-deploy-smoke.test.mjs`.

## The fault

Some nodes answer a question about a block they do not hold as if the block were empty, and report no error:
`eth_getCode` answers `0x` and `eth_getStorageAt` zero at a block the node cannot resolve or whose state it has
discarded (seen on Humanode's Frontier nodes); `eth_call` there may be answered from the pending state; `eth_getLogs`
skips such a block without saying so. And a public endpoint may stand in front of several nodes, one behind the
others, so two requests in a row can be answered from two heads. A tool that reads "no code here" from such a node
may send a step twice, date a deployment from the wrong block, or pass a check that expects something to be absent.

## The rule

An absence is believed only when the same JSON-RPC batch carries a positive sign that the node holds the block the
question was asked at. No proof rests on the wording of an error: an error is "cannot say", never "not there".
The positive sign is a contract known to hold code at that block: the plan's CREATE2 factory. Its address and the
hash of its runtime code are pinned in `tools/deploy-plan.mjs`, and it was on the chain before any deployment's
first step. A node that shows the factory's code at block `b`, with the pinned hash, holds the state of block `b`.

## The three guards

**1. Before a send (the deployer's head guard, `headGuard`).** Every step is looked for on the chain before it is
sent, and "not there" leads to a transaction. The deployer keeps a mark: the highest block it has itself seen, from
the receipts in its journal when it starts and from every receipt the node shows it afterwards. Every read at the
head (`latest`, `pending`, `finalized`, or no block) travels in one batch behind `eth_blockNumber`. While that head
is below the mark the answer is not used: asked again five times, with a growing pause, then `NODE_BEHIND`, which
names the step and says whether anything was sent for it. The fixture's `up` sets no guard: its anvil is its own.

**2. The block of a step this journal did not send (`creationBlock`).** With no receipt for the genesis call, the
manifest dates it from the chain: the first block in which the ledger proxy holds code. One probe of block `b` is one
batch: the proxy's code at `b`, the factory's code at `b`, and block `b`. It says *present*, *not yet* (the proxy is
empty, the factory's code has the pinned hash, the block has number `b`) or *cannot say*. Block `c` stands only when:

- it is *present* at `c` and *not yet* at `c − 1`;
- one single request confirms the absence at `c − 1`: an `eth_call` of the factory at that block, with creation code
  that succeeds only if the proxy's address has no code and the block's own number is `c − 1`. Nothing is created.
  A gateway can split a batch between two backends; it cannot split one request;
- `eth_getLogs` for block `c` alone returns the proxy's ERC-1967 `Upgraded` event, with `c`'s number and hash. A log
  proves what is in a block, never what is not; this one catches a node that answers the newest state everywhere.

*Present* down to block 0 gives no answer either. Without one the run stops with `MANIFEST` and says which proof failed.

**3. The checks after a deployment (the verifier's pin guard, `pinGuard`).** `verifyChain` reads the head once:
number `N`, hash `H`. Every state read after that is made at block `N`, whatever the caller wrote (any other block
is refused), in one batch with the factory's code at `N`. When that code is missing, has another hash or is an error,
the node did not hold block `N`: asked again five times, then `NODE_LACKS_BLOCK`. No answer from such a batch reaches
a check, so no check that expects zero, empty or "not listed" passes on it. At the end block `N` must still have
hash `H` (`REORG`). The deployer also passes its mark: a head below it is `NODE_BEHIND`.

## What is not pinned, and why

The verifier sends a request without a block number only when `UNPINNED` (`tools/efs-fixture.mjs`) lists it; any
other is refused before it is sent (`UNPINNED_READ`), so a new read cannot go unpinned without a reason on record.

| Request | Why it has no block |
| --- | --- |
| `eth_chainId` | It names the chain. It reads no block's state. |
| `eth_accounts` | It asks which accounts the node holds unlocked: a fact about the node, not the chain. |
| `eth_sendRawTransaction` | The fixture's gas-cap probe offers one transaction that must be refused. Local chains only. |
| the first `eth_getBlockByNumber("latest")` | It is the read that chooses `N`. |

The gateway checks are `eth_call`s, pinned like any other. In the deployer these go as they are: `eth_chainId`,
`web3_clientVersion`, the fee reads (nothing absent is concluded from them), receipts and transactions by hash (they
raise the mark; the nonce decides whether a step may be sent again), and `creationBlock`'s reads at a block number.

## A step is done only when its block is final

A receipt says a transaction is in a block; a reorganisation can still drop the block. Every chain profile
(`chains/*.json`) states its rule in `finality`, with the reason in `notes.finality`, and the loader refuses a
profile that states none. A rehearsal (a loopback anvil or Hardhat node, a fork included) is a local chain whatever
profile it is dressed as: it runs by `chains/local.json`'s rule, and `--finality` can rehearse another there.

| Rule | A mined step is done when | Stated by |
| --- | --- | --- |
| `final` | the node's `finalized` block is at or past the receipt's block | Humanode and Testnet 5, one wait at most 600 s |
| `depth` N | the head is N blocks past it; 0 says the chain does not reorganise: nothing waits, nothing more is read | local: 0 |
| `undecided` | never: a run that would send is refused (`FINALITY_UNDECIDED`); `--dry-run` and a rehearsal are not | Sepolia |

The journal's step states are `pending`, `mined` (a receipt, not yet final), `done` and `failed`. The receipt is read
again in the same batch as the tag, with the chain's block of the receipt's number, and must name the same block.
One that names another block, or is missing *while that block number now has another hash*, was dropped by a
reorganisation; a missing receipt beside the same block is "cannot say" and is asked again. The 600 s: on Testnet 5
`finalized` sat 12 to 18 s behind the head (2026-12-11), so an ordinary delay never ends a run and a longer stall
gets a person; `--finality-wait` sets another bound. Before the manifest, on every chain: one wait for the last
receipt's block (the `finalized` tag for any rule that waits; depth 0 does not read it, and anvil answers it with
its head less 64 blocks), then every receipt of the journal is read again, forty to a batch, and where the rule
waits the block the checks read must be final as well. And just before a transaction is signed, the code at the
address it calls is read at the head and must have the plan's hash (for the two proxies also the implementation
they name and its code): a call to an address with no code is mined and does nothing (`TARGET_CODE`).

## The smoke send

`node tools/efs-deploy.mjs smoke-send --key-file … --rpc URL --chain NAME` sends ONE transfer of 0 from the signer
to itself (21,000 gas) through the code a deployment sends with, so that this path meets a real node before a
deployment does: the options check and the profile, the key rules, the chain id, the fee reader, the nonce read,
signing, the send, the receipt wait, the head guard, and the wait for final by the profile's rule (at depth 0 the
receipt is read again once). It prints the chain id, the sender, its balance, the gas, the fee a gas and the cost
before it sends, and off a rehearsal it sends only with the deployment's long flag: on a main network it spends
real funds. It writes one record (`efs-smoke-send/1`: the hashes, the block, the gas used, the fee paid, the rule,
the block seen, the seconds from send to receipt and from receipt to final) and no journal. It deploys nothing, so
what a profile says of deploying (`deployable`, the factory, the cap) is not asked; an `undecided` rule refuses it.
Its stops (`FUNDS`, `PENDING`, `REFUSED`, `NOT_MINED`, `NOT_FINAL`, `NO_FINALITY_TAG`, `DROPPED_BY_REORG`,
`NODE_BEHIND`, `REVERTED`) each say whether the transaction went out; after none of them is anything sent again.

## What the guard does not prove

- The head guard knows only what this process has seen: a node behind a block the run never saw a receipt from is
  not caught by it. The signer's nonce and the node's refusal of a used nonce still stand in the way of a second send.
- A gateway that splits a batch between backends can pair one backend's witness with another's empty answer. The
  creation block's single-request proof and log close this; the verifier and the head guard do not: use an endpoint
  that is one node. Most verifier reads decode a contract's reply, so a backend without state fails them. The ones
  exposed are the verifier's checks that expect something ABSENT (a zero steward, a zero root, a sample that must
  not be there, the gateway's empty answers and its 404s): for those an empty answer is the passing answer. The
  single-request probe is how they would be closed: one request that answers only from a state that holds the
  witness, as the creation block's does.
- The single-request proof needs `NUMBER` to be the block's own number. Where it is not (Arbitrum reports the L1
  block), a lost journal ends in `MANIFEST`; keep the journal there.
- "Final" is the node's word (`finalized`), or the profile's (a depth): a node on a fork of its own is believed.
- After a reorganisation that leaves the node's head below the dropped block, the stop is `NODE_BEHIND`, not
  `DROPPED_BY_REORG`: a head below a block the run holds a receipt from looks the same whether the node is behind
  or the chain went back. Run again once the head has passed that block; the transaction is then judged by name.

## What a named failure means, and what to do

| Code | It means | Do this |
| --- | --- | --- |
| `NODE_BEHIND` | The node's head was below a block this run holds a receipt from, six times in a row. Its answer was not used. The message names the step and says whether its transaction had gone out. | Run again with `--resume` once the node has caught up, or against another node of the same chain. |
| `NODE_LACKS_BLOCK` | During the checks the node did not show the factory's code at the pinned block. Nothing was verified and no manifest took its final name. | Run again with `--resume` against a node that serves the state of recent blocks, and one node rather than a pool. |
| `REORG` | The block the checks read had another hash afterwards (at their end, or before it was final). | Run again with `--resume`; the checks start over at the new head. |
| `MANIFEST` (block not known) | The journal has no receipt for the genesis call and the node could not prove its block. | Run again with `--resume` against a node that keeps the state and logs of the deployment's blocks. Nothing is sent. |
| `UNPINNED_READ` | A verifier read named another block, or no block and no listed reason: a fault in the tool. | Report it. |
| `NOT_FINAL` | A mined step's block (or the last receipt's, or the checks' block) was not final within the bound. The step is `mined` in the journal; nothing further was sent. | Look at the chain's finality. Run again with `--resume`: it checks the same thing before going on. `--finality-wait` waits longer. |
| `NO_FINALITY_TAG` | The node did not answer the `finalized` tag six times running, on a chain whose rule reads it. Nothing is taken as final. | Run again with `--resume` against a node that answers the tag. |
| `DROPPED_BY_REORG` | A transaction the journal held as mined is no longer in that block. It is `pending` in the journal again; nothing further was sent. | Run again with `--resume`: the step is judged afresh from the chain and sent again only if the chain does not show it. |
| `RECEIPTS_UNREAD` | Before the manifest the node could not confirm every receipt, six times running. No manifest. | Run again with `--resume`, or against another node. Nothing is sent. |
| `TARGET_CODE` | The address a transaction would call does not hold the planned code. It was not sent. | Run again with `--resume`: what is missing is sent again first. If it repeats, the node or the chain is not the one planned. |
| `FINALITY_UNDECIDED` | The chain's profile states no rule yet. Nothing was fetched or sent. | Decide the depth, write it in the profile with its reason, have it reviewed; then deploy. |
