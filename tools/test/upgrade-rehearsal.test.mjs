// SPDX-License-Identifier: MIT
// The upgrade rehearsal: an older, populated Realm gets this checkout's index, then its kernel, on a local anvil.
//
//   1. The earlier release is taken from git at the commit pinned below (its tools and its committed artifacts), and
//      deployed with its own deploy tool.
//   2. Data in the shape of a library is written under it by two authors: places (/library, /library/books), a file
//      named at a shared path, a tag, marks of child places, a "not this", and three marks no law judged then (the
//      child is not a child of the place; the target is not the role; the target is an address).
//   3. `tools/efs-upgrade.mjs --swap index` of this checkout moves the Realm to this release's index. The two
//      all-authors lists are kept another way in this release (the mark of a child place is filed in them), and every
//      list the fold decides by purpose, Type or digest spec declares a recipe the earlier index does not (seven lists
//      in all), so the posting store cannot be carried: the tool builds a fresh one from the whole history. The bitmap
//      store is carried.
//   4. Everything is read back: what was written is still there, the lists built from history hold the marks made
//      before the upgrade (the junk ones too: a law judges from its activation on), and the next mark is filed live.
//   5. The new laws refuse from the activation on: each kind of junk mark, and restating the inherited one whose
//      target is no record; hiding and taking back an inherited junk mark is still admitted.
//
// It needs the pinned commit in the local git store (a shallow clone fetches it first:
// `git fetch --depth 1 origin <commit>`); without it every test is skipped and says so. Signing: the public fixture
// key (tools/deploy-plan.mjs FIXTURE_KEY) and the node's own second dev account. Nothing leaves the loopback.
//
//   node --test tools/test/upgrade-rehearsal.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { concat, decodeAbiParameters, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, pad, stringToHex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ACTION, DEFAULTS, FACTORIES, FACTORY_RUNTIME, FIXTURE_KEY, artifact, buildPlan, familyId, familyRecipe, keys, root as REPO_ROOT, validate } from "../deploy-plan.mjs";
import { upgrade } from "../efs-upgrade.mjs";
import { allocate, procInfo, procMatches, release } from "../fixture-registry.mjs";
import { ROOT, CHILD_MARK } from "../folder-mark-vectors.mjs";
import { PURPOSES, topics } from "../topic-vectors.mjs";

/** The release this one upgrades from: the commit main carried when the places release was written, and the sha256
 *  of its release/release.json. This is an input to a local rehearsal, not a statement about any live network. */
const EARLIER = { commit: "a288ce6ae264a1f80a1b995d2384bd598782f5a5", releaseDigest: "72fb8869c32928d3e7bc6082c5ebde02be35fb9dd7d4337eeb85d81e246cf64e" };
const CHAIN_ID = 3133712;
const ACCOUNT = privateKeyToAccount(FIXTURE_KEY);
const OWNER = ACCOUNT.address;
const ZERO = pad("0x", { size: 32 });
const HEAD_PURPOSE = keccak256(stringToHex("efs/purpose/head/1"));
const FOLDER_PURPOSE = keccak256(stringToHex("efs/purpose/folder/1"));
const E_FILES_FINAL = keccak256(stringToHex("E_FILES_FINAL(uint8,uint8)")).slice(0, 10);
const E_EXECUTION_SET = keccak256(stringToHex("E_EXECUTION_SET(bytes32,bytes32)")).slice(0, 10);
/** The kernel's wrapper of a revert raised in an index call (LedgerIngress), carrying the index's own revert data. */
const E_INDEX_CALL = keccak256(stringToHex("E_INDEX_CALL(bytes)")).slice(0, 10);
const tmp = mkdtempSync(join(tmpdir(), "efs-upgrade-rehearsal-"));
const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let anvil = null;
let url = null;
let skip = null; // why nothing can run
let was = null; // the earlier release's manifest
let now = null; // the manifest after the upgrade
let second = null; // the second author: the node's own second dev account
const made = {}; // what the tests wrote, by name

