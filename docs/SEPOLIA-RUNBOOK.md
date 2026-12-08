# Deploying EFS v2 to Sepolia: the runbook

For James. You run this yourself, with your own key. No agent runs it and no agent sees the key.

What you get at the end: EFS v2 (the core build, for modern Ethereum) on Sepolia as a throwaway preview, with a root
folder and a `docs/` folder of four sample files, checked against the chain, and one file to hand to the SDK and
client sessions.

It takes about 25 minutes, 16 of them waiting for blocks. Each command below is complete: copy it whole.

## Before you start

| You need | Detail |
|---|---|
| Sepolia ETH on the deploying account | The tool will not start with less than **0.84 ETH**. It expects to spend about **0.67 ETH**; the rest is its safety margin and stays in the account. Have 1 ETH. |
| The account's private key | 64 hex digits. It goes in a file that only you can read (step 2). |
| Your Alchemy URL for Sepolia | It looks like `https://eth-sepolia.g.alchemy.com/v2/<your key>`. Alchemy only: see the note below. |
| A terminal on this Mac | Node 24.21.0 and pnpm 12.6.0, which this Mac already has. |

The ETH figures are at a 1 gwei tip, read from Sepolia on 2026-12-07 (its base fee was 0.0006 gwei, so the tip is
nearly the whole price). The dry run in step 4 prints the figure for the day.

Why so much: Sepolia now charges for new storage separately ("state gas"), and 95% of this deployment's gas is that.

If you have less ETH: add `--no-seed` to every command below. That deploys EFS with the root folder but without
the four sample files. It needs 0.71 ETH and spends about 0.56. The sample files can be added later through the
client, a file at a time.

**Alchemy only.** Two public endpoints were tested and do not work for this run:

- publicnode refuses to estimate a transaction above 50 million gas, and one step needs 59 million;
- Tenderly's public gateway refuses the tool's grouped reads (measured on 2026-12-07: the run stops at the start,
  before anything is sent).

The account that deploys becomes the owner of this EFS: it holds the upgrade controller and it signed the thirteen
Type declarations. For a test network any account of yours will do. Do not use an account that holds anything you
would mind losing. The repository's own test key will not work: it is public, and the tool refuses it on a network.

## 1. Get the code

```bash
git clone https://github.com/efs-project/contracts-v2 ~/Code/EFS/contracts-v2-sepolia
```

```bash
cd ~/Code/EFS/contracts-v2-sepolia
```

```bash
git checkout --detach 2a89a4d287f6280a675a49f74fb1ee7622f7a1c8
```

```bash
pnpm install --frozen-lockfile
```

Check that you have the build this runbook was tested with:

```bash
shasum -a 256 release/release.json
```

It must print `f4f742732340240bda8a3ca82218c3bf153c77cab1b34e1822cd016b8dd2851f`. If it prints anything else, stop
and tell the contracts dev.

This is a separate folder from the Humanode one (`contracts-v2-humanode`). Keep them apart: they are two different
builds.

You do not need Foundry. The tool deploys the compiled contracts that are committed in `artifacts/`, and checks each
one against `release/release.json` as it reads it.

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

The Humanode runbook uses the same file. If you deploy there with another account, do this step again with that
account's key before you run it.

## 3. Give the tool your Alchemy URL

The URL contains your Alchemy key, so it goes in a variable, not on a command line. Copy the Sepolia HTTPS URL from
your Alchemy dashboard to the clipboard, then:

```bash
export EFS_DEPLOY_RPC="$(pbpaste)"
```

Check it without showing the key:

```bash
echo "${EFS_DEPLOY_RPC%%/v2/*}"
```

It must print `https://eth-sepolia.g.alchemy.com`.

The variable lasts as long as this terminal window. If you open a new window, do this step again there. The tool
writes only `https://eth-sepolia.g.alchemy.com` into its logs and output files, never the rest of the URL.

## 4. Dry run: look before anything is sent

This reads the chain and sends nothing.

```bash
node tools/efs-deploy.mjs --chain-id 11155111 \
  --realm-salt 0xf398e139bc0f66df82bcda0ed45a70f98661a48d67aed2e03d9f9f2873a2a03a \
  --key-file ~/.config/efs/deploy.key --fee-schedule amsterdam --priority-fee 1000000000 \
  --out deploy-out/sepolia --dry-run
```

Read these lines before going on:

| Line starts with | It should say |
|---|---|
| `efs-deploy: chain 11155111 at https://eth-sepolia.g.alchemy.com` | block gas limit about 200,000,000, tx gas cap 16,777,216 |
| `efs-deploy: factory arachnid 0x4e59…956C` | `= pinned` at the end |
| `efs-deploy: owner and signer 0x…` | **your** account's address, and its balance |
| `efs-deploy: plan 0x…` | 80 steps, and the ledger address and realm id this deployment will have |
| `efs-deploy: fee EIP-1559: base fee …` | `tip 1000000000`, and a `maxFeePerGas` just above 1 gwei |
| `efs-deploy: estimate 670,790,321 gas for 79 of 79 steps` | the expected cost and the balance required, in ETH |
| `efs-deploy: eth_estimateGas cap probe` | `no cap seen` at the end |
| `efs-deploy: eth_call probe` | `the seed publications can be simulated` at the end |
| last line | `efs-deploy: dry run: nothing was sent` |

