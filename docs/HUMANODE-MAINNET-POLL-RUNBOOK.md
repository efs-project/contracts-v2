# Counting the demo's votes on Humanode mainnet: the runbook

For James. You run this yourself, with your own key. No agent runs it and no agent sees the key.

**This spends real HMND on Humanode mainnet (chain 5234). What it creates stays there for good.**

## What it does

It sends two transactions from your account to Humanode mainnet. Both go to a standard helper contract that is
already there (the Safe singleton factory, `0x914d7Fec6aaC8cd542e72Bca78B30650d45643d7`), which creates them:

| Step | What it creates | Its address |
|---|---|---|
| `P3` | The Biomapper gate. It asks Humanode's Biomapper who is a unique human. | `0xb16A3a4a25B9E120239648F54633b7DbDb452154` |
| `P1` | The vote counter. It counts one vote per account the gate lets in. | `0xA2e2791F822607072ee58CA8F4B1Acb88dAc9de8` |

The addresses are known before you send anything: each follows from the helper's address and the contract's code.
That tells you where each contract will be and which code made it. It does not tell you it is there: step 4 checks
that.

There is no test gate on mainnet. The tool refuses to create one.

Neither contract has an owner. Your account gets no power over them. It only pays.

The "verified humans" badge rests on Humanode's own Biomapper contract and on whoever administers it: Humanode can
change the code behind it. The tool records the version it saw, as information.

EFS itself stays on Testnet 5. This is only the vote counter.

## Before you start

1. **Do the Testnet 5 poll first.** Run section 8 of [`HUMANODE-TESTNET5-RUNBOOK.md`](HUMANODE-TESTNET5-RUNBOOK.md)
   once, as part of your Testnet 5 deploy. It is the same tool. There it costs nothing real, and you see every line.
2. **Use the same checkout** as the Testnet 5 runbook (`~/Code/EFS/contracts-v2-humanode`), brought up to date
   with `git pull --ff-only` and `pnpm install --frozen-lockfile` (its step 1).
3. **Put the mainnet key in its own file**, the same way as step 2 of the Testnet 5 runbook, but named
   `~/.config/efs/mainnet.key`. Use an account that holds HMND you can spend, and nothing else of value.

## What it costs

Humanode's fee is fixed at 715,000 gwei a gas. So one gas costs 0.000715 HMND.

These are the gas figures measured on a local chain set up like mainnet (the rehearsal):

| Step | Gas | HMND (gas × 0.000715) |
|---|---|---|
| `P3` the Biomapper gate | 240,545 | 240,545 × 0.000715 = **171.99** |
| `P1` the vote counter | 668,652 | 668,652 × 0.000715 = **478.09** |
| Total | 909,197 | 909,197 × 0.000715 = **650.08** |

