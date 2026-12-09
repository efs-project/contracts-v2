// SPDX-License-Identifier: MIT
// tools/efs-upgrade.mjs against a local anvil: a Realm is deployed once by tools/efs-deploy.mjs, and the upgrade
// command then replaces the code behind its two proxies, one activation at a time.
//
//   - what --swap asks for and what follows from it, as arithmetic;
//   - an RPC that is not loopback: refused before anything is fetched, unless it is Sepolia with the long flag;
//   - the gas limit rule of the manifest's fee schedule, or --fee-schedule's: a step that cannot fit one
//     transaction is refused before anything is sent; on amsterdam a creation's code deposit is state gas;
//   - a dry run sends nothing and needs no key; code that is already live is "nothing to swap";
//   - an activation that replaces nothing; the same command again sends nothing; a manifest that is no longer the
//     live state is refused;
//   - a new ingress brings a new LedgerControl and a new LedgerCore; a run stopped before the activation goes on
//     from what the chain has; afterwards a real publication under the new execution set is admitted and read back,
//     and one built for the old execution set is refused;
//   - a new TypeRegistry;
//   - a key that is not the controller's owner is refused before anything is sent;
//   - every other refusal a local anvil, or the anvil behind a stand-in node (`node` below: it answers some requests
//     itself, drops out, rate-limits or lags), can reach: the chain, the Realm's state, a loopback node that is not
//     anvil, a fork of a real network's chain id, the balance, a pending transaction, a revert, a refused send;
//   - after a send, every message says the transaction went out, with its hash; the same command again looks up each
//     transaction the journal left as sent and writes the real hashes into the manifest;
//   - reads after a mined transaction are made at the block of its receipt, and a backend that is behind is asked again.
//
// The signing key is the public fixture key (tools/deploy-plan.mjs FIXTURE_KEY), handed over in the environment.
// The swaps are of the same code at another address (`salt`), which is how a swap is rehearsed.
//
//   node --test tools/test/efs-upgrade.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { decodeFunctionResult, encodeFunctionData, encodeFunctionResult, keccak256, pad, stringToHex, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ACTION, DEFAULTS, FACTORIES, FACTORY_RUNTIME, FIXTURE_KEY, UNITS, artifact, buildPlan, filesDirectoryBody, keys, validate } from "../deploy-plan.mjs";
import { deploy } from "../efs-deploy.mjs";
import { LIVE_FLAG } from "../efs-deploy.mjs";
import { SWAPPABLE, UPGRADE_NETWORKS, swapClosure, upgrade } from "../efs-upgrade.mjs";
import { EXIT, rpcClient } from "../efs-fixture.mjs";
import { allocate, procInfo, procMatches, release } from "../fixture-registry.mjs";

const CHAIN_ID = 3133711;
const ACCOUNT = privateKeyToAccount(FIXTURE_KEY);
const OWNER = ACCOUNT.address;
const ZERO = pad("0x", { size: 32 });
const tmp = mkdtempSync(join(tmpdir(), "efs-upgrade-test-"));
const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const salt = (i) => toHex(i, { size: 32 });
let anvil = null;
let url = null;
let planError = null;
let manifest = null; // the path of the Realm's current manifest: the deployment's, then each upgrade's

