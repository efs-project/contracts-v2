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
   once. It is the same tool. There it costs nothing real, and you see every line. It does not need EFS deployed.
2. **Use the same checkout** as the Testnet 5 runbook (`~/Code/EFS/contracts-v2-humanode`), brought up to date
   with `git pull --ff-only` and `pnpm install --frozen-lockfile` (its step 1).
3. **Get the commit from the PM.** The PM gives you a commit id (40 hex digits) for this run. This document cannot
   carry it: it is part of that commit.
4. **Put the mainnet key in its own file**, the same way as step 2 of the Testnet 5 runbook, but named
   `~/.config/efs/mainnet.key`. Use an account that holds HMND you can spend, and nothing else of value.

## What it costs

Humanode's fee is fixed at 715,000 gwei a gas. So one gas costs 0.000715 HMND.

These are the gas figures measured on a local chain set up like mainnet (the rehearsal):

| Step | Gas | HMND (gas × 0.000715) |
|---|---|---|
| `P3` the Biomapper gate | 240,545 | 240,545 × 0.000715 = **171.99** |
| `P1` the vote counter | 668,652 | 668,652 × 0.000715 = **478.09** |
| Total | 909,197 | 909,197 × 0.000715 = **650.08** |

**Expected spend: about 650.08 HMND.**

That is gas used, which is what a transaction is charged. The tool's `cost:` line shows something else: the node's
estimate, the most it thinks each step needs. Humanode mainnet's own node estimates higher than the rehearsal's:
261,842 gas for `P3` and 703,328 for `P1` (read on 2026-12-09 at block 21,051,213, with no key, nothing sent).
Together that is 965,170 gas, 965,170 × 0.000715 = **690.10** HMND. So the `cost:` line will say about 690, and the
run should spend between about 650 and 690.

The tool sends each step with a fixed gas limit, committed with the code (`integrations/poll/gas.json`): 304,025 for
`P3` and 847,089 for `P1`, each a quarter above the rehearsal's estimate. It pays exactly the fee you give it with
`--fixed-base-fee`, and never more: if the chain asks more, it refuses and sends nothing. So it can state, before it
sends, the most it can spend. It prints:

```text
poll-deploy: the most this run can spend is 823.04651 HMND (1,151,114 gas of limits × 715,000 gwei); the balance must cover it
```

**The most this run can spend is 823.05 HMND** (1,151,114 × 0.000715). That is the ceiling, and the tool's floor:
it refuses to send unless the balance covers it. **Hold 1,000 HMND in the account.** What is not spent stays there.

If the node estimates more gas than a committed limit, the tool refuses (`GAS_ABOVE_LIMIT`) and sends nothing.

## 1. Check the code you will run

```bash
cd ~/Code/EFS/contracts-v2-humanode
```

```bash
git rev-parse HEAD
```

It must print the commit the PM gave you, exactly. If it prints anything else, stop and tell the PM.

```bash
shasum -a 256 integrations/poll/artifacts/poll-artifacts.json
```

It must print `f4c5baa2a9212947b57cc9397344ef0241ee6ea1da51899d9eaf088a25d8a1f6` and the file name. If it prints
anything else, stop and tell the contracts dev.

```bash
node --test integrations/poll/test/deploy.test.mjs integrations/poll/test/deploy-mainnet.test.mjs integrations/poll/test/docs.test.mjs
```

It must end with `fail 0`. It sends nothing anywhere.

## 2. Dry run: look before anything is sent

This reads the chain and sends nothing.

```bash
node integrations/poll/deploy.mjs --rpc https://explorer-rpc-http.mainnet.stages.humanode.io --chain-id 5234 --key-file ~/.config/efs/mainnet.key --fixed-base-fee 715000000000000 --out deploy-out/mainnet-poll --dry-run
```

Read these lines:

