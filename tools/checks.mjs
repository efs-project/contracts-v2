// SPDX-License-Identifier: MIT
// Contributor policy checks (Node built-ins only). Run with `pnpm check` from the repository root.
//
// What this gate asserts, and why:
//   - pinned Node and Foundry so build identity is reproducible;
//   - the compiler identity policy (D1): solc 0.8.37, the build target's EVM version (compat/targets.json: `prague`
//     under the default and `ci` profiles, `shanghai` under `FOUNDRY_PROFILE=shanghai`), `bytecode_hash = "none"`
//     with the CBOR trailer kept, so a rule's codehash (and therefore a Type id) never changes because a comment,
//     a path or a remapping changed;
//   - every original Solidity and tooling source carries the MIT SPDX header (compat/ included);
//   - dependency pins in soldeer.lock match the documented versions and their licenses are retained;
//   - the import direction between src/ layers (core/layout/ may be imported only by core/, control/, index/
//     and the two read facets; the consumer closure imports only itself, and nothing from `efs-target/`; no
//     src/ file imports `efs-target/Target.sol`);
//   - raw-slot reads (extsload/exttload) forbidden in profiles/, periphery/ and non-facet readers;
//   - the target seam (docs/design/compat-targets.md §6): with comments stripped, TLOAD, TSTORE, MCOPY, BLOBHASH,
//     BLOBBASEFEE and the `transient` keyword appear only under compat/impl/ (and in test/ files the shanghai
//     profile skips); no chain name or chain id under src/ or compat/, comments included;
//   - opcode lints over the built ingress (zero-write) and apply (no external call) artifacts, when present;
//   - the bytes gate: no src/ unit of the target's build reaches an opcode the target lacks (runtime and creation
//     code), when built;
//   - the id-bearing units of compat/id-code.json (the 13 rules, DescribedTypeRule) and FilesFinalValidator have the
//     same runtime and creation code on every target, when both are built;
//   - profile rules carry no immutable references (identical Type ids on every Realm).
// Flags: `--built` (after the build: the artifact checks must have run); `--all-targets` (with `--built`: the
// cross-target id-code check must have run, so those units must be built on every target).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codeBytes, missingOpcodes, reachable } from "./opcodes.mjs";
import { compareIdCode } from "./id-code.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const pinnedNode = read(".node-version").trim();
assert.equal(process.versions.node, pinnedNode, "use the pinned Node runtime for contributor tooling");

const command = (args, profile) => {
  const env = { ...process.env };
  if (profile !== undefined) env.FOUNDRY_PROFILE = profile;
  const r = spawnSync("forge", args, { cwd: root, encoding: "utf8", env });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, `forge ${args.join(" ")}\n${r.stdout}${r.stderr}`);
  return r.stdout;
};
const forgeVersion = command(["--version"]).split("\n")[0].trim();
assert.equal(forgeVersion, `forge Version: ${read(".foundry-version").trim()}`);
const config = JSON.parse(command(["config", "--json"]));

// The build target this run checks: the one whose profile is FOUNDRY_PROFILE; `ci` is the default profile with extra
// compiler outputs only (foundry.toml), so it checks the default target.
const targets = JSON.parse(read("compat/targets.json"));
const profileName = process.env.FOUNDRY_PROFILE || "default";
const targetName = Object.keys(targets).find((t) => targets[t].profile === (profileName === "ci" ? "default" : profileName));
assert.ok(targetName, `FOUNDRY_PROFILE=${profileName} is not a build target's profile (compat/targets.json)`);
const target = targets[targetName];
const outDir = config.out;
assert.equal(config.solc, "0.8.37");
assert.equal(config.evm_version, target.evmVersion, `the ${targetName} target builds for EVM ${target.evmVersion}`);
assert.equal(config.bytecode_hash, "none", "identity policy D1: no metadata hash in runtime bytes");
assert.equal(config.cbor_metadata, true, "identity policy D1: keep the 3-byte solc version trailer");
assert.equal(config.via_ir, true);
assert.equal(config.optimizer_runs, 200);

const files = (dir) =>
  existsSync(join(root, dir))
    ? readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(`${dir}/${e.name}`) : [`${dir}/${e.name}`])
    : [];

// SPDX headers on every original source. Vendored third-party code must live under src/periphery/vendor/
// with its own license files and is exempt here.
const original = [...files("src"), ...files("test"), ...files("script"), ...files("tools"), ...files("examples"), ...files("compat")]
  .filter((p) => /\.(?:mjs|sol)$/.test(p) && !p.startsWith("src/periphery/vendor/"));
