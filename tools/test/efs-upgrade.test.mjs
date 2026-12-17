// SPDX-License-Identifier: MIT
// tools/efs-upgrade.mjs against a local anvil: a Realm is deployed once by tools/efs-deploy.mjs, and the upgrade
// command then replaces the code behind its two proxies, one activation at a time.
//
//   - what --swap asks for and what follows from it, as arithmetic;
//   - the hold (NETWORK_HOLD): an RPC that is not a rehearsal is refused, a dry run and the long flag too; a host
//     that is not loopback is never asked anything, a loopback node that is not anvil or Hardhat only who it is;
//   - a deployment file whose index or index manifest hash is not the chain's record is refused before any send;
//   - a dry run names every step it does not price, and says the total leaves them out;
//   - the gas limit rule of the manifest's fee schedule, or --fee-schedule's: a step that cannot fit one
//     transaction is refused before anything is sent; on amsterdam a creation's code deposit is state gas;
//   - a dry run sends nothing and needs no key; code that is already live is "nothing to swap";
//   - an activation that replaces nothing; the same command again sends nothing; a manifest that is no longer the
//     live state is refused;
//   - a new ingress brings a new LedgerControl and a new LedgerCore; a run stopped before the activation goes on
//     from what the chain has; afterwards a real publication under the new execution set is admitted and read back,
//     and one built for the old execution set is refused;
//   - a new TypeRegistry;
//   - a key that is not the controller's owner is refused before anything is sent.
//
// The signing key is the public fixture key (tools/deploy-plan.mjs FIXTURE_KEY), handed over in the environment.
// The swaps are of the same code at another address (`salt`), which is how a swap is rehearsed.
//
//   node --test tools/test/efs-upgrade.test.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import fs, { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { decodeFunctionResult, encodeErrorResult, encodeFunctionData, keccak256, pad, stringToHex, toFunctionSelector, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ACTION, PURPOSE, DEFAULTS, FACTORIES, FACTORY_RUNTIME, FIXTURE_KEY, artifact, buildPlan, filesDirectoryBody, keys, root, validate } from "../deploy-plan.mjs";
import { deploy } from "../efs-deploy.mjs";
import { LIVE_FLAG } from "../efs-deploy.mjs";
import { BUILD_PROFILE, NETWORK_HOLD, SWAPPABLE, UPGRADE_NETWORKS, decodeBuildPosition, swapClosure, upgrade } from "../efs-upgrade.mjs";
import { allocate, procInfo, procMatches, release } from "../fixture-registry.mjs";
import { topics } from "../topic-vectors.mjs";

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

const rpc = async (method, params = []) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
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
  const ctx = { nonce: nonceOf, deadline: 0n, expectedExecutionSet, expectedAcceptanceProfile: await call(dep.contracts.LedgerIngress.address, "LedgerIngress", "acceptanceProfileOf", [dep.ledger, actions]), expectedPrincipal: principal };
  return { recordId: keys.record(typeId, body), typeId, data: encodeFunctionData({ abi: artifact("LedgerCore").abi, functionName: "execute", args: [actions, [body], ctx, "0x"] }) };
}

before(async () => {
  try { await buildPlan(); } catch (e) { planError = e.message.split("\n")[0]; return; }
  const home = join(tmp, "registry");
  for (let attempt = 0; attempt < 5 && !anvil; attempt++) {
    const lease = await allocate({ kind: "chain", name: `efs-upgrade-test-${attempt}`, range: [18940, 18959], ttl: 900, home });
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
  assert.ok(anvil, "anvil did not start on any port from 18940 to 18959");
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
  for (const bad of ["", "none,ledger", "none,index", "gateway"]) assert.throws(() => swapClosure(bad), (e) => e.code === "BAD_OPTION", bad);
  assert.deepEqual(swapClosure("index"), { asked: ["index"], units: [], added: [], index: true });
  assert.equal(swapClosure("ledger").index, false);
  assert.deepEqual(swapClosure("index, apply").units, ["apply", "control", "ledger"]);
  assert.deepEqual(Object.values(SWAPPABLE), ["LedgerIngress", "LedgerApply", "LedgerControl", "LedgerCore", "TypeRegistry"]);
});

/** A node on a loopback port of this file's range that is not anvil: it answers web3_clientVersion with `reply` (an
 *  object merged into the JSON-RPC reply, or a string sent as the raw body) and records every method it is asked. */
async function fakeNode(reply) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      // no kept-alive socket: the next fake node on the same port must not get a request meant for this one
      res.setHeader("connection", "close");
      let call = {};
      try { call = JSON.parse(body); } catch { /* not JSON: answered as an unknown method */ }
      seen.push(call.method);
      if (call.method === "web3_clientVersion" && typeof reply === "string") { res.end(reply); return; }
      const answer = call.method === "web3_clientVersion" ? reply : { error: { code: -32601, message: "the fake node answers only web3_clientVersion" } };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id ?? null, ...answer }));
    });
  });
  for (let port = 18959; port >= 18940; port--) {
    const ok = await new Promise((done) => { server.once("error", () => done(false)); server.listen(port, "127.0.0.1", () => done(true)); });
    if (ok) return { url: `http://127.0.0.1:${port}`, port, seen, close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }) };
  }
  throw new Error("no free port from 18940 to 18959 for the fake node");
}

// Needs no chain and no build, so it runs wherever this file does. When it fails, read its message before changing it.
test("the hold is set; the commit that lifts it brings back the network tests the hold made unreachable", () => {
  assert.equal(NETWORK_HOLD, true, [
    "NETWORK_HOLD is false: the upgrade command can now be run against a network.",
    "That needs James's yes for that network and the integration owner's review of this commit.",
    "The same commit must bring back, in this file, the tests the hold made unreachable:",
    "(1) 'an RPC that is not loopback is refused before anything is fetched; Sepolia is the one network': without the long flag a Sepolia run is refused LIVE_NETWORK, and any chain id but 11155111 is refused BAD_OPTION ('only on Sepolia (11155111). Nothing was fetched or sent'), the RPC's secret never in the message;",
    "(2) the target and schedule refusals against chains/sepolia.json, each before any fetch: --target shanghai on an efs-deployment/1 manifest, a manifest whose chain.target is shanghai, a manifest whose chain.feeSchedule is prague, and --fee-schedule prague.",
    "Their last text is this file at commit 877b0f9, lines 132 to 174. Then replace this test with one that names what is still held.",
  ].join(" "));
  assert.deepEqual(UPGRADE_NETWORKS, { 11155111: "Sepolia" }, "the one network the command may ever send to once the hold is lifted");
});

test("the hold: a host that is not loopback is refused with NETWORK_HOLD before anything is fetched, whatever the flags", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  assert.equal(NETWORK_HOLD, true);
  assert.deepEqual(UPGRADE_NETWORKS, { 11155111: "Sepolia" });
  const real = globalThis.fetch;
  let fetched = 0;
  // the same manifest, said to be on another chain
  const on = (chainId) => {
    const path = join(tmp, `manifest-${chainId}.json`);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), chainId }));
    return path;
  };
  globalThis.fetch = async () => { fetched++; throw new Error("the test forbids any request"); };
  try {
    // 192.0.2.1 is TEST-NET-1 (RFC 5737): no route, and nothing is asked of it anyway; 0.0.0.0 reaches this machine
    // on most systems but is not a loopback address by the deploy tool's test
    for (const remote of ["http://192.0.2.1:8545/v2/SECRET", "https://192.0.2.1/SECRET", "http://0.0.0.0:18959"]) {
      for (const chainId of [11155111, 1, CHAIN_ID]) {
        for (const more of [{ out: join(tmp, "net") }, { dryRun: true, env: {} }, { live: true, out: join(tmp, "net") }, { dryRun: true, live: true, env: {} }, { dryRun: true, env: {}, feeSchedule: "prague", target: "shanghai", artifacts: "out" }]) {
          const e = await refused(upgrade(options({ rpc: remote, chainId, deployment: on(chainId), swap: "none", ...more })), "NETWORK_HOLD");
          assert.equal(e.exitCode, 2);
          assert.match(e.message, /is not a loopback address, so it is not a rehearsal .*The hold is in the code \(NETWORK_HOLD in tools\/efs-upgrade\.mjs\), not an option: no flag lifts it, only a reviewed commit does\. Nothing was fetched or sent\.$/);
          assert.ok(!e.message.includes("SECRET"));
        }
      }
    }
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = real; }
  assert.ok(!existsSync(join(tmp, "net")), "no --out was made");
});