| Line starts with | It should say |
|---|---|
| `poll-deploy: Humanode mainnet, chain 5234` | and end with `(dry run: nothing will be sent)` |
| `poll-deploy: through the Safe singleton factory` | `two contracts, the Biomapper gate then the counter` |
| `poll-deploy: BiomapperLog` | `0x877Bb6c2d22918563c4688e68b62c2F678Cc0BFD: code hash 0x705b7ef234767bd6917de9215955288b677c1ea7110e81e3d422d2b8f29589ad matches the pin` |
| `poll-deploy: P3  BiomapperGate` | `0xb16A3a4a25B9E120239648F54633b7DbDb452154  to deploy (the address the artifact file predicts); runtime code hash 0x33e4ce92e5f1c5bcb5b5c3529ebefaa1d1309e98acb9111305a42bab06e9734b` |
| `poll-deploy: P1  GatedPoll` | `0xA2e2791F822607072ee58CA8F4B1Acb88dAc9de8  to deploy (the address the artifact file predicts); runtime code hash 0x762ca740fd15bd78ebc75ef66de3c3f440cd33ef61f8e33242c5c5c8246571c9` |
| `poll-deploy: sender` | your address and your balance |
| `poll-deploy: fee:` | `fixed-base-fee, 715,000 gwei expected, at most 715,000 gwei` |
| `poll-deploy: P3  BiomapperGate estimate` | `261,842 gas, limit 304,025 (committed)`. The estimate must be between 256,606 and 267,078 |
| `poll-deploy: P1  GatedPoll     estimate` | `703,328 gas, limit 847,089 (committed)`. The estimate must be between 689,262 and 717,394 |
| `poll-deploy: cost:` | `2 transaction(s), 965,170 gas, expected 690.09655 HMND` (the estimates, not the spend: see "What it costs") |
| `poll-deploy: the most this run can spend is` | `823.04651 HMND (1,151,114 gas of limits × 715,000 gwei)` |
| the last line | `poll-deploy: dry run: nothing was sent` |

There must be no line about a `TestGate`. If an address or a code hash differs from the table, stop and tell the
contracts dev.

**Stop rule for the estimates.** The gas limits were measured on a local chain, not on Humanode's node. The two
estimates in the table are what Humanode mainnet's node answered on 2026-12-09. If either estimate in your dry run
is more than 2% off (outside the range in the table), stop and tell the contracts dev. Do not send.

If a line starts with `poll-deploy: WARNING`, the balance is short, by the amount it says. Top up first.

## 3. Send

The same command, without `--dry-run`, with two more flags:

```bash
node integrations/poll/deploy.mjs --rpc https://explorer-rpc-http.mainnet.stages.humanode.io --chain-id 5234 --key-file ~/.config/efs/mainnet.key --fixed-base-fee 715000000000000 --out deploy-out/mainnet-poll --i-understand-this-spends-real-money --i-understand-this-is-a-live-network
```

It prints the same lines as the dry run. Then one line for each transaction, ending in `ok`, its gas, its cost, its
block and its hash. Each transaction is also written to `deploy-out/mainnet-poll/poll-sent.json` before it is handed
to the node, so its hash is on disk whatever happens next. Then a list of checks. A good run ends with:

```text
poll-deploy: verify: 18 checks passed
poll-deploy: wrote …/deploy-out/mainnet-poll/poll-deployment.json
poll-deploy: wrote …/deploy-out/mainnet-poll/poll-artifacts.json: give this folder to the PM; the contracts dev checks it and records it (copy and commit nothing yourself)
```

## 4. Verify

Check the chain. This needs no key and sends nothing:

```bash
node integrations/poll/deploy.mjs --rpc https://explorer-rpc-http.mainnet.stages.humanode.io --chain-id 5234 --out deploy-out/mainnet-poll --verify-only
```

It must end with `poll-deploy: verify: 18 checks passed`. Every check line reads `ok`; none reads `FAIL`.

It checks, from the chain and the committed file: the helper's code is the standard one; each contract is at the
address the committed file states, which its committed code and salt give; each contract's code is the published
code; the gate asks mainnet's real Biomapper; and the code at the Biomapper's address is Humanode's. Anyone can repeat
these checks.

## 5. Hand over

Give the PM this path:

```text
~/Code/EFS/contracts-v2-humanode/deploy-out/mainnet-poll/
```

That is the end of your part. Copy nothing over a tracked file, commit nothing, push nothing: the contracts dev
records the deployment after checking it. Nothing secret is in the folder: no key, and of the RPC only its address.
Keep it.

## If something stops the run

Keep `deploy-out/mainnet-poll/`. Read the error code in the last line, and use the table below. When the cause is
fixed, **run the command of step 3 again, exactly as it was.** It reads the chain, skips each contract already at its
address with the right code, and sends only what is missing.

If the gate (`P3`) is on the chain and the counter is not, nothing is lost: the gate has no owner and nothing to
undo.

| It printed | What to do |
|---|---|
| `INSUFFICIENT_FUNDS` | Top the account up by the amount it names. Run step 3 again. |
| `NOT_MINED`, or the connection dropped, or the terminal closed | Wait a few minutes. Run step 3 again. |
| `PENDING` | A transaction of this account is still waiting. Wait. Run step 3 again. |
| `FEE_MOVED` | Humanode asks more than the fee you gave. Nothing more was sent. Stop and tell the PM: the most the run can spend would change. |
| `FEE_REQUIRED` | The command lacks `--fixed-base-fee 715000000000000`. Copy it again from step 3. |
| `GAS_ABOVE_LIMIT`, `NO_BASE_FEE` | Stop. Nothing was sent. Tell the contracts dev. |
| `NO_FACTORY`, `BAD_FACTORY` | Stop. Nothing was sent. The helper at `0x914d…43d7` is missing or is not the standard one. Tell the contracts dev. |
| `BAD_BIOMAPPER`, `NO_BIOMAPPER` | Stop. Nothing was sent. The chain does not show Humanode's Biomapper as this tool knows it. Tell the contracts dev. |
| `REVERTED` | Run step 4. If it passes, the contracts are there: go to step 5. If it fails, stop and send the output to the contracts dev. |
| `WRONG_CODE`, `ESTIMATE`, `VERIFY_FAILED`, or anything else | Stop. Do not retry. Send the output to the contracts dev. |

