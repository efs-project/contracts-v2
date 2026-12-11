// SPDX-License-Identifier: MIT
// The chain profiles (chains/*.json) and the pair table (tools/targets.mjs): every profile is sound, names a measured
// pair, and holds no guessed value (a null has a note); the pair table matches compat/targets.json and the Foundry
// profiles; nothing in src/ or compat/ names a chain.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FINALITY_RULES, chainById, chainNames, chainProblems, isCommittedChain, loadChain, loadChains } from "../chains.mjs";
import { FACTORIES, GAS_SCHEDULES } from "../deploy-plan.mjs";
import { DEFAULT_TARGET, PAIRS, PAIR_KEYS, TARGETS, artifactTargetOf, measuredPairs, outOf, pairKey, parsePair, root, runEnv, targetOfSettings } from "../targets.mjs";

const read = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));

test("the four chain profiles load, each with a measured pair, and no two name one chain", () => {
  assert.deepEqual(chainNames(), ["humanode", "humanode-testnet5", "local", "sepolia"]);
  const all = loadChains();
  assert.deepEqual(Object.fromEntries(all.map((c) => [c.shortName, [c.chainId, c.pair]])), {
    humanode: [5234, "shanghai/shanghai"],
    "humanode-testnet5": [14853, "shanghai/shanghai"],
    local: [31337, "prague/prague"],
    sepolia: [11155111, "prague/amsterdam"],
  });
  for (const c of all) assert.ok(PAIRS[c.pair], `${c.shortName}: ${c.pair}`);
  assert.equal(chainById(14853).shortName, "humanode-testnet5");
  assert.equal(chainById(1), null);
  // the sample pack is a name only (the PM's ruling): local and Testnet 5 name the Humanode library, the others none
  assert.deepEqual(all.map((c) => [c.shortName, c.samplePack]), [["humanode", null], ["humanode-testnet5", "humanode-library"], ["local", "humanode-library"], ["sepolia", null]]);
  // a profile's file is found by name or path; anything else is refused with the known names
  assert.equal(loadChain("chains/sepolia.json").chainId, 11155111);
  assert.throws(() => loadChain("mainnet"), /no chain file .*known: humanode, humanode-testnet5, local, sepolia/);
});

