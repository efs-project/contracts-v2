# Deploying EFS v2 to Humanode Testnet 5: the runbook

For James. You run this yourself, with your own key. No agent runs it and no agent sees the key.

> **Dec 13 · local candidate only. No go-ahead to deploy.** Use the exact reviewed contracts commit
> and matching SDK and client, not a moving branch. The only deployment documents committed under
> `release/` are local chain 31337 examples. Neither these examples nor Anvil runs numbered 14853 are public deployments.
> The word and path Type IDs changed. Recompute paths, settings and seed targets for the chosen deployment.

What you get at the end: EFS v2 (its `shanghai` target, `artifacts/shanghai/`) on Humanode Testnet 5, with a root
folder and the four sample files bound in it, checked against the chain, and one file to hand to the SDK and client
sessions. The four files show how EFS keeps a file: `readme.txt` inline, `big.bin` in chunks on this chain,
`remote.txt` through a `web3://` link this deployment's own gateway serves, `kite.txt` on Swarm.

**Two things to know before you start.**

- **Time: 45 minutes to an hour, with the terminal left open.** Step 5 alone is 30 to 45 minutes. The tool now
  waits until each transaction's block is final before it sends the next one: about 12 to 18 seconds for each of
  the 78 transactions, 16 to 23 minutes of the run that the earlier releases did not spend.
- **Balance: about 108,859 eHMND for the deployment alone** at the rehearsal fee (about 87,087 spent).
  Without the four samples: 86,230 required, about 68,983 spent. These are alternatives, not two runs.
  Price the client seed and test poll separately on the chosen build. The tool's safety margin stays
  in the account; don't count it as spending. See [the cost map](TESTNET5-COST-MAP.md).

The wait for final has not yet met the real chain: it was rehearsed on local chains, which have none, and against a
test node that reports a finalized block. The optional transfer of step 3 (about 15 HMND) is how you see Humanode's
real timing before step 4 spends about 3,004 HMND.

**Current numbers** are from the Dec 13 local runs in “What was rehearsed” and the table
`deploy/gas-shanghai.json`. The following three dated paragraphs describe older builds.

> **Status (2026-12-09, main `e51cfe9`).** This is one build from main: the chain profile
> `chains/humanode-testnet5.json` (`--chain humanode-testnet5`) supplies the chain id, the target, the fee schedule,
> the fixed base fee, the factory and the 30,000,000 planning cap. Every figure below (the digest, gas, HMND, step
> and check counts) is from the rehearsal of this release on 2026-12-09: steps 3 to 6 on a local chain shaped like
> Testnet 5, from a fresh clone of main. The run was clean. See "What was rehearsed".
>
> **Figures for the release on main `cc2411b` (2026-12-11).** Two releases have landed since that rehearsal (the
> raw-text release and the emoji word rule), and both made the deploy dearer. The numbers you check in steps 1 to 5
> below (the balance, the estimate, the check count) are now this release's: 78 transactions, 121,639,862 gas,
> 86,973 HMND at 715,000 gwei, 735 checks, from the one unbroken run of the whole plan on a local chain shaped like
> Testnet 5 that every regeneration of the release makes (`deploy/gas-shanghai.json`). That is 5,689 HMND more than
> on 2026-12-09: 4,556 from the raw-text release and 1,133 from the emoji word rule, whose contract (step G10.10)
> now carries its context tables and costs 6,512,958 gas. The stop, resume and kill rehearsals of "What was
> rehearsed" were not repeated for this release; their figures there are the 2026-12-09 ones.
>
> **The node guard release (2026-12-12, release digest `7ae85124…1f93`).** The contracts and every gas figure are
> the same as on `cc2411b`: 78 transactions, 121,639,862 gas, 735 checks. The tool changed. It now treats a step as
> done only when its block is final on Humanode (a wait of about 12 to 18 seconds after each transaction), it does
> not believe a node that answers "nothing is there" without proof that the node holds the block, and it has one
> new command, `smoke-send` (step 3, optional). The stop, resume, kill and lost-journal rehearsals were repeated on
> this release; see "What was rehearsed".

It takes 45 minutes to an hour, most of it waiting. Each command below is complete: copy it whole.

## Before you start

| You need | Detail |
|---|---|
| Test HMND on the deploying account | At the rehearsal fee allow **108,859 HMND** with samples. Check the actual dry run before funding; the amount depends on the fee and remaining steps. |
| The account's private key | 64 hex digits. It goes in a file that only you can read (step 2). |
| A terminal on this Mac | Node 24.21.0 and pnpm 12.6.0, which this Mac already has. |

The HMND figures are at Humanode's base fee of 715,000 gwei, read from the chain on 2026-12-06. That fee is set by
Humanode's runtime and changed three times in autumn 2026. The dry run in step 3 prints the figure for the day.

Amounts are in HMND; the tools print bare numbers or eHMND for the same unit.

If you have less HMND: add `--no-seed` to every command below. That deploys EFS with the root folder but without
the four sample files. At the rehearsal fee, round the dry-run balance up to 86,230 HMND.
The 73 transactions cost about 68,983 HMND. The seeded Directory is not the ownerless shared root
place; a browser of the latter will not automatically list Directory entries.

The account that deploys becomes the owner of this EFS: it holds the upgrade controller and it signed the thirteen
Type declarations. For a test network any account of yours will do. Do not use an account that holds anything you
would mind losing.

## 1. Get the code

```bash
git clone https://github.com/efs-project/contracts-v2 ~/Code/EFS/contracts-v2-humanode
```

```bash
cd ~/Code/EFS/contracts-v2-humanode
```

If that folder is already there from an earlier day, skip the clone and bring it up to date instead:

```bash
git pull --ff-only
```

```bash
node --version
```

It must print `v24.21.0`. If it prints anything else, run `fnm use` in this folder and check again: this runbook
was tested with that version.

```bash
pnpm install --frozen-lockfile
```

Check `git rev-parse HEAD` against the approved release commit and `git status --short` for a
clean tree. Stop on any mismatch or missing approval. Check the release file as well:

```bash
shasum -a 256 release/release.json
```

It must print `e43e11f995a0dc8d3851881b7ab55e19372430cfd39b71dd75d0038ba2098e07` and the file name. If it prints
anything else, stop and tell the contracts dev: the contracts changed after this runbook was written.

You do not need Foundry. The tool deploys the compiled contracts of the profile's target that are committed in
`artifacts/shanghai/`, and checks each one against `release/release.json` (`targets.shanghai`) as it reads it. It
refuses any other artifact set (`ARTIFACT_TARGET`).

## 2. Put the key in a file

Copy the private key to the clipboard from your wallet, then:

```bash
mkdir -p ~/.config/efs && chmod 700 ~/.config/efs
```

```bash
pbpaste > ~/.config/efs/deploy.key && chmod 600 ~/.config/efs/deploy.key
```

Then copy something else, so the key is no longer on the clipboard. Never type the key on a command line: it would
stay in your shell history. The tool reads the file, never prints the key, and writes it to no log or output file.
A leading `0x` in the file is fine.

## 3. Dry run: look before anything is sent

This reads the chain and sends nothing.

```bash
node tools/efs-deploy.mjs --rpc https://explorer-rpc-http.testnet5.stages.humanode.io --chain humanode-testnet5 \
  --realm-salt 0x996295eba4b05920e45c2ffa96a63059cfc2103e8ddaec75cb197e0376959bbb \
  --key-file ~/.config/efs/deploy.key \
  --out deploy-out/testnet5 --dry-run
```

Read these lines before going on:

| Line starts with | It should say |
|---|---|
| `efs-deploy: chain 14853 (Humanode Testnet 5, chains/humanode-testnet5.json)` | block gas limit 60,000,000, tx gas cap 30,000,000 (chains/humanode-testnet5.json) |
| `efs-deploy: factory arachnid 0x4e59…956C` | `= pinned` at the end |
| `efs-deploy: owner and signer 0x…` | **your** account's address, and its balance |
| `efs-deploy: plan 0x…` | `79 steps` (F0 is the Arachnid factory, already on the chain and never sent), the ledger address and realm id this deployment will have, and at the end `this run: 78 steps` |
| `efs-deploy: fee fixed base fee …` | the base fee (715,000 gwei on 2026-12-06), tip 0 |
| `efs-deploy: estimate 121,799,763 gas for 78 of 78 steps` | at 715,000 gwei, expected cost 87,086.83 and balance required 108,858.54 HMND; without samples 96,480,142 gas for 73 steps |
| 79 indented rows, `F0` first | one row a step: its address and its expected gas. `F0` shows no gas, because it is never sent. |
| last line | `efs-deploy: dry run: nothing was sent` |

If the last rows name a folder (`docs/` or `humanode/`), your copy of the code is from before the seed ruling of
2026-12-09 (the four files at the root): run `git pull --ff-only` in the folder and start again at step 1's check.

If you see `NOT ENOUGH FUNDS`, the line says how much is missing. If you see `WOULD STOP`, do not go on: send the
output to the contracts dev.

There is no priority fee to choose. Humanode's fee is fixed, so the tool offers exactly the base fee the chain
reports and a tip of 0.

### Optional: one small transfer first

Whether to run this is James's call; the deploy does not need it. It sends ONE transfer of 0 HMND from your account
to itself (21,000 gas, about 15 HMND at 715,000 gwei) through the same code the deployment sends with, waits until
that block is final, and writes a small file. It shows that this tool's kind of transaction is accepted by
Humanode, and how long a transaction takes to be mined and to become final, before step 4 spends about 3,004 HMND.

```bash
node tools/efs-deploy.mjs smoke-send --rpc https://explorer-rpc-http.testnet5.stages.humanode.io --chain humanode-testnet5 \
  --key-file ~/.config/efs/deploy.key --smoke-out deploy-out/smoke-send-14853.json --i-understand-this-is-a-live-network
```

Before it sends it prints the chain id, your account, its balance, the gas, the fee and the cost, and the sentence
`This spends real funds when the chain is a main network`. Without the long flag it prints all of that and stops
with `LIVE_NETWORK`, having sent nothing; `--dry-run` does the same without an error. A good run ends with
`record: …/deploy-out/smoke-send-14853.json`. That file holds no key and no RPC address: the transaction hash, its
block, the gas used, the fee paid, and the seconds from the send to the receipt and from the receipt to final.
Give it to the PM session with the deployment file in step 7.

The same command works on any chain that has a profile in `chains/` with a decided finality rule; nothing in it is
specific to Testnet 5. Every way it can stop says whether a transaction went out.

## 4. Send the first transaction only

This is a cheap proof that your account can send on Testnet 5 before the rest is paid for. It deploys one contract
(about 4.2 million gas, about 3,004 HMND) and stops.

The long flag `--i-understand-this-is-a-live-network` is what allows sending. From here on, transactions are real.

```bash
node tools/efs-deploy.mjs --rpc https://explorer-rpc-http.testnet5.stages.humanode.io --chain humanode-testnet5 \
  --realm-salt 0x996295eba4b05920e45c2ffa96a63059cfc2103e8ddaec75cb197e0376959bbb \
  --key-file ~/.config/efs/deploy.key \
  --out deploy-out/testnet5 --i-understand-this-is-a-live-network --stop-after G1
```