If you see `NOT ENOUGH FUNDS`, the line says how much is missing. If you see `WOULD STOP`, do not go on: send the
output to the contracts dev.

`--priority-fee 1000000000` is the tip: 1 gwei for each unit of gas. Keep it. A public node suggests a tip of a few
wei, and a transaction offering that may never be taken into a block.

## 5. Send the first transaction only

This is a cheap proof before the rest is paid for. It deploys one contract (about 29.6 million gas, about 0.03 ETH)
and stops. That transaction asks for a gas limit of about 50 million, far above the 16,777,216 that Ethereum allows
for a transaction's own work; Sepolia accepts it because the excess pays for new storage. Seventeen later
transactions need the same, so the tool treats this first one as the proof and stops the run if it fails.

The long flag `--i-understand-this-is-a-live-network` is what allows sending. From here on, transactions are real.

```bash
node tools/efs-deploy.mjs --chain-id 11155111 \
  --realm-salt 0xf398e139bc0f66df82bcda0ed45a70f98661a48d67aed2e03d9f9f2873a2a03a \
  --key-file ~/.config/efs/deploy.key --fee-schedule amsterdam --priority-fee 1000000000 \
  --out deploy-out/sepolia --i-understand-this-is-a-live-network --stop-after G1
```

It should print these four lines, in this order (the gas figures can differ a little). That is success.

```text
efs-deploy: PROOF STEP G1 (LedgerIngress): the first transaction with a gas limit above 16,777,216 …
efs-deploy: G1          LedgerIngress                            ok   29,643,410 gas (limit 50,466,363; …
efs-deploy: proof step G1 mined in block …: this chain takes a gas limit of 50,466,363
efs-deploy: stopped after G1 as asked: 1 transactions, 29,643,410 gas; …
```

## 6. Run the rest

The same command with `--resume` in place of `--stop-after G1`. It sends the other 78 transactions one at a time and
waits for each. Expect about 16 minutes. Leave the terminal open and keep the Mac awake.

```bash
node tools/efs-deploy.mjs --chain-id 11155111 \
  --realm-salt 0xf398e139bc0f66df82bcda0ed45a70f98661a48d67aed2e03d9f9f2873a2a03a \
  --key-file ~/.config/efs/deploy.key --fee-schedule amsterdam --priority-fee 1000000000 \
  --out deploy-out/sepolia --i-understand-this-is-a-live-network --resume
```

Each step prints one line ending in `ok`, its gas, its block and its transaction hash. When all are sent the tool
checks the whole deployment against the chain by itself. A good run ends with these three lines:

```text
efs-deploy verify: OK — every address, runtime, describe() field, executionSet(), manifestHash(), Type id and seed row matches
efs-deploy: 79 transactions, 670,79…,… gas, 0.671… at 1.000… gwei a gas …
efs-deploy: manifest …/deploy-out/sepolia/efs-deployment.json; gas table …/deploy-out/sepolia/gas-table.md
```

The file `deploy-out/sepolia/efs-deployment.json` is written only after every check passed (671 checks). If that
file exists, the deployment is complete and verified.

## 7. Read it back

Run the command of step 6 again, exactly as it is. Everything is already on the chain, so it sends nothing. It
reads the deployment back from the chain and checks it again. It should end with the same `verify: OK` line and
exit without an error. You can run this at any later time as a health check; it costs nothing.

## 8. Hand it over

Tell the PM session that the deployment is done and give it this path:

```text
~/Code/EFS/contracts-v2-sepolia/deploy-out/sepolia/efs-deployment.json
```

That one file is what the SDK and the client read: the chain, every contract address, the realm id, the block the
ledger was created in, the Type ids, the readers and the sample files. Nothing secret is in `deploy-out/`: no key,
and of the RPC only `https://eth-sepolia.g.alchemy.com`. `gas-table.md` beside it says what each step cost.

## If it stops

The run keeps a journal in `deploy-out/sepolia/journal.json`: every transaction is written there before it is sent.
So a stopped run is never started over. **Run the command of step 6 again, with `--resume`.** It finds what is
already on the chain and sends only what is missing; nothing is ever sent twice.

Never delete `deploy-out/sepolia/` and never drop `--resume` after step 5.

