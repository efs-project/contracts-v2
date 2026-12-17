// SPDX-License-Identifier: MIT
// The public file of the standard Type declarations (tools/type-declarations.mjs, docs/design/shared-type-declarations.md),
// offline: the file both targets give, every refusal by name, the same refusals in the three command lines with neither
// a key nor an RPC, and the plans. The chain side is tools/test/type-declarations-chain.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { keccak256, size, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { FIXTURE_KEY, RULE_ORDER, TYPE_NAMES, buildPlan, declare, deriveTypes, keys, planDocument, preflightDeclarations, root, toJSON, typesLine, validate } from "../deploy-plan.mjs";
import { deploy } from "../efs-deploy.mjs";
import { DECLARATIONS_FILE, RELEASE_DECLARATIONS_SHA256, RETAINED_FILE, blobAddressOf, blobRuntimeOf, declarationsDigest, declarationsText, installedNotes, judgeInstalled, ownTypesLine, parseDeclarations, retainedInput, setOf, signatureFault } from "../type-declarations.mjs";
import { otherSignatures } from "./other-signature.mjs";

const TARGETS = ["prague", "shanghai"];
const artifactsOf = (t) => `artifacts/${t}`;
const tmp = mkdtempSync(join(tmpdir(), "efs-types-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const release = JSON.parse(readFileSync(join(root, "release/release.json"), "utf8"));
/** The release's file, from the declarations release.json records for a target. */
const textOf = (t) => declarationsText({ declarationKey: release.shared.declarationKey, profile: release.targets[t].profiles.types });
const TEXT = textOf("prague");
const KEY_ADDRESS = privateKeyToAccount(FIXTURE_KEY).address;
// an operator with another key: the address alone, so no plan here can sign anything
const OPERATOR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

/** The file with one thing changed, in its canonical form, so that only the change itself can be refused. The change
 *  must have happened: a mutation that changes nothing would prove nothing. */
const changed = (fn, text = TEXT) => {
  const doc = JSON.parse(text);
  const out = fn(doc) ?? doc;
  const next = `${JSON.stringify(out, null, 2)}\n`;
  assert.notEqual(next, text, "the mutation changed nothing");
  return next;
};
const typeIn = (doc, name) => doc.types.find((t) => t.type === name);
const flip = (hex, byte) => `${hex.slice(0, 2 + byte * 2)}${(parseInt(hex.slice(2 + byte * 2, 4 + byte * 2), 16) ^ 1).toString(16).padStart(2, "0")}${hex.slice(4 + byte * 2)}`;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** The other signature ecrecover takes for the same signer: n − s, and the other v. */
const highS = (sig) => `${sig.slice(0, 66)}${(N - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, "0")}${sig.slice(130) === "1b" ? "1c" : "1b"}`;
const withV = (sig, v) => `${sig.slice(0, 130)}${v.toString(16).padStart(2, "0")}`;
const refused = async (fn, code, message) => {
  let e = null;
  try { await fn(); } catch (x) { e = x; }
  assert.ok(e, `expected ${code}, and the file was accepted`);
  assert.equal(e.code, code, e.message);
  assert.equal(e.exitCode, 2);
  if (message) assert.match(e.message, message);
  return e;
};
const check = (text, t = "prague") => preflightDeclarations({ text, artifacts: artifactsOf(t) });

// ---- the file ------------------------------------------------------------------------------------------------------

test("both targets give the same complete file, byte for byte, and its digest is the pinned one", async () => {
  for (const t of TARGETS) {
    assert.equal(textOf(t), TEXT, `${t}: release.json`);
    assert.equal(declarationsText(await buildPlan({ artifacts: artifactsOf(t) })), TEXT, `${t}: rebuilt from the artifacts`);
  }
  assert.equal(declarationsDigest(TEXT), RELEASE_DECLARATIONS_SHA256, "a changed standard set is a change of tools/type-declarations.mjs RELEASE_DECLARATIONS_SHA256");
  assert.equal(setOf(declarationsDigest(TEXT)), "release");
  const file = parseDeclarations(TEXT, { typeNames: TYPE_NAMES });
  assert.deepEqual(file.types.map((t) => t.type), TYPE_NAMES);
  assert.equal(file.declarationKey, KEY_ADDRESS);
});

test("the committed file is the one release.json's Types give (waits for the release to be regenerated until then)", (t) => {
  const path = join(root, DECLARATIONS_FILE);
  if (!existsSync(path)) return t.skip(`${DECLARATIONS_FILE} is written by the next release run`);
  assert.equal(readFileSync(path, "utf8"), TEXT);
  assert.deepEqual(release.shared.typeDeclarations, { path: DECLARATIONS_FILE, sha256: RELEASE_DECLARATIONS_SHA256 });
});

test("the file is accepted on both targets, and a whole set signed by another key is accepted only as another set", async () => {
  for (const t of TARGETS) assert.equal((await check(TEXT, t)).sha256, RELEASE_DECLARATIONS_SHA256);
  const key = generatePrivateKey(); // in memory only, for this one case
  const address = privateKeyToAccount(key).address;
  const other = declarationsText(await buildPlan({ artifacts: artifactsOf("prague"), key }));
  for (const t of TARGETS) {
    const file = await check(other, t);
    assert.equal(file.declarationKey, address);
    assert.equal(setOf(file.sha256), "other");
    const plan = await buildPlan({ artifacts: artifactsOf(t), key: null, owner: OPERATOR, declarations: other });
    assert.equal(plan.typeDeclarations.set, "other");
    assert.match(typesLine(plan, file), /NOT this release's pinned file\. Compare Type ids, not file hashes/);
  }
});

test("another valid signature gives another file hash and the same thirteen ids, and the operator's line says to compare ids", async () => {
  const doc = JSON.parse(TEXT);
  const [second] = otherSignatures([doc.types[0].typeId]);
  doc.types[0].declarationSig = second;
  const text = declarationsText({ declarationKey: doc.declarationKey, profile: doc.types });
  assert.notEqual(declarationsDigest(text), RELEASE_DECLARATIONS_SHA256);
  for (const t of TARGETS) {
    const file = await check(text, t);
    const plan = await buildPlan({ artifacts: artifactsOf(t), key: null, owner: OPERATOR, declarations: text });
    assert.deepEqual(plan.profile.map((p) => p.typeId), JSON.parse(TEXT).types.map((x) => x.typeId));
    assert.match(typesLine(plan, file), /Compare Type ids, not file hashes/);
    assert.doesNotMatch(typesLine(plan, file), /match only/);
  }
});

// ---- the refusals --------------------------------------------------------------------------------------------------

const SHAPES = {
  "not JSON": () => TEXT.slice(0, -4),
  "a list": () => "[]\n",
  "null": () => "null\n",
  "another schema": () => changed((d) => { d.schema = "efs-type-declarations/2"; }),
  "an unknown field": () => changed((d) => { d.note = "hello"; }),
  "an unknown field in a Type": () => changed((d) => { d.types[3].instance = OPERATOR; }),
  "no declarationKey": () => changed((d) => { delete d.declarationKey; }),
  "a Type without its references": () => changed((d) => { delete d.types[0].refTypes; }),
  "a key without its checksum capitals": () => changed((d) => { d.declarationKey = d.declarationKey.toLowerCase(); }),
  "a key of 19 bytes": () => changed((d) => { d.declarationKey = d.declarationKey.slice(0, -2); }),
  "twelve Types": () => changed((d) => { d.types.pop(); }),
  "fourteen Types": () => changed((d) => { d.types.push(d.types[12]); }),
  "two Types in each other's place": () => changed((d) => { [d.types[0], d.types[1]] = [d.types[1], d.types[0]]; }),
  "a Type id of 31 bytes": () => changed((d) => { d.types[5].typeId = d.types[5].typeId.slice(0, -2); }),
  "a Type id in capitals": () => changed((d) => { d.types[5].typeId = `0x${d.types[5].typeId.slice(2).toUpperCase()}`; }),
  "a rule code hash of 33 bytes": () => changed((d) => { d.types[5].ruleCodehash += "00"; }),
  "a reference that is not a hash": () => changed((d) => { typeIn(d, "topic/1").refTypes[1] = "topic-word/1"; }),
  "a descriptor of half a byte more": () => changed((d) => { d.types[12].descriptor += "0"; }),
  "a descriptor that is a number": () => changed((d) => { d.types[12].descriptor = 7; }),
  "the same facts in other bytes": () => `${JSON.stringify(JSON.parse(TEXT))}\n`,
  "a field written twice": () => TEXT.replace(`  "declarationKey": "${KEY_ADDRESS}",\n`, `  "declarationKey": "${OPERATOR}",\n  "declarationKey": "${KEY_ADDRESS}",\n`),
  "no newline at the end": () => TEXT.slice(0, -1),
};
/** The reason each must give: the canonical-bytes check alone would refuse some of them, without saying why. */
const SHAPE_REASONS = {
  "another schema": /its schema is "efs-type-declarations\/2"/, "an unknown field": /unknown field "note"/, "an unknown field in a Type": /types\[3\] has an unknown field "instance"/,
  "no declarationKey": /the document has no declarationKey/, "a Type without its references": /types\[0\] has no refTypes/, "twelve Types": /holds 12 Types/, "fourteen Types": /holds 14 Types/,
};
for (const [what, text] of Object.entries(SHAPES)) {
  test(`DECLARATION_SHAPE: ${what}`, async () => {
    assert.notEqual(text(), TEXT, "the mutation changed nothing");
    await refused(() => check(text()), "DECLARATION_SHAPE", SHAPE_REASONS[what]);
  });
}

test("tools/deploy-plan.mjs validate() would have passed these shapes, which is why they are checked here", () => {
  const schema = { type: "object", required: ["schema"], additionalProperties: false, properties: { schema: { type: "string", pattern: "^0x[0-9a-f]{64}$" } } };
  const path = join(tmp, "x.schema.json");
  writeFileSync(path, JSON.stringify(schema));
  assert.deepEqual(validate({ schema: "0x1", unknown: true }, relative(root, path)), []);
});

const sigOf = (name) => typeIn(JSON.parse(TEXT), name).declarationSig;
const REFUSALS = {
  DECLARATION_RULE: {
    "another rule code hash": [() => changed((d) => { const t = typeIn(d, "files-name/3"); t.ruleCodehash = flip(t.ruleCodehash, 31); }), /files-name\/3: the rule's code hash is 0x[0-9a-f]{64}, and FilesNameRule of .* has 0x/],
    "another rule creation code hash": [() => changed((d) => { const t = typeIn(d, "files-root/1"); t.ruleInitcodeHash = flip(t.ruleInitcodeHash, 0); }), /files-root\/1: the rule's creation code hash/],
  },
  DECLARATION_DESCRIPTOR: {
    "one changed byte of a description": [() => changed((d) => { const t = typeIn(d, "text/1"); t.descriptor = flip(t.descriptor, 200); }), /text\/1: the descriptor .*byte 200 is 0x/],
    "one byte more": [() => changed((d) => { typeIn(d, "text/1").descriptor += "00"; }), /text\/1/],
    "another declaring key": [() => changed((d) => { d.declarationKey = OPERATOR; }), /the key 0x70997970/],
    "another reference": [() => changed((d) => { const t = typeIn(d, "topic/1"); t.refTypes[1] = typeIn(d, "text/1").typeId; }), /topic\/1: the references/],
    "no reference": [() => changed((d) => { typeIn(d, "topic/1").refTypes = []; }), /topic\/1: the references/],
  },
  DECLARATION_TYPE_ID: {
    "another id": [() => changed((d) => { const t = typeIn(d, "text/1"); t.typeId = flip(t.typeId, 31); }), /text\/1: the file says the Type id is 0x/],
  },
  DECLARATION_SIGNATURE: {
    "another Type's signature": [() => changed((d) => { typeIn(d, "text/1").declarationSig = sigOf("topic/1"); }), /text\/1: .*E_DECLARATION\([34]\)/],
    "the high-s twin": [() => changed((d) => { const t = typeIn(d, "text/1"); t.declarationSig = highS(t.declarationSig); }), /E_DECLARATION\(2\).*upper half/],
    "v as 0 or 1": [() => changed((d) => { const t = typeIn(d, "text/1"); t.declarationSig = withV(t.declarationSig, parseInt(t.declarationSig.slice(130), 16) - 27); }), /E_DECLARATION\(2\).*v is [01]/],
    "64 bytes": [() => changed((d) => { const t = typeIn(d, "text/1"); t.declarationSig = t.declarationSig.slice(0, -2); }), /E_DECLARATION\(1\).*64 bytes/],
    "66 bytes": [() => changed((d) => { typeIn(d, "text/1").declarationSig += "00"; }), /E_DECLARATION\(1\).*66 bytes/],
    "a placeholder of zeros": [() => changed((d) => { typeIn(d, "text/1").declarationSig = `0x${"00".repeat(65)}`; }), /E_DECLARATION\(2\)/],
    "an r no point has": [() => changed((d) => { const t = typeIn(d, "text/1"); t.declarationSig = `0x${"00".repeat(32)}${t.declarationSig.slice(66)}`; }), /E_DECLARATION\(3\)/],
  },
};
for (const [code, cases] of Object.entries(REFUSALS)) {
  for (const [what, [text, message]] of Object.entries(cases)) {
    test(`${code}: ${what}, on both targets and in the planner itself`, async () => {
      for (const t of TARGETS) await refused(() => check(text(), t), code, message);
      await refused(() => buildPlan({ artifacts: artifactsOf("prague"), key: null, owner: OPERATOR, declarations: text() }), code, message);
    });
  }
}

test("a signature by another signer, over the right id, is refused as code 4", async () => {
  const t = typeIn(JSON.parse(TEXT), "text/1");
  const sig = await declare(t.typeId, generatePrivateKey());
  await refused(() => check(changed((d) => { typeIn(d, "text/1").declarationSig = sig; })), "DECLARATION_SIGNATURE", /E_DECLARATION\(4\)/);
  // and the rule itself, beside the four codes of TypeRegistry._recoverMismatch
  assert.equal(await signatureFault(t.typeId, KEY_ADDRESS, t.declarationSig), null);
  assert.equal((await signatureFault(zeroHash, KEY_ADDRESS, t.declarationSig)).code, 4);
});

test("one changed byte in a compiled rule is refused, and the release's own operator without the file gets other ids silently", async () => {
  // a copy of the artifact set with one runtime byte of FilesNameRule flipped, in both the runtime and the creation code
  const dir = join(tmp, "changed/artifacts/prague");
  cpSync(join(root, "artifacts/prague"), dir, { recursive: true });
  const path = join(dir, "FilesNameRule.json");
  const a = JSON.parse(readFileSync(path, "utf8"));
  const was = a.deployedBytecode;
  const at = a.bytecode.indexOf(was.slice(2));
  assert.ok(at > 0, "the creation code holds the runtime");
  a.deployedBytecode = flip(was, 600);
  a.bytecode = a.bytecode.slice(0, at) + a.deployedBytecode.slice(2) + a.bytecode.slice(at + was.length - 2);
  assert.notEqual(keccak256(a.deployedBytecode), keccak256(was));
  writeFileSync(path, JSON.stringify(a));
  await refused(() => preflightDeclarations({ text: TEXT, artifacts: dir }), "DECLARATION_RULE", /files-name\/3: the rule's code hash/);
  // without the file nothing stops it: the same key and the changed rule give 12 of the 13 ids
  const standard = JSON.parse(TEXT).types;
  assert.deepEqual(deriveTypes(KEY_ADDRESS).filter((t, i) => t.typeId !== standard[i].typeId).map((t) => t.type), ["files-name/3"]);
});

test("DECLARATION_FILE: a file that is not there", () => refused(async () => preflightDeclarations({ path: join(tmp, "none.json"), artifacts: artifactsOf("prague") }), "DECLARATION_FILE", /ENOENT/));

// ---- the three command lines, with neither a key nor an RPC ---------------------------------------------------------

const badFiles = {
  DECLARATION_SHAPE: SHAPES["an unknown field"](),
  DECLARATION_RULE: REFUSALS.DECLARATION_RULE["another rule code hash"][0](),
  DECLARATION_DESCRIPTOR: REFUSALS.DECLARATION_DESCRIPTOR["one changed byte of a description"][0](),
  DECLARATION_TYPE_ID: REFUSALS.DECLARATION_TYPE_ID["another id"][0](),
  DECLARATION_SIGNATURE: REFUSALS.DECLARATION_SIGNATURE["the high-s twin"][0](),
};
const write = (name, text) => { const p = join(tmp, name); writeFileSync(p, text); return p; };
// no EFS_DEPLOY_KEY, no key file, no node on the RPC's port (1 is never bound), and no anvil, git or ps on the PATH
const bare = (tool, args) => spawnSync(process.execPath, [join(root, "tools", tool), ...args], { encoding: "utf8", cwd: root, env: { PATH: "/nonexistent", HOME: join(tmp, "home") } });
const SALT = `0x${"5a".repeat(32)}`;
const CLIS = {
  "deploy-plan.mjs": (file) => ["--artifacts", artifactsOf("prague"), "--out", join(tmp, "cli/plan.json"), "--type-declarations", file],
  "efs-fixture.mjs": (file) => ["up", "--name", "types-cli", "--home", join(tmp, "cli/home"), "--artifacts", artifactsOf("prague"), "--type-declarations", file],
  "efs-deploy.mjs": (file) => ["--rpc", "http://127.0.0.1:1", "--chain-id", "3133733", "--realm-salt", SALT, "--out", join(tmp, "cli/deploy"), "--artifacts", artifactsOf("prague"), "--type-declarations", file],
};
for (const [tool, args] of Object.entries(CLIS)) {
  test(`${tool} refuses each bad file by name with no key and no RPC, and writes nothing`, () => {
    for (const [code, text] of [...Object.entries(badFiles), ["DECLARATION_FILE", null]]) {
      const r = bare(tool, args(text === null ? join(tmp, "none.json") : write("bad.json", text)));
      assert.equal(r.status, 2, `${code}: ${r.stderr}`);
      assert.match(r.stderr, new RegExp(`: ${code}: `), code);
      assert.ok(!existsSync(join(tmp, "cli")), `${code}: something was written`);
    }
  });
}

test("the deployer checks the file before the key reader, the key file and the network client are touched", async () => {
  const real = globalThis.fetch;
  const touched = [];
  globalThis.fetch = async () => { touched.push("fetch"); throw new Error("no request is allowed here"); };
  const env = { get EFS_DEPLOY_KEY() { touched.push("key"); return undefined; } };
  const run = (text, more = {}) => deploy({ rpc: "http://127.0.0.1:1", chainId: 3133733, realmSalt: SALT, out: join(tmp, "touch"), artifacts: artifactsOf("prague"), env, typeDeclarations: write("touch.json", text), ...more });
  try {
    for (const [code, text] of Object.entries(badFiles)) await refused(() => run(text), code);
    for (const [code, text] of Object.entries(badFiles)) await refused(() => run(text, { dryRun: true, owner: OPERATOR }), code);
    assert.deepEqual(touched, []);
    // the control: with the good file the same run goes on to the key, so the traps above do work
    await refused(() => run(TEXT), "BAD_KEY");
    assert.deepEqual(touched, ["key"]);
  } finally { globalThis.fetch = real; }
});

test("the planner's CLI writes a plan with the file, says whose set it is, and does not touch the committed plan", () => {
  const before = readFileSync(join(root, "deploy/prague/plan.json"), "utf8");
  const good = write("good.json", TEXT);
  const none = bare("deploy-plan.mjs", ["--artifacts", artifactsOf("prague"), "--type-declarations", good]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /--type-declarations needs --out/);
  const out = join(tmp, "plan-good.json");
  const r = bare("deploy-plan.mjs", ["--artifacts", artifactsOf("prague"), "--out", out, "--type-declarations", good]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /this release's standard set/);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).typeDeclarations, { sha256: RELEASE_DECLARATIONS_SHA256, set: "release" });
  assert.equal(readFileSync(join(root, "deploy/prague/plan.json"), "utf8"), before);
});

test("the fixture: a plan made with a set needs that set, a plan made without one takes none, and the committed sample never uses one", () => {
  const dir = join(tmp, "with-plan");
  mkdirSync(dir);
  const good = write("good.json", TEXT), plan = join(dir, "plan.json"), kept = join(dir, RETAINED_FILE);
  assert.equal(bare("deploy-plan.mjs", ["--artifacts", artifactsOf("prague"), "--out", plan, "--type-declarations", good]).status, 0);
  const up = (...args) => bare("efs-fixture.mjs", ["up", "--name", "types-plan", "--home", join(dir, "home"), "--artifacts", artifactsOf("prague"), ...args]);
  const says = (r, code) => { assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, new RegExp(`: ${code}: `)); assert.ok(!existsSync(join(dir, "home")), "something was leased"); };
  says(up("--plan", plan), "DECLARATION_INPUT"); // no copy beside it
  writeFileSync(kept, TEXT.replace(/.$/s, ""));
  says(up("--plan", plan), "DECLARATION_INPUT"); // a changed copy
  says(up("--plan", join(root, "deploy/prague/plan.json"), "--type-declarations", good), "DECLARATION_INPUT");
  says(up("--write-release", "--type-declarations", good), "NOT_DEFAULT");
});

// ---- the plans -----------------------------------------------------------------------------------------------------

test("without the option the default plan of each target is the committed one, byte for byte", async () => {
  for (const t of TARGETS) {
    const plan = await buildPlan({ artifacts: artifactsOf(t) });
    assert.equal(toJSON(planDocument(plan)), readFileSync(join(root, `deploy/${t}/plan.json`), "utf8"), t);
    assert.ok(!("typeDeclarations" in plan));
  }
});

test("another operator: 13 of 13 ids with the file, 0 of 13 without; the owner stays the owner", async () => {
  const standard = JSON.parse(TEXT).types.map((t) => t.typeId);
  for (const t of TARGETS) {
    const own = await buildPlan({ artifacts: artifactsOf(t), key: null, owner: OPERATOR });
    assert.equal(own.profile.filter((p, i) => p.typeId === standard[i]).length, 0);
    assert.equal(own.local.unsigned, true);
    const shared = await buildPlan({ artifacts: artifactsOf(t), key: null, owner: OPERATOR, declarations: TEXT });
    assert.deepEqual(shared.profile.map((p) => p.typeId), standard);
    assert.deepEqual([shared.owner, shared.fixturePrincipal, shared.declarationKey, shared.activation.components.controllerOwner], [OPERATOR, OPERATOR, KEY_ADDRESS, OPERATOR]);
    assert.equal(shared.local.unsigned, false, "its signatures are real ones");
    assert.deepEqual(validate(planDocument(shared), "efs-deploy-plan-1.schema.json"), []);
  }
});

test("the plan with the file is the same with and without the owner's key: every document byte and all calldata", async () => {
  const key = generatePrivateKey();
  const owner = privateKeyToAccount(key).address;
  for (const t of TARGETS) {
    for (const factory of ["arachnid", "safe"]) {
      const opts = { artifacts: artifactsOf(t), chainId: 5234, realmSalt: SALT, factory, floorSchedule: "shanghai", declarations: TEXT };
      const keyed = await buildPlan({ ...opts, key });
      const keyless = await buildPlan({ ...opts, key: null, owner });
      assert.equal(toJSON(planDocument(keyless)), toJSON(planDocument(keyed)));
      assert.deepEqual(keyless.steps.map((s) => s.data), keyed.steps.map((s) => s.data));
    }
  }
});

test("the release's own operator gets the default plan's every step, and the document names the input file", async () => {
  const plain = planDocument(await buildPlan({ artifacts: artifactsOf("prague") }));
  const reused = planDocument(await buildPlan({ artifacts: artifactsOf("prague"), declarations: TEXT }));
  const { planHash: a, ...x } = plain;
  const { planHash: b, typeDeclarations, ...y } = reused;
  assert.deepEqual(y, x);
  assert.deepEqual(typeDeclarations, { sha256: RELEASE_DECLARATIONS_SHA256, set: "release" });
  assert.notEqual(a, b, "the plan hash binds the input file");
});

test("a plan that signs its own Types says how many ids are the release's", async () => {
  const mine = await buildPlan({ artifacts: artifactsOf("prague") });
  const other = await buildPlan({ artifacts: artifactsOf("prague"), key: null, owner: OPERATOR });
  const idsOf = (p) => Object.fromEntries(p.profile.map((t) => [t.type, t.typeId]));
  assert.match(ownTypesLine(idsOf(mine), TEXT), /13 of 13 Type ids match the release's$/);
  assert.match(ownTypesLine(idsOf(other), TEXT), /0 of 13 Type ids match the release's, so the same text or topic has another id/);
  assert.match(ownTypesLine(idsOf(other), null), /is not in this checkout/);
  assert.match(ownTypesLine(idsOf(other), changed((d) => { d.declarationKey = OPERATOR; })), /not the pinned one/);
});

// ---- the kept input -----------------------------------------------------------------------------------------------

test("a deployment is continued only with the exact file it was made with", async () => {
  const path = write("kept.json", TEXT);
  const kept = declarationsDigest(TEXT);
  const other = changed((d) => { d.declarationKey = OPERATOR; });
  const what = "this deployment";
  assert.equal(retainedInput({ kept: null, path, what }), null);
  assert.equal(retainedInput({ kept, path, what }), TEXT);
  assert.equal(retainedInput({ kept, path: join(tmp, "none.json"), given: TEXT, what }), TEXT);
  await refused(async () => retainedInput({ kept: null, path, given: TEXT, what }), "DECLARATION_INPUT", /made without a declarations file/);
  await refused(async () => retainedInput({ kept, path, given: other, what }), "DECLARATION_INPUT", /now names another/);
  await refused(async () => retainedInput({ kept, path: join(tmp, "none.json"), what }), "DECLARATION_INPUT", /cannot be read/);
  await refused(async () => retainedInput({ kept, path: write("edited.json", other), what }), "DECLARATION_INPUT", /it was changed/);
});

// ---- an installed Type, judged by itself ---------------------------------------------------------------------------

test("an installed Type is judged by what is there: another valid signature is a note, anything else is a fault", async () => {
  const plan = await buildPlan({ artifacts: artifactsOf("prague"), key: null, owner: OPERATOR, declarations: TEXT });
  const p = plan.profile.find((x) => x.type === "topic/1");
  const store = plan.addresses.descriptorStore;
  const seenWith = (sig, more = {}) => {
    const blobCode = blobRuntimeOf(p.descriptor, sig);
    return { mandatory: p.instance, mandatoryCodehash: p.ruleCodehash, ruleId: p.ruleCodehash, shape: p.shape, descriptorBlob: blobAddressOf(store, blobCode), blobCode, refTypes: p.refTypes, key: plan.declarationKey, installed: true, signatureHash: keccak256(sig), ...more };
  };
  const judge = (seen) => judgeInstalled({ planned: p, seen, key: plan.declarationKey, store, typeIdOf: (d, refs, rule) => keys.typeId(keys.shape(d), refs, rule), shapeOf: keys.shape });
  const planned = await judge(seenWith(p.declarationSig));
  assert.deepEqual([planned.faults, planned.row.asPlanned, planned.row.blob], [[], true, p.blob]);
  assert.deepEqual(installedNotes([planned.row]), []);

  // the same key signs the same id again with other randomness (the fixture key is public): canonical, and another blob
  const [second] = otherSignatures([p.typeId]);
  assert.notEqual(second, p.declarationSig);
  assert.equal(await signatureFault(p.typeId, plan.declarationKey, second), null);
  const stranger = await judge(seenWith(second));
  assert.deepEqual([stranger.faults, stranger.row.asPlanned, stranger.row.signature], [[], false, second]);
  assert.match(installedNotes([planned.row, stranger.row])[0], /^1 of 2 Types hold another blob than the planned one/);

  const bad = {
    "bound rule": { mandatory: OPERATOR },
    "bound rule's code hash": { mandatoryCodehash: zeroHash },
    "rule id": { ruleId: zeroHash },
    "references": { refTypes: [] },
    "Type id from the installed parts": { refTypes: [] },
    "declaring key": { key: OPERATOR },
    "declaration installed": { installed: false },
    "signature hash": { signatureHash: zeroHash },
    "blob address": { descriptorBlob: OPERATOR },
    "shape": { shape: zeroHash },
    "descriptor": { blobCode: blobRuntimeOf(flip(p.descriptor, 200), p.declarationSig) },
    "blob code": { blobCode: "0x" },
    "signature": { blobCode: blobRuntimeOf(p.descriptor, highS(p.declarationSig)) },
  };
  for (const [what, more] of Object.entries(bad)) {
    const { faults } = await judge(seenWith(p.declarationSig, more));
    assert.ok(faults.some((f) => f.startsWith(`${what}: `)), `${what}: ${JSON.stringify(faults)}`);
  }
});

test("deriveTypes depends on the key alone, and RULE_ORDER names each Type once", async () => {
  await buildPlan({ artifacts: artifactsOf("prague") }); // selects the artifact source
  assert.deepEqual([...RULE_ORDER].sort((a, b) => a - b), TYPE_NAMES.map((_, i) => i));
  assert.deepEqual(deriveTypes(KEY_ADDRESS).map((t) => t.typeId), JSON.parse(TEXT).types.map((t) => t.typeId));
  assert.ok(deriveTypes(OPERATOR).every((t, i) => t.typeId !== JSON.parse(TEXT).types[i].typeId && size(t.descriptor) > 134));
});
