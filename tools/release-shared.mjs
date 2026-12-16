// SPDX-License-Identifier: MIT
// The shared part of a release (efs-contracts-release/2): what every target of compat/targets.json must agree on, so
// that one SDK bundle serves every chain. tools/release.mjs computes one part per target (its own build) and joins
// them here; a release whose targets disagree on any shared value is refused before anything is written.
//
// Shared (docs/design/compat-targets.md section 7): the 13 Type ids, the hot ABI id, the limits profile id, the layout
// id, every unit's ABI, the error catalog, and the generated documents that depend on those only (release/errors.json,
// release/type-declarations.json and the test vectors). Per target: the toolchain, the source files, the code hashes, sizes and addresses, the
// artifacts directory, the deploy plan, and its own digest.
//
// Id code (compat/id-code.json, efs-id-code/1): the units whose code hash enters a chain-free Type id (the 13 rules and
// DescribedTypeRule, the described-Type wrapper) must be the same bytes on every target. Each part reads them from
// its own Foundry build (DescribedTypeRule is not a deploy unit: it is read from the out directory only, never planned
// or put in artifacts/<target>/), and the join refuses when any unit's runtime or creation code differs between
// targets. The shared block records each once as `idCode`.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { keccak256 } from "viem";
import { root } from "./targets.mjs";
import { DECLARATIONS_FILE, RELEASE_DECLARATIONS_SHA256, declarationsDigest } from "./type-declarations.mjs";

const sha256 = (text) => `0x${createHash("sha256").update(text).digest("hex")}`;
/** Canonical JSON: object keys sorted at every depth, so a digest does not depend on insertion order. */
export const canonical = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));

export const ID_CODE_FILE = "compat/id-code.json";
/** The units of compat/id-code.json. */
export const idCodeUnits = () => JSON.parse(readFileSync(join(root, ID_CODE_FILE), "utf8")).units;

/** The id code of one Foundry build directory: per unit of compat/id-code.json, its runtime and creation code hash
 *  and runtime size, read from `<out>/<file>.sol/<unit>.json` (`fileOf(unit)` names the source file; default the
 *  unit's own name). Throws naming the unit and the build when a unit is missing. */
export function idCodeOf(out, { fileOf = (u) => u, units = idCodeUnits(), target = null } = {}) {
  const d = resolve(root, out);
  return Object.fromEntries(units.map((u) => {
    const path = join(d, `${fileOf(u)}.sol`, `${u}.json`);
    if (!existsSync(path)) throw new Error(`release: ${u} (${ID_CODE_FILE}) is not in ${out}/: build ${target ? `the ${target} target` : "that target"} (tools/README.md "Regenerating a release"), then run this again`);
    const a = JSON.parse(readFileSync(path, "utf8"));
    const runtime = a.deployedBytecode?.object ?? a.deployedBytecode;
    const creation = a.bytecode?.object ?? a.bytecode;
    if (!/^0x[0-9a-f]*$/i.test(runtime ?? "") || !/^0x[0-9a-f]*$/i.test(creation ?? "") || runtime.length <= 2) throw new Error(`release: ${path} has no compiled code for ${u}`);
    return [u, { runtimeCodehash: keccak256(runtime), initcodeHash: keccak256(creation), runtimeBytes: (runtime.length - 2) / 2 }];
  }));
}

/** Refusals for id code that differs between parts (or is missing from one): one line per unit, naming the two
 *  targets and which code differs. */
export function idCodeProblems(parts, units = idCodeUnits()) {
  const out = [];
  const [first, ...rest] = parts;
  for (const p of parts) for (const u of units) if (!p.idCode?.[u]) out.push(`idCode ${u}: the ${p.target} part has none (build the ${p.target} target)`);
  for (const p of rest) {
    for (const u of units) {
      const [x, y] = [first.idCode?.[u], p.idCode?.[u]];
      if (!x || !y) continue;
      const which = [x.runtimeCodehash !== y.runtimeCodehash && "runtime code", x.initcodeHash !== y.initcodeHash && "creation code"].filter(Boolean);
      if (which.length) out.push(`idCode ${u}: ${first.target} and ${p.target} differ in ${which.join(" and ")} (${ID_CODE_FILE}: these bytes enter a chain-free Type id and must be the same on every target)`);
    }
  }
  return out;
}

/** Units held to the same bytes on every target though no id carries their hash (a part's `sameCode`, read like id
 *  code): FilesFinalValidator, so one review of its bytes covers every chain. Reported apart from the id code. */
export const SAME_CODE_UNITS = ["FilesFinalValidator"];