// the test's own requests never pass through a stand-in node (`node` below replaces globalThis.fetch)
const realFetch = globalThis.fetch;
const rpc = async (method, params = []) => {
  const res = await realFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { rpc: j.error });
  return j.result;
};
const nonce = async () => Number(await rpc("eth_getTransactionCount", [OWNER, "latest"]));
const options = (more = {}) => ({ rpc: url, chainId: CHAIN_ID, env, deployment: manifest, pollMs: 20, ...more });
const refused = async (promise, code) => {
  const e = await promise.then(() => null, (x) => x);
  assert.ok(e, `expected ${code}, but the call succeeded`);
  assert.equal(e.code, code, e.message);
  return e;
};
const call = async (to, name, functionName, args = []) => {
  const abi = artifact(name).abi;
  return decodeFunctionResult({ abi, functionName, data: await rpc("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]) });
};
/** One PUBLISH of a files-directory/1 record by the owner, for the ledger as the manifest describes it. */
async function publication(dep, label, expectedExecutionSet = dep.activation.executionSet) {
  const principal = keys.principal(OWNER);
  const typeId = dep.typeIds["files-directory/1"];
  const body = filesDirectoryBody(principal, keccak256(stringToHex(label)));
  const actions = [{ kind: ACTION.PUBLISH, typeId, bodyHashOrRecordId: keccak256(body), purpose: ZERO, subject: ZERO, role: ZERO, target: ZERO, expectedRevision: 0n, saltOrStrength: ZERO }];
  const [nonceOf] = await call(dep.ledger, "LedgerCore", "nonceOf", [principal]);
  const ctx = { nonce: nonceOf, deadline: 0n, expectedExecutionSet, expectedAcceptanceProfile: await call(dep.contracts.LedgerIngress.address, "LedgerIngress", "acceptanceProfileOf", [dep.ledger, actions]) };
  return { recordId: keys.record(typeId, body), typeId, data: encodeFunctionData({ abi: artifact("LedgerCore").abi, functionName: "execute", args: [actions, [body], ctx, "0x"] }) };
}

before(async () => {
  try { await buildPlan(); } catch (e) { planError = e.message.split("\n")[0]; return; }
  const home = join(tmp, "registry");
  for (let attempt = 0; attempt < 5 && !anvil; attempt++) {
    const lease = await allocate({ kind: "chain", name: `efs-upgrade-test-${attempt}`, range: [8700, 8799], ttl: 900, home });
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
  assert.ok(anvil, "anvil did not start on any port from 8700 to 8799");
  await rpc("anvil_setCode", [FACTORIES.arachnid.address, FACTORY_RUNTIME()]);
  const r = await deploy({ rpc: url, chainId: CHAIN_ID, owner: OWNER, realmSalt: DEFAULTS.realmSalt, env, out: join(tmp, "deploy") });
  assert.equal(r.verified.ok, true, r.verified.failures?.join("\n"));
  manifest = r.manifest;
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

test("--swap: what is asked for and what follows from it", () => {
  assert.deepEqual(swapClosure("none").units, []);
  assert.deepEqual(swapClosure("ledger").units, ["ledger"]);
  assert.deepEqual(swapClosure("registry").units, ["registry"]);
  assert.deepEqual(swapClosure("control").units, ["control", "ledger"]);
  assert.deepEqual(swapClosure("ingress").units, ["ingress", "control", "ledger"]);
  assert.deepEqual(swapClosure("apply").units, ["apply", "control", "ledger"]);
  assert.deepEqual(swapClosure("registry, ingress").units, ["ingress", "control", "ledger", "registry"]);
  assert.deepEqual(swapClosure("ingress").added.map((a) => a.unit), ["control", "ledger"]);
  assert.deepEqual(swapClosure("ledger,control,apply,ingress").added, []);
  for (const bad of ["", "none,ledger", "index", "gateway"]) assert.throws(() => swapClosure(bad), (e) => e.code === "BAD_OPTION", bad);
  assert.deepEqual(Object.values(SWAPPABLE), ["LedgerIngress", "LedgerApply", "LedgerControl", "LedgerCore", "TypeRegistry"]);
});

test("an RPC that is not loopback is refused before anything is fetched; Sepolia is the one network", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  assert.deepEqual(UPGRADE_NETWORKS, { 11155111: "Sepolia" });
  const real = globalThis.fetch;
  let fetched = 0;
  // the same manifest, said to be on another chain: the chain checks come before the node is asked anything
  const on = (chainId) => {
    const path = join(tmp, `manifest-${chainId}.json`);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), chainId }));
    return path;
  };
  globalThis.fetch = async () => { fetched++; throw new Error("the test forbids any request"); };
  try {
    const remote = "https://rpc.example.org/v2/SECRET";
    const live = await refused(upgrade(options({ rpc: remote, chainId: 11155111, deployment: on(11155111), swap: "none", out: join(tmp, "net") })), "LIVE_NETWORK");
    assert.match(live.message, new RegExp(LIVE_FLAG));
    for (const chainId of [1, 5, 31337]) {
      const e = await refused(upgrade(options({ rpc: remote, chainId, deployment: on(chainId), swap: "none", dryRun: true, env: {} })), "BAD_OPTION");
      assert.match(e.message, /only on Sepolia \(11155111\)\. Nothing was fetched or sent/);
      assert.ok(!e.message.includes("SECRET"));
    }
    await refused(upgrade(options({ rpc: remote, chainId: 1, deployment: on(1), swap: "none", out: join(tmp, "net"), live: true })), "BAD_OPTION");
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = real; }
});

test("the gas limit rule: a step that cannot fit one transaction is refused before anything is sent; amsterdam's reservoir", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const before = [await nonce(), Number(await rpc("eth_blockNumber"))];
  // the manifest's schedule (a deployment on this chain records prague): every limit at most the cap
  const dry = await upgrade(options({ env: {}, swap: "registry", salt: salt(9), dryRun: true }));
  assert.deepEqual([dry.feeSchedule, dry.gasLimitRule, dry.txGasCap, dry.wouldStop], ["prague", "capped", 16_777_216, []]);
  for (const s of dry.estimate.steps) assert.ok(s.gasLimit >= s.gas && s.gasLimit <= 16_777_216, s.id);
  assert.ok(BigInt(dry.estimate.requiredBalanceWei) > 0n);
  // a cap below a creation: refused before the first transaction, and a dry run says it would stop
  const small = await upgrade(options({ env: {}, swap: "registry", salt: salt(9), dryRun: true, txGasCap: 100_000 }));
  assert.deepEqual(small.wouldStop, ["GAS_CAP"]);
  const e = await refused(upgrade(options({ swap: "registry", salt: salt(9), out: join(tmp, "small-cap"), txGasCap: 100_000 })), "GAS_CAP");
  assert.match(e.message, /cannot fit one transaction.*Nothing was sent/);
  assert.ok(!existsSync(join(tmp, "small-cap", "upgrade-journal.json")), "no journal: nothing was begun");
  // amsterdam: the cap bounds execution gas only; a creation's state gas (its account and code deposit) is known
  const ams = await upgrade(options({ env: {}, swap: "registry", salt: salt(9), dryRun: true, feeSchedule: "amsterdam" }));
  assert.deepEqual([ams.feeSchedule, ams.gasLimitRule, ams.wouldStop], ["amsterdam", "reservoir", []]);
  const create = ams.estimate.steps.find((s) => s.id === "registry");
  assert.ok(create.stateGas > 1_530 * 10_000, "the code deposit is counted as state gas");
  assert.match(create.limitRule, /^reservoir/);
  await refused(upgrade(options({ env: {}, swap: "none", dryRun: true, feeSchedule: "cancun" })), "BAD_OPTION"); // a schedule this release does not price
  assert.deepEqual([await nonce(), Number(await rpc("eth_blockNumber"))], before, "none of this sent anything");
});

test("a dry run sends nothing and needs no key; live code is nothing to swap; a key that is not the owner's is refused", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const before = [await nonce(), Number(await rpc("eth_blockNumber"))];
  const dry = await upgrade(options({ env: {}, swap: "ingress", salt: salt(1), dryRun: true }));
  assert.deepEqual([dry.ok, dry.dryRun, dry.sent, dry.fromRevision, dry.toRevision], [true, true, 0, 2, 3]);
  assert.deepEqual(dry.swap, { asked: ["ingress"], units: ["LedgerIngress", "LedgerControl", "LedgerCore"], added: ["LedgerControl", "LedgerCore"] });
  // anvil takes a state override, so every step has the node's own estimate before any contract exists
  assert.deepEqual(dry.estimate.steps.map((s) => [s.id, s.basis, s.gas > 0]), [["ingress", "eth_estimateGas", true], ["control", "eth_estimateGas", true], ["ledger", "eth_estimateGas", true], ["activate", "eth_estimateGas", true]]);
  // without a salt the artifacts give the live address
  for (const swap of ["ledger", "registry", "ingress"]) {
    const e = await refused(upgrade(options({ swap, out: join(tmp, "nothing") })), "NOTHING_TO_SWAP");
    assert.match(e.message, /Nothing was sent/);
  }
  const e = await refused(upgrade(options({ env: { EFS_DEPLOY_KEY: generatePrivateKey() }, swap: "none", out: join(tmp, "stranger") })), "OWNER");
  assert.match(e.message, /only the owner can activate/);
  await refused(upgrade(options({ swap: "none", out: join(tmp, "deploy") })), "BAD_OPTION"); // --out is the manifest's own directory
  await refused(upgrade(options({ swap: "none", chainId: CHAIN_ID + 1, out: join(tmp, "chain") })), "BAD_OPTION"); // the manifest is of another chain than --chain-id
  assert.deepEqual([await nonce(), Number(await rpc("eth_blockNumber"))], before, "none of this sent anything");
});