Anyone can create either contract through the same helper. If someone does it first, the tool says `already
deployed, code hash matches` and skips it. If someone does it while your transaction is on its way, yours reverts;
the tool then says `created by someone else first`, that this transaction's fee was spent, and that the contract is
the pinned one, and carries on. Either way it is the same code at the same address. The record then shows no
transaction of yours for that contract.

## Never

- **Never create the test gate on mainnet.** Anyone can let any account vote through it. The tool refuses it; do not
  look for a way round.
- **Never use a development key.** Not anvil's or Hardhat's well-known accounts (the tool refuses them), and not any
  key that was ever in a repository, a test or a chat. Use your own account's key, from its own file.
- **Never skip step 4.**
- **Never edit or copy `poll-artifacts.json`**, and never delete `deploy-out/mainnet-poll/`.

## For the contracts dev, before the owner's run

The committed gas limits come from a local chain. Two checks tie them to Humanode before real HMND is spent:

1. After the owner's Testnet 5 poll run ([`HUMANODE-TESTNET5-RUNBOOK.md`](HUMANODE-TESTNET5-RUNBOOK.md), step 8),
   read the gas used of its three transactions from its `poll-deployment.json` and compare each with
   `integrations/poll/gas.json` (`deploy GatedPoll`, `deploy BiomapperGate`, `deploy TestGate`). Testnet 5 runs the
   same node software as mainnet. If a step used more than its row plus 2%, tell the PM before the mainnet run: the
   limits may need renewing.
2. `gas.json` `mainnetSafeFactory` carries what mainnet's own node estimated (`estimateOnHumanode`). The owner's dry
   run is held to those within 2% (section 2). Renew them with a keyless dry run (`--owner <any address> --dry-run`,
   nothing is sent) if the node software changes.

## For the contracts dev, after the owner's run

The owner hands over `deploy-out/mainnet-poll/`. Read it; change nothing in it.

1. Check the chain yourself, from your own checkout at the same commit:

   ```bash
   node integrations/poll/deploy.mjs --rpc <endpoint> --chain-id 5234 --out <a new empty folder> --verify-only
   ```

   It must end with `verify: 18 checks passed`. This second check is run by a different person and, where a second
   endpoint exists, against a different one. Today the repo names one endpoint for mainnet
   (`https://explorer-rpc-http.mainnet.stages.humanode.io`); a second check through it shows the same node agrees twice, not
   that two nodes agree.

2. Check the record the run wrote is the committed file plus the deployment, and records no rehearsal:

   ```bash
   node integrations/poll/tools/build-artifacts.mjs --digest
   node integrations/poll/tools/build-artifacts.mjs --digest <the owner's folder>/poll-artifacts.json
   ```

   Both must print `poll build digest f4c5baa2a9212947b57cc9397344ef0241ee6ea1da51899d9eaf088a25d8a1f6`, which
   says `serialize(unrecorded(record))` is the committed file byte for byte. Each recorded transaction is one this
   chain confirmed (status 1, sent to the helper, its input the salt and init code of that step); a contract another
   account created shows `transaction: null`.

3. Copy the record over `integrations/poll/artifacts/poll-artifacts.json`, run
   `node integrations/poll/tools/build-artifacts.mjs --check` and the tests of step 1, then
   `--verify-only` again against the copied file, and commit it. The build digest stays the same; the file's own
   sha256 changes from then on, so step 1's `shasum` line is only for a run before the record is committed.

## What was rehearsed, and what was not

On local chains set up like mainnet (Shanghai rules, chain id 5234, the same fee, nothing at Arachnid's address and
the standard helper at the Safe factory's): this tool with these flags, the dry run, the send of both, a run that
stopped after the gate and was resumed (the gate's transaction then comes from `poll-sent.json`), a resume into the
folder of a run on another chain after another account created the gate (nothing of the other chain is recorded),
`--verify-only`, a vote through the gate, and the refusals above. A transaction that loses the race, a chain that asks
more than the stated fee and an estimate above a committed limit are tested against a scripted node. The same code
runs the tests of step 1.

Not rehearsed: Humanode's own node. The figures above are local gas at mainnet's fee. Nothing was ever sent to
mainnet by anyone working on this.
