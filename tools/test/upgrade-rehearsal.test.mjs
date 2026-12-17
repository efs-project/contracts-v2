// SPDX-License-Identifier: MIT
// The upgrade rehearsal, on a local anvil: an older, populated Realm meets this checkout.
//
//   1. The earlier release is taken from git at the commit pinned below (its tools and its committed artifacts), and
//      deployed with its own deploy tool.
//   2. Data in the shape of a library is written under it by two authors: places (/library, /library/books), a file
//      named at a shared path, a tag and marks of child places.
//   3. `tools/efs-upgrade.mjs` of this checkout is pointed at it. The ledger's storage layout changed between the two
//      (the settled identity in the author's row, docs/DESIGN.md §7.6), and a layout change is a new genesis, never an
//      upgrade: every swap is refused `LAYOUT_CHANGED` before anything is sent.
//   4. The older Realm is untouched: what was written reads back, and it still takes writes.
//
// Until the pin below moves to a release of this layout, no upgrade from an older release can be rehearsed here.
// `tools/test/efs-upgrade.test.mjs` covers a swap of each kind, carried and rebuilt stores included, from this release
// to itself. Git history keeps the earlier version of this file, which moved a Realm across two releases of one layout
// and read the rebuilt lists back.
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
import { concat, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, pad, stringToHex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ACTION, DEFAULTS, FACTORIES, FACTORY_RUNTIME, FIXTURE_KEY, buildPlan, familyId, familyRecipe, keys, root as REPO_ROOT } from "../deploy-plan.mjs";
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
const tmp = mkdtempSync(join(tmpdir(), "efs-upgrade-rehearsal-"));
const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let anvil = null;
let url = null;
let skip = null; // why nothing can run
let was = null; // the earlier release's manifest
let second = null; // the second author: the node's own second dev account
const made = {}; // what the tests wrote, by name

const rpc = async (method, params = []) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { rpc: j.error });
  return j.result;
};
/** The earlier release's own ABI: `execute` and the reads have other shapes in this checkout. */
const abiOf = (name) => JSON.parse(readFileSync(join(tmp, "earlier", "artifacts/prague", `${name}.json`), "utf8")).abi;
const call = async (to, name, functionName, args = []) => {
  const abi = abiOf(name);
  return decodeFunctionResult({ abi, functionName, data: await rpc("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]) });
};
const jsonable = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === "bigint" ? String(x) : x)));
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
  return encodeFunctionData({ abi: abiOf("LedgerCore"), functionName: "execute", args: [actions, bodies, ctx, "0x"] });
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
/** A list of the index `dep` names: [count, live] of the family `name` under (purpose, value). */
const list = async (dep, name, purpose, value) => (await call(dep.index.address, "IndexReads", "postingHeadOf", [familyId(name), purpose, 0, value])).slice(1, 3).map(Number);
const authorsOf = (dep, parent, child) => list(dep, "position-authors", ZERO, keys.position(CHILD_MARK, parent, child));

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

test("the earlier release, populated by two authors; its index keeps the two lists under the first recipe", { timeout: 120_000 }, async (t) => {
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
  Object.assign(made, { t5, library, books, file, head });
  // its index files a mark in neither all-authors list
  assert.deepEqual(await list(was, "place", CHILD_MARK, ROOT), [0, 0]);
  assert.deepEqual(await authorsOf(was, ROOT, library), [0, 0]);
});

test("this checkout refuses to upgrade it, for its storage layout, and sends nothing", { timeout: 120_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const opts = { rpc: url, chainId: CHAIN_ID, env, deployment: join(tmp, "deploy", "efs-deployment.json"), pollMs: 20 };
  const state = async () => [Number(await rpc("eth_getTransactionCount", [OWNER, "latest"])), Number(await rpc("eth_blockNumber")), jsonable(await describe(was))];
  const untouched = await state();
  for (const swap of ["index", "ingress,registry"]) {
    for (const dryRun of [true, false]) {
      await assert.rejects(upgrade({ ...opts, swap, dryRun, out: join(tmp, `refused-${swap.length}-${dryRun}`) }), (e) => {
        assert.equal(e.code, "LAYOUT_CHANGED", e.message);
        assert.match(e.message, /Nothing was sent/);
        return true;
      }, `--swap ${swap}${dryRun ? " --dry-run" : ""}`);
    }
  }
  assert.deepEqual(await state(), untouched, "no transaction, no block, the same Realm");
});

test("the older Realm goes on as it was: its data reads back and it takes writes", { timeout: 120_000 }, async (t) => {
  if (skip) return t.skip(skip);
  const { t5, library, books, file, head } = made;
  for (const [what, id, type] of [["/library", library, t5.word], ["/library/books", books, t5.topic], ["the file's revision", head, was.typeIds["files-root/1"]]]) {
    assert.equal((await call(was.ledger, "LedgerCore", "recordHeader", [id]))[0], type, what);
  }
  const fileHead = await call(was.ledger, "LedgerCore", "head", [keys.binding(keys.principal(OWNER), keys.position(HEAD_PURPOSE, file, ZERO))]);
  assert.equal(fileHead[6], head, "the file's HEAD");
  assert.deepEqual(await list(was, "place", PURPOSES.TAG, library), [1, 1]);
  assert.deepEqual(await list(was, "place", FOLDER_PURPOSE, books), [1, 1]);
  const before = Number((await describe(was)).admissions);
  await publish(was, second, [mark(library, books)]);
  assert.equal(Number((await describe(was)).admissions), before + 1);
});