/** Refusals for a SAME_CODE_UNITS unit missing from a part or differing between parts. */
export function sameCodeProblems(parts) {
  const out = [];
  const [first, ...rest] = parts;
  for (const p of parts) for (const u of SAME_CODE_UNITS) if (!p.sameCode?.[u]) out.push(`same code ${u}: the ${p.target} part has none (build the ${p.target} target)`);
  for (const p of rest) {
    for (const u of SAME_CODE_UNITS) {
      const [x, y] = [first.sameCode?.[u], p.sameCode?.[u]];
      if (!x || !y) continue;
      const which = [x.runtimeCodehash !== y.runtimeCodehash && "runtime code", x.initcodeHash !== y.initcodeHash && "creation code"].filter(Boolean);
      if (which.length) out.push(`same code ${u}: ${first.target} and ${p.target} differ in ${which.join(" and ")} (no id carries its hash, but its bytes are reviewed once for every target)`);
    }
  }
  return out;
}

/** The fields of a part's `shared` block that must be equal across targets, by name, for the refusal message. Every
 *  other key of `shared` is compared too; these are the ones a part must carry. */
export const SHARED_FIELDS = ["typeIds", "hotAbiId", "hotAbiIdName", "limits", "limitsProfileId", "layoutId", "abis", "errors", "statusVocabularyId", "storeAbiIds"];
/** The fields of a part's `common` block (written once at the release's top level: the constants, the gas model's
 *  summary, the ABI note, the dependency root). Each part computes them from its own build, so they are compared
 *  across targets like `shared`, and a release where any differs is refused (`common.<field>`). */
export const COMMON_FIELDS = ["constants", "gasModel", "abi", "dependencyRoot"];

/** Why the joined documents' Type declarations file may not be released, or null. joinParts has already refused targets
 *  that give different files; this one compares the file with the digest written in tools/type-declarations.mjs, so
 *  a set signed by another key, or one changed Type, is never written as the release's without that line changing. */
export function declarationsProblem(generated, pinned = RELEASE_DECLARATIONS_SHA256) {
  const text = generated[DECLARATIONS_FILE];
  if (text === undefined) return `${DECLARATIONS_FILE}: no target generated it`;
  const found = declarationsDigest(text);
  return found === pinned ? null : `${DECLARATIONS_FILE}: the targets give a file of sha256 ${found}, and tools/type-declarations.mjs RELEASE_DECLARATIONS_SHA256 is ${pinned}. The standard Types would change, and with them the ids of every later record and topic. If that is meant, write the new digest there in the same change, then regenerate the release, its samples and its gas references (tools/README.md "Regenerating a release").`;
}

/** The digest of one target's block: sha256 of its canonical JSON without the `digest` field. */
export const targetDigest = ({ digest, ...block }) => sha256(canonical(block));

/**
 * Join per-target parts. Each part is `{ target, shared, common, idCode, sameCode, block, generated: { shared: {path: text}, own: {path: text} } }`.
 * Refuses (throws, naming every difference) when two parts differ in any shared or common field, in the id code, in
 * FilesFinalValidator's code (SAME_CODE_UNITS) or in
 * any shared generated document. Returns `{ shared, targets, generated }`, `targets` each with its `digest`.
 */
export function joinParts(parts) {
  if (!parts.length) throw new Error("release: no target was built (forge build for each target of compat/targets.json; tools/README.md)");
  const [first, ...rest] = parts;
  const differences = [...idCodeProblems(parts), ...sameCodeProblems(parts)];
  for (const p of rest) {
    for (const k of new Set([...SHARED_FIELDS, ...Object.keys(first.shared), ...Object.keys(p.shared)])) {
      if (canonical(first.shared[k]) !== canonical(p.shared[k])) differences.push(`shared.${k}: ${first.target} and ${p.target} differ`);
    }
    for (const k of new Set([...COMMON_FIELDS, ...Object.keys(first.common ?? {}), ...Object.keys(p.common ?? {})])) {
      if (canonical(first.common?.[k]) !== canonical(p.common?.[k])) differences.push(`common.${k}: ${first.target} and ${p.target} differ`);
    }
    for (const path of new Set([...Object.keys(first.generated.shared), ...Object.keys(p.generated.shared)])) {
      if (first.generated.shared[path] !== p.generated.shared[path]) differences.push(`${path}: ${first.target} and ${p.target} generate different documents`);
    }
  }
  if (differences.length) {
    throw new Error(`release: the targets disagree on values every target must share, so no release is written (${differences.length}):\n  ${differences.join("\n  ")}\nA target may change code hashes, never an id, the id code, an ABI or an error (docs/design/compat-targets.md section 7).`);
  }
  const targets = {};
  const generated = { ...first.generated.shared };
  for (const p of parts) {
    targets[p.target] = { ...p.block, digest: targetDigest(p.block) };
    Object.assign(generated, p.generated.own);
  }
  const idCode = Object.fromEntries(idCodeUnits().map((u) => [u, first.idCode[u]]));
  return { shared: { ...first.shared, idCode }, targets, generated };
}