The local run printed `efs-deploy: G1  LedgerIngress  ok  4,201,845 gas …`. Expect a step line, then a line
`efs-deploy: G1  final after … s (finalized block …)`, then `efs-deploy: stopped after G1 as asked`. That is
success.

## 5. Run the rest

The same command with `--resume` in place of `--stop-after G1`. It sends the other 77 transactions one at a time.
After each it waits for the receipt, and then until Humanode calls that block final (about 12 to 18 seconds, read
on 2026-12-11); only then is the step done and the next one sent. Expect 30 to 45 minutes. Leave the terminal open.

```bash
node tools/efs-deploy.mjs --rpc https://explorer-rpc-http.testnet5.stages.humanode.io --chain humanode-testnet5 \
  --realm-salt 0x996295eba4b05920e45c2ffa96a63059cfc2103e8ddaec75cb197e0376959bbb \
  --key-file ~/.config/efs/deploy.key \
  --out deploy-out/testnet5 --i-understand-this-is-a-live-network --resume
```

Each step prints one line ending in `ok`, its gas, its block and its transaction hash, and a second line
`final after … s` when the wait was a second or more. Near the top the tool says which rule it runs by:
`efs-deploy: a step is done by the rule final (the node's finalized block is at or past the receipt's block), from
chains/humanode-testnet5.json; one wait lasts at most 600 s`. When all are sent it waits for the last block to be
final, reads every receipt again (`efs-deploy: 78 receipts read again: each names the block the journal holds …`),
and checks the whole deployment against the chain by itself, at one block. A good run ends with these three lines:

```text
efs-deploy verify: OK — every address, runtime, describe() field, executionSet(), manifestHash(), Type id and seed row matches
efs-deploy: 78 transactions, … gas, … at 715,000 gwei a gas …
efs-deploy: manifest …/deploy-out/testnet5/efs-deployment.json; gas table …/deploy-out/testnet5/gas-table.md
```

Expect 735 checks with samples, 654 without. An existing file alone proves nothing; require a successful
run for this release and a second verified read of the intended deployment.

## 6. Read it back

Only after a successful final step 5, run the same command again. **This is a send-capable resume,
not a read-only command.** An incomplete run can send missing steps. Expect zero new sends. It
reads the deployment back from the chain, checks it again and writes `efs-deployment.json` again. Every address and
id in the file stays the same; only the block it was checked at (`chain.atBlock`) moves, and the base fee if
Humanode changed it. It should end with the same `verify: OK` line and exit without an error.
Stop on a different chain, release, owner, plan, deployment or unexplained send.

## 7. Hand it over

Tell the PM session that the deployment is done and give it this path:

```text
~/Code/EFS/contracts-v2-humanode/deploy-out/testnet5/efs-deployment.json
```

Supply the SHA-256 of that **second** deployment file, the network and contracts commit, verified block,
release digest and verification result. Check the file for private RPC URLs before sharing it; keep the
journal private. `gas-table.md` beside it says what each step cost.

## 8. The one-person-one-vote poll on Testnet 5

The demo's votes are counted on Humanode **mainnet** (the owner's ruling of 2026-12-09), with
[`HUMANODE-MAINNET-POLL-RUNBOOK.md`](HUMANODE-MAINNET-POLL-RUNBOOK.md). Run this section once before that: it is the
same tool on a chain where nothing costs real money, so you see every line before the mainnet run.

This section stands alone. It does not need EFS deployed on Testnet 5 and does not read the EFS release: run it before
or after steps 1 to 7, or without them. It needs only the checkout of step 1 and two contracts that are on Testnet 5
already, Arachnid's deployment proxy and Humanode's BiomapperLog.

It deploys three small contracts for the HumanodeCon poll: a vote counter, the gate that asks Humanode's Biomapper
who is a unique human, and a gate marked TEST for rehearsals. They are not part of EFS and EFS does not depend on
them. They have no owner, so the account that deploys them gets no power over them: any account of yours with about
**1,090 HMND** will do (test HMND: the tool prints it as eHMND). The tool will say it expects to spend about
**870 HMND**: that is Testnet 5's own estimate, 1,216,429 gas. The rehearsal on a local chain used 1,139,479 gas,
about 815 HMND, and what a transaction is charged is gas used, so the spend should be between the two.

The command is in the same checkout (`integrations/poll/`). It reads the chain profile's Biomapper module
(`chains/humanode-testnet5.json` `modules.biomapper`: the BiomapperLog address and its code hash) and refuses a chain
without one. Check that you have the build this section was tested with:

```bash
shasum -a 256 integrations/poll/artifacts/poll-artifacts.json
```

It must print `f4c5baa2a9212947b57cc9397344ef0241ee6ea1da51899d9eaf088a25d8a1f6` and the file name (the poll's
contracts, before the mainnet deployment is recorded in the file). If it differs, stop and tell the contracts dev.

Dry run. It reads the chain and sends nothing:

```bash
node integrations/poll/deploy.mjs --rpc https://explorer-rpc-http.testnet5.stages.humanode.io --chain-id 14853 --key-file ~/.config/efs/deploy.key --fixed-base-fee --out deploy-out/testnet5-poll --dry-run
```