test("an activation that replaces nothing; the same command again sends nothing; an old manifest is refused", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const old = manifest;
  const out = join(tmp, "r3");
  const r = await upgrade(options({ swap: "none", out }));
  assert.equal(r.verified.ok, true, r.verified.failures.join("\n"));
  assert.deepEqual([r.sent, r.toRevision, r.transactions.map((x) => x.id)], [1, 3, ["activate"]]);
  const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(dep, "efs-deployment-1.schema.json"), []);
  const was = JSON.parse(readFileSync(old, "utf8"));
  assert.deepEqual([dep.activation.revision, dep.activation.set.revision, dep.upgrades.length, dep.upgrades[0].swapped], [3, 3, 1, []]);
  assert.notEqual(dep.activation.executionSet, was.activation.executionSet);
  assert.deepEqual(dep.contracts, was.contracts);
  assert.equal(await call(dep.ledger, "LedgerCore", "executionSet"), dep.activation.executionSet);
  // again, with the manifest it started from: the activation is live, nothing is sent, the same manifest is written
  const again = await upgrade(options({ swap: "none", out }));
  assert.deepEqual([again.ok, again.sent, again.alreadyActivated], [true, 0, true]);
  assert.deepEqual(JSON.parse(readFileSync(again.manifest, "utf8")), dep);
  // the same with an empty --out (the journal is lost): the activation's block comes from the chain
  const lost = await upgrade(options({ swap: "none", out: join(tmp, "r3-lost") }));
  assert.deepEqual([lost.ok, lost.sent], [true, 0]);
  assert.equal(JSON.parse(readFileSync(lost.manifest, "utf8")).activation.blockNumber, dep.activation.blockNumber);
  // the old manifest with another request: it is no longer the Realm's live state
  const before = await nonce();
  const e = await refused(upgrade(options({ swap: "ledger", salt: salt(2), out: join(tmp, "stale") })), "STATE_MISMATCH");
  assert.match(e.message, /revision 2 .* the chain is at revision 3/);
  assert.equal(await nonce(), before);
  manifest = r.manifest;
});

test("a new ingress brings a new LedgerControl and LedgerCore; a stopped run goes on; a publication under the new execution set is admitted, one under the old refused", { timeout: 180_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const was = JSON.parse(readFileSync(manifest, "utf8"));
  const out = join(tmp, "r4");
  // stopped between the creations and the activation: three contracts exist, the Realm is unchanged
  await refused(upgrade(options({ swap: "ingress", salt: salt(4), out, testStopBeforeActivate: true })), "TEST_STOP");
  assert.equal(Number(await call(was.ledger, "LedgerCore", "revision")), 3);
  assert.ok(!existsSync(join(out, "efs-deployment.json")));
  // the same command again: nothing is created twice, the activation is sent
  const r = await upgrade(options({ swap: "ingress", salt: salt(4), out }));
  assert.equal(r.verified.ok, true, r.verified.failures.join("\n"));
  assert.deepEqual([r.sent, r.toRevision], [1, 4]);
  assert.deepEqual(r.transactions.map((x) => [x.id, x.status]), [["ingress", "success"], ["control", "success"], ["ledger", "success"], ["activate", "success"]]);
  const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(dep, "efs-deployment-1.schema.json"), []);
  for (const name of ["LedgerIngress", "LedgerControl", "LedgerCore"]) {
    assert.notEqual(dep.contracts[name].address, was.contracts[name].address, name);
    assert.deepEqual([dep.contracts[name].replaces, dep.contracts[name].step], [was.contracts[name].address, "upgrade-r4"]);
    assert.notEqual(await rpc("eth_getCode", [dep.contracts[name].address, "latest"]), "0x");
  }
  assert.deepEqual([dep.contracts.LedgerApply, dep.contracts.TypeRegistry], [was.contracts.LedgerApply, was.contracts.TypeRegistry]);
  assert.deepEqual([dep.proxies.ledger.implementation, dep.activation.set.components.ledgerImpl, dep.activation.set.components.ingress], [dep.contracts.LedgerCore.address, dep.contracts.LedgerCore.address, dep.contracts.LedgerIngress.address]);
  assert.deepEqual([dep.ledger, dep.registry, dep.index, dep.readers], [was.ledger, was.registry, was.index, was.readers], "the proxies, the index and the readers do not move");
  // the same command a third time, after the activation: it plans from the same manifest, finds the chain one
  // revision on, sends nothing and writes the same manifest
  const third = await upgrade(options({ swap: "ingress", salt: salt(4), out }));
  assert.deepEqual([third.ok, third.sent, third.alreadyActivated], [true, 0, true]);
  assert.deepEqual(JSON.parse(readFileSync(third.manifest, "utf8")), dep);
  // a real publication built from the new manifest is admitted and read back
  const fee = BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).baseFeePerGas) * 2n;
  const sendPublication = async (p) => {
    const raw = await ACCOUNT.signTransaction({ chainId: CHAIN_ID, type: "eip1559", to: dep.ledger, data: p.data, value: 0n, gas: 3_000_000n, nonce: await nonce(), maxFeePerGas: fee, maxPriorityFeePerGas: 0n });
    const hash = await rpc("eth_sendRawTransaction", [raw]);
    for (let i = 0; i < 100; i++) { const rc = await rpc("eth_getTransactionReceipt", [hash]); if (rc) return rc; await sleep(20); }
    throw new Error("no receipt");
  };
  const fresh = await publication(dep, "efs-upgrade-test/after");
  assert.equal(BigInt((await sendPublication(fresh)).status), 1n);
  assert.equal((await call(dep.ledger, "LedgerCore", "recordHeader", [fresh.recordId]))[0], fresh.typeId);
  // what the seed wrote before the upgrade is still read: the root folder's record
  assert.equal((await call(dep.ledger, "LedgerCore", "recordHeader", [dep.root.directoryRecordId]))[0], dep.typeIds["files-directory/1"]);
  // a publication that expects the old execution set is refused (simulated: nothing is sent)
  const stale = await publication(dep, "efs-upgrade-test/stale", was.activation.executionSet);
  await assert.rejects(rpc("eth_call", [{ from: OWNER, to: dep.ledger, data: stale.data }, "latest"]));
  manifest = r.manifest;
});