const rpc = async (method, params = []) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { rpc: j.error });
  return j.result;
};
const call = async (to, name, functionName, args = []) => {
  const abi = artifact(name).abi;
  return decodeFunctionResult({ abi, functionName, data: await rpc("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]) });
};
const describe = (dep) => call(dep.readers.ledgerReads, "LedgerReads", "describe", [dep.ledger]);
const act = (o) => ({ kind: 0, typeId: ZERO, bodyHashOrRecordId: ZERO, purpose: ZERO, subject: ZERO, role: ZERO, target: ZERO, expectedRevision: 0n, saltOrStrength: ZERO, ...o });
const word32 = (n) => pad(toHex(n), { size: 32 });
/** A mark: `author` shows `child` in `parent` (BIND), or says "not this" (UNBIND). */
const mark = (parent, child, { target = child, strength = 0, expected = 0n, kind = ACTION.BIND } = {}) => act({ kind, purpose: CHILD_MARK, subject: parent, role: child, target: kind === ACTION.BIND ? target : ZERO, expectedRevision: expected, saltOrStrength: word32(strength) });

/** The `execute` call of one publication by `who` for the Realm as `dep` describes it. */
async function publication(dep, who, actions, bodies) {
  const principal = keys.principal(who);
  const [nonceOf] = await call(dep.ledger, "LedgerCore", "nonceOf", [principal]);
  const ingress = (await describe(dep)).ingress;
  const ctx = { nonce: nonceOf, deadline: 0n, expectedExecutionSet: dep.activation.executionSet, expectedAcceptanceProfile: await call(ingress, "LedgerIngress", "acceptanceProfileOf", [dep.ledger, actions]) };
  return encodeFunctionData({ abi: artifact("LedgerCore").abi, functionName: "execute", args: [actions, bodies, ctx, "0x"] });
}
/** A timeout, a stale nonce or another refusal does not prove the execution-set fence worked. */
async function expectStaleSet(old, live, who, actions) {
  const expected = old.activation.executionSet;
  const actual = live.activation.executionSet;
  assert.notEqual(expected, actual);
  const data = await publication(old, who, actions, actions.map(() => "0x"));
  await assert.rejects(rpc("eth_call", [{ from: who, to: live.ledger, data }, "latest"]), (err) => {
    const reason = typeof err.rpc?.data === "string" ? err.rpc.data : err.rpc?.data?.data;
    assert.equal(reason, E_EXECUTION_SET + expected.slice(2) + actual.slice(2), err.message);
    return true;
  });
}
/** Sends it: the owner signs with the fixture key, the second author is the node's own account. */
async function publish(dep, who, actions, bodies = actions.map(() => "0x")) {
  const data = await publication(dep, who, actions, bodies);
  let hash;
  if (who === OWNER) {
    const fee = BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).baseFeePerGas) * 2n;
    const nonce = Number(await rpc("eth_getTransactionCount", [OWNER, "latest"]));
    hash = await rpc("eth_sendRawTransaction", [await ACCOUNT.signTransaction({ chainId: CHAIN_ID, type: "eip1559", to: dep.ledger, data, value: 0n, gas: 8_000_000n, nonce, maxFeePerGas: fee, maxPriorityFeePerGas: 0n })]);
  } else hash = await rpc("eth_sendTransaction", [{ from: who, to: dep.ledger, data, gas: toHex(8_000_000) }]);
  for (let i = 0; i < 200; i++) {
    const rc = await rpc("eth_getTransactionReceipt", [hash]);
    if (rc) { assert.equal(BigInt(rc.status), 1n, "the publication reverted"); return rc; }
    await sleep(20);
  }
  throw new Error("no receipt");
}
/** The law code that refuses the publication (simulated, never sent), or null when it would be admitted. */
async function refusedBy(dep, who, actions, bodies = actions.map(() => "0x")) {
  const data = await publication(dep, who, actions, bodies);
  try { await rpc("eth_call", [{ from: who, to: dep.ledger, data }, "latest"]); return null; } catch (e) {
    let d = typeof e.rpc?.data === "string" ? e.rpc.data : e.rpc?.data?.data;
    // a law refuses inside the index's final hook, and the kernel reports it as E_INDEX_CALL(the validator's revert)
    if (d && d.startsWith(E_INDEX_CALL)) [d] = decodeAbiParameters([{ type: "bytes" }], `0x${d.slice(10)}`);
    assert.ok(d && d.startsWith(E_FILES_FINAL), `refused, but not by a law of the validator: ${e.message} ${d ?? ""}`);
    return Number(BigInt(`0x${d.slice(10, 74)}`));
  }
}
/** A list of the index `dep` names: [count, live] of the family `name` under (purpose, value). */
const list = async (dep, name, purpose, value) => (await call(dep.index.address, "IndexReads", "postingHeadOf", [familyId(name), purpose, 0, value])).slice(1, 3).map(Number);
const everyoneAt = (dep, parent) => list(dep, "place", CHILD_MARK, parent);
const authorsOf = (dep, parent, child) => list(dep, "position-authors", ZERO, keys.position(CHILD_MARK, parent, child));
/** An author's head at a mark: [state is set, target kind, target]. */
const headOf = async (dep, who, parent, child) => {
  const h = await call(dep.ledger, "LedgerCore", "head", [keys.binding(keys.principal(who), keys.position(CHILD_MARK, parent, child))]);
  return { kind: Number(h[3]), target: h[6] };
};

before(async () => {
  try { await buildPlan(); } catch (e) { skip = `the plan cannot be built from the current artifacts: ${e.message.split("\n")[0]}`; return; }
  const git = (...args) => execFileSync("git", ["-C", REPO_ROOT, ...args], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 30 });
  try { git("cat-file", "-e", `${EARLIER.commit}^{commit}`); } catch { skip = `the earlier release's commit ${EARLIER.commit} is not in this git store (a shallow clone: git fetch --depth 1 origin ${EARLIER.commit})`; return; }
  // the earlier release, as its commit has it: its tools, its committed artifacts, its vectors and schemas, and the
  // repository files its tools read besides them (the build targets and the id code in compat/, the chain profiles,
  // the harness factory, the test vectors)
  const old = join(tmp, "earlier");
  mkdirSync(old);
  // through a file: bsdtar stops reading at the end-of-archive marker, so a pipe can end in EPIPE on git's padding
  const tarball = join(tmp, "earlier.tar");
  git("archive", "-o", tarball, EARLIER.commit, "tools", "artifacts", "schemas", "vectors", "release", "deploy", "gas", "package.json", "compat", "chains", "test/harness/doubles", "test/vectors");
  execFileSync("tar", ["-x", "-f", tarball, "-C", old]);
  assert.equal(createHash("sha256").update(readFileSync(join(old, "release/release.json"))).digest("hex"), EARLIER.releaseDigest, "the earlier release is not the pinned one");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(old, "node_modules"));
  const home = join(tmp, "registry");
  for (let attempt = 0; attempt < 5 && !anvil; attempt++) {
    const lease = await allocate({ kind: "chain", name: `efs-upgrade-rehearsal-${attempt}`, range: [18900, 18999], ttl: 900, home });
    const fd = openSync(join(tmp, `anvil-${attempt}.log`), "w");
    // perl execs anvil, so the pid is anvil's own and it ends after 900 s whatever happens to this test
    const child = spawn("perl", ["-e", "alarm 900; exec @ARGV", "anvil", "--host", "127.0.0.1", "--port", String(lease.port), "--chain-id", String(CHAIN_ID), "--hardfork", "prague", "--gas-limit", "60000000", "--disable-default-create2-deployer"], { detached: true, stdio: ["ignore", fd, fd] });
    closeSync(fd);
    child.unref();
    url = `http://127.0.0.1:${lease.port}`;
    for (let i = 0; i < 200 && child.exitCode === null; i++) {
      await sleep(50);
      const p = procInfo(child.pid);
      if (!p || !/^(\S*\/)?anvil\s/.test(p.command)) continue;
      try { if (Number(await rpc("eth_chainId")) === CHAIN_ID) { anvil = p; break; } } catch { /* not listening yet */ }
    }
    release(lease.name, home);
    if (!anvil) { try { process.kill(child.pid, "SIGKILL"); } catch { /* it never started: the port was taken */ } }
  }
  assert.ok(anvil, "anvil did not start on any port from 18900 to 18999");
  await rpc("anvil_setCode", [FACTORIES.arachnid.address, FACTORY_RUNTIME()]);
  second = getAddress((await rpc("eth_accounts"))[1]);
  // deployed by the earlier release's own tool, from its own committed artifacts
  const earlier = await import(pathToFileURL(join(old, "tools/efs-deploy.mjs")).href);
  const r = await earlier.deploy({ rpc: url, chainId: CHAIN_ID, owner: OWNER, realmSalt: DEFAULTS.realmSalt, env, out: join(tmp, "deploy"), artifacts: join(old, "artifacts/prague") });
  assert.equal(r.verified.ok, true, r.verified.failures?.join("\n"));
  was = JSON.parse(readFileSync(r.manifest, "utf8"));
});