test("the hold: a loopback node that is not anvil or Hardhat is refused, asked nothing but who it is; an anvil rehearsal runs", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const before = await nonce();
  const flagSets = [{ out: join(tmp, "held") }, { dryRun: true, env: {} }, { live: true, out: join(tmp, "held") }, { dryRun: true, live: true, env: {} }];
  const replies = [
    [{ result: "Geth/v1.17.9-stable-abcdef12/linux-amd64/go1.24.0" }, /answers web3_clientVersion with "Geth\/v1\.17\.9/],
    [{ result: "reth/v2.10.0" }, /answers web3_clientVersion with "reth/],
    [{ result: { name: "anvil/v1.8.3" } }, /does not answer web3_clientVersion with a name/],
    [{ error: { code: -32601, message: "the method web3_clientVersion does not exist" } }, /could not be asked what it is \(web3_clientVersion: the method web3_clientVersion does not exist\)/],
    ["this is not JSON", /could not be asked what it is/],
  ];
  let last = null;
  for (const [reply, why] of replies) {
    const node = await fakeNode(reply);
    try {
      for (const more of flagSets) {
        const e = await refused(upgrade(options({ rpc: node.url, swap: "none", ...more })), "NETWORK_HOLD");
        assert.match(e.message, why);
        assert.match(e.message, /is a loopback address, but its node .*so it is not a rehearsal .*only a reviewed commit does\. Nothing was sent\.$/);
      }
      assert.deepEqual([...new Set(node.seen)], ["web3_clientVersion"], "nothing but who it is");
    } finally { await node.close(); }
    last = node;
  }
  // the same port with nothing listening: the node cannot be asked, so it is refused
  for (const more of flagSets) {
    const e = await refused(upgrade(options({ rpc: last.url, swap: "none", ...more })), "NETWORK_HOLD");
    assert.match(e.message, /could not be asked what it is/);
  }
  assert.ok(!existsSync(join(tmp, "held")), "no --out was made");
  assert.equal(await nonce(), before);
  // the anvil itself is a rehearsal: a dry run goes through, with the long flag too (it changes nothing there)
  for (const more of [{}, { live: true }]) {
    const r = await upgrade(options({ env: {}, swap: "none", dryRun: true, ...more }));
    assert.deepEqual([r.ok, r.rehearsal, /^anvil\//.test(r.client)], [true, true, true]);
  }
});

test("a deployment file whose index or index manifest hash is not the chain's is refused before anything is sent", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const before = [await nonce(), Number(await rpc("eth_blockNumber"))];
  const doc = JSON.parse(readFileSync(manifest, "utf8"));
  const write = (name, d) => { const path = join(tmp, name); writeFileSync(path, JSON.stringify(d)); return path; };
  // an index that holds code but is not the Realm's (its own reads contract), and a manifest hash that is not the kernel's
  const staleIndex = write("stale-index.json", { ...doc, index: { ...doc.index, address: doc.index.reads.address } });
  const staleHash = write("stale-hash.json", { ...doc, index: { ...doc.index, manifestHash: keccak256(stringToHex("a stale manifest hash")) } });
  for (const [deployment, shown] of [[staleIndex, `the index: the file names ${doc.index.reads.address}, the chain has ${doc.index.address}`], [staleHash, `the index manifest hash: the file has ${keccak256(stringToHex("a stale manifest hash"))}, the chain has ${doc.index.manifestHash}`]]) {
    // real runs, each of which would send creations first: a new registry, and a new index generation
    for (const [swap, s] of [["registry", 8], ["index", 8]]) {
      const out = join(tmp, `stale-${swap}`);
      const e = await refused(upgrade(options({ deployment, swap, salt: salt(s), out })), "STALE_DEPLOYMENT");
      assert.equal(e.exitCode, 1);
      assert.ok(e.message.toLowerCase().includes(shown.toLowerCase()), e.message);
      assert.match(e.message, /Nothing was sent\.$/);
      assert.ok(!existsSync(join(out, "upgrade-journal.json")), "no journal: nothing was begun");
    }
    // and a dry run says the same
    await refused(upgrade(options({ deployment, swap: "none", dryRun: true, env: {} })), "STALE_DEPLOYMENT");
  }
  assert.deepEqual([await nonce(), Number(await rpc("eth_blockNumber"))], before, "the signer's nonce did not move: nothing was sent");
});

async function refuseEditedTopic(name, opts) {
  const doc = JSON.parse(readFileSync(manifest, "utf8"));
  const dir = mkdtempSync(join(tmp, "edited-topic-"));
  const deployment = join(dir, "deployment.json");
  const out = join(dir, "out");
  // Keep the address, manifest hash and execution set intact. Substitute a different registered Type.
  doc.typeIds[name] = doc.typeIds["text/1"];
  writeFileSync(deployment, JSON.stringify(doc));
  const before = [await nonce(), await rpc("eth_blockNumber")];
  const e = await refused(upgrade({ ...opts, deployment, out }), "STALE_DEPLOYMENT");
  assert.ok(e.message.includes(name), e.message);
  assert.equal(e.exitCode, 1);
  assert.deepEqual([await nonce(), await rpc("eth_blockNumber")], before);
  assert.ok(!existsSync(out), "refuse before creating the journal");
}

for (const name of ["topic/1", "topic-word/1"]) {
  test(`a new index refuses an edited ${name} before any creation`, { timeout: 120_000 }, async (t) => {
    if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
    const snap = await rpc("evm_snapshot");
    try {
      await refuseEditedTopic(name, options({ swap: "index", salt: salt(8) }));
    } finally {
      assert.equal(await rpc("evm_revert", [snap]), true);
    }
  });
}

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
  if (dry.artifactsMode !== "release") assert.equal(dry.releaseDigest, null, `${dry.artifactsMode} artifacts are not checked against a release`);
  assert.deepEqual(dry.swap, { asked: ["ingress"], units: ["LedgerIngress", "LedgerControl", "LedgerCore"], added: ["LedgerControl", "LedgerCore"], index: false });
  // anvil takes a state override, so every step has the node's own estimate before any contract exists
  assert.deepEqual(dry.estimate.steps.map((s) => [s.id, s.basis, s.gas > 0]), [["ingress", "eth_estimateGas", true], ["control", "eth_estimateGas", true], ["ledger", "eth_estimateGas", true], ["activate", "eth_estimateGas", true]]);
  // every step priced: nothing is listed as not priced, and the total excludes nothing
  assert.deepEqual([dry.estimate.notPriced, dry.estimate.totalExcludes], [[], []]);
  // without a salt the artifacts give the live address
  for (const swap of ["ledger", "registry", "ingress"]) {
    const e = await refused(upgrade(options({ swap, out: join(tmp, "nothing") })), "NOTHING_TO_SWAP");
    assert.match(e.message, /Nothing was sent/);
  }
  const e = await refused(upgrade(options({ env: { EFS_DEPLOY_KEY: generatePrivateKey() }, swap: "none", out: join(tmp, "stranger") })), "OWNER");
  assert.match(e.message, /only the owner can activate/);
  await refused(upgrade(options({ swap: "none", out: join(tmp, "deploy") })), "BAD_OPTION"); // --out is the manifest's own directory
  await refused(upgrade(options({ swap: "none", chainId: CHAIN_ID + 1, out: join(tmp, "chain") })), "BAD_OPTION");
  assert.deepEqual([await nonce(), Number(await rpc("eth_blockNumber"))], before, "none of this sent anything");
});

const committedPrague = join(root, "artifacts", "prague");
const releaseBytes = () => readFileSync(join(root, "release/release.json"));
const digest = (bytes) => `0x${createHash("sha256").update(bytes).digest("hex")}`;
const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));
async function upgradeCommand(t, { deployment = manifest, artifacts, out, swap = "registry", dryRun = false }) {
  const args = [join(root, "tools/efs-upgrade.mjs"), "--json", "--rpc", url, "--chain-id", String(CHAIN_ID), "--poll-ms", "20",
    "--deployment", deployment, "--artifacts", artifacts, "--swap", swap, "--salt", salt(19), "--out", out];
  if (dryRun) args.push("--dry-run");
  return promisify(execFile)(process.execPath, args, {
    cwd: root, timeout: 60_000, signal: t.signal, env: { ...process.env, EFS_DEPLOY_KEY: dryRun ? "" : FIXTURE_KEY },
  });
}

test("an unchecked release-layout override has no upgrade digest", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const snap = await rpc("evm_snapshot");
  try {
    const genesis = readJSON(manifest);
    const expected = digest(releaseBytes());
    assert.equal(genesis.releaseDigest, expected);
    const canonicalOut = join(tmp, "canonical-release");
    const control = JSON.parse((await upgradeCommand(t, { artifacts: committedPrague, swap: "none", out: canonicalOut })).stdout);
    assert.deepEqual([control.ok, control.verified.ok, control.sent, control.artifactsMode], [true, true, 1, "release"]);
    const checked = readJSON(control.manifest);
    assert.deepEqual([control.releaseDigest, readJSON(control.record).releaseDigest, checked.upgrades.at(-1).releaseDigest], Array(3).fill(expected));
    assert.equal(checked.releaseDigest, genesis.releaseDigest);

    const artifacts = join(tmp, "unchecked-release/artifacts/prague");
    cpSync(committedPrague, artifacts, { recursive: true });
    const out = join(tmp, "unchecked-upgrade");
    const chosen = { deployment: control.manifest, artifacts, out };
    const before = [await nonce(), await rpc("eth_blockNumber")];
    const dry = await upgradeCommand(t, { ...chosen, dryRun: true });
    const preview = JSON.parse(dry.stdout);
    assert.deepEqual([preview.ok, preview.artifactsMode, preview.sent, preview.releaseDigest], [true, "release", 0, null]);
    assert.match(dry.stderr, /WARNING:.*not checked against.*releaseDigest.*null/);
    assert.deepEqual([await nonce(), await rpc("eth_blockNumber")], before, "dry run sent nothing");
    assert.equal(existsSync(out), false, "dry run wrote nothing");

    const run = await upgradeCommand(t, chosen);
    const result = JSON.parse(run.stdout);
    const upgraded = readJSON(result.manifest);
    assert.deepEqual([result.ok, result.verified.ok, result.sent], [true, true, 2]);
    assert.deepEqual([result.releaseDigest, readJSON(result.record).releaseDigest, upgraded.upgrades.at(-1).releaseDigest], [null, null, null]);
    assert.match(run.stderr, /WARNING:.*not checked against.*releaseDigest.*null/);
    assert.equal(upgraded.releaseDigest, genesis.releaseDigest);
    assert.deepEqual(upgraded.upgrades.slice(0, -1), checked.upgrades);
  } finally {
    assert.equal(await rpc("evm_revert", [snap]), true);
  }
});