test("a profile with a guess, a contradiction or a value the tools do not implement is refused", () => {
  const good = read("chains/humanode-testnet5.json");
  const bad = (edit, re) => {
    const d = structuredClone(good);
    edit(d);
    const p = chainProblems(d, "humanode-testnet5.json");
    assert.ok(p.some((x) => re.test(x)), `${re}: ${JSON.stringify(p)}`);
  };
  assert.deepEqual(chainProblems(good, "humanode-testnet5.json"), []);
  bad((d) => { d.blockGasLimit = null; delete d.notes.blockGasLimit; }, /blockGasLimit is null with no note/);
  bad((d) => { d.modules.biomapper.multicall3 = null; delete d.notes["modules.biomapper"]; }, /modules\.biomapper\.multicall3 is null with no note/);
  bad((d) => { d.schedule = "prague"; }, /the pair shanghai\/prague is not one tools\/targets\.mjs measures/);
  bad((d) => { d.target = "cancun"; }, /target/);
  bad((d) => { d.feeModel = { kind: "legacy" }; }, /feeModel\.kind/);
  bad((d) => { delete d.feeModel.baseFeeWei; }, /a fixed base fee names its value/);
  bad((d) => { d.txGasCap.protocol = true; }, /the shanghai schedule has no protocol cap/);
  bad((d) => { d.txGasCap.cap = 49_000_000; }, /above txGasCap\.toolCeiling/);
  bad((d) => { d.factory.address = FACTORIES.safe.address; }, /arachnid is at/);
  bad((d) => { d.factory.name = "create3"; }, /factory\.name create3/);
  bad((d) => { d.shortName = "testnet5"; }, /is not the file's name/);
  bad((d) => { d.notes["no.such.field"] = "x"; }, /names no field/);
  bad((d) => { d.rpcEstimateCap = 50_000_000; }, /rpcEstimateCap/);
  // when a mined step is done: every profile states its rule and the reason, and nothing falls out of a missing field
  bad((d) => { delete d.finality; }, /finality: the profile states no rule for when a mined step is done/);
  bad((d) => { delete d.notes.finality; }, /finality with no reason \(notes\.finality/);
  bad((d) => { d.finality = { rule: "instant" }; }, /finality\.rule: not in \["final","depth","undecided"\]/);
  bad((d) => { d.finality = { rule: "final" }; }, /finality\.waitSeconds undefined: the final rule names how long one wait may last/);
  bad((d) => { d.finality = { rule: "final", waitSeconds: 600, blocks: 2 }; }, /finality\.blocks: the final rule has no such field/);
  bad((d) => { d.finality = { rule: "final", waitSeconds: 600, tag: "safe" }; }, /finality\.tag: not a field of/);
  bad((d) => { d.finality = { rule: "depth" }; }, /finality\.blocks undefined: the depth rule names its depth in blocks/);
  bad((d) => { d.finality = { rule: "depth", blocks: -1 }; }, /finality\.blocks -1/);
  bad((d) => { d.finality = { rule: "depth", blocks: 0, waitSeconds: 60 }; }, /depth 0 waits for nothing/);
  bad((d) => { d.finality = { rule: "depth", blocks: 12 }; }, /a depth above 0 names how long one wait may last/);
  bad((d) => { d.finality = { rule: "undecided", blocks: 3 }; }, /finality\.blocks: the undecided rule has no such field/);
  for (const ok of [{ rule: "depth", blocks: 0 }, { rule: "depth", blocks: 12, waitSeconds: 900 }, { rule: "undecided" }]) {
    const d = structuredClone(good);
    d.finality = ok;
    assert.deepEqual(chainProblems(d, "humanode-testnet5.json"), [], JSON.stringify(ok));
  }
  // the rules as the four profiles state them: the two Humanode chains wait for the finalized block, a local chain
  // waits for nothing, and Sepolia's depth is not decided
  assert.deepEqual(Object.fromEntries(loadChains().map((c) => [c.shortName, c.finality])), {
    humanode: { rule: "final", waitSeconds: 600 },
    "humanode-testnet5": { rule: "final", waitSeconds: 600 },
    local: { rule: "depth", blocks: 0 },
    sepolia: { rule: "undecided" },
  });
  assert.deepEqual(FINALITY_RULES, ["final", "depth", "undecided"]);
  const sepolia = read("chains/sepolia.json");
  sepolia.txGasCap.cap = 30_000_000;
  assert.ok(chainProblems(sepolia).some((x) => /protocol cap is 16777216/.test(x)));
  // the schedule's protocol cap is the table's
  assert.equal(GAS_SCHEDULES.amsterdam.txGasCap, read("chains/sepolia.json").txGasCap.cap);
});

test("the pair table: one identity pair per target, each pair's run in its own directories", () => {
  assert.equal(DEFAULT_TARGET, "prague");
  assert.deepEqual(Object.keys(TARGETS), ["prague", "shanghai"]);
  assert.deepEqual(PAIR_KEYS, ["prague/prague", "prague/amsterdam", "shanghai/shanghai"]);
  assert.deepEqual([outOf("prague"), outOf("shanghai")], ["out", "out/shanghai"]);
  assert.deepEqual(parsePair("shanghai/shanghai"), { target: "shanghai", schedule: "shanghai" });
  assert.throws(() => parsePair("shanghai/prague"), /one of/);
  assert.equal(pairKey("prague", "amsterdam"), "prague/amsterdam");
  // no two runs share an output or a cache
  const outs = Object.values(PAIRS).map((p) => p.out);
  assert.equal(new Set(outs).size, outs.length);
  assert.equal(new Set(Object.values(PAIRS).map((p) => p.cache)).size, outs.length);
  // a run's environment drops the caller's overrides
  const env = runEnv("shanghai/shanghai", { PATH: "/bin", FOUNDRY_EVM_VERSION: "prague", FOUNDRY_OUT: "elsewhere" });
  assert.deepEqual(env, { PATH: "/bin", FOUNDRY_PROFILE: "shanghai" });
  assert.deepEqual(measuredPairs({ "skip-amsterdam": "1" }), ["prague/prague", "shanghai/shanghai"]);
  assert.deepEqual(measuredPairs({ target: "prague" }), ["prague/prague", "prague/amsterdam"]);
  assert.deepEqual(measuredPairs({ pairs: "shanghai/shanghai" }), ["shanghai/shanghai"]);
  // every target's Foundry profile is in foundry.toml with the target's EVM version and directories
  const toml = readFileSync(join(root, "foundry.toml"), "utf8");
  for (const [t, d] of Object.entries(TARGETS)) {
    if (d.profile === "default") continue;
    const section = toml.split(/^\[/m).find((s) => s.startsWith(`profile.${d.profile}]`));
    assert.ok(section, `foundry.toml has no [profile.${d.profile}]`);
    assert.match(section, new RegExp(`evm_version\\s*=\\s*"${d.evmVersion}"`));
    assert.match(section, new RegExp(`out\\s*=\\s*"${outOf(t)}"`));
  }
  // a build's target is read from its remapping and EVM version, which must agree
  assert.equal(targetOfSettings({ evmVersion: "shanghai", remappings: ["efs-target/=compat/target/shanghai/"] }), "shanghai");
  assert.equal(targetOfSettings({ evmVersion: "prague", remappings: ["efs-target/=compat/target/shanghai/"] }), null);
  assert.equal(targetOfSettings({ evmVersion: "prague", remappings: [] }), null);
  // the committed release artifacts say their target by their directory
  assert.equal(artifactTargetOf("artifacts/prague"), "prague");
});

test("no chain id or chain name in src/ or compat/", () => {
  const ids = loadChains().filter((c) => c.realNetwork).flatMap((c) => [String(c.chainId), `0x${c.chainId.toString(16)}`]);
  // a chain's name, not a path that happens to share it (src/ documents the shared path /humanode/ as an example)
  const names = [/sepolia/, /(?<![/\w])humanode(?![/\w])/, /testnet ?5/, ...loadChains().map((c) => new RegExp(c.name.toLowerCase()))];
  const walk = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
  const hits = [];
  for (const f of [...walk("src"), ...walk("compat")]) {
    const text = readFileSync(join(root, f), "utf8");
    for (const id of ids) if (new RegExp(`\\b${id}\\b`).test(text)) hits.push(`${f}: ${id}`);
    for (const n of names) if (n.test(text.toLowerCase())) hits.push(`${f}: ${n}`);
  }
  assert.deepEqual(hits, []);
});

test("deployable: required, true only for sepolia and humanode-testnet5, and false says why; a committed profile is a file of chains/", () => {
  const by = Object.fromEntries(loadChains().map((c) => [c.shortName, c]));
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([n, c]) => [n, c.deployable])), { humanode: false, "humanode-testnet5": true, local: false, sepolia: true });
  for (const c of Object.values(by)) if (!c.deployable) assert.ok(c.notes.deployable.startsWith("false: "), c.shortName);
  const { deployable: _d, file: _f, pair: _p, ...noGate } = by.sepolia;
  assert.ok(chainProblems(noGate, "sepolia.json").some((e) => /deployable/.test(e)), "deployable is required");
  const { file: _f2, pair: _p2, ...t5 } = by["humanode-testnet5"];
  const { deployable: _n, ...notes } = t5.notes;
  assert.deepEqual(chainProblems({ ...t5, deployable: false, notes }, "humanode-testnet5.json"), ["deployable false with no note (notes.deployable: why)"]);
  // the reviewed file, by name or by path, is committed; a copy elsewhere is not
  for (const c of Object.values(by)) assert.equal(isCommittedChain(c.file), true, c.shortName);
  assert.equal(isCommittedChain(loadChain(join(root, "chains", "sepolia.json")).file), true);
  const dir = mkdtempSync(join(tmpdir(), "efs-chain-copy-"));
  writeFileSync(join(dir, "sepolia.json"), readFileSync(join(root, "chains", "sepolia.json")));
  assert.equal(isCommittedChain(loadChain(join(dir, "sepolia.json")).file), false);
  rmSync(dir, { recursive: true, force: true });
});