after(async () => {
  // only the anvil this file started, and only while that pid is still that process
  if (anvil && procMatches(anvil)) {
    process.kill(anvil.pid, "SIGTERM");
    for (let i = 0; i < 50 && procInfo(anvil.pid); i++) await sleep(100);
    if (procInfo(anvil.pid)) process.kill(anvil.pid, "SIGKILL");
  }
  rmSync(tmp, { recursive: true, force: true });
});

test("the earlier release: its index keeps the two lists under the first recipe, and takes any mark", { timeout: 120_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const t5 = { word: was.typeIds["topic-word/1"], topic: was.typeIds["topic/1"], text: was.typeIds["text/1"] };
  const families = Object.fromEntries(was.index.families.map((f) => [f.familyId.toLowerCase(), f]));
  for (const [name, kind] of [["place", 6], ["position-authors", 20]]) {
    const first = keccak256(concat([stringToHex("efs/family-recipe/"), toHex(kind, { size: 1 })]));
    assert.equal(families[familyId(name).toLowerCase()].recipe, first, `${name}: the earlier release's recipe`);
    assert.notEqual(familyRecipe(kind), first, `${name}: this release files it another way`);
  }
  // places: /library and /library/books, and /shelf (a second top-level place)
  const path = topics.registerPath(t5, ["library", "books"]);
  const shelf = topics.registerWord(t5, "shelf");
  await publish(was, OWNER, [...path.actions, ...shelf.actions], [...path.bodies, ...shelf.bodies]);
  const library = topics.wordPageId(t5, "library");
  const books = path.id;
  const shelfId = topics.wordPageId(t5, "shelf");
  // a file named at the shared path /library/books, and a tag on it at /library
  const file = keys.subject(keys.principal(OWNER), keccak256(stringToHex("rehearsal/moby")));
  const revision = concat([encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [file, 0n]), stringToHex("Call me Ishmael.\n")]);
  const head = keys.record(was.typeIds["files-root/1"], revision);
  const nameHex = stringToHex("moby.txt");
  await publish(was, OWNER, [
    act({ kind: ACTION.CREATE, saltOrStrength: keccak256(stringToHex("rehearsal/moby")) }),
    act({ kind: ACTION.PUBLISH, typeId: was.typeIds["files-root/1"], bodyHashOrRecordId: keccak256(revision) }),
    act({ kind: ACTION.PUBLISH, typeId: was.typeIds["files-name/3"], bodyHashOrRecordId: keccak256(nameHex) }),
    act({ kind: ACTION.BIND, purpose: HEAD_PURPOSE, subject: file, target: head }),
    act({ kind: ACTION.BIND, purpose: FOLDER_PURPOSE, subject: books, role: keccak256(nameHex), target: file }),
    topics.tag(library, file),
  ], ["0x", revision, nameHex, "0x", "0x", "0x"]);
  // marks by two authors: /library in /, /library/books in /library; the second author also says "not this" of /shelf
  await publish(was, OWNER, [mark(ROOT, library, { strength: 1 }), mark(library, books)]);
  await publish(was, second, [mark(ROOT, library), mark(ROOT, shelfId, { kind: ACTION.UNBIND })]);
  // three marks no law judged then: not a child of the place; a target that is not the role; an address as the target
  const address = pad(second.toLowerCase(), { size: 32 }); // as the chain returns a word: lower case
  await publish(was, second, [mark(library, shelfId), mark(ROOT, books, { target: library }), mark(library, address)]);
  Object.assign(made, { t5, library, books, shelfId, file, head, address, admissions: Number((await describe(was)).admissions) });
  assert.deepEqual(await headOf(was, second, library, address), { kind: 3, target: address }, "the earlier release admitted a mark whose target is an address");
  // its index files a mark in neither all-authors list
  assert.deepEqual(await everyoneAt(was, ROOT), [0, 0]);
  assert.deepEqual(await authorsOf(was, ROOT, library), [0, 0]);
});

