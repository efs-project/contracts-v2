// SPDX-License-Identifier: MIT
// tools/release-shared.mjs: a release over several targets is written only when every target agrees on the shared
// values (Type ids, hot ABI id, limits profile id, layout id, ABIs, errors) and on the id code (compat/id-code.json:
// the same runtime and creation code on every target). Each refusal is proved with a doctored input.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { keccak256 } from "viem";
import { COMMON_FIELDS, ID_CODE_FILE, SAME_CODE_UNITS, SHARED_FIELDS, declarationsProblem, idCodeOf, idCodeUnits, joinParts, targetDigest } from "../release-shared.mjs";
import { root, targetOfBuild } from "../targets.mjs";
import { DECLARATIONS_FILE, declarationsDigest, declarationsText } from "../type-declarations.mjs";

const units = idCodeUnits();
/** A unit's code, made up but well formed: the test changes one byte of it. */
const code = (u, kind) => `0x${Buffer.from(`${kind}:${u}`).toString("hex")}`;
const idCodeFrom = (runtime, creation) => Object.fromEntries(units.map((u) => [u, { runtimeCodehash: keccak256(runtime(u)), initcodeHash: keccak256(creation(u)), runtimeBytes: (runtime(u).length - 2) / 2 }]));
const flipLastByte = (hex) => `${hex.slice(0, -2)}${(parseInt(hex.slice(-2), 16) ^ 1).toString(16).padStart(2, "0")}`;
const sharedOf = () => ({ typeIds: [{ type: "files-root/1", typeId: `0x${"11".repeat(32)}` }], hotAbiId: `0x${"22".repeat(32)}`, hotAbiIdName: "efs/hot", limits: { maxActions: 64 }, limitsProfileId: `0x${"33".repeat(32)}`, layoutId: `0x${"44".repeat(32)}`, abis: { LedgerCore: `0x${"55".repeat(32)}` }, errors: { count: 3 } });
const commonOf = () => ({ constants: { status: { id: `0x${"66".repeat(32)}` }, maxActions: 64 }, gasModel: { schema: "efs-gas-model/4", sha256: "77".repeat(32) }, abi: { units: "artifacts/<target>/" }, dependencyRoot: null });
const part = (target, over = {}) => ({
  target,
  shared: sharedOf(),
  common: commonOf(),
  idCode: idCodeFrom((u) => code(u, "runtime"), (u) => code(u, "creation")),
  sameCode: { FilesFinalValidator: { runtimeCodehash: keccak256(code("FilesFinalValidator", "runtime")), initcodeHash: keccak256(code("FilesFinalValidator", "creation")), runtimeBytes: 30 } },
  block: { evmVersion: target, contracts: { LedgerCore: { runtimeHash: keccak256(`0x${Buffer.from(target).toString("hex")}`) } } },
  generated: { shared: { "release/errors.json": "{}\n" }, own: { [`artifacts/${target}/index.json`]: `{"target":"${target}"}\n` } },
  ...over,
});

test("compat/id-code.json lists the 13 rules and DescribedTypeRule", () => {
  const doc = JSON.parse(readFileSync(join(root, ID_CODE_FILE), "utf8"));
  assert.equal(doc.schema, "efs-id-code/1");
  assert.equal(units.length, 14);
  assert.ok(units.includes("DescribedTypeRule"));
  assert.equal(new Set(units).size, units.length);
});

test("joinParts: equal targets join; every id-code unit is in shared.idCode once; each target keeps its digest", () => {
  const j = joinParts([part("prague"), part("shanghai")]);
  assert.deepEqual(Object.keys(j.shared.idCode).sort(), [...units].sort());
  for (const u of units) assert.deepEqual(Object.keys(j.shared.idCode[u]).sort(), ["initcodeHash", "runtimeBytes", "runtimeCodehash"]);
  assert.deepEqual(Object.keys(j.targets), ["prague", "shanghai"]);
  for (const t of ["prague", "shanghai"]) assert.equal(j.targets[t].digest, targetDigest(j.targets[t]));
  assert.notEqual(j.targets.prague.digest, j.targets.shanghai.digest, "the targets' code differs, so their digests do");
  assert.ok(j.generated["artifacts/prague/index.json"] && j.generated["artifacts/shanghai/index.json"] && j.generated["release/errors.json"]);
});