for (const path of original) {
  assert.ok(read(path).startsWith("// SPDX-License-Identifier: MIT"), `${path}: missing MIT SPDX header`);
}

// Dependency pins and retained licenses.
const pins = {
  "forge-std": "1.17.0",
  "@openzeppelin-contracts": "5.6.1",
  "@openzeppelin-contracts-upgradeable": "5.6.1",
};
const lock = read("soldeer.lock");
for (const [name, version] of Object.entries(pins)) {
  assert.match(lock, new RegExp(`name = "${name.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}"\\s+version = "${version.replace(/\./g, "\\.")}"`), `${name} ${version} missing from soldeer.lock`);
  const notices = read("THIRD_PARTY_NOTICES.md");
  assert.ok(notices.includes(`${name}`) && notices.includes(version), `THIRD_PARTY_NOTICES.md must name ${name} ${version}`);
}
assert.ok(existsSync(join(root, "dependencies/forge-std-1.17.0/LICENSE-MIT")));
assert.ok(existsSync(join(root, "dependencies/forge-std-1.17.0/LICENSE-APACHE")));
assert.ok(existsSync(join(root, "licenses/openzeppelin-contracts-5.6.1-LICENSE.txt")));
assert.ok(existsSync(join(root, "licenses/openzeppelin-contracts-upgradeable-5.6.1-LICENSE.txt")));
// Unicode's data files are redistributed under its licence: the notice stays beside them and is named in the notices.
for (const version of readdirSync(join(root, "tools/unicode"), { withFileTypes: true }).filter((e) => e.isDirectory() && /^\d+\.\d+\.\d+$/.test(e.name)).map((e) => e.name)) {
  assert.ok(existsSync(join(root, `tools/unicode/${version}/LICENSE-UNICODE.txt`)), `tools/unicode/${version}/ holds Unicode's data files without LICENSE-UNICODE.txt`);
  assert.ok(read(`tools/unicode/${version}/LICENSE-UNICODE.txt`).startsWith("UNICODE LICENSE V3\n"), `tools/unicode/${version}/LICENSE-UNICODE.txt is not Unicode's licence notice`);
  assert.ok(read("THIRD_PARTY_NOTICES.md").includes(`tools/unicode/${version}/LICENSE-UNICODE.txt`), `THIRD_PARTY_NOTICES.md must name tools/unicode/${version}/LICENSE-UNICODE.txt`);
}