test("the upgrade: a fresh posting store built from history, the bitmap store carried; the kernel does not move", { timeout: 300_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const opts = { rpc: url, chainId: CHAIN_ID, env, deployment: join(tmp, "deploy", "efs-deployment.json"), pollMs: 20, swap: "index", buildUnits: 32 };
  const chainNow = async () => [Number(await rpc("eth_getTransactionCount", [OWNER, "latest"])), Number(await rpc("eth_blockNumber"))];
  const untouched = await chainNow();
  const dry = await upgrade({ ...opts, dryRun: true });
  // An index-only upgrade must flag every changed kernel part while leaving the earlier kernel in service.
  assert.deepEqual([dry.sent, dry.index.fresh, dry.index.notCarried, dry.notSwappedButDifferent], [0, { posting: true, bitmap: false }, { posting: ["digest", "place", "place-below", "scope-below", "position-authors", "role-places", "head-authors"], bitmap: [] }, ["LedgerIngress", "LedgerControl", "TypeRegistry"]]);
  assert.deepEqual(await chainNow(), untouched, "the dry run sent nothing");
  const r = await upgrade({ ...opts, out: join(tmp, "upgrade") });
  assert.equal(r.verified.ok, true, r.verified.failures.join("\n"));
  const ids = r.transactions.map((x) => x.id);
  // the bitmap store is carried, so the deployer has no step for it
  assert.deepEqual([ids.slice(0, 6), ids.at(-1), r.transactions.every((x) => x.status === "success")], [["validator", "decoder", "deployer", "step-posting", "step-reads", "step-generation"], "activate", true]);
  // the single-transaction rule: every transaction, the deployer's run and each walk included, fits one transaction
  // with the tools' headroom (an estimate × 21 at most 2^24 × 20)
  for (const x of r.transactions) assert.ok(x.gasUsed < 15_978_300 && Number(x.gasLimit) <= 2 ** 24, `${x.id} used ${x.gasUsed} gas (limit ${x.gasLimit})`);
  // the build is split: a walk of at most 32 units cannot fold this history in one transaction
  const walks = r.transactions.filter((x) => x.id.startsWith("build-"));
  assert.ok(walks.length >= 2, `${walks.length} walk(s)`);
  // each walk's admissions: from its starting frontier to the next walk's, the last one to the end of history
  const from = walks.map((x) => Number(x.what.match(/after admission (\d+)/)[1]));
  const walked = walks.map((x, i) => ({ gas: x.gasUsed, admissions: (from[i + 1] ?? made.admissions) - from[i] }));
  assert.equal(walked.reduce((a, w) => a + w.admissions, 0), made.admissions, "the walks fold every admission once");
  t.diagnostic(`the upgrade: ${r.gasUsed} gas in ${r.transactions.length} transactions: ${r.transactions.map((x) => `${x.id} ${x.gasUsed}`).join(", ")}`);
  t.diagnostic(`the build: ${walks.length} walks over ${made.admissions} admissions: ${walked.map((w) => `${w.admissions} admissions, ${w.gas} gas (${Math.round(w.gas / w.admissions)} per admission)`).join("; ")}`);
  now = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(now, `efs-deployment-${now.schema.split("/")[1]}.schema.json`), []);
  assert.deepEqual([now.index.generation, now.index.freshStores, now.index.stores.bitmap, now.index.replaces], [was.activation.revision + 1, ["posting"], was.index.stores.bitmap, was.index.address]);
  assert.notEqual(now.index.stores.posting, was.index.stores.posting);
  assert.notEqual(now.contracts.FilesFinalValidator.address, was.contracts.FilesFinalValidator.address, "the laws are new code");
  assert.deepEqual([now.ledger, now.registry, now.proxies, now.contracts.LedgerCore, now.typeIds], [was.ledger, was.registry, was.proxies, was.contracts.LedgerCore, was.typeIds]);
  const d = await describe(now);
  assert.deepEqual([d.index, Number(d.revision), Number(d.admissions)], [now.index.address, was.activation.revision + 1, made.admissions]);
  assert.deepEqual(await call(now.index.reads.address, "IndexReads", "topicTypes"), [made.t5.topic, made.t5.word]);
  assert.equal(now.index.indexObligations, d.indexObligations);
  assert.notEqual(now.index.indexObligations, was.index.indexObligations);
});