test("joinParts refuses id code whose runtime code differs between targets (one byte), naming the unit and the two targets", () => {
  const u = "FilesNameRule";
  const doctored = idCodeFrom((x) => (x === u ? flipLastByte(code(x, "runtime")) : code(x, "runtime")), (x) => code(x, "creation"));
  assert.throws(() => joinParts([part("prague"), part("shanghai", { idCode: doctored })]), (e) => {
    assert.match(e.message, /idCode FilesNameRule: prague and shanghai differ in runtime code \(/);
    assert.doesNotMatch(e.message, /creation code/);
    assert.match(e.message, /no release is written/);
    return true;
  });
});

test("joinParts refuses id code whose creation code differs between targets (one byte), naming which code", () => {
  const u = "DescribedTypeRule";
  const doctored = idCodeFrom((x) => code(x, "runtime"), (x) => (x === u ? flipLastByte(code(x, "creation")) : code(x, "creation")));
  assert.throws(() => joinParts([part("prague"), part("shanghai", { idCode: doctored })]), /idCode DescribedTypeRule: prague and shanghai differ in creation code \(/);
});

test("joinParts refuses a part without a unit's id code (that target's build lacks it)", () => {
  const { TextRule, ...rest } = part("shanghai").idCode;
  assert.throws(() => joinParts([part("prague"), part("shanghai", { idCode: rest })]), /idCode TextRule: the shanghai part has none \(build the shanghai target\)/);
});

test("joinParts refuses targets that disagree on any shared id, ABI or error (doctored input per field)", () => {
  for (const k of SHARED_FIELDS.filter((f) => f in sharedOf())) {
    const s = sharedOf();
    s[k] = typeof s[k] === "string" ? `${s[k].slice(0, -1)}0` : { ...s[k], doctored: true };
    assert.throws(() => joinParts([part("prague"), part("shanghai", { shared: s })]), new RegExp(`shared\\.${k}: prague and shanghai differ`), k);
  }
  const g = part("shanghai");
  g.generated.shared["release/errors.json"] = "{ }\n";
  assert.throws(() => joinParts([part("prague"), g]), /release\/errors\.json: prague and shanghai generate different documents/);
});

test("joinParts compares the common block too: a doctored constant (or any common field) is refused, naming it", () => {
  assert.deepEqual(COMMON_FIELDS, Object.keys(commonOf()));
  assert.ok(!SHARED_FIELDS.includes("constants"), "constants are compared as common.constants, not listed as a shared field");
  for (const k of COMMON_FIELDS) {
    const c = commonOf();
    c[k] = k === "dependencyRoot" ? `0x${"88".repeat(32)}` : { ...c[k], doctored: true };
    assert.throws(() => joinParts([part("prague"), part("shanghai", { common: c })]), new RegExp(`common\\.${k}: prague and shanghai differ`), k);
  }
  const c = commonOf();
  c.constants.status.id = `0x${"66".repeat(31)}67`;
  assert.throws(() => joinParts([part("prague"), part("shanghai", { common: c })]), /common\.constants: prague and shanghai differ/);
  assert.doesNotThrow(() => joinParts([part("prague"), part("shanghai")]));
});

test("the Type declarations file: one changed byte in one target's file is refused by the join, and an agreed change by the pinned digest", () => {
  const rel = JSON.parse(readFileSync(join(root, "release/release.json"), "utf8"));
  const text = declarationsText({ declarationKey: rel.shared.declarationKey, profile: rel.targets.prague.profiles.types });
  const withFile = (target, t) => { const p = part(target); p.generated.shared[DECLARATIONS_FILE] = t; return p; };
  assert.equal(declarationsProblem(joinParts([withFile("prague", text), withFile("shanghai", text)]).generated), null);
  const at = text.indexOf('"descriptor": "0x') + 40;
  const other = `${text.slice(0, at)}${text[at] === "0" ? "1" : "0"}${text.slice(at + 1)}`;
  assert.notEqual(other, text);
  assert.throws(() => joinParts([withFile("prague", text), withFile("shanghai", other)]), /release\/type-declarations\.json: prague and shanghai generate different documents/);
  assert.throws(() => joinParts([withFile("prague", text), part("shanghai")]), /release\/type-declarations\.json: prague and shanghai generate different documents/);
  // both targets agree on the change, so only the pinned digest can see it
  const agreed = declarationsProblem(joinParts([withFile("prague", other), withFile("shanghai", other)]).generated);
  assert.match(agreed, new RegExp(`sha256 ${declarationsDigest(other)}, and .*RELEASE_DECLARATIONS_SHA256 is ${declarationsDigest(text)}`));
  assert.match(declarationsProblem(joinParts([part("prague"), part("shanghai")]).generated), /no target generated it/);
});

test("the shanghai CI job's default-profile build lists every unit of compat/id-code.json (parsed from the workflow)", () => {
  const yml = readFileSync(join(root, ".github/workflows/check.yml"), "utf8");
  // the shanghai job: from its key to the next job key at two spaces of indentation
  const start = yml.search(/^  shanghai:\s*$/m);
  assert.ok(start >= 0, "check.yml has a `shanghai` job");
  const rest = yml.slice(start + 1);
  const end = rest.search(/^  [A-Za-z0-9_-]+:\s*$/m);
  const job = end < 0 ? rest : rest.slice(0, end);
  // the step that builds under the default profile: a folded `forge build` with source paths
  const step = job.split(/\n(?=      - )/).find((s) => /forge build/.test(s) && /FOUNDRY_PROFILE:\s*default/.test(s));
  assert.ok(step, "the shanghai job has a `forge build` step under FOUNDRY_PROFILE: default");
  const built = new Set([...step.matchAll(/src\/[\w/]+\/(\w+)\.sol/g)].map((m) => m[1]));
  const missing = units.filter((u) => !built.has(u));
  assert.deepEqual(missing, [], `check.yml's shanghai job does not build ${missing.join(", ")} under the default profile (compat/id-code.json)`);
  // and nothing in it that is neither an id-code unit nor the validator tools/checks.mjs adds
  const extra = [...built].filter((u) => !units.includes(u) && u !== "FilesFinalValidator");
  assert.deepEqual(extra, [], `check.yml's shanghai job builds ${extra.join(", ")}, which compat/id-code.json does not list`);
});

test("idCodeOf refuses a build without a unit, with the build-that-target message", () => {
  assert.throws(() => idCodeOf("out/no-such-build", { target: "shanghai", units: ["DescribedTypeRule"] }), /DescribedTypeRule \(compat\/id-code\.json\) is not in out\/no-such-build\/: build the shanghai target/);
});

test("on this checkout's builds the id code is equal across targets (skipped without both builds)", (t) => {
  if (targetOfBuild("out") !== "prague" || targetOfBuild("out/shanghai") !== "shanghai" || !existsSync(join(root, "out/DescribedTypeRule.sol"))) return t.skip("needs out/ and out/shanghai/ builds");
  const same = (out) => idCodeOf(out, { units: SAME_CODE_UNITS });
  const j = joinParts([part("prague", { idCode: idCodeOf("out"), sameCode: same("out") }), part("shanghai", { idCode: idCodeOf("out/shanghai"), sameCode: same("out/shanghai") })]);
  assert.deepEqual(Object.keys(j.shared.idCode).sort(), [...units].sort());
});

test("a committed efs-contracts-release/2 records every id-code unit in shared.idCode (waits for regeneration until then)", (t) => {
  const rel = JSON.parse(readFileSync(join(root, "release/release.json"), "utf8"));
  if (rel.schema !== "efs-contracts-release/2") return t.skip(`release/release.json is ${rel.schema}: waits for regeneration`);
  for (const u of units) assert.ok(rel.shared.idCode?.[u], `release/release.json shared.idCode has no ${u}`);
});

test("FilesFinalValidator is held equal across targets, on its own line, not as id code", () => {
  assert.deepEqual(SAME_CODE_UNITS, ["FilesFinalValidator"]);
  assert.ok(!idCodeUnits().includes("FilesFinalValidator"), "not an id-code unit");
  const good = part("prague").sameCode.FilesFinalValidator;
  for (const [field, which] of [["runtimeCodehash", "runtime code"], ["initcodeHash", "creation code"]]) {
    const other = part("shanghai", { sameCode: { FilesFinalValidator: { ...good, [field]: keccak256("0x01") } } });
    assert.throws(() => joinParts([part("prague"), other]), (e) => {
      assert.match(e.message, new RegExp(`same code FilesFinalValidator: prague and shanghai differ in ${which} \\(no id carries its hash`));
      assert.doesNotMatch(e.message, /idCode FilesFinalValidator/);
      return true;
    });
  }
  assert.throws(() => joinParts([part("prague"), part("shanghai", { sameCode: {} })]), /same code FilesFinalValidator: the shanghai part has none/);
  assert.ok(joinParts([part("prague"), part("shanghai")]).targets.shanghai);
});