test("a checked override attributes the exact manifest bytes beside its artifacts", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const alt = join(tmp, "alternate-release");
  const artifacts = join(alt, "artifacts/prague");
  // The registry upgrade does not need a gateway artifact even when the manifest lists it.
  cpSync(committedPrague, artifacts, { recursive: true, filter: (path) => !path.endsWith("/EfsWeb3Gateway.json") });
  const bytes = Buffer.concat([releaseBytes(), Buffer.from(" \n")]);
  mkdirSync(join(alt, "release"));
  writeFileSync(join(alt, "release/release.json"), bytes);
  const expected = digest(bytes);
  assert.notEqual(expected, digest(releaseBytes()));

  const out = join(tmp, "alternate-upgrade");
  const before = [await nonce(), await rpc("eth_blockNumber")];
  const dry = await upgradeCommand(t, { artifacts, out, dryRun: true });
  const preview = JSON.parse(dry.stdout);
  assert.deepEqual([preview.ok, preview.artifactsMode, preview.sent, preview.releaseDigest], [true, "release", 0, expected]);
  assert.doesNotMatch(dry.stderr, /WARNING:.*not checked against/);
  const indexPreview = JSON.parse((await upgradeCommand(t, { artifacts, out, swap: "index", dryRun: true })).stdout);
  assert.deepEqual([indexPreview.ok, indexPreview.swap.index, indexPreview.sent, indexPreview.releaseDigest], [true, true, 0, expected]);
  assert.deepEqual([await nonce(), await rpc("eth_blockNumber")], before);

  const snap = await rpc("evm_snapshot");
  try {
    const result = JSON.parse((await upgradeCommand(t, { artifacts, out })).stdout);
    const upgraded = readJSON(result.manifest);
    assert.deepEqual([result.ok, result.verified.ok, result.sent], [true, true, 2]);
    assert.deepEqual([result.releaseDigest, readJSON(result.record).releaseDigest, upgraded.upgrades.at(-1).releaseDigest], Array(3).fill(expected));
    assert.equal(upgraded.releaseDigest, readJSON(manifest).releaseDigest);
  } finally {
    assert.equal(await rpc("evm_revert", [snap]), true);
  }

  // A rehearsal can accept an unknown target, but conflicting target declarations cannot support attribution.
  const indexPath = join(artifacts, "index.json");
  const index = readFileSync(indexPath);
  writeFileSync(indexPath, JSON.stringify({ ...JSON.parse(index), target: "shanghai" }));
  const ambiguous = await upgradeCommand(t, { artifacts, out, dryRun: true });
  assert.equal(JSON.parse(ambiguous.stdout).releaseDigest, null, "the directory and index disagree about the target");
  writeFileSync(indexPath, index);

  const path = join(artifacts, "TypeRegistry.json");
  const changed = readJSON(path);
  changed.deployedBytecode += "00";
  writeFileSync(path, JSON.stringify(changed));
  const refusedOut = join(tmp, "mismatch-upgrade");
  await assert.rejects(upgradeCommand(t, { artifacts, out: refusedOut }), (e) => {
    assert.match(e.stderr, /TypeRegistry\.json: runtime differs from release\/release\.json/);
    return true;
  });
  assert.deepEqual([await nonce(), await rpc("eth_blockNumber")], before, "a release mismatch sent nothing");
  assert.equal(existsSync(refusedOut), false, "no upgrade journal on a release mismatch");
});

test("an upgrade refuses artifact hashes that differ from the captured release", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const alt = join(tmp, "release-guard");
  const artifacts = join(alt, "artifacts/prague");
  const release = join(alt, "release/release.json");
  cpSync(committedPrague, artifacts, { recursive: true });
  mkdirSync(join(alt, "release"));
  const original = releaseBytes();
  writeFileSync(release, original);

  for (const [unit, field, what] of [
    ["TypeRegistry", "runtimeHash", "runtime"], ["TypeRegistry", "initcodeHash", "creation code"],
    ["RealmGenesis", "runtimeHash", "runtime"], ["RealmGenesis", "initcodeHash", "creation code"],
  ]) {
    await t.test(`${unit} ${what}`, async (t) => {
      const next = JSON.parse(original);
      next.targets.prague.contracts[unit][field] = ZERO;
      const changed = Buffer.from(JSON.stringify(next));
      const before = [await nonce(), await rpc("eth_blockNumber")];
      const snap = await rpc("evm_snapshot");
      const out = join(alt, `refused-${unit}-${field}`);
      // Simulate two versions of the selected file at the read boundary, not a race on the real filesystem.
      const read = fs.readFileSync;
      let first = true;
      const substitute = t.mock.method(fs, "readFileSync", (path, encoding) => {
        if (path !== release) return read(path, encoding);
        const bytes = first ? original : changed;
        first = false;
        return encoding ? bytes.toString(encoding) : bytes;
      });
      syncBuiltinESMExports();
      try {
        await upgrade(options({ artifacts, out, swap: "registry", salt: salt(19) })).then(
          (result) => assert.fail(`sent ${result.sent} transaction(s) with release digest ${result.releaseDigest}, despite a ${unit} ${what} mismatch`),
          (error) => {
            assert.equal(error.code, "ARTIFACTS", error.message);
            assert.match(error.message, new RegExp(`${unit}: ${what} differs from captured release/release\\.json`));
          },
        );
        assert.deepEqual([await nonce(), await rpc("eth_blockNumber")], before, "no transactions sent on a manifest mismatch");
        assert.equal(existsSync(out), false, "no journal on a manifest mismatch");
      } finally {
        substitute.mock.restore();
        syncBuiltinESMExports();
        assert.equal(await rpc("evm_revert", [snap]), true);
      }
    });
  }
});

// Change just one RPC reply after the disposable node has processed the request.
async function withReplies(change, run) {
  const real = globalThis.fetch;
  globalThis.fetch = async (endpoint, init) => {
    const response = await real(endpoint, init);
    const request = JSON.parse(init.body);
    const reply = await response.json();
    await change(request, reply);
    return Response.json(reply);
  };
  try { return await run(); } finally { globalThis.fetch = real; }
}

test("recover a mined activation after losing the send reply, only on matching chain evidence", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(planError);
  const snap = await rpc("evm_snapshot");
  try {
    const opts = options({ swap: "registry", salt: salt(12), out: join(tmp, "lost-reply") });
    const retry = () => upgrade(opts);
    const journalPath = join(opts.out, "upgrade-journal.json");
    const journal = () => JSON.parse(readFileSync(journalPath, "utf8"));
    const before = await nonce();
    let sends = 0;
    await refused(withReplies(({ method }) => {
      if (method === "eth_sendRawTransaction" && ++sends === 2) throw new Error("lost activation response");
    }, retry), "NODE_UNREACHABLE");
    const original = journal();
    const [creation, activation] = original.transactions;
    let receipt;
    for (let i = 0; i < 100 && !receipt; i++) {
      receipt = await rpc("eth_getTransactionReceipt", [activation.hash]);
      if (!receipt) await sleep(20);
    }
    assert.equal(receipt?.status, "0x1");
    assert.deepEqual([creation.status, activation.status, await nonce()], ["success", "sent", before + 2]);
    const blockNumber = Number(receipt.blockNumber);
    const gasUsed = Number(receipt.gasUsed);
    const effectiveGasPrice = BigInt(receipt.effectiveGasPrice).toString();
    const success = { ...activation, status: "success", blockNumber, gasUsed, effectiveGasPrice };
    const refusal = async (transactions, change = () => {}) => {
      const out = mkdtempSync(join(tmp, "bad-evidence-"));
      const path = join(out, "upgrade-journal.json");
      if (transactions) writeFileSync(path, JSON.stringify({ ...original, transactions }));
      await refused(withReplies(change, () => upgrade({ ...opts, out })), "ACTIVATION_EVIDENCE");
      assert.equal(await nonce(), before + 2);
      assert.ok(!existsSync(join(out, "efs-deployment.json")));
      assert.ok(!existsSync(join(out, "efs-upgrade.json")));
      if (transactions) assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).transactions, transactions);
    };
    await t.test("a different successful transaction cannot stand in for the activation", () =>
      refusal([creation, { ...creation, id: "activate" }]));
    await t.test("a success cannot inflate its gas", () => refusal([creation, { ...success, gasUsed: gasUsed + 1 }]));
    await t.test("a sent entry cannot misstate its fee cap", () => refusal([creation, { ...activation, maxFeePerGas: "0" }]));
    await t.test("a duplicate success cannot collect twice", () => refusal([creation, success, success]));
    const declined = { ...activation, status: "refused", error: "declined" };
    await t.test("a refusal alone cannot explain a mined activation", () => refusal([creation, declined]));
    await t.test("a refusal cannot itself claim gas", () => refusal([creation, { ...declined, gasUsed }, success]));
    await t.test("a success under another id cannot collect the activation fee", () => refusal([creation, { ...success, id: "ledger" }]));
    for (const [name, edit] of [
      ["missing receipt", () => null],
      ["wrong transaction", (r) => ({ ...r, transactionHash: creation.hash })],
      ["wrong block", (r) => ({ ...r, blockHash: ZERO })],
      ["wrong position", (r) => ({ ...r, transactionIndex: "0x1" })],
      ["missing activation event", (r) => ({ ...r, logs: [] })],
      ["wrong admission high", (r) => {
        const event = r.logs.find((log) => log.topics[2] === original.toExecutionSet);
        event.data = event.data.slice(0, 66) + "0".repeat(64) + event.data.slice(130);
        return r;
      }],
      ["missing fee", (r) => ({ ...r, effectiveGasPrice: null })],
      ["gas below cumulative delta", (r) => ({ ...r, gasUsed: toHex(gasUsed - 1) })],
      ["cumulative gas below block total", (r) => ({ ...r, gasUsed: "0x1", cumulativeGasUsed: "0x1" })],
    ]) await t.test(name, () => refusal(original.transactions, ({ method }, reply) => {
      if (method === "eth_getTransactionReceipt") reply.result = edit(reply.result);
    }));
    await t.test("matching unsigned prices cannot override the signed fee and block base", () => refusal(original.transactions, ({ method, params }, reply) => {
      const price = toHex(BigInt(effectiveGasPrice) + 1n);
      if (method === "eth_getBlockByNumber" && params[0] === receipt.blockNumber && params[1]) reply.result.transactions[0].gasPrice = price;
      if (method === "eth_getTransactionReceipt") reply.result.effectiveGasPrice = price;
    }));
    for (const [name, change] of [["value", { value: "0x1" }], ["sender", { from: receipt.to }], ["input", { input: "0x" }], ["signature", { r: ZERO }]]) {
      await t.test(`lost journal: wrong ${name}`, () => refusal(null, ({ method, params }, reply) => {
        if (method === "eth_getBlockByNumber" && params[0] === receipt.blockNumber && params[1]) Object.assign(reply.result.transactions[0], change);
      }));
    }
    const paid = BigInt(creation.gasUsed) * BigInt(creation.effectiveGasPrice) + BigInt(gasUsed) * BigInt(effectiveGasPrice);
    for (let i = 0; i < 2; i++) {
      const r = await retry();
      assert.deepEqual([r.ok, r.sent, r.alreadyActivated, await nonce()], [true, 0, true, before + 2]);
      const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
      for (const row of [dep.activation, dep.upgrades.at(-1)]) assert.deepEqual([row.txHash, row.blockNumber], [activation.hash, blockNumber]);
      assert.deepEqual(journal().transactions, [creation, success]);
      assert.deepEqual([r.gasUsed, r.feeWei], [creation.gasUsed + gasUsed, paid.toString()]);
    }
  } finally { assert.equal(await rpc("evm_revert", [snap]), true); }
});