test("read back: what was written is there, and the lists built from history hold the marks made before the upgrade", { timeout: 120_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const { t5, library, books, shelfId, file, head, address } = made;
  for (const [what, id, type] of [["/library", library, t5.word], ["/library/books", books, t5.topic], ["the file's revision", head, was.typeIds["files-root/1"]]]) {
    assert.equal((await call(now.ledger, "LedgerCore", "recordHeader", [id]))[0], type, what);
  }
  const fileHead = await call(now.ledger, "LedgerCore", "head", [keys.binding(keys.principal(OWNER), keys.position(HEAD_PURPOSE, file, ZERO))]);
  assert.equal(fileHead[6], head, "the file's HEAD");
  // lists every release kept: the tag at /library and the named entry at /library/books, from history, in the fresh store
  assert.deepEqual(await list(now, "place", PURPOSES.TAG, library), [1, 1]);
  assert.deepEqual(await list(now, "place", FOLDER_PURPOSE, books), [1, 1]);
  // the marks, filed from history. At /: /library by two authors, the second author's "not this" of /shelf, and the
  // junk mark of /library/books (its role is no child of /): three positions, four filings
  assert.deepEqual(await everyoneAt(now, ROOT), [4, 3]);
  assert.deepEqual(await authorsOf(now, ROOT, library), [2, 2], "two authors, both say yes");
  assert.deepEqual(await authorsOf(now, ROOT, shelfId), [1, 0], "one author, who says not this");
  // at /library: /library/books, and the two junk marks (not a child; an address). A law judges from its activation
  // on, so they are in the list and a reader's own check drops them
  assert.deepEqual(await everyoneAt(now, library), [3, 3]);
  assert.deepEqual(await headOf(now, second, library, address), { kind: 3, target: address });
  // every list of the fresh store says it is complete from the first admission
  const through = Number((await describe(now)).admissions);
  for (const family of ["place", "position-authors", "by-type", "backlink", "scope"]) {
    assert.deepEqual((await call(now.index.address, "IndexReads", "coverage", [familyId(family), ZERO])).slice(0, 3).map(Number), [3, 1, through], family);
  }
});

