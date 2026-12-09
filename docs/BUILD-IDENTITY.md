# Build identity

EFS pins Types to the **compiled runtime bytes** of their validation rules, so what the compiler
emits is part of the protocol's identity. This document states the policy and what it implies.

## Policy

| Setting | Value | Why |
| --- | --- | --- |
| `solc_version` | `0.8.37` | fixes the via-IR stack-to-memory spill bugs the kernel's stack-discipline code is shaped to trigger; part of every rule's identity through the trailer |
| `evm_version` | `prague` (the default target), `shanghai` (the `shanghai` target, `FOUNDRY_PROFILE=shanghai`) | one source, two build targets ([design/compat-targets.md](design/compat-targets.md)): the default uses transient storage (EIP-1153) and `MCOPY`; the `shanghai` target, for a chain that stops at Shanghai, keeps the lock in ordinary storage and copies memory without `MCOPY` (`compat/target/<t>/`). Release bytes are not compiled for the experimental `amsterdam` target |
| `optimizer` / `via_ir` | on, 200 runs, via-IR | the measured prototype baseline; changing either changes every codehash |
| `bytecode_hash` | `none` | the runtime code carries **no** metadata hash, so comments, NatSpec, file paths, remappings and non-codegen edits to the source closure do not change a codehash |
| `cbor_metadata` | `true` | the 3-byte `solc` version trailer stays, so the compiler version remains identity-bearing |

What remains identity-bearing: the rule's semantics and everything inlined into it (libraries,
immutable values), the compiler version, optimizer settings, via-IR, the EVM target, the descriptor
bytes, the checked-reference Types and any custom predicate's codehash. Two different sources that
compile to identical bytes are the same rule; a compiler bump makes new rule ids for unchanged source,
on purpose.

## Consequences

- **Reproducibility is checkable.** A clean rebuild of a release must reproduce every runtime and
  creation hash before a bundle is packed; the release tooling performs a double build.
- **Verification services.** Etherscan-style standard-JSON verification is unaffected. Sourcify reports
  "match" rather than "exact match" because the on-chain trailer no longer commits to the metadata; the
  full metadata JSON is still published with every release.
- **Never relabel.** Old Types stay pinned to their old bytes forever. A refactor that changes generated
  code produces a new rule id and therefore a new Type; existing records keep their Type.
- **Retained artifacts** are keyed by codehash; several source closures may legitimately map to one
  codehash.

## Two targets, one set of ids

A release carries both targets (`release/release.json` `efs-contracts-release/2`, `targets.prague` and
`targets.shanghai`, each with its own code hashes and digest). What makes a Type id must not depend on the target, so
the units that fix the Type ids (`compat/id-code.json`: the thirteen rules and `DescribedTypeRule`) must compile to the
same runtime and creation code on both. `tools/release.mjs` records them once (`shared.idCode`: `runtimeCodehash`,
`initcodeHash`, `runtimeBytes` per unit) and refuses to write a release where any of them differs between targets,
naming the unit, the two targets and which code differs; it refuses likewise when any shared id (Type ids, ABIs,
errors, limits, the layout id) differs. Units that embed the lock or the memory copy differ between targets and are
recorded per target, never shared.

## Related gates

`tools/checks.mjs` asserts these settings on every run; `forge build --sizes` gates EIP-170 (24,576
runtime / 49,152 initcode) for every deployable unit even though EIP-7954 (64 KiB) is live on Sepolia,
because mainnet has no Glamsterdam date and other chains may never adopt it.
