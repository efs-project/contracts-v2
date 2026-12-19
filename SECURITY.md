# Security status

EFS v2 is deployed on a public test network and is experimental and unaudited; passing CI is not
a security review. The contracts are built from [docs/DESIGN.md](docs/DESIGN.md). The design's
privileged-path register (§2.2) and the disclosed residuals that any deployment must state are:

- **Administrator power before the freeze.** Until `freeze()` runs, the controller owner can
  install any implementation by activation (disclosed in `describe().controllerOwner`).
- **Declared dependency classes.** A Type's `dependencyClass` is the creator's claim, never a
  proof; a proxied or state-reading rule stays behaviour-mutable by whoever controls it.
- **Relayer gas exposure.** Acceptor and index gas are availability floors, so a hostile Type in
  a signed plan can burn the submitter's `tx.gas`; relayers simulate and bound their gas limit.
- **Log-only retention.** Under the default retention profile, read-set preimages and ERC-1271
  witness bytes live in logs; such rows are graded `UNKNOWN` for portability.

To report a security problem, use GitHub's private vulnerability reporting: the **Report a
vulnerability** button under this repository's Security tab. Do not open a public issue, and put
no secrets, private keys or sensitive reproduction data in one.
