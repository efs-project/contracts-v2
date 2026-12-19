// SPDX-License-Identifier: MIT
// The release manifest of design §13 (`efs-contracts-release/2`): one release over every target of
// compat/targets.json (docs/design/compat-targets.md section 7). The values every target shares (the 13 Type ids, the
// hot ABI id, the limits profile id, the layout id, the ABIs, the error catalog, the constants, the gas model) are
// written once; `targets.<target>` carries each target's toolchain, sources, code hashes, sizes, addresses, artifacts
// and deploy plan, with its own digest. A release whose targets disagree on a shared value is refused before anything
// is written (tools/release-shared.mjs). The release digest is sha256(release/release.json), over the whole file.
//
// Each target is computed by a child run (`--part <target>`) against that target's identity build (tools/targets.mjs
// outOf: out/ for prague, out/shanghai for shanghai), its auxiliary AST build (<out>/release-ast: immutable names; its
// bytecode must equal the identity build's, the double-build check) and the chain-free plan facts of
// tools/deploy-plan.mjs. The parent joins the parts and writes release/release.json, release/errors.json (the error
// catalog), release/type-declarations.json (the thirteen Type declarations; its digest is pinned in
// tools/type-declarations.mjs), artifacts/<target>/<Unit>.json (ABI union, bytecode, immutables, method identifiers) and
// artifacts/<target>/index.json, test/vectors/media.json, locators.json, numbers.json, bindings.json, topics.json,
// names.json (the vectors of tools/{media,locator,number,binding,topic,name}-vectors.mjs for the release Type ids
// and the seed) and
// test/vectors/floor-plan.json (tools/gas-plan.mjs on gas/model.json, keyed "<target>/<schedule>"), and cross-checks
// the JS Files and Topics twin against the Solidity FilesTypes and TopicTypes through `forge script
// script/Genesis.s.sol --sig "profile(address)"` under each target's Foundry profile.
//
//   node tools/release.mjs [--skip-script 1] [--check 1 [--target t]]
//
// `--check 1 --target t` checks ONE target completely: artifacts/<t>/, deploy/<t>/plan.json, release/<t>/* and
// release.json's targets.<t> with its digest, and that this target's shared part (ids, ABIs, errors, layout id,
// limits, idCode, the shared generated documents) equals the committed shared block; FilesFinalValidator is compared
// with every other target the committed release records. A target named there but not built is a failure.
//
// Writing needs every target's builds (forge build and the AST build per target; tools/README.md). `--check 1` writes
// nothing: it regenerates every document in memory for each target whose build exists and fails when a committed file
// differs (release/errors.json, release/type-declarations.json, artifacts/<target>/*.json, the vectors and deploy/<target>/plan.json byte for byte;
// release/release.json without the facts of the machine and the moment: `source` and `machine`, and the targets not
// built here). CI runs it after the suites, so a push whose snapshot is stale against its own sources cannot merge.
// Without an AST build (CI) the immutable names are the manifest's and their offsets are checked against the build;
// the fixture's verify then reads every named immutable from the chain.
//
// Digest = sha256(release/release.json); a deployment copies it into its efs-deployment.json.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, release as osRelease } from "node:os";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { keccak256, toFunctionSelector } from "viem";
import { mediaVectors } from "./media-vectors.mjs";
import { locatorVectors } from "./locator-vectors.mjs";
import { numberVectors } from "./number-vectors.mjs";
import { bindingVectors } from "./binding-vectors.mjs";
import { topicVectors } from "./topic-vectors.mjs";
import { nameVectors } from "./name-vectors.mjs";
import { EMOJI_VECTORS, FOLD_DATA, NFC_VECTORS, emojiVectorsDocument, foldDataDocument, nfcVectorsDocument, unicodeRecord } from "./release-unicode.mjs";
import { GAS_MODEL_SCHEMA, firstUse, planVectors, plannedCaps, txGasCapOf } from "./gas-plan.mjs";
import { PAIRS, TARGETS, artifactsDirOf, astOutOf, buildEnvOf, outOf, parsePair, planPathOf, releaseDirOf, targetOfBuild } from "./targets.mjs";
import { SAME_CODE_UNITS, canonical, declarationsProblem, idCodeOf, joinParts, sameCodeProblems } from "./release-shared.mjs";
import { DECLARATIONS_FILE, declarationsDigest, declarationsText } from "./type-declarations.mjs";
import { chainNames, loadChain } from "./chains.mjs";
import { ABI_IDS, idFromSnapshot } from "./abi-id.mjs";
import { ARTIFACTS_MODE, ARTIFACTS_TARGET, AST_OUT, GAS_SCHEDULES, GLAMSTERDAM_FLOOR, LOCATOR_MAX, OUT, SOURCE_ROOT, UNITS, artifact, buildPlan, floorPrices, hasAst, immutableLayout, jsonable, limitsProfileId, parseArgs, planDocument, preflightDeclarations, root, toJSON, validate } from "./deploy-plan.mjs";

const o = parseArgs(process.argv.slice(2), ["skip-script", "check", "target", "part", "part-out"]);
const CHECK = !!o.check && o.check !== "0";
const sha256 = (buf) => `0x${createHash("sha256").update(buf).digest("hex")}`;
const git = (...args) => { try { return execFileSync("git", args, { cwd: root }).toString().trim(); } catch { return null; } };
const SHARED_DOCS = ["release/errors.json", DECLARATIONS_FILE, "test/vectors/media.json", "test/vectors/locators.json", "test/vectors/numbers.json", "test/vectors/bindings.json", "test/vectors/topics.json", "test/vectors/nfc.json", "test/vectors/fold.json", "test/vectors/emoji.json", "test/vectors/names.json", "test/vectors/floor-plan.json"];

if (!o.part) await parent();