test("a new TypeRegistry", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const was = JSON.parse(readFileSync(manifest, "utf8"));
  const r = await upgrade(options({ swap: "registry", salt: salt(5), out: join(tmp, "r5") }));
  assert.equal(r.verified.ok, true, r.verified.failures.join("\n"));
  assert.deepEqual([r.sent, r.toRevision, r.transactions.map((x) => x.id)], [2, 5, ["registry", "activate"]]);
  const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(dep, "efs-deployment-1.schema.json"), []);
  assert.notEqual(dep.contracts.TypeRegistry.address, was.contracts.TypeRegistry.address);
  assert.deepEqual([dep.proxies.registry.implementation, dep.contracts.LedgerCore, dep.upgrades.length], [dep.contracts.TypeRegistry.address, was.contracts.LedgerCore, 3]);
  const again = await upgrade(options({ swap: "registry", salt: salt(5), out: join(tmp, "r5") }));
  assert.deepEqual([again.ok, again.sent, again.alreadyActivated], [true, 0, true]);
  // every Type registered before is still there
  assert.equal(Number(await call(dep.registry, "TypeRegistry", "catalogCount")), dep.profile.length);
  manifest = r.manifest;
});

// ---- a stand-in node, and the refusals it reaches -------------------------------------------------------------------

/** The anvil behind a stand-in. `answer(call, node)` gives, for one JSON-RPC call: a reply ({result} or {error}),
 *  "down" (no answer: fetch fails as on a refused connection), {http, body, type} (a raw HTTP reply), or nothing (the
 *  anvil answers). `node.forward(call)` asks the anvil; `node.sends` counts the transactions the anvil took. */
function node(answer) {
  const seen = [];
  const self = {
    seen, sends: 0,
    forward: async (c) => (await realFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(c) })).json(),
    restore: () => { globalThis.fetch = realFetch; },
  };
  globalThis.fetch = async (to, init) => {
    if (String(to) !== url) return realFetch(to, init);
    const body = JSON.parse(init.body);
    const calls = Array.isArray(body) ? body : [body];
    const replies = [];
    for (const c of calls) {
      seen.push(c);
      const a = await answer(c, self);
      if (a === "down") throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
      if (a?.http) return new Response(a.body, { status: a.http, headers: { "content-type": a.type ?? "application/json" } });
      const r = a ? { jsonrpc: "2.0", id: c.id, ...a } : await self.forward(c);
      if (!a && c.method === "eth_sendRawTransaction" && !r.error) self.sends++;
      replies.push(r);
    }
    return new Response(JSON.stringify(Array.isArray(body) ? replies : replies[0]), { headers: { "content-type": "application/json" } });
  };
  return self;
}
/** The test body on a snapshot of the chain, put back afterwards (with automine on, the pool empty, no stand-in). */
async function onSnapshot(f) {
  const snap = await rpc("evm_snapshot");
  try { return await f(); } finally {
    globalThis.fetch = realFetch;
    await rpc("anvil_dropAllTransactions", []);
    await rpc("evm_setAutomine", [true]);
    assert.equal(await rpc("evm_revert", [snap]), true);
  }
}
/** The current manifest, said to be on another chain. */
const manifestOn = (chainId) => {
  const path = join(tmp, `manifest-on-${chainId}.json`);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), chainId }));
  return path;
};
const abiOf = (name) => artifact(name, { file: UNITS[name] ?? name }).abi;
const selector = (name, functionName, args) => encodeFunctionData({ abi: abiOf(name), functionName, args }).slice(0, 10);
/** An eth_call to `to` with `functionName`'s selector. */
const isCall = (c, to, name, functionName, args) => c.method === "eth_call" && String(c.params[0].to).toLowerCase() === to.toLowerCase() && String(c.params[0].data ?? c.params[0].input).startsWith(selector(name, functionName, args));
/** LedgerReads.describe as the anvil answers it, changed by `edit`. */
const describeAs = (dep, edit) => async (c, self) => {
  if (!isCall(c, dep.readers.ledgerReads, "LedgerReads", "describe", [dep.ledger])) return undefined;
  const r = await self.forward(c);
  const d = decodeFunctionResult({ abi: abiOf("LedgerReads"), functionName: "describe", data: r.result });
  return { result: encodeFunctionResult({ abi: abiOf("LedgerReads"), functionName: "describe", result: { ...d, ...edit(d) } }) };
};
const journalOf = (out) => JSON.parse(readFileSync(join(out, "upgrade-journal.json"), "utf8"));
const NOTHING = /Nothing was sent/;
const WENT_OUT = (hash) => new RegExp(`This run sent 1 transaction\\(s\\); the last, activate revision \\d+, is ${hash}, and it may be mined\\. .*upgrade-journal\\.json has every one\\. Run the same command again`);

test("WRONG_CHAIN: the node answers another chain than the one the manifest and --chain-id name", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const before = await nonce();
  const e = await refused(upgrade(options({ swap: "none", chainId: CHAIN_ID + 1, deployment: manifestOn(CHAIN_ID + 1), out: join(tmp, "wrong-chain") })), "WRONG_CHAIN");
  assert.match(e.message, new RegExp(`is chain ${CHAIN_ID}, --chain-id is ${CHAIN_ID + 1}\\. Nothing was sent`));
  assert.equal(e.exitCode, EXIT.MISMATCH);
  assert.equal(await nonce(), before);
});