test("from the activation on: the laws refuse each junk mark, an inherited one can still be hidden, and a real mark is filed live", { timeout: 120_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const { t5, library, books, shelfId, address } = made;
  // a publication built for the earlier execution set is refused (not by a law: by the kernel)
  await expectStaleSet(was, now, OWNER, [mark(library, books, { strength: 1, expected: 1n })]);
  // 17: a mark at a place that is neither the root nor a registered topic (a home)
  assert.equal(await refusedBy(now, OWNER, [mark(pad(OWNER, { size: 32 }), library)]), 17);
  // 18: the child named is not a child of the place
  assert.equal(await refusedBy(now, OWNER, [mark(library, shelfId)]), 18);
  assert.equal(await refusedBy(now, OWNER, [mark(ROOT, books)]), 18);
  // 19: the target is not the role
  assert.equal(await refusedBy(now, OWNER, [mark(ROOT, shelfId, { target: library })]), 19);
  // 19: the inherited mark whose target is an address cannot be said again
  assert.equal(await refusedBy(now, second, [mark(library, address, { expected: 1n })]), 19);
  // and it can be hidden: no law refuses taking a statement back
  assert.equal(await refusedBy(now, second, [mark(library, address, { kind: ACTION.UNBIND, expected: 1n })]), null);
  await publish(now, second, [mark(library, address, { kind: ACTION.UNBIND, expected: 1n })]);
  // a real mark, by the second author, of a place registered after the upgrade: admitted and filed in both lists live
  const poems = topics.registerChild(t5, library, "poems", true);
  await publish(now, second, poems.actions, poems.bodies);
  assert.equal(await refusedBy(now, second, [mark(library, poems.id)]), null);
  await publish(now, second, [mark(library, poems.id), mark(library, books)]);
  assert.deepEqual(await everyoneAt(now, library), [5, 4], "one new position, and the second author's first yes at /library/books");
  assert.deepEqual(await authorsOf(now, library, books), [2, 2]);
  assert.deepEqual(await authorsOf(now, library, poems.id), [1, 1]);
  const through = Number((await describe(now)).admissions);
  assert.equal(Number((await call(now.index.address, "RealmIndex", "progress"))[0]), through, "the generation folds every admission");
});