test("the same signed activation can succeed once after a send refusal", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(planError);
  const snap = await rpc("evm_snapshot");
  const run = () => upgrade(options({ swap: "none", out: join(tmp, "refusal-retry") }));
  const real = globalThis.fetch;
  const was = await nonce();
  try {
    // Refuse before the node sees the broadcast; the nonce and fee quote cannot move.
    globalThis.fetch = async (endpoint, init) => {
      const { method, id } = JSON.parse(init.body);
      return method === "eth_sendRawTransaction"
        ? Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "temporarily refused" } })
        : real(endpoint, init);
    };
    await refused(run(), "SEND_REFUSED");
    globalThis.fetch = real;
    assert.equal(await nonce(), was);
    for (const sent of [1, 0]) {
      const r = await run();
      const [declined, mined] = r.transactions;
      assert.deepEqual([r.ok, r.sent, await nonce()], [true, sent, was + 1]);
      assert.deepEqual([declined.hash, declined.status, declined.feeWei, mined.status], [mined.hash, "refused", null, "success"]);
      assert.deepEqual([r.gasUsed, r.feeWei], [mined.gasUsed, mined.feeWei]);
    }
  } finally {
    globalThis.fetch = real;
    assert.equal(await rpc("evm_revert", [snap]), true);
  }
});

async function queueTransfers(count, tip) {
  const other = privateKeyToAccount(generatePrivateKey());
  await rpc("anvil_setBalance", [other.address, toHex(10n ** 18n)]);
  let hash;
  for (let nonce = 0; nonce < count; nonce++) {
    const raw = await other.signTransaction({ chainId: CHAIN_ID, type: "eip1559", to: OWNER, value: 0n, nonce, gas: 21_000n, maxFeePerGas: 1_000_000_000n + tip, maxPriorityFeePerGas: tip });
    hash = await rpc("eth_sendRawTransaction", [raw]);
  }
  return hash;
}

test("a later transaction uses the preceding receipt to check its own gas", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(planError);
  const snap = await rpc("evm_snapshot");
  try {
    await rpc("evm_setAutomine", [false]);
    const prior = await queueTransfers(2, 50_000_000_000n);
    const run = () => upgrade(options({ swap: "none", out: join(tmp, "shared-block") }));
    const result = await withReplies(async ({ method }) => {
      if (method === "eth_sendRawTransaction") await rpc("evm_mine");
    }, run);
    const receipt = await rpc("eth_getTransactionReceipt", [result.transactions[0].hash]);
    assert.deepEqual([result.ok, receipt.transactionIndex, result.gasUsed], [true, "0x2", Number(receipt.cumulativeGasUsed) - 42_000]);
    await refused(withReplies(({ method, params }, reply) => {
      if (method === "eth_getTransactionReceipt" && params[0] === prior) reply.result.cumulativeGasUsed = "0x1";
    }, run), "ACTIVATION_EVIDENCE");
    await refused(withReplies(({ method, params }, reply) => {
      if (method === "eth_getTransactionReceipt" && params[0] === prior) reply.result.gasUsed = toHex(21_001);
    }, run), "ACTIVATION_EVIDENCE");
  } finally {
    await rpc("evm_setAutomine", [true]);
    assert.equal(await rpc("evm_revert", [snap]), true);
  }
});

test("a dropped verification reply preserves the broadcast and a nonfinal activation leaves gas for the next transfer", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(planError);
  const snap = await rpc("evm_snapshot");
  try {
    await rpc("evm_setAutomine", [false]);
    const out = join(tmp, "nonfinal");
    const run = () => upgrade(options({ swap: "none", out, priorityFee: 2_000_000_000 }));
    const was = await nonce();
    const transfer = await queueTransfers(1, 0n);
    const error = await refused(withReplies(async ({ method, params }) => {
      if (method === "eth_sendRawTransaction") await rpc("evm_mine");
      if (method === "eth_getBlockByNumber" && params[1]) throw new Error("lost block response");
    }, run), "NODE_UNREACHABLE");
    const path = join(out, "upgrade-journal.json");
    const [entry] = JSON.parse(readFileSync(path, "utf8")).transactions;
    const receipt = await rpc("eth_getTransactionReceipt", [entry.hash]);
    const tail = await rpc("eth_getTransactionReceipt", [transfer]);
    assert.deepEqual([entry.status, receipt.transactionIndex, tail.transactionIndex, tail.blockHash, Number(tail.gasUsed)], ["sent", "0x0", "0x1", receipt.blockHash, 21_000]);
    await t.test("transport failure identifies the broadcast and journal", () => {
      assert.match(error.message, /verif.*after broadcast/i);
      assert.ok(error.message.includes(entry.hash) && error.message.includes(path), error.message);
      assert.doesNotMatch(error.message, /nothing was sent/i);
    });
    await refused(withReplies(({ method, params }, reply) => {
      if (method === "eth_getTransactionReceipt" && params[0] === entry.hash) {
        reply.result.gasUsed = reply.result.cumulativeGasUsed = toHex(BigInt(receipt.gasUsed) + 1n);
      }
    }, run), "ACTIVATION_EVIDENCE");
    assert.ok(!existsSync(join(out, "efs-deployment.json")));
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).transactions, [entry]);
    const result = await run();
    assert.deepEqual([result.ok, result.sent, await nonce(), result.gasUsed], [true, 0, was + 1, Number(receipt.gasUsed)]);
  } finally {
    await rpc("evm_setAutomine", [true]);
    assert.equal(await rpc("evm_revert", [snap]), true);
  }
});

for (const [fault, fields] of [["no log", { logs: [] }], ["false revert", { status: "0x0" }]]) {
  test(`a bad first activation receipt (${fault}) stays unresolved and cannot trigger a resend`, { timeout: 120_000 }, async (t) => {
    if (planError) return t.skip(planError);
    const snap = await rpc("evm_snapshot");
    const out = join(tmp, `bad-first-${fault}`);
    const run = () => upgrade(options({ swap: "none", out }));
    try {
      await refused(withReplies(({ method }, reply) => {
        if (method === "eth_getTransactionReceipt" && reply.result) Object.assign(reply.result, fields);
      }, run), "ACTIVATION_EVIDENCE");
      assert.equal(JSON.parse(readFileSync(join(out, "upgrade-journal.json"), "utf8")).transactions[0].status, "sent");
      assert.ok(!existsSync(join(out, "efs-deployment.json")));
    } finally { assert.equal(await rpc("evm_revert", [snap]), true); }
    const was = await nonce();
    await refused(run(), "ACTIVATION_EVIDENCE");
    assert.equal(await nonce(), was);
  });
}

test("an activation that replaces nothing; the same command again sends nothing; an old manifest is refused", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const old = manifest;
  const out = join(tmp, "r3");
  const r = await upgrade(options({ swap: "none", out }));
  assert.equal(r.verified.ok, true, r.verified.failures.join("\n"));
  assert.deepEqual([r.sent, r.toRevision, r.transactions.map((x) => x.id)], [1, 3, ["activate"]]);
  const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(dep, `efs-deployment-${dep.schema.split("/")[1]}.schema.json`), []);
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
  await t.test("no journal: still recover the public hash, not the expense", () => {
    const recovered = JSON.parse(readFileSync(lost.manifest, "utf8"));
    assert.deepEqual([recovered.activation.txHash, recovered.upgrades.at(-1).txHash], [dep.activation.txHash, dep.activation.txHash]);
    assert.equal(recovered.activation.blockNumber, dep.activation.blockNumber);
    assert.deepEqual([lost.transactions, lost.gasUsed, lost.feeWei], [[], 0, "0"]);
  });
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
  assert.deepEqual(validate(dep, `efs-deployment-${dep.schema.split("/")[1]}.schema.json`), []);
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
  assert.deepEqual(validate(dep, `efs-deployment-${dep.schema.split("/")[1]}.schema.json`), []);
  assert.notEqual(dep.contracts.TypeRegistry.address, was.contracts.TypeRegistry.address);
  assert.deepEqual([dep.proxies.registry.implementation, dep.contracts.LedgerCore, dep.upgrades.length], [dep.contracts.TypeRegistry.address, was.contracts.LedgerCore, 3]);
  const again = await upgrade(options({ swap: "registry", salt: salt(5), out: join(tmp, "r5") }));
  assert.deepEqual([again.ok, again.sent, again.alreadyActivated], [true, 0, true]);
  // every Type registered before is still there
  assert.equal(Number(await call(dep.registry, "TypeRegistry", "catalogCount")), dep.profile.length);
  manifest = r.manifest;
});

