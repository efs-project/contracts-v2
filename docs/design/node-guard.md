# The node guard

How `tools/efs-deploy.mjs` and `tools/efs-fixture.mjs` keep a node's silent empty answer from being taken for
"nothing is there". The code is in `rpcClient`, `pinGuard`, `headGuard` and `verifyChain` (`tools/efs-fixture.mjs`)
and in `creationBlock` and `deploy` (`tools/efs-deploy.mjs`). The tests are `tools/test/node-guard.test.mjs` (a fake
node) and `tools/test/efs-deploy.test.mjs` (a real EVM).

## The fault

Some nodes answer a question about a block they do not hold as if the block were empty, and report no error:

- `eth_getCode` answers `0x` and `eth_getStorageAt` answers zero at a block the node cannot resolve, or whose state
  it has discarded (seen on Humanode's Frontier nodes);
- `eth_call` at a block the node does not know may be answered from its pending state;
- `eth_getLogs` over a block whose state is gone skips the block without saying so;
- a public endpoint may stand in front of several nodes, one of them behind the others. Two requests in a row can
  be answered from two different heads.

A tool that reads "no code here" from such a node may send a step that is already on the chain, date a deployment
from the wrong block, or pass a check that expects something to be absent.

## The rule

An absence is believed only when the same JSON-RPC batch carries a positive sign that the node holds the block the
question was asked at. No proof rests on the wording of an error: an error is "cannot say", never "not there".

The positive sign is a contract that is known to hold code at that block: the plan's CREATE2 factory. Its address
and the hash of its runtime code are pinned in `tools/deploy-plan.mjs`, and it was on the chain before the first
step of any deployment. A node that shows the factory's code at block `b`, with the pinned hash, holds the state of
block `b`. A node that does not hold it answers `0x` for the factory too.

## The three guards

**1. Before a send (the deployer's head guard, `headGuard`).** Every step is looked for on the chain before it is
sent: a creation's code, the genesis and activation state, a reader's listing, a Type's registration, a seed step's
mark, the ledger nonce of a publication, the signer's nonces and balance, the gas estimate. Each of these is a read
at the head, and "not there" leads to a transaction. The deployer keeps a mark: the highest block number it has
itself seen, taken from the receipts in its journal when it starts and from every receipt (or mined transaction) the
node shows it afterwards. Every read at the head travels in one batch behind `eth_blockNumber`. While that head is
below the mark the answer is not used: the read is asked again five times, with a growing pause, and then the run
stops with `NODE_BEHIND`. The message names the step and says whether anything was sent for it. The fixture's `up`
sets no guard: it talks to the anvil it started itself.

**2. The block of a step this journal did not send (`creationBlock`).** When the journal has no receipt for the
genesis call, the manifest dates it from the chain: the first block in which the ledger proxy holds code. One probe
of block `b` is one batch: the proxy's code at `b`, the factory's code at `b`, and `eth_getBlockByNumber(b)`. It
says *present* (the proxy holds code), *not yet* (the proxy is empty, the factory's code has the pinned hash, and
the block returned has number `b`) or *cannot say* (anything else). Block `c` stands only when all of these hold:

- *present* at `c` and *not yet* at `c − 1`;
- one single request confirms the absence at `c − 1`: an `eth_call` of the factory, at block `c − 1`, with creation
  code that succeeds only if the proxy's address has no code and the block's own number is `c − 1`. The factory
  answers an address only from a state in which it has code itself. Nothing is created. A gateway can split a batch
  between two backends; it cannot split one request;
- `eth_getLogs` for block `c` alone returns the proxy's ERC-1967 `Upgraded` event, with block `c`'s number and hash.
  The proxy's constructor emits it. A log proves what is in a block, never what is not; this one catches a node that
  answers the newest state for every block.

*Present* in every block down to block 0 gives no answer either: there is no block before it to show the absence
in. Without an answer the run stops with `MANIFEST`, and the message says which proof failed.

**3. The checks after a deployment (the verifier's pin guard, `pinGuard`).** `verifyChain` reads the head once:
number `N`, hash `H`. Every state read after that is made at block number `N`, whatever the caller wrote (`latest`
becomes `N`; any other block is refused), and travels in one batch with the factory's code at `N`. When the factory's
code is missing, has another hash, or is an error, the node did not hold block `N`: the batch is asked again, and
after five more tries the verifier stops with `NODE_LACKS_BLOCK`. No answer from such a batch is handed to a check,
so no check that expects zero, empty or "not listed" passes on it. At the end `eth_getBlockByNumber(N)` must still
have hash `H`; another hash is `REORG`. The deployer also passes its mark: a head below it is `NODE_BEHIND`.

## What is not pinned, and why

The verifier sends a request without a block number only when `UNPINNED` (`tools/efs-fixture.mjs`) lists it; any
other is refused with `UNPINNED_READ` before it is sent, so a new read cannot go unpinned without a reason on record.

| Request | Why it has no block |
| --- | --- |
| `eth_chainId` | It names the chain. It reads no block's state. |
| `eth_accounts` | It asks which accounts the node holds unlocked: a fact about the node, not the chain. |
| `eth_sendRawTransaction` | The fixture's gas-cap probe offers one transaction that must be refused. Local chains only; the network deployer never runs it. |
| the first `eth_getBlockByNumber("latest")` | It is the read that chooses `N`. |

The gateway checks are `eth_call`s to the gateway contract, so they are pinned like any other state read. The
verifier makes no HTTP request to a gateway, estimates no gas and reads no logs.

In the deployer, these go as they are: `eth_chainId`, `web3_clientVersion`, `eth_gasPrice`,
`eth_maxPriorityFeePerGas` (no block, and nothing absent is concluded from them), receipts and transactions by hash
(they raise the mark; a missing receipt is waited for, and the nonce decides whether a step may be sent again),
`debug_traceTransaction`, and reads that name a block by number (they are `creationBlock`'s, with their own witness).

## What the guard does not prove

- The head guard knows only what this process has seen. A node that is behind a block the run never saw a receipt
  from is not caught by it; the signer's nonce and the node's own refusal of a used nonce still stand in the way of a
  second send.
- A gateway that splits a batch between backends can pair one backend's witness with another's empty answer. For
  the creation block the single-request proof and the log close this. For the verifier and the head guard it is not
  closed: use an endpoint that is one node. Most of the verifier's reads are contract calls that decode a reply, and
  a contract without state returns nothing to decode, so they fail rather than pass.
- The single-request proof needs the `NUMBER` opcode to be the block's own number. On a chain where it is not
  (Arbitrum reports the L1 block), a lost journal ends in `MANIFEST`; keep the journal there.

## What a named failure means, and what to do

| Code | It means | Do this |
| --- | --- | --- |
| `NODE_BEHIND` | The node's head was below a block this run holds a receipt from, six times in a row. Its answer was not used. The message names the step and says whether its transaction had gone out. | Run again with `--resume` once the node has caught up, or against another node of the same chain. |
| `NODE_LACKS_BLOCK` | During the checks the node did not show the factory's code at the pinned block. Nothing was verified and no manifest took its final name. | Run again with `--resume` against a node that serves the state of recent blocks, and one node rather than a pool. |
| `REORG` | The pinned block had another hash at the end of the checks than at the start. | Run again with `--resume`; the checks start over at the new head. |
| `MANIFEST` (block not known) | The journal has no receipt for the genesis call and the node could not prove its block. The message says which proof failed. | Run again with `--resume` against a node that keeps the state and logs of the deployment's blocks (an archive node if it is old). Nothing is sent. |
| `UNPINNED_READ` | A verifier read named another block, or no block and no listed reason. It is a fault in the tool, not in the node. | Report it. |
