# A local stand-in for Humanode's Biomapper

For the SDK and client sessions. It lets code that asks "is this address a unique human?" run against a local chain
today, with the same addresses and the same calls as on Humanode Testnet 5.

It is Humanode's own mock (`@biomapper-sdk/mock` 0.5.0, MIT, commit `c63395d` of
<https://github.com/humanode-network/biomapper-sdk>), compiled for Shanghai and placed at the real Testnet 5
addresses with anvil's `anvil_setCode`. It works only on a local anvil and refuses anything else.

```bash
anvil --hardfork shanghai --chain-id 14853 --base-fee 715000000000000 --gas-limit 60000000
```

```bash
node integrations/biomapper/standin/standin.mjs --rpc http://127.0.0.1:8545 --biomap 0xYourTestAccount,0xAnother
```

| Flag | What it does |
|---|---|
| (none) | Installs the two contracts and starts the first generation. Safe to run again. |
| `--biomap 0xA,0xB` | Marks the accounts as unique humans in the current generation. |
| `--new-generation` | Starts a new generation. Nobody is biomapped in it until `--biomap` is run again. |
| `--status 0xA,0xB` | Prints what the chain answers for each account. |
| `--chain 5234` | Uses Humanode **mainnet**'s addresses (Biomapper `0x45E7F628eFd31774De8299EABC80D73Be3E751B3`, BiomapperLog `0x877Bb6c2d22918563c4688e68b62c2F678Cc0BFD`). The anvil must have been started with `--chain-id 5234`. Combine it with any flag above. |

A local chain dressed as 5234 is for tools and node tests only, never for a browser app that can reach a real
wallet: a wallet asked for chain 5234 switches to the real Humanode mainnet and sends there for real HMND. The
tool prints that sentence whenever the node it talks to reports chain id 5234. A rehearsal in a browser uses a chain id that no real
network has.

A chain dressed as mainnet:

```bash
anvil --hardfork shanghai --chain-id 5234 --base-fee 715000000000000 --gas-limit 60000000 --disable-default-create2-deployer
```

```bash
node integrations/biomapper/standin/standin.mjs --rpc http://127.0.0.1:8545 --chain 5234 --biomap 0xYourTestAccount
```

`--disable-default-create2-deployer` leaves Arachnid's address empty, as on the real mainnet; the real mainnet has
the same proxy at the Safe singleton factory's address, which `two-chains.mjs` installs (`installSafeFactory`). For
both chains side by side, with the poll contracts deployed, use `node integrations/poll/tools/two-chains.mjs` (its README section
"Working on it"). The mock Biomapper holds its log's address as an immutable, so at mainnet's address it runs with
that one word changed (`immutables.biomapper` in `biomapper-standin.json`); the mock log's code is the same on both.
The stand-in's code is the mock's, not Humanode's proxy, on both chains: the code hash pinned for each real
BiomapperLog never matches it, so a gate on a rehearsal chain never earns the verified-humans badge.

It needs Node only (no packages). It works on a fresh anvil and on one started from a saved state.

## The check, as on the real chain

Two reads of `BiomapperLog` at `0x3f2B3E471b207475519989369d5E4F2cAbd0A39F` (chain 14853):

```text
generation = generationsHead()                         // selector 0x14c78bba; the block the current generation began in
at         = generationBiomapping(account, generation) // selector 0x35d12af5; 0 means not biomapped in it
```

`at != 0` means the account is a unique human in that generation; `at` is the block it was biomapped in. Both ABIs,
the selectors and the mock's events and errors are in `biomapper-standin.json`.

## What differs from the real contracts

- The real `BiomapperLog` also has `listAddressesPerGeneration`; the mock log does not. Do not depend on it in tests.
- On the real chain a person is biomapped by Humanode's app (a face scan, then `proveUniqueness` with a signed
  attestation and a fee). Here anyone can call `biomap(account, biotoken)`; the script uses the padded address as
  the biotoken, so one address is one "person".
- Generation numbers are small local block numbers. Never hard-code a generation; read `generationsHead()`.

`vendor/` holds the mock's sources as compiled and the compiler settings, so the bytes can be rebuilt.