const describe = (dep) => call(dep.readers.ledgerReads, "LedgerReads", "describe", [dep.ledger]);
/** Sends one publication built by `publication`, and returns its receipt. */
async function sendPublication(dep, p, gas = 3_000_000n) {
  const fee = BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).baseFeePerGas) * 2n;
  const raw = await ACCOUNT.signTransaction({ chainId: CHAIN_ID, type: "eip1559", to: dep.ledger, data: p.data, value: 0n, gas, nonce: await nonce(), maxFeePerGas: fee, maxPriorityFeePerGas: 0n });
  const hash = await rpc("eth_sendRawTransaction", [raw]);
  for (let i = 0; i < 100; i++) { const rc = await rpc("eth_getTransactionReceipt", [hash]); if (rc) return rc; await sleep(20); }
  throw new Error("no receipt");
}
/** The index family `name` of the generation `dep.index.address`: [coverage, from, through] (3 is COMPLETE). */
const coverage = async (dep, name) => (await call(dep.index.address, "IndexReads", "coverage", [keccak256(stringToHex(`efs/family/${name}/1`)), ZERO])).slice(0, 3).map(Number);

/** One publication of `actions` by the owner, under the execution set `dep` names. */
async function write(dep, actions, bodies = actions.map(() => "0x"), gas = 30_000_000n) {
  const principal = keys.principal(OWNER);
  const [nonceOf] = await call(dep.ledger, "LedgerCore", "nonceOf", [principal]);
  const ctx = { nonce: nonceOf, deadline: 0n, expectedExecutionSet: dep.activation.executionSet, expectedAcceptanceProfile: await call(dep.contracts.LedgerIngress.address, "LedgerIngress", "acceptanceProfileOf", [dep.ledger, actions]), expectedPrincipal: principal };
  const data = encodeFunctionData({ abi: artifact("LedgerCore").abi, functionName: "execute", args: [actions, bodies, ctx, "0x"] });
  const receipt = await sendPublication(dep, { data }, gas);
  assert.equal(receipt.status, "0x1");
  return Number(BigInt(receipt.gasUsed));
}
const BLANK = { typeId: ZERO, bodyHashOrRecordId: ZERO, purpose: ZERO, subject: ZERO, role: ZERO, target: ZERO, expectedRevision: 0n, saltOrStrength: ZERO };
/** `n` first negatives: the dearest small action there is, so 64 of them are far over one walk of `TIGHT`. */
const negatives = (n, first = 0) => Array.from({ length: n }, (_, i) => ({ ...BLANK, kind: ACTION.UNBIND, purpose: PURPOSE.TAG, subject: salt(0xe5f200), role: salt(0x70001 + first + i) }));
/** Room for the deployer's steps and not for a walk of 64 units of `negatives`. */
const TIGHT = 9_500_000;
const walksOf = (r) => r.transactions.filter((x) => x.id.startsWith("build-"));
const unitsOf = (x) => Number(/at most (\d+) units?\)$/.exec(x.what)[1]);
const progress = (generation) => call(generation, "RealmIndex", "progress");

/** The test's chain behind another loopback port: `before(call)` runs before a request is passed on, and an answer it
 *  returns is sent instead. */
async function inFront(before) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      res.setHeader("connection", "close");
      res.setHeader("content-type", "application/json");
      try {
        const asked = JSON.parse(body);
        const answer = await before(asked);
        res.end(answer ? JSON.stringify({ jsonrpc: "2.0", id: asked.id, ...answer }) : await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body })).text());
      } catch (e) { res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `the test's proxy: ${e.message}` } })); }
    });
  });
  for (let port = 18959; port >= 18940; port--) {
    const ok = await new Promise((done) => { server.once("error", () => done(false)); server.listen(port, "127.0.0.1", () => done(true)); });
    if (ok) return { url: `http://127.0.0.1:${port}`, close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }) };
  }
  throw new Error("no free port from 18940 to 18959 for the proxy");
}
/** Another account, for what must not use the owner's nonce: that one is the run's. */
async function somebodyElse() {
  const address = "0x00000000000000000000000000000000000E5F5e"; // not the node's first account: that is the owner
  await rpc("anvil_impersonateAccount", [address]);
  await rpc("anvil_setBalance", [address, toHex(10n ** 20n)]);
  return address;
}
/** One mined publication by that account: a CREATE, named by `i`. */
async function lateWrite(dep, i) {
  const from = await somebodyElse();
  const principal = keys.principal(from);
  const actions = [{ ...BLANK, kind: ACTION.CREATE, saltOrStrength: salt(i) }];
  const [nonceOf] = await call(dep.ledger, "LedgerCore", "nonceOf", [principal]);
  const ctx = { nonce: nonceOf, deadline: 0n, expectedExecutionSet: dep.activation.executionSet, expectedAcceptanceProfile: await call(dep.contracts.LedgerIngress.address, "LedgerIngress", "acceptanceProfileOf", [dep.ledger, actions]), expectedPrincipal: principal };
  const hash = await rpc("eth_sendTransaction", [{ from, to: dep.ledger, gas: toHex(5_000_000), data: encodeFunctionData({ abi: artifact("LedgerCore").abi, functionName: "execute", args: [actions, ["0x"], ctx, "0x"] }) }]);
  for (let k = 0; k < 100; k++) { const rc = await rpc("eth_getTransactionReceipt", [hash]); if (rc) { assert.equal(rc.status, "0x1"); return; } await sleep(20); }
  assert.fail("the late publication has no receipt");
}
/** Whether a request asks the node to estimate the activation. */
const isActivation = (c) => c.method === "eth_estimateGas" && String(c.params[0].data).startsWith(toFunctionSelector(artifact("RealmController").abi.find((x) => x.name === "activate")));
/** What the mined transactions of a run's journal cost, from the chain's receipts: [gas, wei]. */
async function paidFor(transactions) {
  let [gas, wei] = [0, 0n];
  for (const hash of new Set(transactions.map((x) => x.hash))) {
    const rc = await rpc("eth_getTransactionReceipt", [hash]);
    if (rc) [gas, wei] = [gas + Number(rc.gasUsed), wei + BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice)];
  }
  return [gas, wei.toString()];
}
/** `f` on a throwaway copy of the chain's state. */
async function undone(f) {
  const snap = await rpc("evm_snapshot");
  try { return await f(); } finally { assert.equal(await rpc("evm_revert", [snap]), true); }
}

test("the build position: the release's layout, the contract's profile, and what is refused as no position", async () => {
  const gen = JSON.parse(readFileSync(join(root, "vectors/layout.json"), "utf8")).namespaces["efs.index.gen"];
  assert.deepEqual([BUILD_PROFILE.progressSlot, BUILD_PROFILE.walkSlot], [gen.root, toHex(BigInt(gen.root) + 2n, { size: 32 })]);
  const at = Object.fromEntries(gen.fields.map((f) => [f.name, [f.slot, f.offset, f.bytes]]));
  assert.deepEqual(at, { "progress.lastProcessed": [0, 0, 6], "progress.lastPublication": [0, 6, 6], "progress.liveStarted": [0, 12, 1], "progress.replayStage": [0, 13, 1], "progress.partThrough": [0, 14, 6], walkAt: [2, 0, 32] });
  assert.ok(readFileSync(join(root, "src/index/IndexProfiles.sol"), "utf8").includes(`keccak256("${BUILD_PROFILE.name}")`), "src/index/IndexProfiles.sol names another BUILD profile");
  const word = (p) => toHex([["lastProcessed", 0n], ["lastPublication", 48n], ["liveStarted", 96n], ["stage", 104n], ["partThrough", 112n]].reduce((w, [k, shift]) => w | BigInt(p[k] ?? 0) << shift, 0n), { size: 32 });
  const good = { lastProcessed: 9n, lastPublication: 3n, liveStarted: 0n, stage: 1n, partThrough: 12n };
  assert.deepEqual(decodeBuildPosition(word(good), salt(7)), { ...good, walkAt: 7n });
  // the first action of a publication, not finished: nothing of it folded, part way up its topic
  assert.deepEqual(decodeBuildPosition(word({ ...good, partThrough: 9n }), salt(7)), { ...good, partThrough: 9n, walkAt: 7n });
  for (const [what, p, walk] of [["a stop before the frontier", { ...good, partThrough: 8n }, 0], ["a walk and no stop", { ...good, partThrough: 0n }, 7], ["more publications than admissions", { ...good, lastPublication: 10n }, 0], ["no stage", { ...good, stage: 0n }, 0], ["stage 5", { ...good, stage: 5n }, 0], ["liveStarted 2", { ...good, liveStarted: 2n }, 0]]) {
    assert.equal(decodeBuildPosition(word(p), salt(walk)), null, what);
  }
  assert.equal(decodeBuildPosition(toHex(BigInt(word(good)) | 1n << 160n, { size: 32 }), ZERO), null, "a set bit past the last field");
});

