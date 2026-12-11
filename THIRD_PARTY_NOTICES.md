# Third-party notices

The repository's MIT license applies to original software and does not replace dependency
licenses or license any user content stored through EFS.

| Dependency | Version | License | Where the license text is kept | Used by |
| --- | --- | --- | --- | --- |
| `forge-std` ([foundry-rs/forge-std](https://github.com/foundry-rs/forge-std/releases/tag/v1.17.0)) | **1.17.0** | MIT OR Apache-2.0 | `dependencies/forge-std-1.17.0/LICENSE-MIT`, `LICENSE-APACHE` (installed through Soldeer with the recorded archive checksum and extracted integrity) | tests and scripts only; never imported by production sources |
| `@openzeppelin-contracts` ([OpenZeppelin/openzeppelin-contracts](https://github.com/OpenZeppelin/openzeppelin-contracts/releases/tag/v5.6.1)) | **5.6.1** | MIT | `licenses/openzeppelin-contracts-5.6.1-LICENSE.txt` (the Soldeer archive ships the `contracts/` tree without the license file, so the text is vendored here verbatim) | proxies, `ProxyAdmin`, `Initializable`, ERC-1967 utilities, transient-slot helpers in `src/core`, `src/types`, `src/control` |
| `@openzeppelin-contracts-upgradeable` ([OpenZeppelin/openzeppelin-contracts-upgradeable](https://github.com/OpenZeppelin/openzeppelin-contracts-upgradeable/releases/tag/v5.6.1)) | **5.6.1** | MIT | `licenses/openzeppelin-contracts-upgradeable-5.6.1-LICENSE.txt` | upgradeable base contracts in `src/core`, `src/types` |
| Unicode Character Database data files ([unicode.org/Public/18.0.0/ucd](https://www.unicode.org/Public/18.0.0/ucd/)): `UnicodeData.txt`, `DerivedCoreProperties.txt`, `PropList.txt`, `DerivedNormalizationProps.txt`, `CompositionExclusions.txt`, `emoji/emoji-data.txt`, `NormalizationTest.txt` | **18.0.0** | Unicode License v3 (Copyright © 1991-2026 Unicode, Inc.) | `tools/unicode/18.0.0/LICENSE-UNICODE.txt`, beside the files, byte for byte as published at `https://www.unicode.org/license.txt`; `tools/unicode/18.0.0/SOURCES.json` records each file's address, download date and sha-256 | redistributed unchanged as the inputs of `tools/unicode-tables.mjs`; the generated tables in `src/profiles/TopicTables.sol` and `NfcTables.sol`, and the files under `tools/unicode/out/` and `test/vectors/nfc.json`, are derived from them |

OpenZeppelin 5.6.1 is the npm `latest` (audited) release; 5.7.0 is on the `dev` tag ("Final but not
audited") and was deliberately not pinned. The proxy, `ProxyAdmin`, `Initializable` and transient-slot
sources are identical between the two.

Foundry, solc, Node and pnpm are contributor tools with their own upstream licenses. Vendored third-party
Solidity (if any is ever added, for example the Optimism trie libraries for periphery proofs) lives under
`src/periphery/vendor/` with its own `LICENSE` and `NOTICE` files and is listed in this table.