| Line starts with | It should say |
|---|---|
| `poll-deploy: Humanode Testnet 5, chain 14853` | and ends with `(dry run: nothing will be sent)` |
| `poll-deploy: P1  GatedPoll` | `0x9011B7C70D4E433251d37be9Bde23AE90e4C20e8  to deploy` |
| `poll-deploy: P2  TestGate` | `0x1cD163bebB14Fa3BDe75a290A32e15E8b1FF6270  to deploy` |
| `poll-deploy: P3  BiomapperGate` | `0x4741486A36483d4DE6f42cd57F5FD9e712EA90E6  to deploy` |
| `poll-deploy: sender` | your account's address and its balance |
| `poll-deploy: fee:` | `fixed-base-fee, 715,000 gwei expected` (another figure means Humanode changed its fee: the cost line below is then the one to trust) |
| `poll-deploy: cost:` | `3 transaction(s)`, about 1.2 million gas, and what the balance must cover |
| the last line | `poll-deploy: dry run: nothing was sent` |

A line that starts with `poll-deploy: WARNING` says the balance is short, and by how much.

Then send. Same command, with the long flag in place of `--dry-run`:

```bash
node integrations/poll/deploy.mjs --rpc https://explorer-rpc-http.testnet5.stages.humanode.io --chain-id 14853 --key-file ~/.config/efs/deploy.key --fixed-base-fee --out deploy-out/testnet5-poll --i-understand-this-is-a-live-network
```

It prints the same lines, then one line for each contract ending in its gas, its cost, its block and its
transaction hash, then a list of checks. A good run ends with:

```text
poll-deploy: verify: 19 checks passed
poll-deploy: wrote …/deploy-out/testnet5-poll/poll-deployment.json
```

Give that file's path to the PM session. Running the same command again later sends nothing: it finds
the three contracts, checks them again and rewrites the file. There is no journal and no `--resume` here; the
command is safe to repeat as it is.

| It printed | What to do |
|---|---|
| `NOT_MINED`, or the connection dropped | Wait a few minutes and run the same command again. It skips what is deployed. |
| `PENDING` | A transaction of this account is still waiting. Wait, then run the same command again. |
| `INSUFFICIENT_FUNDS` | Top the account up by the amount it names, run the same command again. |
| `FEE_MOVED` | Humanode changed its fee during the run. Run the dry run again and read the new cost. |
| `NO_BIOMAPPER` | The node shows no contract at Biomapper's address. Nothing was sent. Check that `--rpc` and `--chain-id` are as written above, wait a few minutes and run the dry run again. If it says the same, tell the contracts dev. |
| `BAD_BIOMAPPER` | The contract at Biomapper's address is not the one this tool knows. Nothing was sent. Tell the contracts dev: Humanode may have replaced it. |
| `REVERTED`, `WRONG_CODE`, `ESTIMATE`, `VERIFY_FAILED`, or anything else | Do not retry. Send the output to the contracts dev. |

What this deploys, why, and what a vote costs (about 65 HMND for the first vote in a poll) is in
`integrations/poll/README.md`. This section was rehearsed on a local Humanode-shaped chain (deploy, vote, change,
take back, every refusal), and its dry run was run against the real Testnet 5 with no key on 2026-12-08: nothing
was sent, and it estimated 1,216,429 gas, 869.75 HMND.

## If it stops

The run keeps a journal in `deploy-out/testnet5/journal.json`: every transaction is written there before it is sent.
So a stopped run is never started over. **Run the command of step 5 again, with `--resume`.** It finds what is
already on the chain and resumes missing steps. Stop and reconcile if the last transaction's state is unclear.

Never delete `deploy-out/testnet5/` and never drop `--resume` after step 4.