test("a fresh build goes on inside a publication no single walk can fold", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const dep = JSON.parse(readFileSync(manifest, "utf8"));
  for (const buildUnits of [0, 1.5, 2 ** 32]) await refused(upgrade(options({ swap: "index", buildUnits, dryRun: true })), "BAD_OPTION");
  const opt = (i, more = {}) => options({ swap: "index", salt: salt(100 + i), testFreshStores: ["posting", "bitmap"], txGasCap: TIGHT, out: join(tmp, `steps-${i}`), ...more });
  /** Stops a run as soon as the generation exists, before its first walk. */
  const created = async (o) => {
    const stop = Object.assign(new Error("stop"), { code: "STOP" });
    await refused(upgrade({ ...o, log: (l) => { if (/^efs-upgrade: IndexDeployer\.step: RealmIndex: .*, block /.test(l)) throw stop; } }), "STOP");
  };
  const finished = async (o, generation) => {
    const r = await upgrade(o);
    assert.ok(r.ok && r.verified.ok, r.verified.failures?.join("\n"));
    const now = JSON.parse(readFileSync(r.manifest, "utf8"));
    const through = Number((await describe(now)).admissions);
    assert.deepEqual([now.index.address, Number((await progress(generation))[0])], [generation, through]);
    for (const family of ["place", "position-authors", "by-type", "scope"]) assert.deepEqual(await coverage(now, family), [3, 1, through], family);
    return r;
  };
  await undone(async () => {
    const boundary = (await describe(dep)).admissions;
    await write(dep, negatives(64));

    await t.test("halved until it fits, and raised again", () => undone(async () => {
      const planned = await upgrade(opt(0, { dryRun: true }));
      const r = await finished(opt(0), planned.index.generation);
      const walks = walksOf(r);
      assert.ok(walks.some((x) => /inside publication \d+, after admission \d+/.test(x.what)), walks.map((x) => x.what).join("\n"));
      assert.ok(walks.some((x) => unitsOf(x) < 64) && walks.every((x) => x.status === "success" && Number(x.gasLimit) <= TIGHT), walks.map((x) => `${x.what}: ${x.gasUsed}`).join("\n"));
      assert.equal((await upgrade(opt(0))).sent, 0);
      t.diagnostic(`${boundary + 64n} admissions at a cap of ${TIGHT}: ${walks.map((x) => `${unitsOf(x)} units ${x.gasUsed}`).join(", ")}`);
    }));

    await t.test("one unit that does not fit is refused by name, and the same command finishes with more room", () => undone(async () => {
      const planned = await upgrade(opt(1, { dryRun: true }));
      await created(opt(1));
      const sent = await nonce();
      // a unit costs less than the activation, so no cap refuses one alone: the node says every walk needs 17,000,000
      const selector = toFunctionSelector("buildUnits(uint32)");
      const front = await inFront((c) => (c.method === "eth_estimateGas" && String(c.params[0].data).startsWith(selector) ? { result: toHex(17_000_000) } : null));
      const e = await refused(upgrade(opt(1, { rpc: front.url })), "GAS_CAP").finally(front.close);
      assert.match(e.message, /^One unit of the build, after admission 0, does not fit\. The activation was not sent; the Realm is unchanged\./);
      assert.equal(await nonce(), sent, "nothing was sent");
      assert.equal((await describe(dep)).index, dep.index.address);
      await finished(opt(1), planned.index.generation);
    }));

    await t.test("a node that will not estimate a large walk is asked for a smaller one; a refusal of the contract is not retried", () => undone(async () => {
      const planned = await upgrade(opt(2, { dryRun: true }));
      await created(opt(2));
      const selector = toFunctionSelector("buildUnits(uint32)");
      const asked = [];
      let answer = (units) => (units > 8 ? { error: { code: -32000, message: "gas required exceeds allowance (50000000)" } } : null);
      const front = await inFront(async (c) => {
        const data = c.params?.[0]?.data;
        if (c.method !== "eth_estimateGas" || !String(data).startsWith(selector)) return null;
        asked.push(Number(BigInt(`0x${data.slice(10)}`)));
        return answer(asked.at(-1));
      });
      try {
        answer = () => ({ error: { code: 3, message: "execution reverted", data: encodeErrorResult({ abi: artifact("RealmIndex").abi, errorName: "E_BUILD", args: [2] }) } });
        const e = await refused(upgrade(opt(2, { rpc: front.url })), "WOULD_REVERT");
        assert.match(e.message, /E_BUILD\(2\)/);
        assert.deepEqual(asked.splice(0), [64], "asked once");
        answer = () => ({ error: { code: -32000, message: "gas required exceeds allowance (50000000)" } });
        assert.match((await refused(upgrade(opt(2, { rpc: front.url })), "ESTIMATE_CAP")).message, /^One unit of the build/);
        assert.deepEqual(asked.splice(0), [64, 32, 16, 8, 4, 2, 1]);
        answer = (units) => (units > 8 ? { error: { code: -32000, message: "gas required exceeds allowance (50000000)" } } : null);
        const r = await finished(opt(2, { rpc: front.url }), planned.index.generation);
        assert.ok(walksOf(r).every((x) => unitsOf(x) <= 8) && asked.slice(0, 4).join() === "64,32,16,8", asked.join());
      } finally { await front.close(); }
    }));

    await t.test("somebody else continues the build, and publications land, between an estimate and its transaction", () => undone(async () => {
      const planned = await upgrade(opt(3, { dryRun: true }));
      await created(opt(3));
      const helper = await somebodyElse();
      const build = async (units) => {
        const hash = await rpc("eth_sendTransaction", [{ from: helper, to: planned.index.generation, gas: toHex(30_000_000), data: encodeFunctionData({ abi: artifact("RealmIndex").abi, functionName: "buildUnits", args: [units] }) }]);
        for (let i = 0; i < 100; i++) { const rc = await rpc("eth_getTransactionReceipt", [hash]); if (rc) { assert.equal(rc.status, "0x1"); return; } await sleep(20); }
        assert.fail("the second caller's build has no receipt");
      };
      let walks = 0;
      let late = false;
      const front = await inFront(async (c) => {
        // the second caller's units go in after the estimate, so the walk lands elsewhere than it was estimated for
        if (c.method === "eth_sendRawTransaction" && ++walks <= 3) await build(5);
        // once the build is ready: a publication lands before the activation is estimated, so it would be refused
        if (c.method === "eth_estimateGas" && !late && isActivation(c)) { late = true; await rpc("anvil_mine", ["0x1"]); await lateWrite(dep, 901); }
        return null;
      });
      const lines = [];
      try {
        const r = await finished(opt(3, { rpc: front.url, log: (l) => lines.push(l) }), planned.index.generation);
        assert.ok(late && lines.some((l) => l.includes("a publication landed after the build was ready")), lines.join("\n"));
        assert.equal(Number((await describe(dep)).admissions), Number(boundary) + 65);
        assert.equal(r.transactions.filter((x) => x.id === "activate").length, 1);
      } finally { await front.close(); }
    }));

    await t.test("a generation that keeps its position another way is refused", () => undone(async () => {
      const planned = await upgrade(opt(4, { dryRun: true }));
      await created(opt(4));
      const word = await rpc("eth_getStorageAt", [planned.index.generation, BUILD_PROFILE.progressSlot, "latest"]);
      const sent = await nonce();
      // a walk position with no interrupted publication: no build of this profile ever leaves that
      await rpc("anvil_setStorageAt", [planned.index.generation, BUILD_PROFILE.walkSlot, salt(1)]);
      assert.match((await refused(upgrade(opt(4)), "BUILD_PROFILE")).message, /does not keep its build position as efs\/index-build\/2/);
      await rpc("anvil_setStorageAt", [planned.index.generation, BUILD_PROFILE.walkSlot, ZERO]);
      assert.equal(await rpc("eth_getStorageAt", [planned.index.generation, BUILD_PROFILE.progressSlot, "latest"]), word);
      assert.equal(await nonce(), sent);
      await finished(opt(4), planned.index.generation);
    }));
  });
});