// Import direction inside src/ (periphery -> profiles -> readers -> {core,types,index} -> lib -> interfaces).
// interfaces/ and lib/ import nothing else from src/; the consumer closure (interfaces + lib) stays free of
// OpenZeppelin and transient storage; readers and index never import core/; nothing in src/ imports test code.
const layer = (p) => p.split("/")[1];
const rank = { interfaces: 0, lib: 1, core: 2, types: 2, index: 2, control: 2, readers: 3, profiles: 4, periphery: 5 };
const closure = new Set(["interfaces", "lib"]);
for (const path of files("src").filter((p) => p.endsWith(".sol") && !p.startsWith("src/periphery/vendor/"))) {
  const source = read(path);
  const from = layer(path);
  if (!(from in rank)) continue;
  for (const m of source.matchAll(/import\s+(?:[^"';]*?from\s+)?["']([^"']+)["']/g)) {
    const target = m[1];
    assert.ok(!/forge-std|\/test\/|examples\//.test(target), `${path} imports test or example code (${target})`);
    if (closure.has(from)) {
      assert.ok(!/openzeppelin/.test(target), `${path}: the consumer closure must not depend on OpenZeppelin`);
    }
    const resolved = target.startsWith(".") ? resolve(dirname(path), target).replace(root + "/", "") : null;
    if (resolved && resolved.startsWith("src/")) {
      const to = layer(resolved);
      assert.ok(to in rank, `${path} imports unknown layer ${to}`);
      assert.ok(rank[to] <= rank[from], `${path} (${from}) must not import ${resolved} (${to})`);
      if (to === "core") {
        const isLayout = resolved.startsWith("src/core/layout/");
        const layoutImporters = ["core", "control", "index"];
        const facet = /^src\/readers\/(LedgerReads|LedgerViews)\.sol$/.test(path);
        if (isLayout) assert.ok(layoutImporters.includes(from) || facet, `${path}: only core/, control/, index/ and the two facets may import core/layout/`);
        else assert.ok(["core", "control"].includes(from), `${path}: only core/ and control/ may import core/ (except core/layout/)`);
      }
      if (closure.has(from)) assert.ok(closure.has(to), `${path}: the consumer closure imports outside itself`);
      if (closure.has(from) && !path.startsWith("src/interfaces/internal/")) assert.ok(!resolved.startsWith("src/interfaces/internal/"), `${path}: the consumer closure must not import the kernel-internal interfaces`);
    }
  }
  if (closure.has(from)) assert.ok(!/\btransient\b|\btstore\(|\btload\(/.test(stripComments(source)), `${path}: the consumer closure must not use transient storage`);
  // The target seam: the consumer closure (src/interfaces/, src/lib/Keys.sol) builds the same on every target with no
  // remapping, and Target.sol is for tests only.
  for (const m of source.matchAll(/import\s+(?:[^"';]*?from\s+)?["']([^"']+)["']/g)) {
    if (!m[1].startsWith("efs-target/")) continue;
    assert.ok(m[1] !== "efs-target/Target.sol", `${path}: src/ must not import efs-target/Target.sol (tests only)`);
    assert.ok(from !== "interfaces" && path !== "src/lib/Keys.sol", `${path}: the consumer closure must not import ${m[1]}`);
  }
}

// The target seam (docs/design/compat-targets.md §6). Opcodes some target lacks are written only in compat/impl/, one
// file per implementation; everything else takes them through `efs-target/`. A test file that imports an
// implementation the shanghai profile cannot compile must be in that profile's `skip` list (and may then name them).
const shanghaiSkips = JSON.parse(command(["config", "--json"], targets.shanghai.profile)).skip ?? [];
const skippedOnShanghai = (path) => shanghaiSkips.some((g) => {
  const re = new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*") + "$");
  return re.test(path);
});
const gated = /\btload\s*\(|\btstore\s*\(|\bmcopy\s*\(|\btransient\b|\bblobhash\s*\(|\bblobbasefee\s*\(/;
const seamSources = [...files("src"), ...files("test"), ...files("script"), ...files("compat/target")].filter((p) => p.endsWith(".sol"));
for (const path of seamSources) {
  if (path.startsWith("test/compat/") && skippedOnShanghai(path)) continue;
  const hit = stripComments(read(path)).match(gated);
  assert.ok(!hit, `${path}: "${hit?.[0]}" is allowed only under compat/impl/ (take it through efs-target/)`);
}
// Chains live in chains/*.json; nothing under src/ or compat/ names one, comments included.
const chainWords = /humanode|sepolia|mainnet|\b14853\b|\b5234\b|\b11155111\b/i;
for (const path of [...files("src"), ...files("compat")].filter((p) => /\.(?:sol|json)$/.test(p))) {
  const hit = read(path).match(chainWords);
  assert.ok(!hit, `${path}: names a chain ("${hit?.[0]}"); chains live in chains/*.json`);
}

// A chain id is kept whole or not at all (issue 46): `block.chainid` is a full word and a Realm keeps 64 bits, so the
// only cast allowed under src/ is on a revert line, where it fills an error word and nothing is kept. Anything that
// keeps the id takes it through ChainIds.fit64. No test can run a genesis on a wider chain id (the test EVM's own is
// 64 bits wide), so this rule is what fails when the cast comes back.
for (const path of files("src").filter((p) => p.endsWith(".sol"))) {
  const lines = stripComments(read(path)).split("\n");
  lines.forEach((line, i) => {
    if (/uint(?!256\b)\d+\s*\(\s*block\.chainid\s*\)/.test(line)) assert.ok(/\brevert\b/.test(line), `${path}:${i + 1}: block.chainid is cast and kept; take it through ChainIds.fit64 (a cast is allowed only on a revert line)`);
  });
}

// The call-site guard (issues 45 and 54): every entry point of a consumer library held to it (each `internal`
// function) has one contract in the library's file under test/callers/, named for it, whose one function makes the
// one call. Those contracts are what CI compiles with and without via-IR, so an entry point missing here is an entry
// point nobody has shown a consumer can call on both code generators.
for (const [name, callersPath] of [["EfsFolders", "test/callers/EfsFoldersCallers.sol"], ["BindingIds", "test/callers/BindingIdsCallers.sol"]]) {
  const library = stripComments(read(`src/lib/${name}.sol`));
  const entryPoints = [...library.matchAll(/\bfunction\s+(\w+)\s*\(([^)]*)\)([^{;]*)/g)].filter((m) => /\binternal\b/.test(m[3])).map((m) => m[1]);
  assert.ok(entryPoints.length > 0, `src/lib/${name}.sol: no internal function found`);
  const callers = stripComments(read(callersPath));
  const contracts = new Map([...callers.matchAll(/\bcontract\s+Calls_(\w+)\s*\{([\s\S]*?)\n\}/g)].map((m) => [m[1], m[2]]));
  const calls = new RegExp(`\\b${name}\\.(\\w+)\\s*\\(`, "g");
  for (const entry of entryPoints) {
    const body = contracts.get(entry);
    assert.ok(body !== undefined, `${callersPath}: no contract Calls_${entry} for ${name}.${entry}`);
    assert.equal((body.match(/\bfunction\b/g) ?? []).length, 1, `${callersPath}: Calls_${entry} has one function, the one call`);
    assert.deepEqual([...body.matchAll(calls)].map((m) => m[1]), [entry], `${callersPath}: Calls_${entry} calls ${name}.${entry} and nothing else of the library`);
  }
  for (const entry of contracts.keys()) assert.ok(entryPoints.includes(entry), `${callersPath}: Calls_${entry} names no entry point of ${name}`);
}

// Raw-slot reads are the proof-able floor for the two facets, the index, the decoder and the SDK — and
// forbidden in profiles/ and in every other reader (design §5.3, decision 30).
for (const path of files("src").filter((p) => p.endsWith(".sol"))) {
  const facet = /^src\/readers\/(LedgerReads|LedgerViews)\.sol$/.test(path);
  const banned = path.startsWith("src/profiles/") || (path.startsWith("src/readers/") && !facet) || path.startsWith("src/periphery/");
  if (banned) assert.ok(!/\bextsload(Batch)?\s*\(|\bexttload\s*\(/.test(stripComments(read(path))), `${path}: extsload/exttload are forbidden here (read the Etched hot getters or the facets)`);
}

// Opcode lints over built artifacts (design I3, §3.1 row 2): the zero-write ingress and the apply delegate, in the
// target's own out/ directory. The reachability rule is CodeScan's (tools/opcodes.mjs).
const forbiddenIn = {
  "LedgerIngress.sol/LedgerIngress.json": { SSTORE: 0x55, TSTORE: 0x5d, CREATE: 0xf0, CALLCODE: 0xf2, DELEGATECALL: 0xf4, CREATE2: 0xf5, SELFDESTRUCT: 0xff },
  "LedgerApply.sol/LedgerApply.json": { CREATE: 0xf0, CALL: 0xf1, CALLCODE: 0xf2, DELEGATECALL: 0xf4, CREATE2: 0xf5, STATICCALL: 0xfa, SELFDESTRUCT: 0xff },
};
const pendingLints = [];
for (const [unit, forbidden] of Object.entries(forbiddenIn)) {
  const artifact = `${outDir}/${unit}`;
  if (!existsSync(join(root, artifact))) { pendingLints.push(artifact); continue; }
  const code = codeBytes(JSON.parse(read(artifact)).deployedBytecode.object);
  const byName = Object.fromEntries(Object.entries(forbidden).map(([n, op]) => [op, n]));
  const [hit] = reachable(code, Object.values(forbidden));
  assert.ok(!hit, `${artifact}: forbidden opcode ${byName[hit?.op]} at pc ${hit?.pc}`);
}

/** The artifacts of src/ units in one out/ directory (its own `<File>.sol/<Contract>.json`, not a nested profile's),
 *  with the source path each was compiled from. */
const srcUnits = (dir) => {
  if (!existsSync(join(root, dir))) return [];
  const units = [];
  for (const d of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (!d.isDirectory() || !d.name.endsWith(".sol")) continue;
    for (const f of readdirSync(join(root, dir, d.name))) {
      if (!f.endsWith(".json")) continue;
      const path = `${dir}/${d.name}/${f}`;
      let art;
      try { art = JSON.parse(read(path)); } catch { continue; }
      const ct = art?.metadata?.settings?.compilationTarget;
      const src = art?.ast?.absolutePath ?? (ct ? Object.keys(ct)[0] : undefined);
      if (src && String(src).startsWith("src/")) units.push({ path, src: String(src), name: f.replace(/\.json$/, ""), art });
    }
  }
  return units;
};
const units = srcUnits(outDir);

// Profile rules carry no immutables, so their Type ids are identical on every Realm and chain (design §5.10).
let profilesChecked = 0;
for (const { path, src, art } of units) {
  if (!src.startsWith("src/profiles/")) continue;
  profilesChecked++;
  const refs = art.deployedBytecode?.immutableReferences ?? {};
  assert.deepEqual(refs, {}, `${path}: a profile rule must have no immutable references`);
}

// The bytes gate (docs/design/compat-targets.md §6): no src/ unit of this target's build reaches, in its runtime or its
// creation code, an opcode the target lacks. This sees what solc and OpenZeppelin emit, which the source gate cannot.
const missing = missingOpcodes(target);
let unitsGated = 0;
for (const { path, art } of units) {
  for (const [part, object] of [["runtime", art.deployedBytecode?.object], ["creation", art.bytecode?.object]]) {
    const code = codeBytes(object);
    if (code.length === 0) continue;
    const [hit] = reachable(code, missing);
    assert.ok(!hit, `${path}: the ${targetName} target lacks opcode 0x${hit?.op.toString(16)}, reachable at pc ${hit?.pc} of its ${part} code`);
  }
  unitsGated++;
}

// Code whose hash enters a chain-free id is the same bytes on every target (docs/design/compat-targets.md §4): the units
// of compat/id-code.json (the 13 rules: runtime hash = the rule codehash, creation code hash = the descriptor's
// auxHash; DescribedTypeRule: its runtime hash is in every STRUCTURAL and CUSTOM Type id), runtime AND creation code.
// FilesFinalValidator is held to the same rule though no id carries its hash: one review of its bytes then covers
// every chain. Each target's out/ directory is its profile's; the check runs when every target has these units built
// (a CI job may build only them under another profile for it).
const idCode = JSON.parse(read("compat/id-code.json"));
const idUnits = [...idCode.units, "FilesFinalValidator"];
const outs = Object.fromEntries(Object.entries(targets).map(([t, x]) =>
  [t, join(root, t === targetName ? outDir : JSON.parse(command(["config", "--json"], x.profile)).out)]));
const { pending: pendingIds, mismatches } = compareIdCode(outs, idUnits);
for (const m of mismatches) {
  assert.fail(`${m.unit}: the ${m.part} code differs between the ${m.a} and ${m.b} targets (compat/id-code.json: code whose hash enters an id must be the same bytes on every target)`);
}
const pendingRules = pendingIds.map((p) => `${p.unit} (${p.targets.join(", ")})`);

// `--built` is for a run AFTER the build (CI's second invocation): the artifact checks above must actually have run.
// Without it a missing artifact is only reported as pending, so the source checks can run before anything is built.
if (process.argv.includes("--built")) {
  assert.equal(pendingLints.length, 0, `--built: opcode lints did not run for ${pendingLints.join(", ")} (build first)`);
  assert.ok(profilesChecked > 0, "--built: no profile artifact was checked for immutables (build first)");
  assert.ok(unitsGated > 0, `--built: no src/ unit in ${outDir} for the ${targetName} bytes gate (build first)`);
  if (process.argv.includes("--all-targets")) {
    assert.equal(pendingRules.length, 0, `--all-targets: id code not compared for ${pendingRules.join(", ")} (build the compat/id-code.json units and FilesFinalValidator on every target)`);
  }
}

const sources = files("src").filter((p) => p.endsWith(".sol")).length;
console.log(`checks: Node ${process.versions.node}; ${forgeVersion}; solc ${config.solc}; target ${targetName} (profile ${profileName}, out ${outDir}); EVM ${config.evm_version}; bytecode_hash ${config.bytecode_hash}`);
console.log(`checks: ${sources} production Solidity sources; ${original.length} original sources with MIT headers; pins ${Object.entries(pins).map(([n, v]) => `${n}@${v}`).join(", ")}`);
console.log(`checks: opcode lints ${Object.keys(forbiddenIn).length - pendingLints.length} run, ${pendingLints.length} pending (${pendingLints.map((a) => a.split("/").at(-2)).join(", ") || "none"}); ${profilesChecked} profile artifacts checked for immutables`);
console.log(`checks: bytes gate (${targetName}, missing ${target.missingOpcodes.join(" ") || "none"}) over ${unitsGated} src/ units; id code (runtime and creation) across ${Object.keys(targets).join(" and ")}: ${idUnits.length - pendingRules.length} units compared, ${pendingRules.length ? `pending (${pendingRules.length})` : "none pending"}`);