If the folder is lost anyway (a wiped disk, another machine), the deployment is not lost: tell the contracts dev,
wait a few minutes so that nothing is still on its way, then run step 5's command WITHOUT `--resume` and with a new,
empty `--out` folder. The tool reads what is on the chain, sends only what is missing and writes the same
`efs-deployment.json`. Rehearsed twice on 2026-12-12: with everything deployed (it sent nothing and found the
ledger's creation block by itself) and part-way (it sent the other 41).

| It printed | What it means | What to do |
|---|---|---|
| `NODE_UNREACHABLE`, or the terminal closed, or the Mac slept, or you pressed Ctrl-C (which prints nothing) | The run was cut off. Nothing is known about the last transaction yet. | Run step 5 again. |
| `FUNDS` | The account holds less than the remaining steps need. The line says how much is missing. | Top the account up, run step 5 again. |
| `NOT_MINED` | A transaction was accepted by the node but no block took it within 3 minutes. | Wait a few minutes and run step 5 again: it first looks for that transaction. If it stops the same way twice, send the output to the contracts dev. |
| `BASE_FEE_MOVED` | Humanode changed its base fee during the run. | Run step 5 again: it reads the new fee and prints the new cost. Check the balance still covers it. |
| `NOT_FINAL` | A step was mined, but Humanode did not call its block final within 10 minutes. The step is in the journal as mined; nothing was sent after it. | Finality on a test network can stall. Wait, then run step 5 again: it checks the same thing before going on. `--finality-wait SECONDS` waits longer. |
| `NO_FINALITY_TAG` | The node did not answer the question "which block is final". Nothing was sent after the mined step. | Run step 5 again. If it repeats, send the output to the contracts dev: the RPC may have changed. |
| `NODE_BEHIND` | The node answered from a block older than one this run already holds a receipt from, six times in a row. The line names the step and says whether its transaction had gone out. | Wait a few minutes and run step 5 again. Nothing was sent on the stale answer. |
| `NODE_LACKS_BLOCK`, `RECEIPTS_UNREAD` | Every step is on the chain, but the node could not show the block the final checks need. No file was written, nothing was sent. | Run step 5 again. |
| `DROPPED_BY_REORG`, `REORG` | A block this run relied on is no longer part of the chain. On a chain with finality this should not happen to a final block. The journal holds the affected transaction as pending again. | Send the output to the contracts dev, then run step 5 again: the step is judged afresh from the chain and sent again only if the chain does not show it. |
| `TARGET_CODE` | Just before a send, the contract that transaction calls was not on the chain with the planned code. Not sent. | Run step 5 again: what is missing is sent first. If it repeats, send the output to the contracts dev. |
| `REVERTED`, `GAS_CAP`, `ESTIMATE`, `VERIFY_FAILED`, or anything else | A real problem, not a hiccup. | Do not retry. Send the last 30 lines to the contracts dev. What is already deployed stays valid; the run can go on from there once the cause is known. |

### If the terminal dies while it runs

This Mac's window system crashed twice on 2026-12-09. A crash closes every app, the terminal with it, and the run
dies with no message. Nothing is lost: the journal is on disk, and what was sent is on the chain.

1. Open a new terminal and go back to the folder:

   ```bash
   cd ~/Code/EFS/contracts-v2-humanode
   ```

2. Check `node --version` prints `v24.21.0` (if not, `fnm use`).
3. Run step 5's command again, exactly as it is, with `--resume`.

It reads the journal, asks the chain about the transaction that was on its way, and goes on from there. Near the top
it prints one of these lines about that transaction. All of them are normal:

| Line contains | It means |
|---|---|
| `from the earlier run was mined in block …` | It went through before or after the terminal died. It is not sent again. |
| `from the earlier run is still pending on the node; waiting for it` | The node has it and no block took it yet. The tool waits for it. |
| `from the earlier run is unknown to the node (dropped: its nonce … is free)` | It was signed and never reached the node. The step is sent again with the same nonce, so only one of the two can ever go through. |
| `LOCKED: another efs-deploy (pid …) is running` | The first run is still alive, without a window. Nothing was sent by this second one. Wait a few minutes and run step 5 again. |

Until the run has finished: do not delete or edit `deploy-out/testnet5/`, and do not send anything else from this
account (from a wallet or another tool).

## What this run will show for the first time

These could not be tested without sending to Testnet 5, and nobody has sent yet:

- **Large transactions.** Humanode's own limit is 52 million gas per transaction by its runtime's rules, but the
  largest transaction found in Testnet 5's history when it was scanned (2026-12-04) used 5.3 million. Four steps
  are larger: G10.10, the word rule (6.5 million, about 20,500 HMND into the run), G19a (6.1 million, about 40,000
  HMND in), and the two halves of the 20 KB sample file (12.6 and 6.0 million, about 79,200 HMND in). If a large
  step is not taken into a block, the run stops with `NOT_MINED` and everything before it stays valid. With
  `--no-seed` only G10.10 and G19a are above 5.3 million.
  - **Where the 52 million comes from** (read on 2026-12-11 from the public source: `humanode-network/humanode`
    at `aa2c8704`, with its Substrate and Frontier forks at the tag `locked/polkadot-v0.9.43-2025-03-22`). The
    block gas limit is 60,000,000 (`crates/humanode-runtime/src/constants.rs`, `BLOCK_GAS_LIMIT`); normal
    transactions may use 75% of a block of 2 seconds of weight (`crates/humanode-runtime/src/lib.rs`,
    `NORMAL_DISPATCH_RATIO`, `EXPECTED_BLOCK_WEIGHT`, `BlockWeights`); so one unit of gas weighs
    75% × 2,000 ms ÷ 60,000,000 = 25,000 (`WeightPerGas` there; Frontier `primitives/evm/src/lib.rs`,
    `weight_per_gas`). A transaction's weight is 25,000 × its gas **limit**, not what it uses, less the base
    weight of an extrinsic (Frontier `frame/ethereum/src/lib.rs`, the weight of `transact`; `frame/evm/src/lib.rs`,
    `FixedGasWeightMapping`). One normal extrinsic may weigh at most the normal total (1.5 × 10^12) less 10% of the
    block for its start (2 × 10^11) less the same base weight (Substrate `frame/system/src/limits.rs`,
    `with_sensible_defaults` and `build`), and a heavier one is refused (`frame/system/src/extensions/check_weight.rs`,
    `check_extrinsic_weight`). The base weight cancels: (1.5 × 10^12 − 2 × 10^11) ÷ 25,000 = **52,000,000**.
  - **Against the chain.** Testnet 5 ran runtime version 134 that day and the source was at 135, so the deployed
    runtime's own metadata was read (`state_getMetadata`): it declares the largest normal extrinsic as
    1,299,886,362,000 and the normal total as 1.5 × 10^12, as the source gives, and its blocks report a gas limit
    of 60,000,000. The weight of one gas is not a published constant; it follows from those figures.
  - **What to hold against it** is the gas limit the tool sends, which is the estimate with its margin: 16,100,447
    for the first half of the sample file in the rehearsal (31% of the bound). Normal transactions share
    60,000,000 gas of weight a block, so a transaction of that limit waits for a block with room; it is not dropped.
- **A new account sending at all.** Step 4 proves that for 2,991 HMND.
- **Humanode's own runtime.** The rehearsals ran on a local chain set up like Testnet 5 (Shanghai rules, chain id
  14853, the same block size, the same fee at the start). The gas figures are the EVM's and should match closely; a
  limit that only Humanode has can only show on Humanode. The local chain does not hold the fee, so the HMND figures
  here are the measured gas at 715,000 gwei, not HMND that a rehearsal paid.

## What was rehearsed