// The run before this one built the generation and stopped. A publication that lands now makes it stale again, and the
// resumed run meets that before its first walk: when it prices the activation, or when the activation is mined.
test("a resumed run whose generation was ready catches up with a late publication, and reports every gas it paid", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const dep = JSON.parse(readFileSync(manifest, "utf8"));
  const opt = (i, more = {}) => options({ swap: "index", salt: salt(300 + i), testFreshStores: ["posting", "bitmap"], out: join(tmp, `resumed-${i}`), ...more });
  const ready = async (i) => { await refused(upgrade(opt(i, { testStopBeforeActivate: true })), "TEST_STOP"); };
  const notReady = (reason) => ({ error: { code: 3, message: "execution reverted", data: encodeErrorResult({ abi: artifact("LedgerControl").abi, errorName: "E_INDEX_NOT_READY", args: [reason] }) } });
  const complete = async (r) => {
    assert.ok(r.ok && r.verified.ok, r.verified.failures?.join("\n"));
    const now = JSON.parse(readFileSync(r.manifest, "utf8"));
    const through = Number((await describe(now)).admissions);
    for (const family of ["place", "position-authors", "by-type", "scope"]) assert.deepEqual(await coverage(now, family), [3, 1, through], family);
    return now;
  };

  await t.test("the publication lands just before the activation is priced", () => undone(async () => {
    await ready(0);
    let late = 0;
    const front = await inFront(async (c) => { if (isActivation(c) && late++ === 0) await lateWrite(dep, 911); return null; });
    try {
      const was = await nonce();
      await undone(async () => {
        const lines = [];
        const dry = await upgrade(opt(0, { rpc: front.url, dryRun: true, log: (l) => lines.push(l) }));
        assert.deepEqual([dry.ok, dry.sent, dry.estimate.totalExcludes.includes("build")], [true, 0, true], JSON.stringify(dry.estimate.steps));
        assert.equal(dry.estimate.steps.find((x) => x.id === "build").gas, null);
        assert.ok(lines.some((l) => /^efs-upgrade: NOT PRICED: build /.test(l)), lines.join("\n"));
        assert.equal(await nonce(), was);
      });
      late = 0;
      const r = await upgrade(opt(0, { rpc: front.url }));
      await complete(r);
      assert.deepEqual(r.transactions.slice(-2).map((x) => [x.id.split("-")[0], x.status]), [["build", "success"], ["activate", "success"]]);
      assert.equal(r.transactions.filter((x) => x.id === "activate").length, 1);
      assert.deepEqual([r.gasUsed, r.feeWei], await paidFor(r.transactions));
    } finally { await front.close(); }
  }));

  await t.test("the publication lands after the estimate: the reverted activation is paid for, and counted", () => undone(async () => {
    await ready(1);
    let sends = 0;
    const front = await inFront(async (c) => { if (c.method === "eth_sendRawTransaction" && sends++ === 0) await lateWrite(dep, 912); return null; });
    try {
      const r = await upgrade(opt(1, { rpc: front.url }));
      const now = await complete(r);
      const activations = r.transactions.filter((x) => x.id === "activate");
      assert.deepEqual(activations.map((x) => x.status), ["reverted", "success"]);
      const paid = await paidFor(r.transactions);
      t.diagnostic(`receipts: ${paid[0]} gas; reported: ${r.gasUsed}; the reverted activation: ${activations[0].gasUsed}`);
      assert.deepEqual([r.gasUsed, r.feeWei, r.totalExcludes], [...paid, []]);
      // the manifest names the transaction that did it
      assert.equal(now.activation.txHash, activations[1].hash);
      const again = await upgrade(opt(1));
      assert.deepEqual([again.sent, again.gasUsed, again.feeWei], [0, ...paid]);
    } finally { await front.close(); }
  }));

  await t.test("any other refusal is final, also when a publication has just landed", () => undone(async () => {
    await ready(2);
    const was = await nonce();
    const run = async (nth, reason, write, code) => undone(async () => {
      let asked = 0;
      const front = await inFront(async (c) => {
        if (!isActivation(c) || ++asked !== nth) return null;
        if (write) await lateWrite(dep, 913);
        return notReady(reason);
      });
      const e = await refused(upgrade(opt(2, { rpc: front.url })), code).finally(front.close);
      assert.match(e.message, new RegExp(`E_INDEX_NOT_READY\\(${reason}\\)`));
      assert.deepEqual([asked, await nonce()], [nth, was], "refused once, and nothing was sent");
    });
    await run(1, 12, true, "ACTIVATION_WOULD_REVERT");
    await run(2, 12, true, "WOULD_REVERT");
    // "behind" is the answer, and the generation is not: nothing to build, so it is not tried again
    await run(1, 8, false, "ACTIVATION_WOULD_REVERT");
    await run(2, 8, false, "WOULD_REVERT");
  }));
});

test("the totals count a transaction whose reply was lost, and name one whose receipt cannot be had", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(planError);
  await undone(async () => {
    const out = join(tmp, "lost-creation");
    const run = (more = {}) => upgrade(options({ swap: "registry", salt: salt(13), out, ...more }));
    await refused(withReplies(({ method }) => { if (method === "eth_sendRawTransaction") throw new Error("lost creation response"); }, run), "NODE_UNREACHABLE");
    const [creation] = JSON.parse(readFileSync(join(out, "upgrade-journal.json"), "utf8")).transactions;
    assert.equal(creation.status, "sent");
    const lines = [];
    const partial = await withReplies(({ method, params }, reply) => {
      if (method === "eth_getTransactionReceipt" && params[0] === creation.hash) reply.result = null;
    }, () => run({ log: (l) => lines.push(l) }));
    const [unknown, activation] = partial.transactions;
    assert.deepEqual([partial.ok, unknown.status, unknown.feeWei, partial.totalExcludes], [true, "sent", null, [creation.hash]]);
    assert.deepEqual([partial.gasUsed, partial.feeWei], await paidFor([activation]));
    assert.ok(lines.some((l) => l.includes("at least") && l.includes(creation.hash)), lines.join("\n"));
    // the node has it now: the same command completes the figures and sends nothing
    const r = await run();
    assert.deepEqual([r.sent, r.totalExcludes, r.transactions.map((x) => x.status)], [0, [], ["success", "success"]]);
    assert.deepEqual([r.gasUsed, r.feeWei], await paidFor(r.transactions));
    assert.equal(JSON.parse(readFileSync(r.manifest, "utf8")).contracts.TypeRegistry.txHash, creation.hash);
  });
});

// Issue 27: each publication was admitted at the limit it names, and before builds stopped inside a publication the last
// three could not be folded again at that limit. Mined transactions throughout, the build's under the tool's 2^24 cap.
test("a direct writer's publications, larger than any planner makes, are rebuilt in transactions that fit", { timeout: 600_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const dep = JSON.parse(readFileSync(manifest, "utf8"));
  const types = { word: dep.typeIds["topic-word/1"], topic: dep.typeIds["topic/1"], text: dep.typeIds["text/1"] };
  const cases = [[55, 7, 16_777_216n], [68, 11, 30_000_000n], [81, 17, 48_000_000n], [78, 20, 52_000_000n], [8, 20, 16_777_216n]];
  for (const [i, [depth, tags, limit]] of cases.entries()) {
    await t.test(`${tags} first tags at depth ${depth}${depth === 8 ? " (a planner's, the control)" : ""}`, () => undone(async () => {
      const path = topics.registerPath(types, Array.from({ length: depth }, (_, k) => `direct-${depth}-${k}`));
      for (let k = 0; k < path.actions.length; k += 32) await write(dep, path.actions.slice(k, k + 32), path.bodies.slice(k, k + 32));
      const admitted = await write(dep, Array.from({ length: tags }, (_, k) => topics.tag(path.id, toHex(0x7a6000 + k, { size: 32 }))), undefined, limit);
      const r = await upgrade(options({ swap: "index", salt: salt(200 + i), testFreshStores: ["posting", "bitmap"], out: join(tmp, `direct-${i}`), buildUnits: 128 }));
      assert.ok(r.ok && r.verified.ok, r.verified.failures?.join("\n"));
      const walks = walksOf(r);
      for (const x of walks) assert.ok(x.status === "success" && Number(x.gasLimit) <= 2 ** 24, `${x.what}: ${x.gasUsed} gas, limit ${x.gasLimit}`);
      const now = JSON.parse(readFileSync(r.manifest, "utf8"));
      for (const family of ["place", "place-below", "scope-below", "position-authors", "scope"]) assert.deepEqual(await coverage(now, family), [3, 1, Number((await describe(now)).admissions)], family);
      // the next live write folds on top
      await write(now, [topics.tag(path.id, toHex(0x7a7000, { size: 32 }))]);
      assert.equal((await progress(now.index.address))[0], (await describe(now)).admissions);
      t.diagnostic(`admitted with ${admitted} gas (limit ${limit}); built in ${walks.length} walks: ${walks.map((x) => `${unitsOf(x)} units ${x.gasUsed}`).join(", ")}`);
    }));
  }
});

test("a new index generation over the same stores: two contracts, one build call, the activation; the stores are carried and the next publication folds into them", { timeout: 180_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const was = JSON.parse(readFileSync(manifest, "utf8"));
  const to = was.activation.revision + 1;
  const out = join(tmp, "r-index");
  const dry = await upgrade(options({ swap: "index", salt: salt(6), dryRun: true }));
  assert.deepEqual([dry.sent, dry.index.fresh, dry.index.deployer, dry.wouldStop], [0, { posting: false, bitmap: false }, null, []]);
  // the build cannot be priced before the generation exists: it is named, with why, and the total leaves it out
  assert.ok(dry.estimate.totalExcludes.includes("build"), JSON.stringify(dry.estimate.notPriced));
  const r = await upgrade(options({ swap: "index", salt: salt(6), out }));
  assert.equal(r.verified.ok, true, r.verified.failures.join("\n"));
  // the validator and the decoder are the ones that are there (the same code at salt 0): nothing is created for them
  assert.deepEqual(r.transactions.map((x) => [x.id, x.status]), [["reads", "success"], ["index", "success"], ["build-1", "success"], ["activate", "success"]]);
  const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(dep, `efs-deployment-${dep.schema.split("/")[1]}.schema.json`), []);
  assert.notEqual(dep.index.address, was.index.address);
  assert.notEqual(dep.index.reads.address, was.index.reads.address);
  assert.deepEqual([dep.index.generation, dep.index.stores, dep.index.replaces, dep.index.freshStores], [to, was.index.stores, was.index.address, []]);
  assert.deepEqual([dep.activation.revision, dep.activation.set.components.index, dep.contracts.RealmIndex.address, dep.contracts.FilesFinalValidator.address], [to, dep.index.address, dep.index.address, was.contracts.FilesFinalValidator.address]);
  assert.deepEqual([dep.contracts.LedgerCore, dep.proxies], [was.contracts.LedgerCore, was.proxies], "the kernel does not move");
  const d = await describe(dep);
  assert.deepEqual([d.index, Number(d.indexGeneration), d.indexManifestHash], [dep.index.address, dep.index.generation, dep.index.manifestHash]);
  assert.deepEqual(await call(dep.index.reads.address, "IndexReads", "topicTypes"), [was.typeIds["topic/1"], was.typeIds["topic-word/1"]]);
  assert.equal(dep.index.indexObligations, d.indexObligations);
  assert.notEqual(dep.index.indexObligations, was.index.indexObligations);
  // the same command again: it plans from the same manifest, finds the chain one revision on and sends nothing
  const again = await upgrade(options({ swap: "index", salt: salt(6), out }));
  assert.deepEqual([again.ok, again.sent, again.alreadyActivated], [true, 0, true]);
  assert.deepEqual(JSON.parse(readFileSync(again.manifest, "utf8")), dep);
  // a publication under the new execution set is admitted, and the new generation folds it into the carried stores
  const p = await publication(dep, "efs-upgrade-test/index-carried");
  assert.equal(BigInt((await sendPublication(dep, p)).status), 1n);
  const after = await describe(dep);
  assert.equal((await call(dep.index.address, "RealmIndex", "progress"))[0], after.admissions);
  assert.deepEqual(await coverage(dep, "place"), [3, 1, Number(after.admissions)]);
  manifest = r.manifest;
});