/** The parent run: one child per target, the shared values joined (refused when they differ), then write or check. */
async function parent() {
  // --target t (with --check) checks that target only
  if (o.target) {
    assert.ok(TARGETS[o.target], `--target ${o.target}: one of ${Object.keys(TARGETS).join(", ")}`);
    assert.ok(CHECK, "--target checks one target; writing a release needs every target (drop --target)");
  }
  const built = Object.keys(TARGETS).filter((t) => (!o.target || t === o.target) && targetOfBuild(outOf(t)) === t);
  // a target named by --target is checked completely or the check fails: never a warning
  if (o.target && !built.includes(o.target)) {
    console.error(`release: --target ${o.target}: no ${o.target} build in ${outOf(o.target)}/, so nothing of it can be checked. Build it (tools/README.md "Regenerating a release", steps 1 and 2), then run this again.`);
    process.exit(1);
  }
  const missing = Object.keys(TARGETS).filter((t) => !built.includes(t));
  if (!CHECK && missing.length) {
    console.error(`release: no identity build for ${missing.join(", ")} (${missing.map((t) => `${outOf(t)}/`).join(", ")}); a release covers every target of compat/targets.json. Build each (tools/README.md "Regenerating a release"), then run this again.`);
    process.exit(1);
  }
  if (!built.length) { console.error("release: no target is built (forge build; tools/README.md)"); process.exit(1); }
  const tmp = mkdtempSync(join(tmpdir(), "efs-release-"));
  const parts = [];
  try {
    for (const t of built) {
      const out = join(tmp, `${t}.json`);
      const args = ["tools/release.mjs", "--part", t, "--part-out", out, ...(o["skip-script"] ? ["--skip-script", "1"] : [])];
      // The AST build the immutable names are read from: <out>/release-ast, a second compile whose bytes are
      // compared with the identity build's (`machine.reproducibility`). A CHECK of one target may name another
      // build that carries ASTs ($EFS_AST_DIR), so a job that built once with ASTs need not compile again; a
      // release is never written that way.
      const astDir = CHECK && built.length === 1 && process.env.EFS_AST_DIR ? process.env.EFS_AST_DIR : astOutOf(t);
      const env = { ...process.env, ...buildEnvOf(t), EFS_ARTIFACTS_DIR: outOf(t), EFS_AST_DIR: astDir };
      const r = spawnSync(process.execPath, args, { cwd: root, env, stdio: ["ignore", "inherit", "inherit"], timeout: 1_800_000 });
      if (r.status !== 0) { console.error(`release: the ${t} part failed (exit ${r.status ?? r.signal})`); process.exit(1); }
      parts.push(JSON.parse(readFileSync(out, "utf8")));
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  let joined;
  try { joined = joinParts(parts); } catch (e) { console.error(e.message); process.exit(1); }
  const { shared, targets, generated } = joined;
  const undeclared = declarationsProblem(generated);
  if (undeclared) { console.error(`release: ${undeclared}`); process.exit(1); }
  const { common } = parts[0];
  const dirty = git("status", "--porcelain");
  const manifest = {
    schema: "efs-contracts-release/2",
    version: "0.0.0-s1b.3-local",
    status: "local fixture release (not reviewed, not published)",
    source: { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), dirty: dirty ? dirty.split("\n").length : 0, standardJsonInputHash: null },
    // what a second machine cannot reproduce: never in a digest, never compared by --check
    machine: {
      buildPlatform: { os: platform(), osRelease: osRelease(), arch: arch() },
      foundry: (() => { try { return execFileSync("forge", ["--version"]).toString().split("\n")[0].trim(); } catch { return null; } })(),
      node: process.version,
      targets: Object.fromEntries(parts.map((p) => [p.target, p.machine])),
    },
    targetsFile: { path: "compat/targets.json", sha256: sha256(readFileSync(join(root, "compat/targets.json"))) },
    shared,
    ...common,
    chains: Object.fromEntries(chainNames().map((n) => { const c = loadChain(n); return [n, { path: `chains/${n}.json`, sha256: sha256(readFileSync(join(root, "chains", `${n}.json`))), chainId: c.chainId, target: c.target, schedule: c.schedule, pair: c.pair }]; })),
    vectors: Object.fromEntries(["vectors/layout.json", "test/vectors/ids.json", ...SHARED_DOCS.filter((p) => p.startsWith("test/vectors/"))].map((p) => [p, sha256(generated[p] !== undefined ? Buffer.from(generated[p]) : readFileSync(join(root, p)))])),
    targets,
  };
  const problems = validate(jsonable(manifest), "efs-contracts-release-2.schema.json");
  if (problems.length) { console.error(`release: the manifest does not match schemas/efs-contracts-release-2.schema.json:\n  ${problems.join("\n  ")}`); process.exit(1); }
  const releaseText = toJSON(jsonable(manifest));
  const drift = [];
  const warnings = [];
  const checked = new Set(built);
  // what --check compares: everything but the machine and the moment, and only the targets built here
  const stable = ({ source, machine, targets: ts, ...m }) => ({ ...m, ...Object.fromEntries(Object.entries(ts ?? {}).filter(([t]) => checked.has(t)).map(([t, v]) => [`targets.${t}`, v])) });
  const emit = (rel, text, cmp) => {
    if (!CHECK) { mkdirSync(dirname(join(root, rel)), { recursive: true }); return writeFileSync(join(root, rel), text); }
    const path = join(root, rel);
    if (!existsSync(path)) return drift.push(`${rel}: missing`);
    const have = readFileSync(path, "utf8");
    if (!cmp) { if (have !== text) drift.push(`${rel}: differs from the build`); return; }
    const [x, y] = [cmp(JSON.parse(have)), cmp(JSON.parse(text))];
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (canonical(x[k]) !== canonical(y[k])) drift.push(`${rel}: "${k}" differs from the build`);
  };
  for (const [rel, text] of Object.entries(generated)) emit(rel, text);
  emit("release/release.json", releaseText, stable);
  if (!CHECK) {
    const digest = sha256(readFileSync(join(root, "release/release.json")));
    console.log(`release: release/release.json (targets ${built.join(", ")}: ${parts.map((p) => `${p.target} ${Object.keys(p.block.contracts).length} units, ${p.summary}`).join("; ")}; ${Object.keys(generated).length} documents) digest ${digest}`);
    process.exit(0);
  }
  for (const t of built) {
    const dir = artifactsDirOf(t);
    const committed = existsSync(join(root, dir)) ? readdirSync(join(root, dir)).filter((f) => f.endsWith(".json")).map((f) => `${dir}/${f}`) : [];
    for (const f of committed) if (generated[f] === undefined) drift.push(`${f}: committed but no longer generated`);
    const plan = parts.find((p) => p.target === t);
    // each pair's reference gas table (tools/targets.mjs PAIRS reference) is measured, not generated; this checks only
    // that each creation it measured is the same code, by contract and runtime size
    for (const [key, pair] of Object.entries(PAIRS)) {
      if (pair.target !== t || !pair.reference.startsWith("deploy/")) continue;
      const refPath = join(root, pair.reference);
      if (!existsSync(refPath)) { warnings.push(`${pair.reference} (${key}) is missing: rehearse ${key} and copy its gas-table.json there (tools/RELEASE.md)`); continue; }
      const ref = JSON.parse(readFileSync(refPath, "utf8"));
      const relDigest = sha256(readFileSync(join(root, "release/release.json")));
      if (ref.releaseDigest !== relDigest) warnings.push(`${pair.reference} (${key}) was measured on release ${ref.releaseDigest ?? "(none named)"}; this release is ${relDigest}. efs-deploy will NOT use its state and execution split. Rerun the ${key} rehearsal on this release and copy its gas-table.json there (tools/RELEASE.md).`);
      for (const r of ref.steps ?? []) {
        const step = plan.steps.find((x) => x.id === r.id);
        if (!step) drift.push(`${pair.reference}: step ${r.id} is not in the ${t} plan: rerun the ${key} rehearsal and copy its gas-table.json there`);
        else if (step.kind === "CREATE2" && r.runtimeBytes !== undefined && (r.contract !== step.contract || r.runtimeBytes !== step.runtimeBytes)) drift.push(`${pair.reference}: ${r.id} measured ${r.contract} at ${r.runtimeBytes} bytes; the ${t} plan creates ${step.contract} at ${step.runtimeBytes}: rerun the ${key} rehearsal`);
      }
    }
    // the committed sample deployment of the target names this manifest and this target's plan
    const sample = join(root, releaseDirOf(t), "efs-deployment.json");
    for (const f of ["efs-deployment.json", "expected.json"]) if (!existsSync(join(root, releaseDirOf(t), f))) drift.push(`${releaseDirOf(t)}/${f}: missing (efs-fixture up --name sample --artifacts ${outOf(t)} --write-release; tools/README.md)`);
    if (existsSync(sample)) {
      const dep = JSON.parse(readFileSync(sample, "utf8"));
      if (dep.releaseDigest !== sha256(readFileSync(join(root, "release/release.json")))) drift.push(`${releaseDirOf(t)}/efs-deployment.json: releaseDigest is not sha256(release/release.json) (run \`efs-fixture up --name sample --artifacts ${outOf(t)} --write-release\`)`);
      if (dep.planHash !== plan.planHash) drift.push(`${releaseDirOf(t)}/efs-deployment.json: planHash is not the ${t} build's plan`);
    }
  }
  // one target checked alone: the units held to the same bytes on every target (FilesFinalValidator) are compared
  // with each other target the committed release records, as the join compares them when every target is built
  const committedRelease = JSON.parse(readFileSync(join(root, "release/release.json"), "utf8"));
  if (committedRelease.schema === "efs-contracts-release/2") {
    for (const [other, block] of Object.entries(committedRelease.targets ?? {})) {
      if (checked.has(other)) continue;
      const sameCode = Object.fromEntries(SAME_CODE_UNITS.filter((u) => block.contracts?.[u]).map((u) => [u, { runtimeCodehash: block.contracts[u].runtimeHash, initcodeHash: block.contracts[u].initcodeHash }]));
      for (const p of parts) drift.push(...sameCodeProblems([p, { target: `${other} (committed)`, sameCode }]).map((x) => `release/release.json: ${x}`));
    }
  }
  for (const w of warnings) console.error(`release: WARNING: ${w}`);
  for (const t of Object.keys(TARGETS).filter((x) => !checked.has(x) && (!o.target || x === o.target))) console.error(`release: WARNING: target ${t} was not checked: no build in ${outOf(t)}/`);
  if (drift.length) {
    console.error(`release: the committed snapshot does not match this build (${drift.length}):\n  ${drift.join("\n  ")}\nRegenerate it in the same push (tools/README.md "Regenerating a release").`);
    process.exit(1);
  }
  console.log(`release: the committed snapshot matches this build (targets ${built.join(", ")}; ${Object.keys(generated).length + 1} documents${parts.every((p) => p.machine.crossCheck.ran) ? "; FilesTypes/TopicTypes twin == forge script" : ""})`);
  process.exit(0);
}

// ---- the part of one target (`--part <target>`, run by the parent with that target's build) ------------------------
const TARGET = o.part;
assert.ok(TARGETS[TARGET], `--part ${TARGET}: one of ${Object.keys(TARGETS).join(", ")}`);
assert.ok(o["part-out"], "--part needs --part-out FILE");
assert.equal(ARTIFACTS_TARGET, TARGET, `--part ${TARGET}: ${OUT} is a ${ARTIFACTS_TARGET ?? "unknown"} build`);
/** A generated document of this part: `shared` (every target must generate it identically) or this target's own. */
const generated = { shared: {}, own: {} };
const emit = (rel, text) => { generated[SHARED_DOCS.includes(rel) ? "shared" : "own"][rel] = text; };
const generatedText = (rel) => generated.shared[rel] ?? generated.own[rel];
assert.equal(ARTIFACTS_MODE, "forge", `tools/release.mjs reads a Foundry build; ${OUT} is a ${ARTIFACTS_MODE} directory (unset EFS_ARTIFACTS_DIR)`);

const plan = await buildPlan();
// a target's size snapshot: test/snapshots/<target>/sizes.json where it has one, else the default target's
const SIZES = existsSync(join(root, `test/snapshots/${TARGET}/sizes.json`)) ? `test/snapshots/${TARGET}/sizes.json` : "test/snapshots/sizes.json";
const sizes = JSON.parse(readFileSync(join(root, SIZES), "utf8"));
const budgetOf = (name) => sizes.units.find((u) => u.name === name) ?? null;

// ---- per-unit facts ------------------------------------------------------------------------------------------------
const stepOf = (name) => plan.steps.find((s) => s.kind === "CREATE2" && s.contract === name);
const createdOf = (label) => plan.steps.find((s) => s.id === "G18").creates.find((c) => c.label === label);
const realmSpecific = new Set(["RealmGenesis", "PostingStore", "BitmapStore", "IndexReads", "RealmIndex", "RealmController", "TransparentUpgradeableProxy", "ProxyAdmin", "LensReader", "FilesPageReader", "TopicMineReader", "TopicEveryoneReader", "TopicLookupReader", "EfsWeb3Content", "EfsWeb3Gateway", "IndexDeployer"]);
const contracts = {};
let reproducible = 0;
for (const name of Object.keys(UNITS)) {
  const a = artifact(name);
  const imm = immutableLayout(name);
  if (hasAst(name)) reproducible++;
  const step = stepOf(name);
  const deployed = step ?? (name === "RealmController" ? createdOf("RealmController") : name === "ProxyAdmin" ? createdOf("LedgerProxyAdmin") : name === "TransparentUpgradeableProxy" ? createdOf("LedgerProxy") : null);
  const b = budgetOf(name);
  contracts[name] = {
    source: a.source,
    runtimeHash: keccak256(a.runtime), // the compiled runtime with every immutable slot zero
    deployedBytecodeHash: deployed?.runtimeCodehash ?? null, // with this release's immutables (plan step)
    initcodeHash: keccak256(a.bytecode),
    initcodeWithArgsHash: step?.initcodeHash ?? null,
    address: deployed?.address ?? null,
    realmSpecific: realmSpecific.has(name),
    planStep: step?.id ?? (deployed ? "G18" : null),
    immutables: imm,
    sizes: { runtime: (a.runtime.length - 2) / 2, initcode: (a.bytecode.length - 2) / 2, initcodeWithArgs: step?.initcodeBytes ?? null },
    budget: b ? { runtime: b.runtimeBudget, initcode: b.initcodeBudget } : null,
  };
  if (a.source.startsWith("src/profiles/")) assert.deepEqual(imm, [], `${name}: a profile contract must have no immutable references`);
}

// ---- the files the units were built from ---------------------------------------------------------------------------
const files = {};
for (const name of Object.keys(UNITS)) {
  const meta = JSON.parse(readFileSync(join(OUT, `${UNITS[name]}.sol`, `${name}.json`), "utf8")).metadata;
  for (const src of Object.keys(meta.sources)) files[src] ??= sha256(readFileSync(join(SOURCE_ROOT, src)));
}

// ---- the error catalog (design §5.6): file-level errors with the retry class in the trailing comment ----------------
const errors = {};
const walk = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith(".sol") ? [`${dir}/${e.name}`] : []));
for (const path of walk("src").sort()) {
  let doc = [];
  for (const line of readFileSync(join(root, path), "utf8").split("\n")) {
    const d = line.match(/^\/\/\/\s?(.*)$/);
    if (d) { doc.push(d[1].trim()); continue; }
    const m = line.match(/^error\s+(\w+)\(([^)]*)\);\s*(?:\/\/\s*(.*))?$/);
    const above = doc.join(" ");
    doc = [];
    if (!m) continue;
    const params = m[2].trim() ? m[2].split(",").map((p) => p.trim().split(/\s+/)) : [];
    const sig = `${m[1]}(${params.map(([t]) => t.replace(/^uint$/, "uint256")).join(",")})`;
    const comment = (m[3] ?? "").trim();
    const cls = comment.match(/^(none|reprepare|resubmit|wait)\b/)?.[1] ?? null;
    assert.ok(cls, `${path}: error ${m[1]} has no retry class (the trailing comment starts with none, reprepare, resubmit or wait)`);
    errors[toFunctionSelector(sig)] = { name: m[1], signature: sig, args: params.map(([t, n]) => ({ type: t, name: n ?? "" })), source: path, retryClass: cls, meaning: comment.replace(/^(none|reprepare|resubmit|wait)\b[:\s]*/, "") || above || null };
  }
}
const snap = JSON.parse(readFileSync(join(root, "test/snapshots/abi/Errors.json"), "utf8")).errors;
for (const [sel, sig] of Object.entries(snap)) assert.equal(errors[sel]?.signature, sig, `error catalog: ${sig} (${sel}) from test/snapshots/abi/Errors.json not reproduced`);
emit("release/errors.json", toJSON({ schema: "efs-errors/1", source: "src/**/*.sol file-level errors; retry class = the trailing comment's first word", errors: Object.fromEntries(Object.entries(errors).sort(([, x], [, y]) => (x.name < y.name ? -1 : 1))) }));