**2026-12-13, candidate `e43e11f9…8e07`.** Local Anvil 1.8.3, Shanghai 14853, preloaded factory,
60M block, 30M planning cap; no public sends. The full table measured 78 transactions / 121,799,763 gas;
without sample files, 73 / 96,480,142. Both passed initial and repeated verification with zero new sends
on the second pass. Independent local dry runs with those references matched both totals. A second full
run stopped at G1, then G13, then finished (1 + 36 + 41); the final resume sent zero. The fee estimates
apply the initial 715,000 gwei to every gas unit, not Anvil's declining effective base fees. Neither finality
on the real chain nor this candidate's lost-journal or process-kill behaviour was demonstrated by these runs.

On 2026-12-12, on the node guard release (branch head `ba69626`, release digest `7ae85124…1f93`), on local chains
shaped like Testnet 5 (Shanghai rules, chain id 14853, 60,000,000 gas a block, 715,000 gwei). A local chain has no
finality gadget, so these runs used the local rule (done at the first receipt) and did not wait; the wait for final
is covered by the tool's tests against a node that reports a finalized block, and has not yet met the real chain.

- Stop and resume: step 4 (G1, 4,183,075 gas), then step 5 stopped after G13 (36 more transactions), then step 5 to
  the end (the other 41). 78 transactions, 121,639,862 gas, 735 checks passed; the account's nonce was 78. The
  read-back sent nothing and passed the same 735 checks.
- Killed hard four times in one run (`kill -9`), run again after each: before G11.4 was given to the node, after
  the large step G19a was sent, after G21.6 was sent, and just after the first half of `big.bin`. Each time step 5
  went on with no fix by hand. 78 transactions on the chain, the nonce 78, 121,639,862 gas, 735 checks, and the
  read-back sent nothing.
- The journal lost after a complete deployment: the `--out` folder was taken away and the command run with a new
  one, without `--resume`. It sent nothing (the nonce and the block number did not move), passed 735 checks, and
  found the block that created the ledger (block 42, with the same block hash the lost file named) from the chain
  alone. The one thing it cannot recover is that transaction's hash, which the new file leaves empty.
- The journal lost part-way (after G13, 37 transactions): run with a new folder and no `--resume`, it sent the
  other 41 and passed 735 checks; the nonce was 78, so nothing was sent twice.
- The optional transfer of step 3: a dry run sent nothing; the real one used 21,000 gas, paid 15.015 HMND at
  715,000 gwei, and wrote its record.
- Against the real Testnet 5, reads only (2026-12-12): the proof the tool uses for "this address held no code in
  that block" answers on Humanode's node as it does locally.

Not repeated on this release: steps 3 to 6 from a fresh clone, word for word; the independent run by another
agent. The figures below are the earlier releases' and are kept for the comparison.

On 2026-12-09, on main `e51cfe9` (release digest `72fb8869…f64e`), from a fresh clone, on a local chain shaped like
Testnet 5 (Shanghai rules, chain id 14853, 60,000,000 gas a block, 715,000 gwei at the start):

- Step 3, the dry run: 79 steps in the plan, 78 to send, estimate 113,682,719 gas, nothing sent.
- Step 4, the first transaction alone: G1, 4,183,075 gas, then it stopped as asked.
- Step 5, the resume to the end: the other 77 transactions, then the tool's own check, 733 checks passed. The whole
  run: 78 transactions, 113,682,623 gas, 81,283 HMND at 715,000 gwei. The largest is the first half of `big.bin`,
  12,592,215 gas.
