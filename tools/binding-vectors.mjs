// SPDX-License-Identifier: MIT
// Binding vectors (design §9.3, `efs/vectors/bindings/1`): the two ids of a CUSTOM (grade 2) Type's binding, for
// fixed inputs. `authorizationId` is what the Type's creator signs (through `digest`, the EIP-712 digest
// `TypeRegistry.bindingDigest(authorizationId)`); it names the chain id and the registry. `bindingId` is what the
// registry stores and the wrapper recomputes; it names no chain. The two have different preimage domains and are
// never interchangeable. Computed here in JS (viem's ABI encoder and keccak256; the encodings written from the
// NatSpec of `src/types/BindingIds.sol` and `TypeRegistry`), never by Solidity. `tools/release.mjs` writes
// test/vectors/bindings.json and `pnpm release:check` compares it byte for byte;
// `test/unit/registry/BindingVectors.t.sol` asserts every vector against `BindingIds` and `TypeRegistry`.
// Nothing here depends on the release build: the inputs are made-up words, so the file changes only when an
// encoding does. A real binding's ids follow its own wrapper code hash, registry address and Type id.
import { concatHex, encodeAbiParameters, keccak256, pad, stringToHex, toHex } from "viem";

const h = (s) => keccak256(stringToHex(s));
export const AUTHORIZATION_DOMAIN = h("efs/described-binding/1");
export const BINDING_ID_DOMAIN = h("efs/described-binding-id/1");
export const BINDING_TYPEHASH = h("TypeBinding(bytes32 bindingId)");
export const DECLARATION_DOMAIN_SEPARATOR = keccak256(
  encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }], [h("EIP712Domain(string name,string version)"), h("EFS Type Declaration"), h("1")]),
);
const b32 = { type: "bytes32" };
const addr = { type: "address" };
const u256 = { type: "uint256" };

/** What the creator signs for `chainId` and `registry` (`BindingIds.authorizationId`). */
export const authorizationId = ({ wrapperCodehash, chainId, registry, typeId, custom, customHash, customAbi, key }) =>
  keccak256(encodeAbiParameters([b32, b32, u256, addr, b32, addr, b32, u256, addr], [AUTHORIZATION_DOMAIN, wrapperCodehash, BigInt(chainId), registry, typeId, custom, customHash, BigInt(customAbi), key]));

/** What the registry stores and the wrapper recomputes (`BindingIds.bindingId`): the same facts, no chain id. */
export const bindingId = ({ wrapperCodehash, registry, typeId, custom, customHash, customAbi, key }) =>
  keccak256(encodeAbiParameters([b32, b32, addr, b32, addr, b32, u256, addr], [BINDING_ID_DOMAIN, wrapperCodehash, registry, typeId, custom, customHash, BigInt(customAbi), key]));

/** The EIP-712 digest the creator's key signs (`TypeRegistry.bindingDigest`). Its input is the authorization id. */
export const bindingDigest = (authorization) =>
  keccak256(concatHex(["0x1901", DECLARATION_DOMAIN_SEPARATOR, keccak256(encodeAbiParameters([b32, b32], [BINDING_TYPEHASH, authorization]))]));

const a20 = (s) => `0x${h(s).slice(-40)}`;

export function bindingVectors() {
  const base = {
    wrapperCodehash: h("vectors/bindings/wrapper"),
    registry: a20("vectors/bindings/registry"),
    typeId: h("vectors/bindings/type"),
    custom: a20("vectors/bindings/predicate"),
    customHash: h("vectors/bindings/predicate-code"),
    customAbi: 1,
    key: a20("vectors/bindings/creator"),
  };
  const cases = [
    { label: "chain id 1", chainId: "1", ...base },
    { label: "chain id 31337: the same registry address on another chain id signs another message and stores the same binding id", chainId: "31337", ...base },
    { label: "the largest chain id a Realm can accept (2^64 - 1)", chainId: (2n ** 64n - 1n).toString(), ...base },
    { label: "another registry address", chainId: "1", ...base, registry: a20("vectors/bindings/registry-2") },
    { label: "another predicate instance with the same code", chainId: "1", ...base, custom: a20("vectors/bindings/predicate-2") },
    { label: "another wrapper build", chainId: "1", ...base, wrapperCodehash: h("vectors/bindings/wrapper-2") },
    { label: "another creator key", chainId: "1", ...base, key: a20("vectors/bindings/creator-2") },
    { label: "another Type", chainId: "1", ...base, typeId: h("vectors/bindings/type-2") },
    { label: "zero words", chainId: "0", wrapperCodehash: pad("0x", { size: 32 }), registry: pad("0x", { size: 20 }), typeId: pad("0x", { size: 32 }), custom: pad("0x", { size: 20 }), customHash: pad("0x", { size: 32 }), customAbi: 1, key: pad("0x", { size: 20 }) },
  ].map((c) => {
    const authorization = authorizationId(c);
    return { ...c, authorizationId: authorization, digest: bindingDigest(authorization), bindingId: bindingId(c) };
  });
  return {
    schema: "efs/vectors/bindings/1",
    generator: "tools/binding-vectors.mjs via tools/release.mjs (viem encodeAbiParameters + keccak256; the encodings from src/types/BindingIds.sol)",
    spec: "docs/DESIGN.md §9.3; BindingIds (src/types/BindingIds.sol); TypeRegistry.bindingDigest",
    law: {
      signed: "authorizationId = keccak256(abi.encode(authorizationDomain, wrapperCodehash, uint256 chainId, address registry, typeId, address custom, customHash, uint256 customAbi, address key)); the creator signs digest = keccak256(0x1901 ‖ declarationDomainSeparator ‖ keccak256(abi.encode(bindingTypehash, authorizationId)))",
      stored: "bindingId = keccak256(abi.encode(bindingIdDomain, wrapperCodehash, address registry, typeId, address custom, customHash, uint256 customAbi, address key)); no chain id",
      never: "the stored bindingId is not the input of the signed digest and proves no consent; the authorizationId is stored nowhere (the row keeps its chain id)",
      registration: "a first CUSTOM registration is taken only while block.chainid equals the Realm's accepted chain id; an existing row is returned without checking any binding signature",
    },
    domains: {
      authorization: { preimage: "efs/described-binding/1", id: AUTHORIZATION_DOMAIN },
      bindingId: { preimage: "efs/described-binding-id/1", id: BINDING_ID_DOMAIN },
      bindingTypehash: { preimage: "TypeBinding(bytes32 bindingId)", id: BINDING_TYPEHASH },
      declarationDomainSeparator: DECLARATION_DOMAIN_SEPARATOR,
    },
    cases,
  };
}

// `node tools/binding-vectors.mjs` writes test/vectors/bindings.json alone (`pnpm release` writes it too, and
// `pnpm release:check` compares it).
if (import.meta.url === `file://${process.argv[1]}`) {
  const { writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { root, toJSON } = await import("./deploy-plan.mjs");
  const out = join(root, "test/vectors/bindings.json");
  const doc = bindingVectors();
  writeFileSync(out, toJSON(doc));
  console.log(`binding vectors: wrote ${out} (${doc.cases.length} cases)`);
}