// ---- artifacts/: the deployable units' ABI (kernel = core ∪ apply ∪ ingress ∪ control fragments), bytecode, ids -----
const union = (names) => {
  const seen = new Map();
  for (const n of names) for (const item of artifact(n).abi) {
    const k = `${item.type} ${item.name ?? ""}(${(item.inputs ?? []).map((i) => i.type).join(",")})`;
    if (item.type === "constructor" && n !== names[0]) continue;
    if (!seen.has(k) && (n === names[0] || item.type === "event" || item.type === "error")) seen.set(k, item);
  }
  return [...seen.values()];
};
// RealmIndex answers every IIndexReads function at its address, the ones it does not implement through its fallback
// (forwarded to IndexReads by STATICCALL, design §10.1), so its artifact lists them too: callers see one ABI.
function withForwardedReads(abi, methodIdentifiers) {
  // the snapshot maps "0x<selector>" -> signature; solc's methodIdentifiers map signature -> "<selector>"
  const reads = JSON.parse(readFileSync(join(root, "test/snapshots/abi/IIndexReads.json"), "utf8"));
  const sigOf = (i) => `${i.name}(${(i.inputs ?? []).map((p) => p.type).join(",")})`;
  const ids = { ...methodIdentifiers };
  const extra = [];
  for (const item of reads.abi.filter((i) => i.type === "function")) {
    const sel = Object.entries(reads.methodIdentifiers).find(([, sig]) => sig === sigOf(item))?.[0];
    assert.ok(sel, `IIndexReads.${item.name}: no selector in the snapshot`);
    if (Object.values(methodIdentifiers).includes(sel.slice(2))) continue;
    extra.push(item);
    ids[sigOf(item)] = sel.slice(2);
  }
  return { abi: [...abi, ...extra], methodIdentifiers: Object.fromEntries(Object.entries(ids).sort(([x], [y]) => (x < y ? -1 : 1))) };
}
/** Per unit, sha256 of its ABI's canonical JSON: shared, so every target must produce the same. */
const abis = {};
for (const name of Object.keys(UNITS)) {
  const a = artifact(name);
  const raw = JSON.parse(readFileSync(join(OUT, `${UNITS[name]}.sol`, `${name}.json`), "utf8"));
  let abi = name === "LedgerCore" ? union(["LedgerCore", "LedgerApply", "LedgerIngress", "LedgerControl"]) : a.abi;
  let methodIdentifiers = raw.methodIdentifiers;
  if (name === "RealmIndex") ({ abi, methodIdentifiers } = withForwardedReads(abi, methodIdentifiers));
  abis[name] = sha256(canonical(abi));
  emit(`${artifactsDirOf(TARGET)}/${name}.json`, toJSON({ schema: "efs-artifact/1", name, source: a.source, abi, methodIdentifiers, bytecode: a.bytecode, deployedBytecode: a.runtime, immutables: contracts[name].immutables, storageLayout: "test/snapshots/layout/", interfaces: "test/snapshots/abi/" }));
}
// artifacts/<target>/index.json: what a deploy from artifacts/<target>/ alone needs besides the units (tools/deploy-plan.mjs "release" layout)
emit(`${artifactsDirOf(TARGET)}/index.json`, toJSON({ schema: "efs-artifacts-index/2", target: TARGET, evmVersion: TARGETS[TARGET].evmVersion, layoutId: plan.layoutId, hotAbiId: plan.hotAbiId, hotAbiIdString: plan.hotAbiIdString, units: Object.keys(UNITS), manifest: "release/release.json", manifestTarget: `targets.${TARGET}`, note: `each <Unit>.json is efs-artifact/1; a fixture deploys from this directory with \`efs-fixture up --artifacts ${artifactsDirOf(TARGET)} [--plan ${planPathOf(TARGET)}]\`` }));