**Hold at least 824 HMND in the account.** The tool refuses to send unless the balance covers every gas limit at the
fee: 304,025 + 847,089 = 1,151,114 gas × 0.000715 = 823.05 HMND (each limit is a quarter above the node's estimate).
What is not spent stays in your account.

The dry run below prints the figures for the day. If Humanode changes its fee, trust the dry run.

## 1. Check the build

```bash
cd ~/Code/EFS/contracts-v2-humanode
```

```bash
node integrations/poll/tools/build-artifacts.mjs --digest
```

It must print `poll build digest f4c5baa2a9212947b57cc9397344ef0241ee6ea1da51899d9eaf088a25d8a1f6`. If it prints
anything else, stop and tell the contracts dev.

```bash
node --test integrations/poll/test/deploy.test.mjs integrations/poll/test/deploy-mainnet.test.mjs integrations/poll/test/docs.test.mjs
```

It must end with `fail 0`. It sends nothing anywhere.

## 2. Dry run: look before anything is sent

This reads the chain and sends nothing.

```bash
node integrations/poll/deploy.mjs --rpc https://explorer-rpc-http.mainnet.stages.humanode.io --chain-id 5234 --key-file ~/.config/efs/mainnet.key --fixed-base-fee --out deploy-out/mainnet-poll --dry-run
```

Read these lines:

| Line starts with | It should say |
|---|---|
| `poll-deploy: Humanode mainnet, chain 5234` | and end with `(dry run: nothing will be sent)` |
| `poll-deploy: through the Safe singleton factory` | `two contracts, the Biomapper gate then the counter` |
| `poll-deploy: P3  BiomapperGate` | `0xb16A3a4a25B9E120239648F54633b7DbDb452154  to deploy (the address the artifact file predicts)` |
| `poll-deploy: P1  GatedPoll` | `0xA2e2791F822607072ee58CA8F4B1Acb88dAc9de8  to deploy (the address the artifact file predicts)` |
| `poll-deploy: sender` | your address and your balance |
| `poll-deploy: fee:` | `fixed-base-fee, 715,000 gwei expected` |
| `poll-deploy: cost:` | `2 transaction(s)`, about 920,000 gas, and what the balance must cover |
| the last line | `poll-deploy: dry run: nothing was sent` |

There must be no line about a `TestGate`. If either address differs from the table, stop and tell the contracts dev.

If a line starts with `poll-deploy: WARNING`, the balance is short, by the amount it says. Top up first.

## 3. Send

The same command, without `--dry-run`, with two more flags:

```bash
node integrations/poll/deploy.mjs --rpc https://explorer-rpc-http.mainnet.stages.humanode.io --chain-id 5234 --key-file ~/.config/efs/mainnet.key --fixed-base-fee --out deploy-out/mainnet-poll --i-understand-this-spends-real-money --i-understand-this-is-a-live-network
```

It prints the same lines as the dry run. Then one line for each transaction, ending in `ok`, its gas, its cost, its
block and its hash. Then a list of checks. A good run ends with:

```text
poll-deploy: verify: 19 checks passed
poll-deploy: wrote …/deploy-out/mainnet-poll/poll-artifacts.json: copy it over integrations/poll/artifacts/poll-artifacts.json and commit it
poll-deploy: wrote …/deploy-out/mainnet-poll/poll-deployment.json
```

## 4. Verify, from the file you will commit

Copy the file the run wrote over the committed one:

```bash
cp deploy-out/mainnet-poll/poll-artifacts.json integrations/poll/artifacts/poll-artifacts.json
```

Then check the chain against it. This needs no key and sends nothing:

```bash
node integrations/poll/deploy.mjs --rpc https://explorer-rpc-http.mainnet.stages.humanode.io --chain-id 5234 --out deploy-out/mainnet-poll --verify-only
```

It must end with `poll-deploy: verify: 19 checks passed`. Every line above it must start with `ok`.

It checks, from the chain alone: the helper's code is the standard one; each contract's address is the one its
published code must have; each contract's code is the published code; the gate asks mainnet's real Biomapper; and
the code at the Biomapper's address is Humanode's. Anyone can repeat these checks.

## 5. Commit and hand over

```bash
node integrations/poll/tools/build-artifacts.mjs --digest
```

It must still print the digest of step 1: the contracts and their addresses did not change, only the transactions
were added.

```bash
git add integrations/poll/artifacts/poll-artifacts.json && git commit -m "poll: record the Humanode mainnet deployment"
```

Push it the way the PM tells you. Then give the PM session this path:

```text
~/Code/EFS/contracts-v2-humanode/deploy-out/mainnet-poll/poll-deployment.json
```

Nothing secret is in `deploy-out/mainnet-poll/`: no key, and of the RPC only its address. Keep the folder.

## If step one lands and step two fails

The gate (`P3`) is on the chain, and the counter is not. Nothing is lost: the gate has no owner and nothing to undo.

1. Keep `deploy-out/mainnet-poll/`.
2. Read the error code in the last line, and use the table below.
3. When the cause is fixed, **run the command of step 3 again, exactly as it was.** It finds the gate at its
   address with the right code, skips it, and sends only the counter.

| It printed | What to do |
|---|---|
| `INSUFFICIENT_FUNDS` | Top the account up by the amount it names. Run step 3 again. |
| `NOT_MINED`, or the connection dropped, or the terminal closed | Wait a few minutes. Run step 3 again. |
| `PENDING` | A transaction of this account is still waiting. Wait. Run step 3 again. |
| `FEE_MOVED` | Humanode changed its fee. Run the dry run again, read the new cost, then step 3. |
| `NO_FACTORY`, `BAD_FACTORY` | Stop. Nothing was sent. The helper at `0x914d…43d7` is missing or is not the standard one. Tell the contracts dev. |
| `BAD_BIOMAPPER`, `NO_BIOMAPPER` | Stop. Nothing was sent. The chain does not show Humanode's Biomapper as this tool knows it. Tell the contracts dev. |
| `REVERTED`, `WRONG_CODE`, `ESTIMATE`, `VERIFY_FAILED`, or anything else | Stop. Do not retry. Send the output to the contracts dev. |

If someone else created either contract first (anyone can, through the same helper), the tool says `already
deployed, code hash matches` and skips it. That is fine: it is the same code at the same address.

## Never

- **Never create the test gate on mainnet.** Anyone can let any account vote through it. The tool refuses it; do not
  look for a way round.
- **Never use a development key.** Not anvil's or Hardhat's well-known accounts (the tool refuses them), and not any
  key that was ever in a repository, a test or a chat. Use your own account's key, from its own file.
- **Never skip step 4.** The commit is only right if `--verify-only` passed against the file you commit.
- **Never edit `poll-artifacts.json` by hand**, and never commit a file named `poll-artifacts.rehearsal.json`: that
  one comes from a local rehearsal.
- **Never delete `deploy-out/mainnet-poll/`** before the commit.

## What was rehearsed, and what was not

On local chains set up like mainnet (Shanghai rules, chain id 5234, the same fee, nothing at Arachnid's address and
the standard helper at the Safe factory's): this tool with these flags, the dry run, the send of both, a run that
stopped after the gate and was resumed, `--verify-only`, a vote through the gate, and every refusal above. The same code runs the tests of step 1.

Not rehearsed: Humanode's own node. The figures above are local gas at mainnet's fee. Nothing was ever sent to
mainnet by anyone working on this.