test("the Realm's state refuses: LAYOUT_CHANGED, HOT_ABI_CHANGED, FROZEN, RETIRED, NOT_IDLE, nothing sent", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const dep = JSON.parse(readFileSync(manifest, "utf8"));
  const before = await nonce();
  const other = `0x${"11".repeat(32)}`;
  const cases = [
    ["LAYOUT_CHANGED", describeAs(dep, () => ({ layoutId: other })), /storage layout/],
    ["HOT_ABI_CHANGED", describeAs(dep, () => ({ hotAbiId: other })), /hot ABI/],
    ["FROZEN", describeAs(dep, () => ({ frozen: true })), /frozen/],
    ["RETIRED", (c) => (isCall(c, dep.controller.address, "RealmController", "retired", []) ? { result: encodeFunctionResult({ abi: abiOf("RealmController"), functionName: "retired", result: true }) } : undefined), /retired/],
    ["NOT_IDLE", describeAs(dep, () => ({ phase: 1 })), /not idle/],
  ];
  for (const [code, answer, words] of cases) {
    const p = node(answer);
    try {
      const e = await refused(upgrade(options({ swap: "none", out: join(tmp, `state-${code}`) })), code);
      assert.match(e.message, words);
      assert.match(e.message, NOTHING);
      assert.equal(p.sends, 0);
    } finally { p.restore(); }
  }
  assert.equal(await nonce(), before);
});

test("a loopback node that is not anvil or Hardhat gets a network's rules: LIVE_NETWORK, the chain id, the artifacts, PUBLIC_KEY", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const GETH = "Geth/v1.17.9-stable/linux-amd64/go1.24.0";
  const why = /is a loopback address, but its node answers web3_clientVersion with "Geth\/v1\.17\.9-stable\/linux-amd64\/go1\.24\.0", not as anvil or Hardhat, so it is treated as a network/;
  const before = await nonce();
  let p = node((c) => (c.method === "web3_clientVersion" ? { result: GETH } : undefined));
  try {
    const a = await refused(upgrade(options({ swap: "none", out: join(tmp, "geth") })), "LIVE_NETWORK");
    assert.match(a.message, why);
    const b = await refused(upgrade(options({ swap: "none", out: join(tmp, "geth"), live: true })), "BAD_OPTION");
    assert.match(b.message, /only on Sepolia \(11155111\)\. Nothing was sent\.$/);
  } finally { p.restore(); }
  // the same node, answering as Sepolia
  p = node((c) => (c.method === "web3_clientVersion" ? { result: GETH } : c.method === "eth_chainId" ? { result: "0xaa36a7" } : undefined));
  try {
    const net = options({ swap: "none", chainId: 11155111, deployment: manifestOn(11155111), out: join(tmp, "geth-sepolia"), live: true, priorityFee: "1000000000" });
    const c = await refused(upgrade({ ...net, artifacts: "out" }), "BAD_OPTION");
    assert.match(c.message, /--artifacts out is refused on .*committed artifacts\/ directory\. Nothing was sent\./);
    // the fixture key is the Realm's owner here, and a public one: refused on a network
    const k = await refused(upgrade(net), "PUBLIC_KEY");
    assert.match(k.message, /public anvil\/hardhat accounts .*refused on a network\. Nothing was sent\./);
    assert.ok(!k.message.includes(FIXTURE_KEY.slice(2)));
    assert.equal(p.sends, 0);
  } finally { p.restore(); }
  assert.equal(await nonce(), before);
});

test("a rehearsal that answers a real network's chain id (a fork) signs only with a public key: REAL_KEY_ON_FORK", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const before = await nonce();
  for (const chainId of [11155111, 1, 14853, 5234]) {
    const p = node((c) => (c.method === "eth_chainId" ? { result: toHex(chainId) } : undefined));
    try {
      const real = generatePrivateKey(); // a throwaway, never written or shown
      const on = { swap: "none", chainId, deployment: manifestOn(chainId) };
      for (const more of [{ out: join(tmp, `fork-${chainId}`) }, { dryRun: true }]) {
        const e = await refused(upgrade(options({ ...on, ...more, env: { EFS_DEPLOY_KEY: real } })), "REAL_KEY_ON_FORK");
        assert.match(e.message, new RegExp(`answers chain ${chainId} \\(.*\\): a fork of that network.*is not one of them\\. Nothing was sent\\.`));
        assert.ok(!e.message.includes(real.slice(2)), "the key is never in a message");
        assert.equal(e.exitCode, EXIT.USAGE);
      }
      // the fixture key, a public one, rehearses there
      const dry = await upgrade(options({ ...on, dryRun: true }));
      assert.deepEqual([dry.ok, dry.rehearsal, dry.chainId], [true, true, chainId]);
      assert.equal(p.sends, 0);
    } finally { p.restore(); }
  }
  // a chain id of no real network takes any key as far as this rule goes (then OWNER refuses a stranger)
  await refused(upgrade(options({ swap: "none", out: join(tmp, "fork-none"), env: { EFS_DEPLOY_KEY: generatePrivateKey() } })), "OWNER");
  assert.equal(await nonce(), before);
});