// ---- test/vectors/media.json: media-type encodings and grammar verdicts for the release Type ids -------------------
emit("test/vectors/media.json", toJSON(mediaVectors(plan)));
// ---- test/vectors/locators.json: the locator law's verdicts, the efs/locators/1 spellings and encoded locations -----
emit("test/vectors/locators.json", toJSON(locatorVectors(plan)));
// ---- test/vectors/numbers.json: the binding number's shape law, signed numbers and builder encodings ---------------
emit("test/vectors/numbers.json", toJSON(numberVectors()));
// ---- test/vectors/bindings.json: the signed and the stored id of a CUSTOM Type's binding (design §9.3) ------------
emit("test/vectors/bindings.json", toJSON(bindingVectors()));
// ---- test/vectors/topics.json: the Topics grammars, refused code points, path ids, property keys and builders -----
emit("test/vectors/topics.json", toJSON(topicVectors(plan)));
// ---- test/vectors/nfc.json: words that are and are not their own NFC (the word rule's code 14) -------------------
// The generator's file (tools/unicode-tables.mjs), copied byte for byte so the vector directory holds everything a
// client checks itself against. At Unicode 18.0.0: 33,813 words, which are the 30,785 distinct strings of Unicode's
// conformance file (NormalizationTest.txt) that pass the word rule, 58 named cases (30 of them also conformance
// strings) and 3,000 seeded random words. Each answer is Unicode's: the conformance file's own columns, or a
// textbook NFC that passes every row of that file. None is the chain's check, which the generator holds to them
// (tools/unicode/README.md, "The NFC check"; tools/release-unicode.mjs).
emit(NFC_VECTORS.to, nfcVectorsDocument(root));
// ---- test/vectors/fold.json: the Unicode data a client folds and checks words with, off the chain -------------------
// The generator's fold.json, byte for byte (Unicode 18.0.0: NFKC_Casefold, decompositions, classes, compositions, white
// space, the refused sets of the word and text rules, the 93 code points left to a writer's SDK, the unassigned ranges).
// Not vectors: data. It sits here so that it is a release document under the digest, at a path a client can vendor.
emit(FOLD_DATA.to, foldDataDocument(root));
// ---- test/vectors/emoji.json: joiners, flags and emoji in a word (docs/design/emoji-ids.md) ------------------------
// The generator's emoji-vectors.json, byte for byte: stored words the chain admits, refuses with code 15 (a joiner or
// a flag's tag character out of context) or with code 7, and [typed, folded] pairs of the word fold, from every
// sequence of Unicode's three emoji files, named cases and a seeded random search.
emit(EMOJI_VECTORS.to, emojiVectorsDocument(root));
// ---- test/vectors/names.json: the files-name/3 grammar's verdicts, roles and record ids -----------------------------
emit("test/vectors/names.json", toJSON(nameVectors(plan)));