test("a new index generation with a fresh posting store: the deployer's steps, the build from history, the activation", { timeout: 240_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const was = JSON.parse(readFileSync(manifest, "utf8"));
  const out = join(tmp, "r-index-fresh");
  const history = Number((await describe(was)).admissions);
  // the dry run names what it does not price, in the lines the operator reads and in the JSON
  const lines = [];
  const dry = await upgrade(options({ env: {}, swap: "index", salt: salt(7), dryRun: true, testFreshStores: ["posting"], buildUnits: 16, log: (l) => lines.push(l) }));
  const unpriced = dry.estimate.steps.filter((s) => s.gas === null || s.gas === undefined).map((s) => s.id);
  // the deployer's steps (the bitmap store is carried: no step for it) and the build
  for (const id of ["step-posting", "step-reads", "step-generation", "build"]) assert.ok(unpriced.includes(id), `${id} is not among ${unpriced.join(", ")}`);
  assert.ok(!unpriced.includes("step-bitmap"), unpriced.join(", "));
  assert.deepEqual(dry.estimate.notPriced.map((s) => s.id), unpriced);
  assert.deepEqual(dry.estimate.totalExcludes, unpriced);
  for (const s of dry.estimate.notPriced) assert.ok(s.why.length > 20 && s.what, s.id);
  for (const id of ["step-posting", "step-reads", "step-generation"]) assert.match(dry.estimate.notPriced.find((s) => s.id === id).why, /^IndexDeployer\.step calls the deployer.*cannot estimate a call into code that is not on the chain yet/);
  assert.match(dry.estimate.notPriced.find((s) => s.id === "build").why, /walks of at most 16 units/);
  assert.ok(lines.some((l) => /^efs-upgrade: NOT PRICED: step-reads \(.+\): IndexDeployer\.step calls the deployer.+\. It is estimated when it is sent\.$/.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => /^efs-upgrade: NOT PRICED: build \(build from history\): /.test(l)), lines.join("\n"));
  assert.ok(lines.some((l) => new RegExp(`^efs-upgrade: about [\\d,]+ gas for the priced steps only, EXCLUDING ${unpriced.length} step\\(s\\) not priced \\(${unpriced.join(", ")}\\), .*\\(not counting them\\)`).test(l)), lines.join("\n"));
  // stopped before the activation: the generation exists and is built, the Realm is unchanged
  await refused(upgrade(options({ swap: "index", salt: salt(7), out, testFreshStores: ["posting"], buildUnits: 16, testStopBeforeActivate: true })), "TEST_STOP");
  assert.equal((await describe(was)).index, was.index.address);
  const r = await upgrade(options({ swap: "index", salt: salt(7), out, testFreshStores: ["posting"], buildUnits: 16 }));
  assert.equal(r.verified.ok, true, r.verified.failures.join("\n"));
  const ids = r.transactions.map((x) => x.id);
  // the deployer, then one step per creation in the deployer's order (the bitmap store is carried: no step)
  assert.deepEqual([...ids.slice(0, 4), ids.at(-1), r.transactions.every((x) => x.status === "success")], ["deployer", "step-posting", "step-reads", "step-generation", "activate", true]);
  const walks = ids.filter((x) => x.startsWith("build-")).length;
  assert.ok(walks >= 2, `the history of ${history} admissions took ${walks} walk(s) of 16 units`);
  // every step of the deployer is far under what one transaction may use under the 2^24 cap with the tool's headroom
  // (15,978,300): created in one call the three were 14,760,113 gas, 92.4% of it. Three quarters of it is the line: a
  // step past that has no room left for one more list. Measured 2026-12-11 on the places line with its review fixes:
  // step-posting 2,059,376, step-reads 7,923,816 (the dearest, 49.6%), step-generation 5,356,575
  const steps = r.transactions.filter((x) => x.id.startsWith("step-"));
  for (const x of steps) assert.ok(Number(x.gasUsed) * 4 < 15_978_300 * 3, `${x.id} used ${x.gasUsed} gas, over three quarters of what one transaction may use`);
  t.diagnostic(`IndexDeployer steps (fresh posting store): ${steps.map((x) => `${x.id} ${x.gasUsed}`).join(", ")} gas, ${steps.reduce((a, x) => a + Number(x.gasUsed), 0)} in all; ${walks} walks of at most 16 units over ${history} admissions: ${r.transactions.filter((x) => x.id.startsWith("build-")).map((x) => x.gasUsed).join(", ")} gas`);
  const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(dep, `efs-deployment-${dep.schema.split("/")[1]}.schema.json`), []);
  assert.notEqual(dep.index.stores.posting, was.index.stores.posting);
  assert.deepEqual([dep.index.stores.bitmap, dep.index.freshStores, dep.index.generation, dep.contracts.PostingStore.address, dep.contracts.RealmIndex.address], [was.index.stores.bitmap, ["posting"], was.activation.revision + 1, dep.index.stores.posting, dep.index.address]);
  for (const name of ["PostingStore", "IndexReads", "RealmIndex"]) assert.equal(keccak256(await rpc("eth_getCode", [dep.contracts[name].address, "latest"])), dep.contracts[name].runtimeCodehash, name);
  // every list of the fresh store is complete from the first admission, and the next publication folds into it
  const p = await publication(dep, "efs-upgrade-test/index-fresh");
  assert.equal(BigInt((await sendPublication(dep, p)).status), 1n);
  const after = await describe(dep);
  for (const family of ["place", "position-authors", "by-type", "scope"]) assert.deepEqual(await coverage(dep, family), [3, 1, Number(after.admissions)], family);
  // An ordinary publication can land before the operator's second read-back. It advanced
  // the live frontier, not the historical boundary at which this generation took over.
  const retryOpts = options({ swap: "index", salt: salt(7), out, testFreshStores: ["posting"], buildUnits: 16 });
  const retry = () => upgrade(retryOpts);
  const sentBefore = await nonce();
  const again = await retry();
  assert.deepEqual([again.ok, again.alreadyActivated, again.sent], [true, true, 0]);
  const recovered = JSON.parse(readFileSync(again.manifest, "utf8"));
  assert.equal(Number(after.revisionAdmissionHigh), history);
  assert.equal(Number(after.admissions), history + 1);
  assert.equal(recovered.upgrades.at(-1).index.builtThrough, history);
  assert.deepEqual(recovered, dep);
  assert.equal(recovered.index.indexObligations, after.indexObligations);
  await t.test("recovery also checks the previous reader's topic IDs", () => refuseEditedTopic("topic-word/1", retryOpts));
  // Changing just the stored obligation must fail verification, even though the execution set matches.
  const snap = await rpc("evm_snapshot");
  try {
    const realm = JSON.parse(readFileSync(new URL("../../vectors/layout.json", import.meta.url))).namespaces["efs.ledger.realm"];
    const slot = BigInt(realm.root) + BigInt(realm.fields.find((f) => f.name === "indexObligations").slot);
    await rpc("anvil_setStorageAt", [dep.ledger, toHex(slot), was.index.indexObligations]);
    assert.equal((await describe(dep)).indexObligations, was.index.indexObligations);
    const badOut = join(tmp, "bad-obligations");
    const bad = await upgrade({ ...retryOpts, out: badOut });
    assert.deepEqual([bad.ok, bad.sent, bad.manifest], [false, 0, null]);
    assert.ok(!existsSync(join(badOut, "efs-deployment.json")));
    assert.ok(bad.verified.failures.some((f) => f.includes("indexObligations")), bad.verified.failures.join("\n"));
    // For a subsequent activation this is the predecessor, not an already-live target.
    // The tool must not silently overwrite inconsistent signing state, even on a dry run.
    for (const dryRun of [true, false]) {
      const nextOut = join(tmp, `bad-parent-${dryRun}`);
      const next = options({ deployment: again.manifest, swap: "none", dryRun, out: nextOut });
      const err = await refused(upgrade(next), "STATE_MISMATCH");
      assert.match(err.message, /indexObligations/);
      assert.ok(!existsSync(join(nextOut, "efs-deployment.json")));
    }
    assert.equal(await nonce(), sentBefore);
  } finally {
    assert.equal(await rpc("evm_revert", [snap]), true);
  }
  // A bad runtime reply for a step-created component must not receive a fresh OK.
  // Exercise this on the disposable chain with the real RPC and restore each snapshot.
  for (const name of ["PostingStore", "IndexReads", "RealmIndex"]) {
    const snap = await rpc("evm_snapshot");
    try {
      const address = dep.contracts[name].address;
      const runtime = await rpc("eth_getCode", [address, "latest"]);
      await rpc("anvil_setCode", [address, runtime + "00"]);
      const err = await refused(retry(), "CODE_MISMATCH");
      assert.ok(err.message.includes(name), err.message);
      assert.equal(await nonce(), sentBefore);
      assert.deepEqual(JSON.parse(readFileSync(again.manifest, "utf8")), dep);
    } finally {
      assert.equal(await rpc("evm_revert", [snap]), true);
    }
  }
  manifest = r.manifest;
});