- Step 6, the read-back: it sent nothing (the block number and the account's nonce did not move), passed the same
  733 checks and wrote the same file. On the local chain `chain.baseFee` in the file moved, because anvil's base fee
  falls block by block; on Humanode it is fixed.
- Step 3's command against the real Testnet 5, with no key and nothing sent (2026-12-09, block 17,436,797): the
  chain, the factory and the fee answered as the table in step 3 says, with the same estimate, 113,682,719 gas. That
  figure is the tool's reference gas for each step, not Humanode's own estimate: a node cannot estimate a step whose
  contracts do not exist yet. The tool takes Humanode's estimate just before each transaction is sent.
- `--no-seed`, dry run only: 73 transactions, estimate 88,363,869 gas.

Against the rehearsal of 2026-12-08 on the port branch (79 transactions, 115,216,784 gas, 741 checks), this run is
one transaction, 1,534,161 gas (1.3%, about 1,097 HMND) and 8 checks smaller. 67 of the 78 steps cost the same to
the gas. The steps that moved by more than 1%:

| Step | Port branch | Now | Why |
|---|---:|---:|---|
| the sample folder (`G22.folder`) | 1,336,598 | none | The seed ruling of 2026-12-09: no sample folder; the four files are bound at the root. |
| the first sample file (`G22.file`) | 2,084,051 | 1,803,632 | It was `humanode/README.md`, 508 bytes. It is `readme.txt`, 18 bytes. |
| `FilesFinalValidator` (`G12`) | 1,171,761 | 1,231,337 | 275 bytes more code: main has the shared-paths rule (a registered topic is a place for named entries), which the port branch was cut before. |

The 8 checks: 4 fewer on the sample files, with the sample folder gone. The other 4 were the port branch's own checks that the
ledger's lock word is zero when nothing is being saved; main's tool does not have them yet (tools/RELEASE.md, "Owed
after this release"). They were run by hand on this rehearsal's chain and all four hold.

A stopped run, on a second such chain the same day: step 4, then step 5 interrupted part-way (Ctrl-C after G13, 37
transactions sent), then step 5 again. It went on from there, sent the other 41 and passed its checks: 78
transactions and 113,682,623 gas in all, the same as the unbroken run, and nothing was sent twice.

Killed hard, on a third such chain with one block a second (2026-12-10): step 5 was killed with `kill -9` four
times in one run, and run again after each. The four points: a transaction written to the journal and not yet given
to the node (G11.4); waiting for the receipt of the large step G19a; the node had taken the transaction and the tool
had not yet heard so (G21.6); and just after the receipt of the first half of `big.bin`, before the next send. Each
time step 5 went on with no fix by hand. In all: 78 transactions on the chain, none reverted, 113,682,623 gas, 733
checks, and the read-back sent nothing. The node was given 78 transactions, each once.

Earlier, on the port branch (2026-12-08): another agent, given only this runbook and fresh clones, ran it word for
word on such a local chain. That independent run was not repeated on this release.

Not rehearsed on this release: the section "Fixing the core after the deploy" below. Its figures are the port
branch's of 2026-12-08, and the upgrade command is not cleared for a run against a network yet.

## Fixing the core after the deploy

This is not part of the deploy. Use it only when the contracts dev says there is a fix for the ledger or the Type
registry, and names what to swap.

**What it does.** The ledger and the Type registry each sit behind a proxy, so the code behind them can be replaced.
The command creates the new code, then sends one `activate` transaction that switches to it. Nothing that was written
is lost, and no address the SDK or the client uses moves: the ledger, the registry, the index and the readers stay
where they are.

**What it cannot do.** It does not touch the index, the Types, the readers or the gateway. It refuses a fix that
changes how the ledger stores its rows (`LAYOUT_CHANGED`). Those are bigger jobs; ask the contracts dev.

**What it costs** (measured on a local Humanode-shaped chain, 715 HMND per million gas):

| The fix is in | The command creates | Transactions | Gas | HMND |
|---|---|---:|---:|---:|
| nothing (only the next revision) | nothing | 1 | 674,971 | 483 |
| `LedgerCore` (`--swap ledger`) | `LedgerCore` | 2 | 4,036,406 | 2,886 |
| `LedgerIngress` (`--swap ingress`) | `LedgerIngress`, `LedgerControl`, `LedgerCore` | 4 | 12,260,961 | 8,767 |
| all four ledger contracts (`--swap ingress,apply,control,ledger`) | all four | 5 | 13,528,018 | 9,673 |
| `TypeRegistry` (`--swap registry`) | `TypeRegistry` | 2 | 4,125,890 | 2,950 |

A fix in `LedgerIngress` or `LedgerApply` always brings a new `LedgerControl` and a new `LedgerCore`, because each
of those holds the address of the one before it. The command adds them itself and says so.

### A. Get the fix

In the clone you deployed from:

```bash
git pull --ff-only
```

The contracts dev tells you the `--swap` list. In the commands below it is `ledger`; put theirs in its place.

### B. Dry run: look before anything is sent

This reads the chain and sends nothing. It needs no key.

```bash
node tools/efs-upgrade.mjs --rpc https://explorer-rpc-http.testnet5.stages.humanode.io --chain-id 14853 \
  --deployment deploy-out/testnet5/efs-deployment.json --swap ledger --fixed-base-fee --dry-run
```

| Line | It should say |
|---|---|
| `efs-upgrade: ledger 0x…, controller 0x…, owner 0x…` | your ledger's address, and **your** account as the owner |
| `efs-upgrade: revision 2 → 3; swap: LedgerCore` | the next revision, and the contracts the contracts dev named. A line `… is added: …` under it names a contract the command adds itself. |
| one indented row for each new contract, and one for `activate` | the address each will have, and its gas |
| `efs-upgrade: about … gas, …` | the cost, and your balance |
| last line | `efs-upgrade: dry run: nothing was sent` |

If it prints `NOTHING_TO_SWAP`, the fix is not in this clone: the code here is the code already on the chain. Stop
and tell the contracts dev.

On Testnet 5 a row may say `the deployment's reference` where a local chain says `eth_estimateGas`. That is
expected: a node cannot estimate a step that needs a contract which does not exist yet, and then the row shows what
the same contract cost at the deploy. The real estimate is taken just before each transaction is sent.

### C. Send it

The same command with your key, a new output folder and the live-network flag, without `--dry-run`:

```bash
node tools/efs-upgrade.mjs --rpc https://explorer-rpc-http.testnet5.stages.humanode.io --chain-id 14853 \
  --deployment deploy-out/testnet5/efs-deployment.json --swap ledger --fixed-base-fee \
  --key-file ~/.config/efs/deploy.key --out deploy-out/testnet5-r3 --i-understand-this-is-a-live-network
```

It prints one line for each transaction, checks the result against the chain by itself (46 checks, one of them a
test save that is simulated and never sent), and ends with:

```text
efs-upgrade: OK: revision 3, execution set 0x…; 46 checks; … gas, … paid by this journal's transactions
efs-upgrade: the new manifest is …/deploy-out/testnet5-r3/efs-deployment.json. The SDK and the client need it: …
```

The Realm changes only when the `activate` transaction is mined. Until then the new contracts sit unused and
everything works as before.

### D. Hand over the new file, at once

Tell the PM session the upgrade is done and give it the new path:

```text
~/Code/EFS/contracts-v2-humanode/deploy-out/testnet5-r3/efs-deployment.json
```

**Every upgrade gives the Realm a new revision and a new execution set. A save built for the old one is refused.**
So the SDK and the client must take the new file before anyone saves again. Reading what is already there is not
affected on the chain.

The next upgrade starts from this new file (`--deployment deploy-out/testnet5-r3/efs-deployment.json`) and writes to
another new folder (`--out deploy-out/testnet5-r4`). Keep every folder.

### If it stops

Run the same command of step C again. A contract that is already there is not created twice, and a switch that is
already live is only checked.

| It printed | What it means | What to do |
|---|---|---|
| `NODE_UNREACHABLE`, `NOT_MINED`, `PENDING`, or the terminal closed | The run was cut off, or a transaction is still waiting. | Wait a few minutes and run step C again. |
| `BALANCE` | The account holds less than the run needs. The line says how much. | Top the account up, run step C again. |
| `STATE_MISMATCH` | The file given with `--deployment` is not the Realm's current one (an upgrade happened after it was written). | Use the file of the last upgrade. |
| `NOT_IDLE` | A large save or a build is half-way through on the ledger. Nothing was sent. | Wait until it has finished, then run step C again. |
| `WOULD_REVERT`, `TX_REVERTED`, `CODE_MISMATCH`, `FAILED: … checks`, or anything else | A real problem. | Do not retry. Send the output to the contracts dev. A reverted `activate` leaves the Realm unchanged. |

### After an upgrade, the deploy command is finished

`efs-deploy … --resume` describes the Realm as it was deployed. Run after an upgrade it stops with
`G20b revision: the Realm is at revision 3, past this plan's 2`, sends nothing and changes no file. So anything the
deploy command can still add (the sample files after a `--no-seed` run) has to be added before the first upgrade.

### What was rehearsed, and what was not

- 2026-12-08, on a local Humanode-shaped chain holding the whole deployment with its sample files: the five rows of
  the table above, one after another (revisions 3 to 7), each verified, 46 checks each. After each one the root
  folder's record was still read, the counts of records and bindings had not moved, and a simulated save under the
  new execution set was accepted.
- The same command again after each run sent nothing. An old manifest was refused. A run stopped between the new
  contracts and the switch went on from there (in `tools/test/efs-upgrade.test.mjs`, which also sends a real save
  after an upgrade, reads it back, and shows a save built for the old execution set refused).
- No fix exists yet, so the rehearsal swapped in the same code at new addresses (`--salt`). The steps and the gas
  are those of a real fix of the same size; the new code itself is what a real fix adds, and its own tests cover it.
- Not rehearsed: anything on Testnet 5 itself. There is no deployment there yet.
- Not rehearsed: a real Humanode node (the rehearsal chain is a local one with Humanode's fee and rules), and an
  upgrade while people are saving. A save signed before the switch and mined after it is refused, and the person
  saves again with the new file. Pick a quiet moment and tell the people using the site first.

## Notes for the agents

- The realm salt above is `keccak256("efs/humanode-testnet5/preview/1")`. With the owner's address and the chain id
  it fixes the realm id and every address. A second, separate EFS on the same chain needs another salt.
- The release is `release/release.json` (`efs-contracts-release/2`): the shared ids once, and `targets.shanghai` for
  this chain's code hashes and digest; the units in `artifacts/shanghai/`; the gas model's `shanghai/shanghai` profile
  in `gas/model.json`. The 13 Type ids, the ABIs and the errors are the prague target's (the release tool refuses a
  release where they differ).
- The deployment document (`efs-deployment/2`) `chain` says `target: "shanghai"`, `feeSchedule: "shanghai"`,
  `pair: "shanghai/shanghai"`, `txGasCap: 30000000`, `baseFee: { "fixed": "<wei, as the chain reported it>" }`, and `evidenceGrade` is
  `network-deployment`. Sign from the latest block's base fee, not from the manifest's value: the fee moves with
  runtime upgrades.
- After an upgrade (`tools/efs-upgrade.mjs`) the Realm's manifest is the one that run wrote, in its own `--out`.
  It has the same shape. `activation` describes the new revision and execution set; each replaced contract's entry
  under `contracts` has the new address with `step: "upgrade-r<revision>"` and `replaces`; `proxies.*.implementation`
  follows; `upgrades` lists every upgrade so far. `LedgerIngress` may have moved, so read
  `contracts.LedgerIngress.address` (or `describe()`) from the current manifest, never from an older one.
- A local chain of the same shape, for work before the real deployment exists:
  `anvil --hardfork shanghai --chain-id 14853 --base-fee 715000000000000 --gas-limit 60000000 --balance 10000000`,
  then this tool with `--rpc http://127.0.0.1:<port>`, `--chain humanode-testnet5`, `--artifacts artifacts/shanghai`
  and the other flags of step 5 without the long one. The tool details are in `tools/RELEASE.md`, "The network deployer". A local run differs from the
  steps above in three ways:
  - `--balance 10000000`: anvil gives each test account 10,000 by default, below the balance a full run asks for.
  - `--artifacts artifacts/shanghai`: on a local chain with a profile the tool reads the profile target's build
    (`out/shanghai`) unless told, and stops with `ARTIFACTS: … does not exist`, exit 5, without Foundry. On a network
    it reads the committed `artifacts/shanghai/` by itself and refuses any other folder, and any set built for
    another target (`ARTIFACT_TARGET`).
  - `--key-file`: a file that holds one of anvil's public test keys. Never James's key file; an agent does not read
    it.
- anvil cannot hold a fixed base fee: `--base-fee` sets only the first block's, and it falls from there (to about
  41 gwei at block 78 in the rehearsal of 2026-12-09). A local run carries over the gas figures only, not the HMND
  paid.
- `cast call` cannot read Humanode mainnet: its node refuses a `chainId` field inside `eth_call` (`-32602`, unknown
  field `chainId`; the PM's finding of 2026-12-10, not checked on Testnet 5). A raw `eth_call` and viem work. No step
  of this runbook or of the mainnet poll runbook uses `cast`.
- Before a local run of section 8: `node integrations/biomapper/standin/standin.mjs --rpc http://127.0.0.1:<port>`.
  It installs a stand-in BiomapperLog at Humanode's address; without it the poll tool stops with `NO_BIOMAPPER`.