// ---- cross-check: the JS Files twin against the Solidity FilesTypes ------------------------------------------------
let scriptCheck = { ran: false };
if (!o["skip-script"]) {
  // under this target's Foundry profile (the parent's environment), so the script runs on this target's bytes
  const r = spawnSync("perl", ["-e", "alarm 900; exec @ARGV", "forge", "script", "script/Genesis.s.sol", "--sig", "profile(address)", plan.owner, "--json"], { cwd: root, env: { ...process.env, ...buildEnvOf(TARGET) }, encoding: "utf8", timeout: 900_000, maxBuffer: 64 << 20 });
  const line = r.stdout.split("\n").find((l) => l.startsWith('{"logs"'));
  assert.ok(line, `forge script produced no JSON result (exit ${r.status}): ${r.stderr.slice(-2000)}`);
  const returns = JSON.parse(line).returns;
  const ret = { 0: returns["0"], 1: returns["1"], 2: returns["2"], 3: returns["3"], refuseAll: returns.refuseAll ?? returns["4"], validator: returns.validator ?? returns["5"], validatorIdentity: returns.validatorIdentity ?? returns["6"] };
  const list = (v) => v.value.replace(/^\[|\]$/g, "").split(",").map((x) => x.trim().toLowerCase());
  const want = (k) => plan.profile.map((p) => p[k].toLowerCase());
  assert.deepEqual(list(ret["0"]), want("instance"), "script instances != JS");
  assert.deepEqual(list(ret["1"]), want("ruleInitcodeHash"), "script initcode hashes != JS");
  assert.deepEqual(list(ret["2"]), want("descriptor"), "script descriptors != JS twin");
  assert.deepEqual(list(ret["3"]), want("typeId"), "script Type ids != JS twin");
  assert.equal(ret.refuseAll.value.toLowerCase(), plan.addresses.refuseAllPolicy.toLowerCase(), "script RefuseAllPolicy");
  assert.equal(ret.validator.value.toLowerCase(), plan.addresses.filesFinalValidator.toLowerCase(), "script FilesFinalValidator");
  assert.equal(ret.validatorIdentity.value.toLowerCase(), plan.index.validatorIdentity.toLowerCase(), "script validator identity");
  scriptCheck = { ran: true, command: `forge script script/Genesis.s.sol --sig "profile(address)" ${plan.owner} --json`, equal: ["instances", "ruleInitcodeHashes", "descriptors", "typeIds", "refuseAll", "validator", "validatorIdentity"] };
}