| It printed | What it means | What to do |
|---|---|---|
| `--rpc (or the EFS_DEPLOY_RPC variable) is required` | A new terminal window: the variable is gone. | Do step 3 again, then repeat the command. |
| `NODE_UNREACHABLE`, or the terminal closed, or the Mac slept | The connection was lost. Nothing is known about the last transaction yet. | Run step 6 again. |
| Any stop whose message says `rate limit`, `too many requests`, `compute units` or `429` | Alchemy throttled a request. The code in front can be any of those below. | Wait a minute, then run step 6 again. |
| `FUNDS` | The account holds less than the remaining steps need. The line says how much is missing. | Top the account up, run step 6 again. |
| `NOT_MINED` | A transaction was accepted by the node but no block took it within 3 minutes. | Wait a few minutes and run step 6 again: it first looks for that transaction. If it stops the same way again, use the command below this table. |
| `PROOF_STEP` | Sepolia did not take the first large transaction. Nothing else was sent. | Do not retry. Send the output to the contracts dev. |
| `ESTIMATE_CAP`, `CALL_CAP`, `ESTIMATE_PROBE`, `STATE_GAS_UNKNOWN` | The endpoint cannot do what a step needs. Nothing was sent by this command. | Check step 3: it must be the Alchemy URL. If it is, send the output to the contracts dev. |
| `REVERTED`, `GAS_CAP`, `ESTIMATE`, `VERIFY_FAILED`, `FAILURE`, or anything else | A real problem, not a hiccup. | Do not retry. Send the last 30 lines to the contracts dev. What is already deployed stays valid; the run can go on from there once the cause is known. |

A transaction that stays pending (`NOT_MINED` twice for the same step): its fee is below what blocks are paying
now. This sends the same step again at the same place in the queue with a higher fee, so only one of the two can
ever be mined:

```bash
node tools/efs-deploy.mjs --chain-id 11155111 \
  --realm-salt 0xf398e139bc0f66df82bcda0ed45a70f98661a48d67aed2e03d9f9f2873a2a03a \
  --key-file ~/.config/efs/deploy.key --fee-schedule amsterdam --priority-fee 1000000000 \
  --out deploy-out/sepolia --i-understand-this-is-a-live-network --resume --replace
```

## What this run will show for the first time

These could not be tested without sending to Sepolia, and this tool has not sent there yet:

- **Large gas limits on the real chain.** Eighteen of the 79 transactions ask for a gas limit above 16,777,216. The
  largest is the first half of the 20 KB sample file: it uses 59.3 million gas and asks for 76.6 million, in a block
  of about 200 million. The rehearsals ran on a local copy of Sepolia, and that copy does not enforce Sepolia's rule
  for such transactions. Step 5 is the live proof, for 0.03 ETH. With `--no-seed` sixteen such transactions remain;
  the largest uses 34.9 million gas and asks for 56.1 million.
- **Waiting for space.** A transaction that needs a third of a block may wait when Sepolia is busy. The tool waits
  3 minutes for each, then stops with `NOT_MINED`; see the table.
- **Your Alchemy plan's limits over a whole run.** The dry run passed through Alchemy with a shared public key,
  not with yours. The tool sends its requests one at a time, a few for each step. A throttled request in the middle
  of a run stops it; step 6 again continues it.

## What was rehearsed

- The whole plan on a local copy of Sepolia with Sepolia's current prices, with this tool: 79 transactions,
  670,790,177 gas, 671 checks passed.
- This runbook's own sequence there, from a fresh clone at the commit of step 1, with the key in a file and the
  URL in the variable (2026-12-07): the dry run, the first transaction alone, the resume to the end, the read-back
  (which sent nothing).
- Step 4's command against the real Sepolia through Alchemy, with no key and nothing sent (2026-12-07): the chain,
  the factory, the fee and both probes answered as the table in step 4 says. With no key the command takes
  `--owner 0x…` in place of `--key-file`; that is the only difference.

## Notes for the agents

- The realm salt above is `keccak256("efs/sepolia/preview/1")`. With the owner's address and the chain id it fixes
  the realm id and every address. A second, separate EFS on Sepolia needs another salt.
- The release is `release/release.json` at `2a89a4d` (digest `0xf4f74273…851f`): ABIs in `artifacts/`, the gas
  model with its `amsterdam` schedule in `gas/model.json`.
- The deployment document's `chain` says `feeSchedule: "amsterdam"`, and `evidenceGrade` is `network-deployment`.
- The tool takes the fee schedule from the flag; it does not probe how the chain prices a fresh slot. Sepolia
  prices by EIP-8037 (`amsterdam`). The measured reference for this release is `deploy/gas-amsterdam.json`. In every
  transaction the part that is the transaction's own work stays under 16,777,216: at most 7.3 million.
- Tenderly's public gateway answers a grouped request of 40 or more calls with HTTP 429 (`-32005`), and the tool
  reads 58 contract codes in one request at the start, so it fails there with `FAILURE: TypeError: out.map is not a
  function` before anything is sent. A fix (smaller groups, and a clear error) is logged for the next tools batch on
  `main`.
- The tool details are in `tools/RELEASE.md`, "The network deployer".