test("before anything is sent: BALANCE, PENDING, OUT_IN_USE, CODE_MISMATCH, ACTIVATION_WOULD_REVERT", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const dep = JSON.parse(readFileSync(manifest, "utf8"));
  await onSnapshot(async () => {
    const balance = await rpc("eth_getBalance", [OWNER, "latest"]);
    await rpc("anvil_setBalance", [OWNER, "0x3e8"]);
    const e = await refused(upgrade(options({ swap: "none", out: join(tmp, "poor") })), "BALANCE");
    assert.match(e.message, /has 0\.000000000000001 ETH; this run asks for .*Nothing was sent\./);
    assert.ok(!existsSync(join(tmp, "poor", "upgrade-journal.json")));
    await rpc("anvil_setBalance", [OWNER, balance]);
  });
  await onSnapshot(async () => {
    // a transaction of the owner that no journal holds, waiting in the pool
    await rpc("evm_setAutomine", [false]);
    const fee = BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).baseFeePerGas) * 2n;
    await rpc("eth_sendRawTransaction", [await ACCOUNT.signTransaction({ chainId: CHAIN_ID, type: "eip1559", to: OWNER, value: 0n, gas: 21_000n, nonce: await nonce(), maxFeePerGas: fee, maxPriorityFeePerGas: 0n })]);
    const e = await refused(upgrade(options({ swap: "none", out: join(tmp, "pending"), receiptTimeout: 1 })), "PENDING");
    assert.match(e.message, /has 1 transaction\(s\) waiting to be mined\. Nothing was sent by this run\./);
    assert.deepEqual(journalOf(join(tmp, "pending")).transactions, []);
  });
  await onSnapshot(async () => {
    const out = join(tmp, "in-use");
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "upgrade-journal.json"), JSON.stringify({ schema: "efs-upgrade-journal/1", chainId: CHAIN_ID, ledger: dep.ledger, toRevision: 99, toExecutionSet: `0x${"22".repeat(32)}`, transactions: [] }));
    const e = await refused(upgrade(options({ swap: "none", out })), "OUT_IN_USE");
    assert.equal(e.exitCode, EXIT.CONFLICT);
    assert.match(e.message, /journal of another upgrade .*Nothing was sent\./);
  });
  await onSnapshot(async () => {
    // other code already at the address a new TypeRegistry would take
    const dry = await upgrade(options({ env: {}, swap: "registry", salt: salt(7), dryRun: true }));
    await rpc("anvil_setCode", [dry.units[0].address, "0x6001600101"]);
    const e = await refused(upgrade(options({ swap: "registry", salt: salt(7), out: join(tmp, "squatted") })), "CODE_MISMATCH");
    assert.match(e.message, /already holds code, and it is not the code these artifacts create there\. Nothing was sent\./);
  });
  await onSnapshot(async () => {
    // the node says the activation reverts, before anything is sent (nothing to create: no state override to blame)
    const p = node((c) => (c.method === "eth_estimateGas" && String(c.params[0].to).toLowerCase() === dep.controller.address.toLowerCase() ? { error: { code: 3, message: "execution reverted", data: "0xdeadbeef" } } : undefined));
    try {
      const e = await refused(upgrade(options({ swap: "none", out: join(tmp, "would-revert") })), "ACTIVATION_WOULD_REVERT");
      assert.match(e.message, /an error this tool cannot name \(0xdeadbeef\)\. Nothing was sent by this run\./);
      assert.equal(p.sends, 0);
    } finally { p.restore(); }
  });
});

test("a revert: one mined (TX_REVERTED), one the node foresees after a creation was mined (WOULD_REVERT)", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const dep = JSON.parse(readFileSync(manifest, "utf8"));
  const toController = (c) => c.method === "eth_estimateGas" && String(c.params[0].to).toLowerCase() === dep.controller.address.toLowerCase();
  await onSnapshot(async () => {
    // an estimate far too small: the activation is mined and runs out of gas
    const p = node((c) => (toController(c) ? { result: toHex(100_000) } : undefined));
    try {
      const out = join(tmp, "reverted");
      const e = await refused(upgrade(options({ swap: "none", out })), "TX_REVERTED");
      const [tx] = journalOf(out).transactions;
      assert.equal(tx.status, "reverted");
      assert.match(e.message, new RegExp(`${tx.hash} was mined and reverted \\(block ${tx.blockNumber}, .*The Realm is unchanged by it\\.`));
      assert.equal(Number(await call(dep.ledger, "LedgerCore", "revision")), dep.activation.revision);
    } finally { p.restore(); }
  });
  await onSnapshot(async () => {
    // the activation's estimate with the new code as a state override passes; the real one, after the creation, reverts
    const p = node((c) => (toController(c) && c.params.length === 2 ? { error: { code: 3, message: "execution reverted", data: "0xdeadbeef" } } : undefined));
    try {
      const out = join(tmp, "would-revert-after");
      const e = await refused(upgrade(options({ swap: "registry", salt: salt(11), out })), "WOULD_REVERT");
      assert.match(e.message, /activate revision \d+ would revert: .*It was not sent\. 1 transaction\(s\) of this run were mined before it/);
      assert.deepEqual(journalOf(out).transactions.map((x) => [x.id, x.status]), [["registry", "success"]]);
    } finally { p.restore(); }
  });
});

test("after a send the node drops out: the message says the transaction went out, with its hash; the same command again records it, and the manifest carries its hash", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await onSnapshot(async () => {
    const out = join(tmp, "dropped-after-send");
    // the anvil takes the activation (and mines it), then the node answers nothing more
    const p = node((c, self) => (self.sends > 0 ? "down" : undefined));
    let e;
    try { e = await refused(upgrade(options({ swap: "none", out, receiptTimeout: 1 })), "NODE_UNREACHABLE"); } finally { p.restore(); }
    const [tx] = journalOf(out).transactions;
    assert.equal(tx.status, "sent");
    assert.match(e.message, WENT_OUT(tx.hash));
    assert.doesNotMatch(e.message, NOTHING);
    // again: the journal's transaction is looked up first, and its hash is the manifest's
    const r = await upgrade(options({ swap: "none", out }));
    assert.deepEqual([r.ok, r.sent, r.alreadyActivated], [true, 0, true]);
    assert.deepEqual(journalOf(out).transactions.map((x) => [x.hash, x.status]), [[tx.hash, "success"]]);
    const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
    assert.deepEqual([dep.activation.txHash, dep.upgrades.at(-1).txHash, dep.activation.blockNumber], [tx.hash, tx.hash, journalOf(out).transactions[0].blockNumber]);
  });
  // the same with the node dropping out during the checks after the receipt (a read through viem)
  await onSnapshot(async () => {
    const out = join(tmp, "dropped-in-checks");
    const p = node((c, self) => (self.sends > 0 && c.method === "eth_call" ? "down" : undefined));
    let e;
    try { e = await refused(upgrade(options({ swap: "none", out })), "NODE_UNREACHABLE"); } finally { p.restore(); }
    const [tx] = journalOf(out).transactions;
    assert.equal(tx.status, "success");
    assert.match(e.message, WENT_OUT(tx.hash));
  });
});