// ---- named protocol constants, parsed from the Solidity sources (never a hand-typed twin) ---------------------------
const src = (rel) => readFileSync(join(root, rel), "utf8");
const block = (text, head, rel) => {
  const m = text.match(new RegExp(`\\n${head}[^{\\n]*\\{([\\s\\S]*?)\\n\\}`)); // a top-level block: its closing brace is in column 0
  assert.ok(m, `${rel}: \`${head}\` not found`);
  return m[1];
};
/** `NAME = <literal>` constants of a library: integers, `1 << n`, `type(uintN).max`, hex words and keccak256("…"). */
const libraryConstants = (rel, name) => {
  const out = {};
  for (const m of block(src(rel), `library ${name}`, rel).matchAll(/constant\s+(\w+)\s*=\s*([^;]+);/g)) {
    const e = m[2].trim();
    let k;
    if (/^[\d_]+$/.test(e)) out[m[1]] = Number(e.replaceAll("_", ""));
    else if ((k = e.match(/^1 << (\d+)$/))) out[m[1]] = 1 << Number(k[1]);
    else if ((k = e.match(/^type\(uint(\d+)\)\.max$/))) out[m[1]] = ((1n << BigInt(k[1])) - 1n).toString();
    else if (/^0x[0-9a-f]{64}$/.test(e)) out[m[1]] = e;
    else if ((k = e.match(/^keccak256\("([^"]+)"\)$/))) out[m[1]] = { preimage: k[1], id: keccak256(Buffer.from(k[1])) };
  }
  return out;
};
const enumCodes = (rel, name) => Object.fromEntries(block(src(rel).replace(/\/\/.*$/gm, ""), `enum ${name}`, rel).split(",").map((v, i) => [String(i), v.trim()]).filter(([, v]) => v));
const pick = (o, prefix) => Object.fromEntries(Object.entries(o).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
const ACTIONS = "src/interfaces/Actions.sol", RESULTS = "src/interfaces/Results.sol", FILES_LIB = "src/lib/EfsFiles.sol", FILES_PROFILE = "src/profiles/FilesProfile.sol", TOPIC_PROFILE = "src/profiles/TopicProfile.sol";
const vocabulary = src(RESULTS).match(/STATUS_VOCABULARY_ID = keccak256\("([^"]+)"\)/)?.[1];
assert.ok(vocabulary, `${RESULTS}: STATUS_VOCABULARY_ID not found`);
const efsFiles = libraryConstants(FILES_LIB, "EfsFiles"), filesProfile = libraryConstants(FILES_PROFILE, "FilesProfile");
const topicProfile = libraryConstants(TOPIC_PROFILE, "TopicProfile");
// The generated tables of the Topics rules (tools/unicode-tables.mjs): the two refused code point tables, the three
// tables of the word rule's NFC check, and the Unicode data files they were made from, by sha-256. The chain's
// copies must be the generator's output byte for byte, and every named input must be on disk as pinned
// (tools/release-unicode.mjs). The packed bytes of the refused tables are in test/vectors/topics.json.
const topicTables = unicodeRecord(root);
const constants = {
  note: "parsed from the sources in `from` at release time; the ids are keccak256 of the UTF-8 preimage. Value 0 of each enum is reserved and never returned.",
  from: [ACTIONS, RESULTS, FILES_LIB, FILES_PROFILE, TOPIC_PROFILE],
  actionKinds: libraryConstants(ACTIONS, "ActionKind"),
  capabilities: libraryConstants(ACTIONS, "Capability"),
  purposes: libraryConstants(ACTIONS, "Purpose"),
  status: { id: keccak256(Buffer.from(vocabulary)), preimage: vocabulary, codes: enumCodes(RESULTS, "Status") },
  coverage: { codes: enumCodes(RESULTS, "Coverage") },
  files: {
    form: pick(efsFiles, "FORM_"), contentCarrier: pick(Object.fromEntries(Object.entries(efsFiles).filter(([k]) => k !== "CARRIER_LOCATION")), "CARRIER_"), externalCarrier: { LOCATION: efsFiles.CARRIER_LOCATION },
    hashAlg: pick(efsFiles, "HASH_"), alias: pick(efsFiles, "ALIAS_"), targetKind: pick(filesProfile, "TARGET_"), lengthMax: filesProfile.LENGTH_MAX, sha256Empty: filesProfile.SHA256_EMPTY,
    // fixed by each rule's law, not a named constant: FilesContentRule / FilesExternalContentRule refusal code 4
    contentVersion: 1, externalVersion: 2,
    chunking: { id: "efs/chunking/1", chunkPayload: efsFiles.CHUNK_PAYLOAD, spec: "docs/LARGE-FILES.md" },
    mediaType: { maxLength: filesProfile.MEDIA_MAX, empty: "unknown", spec: "docs/LARGE-FILES.md \"Media types\"", vectors: "test/vectors/media.json" },
    // the rule's bound is a private constant, so it is not parsed: tools/deploy-plan.mjs LOCATOR_MAX, which
    // test/profiles/FilesLocatorVectors.t.sol holds to the rule's behaviour (that many bytes admitted, one more refused)
    locator: { maxLength: LOCATOR_MAX, spec: "docs/LARGE-FILES.md \"Carriers\"", vectors: "test/vectors/locators.json", convention: "efs/locators/1" },
  },
  topics: { wordMax: topicProfile.WORD_MAX, textMax: topicProfile.TEXT_MAX, refused: topicTables.refused, nfc: topicTables.nfc, unicodeSources: topicTables.unicodeSources, spec: "docs/DESIGN.md §12.5", vectors: "test/vectors/topics.json" },
};
for (const [k, n] of [["actionKinds", 9], ["capabilities", 10], ["purposes", 7]]) assert.equal(Object.keys(constants[k]).length, n, `constants.${k}: expected ${n} entries`);
assert.equal(constants.status.codes["12"], "LIMIT_EXCEEDED");
assert.deepEqual(constants.files.form, { INLINE: 0, CONTENT: 1 });
assert.deepEqual(constants.files.contentCarrier, { INLINE: 0, REMOTE: 1, SPAN: 2 });
assert.equal(constants.files.chunking.chunkPayload, 8160);
assert.equal(constants.files.locator.maxLength, 2048);
assert.equal(constants.topics.refused.word.bytes, 6 * constants.topics.refused.word.count);
assert.equal(constants.topics.refused.text.bytes, 6 * constants.topics.refused.text.count);
assert.equal(constants.topics.nfc.props.bytes, 9 * constants.topics.nfc.props.count);
assert.equal(constants.topics.nfc.pairs.bytes, 9 * constants.topics.nfc.pairs.count);
assert.equal(constants.topics.nfc.byComposite.count, constants.topics.nfc.pairs.count);
assert.equal(constants.topics.wordMax, 255);
assert.equal(constants.purposes.FOLDER.id, plan.index.units[0].purposeFilter ?? constants.purposes.FOLDER.id, "Purpose.FOLDER != the validator unit's purpose filter");

// ---- the planning gas model (gas/model.json, measured by tools/gas-model.mjs) and the joint envelope ----------------
// The Realm limits (64 actions, 16,384 body bytes) jointly allow a publication of about 28M gas, more than one
// transaction may carry under EIP-7825. The envelope says what one atomic publication realistically holds: the
// smallest of the gas budget and the two Realm limits, for a few named shapes, per fee schedule.
const MODEL = "gas/model.json";
const model = JSON.parse(src(MODEL));
assert.equal(model.schema, GAS_MODEL_SCHEMA, `${MODEL}: run \`pnpm run gas:model\` (${GAS_MODEL_SCHEMA} keys every per-pair figure "<target>/<schedule>")`);
const HEADROOM_PERCENT = model.planning.headroomPercent; // intrinsic gas, calldata and the model's own error
for (const k of ["maxActions", "maxBindsPerPublication", "maxBodyBytesPerPublication"]) assert.equal(model.planning.limits[k], plan.limits[k], `${MODEL}: planning.limits.${k} differs from the plan's limits`);
assert.ok(model.profiles["prague/prague"], `${MODEL}: no prague/prague profile; run \`pnpm run gas:model\``);
/** The floor prices a Realm on a schedule activates (tools/deploy-plan.mjs GAS_SCHEDULES, the single table). */
const floorOfSchedule = (schedule) => (schedule === "amsterdam" ? GLAMSTERDAM_FLOOR : { ...floorPrices(schedule), kernelTail: plan.limits.kernelTail });
assert.deepEqual(floorOfSchedule("prague"), { floorFreshGas: plan.limits.floorFreshGas, floorRewriteGas: plan.limits.floorRewriteGas, kernelTail: plan.limits.kernelTail }, "the plan's limits are not the prague schedule's floor prices");
// the floor inputs the model publishes are the ones this release's Realm activates on each pair's schedule (a stale
// model plans a wrong floor)
for (const [pair, p] of Object.entries(model.profiles)) {
  const { schedule } = parsePair(pair);
  assert.deepEqual(p.floor.workModel, plan.workModel, `${MODEL}: ${pair} floor.workModel differs from the plan's work model; run \`pnpm run gas:model\``);
  for (const [k, v] of Object.entries(floorOfSchedule(schedule))) assert.equal(p.floor.limits[k], v, `${MODEL}: ${pair} floor.limits.${k} differs from the ${schedule} schedule's (tools/deploy-plan.mjs GAS_SCHEDULES); run \`pnpm run gas:model\``);
}
/** The cap a pair is planned at: the protocol's, else the first of the caps the model plans it at. */
const capOf = (pair) => txGasCapOf(model, pair, plannedCaps(model, pair)?.[0]);
// ---- test/vectors/floor-plan.json: the planning rule's largest publication per shape (tools/gas-plan.mjs) ----------
emit("test/vectors/floor-plan.json", toJSON(planVectors(model)));
const SHAPES = {
  editSmall: { what: "edit a file: PUBLISH files-child/1 form 0 with 100 bytes of content, rebind HEAD", actions: 2, bodyBytes: 196 },
  edit1k: { what: "the same with 1,024 bytes of content", actions: 2, bodyBytes: 1120 },
  createSmall: { what: "create a file: CREATE, PUBLISH files-root/1 form 0 with 100 bytes, PUBLISH a 12-byte name, BIND HEAD, BIND FOLDER", actions: 5, bodyBytes: 176 },
  create1k: { what: "the same with 1,024 bytes of content", actions: 5, bodyBytes: 1100 },
  chunk: { what: "PUBLISH one 8,192-byte files-bytes/1 chunk (8,160 file bytes)", actions: 1, bodyBytes: 8192 },
  spanNode: { what: "PUBLISH one files-span/1 node", actions: 1, bodyBytes: 96 },
};
const publishCost = (c, type, bytes) => c.publishNew[type] + c.perWord * Math.ceil(bytes / 32) + c.perByte * bytes;
const shapeCost = (c) => ({
  editSmall: publishCost(c, "files-child/1 form 0", 196) + c.bindHeadRebind,
  edit1k: publishCost(c, "files-child/1 form 0", 1120) + c.bindHeadRebind,
  createSmall: c.create + publishCost(c, "files-root/1 form 0", 164) + publishCost(c, "files-name/3", 12) + c.bindHeadFresh + c.bindFolderFreshFile,
  create1k: c.create + publishCost(c, "files-root/1 form 0", 1088) + publishCost(c, "files-name/3", 12) + c.bindHeadFresh + c.bindFolderFreshFile,
  chunk: publishCost(c, "files-bytes/1", 8192),
  spanNode: publishCost(c, "files-span/1", 96),
});
/** The constants each shape's actions are priced by: its first use is paid once a publication (gas-plan firstUse). */
const SHAPE_KINDS = {
  editSmall: ["publishNew files-child/1 form 0", "bindHeadRebind"],
  edit1k: ["publishNew files-child/1 form 0", "bindHeadRebind"],
  createSmall: ["create", "publishNew files-root/1 form 0", "publishNew files-name/3", "bindHeadFresh", "bindFolderFreshFile"],
  create1k: ["create", "publishNew files-root/1 form 0", "publishNew files-name/3", "bindHeadFresh", "bindFolderFreshFile"],
  chunk: ["publishNew files-bytes/1"],
  spanNode: ["publishNew files-span/1"],
};
/** `capped`: the constants the cap applies to (all gas today; execution gas only under EIP-8037). */
const envelopeOf = (capped, total, txGasCap) => {
  const [costCapped, costTotal] = [shapeCost(capped), shapeCost(total)];
  return Object.fromEntries(Object.entries(SHAPES).map(([k, s]) => {
    // what one publication of this shape costs before its first unit: fixed and the first use of the shape's kinds
    const once = (c) => c.fixed + firstUse(c.first, SHAPE_KINDS[k]);
    const budget = Math.floor((txGasCap * (100 - HEADROOM_PERCENT)) / 100) - once(capped);
    const by = { gas: Math.floor(budget / costCapped[k]), maxActions: Math.floor(plan.limits.maxActions / s.actions), maxBodyBytesPerPublication: Math.floor(plan.limits.maxBodyBytesPerPublication / s.bodyBytes) };
    const count = Math.max(0, Math.min(...Object.values(by)));
    return [k, { count, boundBy: Object.keys(by).find((b) => by[b] === count), gasEach: Math.round(costTotal[k]), gasOfPublication: Math.round(once(total) + count * costTotal[k]) }];
  }));
};
const PAIR_STATUS = {
  "prague/prague": "mainnet and Sepolia today (Fusaka): the prague target's bytes on the prague schedule; the cap counts all gas",
  "prague/amsterdam": "EIP-8037/8038 (Glamsterdam): the prague target's bytes on the amsterdam schedule; the cap counts execution gas only, and the total must also fit the block",
  "shanghai/shanghai": "the shanghai target's bytes on a Shanghai chain (Humanode): no EIP-7825, the cap is the chain's own per-transaction limit (a parameter); the cap counts all gas",
};
const gasModel = {
  schema: model.schema, path: MODEL, sha256: sha256(readFileSync(join(root, MODEL))),
  note: "Planning only, keyed by (target, schedule) pair, \"<target>/<schedule>\": never apply one pair's constants on a chain running another (a chain's pair is its chains/<name>.json target and schedule, and its efs-deployment.json chain block). gas(publication) = fixed + Σ actions + first use (constants.first: once per distinct constant the actions are priced by, and once per class; gas/model.json method.firstUse) + laterProbe × the short-tier later statements' list-search probes (laterLists.probeRule); a new PUBLISH costs publishNew[type] + perWord × ceil(bodyBytes / 32) + perByte × bodyBytes. The constants carry the 21,000 intrinsic cost once (in fixed) and each action's calldata (gas/model.json note), so a caller adds neither. eth_estimateGas on the exact call stays the authority before sending.",
  pairs: Object.fromEntries(Object.entries(model.profiles).map(([pair, p]) => {
    const { target, schedule } = parsePair(pair);
    return [pair, {
      target, schedule, status: PAIR_STATUS[pair], hardforks: GAS_SCHEDULES[schedule].hardforks, txGasCap: model.planning.txGasCapBySchedule[pair],
      constants: p.constants, ...(p.split ? { executionGas: p.split.executionGas } : {}), floor: p.floor, maxAbsErrorPercent: p.maxAbsErrorPercent,
      ...(p.split ? { maxAbsExecutionErrorPercent: p.maxAbsExecutionErrorPercent } : {}),
    }];
  })),
  planning: model.planning,
  lists: model.lists,
  wordRule: model.wordRule,
  targetDelta: model.targetDelta,
  // the topic readers' call bounds (gas/model.json `reads`; the terms and rows stay in the model), keyed by pair
  reads: { callGasCap: model.reads.callGasCap, marginPercent: model.reads.marginPercent, recommended: Object.fromEntries(Object.entries(model.reads.schedules).map(([k, v]) => [k, v.recommended])) },
  envelope: {
    what: "how many of one shape fit one atomic publication, per pair: the smallest of the gas budget and the Realm limits maxActions and maxBodyBytesPerPublication. For user-facing messages; plan with the constants. A pair whose cap is a parameter is shown at the first cap the model plans it at (txGasCap here).",
    headroomPercent: HEADROOM_PERCENT,
    budgetRule: "floor(txGasCap × (100 − headroomPercent) / 100) − fixed − the first use of the shape's kinds, on the gas the cap counts",
    limits: { maxActions: plan.limits.maxActions, maxBodyBytesPerPublication: plan.limits.maxBodyBytesPerPublication },
    shapes: SHAPES,
    txGasCap: Object.fromEntries(Object.keys(model.profiles).map((pair) => [pair, capOf(pair)])),
    pairs: Object.fromEntries(Object.entries(model.profiles).map(([pair, p]) => [pair, envelopeOf(p.split ? p.split.executionGas : p.constants, p.constants, capOf(pair))])),
  },
};
assert.equal(gasModel.envelope.pairs["prague/prague"].chunk.count, 2, "two 8 KB chunks per publication is the release's stated envelope today");

const storeId = (name) => idFromSnapshot(root, ABI_IDS.find((e) => e.name === name));

// ---- release/type-declarations.json: the thirteen declarations, for any operator (docs/design/shared-type-declarations.md)
// The complete file from this target's own build, read back through the check an operator's deployment runs, before it
// is emitted. The join refuses targets that differ in any byte, and any digest but the pinned one (declarationsProblem).
const declarations = declarationsText(plan);
await preflightDeclarations({ text: declarations, name: DECLARATIONS_FILE });
emit(DECLARATIONS_FILE, declarations);

// ---- this target's part: the shared values, the target's own block, the facts of the machine ----------------------
const settings = artifact("LedgerCore").settings;
assert.equal(settings.evmVersion, TARGETS[TARGET].evmVersion, `${OUT}: evmVersion ${settings.evmVersion}, not target ${TARGET}'s ${TARGETS[TARGET].evmVersion}`);
const planDoc = planDocument(plan);
emit(planPathOf(TARGET), toJSON(planDoc));
const part = {
  target: TARGET,
  summary: `${Object.keys(files).length} source files, ${reproducible}/${Object.keys(UNITS).length} double-built identical${scriptCheck.ran ? ", FilesTypes twin == forge script" : ""}`,
  planHash: planDoc.planHash,
  // the id code (compat/id-code.json) from this target's Foundry build; the join refuses any that differs between targets
  idCode: idCodeOf(OUT, { fileOf: (u) => UNITS[u] ?? u, target: TARGET }),
  // FilesFinalValidator: no id carries its hash, but one review of its bytes must cover every target, so the join
  // holds it equal across targets too, reported on its own line (tools/release-shared.mjs SAME_CODE_UNITS)
  sameCode: idCodeOf(OUT, { fileOf: (u) => UNITS[u] ?? u, units: SAME_CODE_UNITS, target: TARGET }),
  steps: plan.steps.map(({ id, kind, contract, runtimeBytes }) => ({ id, kind, contract, runtimeBytes })),
  // every target must produce these identically (tools/release-shared.mjs SHARED_FIELDS)
  shared: {
    typeIds: plan.profile.map(({ type, typeId, descriptor }) => ({ type, typeId, descriptor })),
    hotAbiId: plan.hotAbiId,
    hotAbiIdName: plan.hotAbiIdString,
    limits: plan.limits,
    limitsProfileId: limitsProfileId(plan.limits),
    layoutId: plan.layoutId,
    abis,
    errors: { path: "release/errors.json", sha256: sha256(Buffer.from(generatedText("release/errors.json"))), count: Object.keys(errors).length },
    statusVocabularyId: constants.status.id,
    storeAbiIds: { posting: storeId("efs/posting-store/2"), bitmap: storeId("efs/bitmap-store/2") },
    abiIdRule: "keccak(name ‖ for each function sorted by selector: selector ‖ keccak(canonical output tuple)) (tools/abi-id.mjs)",
    indexProfiles: { physical: keccak256(Buffer.from("efs/index-layout/1:stores:inline-singleton:five-u48:live-bits-in-head")), callback: keccak256(Buffer.from("efs/index-callback/4:ordered-prefix:static-final:effect-24:refs")), build: keccak256(Buffer.from("efs/index-build/2:buildUnits:leaf-or-ancestor:resumable:progress@0:walk@2")) },
    declarationKey: plan.declarationKey,
    typeDeclarations: { path: DECLARATIONS_FILE, sha256: declarationsDigest(declarations) },
    privilegedRoles: { controllerOwner: plan.owner, proxyAdminsOwner: "the Realm's RealmController", steward: null, note: "the fixture key owns the controller; administrator power is total before freeze (SECURITY.md)" },
  },
  // the same in every part by construction (one gas/model.json, one set of sources); written once at the top level
  common: {
    constants,
    gasModel,
    abi: { interfaces: "test/snapshots/abi/", units: "artifacts/<target>/", note: "every target's units have the same ABI (shared.abis); the artifacts differ in bytecode" },
    dependencyRoot: null,
  },
  block: {
    evmVersion: settings.evmVersion,
    toolchain: { solc: artifact("LedgerCore").compiler.version, evmVersion: settings.evmVersion, optimizer: settings.optimizer, viaIR: settings.viaIR, bytecodeHash: settings.metadata?.bytecodeHash, cborMetadata: true, viem: JSON.parse(readFileSync(join(root, "node_modules/viem/package.json"), "utf8")).version, foundryProfile: TARGETS[TARGET].profile },
    files,
    contracts,
    profiles: {
      types: plan.profile.map(({ declarationSig, ...p }) => ({ ...p, declarationSig, grade: "NATIVE", wrapperVersion: 0 })),
      acceptors: { RefuseAllPolicy: { address: plan.addresses.refuseAllPolicy, codehash: contracts.RefuseAllPolicy.deployedBytecodeHash } },
      wrappers: [],
      index: { generation: 1, address: plan.index.address, runtimeCodehash: plan.index.runtimeCodehash, reads: plan.index.reads, manifestHash: plan.index.manifestHash, families: plan.index.families, units: plan.index.units, digestSpecs: plan.index.specs, workModel: plan.workModel, stores: { posting: plan.addresses.postingStore, bitmap: plan.addresses.bitmapStore } },
      readers: { lens: plan.readers.lens, filesPage: plan.readers.filesPage, topicMine: plan.readers.topicMine, topicEveryone: plan.readers.topicEveryone, topicLookup: plan.readers.topicLookup, web3Gateway: plan.gateway, directory: plan.addresses.readerDirectory, facets: { ledgerReads: plan.addresses.ledgerReads, ledgerViews: plan.addresses.ledgerViews } },
    },
    consumer: { pragmaFloor: "^0.8.27", tested: [{ solc: "0.8.27", viaIR: false, profile: "closure" }, { solc: artifact("LedgerCore").compiler.version, viaIR: true, evm: settings.evmVersion, profile: TARGETS[TARGET].profile }], remapping: "@efs/contracts/=src/" },
    artifacts: { path: `${artifactsDirOf(TARGET)}/`, index: `${artifactsDirOf(TARGET)}/index.json` },
    sizes: SIZES,
    deployPlan: { path: planPathOf(TARGET), planHash: planDoc.planHash, chainId: plan.chainId, genesis: plan.addresses.genesis, factory: plan.factory, note: "the plan of the default chain and salt: a template, since the chain id enters the execution set, the Realm id and the domain separator" },
    sample: { deployment: `${releaseDirOf(TARGET)}/efs-deployment.json`, expected: `${releaseDirOf(TARGET)}/expected.json` },
  },
  machine: {
    reproducibility: { builds: [OUT, AST_OUT].map((p) => relative(root, p)), unitsCompared: reproducible, runtimeAndInitcodeIdentical: reproducible === Object.keys(UNITS).length, note: "the AST build is a second full compile with the identity settings plus AST output; tools/deploy-plan.mjs refuses any unit whose bytes differ" },
    crossCheck: scriptCheck,
  },
  generated,
};
writeFileSync(o["part-out"], JSON.stringify(jsonable(part)));