test("the kernel changes next, keeping the populated index, old Types, file and authors", { timeout: 120_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const { library, books, file, head } = made;
  const opts = { rpc: url, chainId: CHAIN_ID, env, deployment: join(tmp, "upgrade", "efs-deployment.json"),
    pollMs: 20, swap: "ingress,registry", out: join(tmp, "kernel") };
  const before = await describe(now);
  const typeInfo = () => call(now.registry, "TypeRegistry", "typeInfo", [made.t5.topic]);
  const topicType = await typeInfo();
  const result = await upgrade(opts);
  assert.deepEqual(result.notSwappedButDifferent, []);
  assert.deepEqual(result.transactions.map((x) => x.id), ["ingress", "control", "ledger", "registry", "activate"]);
  assert.equal(result.verified.ok, true, result.verified.failures.join("\n"));
  const next = JSON.parse(readFileSync(result.manifest, "utf8"));
  assert.deepEqual([next.ledger, next.registry, next.index, next.typeIds], [was.ledger, was.registry, now.index, was.typeIds]);
  for (const name of ["LedgerIngress", "LedgerControl", "LedgerCore", "TypeRegistry"]) {
    assert.notEqual(now.contracts[name].address, next.contracts[name].address, name);
  }
  assert.deepEqual(await typeInfo(), topicType, "the new registry reads the old registration");
  const after = await describe(next);
  assert.equal(Number(after.revision), Number(before.revision) + 1);
  assert.equal(next.index.indexObligations, after.indexObligations);
  assert.equal(after.indexObligations, before.indexObligations);
  assert.equal(after.admissions, before.admissions);
  const again = await upgrade(opts);
  assert.deepEqual([again.sent, again.alreadyActivated, again.verified.ok], [0, true, true]);
  const key = keys.binding(keys.principal(OWNER), keys.position(HEAD_PURPOSE, file, ZERO));
  assert.equal((await call(next.ledger, "LedgerCore", "head", [key]))[6], head);
  assert.deepEqual(await list(next, "place", FOLDER_PURPOSE, books), [1, 1]);
  assert.deepEqual(await list(next, "place", PURPOSES.TAG, library), [1, 1]);
  assert.deepEqual(await authorsOf(next, library, books), [2, 2]);
  const change = [mark(library, books, { kind: ACTION.UNBIND, expected: 1n })];
  await expectStaleSet(now, next, second, change);
  await publish(next, second, change);
  assert.deepEqual(await authorsOf(next, library, books), [2, 1]);
});