test("a rate limit or a gateway's reply after a send: asked again, and never 'nothing was sent'", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const LIMIT = { error: { code: 429, message: "Your app has exceeded its compute units per second capacity" } };
  // a JSON-RPC 429 on the receipt, three times: asked again, and the run goes through
  await onSnapshot(async () => {
    let left = 3;
    const p = node((c, self) => (self.sends > 0 && c.method === "eth_getTransactionReceipt" && left-- > 0 ? LIMIT : undefined));
    try {
      const r = await upgrade(options({ swap: "none", out: join(tmp, "throttled-receipt") }));
      assert.deepEqual([r.ok, r.sent], [true, 1]);
      assert.ok(left < 0);
    } finally { p.restore(); }
  });
  // a 429 on every check after the send: RATE_LIMITED, saying what went out
  await onSnapshot(async () => {
    const out = join(tmp, "throttled-checks");
    const p = node((c, self) => (self.sends > 0 && c.method === "eth_call" ? LIMIT : undefined));
    let e;
    try { e = await refused(upgrade(options({ swap: "none", out })), "RATE_LIMITED"); } finally { p.restore(); }
    assert.match(e.message, /answered 5 times in a row with its rate limit/);
    assert.match(e.message, WENT_OUT(journalOf(out).transactions[0].hash));
  });
  // a gateway's own 429, not JSON-RPC (HTML, or JSON without result or error): the node did not answer
  for (const [name, reply] of [["html", { http: 429, body: "<html><body>429 Too Many Requests</body></html>", type: "text/html" }], ["json", { http: 429, body: JSON.stringify({ message: "Too Many Requests" }) }]]) {
    await onSnapshot(async () => {
      const out = join(tmp, `gateway-${name}`);
      const p = node((c, self) => (self.sends > 0 ? reply : undefined));
      let e;
      try { e = await refused(upgrade(options({ swap: "none", out, receiptTimeout: 1 })), "NODE_UNREACHABLE"); } finally { p.restore(); }
      assert.match(e.message, WENT_OUT(journalOf(out).transactions[0].hash), name);
    });
  }
  // the RPC client itself: a reply that is not a JSON-RPC answer is a transport failure, with its HTTP status
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ message: "Too Many Requests" }), { status: 429 });
  try {
    const e = await rpcClient("http://127.0.0.1:1").call("eth_chainId").then(() => null, (x) => x);
    assert.deepEqual([e?.transport, e?.httpStatus], [true, 429]);
    assert.match(e.message, /not a JSON-RPC answer/);
  } finally { globalThis.fetch = real; }
});

test("the node refuses a send: 'already known' is a send; a held nonce says so, and not that nothing is on the chain", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await onSnapshot(async () => {
    // the anvil takes it, and the node answers as for a second copy of the same bytes
    const p = node(async (c, self) => { if (c.method !== "eth_sendRawTransaction") return undefined; await self.forward(c); return { error: { code: -32000, message: "already known" } }; });
    try {
      const r = await upgrade(options({ swap: "none", out: join(tmp, "already-known") }));
      assert.deepEqual([r.ok, r.sent, r.transactions.map((x) => x.status)], [true, 1, ["success"]]);
    } finally { p.restore(); }
  });
  for (const words of ["nonce too low", "replacement transaction underpriced"]) {
    await onSnapshot(async () => {
      const out = join(tmp, `refused-${words.split(" ")[0]}`);
      const p = node((c) => (c.method === "eth_sendRawTransaction" ? { error: { code: -32000, message: words } } : undefined));
      let e;
      try { e = await refused(upgrade(options({ swap: "none", out })), "SEND_REFUSED"); } finally { p.restore(); }
      const [tx] = journalOf(out).transactions;
      assert.equal(tx.status, "refused");
      assert.match(e.message, new RegExp(`the node refused ${tx.hash} \\(${words}\\), so this transaction is not in its pool\\. The node says nonce ${tx.nonce} of ${OWNER} is held by another transaction`));
      assert.doesNotMatch(e.message, /Nothing of it is on the chain/);
      assert.match(e.message, /Run the same command again/);
    });
  }
});

test("an earlier run's transaction: mined later is recorded; still pending is waited for; unknown to the node is marked and its step sent again at the same nonce", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const stuck = async (out) => {
    await rpc("evm_setAutomine", [false]);
    const e = await refused(upgrade(options({ swap: "none", out, receiptTimeout: 1 })), "NOT_MINED");
    const [tx] = journalOf(out).transactions;
    assert.match(e.message, new RegExp(`${tx.hash} was sent and has no receipt after 1 s`));
    return tx;
  };
  // (i) mined after the run stopped
  await onSnapshot(async () => {
    const out = join(tmp, "earlier-mined");
    const tx = await stuck(out);
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
    const r = await upgrade(options({ swap: "none", out }));
    assert.deepEqual([r.ok, r.sent, r.alreadyActivated], [true, 0, true]);
    assert.deepEqual(r.transactions.map((x) => [x.hash, x.status]), [[tx.hash, "success"]]);
    assert.equal(JSON.parse(readFileSync(r.manifest, "utf8")).activation.txHash, tx.hash);
  });
  // (ii) still in the pool when the run starts again: waited for (it is mined on the first lookup), nothing re-sent
  await onSnapshot(async () => {
    const out = join(tmp, "earlier-pending");
    const tx = await stuck(out);
    let mine = true;
    const p = node(async (c) => {
      if (c.method === "eth_getTransactionByHash" && c.params[0] === tx.hash && mine) { mine = false; const pooled = await rpc("eth_getTransactionByHash", [tx.hash]); await rpc("evm_mine", []); await rpc("evm_setAutomine", [true]); return { result: pooled }; }
      return undefined;
    });
    let r;
    try { r = await upgrade(options({ swap: "none", out })); } finally { p.restore(); }
    assert.equal(mine, false, "the node was asked about the pending transaction");
    assert.deepEqual([r.ok, r.sent, r.alreadyActivated, p.sends], [true, 0, true, 0]);
    assert.equal(JSON.parse(readFileSync(r.manifest, "utf8")).activation.txHash, tx.hash);
  });
  // (iii) dropped from the pool: marked unknown, and the activation is sent again at the same nonce
  await onSnapshot(async () => {
    const out = join(tmp, "earlier-dropped");
    const tx = await stuck(out);
    await rpc("anvil_dropAllTransactions", []);
    await rpc("evm_setAutomine", [true]);
    const r = await upgrade(options({ swap: "none", out }));
    assert.deepEqual([r.ok, r.sent], [true, 1]);
    const [old, fresh] = journalOf(out).transactions;
    assert.deepEqual([old.hash, old.status, fresh.status, fresh.nonce], [tx.hash, "unknown", "success", tx.nonce]);
    assert.match(old.note, new RegExp(`nonce ${tx.nonce} is not used yet`));
    assert.equal(JSON.parse(readFileSync(r.manifest, "utf8")).activation.txHash, fresh.hash);
  });
  // (iv) still pending after --receipt-timeout: NOT_MINED, and this run sent nothing
  await onSnapshot(async () => {
    const out = join(tmp, "earlier-still-pending");
    const tx = await stuck(out);
    const e = await refused(upgrade(options({ swap: "none", out, receiptTimeout: 1 })), "NOT_MINED");
    assert.match(e.message, new RegExp(`an earlier run's activate revision \\d+, ${tx.hash}, is still waiting to be mined after 1 s .*Nothing was sent by this run\\.`));
    assert.equal(journalOf(out).transactions.length, 1);
  });
});

test("reads after a mined transaction are made at its receipt's block; a backend that is behind is asked again; NODE_LAGS, CODE_MISMATCH and a failed check say so", { timeout: 180_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const dep = JSON.parse(readFileSync(manifest, "utf8"));
  const NOT_FOUND = { error: { code: -32000, message: "header not found" } };
  const pinned = (c) => (c.method === "eth_getCode" ? c.params[1] : c.method === "eth_call" ? c.params[1] : null);
  // (i) every read after a mined transaction names its block; twice "header not found" for each, then the anvil answers
  await onSnapshot(async () => {
    const out = join(tmp, "lagging");
    const tries = new Map();
    const p = node((c) => {
      const at = pinned(c);
      if (!at || at === "latest") return undefined;
      const k = `${c.method}@${at}`;
      tries.set(k, (tries.get(k) ?? 0) + 1);
      return tries.get(k) <= 2 ? NOT_FOUND : undefined;
    });
    let r;
    try { r = await upgrade(options({ swap: "registry", salt: salt(12), out })); } finally { p.restore(); }
    assert.equal(r.verified.ok, true, r.verified.failures.join("\n"));
    const [create, activate] = journalOf(out).transactions;
    assert.deepEqual([...tries.keys()].sort(), [`eth_call@${toHex(activate.blockNumber)}`, `eth_getCode@${toHex(create.blockNumber)}`].sort());
    assert.equal(r.verified.at, activate.blockNumber);
  });
  // (ii) the new contract's code is not seen at its block: NODE_LAGS, the activation not sent, the creation named
  await onSnapshot(async () => {
    const out = join(tmp, "no-code-seen");
    const p = node((c) => (c.method === "eth_getCode" && c.params[1] !== "latest" ? { result: "0x" } : undefined));
    let e;
    try { e = await refused(upgrade(options({ swap: "registry", salt: salt(13), out, receiptTimeout: 1 })), "NODE_LAGS"); } finally { p.restore(); }
    const [create] = journalOf(out).transactions;
    assert.match(e.message, new RegExp(`${create.hash} was mined with success in block ${create.blockNumber}, but the node shows no code .*The activation was not sent; the Realm is unchanged\\. This run sent 1 transaction\\(s\\)`));
    assert.equal(journalOf(out).transactions.length, 1);
  });
  // (iii) other code at its block: CODE_MISMATCH, read at that block
  await onSnapshot(async () => {
    const out = join(tmp, "other-code");
    const p = node((c) => (c.method === "eth_getCode" && c.params[1] !== "latest" ? { result: "0x6001600101" } : undefined));
    let e;
    try { e = await refused(upgrade(options({ swap: "registry", salt: salt(14), out })), "CODE_MISMATCH"); } finally { p.restore(); }
    assert.match(e.message, /read at block \d+, the block of 0x[0-9a-f]{64}\) is not the code these artifacts give/);
  });
  // (iv) a block the node never serves: NODE_LAGS after the activation, saying it went out
  await onSnapshot(async () => {
    const out = join(tmp, "never-served");
    const p = node((c, self) => (self.sends > 0 && c.method === "eth_call" && c.params[1] !== "latest" ? NOT_FOUND : undefined));
    let e;
    try { e = await refused(upgrade(options({ swap: "none", out, receiptTimeout: 1 })), "NODE_LAGS"); } finally { p.restore(); }
    assert.match(e.message, /does not serve block \d+, the block of the receipt, after 1 s \(header not found\)/);
    assert.match(e.message, WENT_OUT(journalOf(out).transactions[0].hash));
  });
  // (v) a backend that shows the old state at that block: the checks fail, the log says why that may be and to run
  // again; run again on an honest node, they pass and nothing is sent
  await onSnapshot(async () => {
    const out = join(tmp, "old-state");
    const lines = [];
    const p = node(async (c, self) => (self.sends > 0 && c.params?.[1] !== "latest" ? describeAs(dep, () => ({ revision: BigInt(dep.activation.revision) }))(c, self) : undefined));
    let r;
    try { r = await upgrade(options({ swap: "none", out, log: (l) => lines.push(l) })); } finally { p.restore(); }
    assert.equal(r.ok, false);
    assert.ok(r.verified.failures.some((f) => /^revision: chain \d+ != expected/.test(f)), r.verified.failures.join("\n"));
    assert.ok(lines.some((l) => /FAILED: .* read at block \d+, the block of the activation 0x/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /a node behind a load balancer can answer a read from a backend that is behind.*Run the same command again/.test(l)), lines.join("\n"));
    const again = await upgrade(options({ swap: "none", out }));
    assert.deepEqual([again.ok, again.sent, again.alreadyActivated], [true, 0, true]);
  });
});
