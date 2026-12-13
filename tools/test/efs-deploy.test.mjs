// SPDX-License-Identifier: MIT
// The network deployer (tools/efs-deploy.mjs), rehearsed on one local anvil that this file starts on 127.0.0.1 under
// a watchdog and stops by its own pid. The chain is started with --disable-default-create2-deployer, so it has no
// factory until a test places one with anvil_setCode; every case starts from a snapshot of that empty chain.
//
//   - the refusals that send nothing: an RPC that is not loopback, a key on the command line, a wrong chain id, an
//     owner that is not the signer, no factory, a factory with other code, the Safe factory alone (this build's
//     TypeRegistry registers rule instances only from Arachnid's address), an unfunded signer, a gas cap too small;
//   - a dry run, with the key and without it; a whole deployment, verified, with its manifest valid against the schema;
//     running it again; the same without the sample files (--no-seed);
//   - the Safe factory alone, Arachnid's proxy absent: every creation through it, up to the step before the first
//     registration (--stop-after R4), at the addresses the Safe plan predicts and under the 2^24 cap; the registrations
//     themselves are refused before anything is sent (TypeRegistry.FACTORY is Arachnid's address, a constant);
//   - the gas limit rule: capped (prague, shanghai) and the EIP-8037 reservoir (amsterdam), as arithmetic;
//   - the same deployment killed (SIGKILL) at seven points and resumed each time, ending in the same verified state;
//   - the receipt wait: an unreachable node and an unmined transaction are two different failures;
//   - the node guard (docs/design/node-guard.md) on a real EVM: a lost journal dates the genesis call from the chain,
//     equal to the transaction's receipt; every state read of a run is guarded; a node that does not hold the
//     verifier's block, a block whose hash changes and a node that is behind are refused, and nothing is sent on
//     their answers (the same guards against a fake node: node-guard.test.mjs);
//   - what the tool knows about Humanode: the Safe factory by default, the gas ceiling, the fixed base fee.
//
// The signing key is the public fixture key (tools/deploy-plan.mjs FIXTURE_KEY), handed over in the environment.
//
//   node --test tools/test/efs-deploy.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { privateKeyToAccount } from "viem/accounts";
import { DEFAULTS, FACTORIES, FACTORY_RUNTIME, FACTORY_RUNTIME_CODEHASH, FIXTURE_KEY, buildPlan, planDocument, root as REPO, validate } from "../deploy-plan.mjs";
import { loadChain } from "../chains.mjs";
import { GUARD_RETRIES, UNPINNED, clients, verifyChain } from "../efs-fixture.mjs";
import { UPGRADED_TOPIC, absenceProbe } from "../efs-deploy.mjs";
import { EIP7825_CAP, LIVE_FLAG, bump, childEnv, deploy, callCapProbe, estimateCapOf, estimateCapProbe, findFactory, gasLimitFor, isDevNode, networkRefusal, probeOpcodes, probeTarget, opcodeProbe, isLoopback, isThrottled, isPublicDevAccount, safeRpc, shownRpc, waitReceipt } from "../efs-deploy.mjs";
import { allocate, procInfo, procMatches, release } from "../fixture-registry.mjs";

const TOOL = resolve(fileURLToPath(import.meta.url), "../../efs-deploy.mjs");
const CHAIN_ID = 3133710;
const OWNER = privateKeyToAccount(FIXTURE_KEY).address;
const SALT = DEFAULTS.realmSalt;
const tmp = mkdtempSync(join(tmpdir(), "efs-deploy-test-"));
const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let anvil = null; // {pid, startTime, command}
let url = null;
let empty = null; // snapshot id of the chain with no factory
let planError = null;
let whole = null; // the uninterrupted deployment, for the resumed one to equal

const rpc = async (method, params = []) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await res.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};
const nonce = async () => Number(await rpc("eth_getTransactionCount", [OWNER, "latest"]));
/** Nothing has been sent since the snapshot: the signer's nonce and the head are where they started. */
const untouched = async () => assert.deepEqual([await nonce(), Number(await rpc("eth_blockNumber"))], [0, 0], "a refusal sends nothing");
/** Back to the empty chain, then the factories this case wants. */
async function chain({ arachnid = false, safe = false } = {}) {
  assert.equal(await rpc("evm_revert", [empty]), true);
  empty = await rpc("evm_snapshot");
  if (arachnid) await rpc("anvil_setCode", [FACTORIES.arachnid.address, FACTORY_RUNTIME()]);
  if (safe) await rpc("anvil_setCode", [FACTORIES.safe.address, FACTORY_RUNTIME()]);
}
const options = (more = {}) => ({ rpc: url, chainId: CHAIN_ID, owner: OWNER, realmSalt: SALT, env, ...more });
const refused = async (promise, code) => {
  const e = await promise.then(() => null, (x) => x);
  assert.ok(e, `expected ${code}, but the call succeeded`);
  assert.equal(e.code, code, e.message);
  return e;
};

before(async () => {
  try { await buildPlan(); } catch (e) { planError = e.message.split("\n")[0]; return; }
  const home = join(tmp, "registry");
  for (let attempt = 0; attempt < 5 && !anvil; attempt++) {
    const lease = await allocate({ kind: "chain", name: `efs-deploy-test-${attempt}`, range: [18900, 18999], ttl: 900, home });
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
  assert.equal(await rpc("eth_getCode", [FACTORIES.arachnid.address, "latest"]), "0x", "the chain starts without a factory");
  empty = await rpc("evm_snapshot");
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

test("a loopback RPC is 127.0.0.0/8, ::1 or localhost; anything else is a network", () => {
  for (const u of ["http://127.0.0.1:8545", "http://localhost:8545", "http://[::1]:8545", "https://127.9.9.9"]) assert.equal(isLoopback(u), true, u);
  for (const u of ["https://rpc.example.org", "http://127.0.0.1.example.org:8545", "http://10.0.0.5:8545", "http://0.0.0.0:8545", "http://0.0.0.0:8811", "http://[::]:8545", "http://[::ffff:127.0.0.1]", "http://[::ffff:127.0.0.1]:8545", "http://192.168.1.20:8545", "http://my-mac.local:8545", "ws://127.0.0.1:8545", "not a url"]) assert.equal(isLoopback(u), false, u);
  assert.equal(shownRpc("http://127.0.0.1:8545/x"), "http://127.0.0.1:8545/x");
  assert.ok(!shownRpc("https://rpc.example.org/v2/SECRET?key=SECRET").includes("SECRET"), "a provider key in the path or query is never written down");
  // a loopback URL too: never credentials, a query, or a path that looks like a key
  assert.equal(shownRpc("http://user:SECRET@127.0.0.1:8545/x"), "http://127.0.0.1:8545/x (credentials withheld)");
  assert.equal(shownRpc("http://localhost:8545/v2/SECRETsecretSECRET01?apikey=SECRET"), "http://localhost:8545 (path, query withheld)");
  assert.deepEqual(safeRpc("http://user:SECRET@127.0.0.1:8545/"), { url: "http://127.0.0.1:8545", withheld: ["credentials"] });
  assert.deepEqual(safeRpc("https://user:SECRET@rpc.example.org/v2/SECRET"), { url: "https://rpc.example.org", withheld: ["path and query"] });
  for (const u of ["http://user:SECRET@127.0.0.1:8545/x", "http://localhost:8545/v2/SECRETsecretSECRET01?apikey=SECRET", "https://user:SECRET@rpc.example.org/v2/SECRET?k=SECRET"]) {
    assert.ok(!/secret/i.test(shownRpc(u)) && !/secret/i.test(safeRpc(u).url), u);
  }
  // a development node says so itself
  for (const v of ["anvil/v1.8.3", "anvil/v0.2.0", "HardhatNetwork/2.22.6/@nomicfoundation/edr/0.4.1", "hardhatnetwork/3.0.0"]) assert.equal(isDevNode(v), true, v);
  for (const v of ["Geth/v1.17.9-stable/linux-amd64/go1.24.0", "reth/v2.10.0", "erigon/3.0.0", "Nethermind/v1.30.0", "not-anvil/v1", "Geth/anvil/v1", "", null, undefined, 7, {}]) assert.equal(isDevNode(v), false, String(v));
});

test("an RPC that is not loopback is refused without the long flag, and nothing is fetched", async () => {
  const real = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error("the test forbids any request"); };
  try {
    const e = await refused(deploy({ rpc: "https://rpc.example.org/v2/SECRET", chainId: 14853, owner: OWNER, realmSalt: SALT, out: join(tmp, "live"), env }), "LIVE_NETWORK");
    assert.match(e.message, new RegExp(LIVE_FLAG));
    assert.ok(!e.message.includes("SECRET"));
    assert.equal(fetched, 0);
    // credentials in the URL: refused on any host, and never repeated (Node's fetch would refuse it with the URL in its error)
    for (const rpcUrl of ["http://user:SECRET@127.0.0.1:8545", "https://SECRET@rpc.example.org/v2/x"]) {
      const c = await refused(deploy({ rpc: rpcUrl, chainId: 11155111, owner: OWNER, realmSalt: SALT, out: join(tmp, "creds"), env, dryRun: true }), "BAD_OPTION");
      assert.match(c.message, /--rpc carries credentials .*not supported/);
      assert.ok(!c.message.includes("SECRET"));
    }
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = real; }
});

test("--no-verify on an RPC that is not loopback is refused before anything is fetched", async () => {
  const real = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error("the test forbids any request"); };
  try {
    const e = await refused(deploy({ rpc: "https://rpc.example.org/v2/SECRET", chainId: 11155111, owner: OWNER, realmSalt: SALT, out: join(tmp, "live-nv"), env, live: true, verify: false }), "BAD_OPTION");
    assert.match(e.message, /--no-verify is refused/);
    assert.equal(e.exitCode, 2);
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = real; }
});

test("a public anvil/hardhat account is refused as signer or owner off loopback, before anything is fetched", async () => {
  const real = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error("the test forbids any request"); };
  try {
    assert.ok(isPublicDevAccount(OWNER), "the fixture key is anvil's account 0");
    assert.ok(isPublicDevAccount("0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199"), "account 19");
    assert.ok(!isPublicDevAccount("0x000000000000000000000000000000000000dEaD"));
    // a chain whose finality rule is decided: on one whose rule is undecided (Sepolia today) a run that would send is
    // refused for that first, before any key is read (tools/test/efs-deploy-final.test.mjs)
    const live = { rpc: "https://rpc.example.org/v2/SECRET", chainId: 14853, realmSalt: SALT, out: join(tmp, "live-dev"), live: true };
    // the signer
    const signer = await refused(deploy({ ...live, env }), "PUBLIC_KEY");
    assert.match(signer.message, /anyone holds this key, so anyone could take over the Realm/);
    assert.ok(!signer.message.includes(FIXTURE_KEY.slice(2)));
    // the owner of a dry run with no key
    await refused(deploy({ ...live, owner: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", dryRun: true, env: {} }), "PUBLIC_KEY");
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = real; }
});

test("the key comes from the environment or a file only its owner can read, never from the command line", async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const cli = (args, e = {}) => spawnSync(process.execPath, [TOOL, "--rpc", url, "--chain-id", String(CHAIN_ID), "--owner", OWNER, "--realm-salt", SALT, "--dry-run", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...e } });
  const onArgv = cli(["--key", FIXTURE_KEY]);
  assert.equal(onArgv.status, 2);
  assert.match(onArgv.stderr, /never given on the command line/);
  const joined = cli([`--private-key=${FIXTURE_KEY}`]);
  assert.equal(joined.status, 2);
  assert.ok(!(joined.stdout + joined.stderr).includes(FIXTURE_KEY.slice(2)), "a key joined to its flag is not echoed");
  const bare = cli([FIXTURE_KEY]);
  assert.equal(bare.status, 2);
  assert.ok(!(bare.stdout + bare.stderr).includes(FIXTURE_KEY.slice(2)), "a bare key is not echoed");
  // a dry run with --owner needs no key; without --owner it does (the owner is the signer)
  const none = spawnSync(process.execPath, [TOOL, "--rpc", url, "--chain-id", String(CHAIN_ID), "--realm-salt", SALT, "--dry-run"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(none.status, 2);
  assert.match(none.stderr, /BAD_KEY: no signing key/);
  const bad = cli([], { EFS_DEPLOY_KEY: "0x1234" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /not 64 hex digits/);
  for (const r of [onArgv, joined, bare, none, bad]) assert.ok(!(r.stdout + r.stderr).includes(FIXTURE_KEY.slice(2)), "the key is never printed");
  // a key file: refused while other users can read it, read once only its owner can; both ways at once is refused
  await chain({ arachnid: true });
  const file = join(tmp, "key");
  writeFileSync(file, `${FIXTURE_KEY}\n`, { mode: 0o644 });
  assert.match((await refused(deploy(options({ dryRun: true, keyFile: file, env: {} })), "BAD_KEY")).message, /readable by other users/);
  chmodSync(file, 0o600);
  assert.equal((await deploy(options({ dryRun: true, keyFile: file, env: {} }))).owner, OWNER);
  await refused(deploy(options({ dryRun: true, keyFile: file })), "BAD_KEY");
  // a key file inside this repository is refused unless git ignores it (*.key is ignored): it could be committed
  const inRepo = join(REPO, `efs-deploy-test-${process.pid}.txt`);
  const ignored = join(REPO, `efs-deploy-test-${process.pid}.key`);
  try {
    writeFileSync(inRepo, `${FIXTURE_KEY}\n`, { mode: 0o600 });
    const e = await refused(deploy(options({ dryRun: true, keyFile: inRepo, env: {} })), "BAD_KEY");
    assert.match(e.message, /inside this repository and git does not ignore it/);
    assert.ok(e.message.includes(inRepo), "the message names the path");
    assert.ok(!e.message.includes(FIXTURE_KEY.slice(2)), "and never the contents");
    writeFileSync(ignored, `${FIXTURE_KEY}\n`, { mode: 0o600 });
    assert.equal((await deploy(options({ dryRun: true, keyFile: ignored, env: {} }))).owner, OWNER);
  } finally {
    rmSync(inRepo, { force: true });
    rmSync(ignored, { force: true });
  }
});

test("before anything is sent: chain id, owner, factory, funds and the gas cap", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const out = (name) => join(tmp, name);

  // the chain is not the one named
  await chain({ arachnid: true });
  const wrongChain = await refused(deploy({ ...options({ out: out("chain") }), chainId: CHAIN_ID + 1 }), "CHAIN_ID");
  assert.deepEqual(wrongChain.details, { expected: CHAIN_ID + 1, got: CHAIN_ID });
  await untouched();

  // the owner is the signer
  await refused(deploy({ ...options({ out: out("owner") }), owner: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" }), "OWNER");
  await untouched();

  // no factory at all; a named factory that is not there
  await chain();
  assert.match((await refused(deploy(options({ out: out("nofactory") })), "FACTORY_MISSING")).message, /neither Arachnid's proxy .* nor the Safe singleton factory/);
  await refused(deploy(options({ out: out("nosafe"), factory: "safe" })), "FACTORY_MISSING");
  await untouched();

  // a factory whose runtime is not the pinned one (one byte changed)
  const other = `${FACTORY_RUNTIME().slice(0, -2)}00`;
  await rpc("anvil_setCode", [FACTORIES.arachnid.address, other]);
  const wrongCode = await refused(deploy(options({ out: out("code") })), "FACTORY_CODE");
  assert.equal(wrongCode.details.factory.pinnedRuntimeCodehash, FACTORY_RUNTIME_CODEHASH);
  assert.notEqual(wrongCode.details.factory.runtimeCodehash, FACTORY_RUNTIME_CODEHASH);
  await untouched();

  // the Safe factory alone: auto finds it, and stops, because this build's TypeRegistry registers a NATIVE rule
  // only at CREATE2(Arachnid's address, …); found by running it once, where it failed at G21.0 with E_INSTANCE
  await chain({ safe: true });
  const safeOnly = await refused(deploy(options({ out: out("safe") })), "FACTORY_REGISTRY");
  assert.equal(safeOnly.details.factory.kind, "safe");
  assert.deepEqual(safeOnly.details.registry, { admitted: [FACTORIES.arachnid.address], admitsPlanFactory: false });
  assert.match(safeOnly.message, /holds no code on this chain/);
  await refused(deploy(options({ out: out("safe-named"), factory: "safe" })), "FACTORY_REGISTRY");
  await untouched();

  // an unfunded signer: the shortfall is stated
  await chain({ arachnid: true });
  await rpc("anvil_setBalance", [OWNER, "0x2386f26fc10000"]); // 0.01
  const poor = await refused(deploy(options({ out: out("funds") })), "FUNDS");
  assert.equal(BigInt(poor.details.balanceWei), 10n ** 16n);
  assert.equal(BigInt(poor.details.shortfallWei), BigInt(poor.details.needWei) - 10n ** 16n);
  // priced at the most a transaction offers, × 1.25; the expected cost at base fee + tip is stated beside it
  assert.equal(BigInt(poor.details.needWei), (BigInt(poor.details.gas) * BigInt(poor.details.maxFeePerGasWei) * 125n + 99n) / 100n);
  assert.equal(BigInt(poor.details.expectedCostWei), BigInt(poor.details.gas) * BigInt(poor.details.feePerGasWei));
  assert.match(poor.message, /expected cost [\d.]+ at .*; balance required [\d.]+ \(\d+ wei\), the gas at .* × 1.25. Short by/);
  await untouched();

  // steps the reference shows cannot fit one transaction stop the run before the journal opens, all of them named
  await chain({ arachnid: true });
  const planned = await refused(deploy(options({ out: out("cap-plan"), txGasCap: 1_000_000 })), "GAS_CAP");
  assert.equal(planned.details.step, "G1");
  assert.ok(planned.details.steps.length > 1 && planned.details.steps.every((x) => x.gas > 1_000_000), JSON.stringify(planned.details.steps));
  assert.match(planned.message, /G1 \([^)]*\): measured [\d,]+ gas, and one transaction may carry 1,000,000 \(the cap\)/);
  assert.ok(!existsSync(join(out("cap-plan"), "journal.json")), "refused before the journal opens");
  await untouched();
  // a step no reference measures is still stopped at its turn, before it is sent, with the numbers
  const bare = join(tmp, "reference-empty.json");
  writeFileSync(bare, JSON.stringify({ fixtureReceipts: { journal: [] } }));
  const capped = await refused(deploy(options({ out: out("cap"), txGasCap: 1_000_000, gasReference: bare })), "GAS_CAP");
  assert.equal(capped.details.step, "G1");
  assert.equal(capped.details.cap, "1000000");
  assert.ok(BigInt(capped.details.estimated) > 1_000_000n);
  assert.match(capped.message, /needs an estimated [\d,]+ gas, and one transaction may carry 1,000,000/);
  await untouched();
});

test("a dry run reads the chain and sends nothing", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true, safe: true });
  const r = await deploy(options({ dryRun: true, out: join(tmp, "dry"), txGasCap: 16_777_216 }));
  assert.equal(r.ok, true);
  assert.equal(r.command, "dry-run");
  assert.equal(r.sent, 0);
  assert.equal(r.factoryKind, "arachnid", "auto prefers Arachnid's proxy when both factories are there");
  assert.equal(r.steps.length, 78);
  assert.equal(r.estimate.gas, r.steps.reduce((x, s) => x + s.gas, 0));
  assert.equal(BigInt(r.estimate.costWei), BigInt(r.estimate.gas) * (BigInt(r.fee.baseFeePerGas) + BigInt(r.fee.maxPriorityFeePerGas)));
  assert.deepEqual([await nonce(), Number(await rpc("eth_blockNumber"))], [0, 0]);
  const plan = JSON.parse(readFileSync(join(tmp, "dry", "plan.json"), "utf8"));
  assert.equal(plan.planHash, r.planHash);
  assert.deepEqual(validate(plan, "efs-deploy-plan-1.schema.json"), []);
});

/** What two deployments of one plan must agree on: everything but when and in which transaction. */
const stable = (dep) => ({
  planHash: dep.planHash, realmId: dep.realmId, ledger: dep.ledger, registry: dep.registry, factory: dep.factory, executionSet: dep.activation.executionSet, typeIds: dep.typeIds, root: dep.root,
  contracts: Object.fromEntries(Object.entries(dep.contracts).map(([k, c]) => [k, [c.address, c.runtimeCodehash]])),
  seed: dep.seed.transactions.map((s) => [s.id, s.publication]), listed: dep.readers.listed,
  // not the block it finished at, nor the base fee the chain reported then (anvil's falls from block to block)
  chain: { ...dep.chain, atBlock: 0, baseFee: null },
});

test("a whole deployment through Arachnid's proxy: verified, a valid manifest, a gas table; then nothing left to do", { timeout: 600_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true, safe: true });
  const out = join(tmp, "whole");
  const baseFee = BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).baseFeePerGas);
  const r = await deploy(options({ out, txGasCap: 16_777_216, feeSchedule: "prague", fixedBaseFee: true }));
  assert.equal(r.ok, true);
  assert.equal(r.verified.ok, true, r.verified.failures?.join("\n"));
  assert.ok(r.verified.checks > 600);
  assert.equal(r.sent, 78);
  assert.equal(await nonce(), 78);

  // the manifest: the efs-deployment/2 shape, with the chain's rules, the target and pair, and the factory
  const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(dep, "efs-deployment-2.schema.json"), []);
  assert.deepEqual(validate(JSON.parse(readFileSync(r.expected, "utf8")), "efs-fixture-expected-2.schema.json"), []);
  assert.deepEqual([dep.chain.target, dep.chain.pair], ["prague", "prague/prague"]);
  assert.deepEqual(dep.factory, { address: FACTORIES.arachnid.address, method: "preexisting", kind: "arachnid", selection: "auto", runtimeCodehash: FACTORY_RUNTIME_CODEHASH });
  assert.deepEqual([dep.chain.feeSchedule, dep.chain.hardfork, dep.chain.txGasCap, dep.chain.blockGasLimit, dep.chain.baseFee], ["prague", "prague", 16_777_216, 60_000_000, { fixed: baseFee.toString() }]);
  assert.equal(dep.evidenceGrade, "local-rehearsal");
  assert.deepEqual([dep.chainId, dep.actors.owner, dep.controller.owner], [CHAIN_ID, OWNER, OWNER]);
  // contract addresses do not depend on the chain id: they are the committed plan's (chain 31337, the same salt)
  const committed = await buildPlan();
  assert.equal(dep.ledger, committed.addresses.ledgerProxy);
  assert.notEqual(dep.realmId, committed.realm.realmId);
  assert.ok(!JSON.stringify(dep).includes(FIXTURE_KEY.slice(2)));

  // the journal and the gas table: one mined transaction per step, each offering the fixed base fee and no tip
  const journal = JSON.parse(readFileSync(r.journal, "utf8"));
  const txs = Object.values(journal.steps).flatMap((s) => s.transactions);
  assert.equal(txs.length, 78);
  assert.ok(Object.values(journal.steps).every((s) => s.state === "done" && s.transactions.length === 1 && s.transactions[0].status === "success"));
  assert.ok(txs.every((x) => x.maxFeePerGas === baseFee.toString() && x.maxPriorityFeePerGas === "0" && BigInt(x.gasLimit) <= 16_777_216n));
  const gas = JSON.parse(readFileSync(r.gasTable, "utf8"));
  assert.equal(gas.totals.gasUsed, txs.reduce((x, y) => x + y.gasUsed, 0));
  assert.equal(gas.totals.transactions, 78);
  assert.equal(BigInt(gas.totals.costAtFeeWei), BigInt(gas.totals.gasUsed) * baseFee);
  assert.equal(gas.totals.largest.gasUsed, Math.max(...txs.map((x) => x.gasUsed)));
  const md = readFileSync(r.gasTableMarkdown, "utf8");
  assert.equal(md.split("\n").filter((l) => /^\| (G|R)\d/.test(l)).length, 78);
  assert.match(md, /\| \*\*Total\*\* \| 78 of 78 steps done \| 78 \|/);
  whole = stable(dep);

  // the directory holds a run: starting over needs --resume or another directory
  await refused(deploy(options({ out, txGasCap: 16_777_216, fixedBaseFee: true })), "JOURNAL_EXISTS");
  // resumed with other parameters, the journal is refused
  await refused(deploy(options({ out, txGasCap: 16_777_216, fixedBaseFee: true, resume: true, realmSalt: `0x${"11".repeat(32)}` })), "JOURNAL_MISMATCH");
  // resumed as it is: every step is found on the chain, nothing is sent, and it verifies again
  const again = await deploy(options({ out, txGasCap: 16_777_216, fixedBaseFee: true, resume: true }));
  assert.deepEqual([again.ok, again.sent, again.verified.ok, await nonce()], [true, 0, true, 78]);
  assert.deepEqual(stable(JSON.parse(readFileSync(again.manifest, "utf8"))), whole);
  // a new directory on the same chain: the journal is empty, the chain is not; still nothing is sent
  const elsewhere = await deploy(options({ out: join(tmp, "whole-2"), txGasCap: 16_777_216, fixedBaseFee: true }));
  assert.deepEqual([elsewhere.ok, elsewhere.sent, elsewhere.verified.ok, elsewhere.totals.transactions, await nonce()], [true, 0, true, 0, 78]);
  // its journal has no genesis call: the manifest dates it from the chain (the first block the ledger proxy has code)
  const fromChain = JSON.parse(readFileSync(elsewhere.manifest, "utf8"));
  assert.deepEqual([fromChain.genesis.blockNumber, fromChain.genesis.blockHash, fromChain.genesis.txHash], [dep.genesis.blockNumber, dep.genesis.blockHash, null]);
  assert.equal(fromChain.activation.blockNumber, dep.activation.blockNumber);
  // and that is the block of the genesis transaction itself: the number and the hash in its receipt
  const g18Receipt = await rpc("eth_getTransactionReceipt", [journal.steps.G18.transactions[0].hash]);
  assert.deepEqual([fromChain.genesis.blockNumber, fromChain.genesis.blockHash], [Number(g18Receipt.blockNumber), g18Receipt.blockHash]);
  // the creation event the proof asks for is in that receipt: the ledger proxy's ERC-1967 Upgraded
  assert.ok(g18Receipt.logs.some((l) => l.address.toLowerCase() === dep.ledger.toLowerCase() && l.topics[0] === UPGRADED_TOPIC), "the ledger proxy emits Upgraded in the transaction that creates it");
  // the single-request proof of absence, run by the EVM: the factory answers the address expected only at the block
  // asked, and only while the proxy's address is empty there
  const created = Number(g18Receipt.blockNumber);
  const blockHex = (b) => `0x${b.toString(16)}`;
  const absent = absenceProbe(FACTORIES.arachnid.address, dep.ledger, created - 1);
  assert.equal(await rpc("eth_call", [{ to: FACTORIES.arachnid.address, data: absent.data }, blockHex(created - 1)]), absent.expected.toLowerCase());
  await assert.rejects(rpc("eth_call", [{ to: FACTORIES.arachnid.address, data: absent.data }, blockHex(created - 2)]), /revert/, "another block's number");
  await assert.rejects(rpc("eth_call", [{ to: FACTORIES.arachnid.address, data: absent.data }, "latest"]), /revert/, "the head");
  await assert.rejects(rpc("eth_call", [{ to: FACTORIES.arachnid.address, data: absenceProbe(FACTORIES.arachnid.address, dep.ledger, created).data }, blockHex(created)]), /revert/, "the address holds code");
  // a lagging node called G18's transaction unknown (marked dropped) and the step was then found done: the receipt is
  // asked for again, and the manifest has the transaction
  const lag = join(tmp, "whole-lag");
  cpSync(out, lag, { recursive: true });
  const lj = JSON.parse(readFileSync(join(lag, "journal.json"), "utf8"));
  const [g18] = lj.steps.G18.transactions;
  for (const k of ["status", "gasUsed", "effectiveGasPrice", "blockNumber", "blockHash"]) delete g18[k];
  g18.state = "dropped";
  writeFileSync(join(lag, "journal.json"), JSON.stringify(lj));
  const lagged = await deploy(options({ out: lag, txGasCap: 16_777_216, fixedBaseFee: true, resume: true }));
  assert.deepEqual([lagged.sent, lagged.verified.ok], [0, true]);
  const lm = JSON.parse(readFileSync(lagged.manifest, "utf8"));
  assert.deepEqual([lm.genesis.txHash, lm.genesis.blockNumber], [dep.genesis.txHash, dep.genesis.blockNumber]);
  assert.equal(JSON.parse(readFileSync(join(lag, "journal.json"), "utf8")).steps.G18.transactions[0].state, "mined");

  // --no-verify (loopback only): the manifest keeps its temporary name; a resume without it verifies and renames
  const unchecked = join(tmp, "whole-unverified");
  const nv = await deploy(options({ out: unchecked, txGasCap: 16_777_216, fixedBaseFee: true, verify: false }));
  assert.deepEqual([nv.ok, nv.verified.skipped, nv.manifest], [true, true, join(unchecked, "efs-deployment.unverified.json")]);
  assert.deepEqual(["efs-deployment.json", "expected.json", "efs-deployment.unverified.json", "expected.unverified.json"].map((f) => existsSync(join(unchecked, f))), [false, false, true, true]);
  const checked = await deploy(options({ out: unchecked, txGasCap: 16_777_216, fixedBaseFee: true, resume: true }));
  assert.equal(checked.verified.ok, true);
  assert.deepEqual(["efs-deployment.json", "expected.json", "efs-deployment.unverified.json", "expected.unverified.json"].map((f) => existsSync(join(unchecked, f))), [true, true, false, false]);

  // a failing verify leaves no manifest at all: the ledger's ProxyAdmin is given another owner behind the tool's back
  const snap = await rpc("evm_snapshot");
  try {
    await rpc("anvil_setStorageAt", [dep.proxies.ledger.proxyAdmin, "0x0", `0x${"00".repeat(12)}${"77".repeat(20)}`]);
    const bad = join(tmp, "whole-verify-failed");
    const f = await refused(deploy(options({ out: bad, txGasCap: 16_777_216, fixedBaseFee: true })), "VERIFY_FAILED");
    assert.match(f.message, /no efs-deployment.json was written/);
    assert.deepEqual(["efs-deployment.json", "expected.json", "efs-deployment.unverified.json", "expected.unverified.json", "verify.json"].map((x) => existsSync(join(bad, x))), [false, false, false, false, true]);
    assert.ok(JSON.parse(readFileSync(join(bad, "verify.json"), "utf8")).failures.length > 0);
  } finally {
    assert.equal(await rpc("evm_revert", [snap]), true);
  }
});

test("the whole deployment: verify refuses schema-valid substitutions in the documents consumers read", { timeout: 120_000 }, async (t) => {
  if (!whole) return t.skip("the whole deployment did not finish");
  const docDir = join(tmp, "readback");
  cpSync(join(tmp, "whole"), docDir, { recursive: true });
  const get = (file) => JSON.parse(readFileSync(join(docDir, file), "utf8"));
  const dep = get("efs-deployment.json");
  const expected = get("expected.json");
  const plan = get("plan.json");
  const g18 = get("journal.json").steps.G18.transactions[0];
  const check = async (edit) => {
    const docs = structuredClone({ dep, expected, plan });
    edit(docs);
    for (const [file, body, schema] of [["efs-deployment", docs.dep, "efs-deployment-2"], ["expected", docs.expected, "efs-fixture-expected-2"], ["plan", docs.plan, "efs-deploy-plan-1"]]) {
      assert.deepEqual(validate(body, `${schema}.schema.json`), []);
      writeFileSync(join(docDir, `${file}.json`), JSON.stringify(body));
    }
    return verifyChain({
      name: "readback", docDir, url, chainId: CHAIN_ID, realmSalt: SALT, rules: dep.chain, signerCapable: true, strictBlockGasLimit: false,
      planFile: join(docDir, "plan.json"), evidenceGrade: "local-rehearsal",
      genesisPin: { blockNumber: g18.blockNumber, blockHash: g18.blockHash, txHash: g18.hash },
      rpcOptions: { key: null }, probeTxGasCap: false,
    });
  };
  // Whitespace and object key order are immaterial. The explicit plan may not quietly become an unrelated default.
  const good = await check((d) => { d.plan = Object.fromEntries(Object.entries(d.plan).reverse()); });
  assert.equal(good.ok, true, good.failures.join("\n"));
  const zero = `0x${"00".repeat(32)}`;
  await t.test("reader routes, code hashes and the entire directory", async () => {
    const bad = await check(({ dep: d }) => {
      d.readers.filesPageReader.address = d.readers.lensReader.address;
      d.readers.topicLookupReader.runtimeCodehash = zero;
      d.readers.listed.push(d.readers.listed[0]);
      d.contracts.LedgerIngress.address = d.ledger;
      d.contracts.LedgerCore.runtimeCodehash = zero;
      d.proxies.ledger.implementation = d.ledger;
    });
    for (const field of ["filesPageReader", "topicLookupReader", "listed", "LedgerIngress", "LedgerCore", "proxies"]) {
      assert.ok(bad.failures.some((f) => f.includes(field)), `missed ${field}: ${bad.failures}`);
    }
  });
  await t.test("actors, roles, Realm, execution, index, limits and Type profile", async () => {
    const bad = await check(({ dep: d }) => {
      d.actors.declarationKey = d.controller.owner = d.privilegedRoles.controllerOwner = d.ledger;
      d.defaultLensPrincipals = [zero];
      d.realmOrigin = zero;
      d.activation.set.capabilities = d.activation.capabilities = 0;
      d.index.families.pop();
      d.limits.maxBody++;
      d.profile[0].typeId = zero;
      d.chain.pair = null;
      d.releaseDigest = null;
    });
    for (const field of ["declarationKey", "controller", "privilegedRoles", "defaultLensPrincipals", "realmOrigin", "activation", "index", "limits", "profile", "pair", "releaseDigest"]) {
      assert.ok(bad.failures.some((f) => f.includes(field)), `missed ${field}: ${bad.failures}`);
    }
  });
  await t.test("G18 pin even if the document calls itself a fixture", async () => {
    const bad = await check(({ dep: d }) => {
      d.evidenceGrade = "local-fixture";
      d.genesis.blockHash = zero;
      d.genesis.blockNumber++;
      d.genesis.txHash = null;
    });
    for (const field of ["evidenceGrade", "genesis.blockNumber", "genesis.blockHash", "genesis.txHash"]) {
      assert.ok(bad.failures.some((f) => f.includes(field)), `missed ${field}: ${bad.failures}`);
    }
  });
  await t.test("an edited plan retaining its hash and a shortened list of expected checks", async () => {
    const bad = await check(({ plan: p, expected: e }) => {
      p.owner = dep.ledger;
      e.heads.pop();
    });
    for (const file of ["plan.json", "expected.json"]) assert.ok(bad.failures.some((f) => f.includes(file)), `missed ${file}: ${bad.failures}`);
  });
  await t.test("the numeric activation block and deployment-time block limit", async () => {
    const bad = await check(({ dep: d }) => {
      d.activation.blockNumber = [d.activation.blockNumber];
      d.chain.blockGasLimit++;
    });
    assert.ok(bad.failures.some((f) => f.includes("blockNumber")), bad.failures.join("\n"));
    assert.ok(bad.failures.some((f) => f.includes("blockGasLimit")), bad.failures.join("\n"));
  });
  await t.test("a pending owner at the pin, even though the controller owner has not changed", async () => {
    const snap = await rpc("evm_snapshot");
    try {
      const { pub, wallet } = clients(url, CHAIN_ID);
      const abi = (await buildPlan()).local.abis.RealmController;
      const hash = await wallet.writeContract({ address: dep.controller.address, abi, functionName: "transferOwnership", args: [dep.ledger] });
      assert.equal((await pub.waitForTransactionReceipt({ hash, timeout: 10_000 })).status, "success");
      const bad = await check(() => {});
      assert.ok(bad.failures.some((f) => f.includes("pendingOwner")), bad.failures.join("\n"));
    } finally { assert.equal(await rpc("evm_revert", [snap]), true); }
  });
});

/** A fetch that records every JSON-RPC envelope sent to the local anvil, and can answer a call itself: `answers` has
 *  a function per method, of the call and its envelope, that returns {result} or {error}, or nothing for the anvil's
 *  own answer. Transactions go through. `ask` asks the anvil directly, unrecorded. */
function watchFetch({ answers = {} } = {}) {
  const real = globalThis.fetch;
  const envelopes = [];
  const post = async (body) => (await real(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  const ask = async (method, params = []) => (await post({ jsonrpc: "2.0", id: 1, method, params })).result;
  globalThis.fetch = async (to, init) => {
    if (String(to) !== url) return real(to, init);
    const body = JSON.parse(init.body);
    const calls = Array.isArray(body) ? body : [body];
    envelopes.push(calls.map((c) => ({ method: c.method, params: c.params ?? [] })));
    if (!calls.some((c) => answers[c.method])) return real(to, init);
    const replies = [];
    for (const c of calls) {
      const a = answers[c.method] ? await answers[c.method](c, calls) : undefined;
      replies.push(a ? { jsonrpc: "2.0", id: c.id, ...a } : await post(c));
    }
    return new Response(JSON.stringify(Array.isArray(body) ? replies : replies[0]), { headers: { "content-type": "application/json" } });
  };
  return { envelopes, ask, sends: () => envelopes.flat().filter((c) => c.method === "eth_sendRawTransaction").length, restore: () => { globalThis.fetch = real; } };
}
/** Where each method that reads a block's state names its block. */
const STATE_READS = { eth_call: 1, eth_estimateGas: 1, eth_getCode: 1, eth_getBalance: 1, eth_getTransactionCount: 1, eth_getStorageAt: 2, eth_getBlockByNumber: 0, debug_traceCall: 1 };

test("the whole deployment: G18 must be a confirmed creation receipt, not just a success in the journal", { timeout: 120_000 }, async (t) => {
  if (!whole) return t.skip("the whole deployment did not finish");
  for (const flaw of ["misassigned", "incomplete"]) {
    const out = join(tmp, flaw);
    cpSync(join(tmp, "whole"), out, { recursive: true });
    const path = join(out, "journal.json");
    const j = JSON.parse(readFileSync(path, "utf8"));
    if (flaw === "misassigned") j.steps.G18.transactions = j.steps.G17.transactions;
    else delete j.steps.G18.transactions[0].blockHash;
    writeFileSync(path, JSON.stringify(j));
    const e = await refused(deploy(options({ out, resume: true, txGasCap: 16_777_216, fixedBaseFee: true })), "MANIFEST");
    assert.match(e.message, /G18/);
    assert.equal(await nonce(), 78);
  }
});

test("manifest provenance: only unique successes for the planned steps, even on a complete chain", { timeout: 180_000 }, async (t) => {
  if (!whole) return t.skip("the whole deployment did not finish");
  const source = readFileSync(join(tmp, "whole", "journal.json"), "utf8");
  const swap = (a, b) => (steps) => { [steps[a].transactions, steps[b].transactions] = [steps[b].transactions, steps[a].transactions]; };
  for (const [name, change, step] of [
    ["libraries", swap("G1", "G2"), "G1"],
    ["descriptors", swap("G11.0", "G11.1"), "G11.0"],
    ["registrations", swap("G21.0", "G21.1"), "G21.0"],
    ["activation", swap("G20", "G20b"), "G20"],
    ["seed", swap("G22.root", "G22.file"), "G22.root"],
    ["missing-pin", (s) => { delete s.G20.transactions[0].blockHash; }, "G20"],
    ["inverted", (s) => { s.G1.transactions[0].status = "reverted"; }, "G1"],
    ["missing-status", (s) => { delete s.G1.transactions[0].status; }, "G1"],
    ["missing-height", (s) => {
      s.G1.transactions[0].status = "reverted";
      delete s.G1.transactions[0].blockNumber;
    }, "G1"],
    ["duplicate", (s) => s.G1.transactions.push(s.G1.transactions[0]), "G1"],
    ["publication", (s) => { s["G22.root"].transactions[0].publication = 2; }, "G22.root"],
  ]) {
    await t.test(name, async () => {
      const out = join(tmp, "proof-" + name);
      mkdirSync(out);
      const j = JSON.parse(source);
      change(j.steps);
      writeFileSync(join(out, "journal.json"), JSON.stringify(j));
      const e = await refused(deploy(options({ out, resume: true, txGasCap: 16_777_216, fixedBaseFee: true })), "MANIFEST");
      assert.ok(e.message.includes(step), e.message);
      assert.equal(existsSync(join(out, "efs-deployment.json")), false);
      assert.equal(await nonce(), 78);
    });
  }
});

test("manifest provenance: check the signed call, its block position and the ledger's own event", { timeout: 120_000 }, async (t) => {
  if (!whole) return t.skip("the whole deployment did not finish");
  const source = readFileSync(join(tmp, "whole", "journal.json"), "utf8");
  for (const [step, method, change] of [
    ["G1", "eth_getTransactionByHash", (tx) => { tx.r = tx.s; }],
    ["G2", "eth_getTransactionReceipt", (r) => { r.transactionIndex = "0x1"; }],
    ["G20b", "eth_getTransactionReceipt", (r) => { r.logs = []; }],
    ["G22.file", "eth_getTransactionReceipt", (r) => { r.logs = []; }],
    ["G22.root", "eth_getTransactionReceipt", (r) => {
      const event = r.logs.at(-1); // Published follows all admissions
      assert.equal(Number(event.topics[1]), 1);
      event.topics[1] = "0x" + "2".padStart(64, "0");
    }],
  ]) {
    await t.test(step, async () => {
      const out = join(tmp, "proof-rpc-" + step);
      mkdirSync(out);
      writeFileSync(join(out, "journal.json"), source);
      const { hash } = JSON.parse(source).steps[step].transactions[0];
      const result = await rpc(method, [hash]);
      change(result);
      const w = watchFetch({ answers: { [method]: (c) => c.params[0] === hash ? { result } : undefined } });
      try {
        const e = await refused(deploy(options({ out, resume: true, txGasCap: 16_777_216, fixedBaseFee: true })), "MANIFEST");
        assert.ok(e.message.includes(step), e.message);
        assert.equal(existsSync(join(out, "efs-deployment.json")), false);
        assert.equal(w.sends(), 0);
      } finally { w.restore(); }
    });
  }
});

test("manifest provenance: a seed simulation can lag the mined publication; only the event supplies the number", { timeout: 120_000 }, async (t) => {
  if (!whole) return t.skip("the whole deployment did not finish");
  const out = join(tmp, "proof-prediction");
  mkdirSync(out);
  const j = JSON.parse(readFileSync(join(tmp, "whole", "journal.json"), "utf8"));
  const tx = j.steps["G22.file"].transactions[0];
  tx.publication = 1;
  writeFileSync(join(out, "journal.json"), JSON.stringify(j));
  const run = await deploy(options({ out, resume: true, txGasCap: 16_777_216, fixedBaseFee: true }));
  const file = JSON.parse(readFileSync(run.manifest, "utf8")).seed.transactions.find((s) => s.id === "G22.file");
  assert.deepEqual([run.sent, run.verified.ok, file.txHash, file.publication], [0, true, tx.hash, 2]);
});

test("the whole deployment: no manifest is promoted if its genesis pin changes during verify, with or without a journal", { timeout: 120_000 }, async (t) => {
  if (!whole) return t.skip("the whole deployment did not finish");
  for (const resume of [true, false]) {
    const out = join(tmp, resume ? "readback-receipt" : "readback-creation");
    if (resume) cpSync(join(tmp, "whole"), out, { recursive: true });
    const staged = join(out, "efs-deployment.unverified.json");
    let changed = false;
    const w = watchFetch({ answers: { eth_chainId: () => {
      if (changed || !existsSync(staged)) return;
      const d = JSON.parse(readFileSync(staged, "utf8"));
      d.genesis.blockHash = `0x${"00".repeat(32)}`;
      writeFileSync(staged, JSON.stringify(d));
      changed = true;
    } } });
    try {
      await refused(deploy(options({ out, resume, txGasCap: 16_777_216, fixedBaseFee: true })), "VERIFY_FAILED");
      assert.ok(changed);
      assert.equal(w.sends(), 0);
      assert.equal(existsSync(join(out, "efs-deployment.json")), false);
      assert.equal(existsSync(join(out, "expected.json")), false);
      assert.equal(JSON.parse(readFileSync(join(out, "verify.json"), "utf8")).ok, false);
    } finally { w.restore(); }
  }
});

test("the node guard on the whole deployment: every state read is guarded; a node without the block, a changed block and a node behind are refused", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  if (!whole) return t.skip("the whole deployment did not finish");
  // the chain is as the test above left it: the whole deployment, and its journal in <tmp>/whole
  const head = Number(await rpc("eth_blockNumber"));
  const at = `0x${head.toString(16)}`;
  const factory = FACTORIES.arachnid.address;
  const journal = JSON.parse(readFileSync(join(tmp, "whole", "journal.json"), "utf8"));
  const genesisBlock = journal.steps.G18.transactions[0].blockNumber;
  const ledger = JSON.parse(readFileSync(join(tmp, "whole", "efs-deployment.json"), "utf8")).ledger;
  const run = { txGasCap: 16_777_216, fixedBaseFee: true };
  const copyOf = (name) => { const d = join(tmp, name); cpSync(join(tmp, "whole"), d, { recursive: true }); return d; };

  // 1. a run without the journal: the steps are looked for at the head, the genesis block is proved from the chain,
  // and the checks are made at one block. Every state read that reaches the node is of one of these shapes
  let w = watchFetch();
  let r;
  try { r = await deploy(options({ out: join(tmp, "guard-lost"), ...run })); } finally { w.restore(); }
  assert.deepEqual([r.sent, r.verified.ok, r.verified.block.number, w.sends()], [0, true, head, 0]);
  assert.equal(r.verified.block.hash, (await rpc("eth_getBlockByNumber", [at, false])).hash);
  const pinned = {};
  const shapes = { head: 0, pinned: 0, probe: 0, absence: 0, choosesBlock: 0 };
  for (const e of w.envelopes) {
    const state = e.filter((c) => c.method in STATE_READS);
    if (state.length === 0) continue;
    const blocks = state.map((c) => c.params[STATE_READS[c.method]]);
    const text = JSON.stringify(e).slice(0, 400);
    if (blocks.every((b) => b === undefined || b === "latest" || b === "pending")) {
      // the read that chooses the verifier's block is the one read at the head that travels alone
      if (e.length === 1 && e[0].method === "eth_getBlockByNumber") { shapes.choosesBlock++; continue; }
      assert.equal(e[0].method, "eth_blockNumber", `a read at the head without eth_blockNumber before it: ${text}`);
      shapes.head++;
      continue;
    }
    assert.ok(blocks.every((b) => /^0x[0-9a-f]+$/.test(b) && b === blocks[0]), `one batch, several blocks: ${text}`);
    const b = blocks[0];
    if (e.length === 3 && e.map((c) => c.method).join() === "eth_getCode,eth_getCode,eth_getBlockByNumber" && e[1].params[0] === factory) { shapes.probe++; continue; }
    if (e.length === 1 && e[0].method === "eth_call" && e[0].params[0].to === factory) { shapes.absence++; assert.equal(Number(b), genesisBlock - 1); continue; }
    // the verifier's: at the pinned block, the factory's code first
    assert.ok(e.length >= 2 && e[0].method === "eth_getCode" && e[0].params[0] === factory && e[0].params[1] === at, `a state read at a block number without the factory's code before it: ${text}`);
    assert.equal(b, at, `a verifier read at another block: ${text}`);
    for (const c of e.slice(1)) {
      if (c.method in STATE_READS) pinned[c.method] = (pinned[c.method] ?? 0) + 1;
      else assert.ok(c.method in UNPINNED, `${c.method} in a pinned batch`);
    }
    shapes.pinned++;
  }
  // the verifier counted the same reads as reached the node: none went another way
  assert.deepEqual(pinned, r.verified.guard.pinned);
  assert.deepEqual([shapes.pinned, shapes.choosesBlock, shapes.absence, r.verified.guard.askedAgain], [r.verified.guard.batches, 1, 1, 0]);
  assert.ok(shapes.head > 70 && shapes.probe > 3, JSON.stringify(shapes));
  // every other request is one that names no block's state; the log proof asks for the genesis block alone
  const others = [...new Set(w.envelopes.flat().filter((c) => !(c.method in STATE_READS)).map((c) => c.method))].sort();
  assert.deepEqual(others.filter((m) => !["eth_blockNumber", "eth_chainId", "eth_accounts", "web3_clientVersion", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_getLogs", "eth_getTransactionReceipt", "eth_getTransactionByHash"].includes(m)), []);
  const logs = w.envelopes.flat().filter((c) => c.method === "eth_getLogs");
  assert.deepEqual(logs.map((c) => [Number(c.params[0].fromBlock), Number(c.params[0].toBlock), c.params[0].address]), [[genesisBlock, genesisBlock, ledger]]);

  // 2. the checks land on a backend that does not hold the block: at block `head` it answers empty for everything,
  // the factory too, and reports no error
  const empty32 = `0x${"00".repeat(32)}`;
  const lacks = copyOf("guard-lacks");
  w = watchFetch({ answers: {
    eth_getCode: (c) => (c.params[1] === at ? { result: "0x" } : undefined),
    eth_call: (c) => (c.params[1] === at ? { result: "0x" } : undefined),
    eth_getStorageAt: (c) => (c.params[2] === at ? { result: empty32 } : undefined),
  } });
  let e;
  try { e = await refused(deploy(options({ out: lacks, ...run, resume: true })), "NODE_LACKS_BLOCK"); } finally { w.restore(); }
  assert.match(e.message, new RegExp(`the node did not hold block ${head}: asked ${GUARD_RETRIES + 1} times`));
  assert.deepEqual(e.details, { block: head, witness: factory, answered: "no code for the factory", attempts: GUARD_RETRIES + 1 });
  // asked, and asked again; then nothing more at that block, and no manifest has its name
  assert.equal(w.envelopes.filter((x) => x.length > 1 && x[0].method === "eth_getCode" && x[0].params[1] === at).length, GUARD_RETRIES + 1);
  assert.deepEqual(["efs-deployment.json", "expected.json"].map((f) => existsSync(join(lacks, f))), [false, false]);
  assert.equal(JSON.parse(readFileSync(join(lacks, "journal.json"), "utf8")).runs.at(-1).outcome, "NODE_LACKS_BLOCK");
  assert.equal(w.sends(), 0);

  // 3. the block the checks are made at is another block by the end: its hash changed
  const reorg = copyOf("guard-reorg");
  let asked = 0;
  w = watchFetch({ answers: { eth_getBlockByNumber: async (c) => (c.params[0] === at && ++asked >= 3 ? { result: { ...(await w.ask("eth_getBlockByNumber", c.params)), hash: `0x${"5e".repeat(32)}` } } : undefined) } });
  try { e = await refused(deploy(options({ out: reorg, ...run, resume: true })), "REORG"); } finally { w.restore(); }
  assert.match(e.message, new RegExp(`block ${head} had the hash 0x[0-9a-f]{64} when the checks began and has 0x5e5e`));
  assert.equal(asked, 3, "the last read of the checks is the block again");
  assert.deepEqual(["efs-deployment.json", "expected.json"].map((f) => existsSync(join(reorg, f))), [false, false]);

  // 4. the verifier's first read lands on a backend that is behind the journal's last receipt
  const behind = copyOf("guard-verify-behind");
  w = watchFetch({ answers: { eth_getBlockByNumber: async (c, calls) => (calls.length === 1 && c.params[0] === "latest" ? { result: await w.ask("eth_getBlockByNumber", [`0x${(head - 3).toString(16)}`, false]) } : undefined) } });
  try { e = await refused(deploy(options({ out: behind, ...run, resume: true })), "NODE_BEHIND"); } finally { w.restore(); }
  assert.match(e.message, new RegExp(`its head is block ${head - 3}, and the deployment being verified has a receipt from block ${head}`));
  assert.equal(w.sends(), 0);

  // the same directories against the node as it is: verified, and the manifest is the whole deployment's
  for (const dir of [lacks, reorg, behind]) {
    const ok = await deploy(options({ out: dir, ...run, resume: true }));
    assert.deepEqual([ok.sent, ok.verified.ok], [0, true]);
    assert.deepEqual(stable(JSON.parse(readFileSync(ok.manifest, "utf8"))), whole);
  }
});

test("a node that is behind a receipt of the run is not believed: NODE_BEHIND before the step is sent, and the run goes on once it has caught up", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const plan = await buildPlan();
  const addressOf = (id) => plan.steps.find((s) => s.id === id).address;
  const blockHex = (b) => `0x${b.toString(16)}`;
  const out = join(tmp, "behind");
  const run = { out, txGasCap: 16_777_216, fixedBaseFee: true };
  // the step's own read of its address: one eth_getCode at the head, behind eth_blockNumber (not the batch of every
  // creation's code at the start of a run)
  const readsCodeOf = (calls, id) => calls.length === 2 && calls[1].method === "eth_getCode" && calls[1].params[0].toLowerCase() === addressOf(id).toLowerCase() && calls[1].params[1] === "latest";
  /** The endpoint puts a backend that is `by` blocks behind in front of the read of step `id`'s address, `times` times
   *  (for ever when not given): its head, and the state it answers from, are that much older. */
  const behindAt = (id, { by = 2, times = Infinity, after = () => true } = {}) => {
    let left = times;
    const lagging = (calls) => readsCodeOf(calls, id) && after() && left > 0;
    return {
      eth_blockNumber: async (c, calls) => (lagging(calls) ? { result: blockHex(Number(await w.ask("eth_blockNumber")) - by) } : undefined),
      eth_getCode: async (c, calls) => {
        if (!lagging(calls)) return undefined;
        left--;
        return { result: await w.ask("eth_getCode", [c.params[0], blockHex(Number(await w.ask("eth_blockNumber")) - by)]) };
      },
    };
  };

  // 1. G1, G2 and G2c are mined (blocks 1 to 3). The read that decides whether G3 is sent lands on a backend at block 1
  let w = watchFetch({ answers: behindAt("G3") });
  let e;
  try { e = await refused(deploy(options({ ...run, stopAfter: "G5" })), "NODE_BEHIND"); } finally { w.restore(); }
  assert.match(e.message, /the node is behind: its head is block 1, and this run holds a receipt from block 3\. Asked 6 times for eth_getCode at the head/);
  assert.match(e.message, /This was a read of step G3, before its transaction was built\. Nothing was sent for this step\. Run again with --resume/);
  assert.deepEqual(e.details, { head: 1, mark: 3, attempts: GUARD_RETRIES + 1, methods: ["eth_getCode"], step: "G3", sentForStep: false });
  // three transactions went out, none for G3, and none after the refused read
  assert.deepEqual([w.sends(), await nonce(), Number(await rpc("eth_blockNumber"))], [3, 3, 3]);
  const refusedAt = w.envelopes.findLastIndex((x) => readsCodeOf(x, "G3"));
  assert.equal(w.envelopes.slice(refusedAt).flat().some((c) => c.method === "eth_sendRawTransaction"), false);
  let journal = JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
  assert.deepEqual([Object.keys(journal.steps).filter((k) => journal.steps[k].transactions.length > 0), journal.runs.at(-1).outcome], [["G1", "G2", "G2c"], "NODE_BEHIND"]);

  // 2. resumed against the same backend: the journal's receipts are the mark, and the first read at the head is refused
  w = watchFetch({ answers: { eth_blockNumber: () => ({ result: "0x1" }) } });
  try {
    e = await refused(deploy(options({ ...run, stopAfter: "G5", resume: true })), "NODE_BEHIND");
    // without --resume the directory is refused as it always was, whatever the node says
    await refused(deploy(options({ ...run, stopAfter: "G5" })), "JOURNAL_EXISTS");
  } finally { w.restore(); }
  assert.match(e.message, /its head is block 1, and this run holds a receipt from block 3/);
  assert.match(e.message, /Nothing was sent\. Run again with --resume once the node has caught up, or against another node of chain 3133710\. \(A local chain that was started again has lost the journal's transactions for good: use another --out\.\)$/);
  assert.deepEqual([w.sends(), await nonce()], [0, 3]);

  // 3. the read after a send (the created code, read back) lands on the backend behind: the transaction is in the
  // journal, nothing follows it, and the resumed run finds the step done
  let sentG3 = false;
  w = watchFetch({ answers: { ...behindAt("G3", { after: () => sentG3 }), eth_sendRawTransaction: () => { sentG3 = true; return undefined; } } });
  try { e = await refused(deploy(options({ ...run, stopAfter: "G5", resume: true })), "NODE_BEHIND"); } finally { w.restore(); }
  assert.deepEqual([e.details.step, e.details.sentForStep, e.details.mark, e.details.head], ["G3", true, 4, 2]);
  assert.match(e.message, /This was a read after step G3's transaction 0x[0-9a-f]{64} had been sent; that transaction is in the journal, and nothing was sent after it/);
  assert.deepEqual([w.sends(), await nonce()], [1, 4]);
  journal = JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
  assert.deepEqual([journal.steps.G3.transactions.length, journal.steps.G3.transactions[0].hash, journal.steps.G3.transactions[0].blockNumber], [1, e.details.hash, 4]);

  // 4. behind twice at G4's read, then caught up: asked again, believed, and the run goes on to the end
  w = watchFetch({ answers: behindAt("G4", { times: 2 }) });
  let r;
  const lines = [];
  try { r = await deploy(options({ ...run, stopAfter: "G5", resume: true, log: (l) => lines.push(l) })); } finally { w.restore(); }
  // G3 was found on the chain, G4 and G5 were sent: each step once
  assert.deepEqual([r.ok, r.partial, r.stoppedAfter, r.sent, w.sends(), await nonce()], [true, true, "G5", 2, 2, 6]);
  assert.equal(w.envelopes.filter((x) => readsCodeOf(x, "G4") && x[0].method === "eth_blockNumber").length >= 3, true, "G4's address was asked for three times before the answer was used");
  journal = JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
  assert.ok(["G1", "G2", "G2c", "G3", "G4", "G5"].every((k) => journal.steps[k].state === "done" && journal.steps[k].transactions.filter((x) => x.status === "success").length === 1));
});

test("killed at seven points and resumed each time, the deployment ends in the same verified state", { timeout: 600_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  if (!whole) return t.skip("the whole deployment did not finish");
  await chain({ arachnid: true, safe: true });
  const out = join(tmp, "killed");
  const run = (kill, resume) => spawnSync(process.execPath, [TOOL, "--rpc", url, "--chain-id", String(CHAIN_ID), "--owner", OWNER, "--realm-salt", SALT, "--out", out, "--tx-gas-cap", "16777216", "--fixed-base-fee", "--json", ...(resume ? ["--resume"] : [])],
    { encoding: "utf8", maxBuffer: 256 << 20, env: { ...process.env, ...env, ...(kill ? { EFS_DEPLOY_TEST_KILL: kill } : {}) } });
  // a creation, a descriptor blob, the genesis call, an activation, a registration and two seed publications; before
  // the send, between the send and the receipt, and after the step
  const kills = ["G2:after-send", "G11.3:before-send", "G18:after-send", "G20:after-step", "G21.5:after-send", "G22.big.0:after-send", "G22.swarm:before-send"];
  let sentBefore = 0;
  kills.forEach((k, i) => {
    const r = run(k, i > 0);
    assert.equal(r.signal, "SIGKILL", `run ${i + 1} (${k}) was to die by SIGKILL: exit ${r.status}\n${r.stderr.slice(-2000)}`);
    const journal = JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
    const sent = Object.values(journal.steps).flatMap((s) => s.transactions).length;
    assert.ok(sent > sentBefore || k.endsWith("before-send"), `run ${i + 1} (${k}) sent nothing new`);
    sentBefore = sent;
    const [step, at] = k.split(":");
    // killed between the send and the receipt: the journal knows the hash and calls it pending
    if (at === "after-send") assert.equal(journal.steps[step].transactions.at(-1).state, "pending");
    if (at === "before-send") assert.equal((journal.steps[step]?.transactions ?? []).length, 0);
    if (at === "after-step") assert.equal(journal.steps[step].state, "done");
  });
  const last = run(null, true);
  assert.equal(last.status, 0, last.stderr.slice(-3000));
  const r = JSON.parse(last.stdout);
  assert.equal(r.ok, true);
  assert.equal(r.verified.ok, true);
  assert.equal(r.runs, kills.length + 1);
  // nothing was sent twice: one mined, successful transaction per step, and the signer's nonce says the same
  const journal = JSON.parse(readFileSync(r.journal, "utf8"));
  const txs = Object.values(journal.steps).flatMap((s) => s.transactions);
  assert.equal(txs.length, 78);
  assert.ok(txs.every((x) => x.state === "mined" && x.status === "success"));
  assert.equal(await nonce(), 78);
  assert.equal(r.totals.transactions, 78);
  assert.deepEqual(stable(JSON.parse(readFileSync(r.manifest, "utf8"))), whole);
  assert.ok(!(last.stdout + last.stderr + JSON.stringify(journal)).includes(FIXTURE_KEY.slice(2)), "the key is in no output and not in the journal");
});

test("waiting for a receipt: an unreachable node and an unmined transaction are different failures", async () => {
  const hash = `0x${"ab".repeat(32)}`;
  const pub = { request: async () => null };
  // the node does not answer at all
  const down = { call: async () => { const e = new Error("fetch failed", { cause: { code: "ECONNREFUSED" } }); e.transport = true; throw e; } };
  const e1 = await refused(waitReceipt({ rpc: down, pub, hash, step: "G1", sender: OWNER, timeoutMs: 5000, pollMs: 10, unreachableMs: 100 }), "NODE_UNREACHABLE");
  assert.match(e1.message, /has not answered .*ECONNREFUSED/);
  // the node answers, and has no receipt
  let asked = 0;
  const idle = { call: async () => { asked++; return null; } };
  const e2 = await refused(waitReceipt({ rpc: idle, pub, hash, step: "G1", sender: OWNER, timeoutMs: 400, pollMs: 10, unreachableMs: 100 }), "NOT_MINED");
  assert.ok(asked >= 2, "it asked again before giving up");
  assert.match(e2.message, /the node answers, but .* has no receipt/);
  assert.equal(e2.details.found.hash, hash);
  // a node that drops out and comes back is neither: the receipt arrives
  let n = 0;
  const flaky = { call: async () => { if (++n < 4) { const e = new Error("fetch failed"); e.transport = true; throw e; } return { blockNumber: "0x1", status: "0x1", gasUsed: "0x5208" }; } };
  assert.equal((await waitReceipt({ rpc: flaky, pub, hash, step: "G1", sender: OWNER, timeoutMs: 5000, pollMs: 10, unreachableMs: 1000 })).blockNumber, "0x1");
});

test("Humanode: the profile names the factory, a 48M ceiling on the cap, Testnet 5's cap 30M; mainnet needs --tx-gas-cap", async () => {
  const both = { call: async (method, [address]) => { assert.equal(method, "eth_getCode"); return [FACTORIES.arachnid.address, FACTORIES.safe.address].includes(address) ? FACTORY_RUNTIME() : "0x"; } };
  const lines = [];
  const log = (l) => lines.push(l);
  // the profile's factory is chosen without a note; another one given explicitly is accepted with one
  const t5 = loadChain("humanode-testnet5");
  const f = await findFactory(both, t5.factory.name, { profile: t5, log });
  assert.deepEqual([f.kind, f.selection, lines.length], ["arachnid", "chains/humanode-testnet5.json", 0]);
  assert.equal((await findFactory(both, "safe", { profile: t5, log })).kind, "safe");
  assert.match(lines[0], /NOTE: Humanode Testnet 5: --factory safe, not the arachnid factory chains\/humanode-testnet5\.json names/);
  assert.equal((await findFactory(both, "auto")).kind, "arachnid");

  // the cap: checked before anything touches the network (no node listens on this port)
  const dead = { rpc: "http://127.0.0.1:1", owner: OWNER, realmSalt: SALT, out: join(tmp, "humanode"), env, artifacts: "out/shanghai" };
  for (const chain of ["humanode-testnet5", "humanode"]) {
    assert.match((await refused(deploy({ ...dead, chain, txGasCap: 48_000_001 }), "BAD_OPTION")).message, /above the ceiling 48,000,000 .*toolCeiling\): the chain refuses above 52,000,000/);
    assert.match((await refused(deploy({ ...dead, chain, txGasCap: 52_000_001, txGasCeiling: 52_000_000 }), "BAD_OPTION")).message, /above the ceiling 52,000,000 \(--tx-gas-ceiling\)/);
    // at or under the ceiling the options pass, and the run goes on to the node, which is not there
    for (const more of [{ txGasCap: 48_000_000 }, { txGasCap: 52_000_000, txGasCeiling: 52_000_000 }]) await refused(deploy({ ...dead, chain, ...more }), "NODE_UNREACHABLE");
    // on a rehearsal prague may be asked for: it brings EIP-7825's 2^24 as its default cap
    await refused(deploy({ ...dead, chain, feeSchedule: "prague" }), "NODE_UNREACHABLE");
  }
  // Testnet 5's profile names its cap; mainnet's names none, so it must be given
  await refused(deploy({ ...dead, chain: "humanode-testnet5" }), "NODE_UNREACHABLE");
  assert.match((await refused(deploy({ ...dead, chain: "humanode" }), "BAD_OPTION")).message, /Humanode mainnet: --tx-gas-cap is required: the shanghai schedule has no protocol cap and chains\/humanode\.json names none \(at most 48,000,000\)/);
  // --chain and --chain-id must agree
  assert.match((await refused(deploy({ ...dead, chain: "humanode", chainId: 14853, txGasCap: 30_000_000 }), "BAD_OPTION")).message, /--chain humanode is chain 5234 .*not --chain-id 14853/);
  // the artifact-target refusal: prague bytes for a shanghai chain, before anything is fetched
  const e = await refused(deploy({ ...dead, chain: "humanode-testnet5", artifacts: "out" }), "ARTIFACT_TARGET");
  assert.match(e.message, /out was built for the prague target, and chains\/humanode-testnet5\.json runs the shanghai target: its bytes use opcodes the chain does not have\. Nothing was fetched or sent\./);
  // a shanghai chain with no --artifacts gets the shanghai build by default on a rehearsal
  await refused(deploy({ ...dead, artifacts: undefined, chain: "humanode-testnet5" }), "NODE_UNREACHABLE");
  // elsewhere a ceiling is only what --tx-gas-ceiling says, and shanghai without a profile needs a cap
  const none = { ...dead, artifacts: undefined, chainId: 1 };
  await refused(deploy({ ...none, txGasCap: 60_000_000 }), "NODE_UNREACHABLE");
  await refused(deploy({ ...none, txGasCap: 60_000_000, txGasCeiling: 50_000_000 }), "BAD_OPTION");
  assert.match((await refused(deploy({ ...none, feeSchedule: "shanghai" }), "BAD_OPTION")).message, /--tx-gas-cap is required: the shanghai schedule has no protocol cap/);
});

test("a fixed base fee is read from the chain: the offer is the larger of it and the stated fee", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const onChain = BigInt((await rpc("eth_getBlockByNumber", ["latest", false])).baseFeePerGas).toString();
  const fee = async (fixedBaseFee) => (await deploy(options({ dryRun: true, fixedBaseFee, feeSchedule: "shanghai", txGasCap: 30_000_000 })));
  const alone = await fee(true);
  assert.deepEqual([alone.fee.feeMode, alone.fee.baseFeePerGas, alone.fee.maxFeePerGas, alone.fee.maxPriorityFeePerGas], ["fixed-base-fee", onChain, onChain, "0"]);
  // stated lower than the chain's (the fee rose at an upgrade): the chain's is offered, never the stated one alone
  assert.equal((await fee("1")).fee.maxFeePerGas, onChain);
  // stated higher: the offer covers it, and the cost is still counted at what the chain reports
  const higher = await fee((BigInt(onChain) * 5n).toString());
  assert.deepEqual([higher.fee.baseFeePerGas, higher.fee.maxFeePerGas, higher.fee.statedBaseFeePerGas], [onChain, (BigInt(onChain) * 5n).toString(), (BigInt(onChain) * 5n).toString()]);
  assert.equal(BigInt(higher.estimate.costWei), BigInt(higher.estimate.gas) * BigInt(onChain));
  // --fee-schedule shanghai has no protocol cap: the test gives one; the gas-model profile is the pair of the
  // artifacts' target (prague: out/) and the schedule
  // prague bytes on the shanghai schedule is not a measured pair: target and schedule are written apart, the pair is
  // null with a note (a loopback rehearsal only; off loopback it is refused, UNMEASURED_PAIR)
  assert.deepEqual([alone.txGasCap, alone.txGasCapSource, alone.target, alone.feeSchedule, alone.pair], [30_000_000, "--tx-gas-cap", "prague", "shanghai", null]);
  assert.match(alone.pairNote, /prague on the shanghai schedule is not a measured pair/);
  await refused(deploy(options({ dryRun: true, fixedBaseFee: "1 gwei" })), "BAD_OPTION");
  await untouched();
});

test("the factory is a parameter of the plan; the default is the committed plan", async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const [byDefault, byName, safe] = [await buildPlan(), await buildPlan({ factory: "arachnid" }), await buildPlan({ factory: "safe" })];
  const committed = JSON.parse(readFileSync(resolve(fileURLToPath(import.meta.url), "../../../deploy/prague/plan.json"), "utf8"));
  assert.equal(planDocument(byDefault).planHash, committed.planHash);
  assert.equal(planDocument(byName).planHash, committed.planHash);
  assert.equal(safe.factory, FACTORIES.safe.address);
  assert.notEqual(planDocument(safe).planHash, committed.planHash);
  // every CREATE2 address follows from the factory; the Type ids do not (a Type id names code, not an address)
  for (const s of safe.steps.filter((x) => x.kind === "CREATE2")) assert.notEqual(s.address, byDefault.steps.find((x) => x.id === s.id).address, s.id);
  assert.deepEqual(safe.profile.map((p) => p.typeId), byDefault.profile.map((p) => p.typeId));
  assert.deepEqual(safe.steps[0], { id: "F0", kind: "FACTORY", contract: "SafeSingletonFactory", address: FACTORIES.safe.address, factoryKind: "safe", runtimeCodehash: FACTORY_RUNTIME_CODEHASH, postCheck: safe.steps[0].postCheck });
  // this build's registry names Arachnid's address as a constant, so only that plan can register its Types
  assert.deepEqual([byDefault.local.registryFactory.admitsPlanFactory, safe.local.registryFactory.admitsPlanFactory], [true, false]);
  // a Glamsterdam Realm activates with the amsterdam floor prices; nothing else moves
  const amsterdam = await buildPlan({ floorSchedule: "amsterdam" });
  assert.deepEqual([amsterdam.limits.floorFreshGas, amsterdam.limits.floorRewriteGas, amsterdam.limits.kernelTail], [12100, 12100, byDefault.limits.kernelTail]);
  assert.deepEqual(Object.keys(amsterdam.limits), Object.keys(byDefault.limits));
});

test("the gas limit: capped on prague and shanghai, never clamped at 2^24 under EIP-8037's reservoir", () => {
  const block = 200_000_000n;
  // capped: the estimate × margin, or the cap when only the bare estimate fits; above the cap, refused
  assert.deepEqual([gasLimitFor({ reservoir: false, cap: EIP7825_CAP, blockGasLimit: block, estimate: 1_000_000, margin: 1.25 }).gas], [1_250_000n]);
  const tight = gasLimitFor({ reservoir: false, cap: EIP7825_CAP, blockGasLimit: block, estimate: 15_000_000, margin: 1.25 });
  assert.deepEqual([tight.ok, tight.gas], [true, BigInt(EIP7825_CAP)]);
  const over = gasLimitFor({ reservoir: false, cap: EIP7825_CAP, blockGasLimit: block, estimate: EIP7825_CAP + 1, margin: 1.25 });
  assert.deepEqual([over.ok, over.bound], [false, BigInt(EIP7825_CAP)]);
  // a cap above the block gas limit is the block gas limit
  assert.equal(gasLimitFor({ reservoir: false, cap: 30_000_000, blockGasLimit: 20_000_000n, estimate: 19_000_000, margin: 1.25 }).gas, 20_000_000n);
  // the reservoir: a 59M publication (a 16 KiB body on Glamsterdam, about 50M of it state gas) gets the estimate ×
  // margin, far above 2^24, and at least 2^24 + 1.15 × its state gas
  const big = gasLimitFor({ reservoir: true, cap: EIP7825_CAP, blockGasLimit: block, estimate: 59_276_591, margin: 1.25, state: 50_135_040 });
  assert.deepEqual([big.ok, big.gas, big.execution], [true, 74_432_512n, 9_141_551n]);
  // execution exactly at the cap is sent; one more is refused, by the estimate less state gas or by a measurement
  const at = (more) => gasLimitFor({ reservoir: true, cap: EIP7825_CAP, blockGasLimit: block, estimate: EIP7825_CAP + 30_000_000, margin: 1.25, state: 30_000_000, ...more });
  assert.deepEqual([at({}).ok, at({}).execution], [true, BigInt(EIP7825_CAP)]);
  assert.deepEqual([at({ state: 29_999_999 }).ok, at({ state: 29_999_999 }).execution], [false, BigInt(EIP7825_CAP) + 1n]);
  assert.equal(at({ model: { execution: EIP7825_CAP + 1, total: EIP7825_CAP + 30_000_000 } }).ok, false, "a measured execution floors the reading");
  // a node whose estimate leaves state gas out cannot hide an overrun: with no state known, all of it is execution
  assert.equal(gasLimitFor({ reservoir: true, cap: EIP7825_CAP, blockGasLimit: block, estimate: 20_000_000, margin: 1.25 }).ok, false);
  // at most the block gas limit; a total above it is refused
  assert.equal(gasLimitFor({ reservoir: true, cap: EIP7825_CAP, blockGasLimit: 60_000_000n, estimate: 59_000_000, margin: 1.25, state: 50_000_000 }).gas, 60_000_000n);
  assert.equal(gasLimitFor({ reservoir: true, cap: EIP7825_CAP, blockGasLimit: 60_000_000n, estimate: 60_000_001, margin: 1.25, state: 50_000_000 }).ok, false);
});

test("a dry run without the key: every address that follows from the owner, nothing sent", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const r = await deploy({ rpc: url, chainId: CHAIN_ID, realmSalt: SALT, owner: OWNER, dryRun: true, env: {} });
  assert.deepEqual([r.ok, r.sent, r.owner, r.unsignedPlan], [true, 0, OWNER, true]);
  const keyed = await buildPlan({ chainId: CHAIN_ID, realmSalt: SALT, key: FIXTURE_KEY });
  const keyless = await buildPlan({ chainId: CHAIN_ID, realmSalt: SALT, key: null, owner: OWNER });
  // the declaration signatures are the only thing the key adds: the blobs (G11) and the registrations that name them
  for (const s of keyed.steps) {
    const k = keyless.steps.find((x) => x.id === s.id);
    if (/^G1[1]\.|^G21\./.test(s.id)) continue;
    assert.deepEqual([k.address ?? null, k.to ?? null], [s.address ?? null, s.to ?? null], s.id);
  }
  assert.deepEqual(keyless.addresses, keyed.addresses);
  assert.equal(keyless.local.unsigned, true);
  await untouched();
});

test("the Safe factory alone: every creation before the first registration, under the cap; the registrations are refused", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ safe: true });
  assert.equal(await rpc("eth_getCode", [FACTORIES.arachnid.address, "latest"]), "0x", "Arachnid's proxy is absent");
  const out = join(tmp, "safe-partial");
  const r = await deploy(options({ out, stopAfter: "R4" }));
  assert.deepEqual([r.ok, r.partial, r.stoppedAfter, r.factoryKind, r.txGasCap], [true, true, "R4", "safe", EIP7825_CAP]);
  const safePlan = await buildPlan({ chainId: CHAIN_ID, realmSalt: SALT, factory: "safe" });
  const upTo = safePlan.steps.slice(1, safePlan.steps.findIndex((s) => s.id === "R4") + 1);
  assert.equal(r.sent, upTo.length);
  for (const s of upTo.filter((x) => x.kind === "CREATE2")) assert.notEqual(await rpc("eth_getCode", [s.address, "latest"]), "0x", `${s.id} at the Safe plan's address`);
  const journal = JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
  const txs = Object.values(journal.steps).flatMap((s) => s.transactions);
  assert.ok(txs.every((x) => x.status === "success" && BigInt(x.gasLimit) <= BigInt(EIP7825_CAP)), "nothing signed above 2^24 on prague");
  assert.ok(!existsSync(join(out, "efs-deployment.json")), "a partial run writes no manifest");
  // going on to the registrations is refused before anything is sent
  const before = await nonce();
  const e = await refused(deploy(options({ out, resume: true })), "FACTORY_REGISTRY");
  assert.match(e.message, /--stop-after R4/);
  assert.equal(await nonce(), before);
});

test("--no-seed: the root folder without the sample files, verified", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const r = await deploy(options({ out: join(tmp, "no-seed"), seed: false }));
  assert.equal(r.verified.ok, true, r.verified.failures?.join("\n"));
  assert.equal(r.sent, 78 - 5);
  const dep = JSON.parse(readFileSync(r.manifest, "utf8"));
  assert.deepEqual(validate(dep, "efs-deployment-2.schema.json"), []);
  assert.equal(dep.seed.sampleFiles, false);
  assert.ok(dep.seed.transactions.find((x) => x.id === "G22.root").txHash);
  assert.ok(dep.seed.transactions.filter((x) => x.id !== "G22.root").every((x) => x.txHash === null));
});

test("missing transaction lookup after deployment: report sends and journal, then resume without resending", { timeout: 180_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const out = join(tmp, "missing-transaction");
  const journal = join(out, "journal.json");
  const w = watchFetch({ answers: { eth_getTransactionByHash: () => ({ result: null }) } });
  try {
    const e = await refused(deploy(options({ out, seed: false })), "RECEIPTS_UNREAD");
    assert.equal(w.sends(), 73);
    assert.match(e.message, /73 transactions/);
    assert.ok(e.message.includes(journal), e.message);
    assert.match(e.message, /--resume/);
    assert.doesNotMatch(e.message, /nothing was sent/i);
    const again = await refused(deploy(options({ out, resume: true, seed: false })), "RECEIPTS_UNREAD");
    assert.match(again.message, /nothing was sent/);
    assert.equal(w.sends(), 73);
    assert.equal(existsSync(join(out, "efs-deployment.json")), false);
  } finally { w.restore(); }
  const r = await deploy(options({ out, resume: true, seed: false }));
  assert.deepEqual([r.verified.ok, r.sent, await nonce()], [true, 0, 73]);
  const [tx] = JSON.parse(readFileSync(journal, "utf8")).steps.G1.transactions;
  assert.equal(JSON.parse(readFileSync(r.manifest, "utf8")).contracts.LedgerIngress.txHash, tx.hash);
});

test("manifest provenance: a legacy transaction without RPC chainId is bound by its EIP-155 signature", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const out = join(tmp, "legacy");
  // Hide the base fee for the first step only. The actual deployment signs and sends the legacy transaction.
  const w = watchFetch({ answers: { eth_getBlockByNumber: async (c) => {
    const block = await w.ask(c.method, c.params);
    delete block.baseFeePerGas;
    return { result: block };
  } } });
  try { await deploy(options({ out, stopAfter: "G1", seed: false })); } finally { w.restore(); }
  const [tx] = JSON.parse(readFileSync(join(out, "journal.json"), "utf8")).steps.G1.transactions;
  const result = await rpc("eth_getTransactionByHash", [tx.hash]);
  assert.equal(result.type, "0x0");
  delete result.chainId;
  const replay = watchFetch({ answers: { eth_getTransactionByHash: (c) => c.params[0] === tx.hash ? { result } : undefined } });
  try {
    const r = await deploy(options({ out, resume: true, seed: false }));
    assert.equal(r.verified.ok, true);
    assert.equal(JSON.parse(readFileSync(r.manifest, "utf8")).contracts.LedgerIngress.txHash, tx.hash);
    assert.equal(await nonce(), 73);
  } finally { replay.restore(); }
});

test("amsterdam: a step whose execution part is over the cap is refused unsent; the proof step stops the run when it is not mined", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  // Compare with this release's G1 execution component, not a prior LedgerIngress build's measurement.
  const ref = JSON.parse(readFileSync(resolve(fileURLToPath(import.meta.url), "../../../deploy/gas-amsterdam.json"), "utf8"));
  const g1 = ref.steps.find((x) => x.id === "G1");
  assert.ok(g1.executionGas > 100_000 && g1.stateGas > 0);
  assert.equal(g1.gasUsed, g1.stateGas + g1.executionGas);
  await chain({ arachnid: true });
  const out1 = join(tmp, "exec-cap");
  const e = await refused(deploy(options({ out: out1, feeSchedule: "amsterdam", txGasCap: 100_000 })), "GAS_CAP");
  assert.equal(e.details.step, "G1");
  const measured = /G1 \([^)]*\): measured execution ([\d,]+) gas, above the 100,000 cap on execution gas/.exec(e.message);
  assert.equal(measured?.[1], g1.executionGas.toLocaleString("en-US"), e.message);
  assert.ok(!existsSync(join(out1, "journal.json")));
  await untouched();
  // a LATER step over the cap (G18's measured execution raised above 2^24 in a copy of the reference, the same
  // release): refused before the journal opens, G18 named, nothing sent, so G1 to G17 are not paid for first
  const g18 = ref.steps.find((x) => x.id === "G18");
  g18.executionGas = EIP7825_CAP + 1;
  g18.gasUsed = g18.stateGas + g18.executionGas;
  const late = join(tmp, "gas-amsterdam-g18-over.json");
  writeFileSync(late, JSON.stringify(ref));
  const out2 = join(tmp, "exec-cap-late");
  const l = await refused(deploy(options({ out: out2, feeSchedule: "amsterdam", gasReference: late })), "GAS_CAP");
  assert.deepEqual(l.details.steps.map((x) => x.id), ["G18"]);
  assert.match(l.message, /G18 \([^)]*\): measured execution 16,777,217 gas, above the 16,777,216 cap/);
  assert.ok(!existsSync(join(out2, "journal.json")));
  await untouched();
  // a dry run reports it and does not fail
  const dry = await deploy(options({ dryRun: true, feeSchedule: "amsterdam", gasReference: late }));
  assert.deepEqual([dry.ok, dry.overCap.map((x) => x.id)], [true, ["G18"]]);
  // the proof step: the first transaction above 2^24 (G1: the reference's measured total, and a margin of 5); the node
  // stops mining, so it is never mined: the run stops at it with PROOF_STEP and sends nothing more
  await chain({ arachnid: true });
  await rpc("evm_setAutomine", [false]);
  try {
    const out = join(tmp, "proof");
    const p = await refused(deploy(options({ out, feeSchedule: "amsterdam", gasMargin: 5, receiptTimeout: 2 })), "PROOF_STEP");
    assert.deepEqual([p.details.step, p.details.cause], ["G1", "NOT_MINED"]);
    const journal = JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
    const txs = Object.values(journal.steps).flatMap((x) => x.transactions);
    assert.equal(txs.length, 1, "nothing after the proof step");
    assert.ok(BigInt(txs[0].gasLimit) > BigInt(EIP7825_CAP));
    assert.deepEqual([journal.proofStep.id, journal.proofStep.state], ["G1", "failed: NOT_MINED"]);
  } finally {
    await rpc("anvil_dropAllTransactions", []);
    await rpc("evm_setAutomine", [true]);
  }
});

test("amsterdam on a node without debug_traceCall: refused before the first send without a measured split; the committed reference lets it run", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const repo = resolve(fileURLToPath(import.meta.url), "../../..");
  // (i) no amsterdam reference (the prague one is of another schedule): every call's split is unknown, so the run
  // must not start. Nothing is sent; a dry run says the same and does not fail.
  await chain({ arachnid: true });
  const prague = join(repo, "gas/report.json");
  const e = await refused(deploy(options({ out: join(tmp, "no-debug-refused"), feeSchedule: "amsterdam", testNoDebug: true, gasReference: prague })), "STATE_GAS_UNKNOWN");
  assert.ok(e.details.missing.some((m) => m.id === "G18"), e.message);
  assert.match(e.message, /does not serve debug_traceCall.*--gas-reference/);
  await untouched();
  const dry = await deploy(options({ dryRun: true, feeSchedule: "amsterdam", testNoDebug: true, gasReference: prague }));
  assert.equal(dry.stateGasSource.traceCall, false);
  assert.ok(dry.stateGasSource.missing.length > 0);
  // a reference measured on another release, or one that names none: its split is not trusted, so the same refusal,
  // with the reason; its totals still make the estimate
  const committed = JSON.parse(readFileSync(join(repo, "deploy/gas-amsterdam.json"), "utf8"));
  for (const [name, digest, reason] of [["other", `0x${"ab".repeat(32)}`, /measured on release 0x(ab){32}/], ["none", undefined, /does not name the release/]]) {
    const path = join(tmp, `gas-amsterdam-${name}-release.json`);
    writeFileSync(path, JSON.stringify({ ...committed, releaseDigest: digest }));
    const x = await refused(deploy(options({ out: join(tmp, `no-debug-${name}-release`), feeSchedule: "amsterdam", testNoDebug: true, gasReference: path })), "STATE_GAS_UNKNOWN");
    assert.match(x.message, reason);
    assert.ok(x.details.missing.some((m) => m.id === "G18"), x.message);
    await untouched();
  }
  const dryOther = await deploy(options({ dryRun: true, feeSchedule: "amsterdam", testNoDebug: true, gasReference: join(tmp, "gas-amsterdam-other-release.json") }));
  assert.ok(dryOther.estimate.weak.some((w) => /split is not used/.test(w)), JSON.stringify(dryOther.estimate.weak));
  assert.equal(dryOther.estimate.gas, (await deploy(options({ dryRun: true, feeSchedule: "amsterdam", testNoDebug: true }))).estimate.gas, "the totals still make the estimate");
  // (ii) the committed reference, with (iii) one creation's row made stale: the run proceeds; the big call G18 takes
  // its state and execution from the measured split, the stale creation G1 its static bound (account + code deposit)
  const ref = JSON.parse(readFileSync(join(repo, "deploy/gas-amsterdam.json"), "utf8"));
  const g1 = ref.steps.find((s) => s.id === "G1");
  g1.runtimeBytes += 1;
  const stalePath = join(tmp, "gas-amsterdam-stale.json");
  writeFileSync(stalePath, JSON.stringify(ref));
  const out = join(tmp, "no-debug-reference");
  const r = await deploy(options({ out, feeSchedule: "amsterdam", testNoDebug: true, gasReference: stalePath, stopAfter: "G18", verify: false }));
  assert.equal(r.partial, true);
  const journal = JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
  const [t1] = journal.steps.G1.transactions;
  assert.equal(t1.plannedStateBasis, "the plan: one account and its code deposit");
  const [t18] = journal.steps.G18.transactions;
  const g18 = ref.steps.find((s) => s.id === "G18");
  assert.match(t18.plannedStateBasis, /^measured: /);
  assert.equal(t18.plannedStateGas, g18.stateGas);
  assert.equal(t18.plannedExecutionGas, String(g18.executionGas));
  assert.ok(BigInt(t18.gasLimit) > BigInt(EIP7825_CAP));
  assert.equal(t18.status, "success");
  // no state diff was served after mining: no measured split, and the table says so rather than printing zeros
  assert.equal(t18.stateGas ?? null, null);
  const table = JSON.parse(readFileSync(join(out, "gas-table.json"), "utf8"));
  assert.equal(table.releaseDigest, committed.releaseDigest, "a gas table names the release it was measured on");
  assert.equal(table.totals.stateGas, null);
  assert.match(table.totals.stateGasBasis, /^no measured split for this run/);
  assert.equal(table.steps.find((s) => s.id === "G18").planned.executionGas, g18.executionGas);
  assert.match(readFileSync(join(out, "gas-table.md"), "utf8"), /No measured split for this run/);
});

/** A fetch that answers for `host` (a name that is not loopback) by forwarding to the local anvil, never sends a
 *  transaction, and can answer some methods itself; every other request goes on as before. */
function proxyFetch(host, { answers = {} } = {}) {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (to, init) => {
    const body = JSON.parse(init.body);
    const calls = Array.isArray(body) ? body : [body];
    const local = String(to) === url;
    if (!String(to).startsWith(host) && !(local && calls.some((c) => answers[c.method]))) return real(to, init);
    for (const c of calls) seen.push(c.method);
    assert.ok(!calls.some((c) => c.method === "eth_sendRawTransaction"), "the proxy never forwards a transaction");
    const replies = [];
    for (const c of calls) {
      // an answer may be a function of the call (sync or async); when it gives nothing the call goes to the anvil
      const a = typeof answers[c.method] === "function" ? await answers[c.method](c) : answers[c.method];
      replies.push(a ? { jsonrpc: "2.0", id: c.id, ...a } : await (await real(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(c) })).json());
    }
    return new Response(JSON.stringify(Array.isArray(body) ? replies : replies[0]), { headers: { "content-type": "application/json" } });
  };
  return { seen, restore: () => { globalThis.fetch = real; } };
}

test("fees: --priority-fee is required on a network with a base fee; on loopback a node without eth_maxPriorityFeePerGas tips 0 and says so", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const someone = "0x000000000000000000000000000000000000dEaD";
  const p = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" } } });
  try {
    const e = await refused(deploy({ rpc: "https://rpc.example.org/v2/SECRET", chainId: 11155111, owner: someone, realmSalt: SALT, dryRun: true, env: {} }), "BAD_OPTION");
    assert.match(e.message, /--priority-fee WEI is required .*--priority-fee 1000000000/);
    assert.ok(!p.seen.includes("eth_sendRawTransaction"));
  } finally { p.restore(); }
  // given, it is the tip
  const p2 = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" } } });
  try {
    const r = await deploy({ rpc: "https://rpc.example.org/v2/SECRET", chainId: 11155111, owner: someone, realmSalt: SALT, dryRun: true, env: {}, priorityFee: "1000000000" });
    assert.equal(r.fee.maxPriorityFeePerGas, "1000000000");
  } finally { p2.restore(); }
  // loopback, a node without the method: a tip of 0, and the log says why
  const p3 = proxyFetch("https://unused.example.org", { answers: { eth_maxPriorityFeePerGas: { error: { code: -32601, message: "the method eth_maxPriorityFeePerGas does not exist" } } } });
  try {
    const lines = [];
    const r = await deploy(options({ dryRun: true, log: (l) => lines.push(l) }));
    assert.equal(r.fee.maxPriorityFeePerGas, "0");
    assert.ok(lines.some((l) => /tip 0 wei .*the node has no eth_maxPriorityFeePerGas, so the tip is 0/.test(l)), lines.join("\n"));
  } finally { p3.restore(); }
  await untouched();
});

test("--replace: a pending transaction is sent again at its nonce with a higher fee; or the old one is mined and nothing is re-sent", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await refused(deploy(options({ out: join(tmp, "replace-no-resume"), replace: true })), "BAD_OPTION");
  // (i) G1 goes out on a chain that stopped mining: NOT_MINED. Resumed with --replace, it is sent again at the same
  // nonce with a higher fee; mining resumes once the replacement is in the pool, and the run completes
  await chain({ arachnid: true });
  await rpc("evm_setAutomine", [false]);
  try {
    const out = join(tmp, "replace");
    const stuck = await refused(deploy(options({ out, stopAfter: "G2", receiptTimeout: 1 })), "NOT_MINED");
    assert.match(stuck.message, /--resume --replace/);
    const [old] = JSON.parse(readFileSync(join(out, "journal.json"), "utf8")).steps.G1.transactions;
    assert.equal(old.state, "pending");
    let watching = true;
    const watcher = (async () => {
      while (watching) {
        await sleep(100);
        let j;
        try { j = JSON.parse(readFileSync(join(out, "journal.json"), "utf8")); } catch { continue; }
        const fresh = j.steps.G1.transactions.find((x) => x.replaces === old.hash);
        if (fresh && (await rpc("eth_getTransactionByHash", [fresh.hash]))) {
          await rpc("evm_setAutomine", [true]);
          await rpc("evm_mine", []);
          return;
        }
      }
    })();
    let r;
    try { r = await deploy(options({ out, stopAfter: "G2", resume: true, replace: true })); } finally { watching = false; await watcher; }
    assert.deepEqual([r.ok, r.partial, await nonce()], [true, true, 2]);
    const txs = JSON.parse(readFileSync(join(out, "journal.json"), "utf8")).steps.G1.transactions;
    assert.equal(txs.length, 2);
    const [a, b] = txs;
    assert.deepEqual([a.hash, a.state, b.state, b.status, b.replaces, b.nonce], [old.hash, "replaced", "mined", "success", old.hash, old.nonce]);
    assert.ok(BigInt(b.maxFeePerGas) >= bump(old.maxFeePerGas) && BigInt(b.maxPriorityFeePerGas) >= bump(old.maxPriorityFeePerGas), JSON.stringify([old, b]));
    assert.ok(BigInt(b.maxFeePerGas) >= BigInt(old.maxFeePerGas) * 1125n / 1000n + 1n);
  } finally {
    await rpc("anvil_dropAllTransactions", []);
    await rpc("evm_setAutomine", [true]);
  }

  // (ii) the old one is mined instead: a --replace run is killed at the step's turn, before its replacement is sent;
  // the old transaction is then mined, and the next resume finds the step done and sends nothing for it
  await chain({ arachnid: true });
  await rpc("evm_setAutomine", [false]);
  try {
    const out = join(tmp, "replace-old-mined");
    await refused(deploy(options({ out, stopAfter: "G2", receiptTimeout: 1 })), "NOT_MINED");
    const killed = spawnSync(process.execPath, [TOOL, "--rpc", url, "--chain-id", String(CHAIN_ID), "--owner", OWNER, "--realm-salt", SALT, "--out", out, "--stop-after", "G2", "--resume", "--replace", "--json"],
      { encoding: "utf8", env: { ...process.env, ...env, EFS_DEPLOY_TEST_KILL: "G1:before-send" } });
    assert.equal(killed.signal, "SIGKILL", killed.stderr.slice(-2000));
    const j = JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
    assert.deepEqual([j.steps.G1.transactions.length, j.steps.G1.transactions[0].state, j.steps.G1.replace.nonce], [1, "replacing", 0]);
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
    assert.equal(await nonce(), 1, "the old G1 is mined");
    const r = await deploy(options({ out, stopAfter: "G2", resume: true, replace: true }));
    assert.deepEqual([r.ok, r.sent, await nonce()], [true, 1, 2]);
    const g1 = JSON.parse(readFileSync(join(out, "journal.json"), "utf8")).steps.G1;
    assert.deepEqual([g1.transactions.length, g1.transactions[0].state, g1.transactions[0].status, g1.replace], [1, "mined", "success", undefined]);
  } finally {
    await rpc("anvil_dropAllTransactions", []);
    await rpc("evm_setAutomine", [true]);
  }
});

test("a loopback host is a rehearsal only when its node says it is anvil or Hardhat; any other node there gets the rules for a network", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const someone = "0x000000000000000000000000000000000000dEaD";
  const GETH = "Geth/v1.17.9-stable-abcdef12/linux-amd64/go1.24.0";
  const why = /is a loopback address, but its node answers web3_clientVersion with "Geth\/v1\.17\.9-stable-abcdef12\/linux-amd64\/go1\.24\.0", not as anvil or Hardhat, so it is treated as a network/;
  // the anvil itself: a rehearsal, as every other test here relies on
  const plain = await deploy(options({ dryRun: true }));
  assert.deepEqual([plain.loopback, plain.rehearsal, /^anvil\//.test(plain.client)], [true, true, true], plain.client);
  // (i) the same loopback port, a node that calls itself Geth (a local node of a real network, a tunnel): this chain id
  let p = proxyFetch("https://unused.example.org", { answers: { web3_clientVersion: { result: GETH } } });
  try {
    // no long flag: nothing is sent, whatever the host
    const out = join(tmp, "loopback-geth");
    const a = await refused(deploy(options({ out })), "LIVE_NETWORK");
    assert.match(a.message, why);
    assert.match(a.message, new RegExp(LIVE_FLAG));
    assert.equal(a.exitCode, 2);
    assert.ok(!existsSync(join(out, "journal.json")));
    // with the flag: only the two networks, and the message no longer says "nothing was fetched"
    for (const more of [{ live: true }, { dryRun: true }]) {
      const b = await refused(deploy(options({ out, ...more })), "BAD_OPTION");
      assert.match(b.message, new RegExp(`--chain-id ${CHAIN_ID} is refused on http://127\\.0\\.0\\.1:\\d+, which is a loopback address, but its node answers web3_clientVersion with "Geth/.*no profile names chain ${CHAIN_ID} \\(the profiles: humanode \\(5234\\), humanode-testnet5 \\(14853\\), local \\(31337\\), sepolia \\(11155111\\)\\)\\. Nothing was sent\\.$`));
      assert.ok(!/fetched or sent/.test(b.message));
    }
    assert.deepEqual(p.seen.filter((m) => m !== "web3_clientVersion"), []);
  } finally { p.restore(); }
  // (ii) the same, answering as Sepolia: every other rule for a network
  p = proxyFetch("https://unused.example.org", { answers: { web3_clientVersion: { result: GETH }, eth_chainId: { result: "0xaa36a7" } } });
  try {
    const net = { rpc: url, chainId: 11155111, realmSalt: SALT, artifacts: "artifacts/prague" };
    // the fixture key is a public one: refused as signer, and as the owner of a dry run
    const k = await refused(deploy({ ...net, env, out: join(tmp, "loopback-geth-key"), live: true, priorityFee: "1000000000" }), "PUBLIC_KEY");
    assert.match(k.message, why);
    assert.ok(!k.message.includes(FIXTURE_KEY.slice(2)));
    await refused(deploy({ ...net, owner: OWNER, env: {}, dryRun: true, priorityFee: "1000000000" }), "PUBLIC_KEY");
    const dry = { ...net, owner: someone, env: {}, dryRun: true };
    // the tip must be given
    assert.match((await refused(deploy(dry), "BAD_OPTION")).message, /is a loopback address, but its node .*and its blocks carry a base fee: --priority-fee WEI is required/);
    // no --no-verify, no test switch, no other artifacts
    assert.match((await refused(deploy({ ...dry, priorityFee: "1000000000", verify: false }), "BAD_OPTION")).message, /--no-verify is refused on .*: it is a loopback address, but its node/);
    assert.match((await refused(deploy({ ...dry, priorityFee: "1000000000", testNoDebug: true }), "BAD_OPTION")).message, /switches for the tests, on a rehearsal only .*is a loopback address, but its node .*Nothing was sent\.$/);
    assert.match((await refused(deploy({ ...dry, priorityFee: "1000000000", artifacts: "out" }), "BAD_OPTION")).message, /--artifacts out is refused on .*: it is a loopback address, but its node .*committed artifacts\/prague\/ directory \(the prague target of chains\/sepolia\.json\)/);
    // within the rules a dry run goes through, and says what it took the node for
    const lines = [];
    const r = await deploy({ ...dry, priorityFee: "1000000000", log: (l) => lines.push(l) });
    assert.deepEqual([r.ok, r.loopback, r.rehearsal, r.client, r.artifactsMode], [true, true, false, GETH, "release"]);
    assert.ok(lines.some((l) => /^efs-deploy: NOTE: http:\/\/127\.0\.0\.1:\d+ is a loopback address, but its node answers/.test(l)), lines.slice(0, 3).join("\n"));
  } finally { p.restore(); }
  // (iii) a node that does not answer web3_clientVersion, or answers something that is not a string: a network
  for (const answer of [{ error: { code: -32601, message: "the method web3_clientVersion does not exist/is not available" } }, { result: { name: "anvil/v1.8.3" } }]) {
    p = proxyFetch("https://unused.example.org", { answers: { web3_clientVersion: answer } });
    try {
      const e = await refused(deploy(options({ out: join(tmp, "loopback-silent") })), "LIVE_NETWORK");
      assert.match(e.message, /is a loopback address, but its node does not answer web3_clientVersion, not as anvil or Hardhat/);
    } finally { p.restore(); }
  }
  // (iv) Hardhat is a development node too
  p = proxyFetch("https://unused.example.org", { answers: { web3_clientVersion: { result: "HardhatNetwork/2.22.6/@nomicfoundation/edr/0.4.1" } } });
  try {
    const r = await deploy(options({ dryRun: true }));
    assert.deepEqual([r.ok, r.loopback, r.rehearsal], [true, true, true]);
  } finally { p.restore(); }
  await untouched();
});

test("--replace edges: a transaction already in a block with its receipt lagging is mined, never replaced; a used nonce is looked for under every hash the step signed", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  // (i) G1 is stuck, then mined; the resumed --replace run is told "no receipt" twice while eth_getTransactionByHash
  // already shows the block: it waits for the receipt and signs nothing new for G1
  await chain({ arachnid: true });
  await rpc("evm_setAutomine", [false]);
  try {
    const out = join(tmp, "replace-receipt-lags");
    await refused(deploy(options({ out, stopAfter: "G2", receiptTimeout: 1 })), "NOT_MINED");
    const [old] = JSON.parse(readFileSync(join(out, "journal.json"), "utf8")).steps.G1.transactions;
    await rpc("evm_mine", []);
    await rpc("evm_setAutomine", [true]);
    assert.equal(await nonce(), 1, "the old G1 is mined");
    let lag = 2;
    const p = proxyFetch("https://unused.example.org", { answers: { eth_getTransactionReceipt: (c) => (c.params[0] === old.hash && lag-- > 0 ? { result: null } : undefined) } });
    const lines = [];
    let r;
    try { r = await deploy(options({ out, stopAfter: "G2", resume: true, replace: true, log: (l) => lines.push(l) })); } finally { p.restore(); }
    assert.ok(lag <= 0, "the receipt was withheld twice");
    assert.deepEqual([r.ok, r.sent, await nonce()], [true, 1, 2]);
    const g1 = JSON.parse(readFileSync(join(out, "journal.json"), "utf8")).steps.G1;
    assert.deepEqual([g1.transactions.length, g1.transactions[0].hash, g1.transactions[0].state, g1.transactions[0].status, g1.replace], [1, old.hash, "mined", "success", undefined]);
    assert.ok(lines.some((l) => l.includes(`${old.hash} from the earlier run is in block 1; waiting for its receipt`)), lines.join("\n"));
    assert.ok(!lines.some((l) => /--replace: the step will be sent again/.test(l)), "it was never marked for replacement");
  } finally {
    await rpc("anvil_dropAllTransactions", []);
    await rpc("evm_setAutomine", [true]);
  }

  // (ii) the journal calls one G1 transaction dropped and another pending; the node still holds the pending one, so
  // --replace is due at nonce 0. Before the replacement goes out, the "dropped" one is mined (and reverts: too little
  // gas). The nonce is used: the run finds the receipt under the dropped hash and reports the revert, where it once
  // looked only at the pending hash and said NONCE_USED. Nothing is sent.
  await chain({ arachnid: true });
  await rpc("evm_setAutomine", [false]);
  try {
    const out = join(tmp, "replace-dropped-mined");
    await refused(deploy(options({ out, stopAfter: "G2", receiptTimeout: 1 })), "NOT_MINED");
    const path = join(out, "journal.json");
    const j = JSON.parse(readFileSync(path, "utf8"));
    const [old] = j.steps.G1.transactions;
    const inPool = await rpc("eth_getTransactionByHash", [old.hash]);
    await rpc("anvil_dropAllTransactions", []);
    // the same creation with too little gas for the code deposit: it will be mined and revert, G1's address stays empty
    const raw = await privateKeyToAccount(FIXTURE_KEY).signTransaction({ chainId: CHAIN_ID, to: inPool.to, data: inPool.input, value: 0n, gas: 1_200_000n, nonce: old.nonce, maxFeePerGas: BigInt(old.maxFeePerGas), maxPriorityFeePerGas: BigInt(old.maxPriorityFeePerGas) });
    const low = await rpc("eth_sendRawTransaction", [raw]);
    const ghost = `0x${"ab".repeat(32)}`; // a hash only the journal and the proxy know: "still pending on the node"
    j.steps.G1.transactions = [{ ...old, hash: low, gasLimit: "1200000", state: "dropped" }, { ...old, hash: ghost, state: "pending" }];
    writeFileSync(path, JSON.stringify(j, null, 2));
    let minedLow = false;
    const p = proxyFetch("https://unused.example.org", { answers: { eth_getTransactionByHash: async (c) => {
      if (c.params[0] !== ghost) return undefined;
      // the node holds it, unmined; and now the other transaction at this nonce gets into a block
      if (!minedLow) { minedLow = true; await rpc("evm_mine", []); await rpc("evm_setAutomine", [true]); }
      return { result: { hash: ghost, blockNumber: null, blockHash: null, from: OWNER, nonce: "0x0" } };
    } } });
    let e;
    try { e = await refused(deploy(options({ out, stopAfter: "G2", resume: true, replace: true })), "REVERTED"); } finally { p.restore(); }
    assert.match(e.message, new RegExp(`step G1 .* was mined and reverted \\(${low}, block 1\\)`));
    assert.equal(await nonce(), 1, "nothing was sent: only the low-gas transaction used a nonce");
    const g1 = JSON.parse(readFileSync(path, "utf8")).steps.G1;
    assert.deepEqual(g1.transactions.map((x) => [x.hash, x.state, x.status ?? null]), [[low, "mined", "reverted"], [ghost, "replaced", null]]);
    assert.equal(g1.replace, undefined);
    // A real revert and a replaced attempt are not claims. A different receipt hash for that revert is a conflict.
    const receipt = await rpc("eth_getTransactionReceipt", [low]);
    const w = watchFetch({ answers: { eth_getTransactionReceipt: (c) => c.params[0] === low ? { result: { ...receipt, transactionHash: ghost } } : undefined } });
    try {
      const bad = await refused(deploy(options({ out, resume: true, seed: false })), "MANIFEST");
      assert.match(bad.message, /G1/);
      assert.equal(existsSync(join(out, "efs-deployment.json")), false);
    } finally { w.restore(); }
    const resumed = await deploy(options({ out, resume: true, seed: false }));
    assert.deepEqual([resumed.verified.ok, resumed.sent, await nonce()], [true, 0, 74]);
    const attempts = JSON.parse(readFileSync(path, "utf8")).steps.G1.transactions;
    assert.deepEqual(attempts.map((x) => x.status ?? x.state), ["reverted", "replaced", "success"]);
    assert.equal(JSON.parse(readFileSync(resumed.manifest, "utf8")).contracts.LedgerIngress.txHash, attempts[2].hash);
  } finally {
    await rpc("anvil_dropAllTransactions", []);
    await rpc("evm_setAutomine", [true]);
  }
});

test("a rate limit is not a cap: the probes ask a throttled try again, and never count one as a refusal", async () => {
  const throttle = (message, code) => Object.assign(new Error(message), { rpc: { code, message } });
  assert.ok(isThrottled(throttle("rate limit exceeded", -32005)) && isThrottled(throttle("Your app has exceeded its compute units per second capacity", 429)) && isThrottled(throttle("Too Many Requests", -32000)));
  assert.ok(!isThrottled(throttle("out of gas: gas required exceeds: 50000000", -32003)) && !isThrottled(throttle("execution reverted", 3)) && !isThrottled(Object.assign(new Error("rate limit"), { transport: true })));
  assert.equal(estimateCapOf(throttle("rate limit exceeded", -32005)), null);
  // every third request is throttled: each try is answered on its second asking, and nothing is counted against the node
  const flaky = () => { let k = 0; return { calls: () => k, call: async (method) => { if (++k % 3 === 0) throw throttle("rate limit exceeded", -32005); return method === "eth_estimateGas" ? "0x3938700" : "0x"; } }; };
  let rpc = flaky();
  const est = await estimateCapProbe({ rpc, owner: OWNER, target: 59_000_000, pauseMs: 1 });
  assert.deepEqual([est.estimates.length, est.failures, est.cap, est.otherErrors.length, est.couldNotProbe], [8, 0, null, 0, false]);
  assert.ok(rpc.calls() > 8, "the throttled tries were asked again");
  rpc = flaky();
  assert.deepEqual(await callCapProbe({ rpc, owner: OWNER, target: 59_000_000, pauseMs: 1 }).then((x) => [x.failures, x.unanswered, x.cap]), [0, 0, null]);
  // a node that only ever throttles: no cap is claimed; the estimate probe cannot classify it, the eth_call probe is unanswered
  const wall = { call: async () => { throw throttle("rate limit exceeded", -32005); } };
  const e2 = await estimateCapProbe({ rpc: wall, owner: OWNER, target: 59_000_000, tries: 2, pauseMs: 1 });
  assert.deepEqual([e2.failures, e2.cap, e2.otherErrors], [0, null, ["rate limited, five times in a row: rate limit exceeded", "rate limited, five times in a row: rate limit exceeded"]]);
  const c2 = await callCapProbe({ rpc: wall, owner: OWNER, target: 59_000_000, tries: 2, pauseMs: 1 });
  assert.deepEqual([c2.failures, c2.unanswered, c2.unansweredError, c2.cap], [0, 2, "rate limit exceeded", null]);
  // a real cap among throttles is still a cap
  let n = 0;
  const mixed = { call: async () => { if (++n % 2) throw throttle("rate limit exceeded", -32005); throw throttle("out of gas: gas required exceeds: 16777216", -32003); } };
  const c3 = await callCapProbe({ rpc: mixed, owner: OWNER, target: 59_000_000, tries: 3, pauseMs: 1 });
  assert.deepEqual([c3.failures, c3.unanswered, c3.cap], [3, 0, 16_777_216]);
});

test("on a network the cap probes stop a run: an estimate error they cannot classify, a cap with no figure, a node that will not simulate (eth_call) a seed publication", { timeout: 120_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const dry = { rpc: "https://rpc.example.org/v2/SECRET", chainId: 11155111, owner: "0x000000000000000000000000000000000000dEaD", realmSalt: SALT, dryRun: true, env: {}, priorityFee: "1000000000", feeSchedule: "amsterdam" };
  // an estimate error in words the tool does not know: it may be a cap, so the run would not start
  let p = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" }, eth_estimateGas: { error: { code: -32000, message: "request exceeds defined limit" } } } });
  try {
    const lines = [];
    const r = await deploy({ ...dry, log: (l) => lines.push(l) });
    assert.ok(r.wouldStop.includes("ESTIMATE_PROBE"), JSON.stringify(r.wouldStop));
    assert.deepEqual([r.estimateCapProbe.failures, r.estimateCapProbe.cap, r.estimateCapProbe.otherErrors.length], [0, null, 8]);
    const line = lines.find((l) => /WOULD STOP: the node at https:\/\/rpc\.example\.org \(path and query withheld\) failed 8 of 8 estimates/.test(l));
    assert.ok(line && line.includes("request exceeds defined limit") && /cannot classify .*Use another endpoint/.test(line) && !line.includes("SECRET"), lines.join("\n"));
  } finally { p.restore(); }
  // a cap refusal that states no figure: every step left is above it
  p = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" }, eth_estimateGas: { error: { code: -32003, message: "out of gas: gas required exceeds" } } } });
  try {
    const lines = [];
    const r = await deploy({ ...dry, log: (l) => lines.push(l) });
    assert.ok(r.wouldStop.includes("ESTIMATE_CAP") && !r.wouldStop.includes("ESTIMATE_PROBE"), JSON.stringify(r.wouldStop));
    assert.deepEqual([r.estimateCapProbe.failures, r.estimateCapProbe.cap, r.estimateCapProbe.capMessage], [8, 0, "out of gas: gas required exceeds"]);
    assert.ok(lines.some((l) => /WOULD STOP: .*its answer does not state the cap, so every step left is taken to be above it .*step\(s\) of this run are above it: G1 /.test(l)), lines.join("\n"));
  } finally { p.restore(); }
  // an eth_call-only cap: estimates answer, but the node will not simulate a creation this large. A seed publication
  // is simulated before it is sent, so the run would stop there after everything before it was paid for, with or
  // without --size-from-reference: refused before it starts
  for (const more of [{}, { sizeFromReference: true }]) {
    p = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" }, eth_call: (c) => (c.params[0].to ? undefined : { error: { code: -32000, message: "out of gas" } }) } });
    try {
      const lines = [];
      const r = await deploy({ ...dry, ...more, log: (l) => lines.push(l) });
      assert.ok(r.wouldStop.includes("CALL_CAP") && !r.wouldStop.includes("ESTIMATE_CAP") && !r.wouldStop.includes("ESTIMATE_PROBE"), JSON.stringify(r.wouldStop));
      // the same node will not simulate the opcode probes either (its "out of gas" is no opcode rejection): reported
      assert.ok(r.wouldStop.includes("TARGET_PROBE") && lines.some((l) => /WOULD STOP: .* did not run the prague target's opcode probe for 0x5f/.test(l)), JSON.stringify(r.wouldStop));
      assert.deepEqual([r.callCapProbe.tries, r.callCapProbe.failures, r.callCapProbe.cap, r.callCapProbe.error], [8, 8, null, "out of gas"]);
      assert.equal(r.estimateCapProbe.cap, null, "the estimates answered");
      assert.ok(lines.some((l) => /WOULD STOP: .*refuses to simulate \(eth_call\) a transaction of about [\d,]+ gas: 8 of 8 tries failed with "out of gas"\. .*so G22\.big\.0 \([\d,]+ gas\), and any smaller publication above the node's cap, would be stopped .*--size-from-reference does not change that.*--no-seed/.test(l)), lines.join("\n"));
    } finally { p.restore(); }
  }
  // the same with a cap the refusal states (2^24 of whole gas, as some public backends answer): every publication above it is named
  p = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" }, eth_call: (c) => (c.params[0].to ? undefined : { error: { code: -32000, message: "gas required exceeds allowance (16777216)" } }) } });
  try {
    const lines = [];
    const r = await deploy({ ...dry, log: (l) => lines.push(l) });
    assert.ok(r.wouldStop.includes("CALL_CAP"), JSON.stringify(r.wouldStop));
    assert.equal(r.callCapProbe.cap, 16_777_216);
    assert.ok(lines.some((l) => /WOULD STOP: .*\(its cap: 16,777,216 gas\)\. .*so G22\.big\.0 \([\d,]+ gas\), G22\.big\.1 \([\d,]+ gas\) would be stopped/.test(l)), lines.join("\n"));
  } finally { p.restore(); }
  // a node that simulates it: nothing to stop
  p = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" } } });
  try {
    const r = await deploy(dry);
    assert.deepEqual([r.callCapProbe.failures, r.estimateCapProbe.cap, r.wouldStop.includes("CALL_CAP"), r.wouldStop.includes("ESTIMATE_CAP")], [0, null, false, false]);
  } finally { p.restore(); }
  await untouched();
});

test("a resumed run: a call mined before the run stopped is not counted in what is left, and gets its state-gas split", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const out = join(tmp, "resume-mined-call");
  // killed right after G20 (a call, not a creation) was sent: it is in the journal as pending, and anvil mines it at once
  const killed = spawnSync(process.execPath, [TOOL, "--rpc", url, "--chain-id", String(CHAIN_ID), "--owner", OWNER, "--realm-salt", SALT, "--out", out, "--stop-after", "G20b", "--fee-schedule", "amsterdam", "--json"],
    { encoding: "utf8", maxBuffer: 256 << 20, env: { ...process.env, ...env, EFS_DEPLOY_TEST_KILL: "G20:after-send" } });
  assert.equal(killed.signal, "SIGKILL", killed.stderr.slice(-2000));
  const journal = () => JSON.parse(readFileSync(join(out, "journal.json"), "utf8"));
  const before = journal().steps.G20;
  assert.deepEqual([before.state, before.transactions.length, before.transactions[0].state], ["pending", 1, "pending"]);
  // the tool was killed the moment the node took the transaction; anvil mines it in its own time, a moment later
  let onChain = null;
  for (let i = 0; i < 100 && !onChain?.blockNumber; i++) { onChain = await rpc("eth_getTransactionReceipt", [before.transactions[0].hash]); if (!onChain?.blockNumber) await sleep(50); }
  assert.ok(onChain?.blockNumber, "G20 is on the chain; the journal does not know");
  const sentSoFar = await nonce();
  // what is left is G20b alone: the mined G20 is not estimated, and not asked to be paid for, a second time
  const resume = { out, stopAfter: "G20b", feeSchedule: "amsterdam", resume: true };
  const dry = await deploy(options({ ...resume, dryRun: true }));
  const r = await deploy(options(resume));
  assert.deepEqual([r.ok, r.sent, await nonce()], [true, 1, sentSoFar + 1]);
  const after = await deploy(options({ ...resume, dryRun: true }));
  assert.equal(dry.estimate.remaining, after.estimate.remaining + 1, "before the resume only G20b was left");
  // and the transaction the resume completed has the split the send path would have recorded
  const g20 = journal().steps.G20.transactions[0];
  assert.deepEqual([g20.state, g20.status], ["mined", "success"]);
  assert.ok(Number.isInteger(g20.stateGas) && g20.stateGas > 0 && g20.executionGas === g20.gasUsed - g20.stateGas, JSON.stringify(g20));
});

test("a network gets the committed artifacts/ set, checked against release/release.json; any other directory is refused unfetched", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const real = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error("the test forbids any request"); };
  const live = { rpc: "https://rpc.example.org/v2/SECRET", chainId: 11155111, owner: "0x000000000000000000000000000000000000dEaD", realmSalt: SALT, dryRun: true, env: {} };
  const saved = process.env.EFS_ARTIFACTS_DIR;
  try {
    const e = await refused(deploy({ ...live, artifacts: "out" }), "BAD_OPTION");
    assert.match(e.message, /--artifacts out is refused .*committed artifacts\/prague\/ directory/);
    process.env.EFS_ARTIFACTS_DIR = "out";
    assert.match((await refused(deploy(live), "BAD_OPTION")).message, /\$EFS_ARTIFACTS_DIR \(out\) is refused/);
    assert.equal(fetched, 0);
  } finally {
    globalThis.fetch = real;
    if (saved === undefined) delete process.env.EFS_ARTIFACTS_DIR; else process.env.EFS_ARTIFACTS_DIR = saved;
  }
  // by default it is the committed set, read in the release layout, each unit checked; the plan is the out/ build's
  await chain({ arachnid: true });
  const p = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" } } });
  try {
    const r = await deploy({ ...live, priorityFee: "1000000000" });
    assert.deepEqual([r.artifacts, r.artifactsMode], [join(REPO, "artifacts/prague"), "release"]);
    // the same plan parameters as the run's: chains/sepolia.json prices the floor under amsterdam
    const fromOut = await buildPlan({ chainId: 11155111, realmSalt: SALT, key: null, owner: live.owner, floorSchedule: loadChain("sepolia").schedule });
    assert.equal(fromOut.local.artifacts.mode, "forge");
    assert.equal(r.planHash, planDocument(fromOut).planHash, "the committed set plans what out/ plans");
  } finally { p.restore(); }
  await untouched();
});

test("off loopback a weak estimate stops the run unless --accept-weak-estimate; a dry run reports it", { timeout: 60_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  await chain({ arachnid: true });
  const bare = join(tmp, "reference-empty-weak.json");
  writeFileSync(bare, JSON.stringify({ fixtureReceipts: { journal: [] } }));
  const p = proxyFetch("https://rpc.example.org", { answers: { eth_chainId: { result: "0xaa36a7" } } });
  try {
    const live = { rpc: "https://rpc.example.org/v2/SECRET", chainId: 11155111, owner: "0x000000000000000000000000000000000000dEaD", realmSalt: SALT, dryRun: true, env: {}, priorityFee: "1000000000" };
    const weak = await deploy({ ...live, gasReference: bare });
    assert.ok(weak.estimate.weak.length > 0);
    assert.ok(weak.wouldStop.includes("WEAK_ESTIMATE"), JSON.stringify(weak.wouldStop));
    assert.ok(!(await deploy({ ...live, gasReference: bare, acceptWeakEstimate: true })).wouldStop.includes("WEAK_ESTIMATE"));
    // the committed reference is not weak; the balance (none) is what would stop it
    const strong = await deploy(live);
    assert.deepEqual([strong.estimate.weak, strong.wouldStop], [[], ["FUNDS"]]);
    assert.equal(BigInt(strong.estimate.requiredBalanceWei), (BigInt(strong.estimate.costAtMaxFeeWei) * 125n + 99n) / 100n);
  } finally { p.restore(); }
  // on loopback a weak estimate is only reported
  assert.ok(!(await deploy(options({ dryRun: true, gasReference: bare }))).wouldStop.includes("WEAK_ESTIMATE"));
  await untouched();
});

test("off loopback only a chain with a profile in chains/, without the test switches; a flag may not contradict the profile; the RPC URL may come from EFS_DEPLOY_RPC; no child gets the key", { timeout: 60_000 }, async (t) => {
  const real = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; throw new Error("the test forbids any request"); };
  try {
    const live = { rpc: "https://rpc.example.org/v2/SECRET", owner: "0x000000000000000000000000000000000000dEaD", realmSalt: SALT, env: {}, live: true, priorityFee: "1000000000", out: join(tmp, "live-chains") };
    for (const chainId of [1, 10, 137]) {
      for (const more of [{}, { dryRun: true }]) {
        const e = await refused(deploy({ ...live, chainId, ...more }), "BAD_OPTION");
        assert.match(e.message, new RegExp(`--chain-id ${chainId} is refused .*no profile names chain ${chainId} \\(the profiles: humanode \\(5234\\), humanode-testnet5 \\(14853\\), local \\(31337\\), sepolia \\(11155111\\)\\)\\. Nothing was fetched or sent\\.$`));
      }
    }
    // a chain with a profile: the profile decides the fee model, the schedule and the hardfork
    // (Humanode mainnet is refused before this rule, as not deployable: below; its Testnet 5 has the same fee model)
    assert.match((await refused(deploy({ ...live, chain: "humanode-testnet5", dryRun: true }), "BAD_OPTION")).message, /--priority-fee 1000000000 contradicts chains\/humanode-testnet5\.json, whose fee model fixedBaseFee/);
    const { priorityFee: _p, ...noTip } = live;
    assert.match((await refused(deploy({ ...noTip, chain: "humanode-testnet5", dryRun: true, feeSchedule: "prague" }), "BAD_OPTION")).message, /--fee-schedule prague contradicts chains\/humanode-testnet5\.json, whose fee schedule is shanghai/);
    assert.match((await refused(deploy({ ...live, chainId: 11155111, dryRun: true, hardfork: "prague" }), "BAD_OPTION")).message, /--hardfork prague contradicts chains\/sepolia\.json, whose hardfork is amsterdam/);
    assert.match((await refused(deploy({ ...noTip, chainId: 11155111, dryRun: true, fixedBaseFee: true }), "BAD_OPTION")).message, /--fixed-base-fee given contradicts chains\/sepolia\.json/);
    assert.match((await refused(deploy({ ...live, chainId: 11155111, dryRun: true, txGasCap: 16_777_217 }), "BAD_OPTION")).message, /above Sepolia's protocol cap 16,777,216/);
    // Humanode mainnet: its profile says deployable false (and its factory is absent), so it is refused here, before
    // anything is fetched, whatever the flags (the reviewer's command: another factory, a cap, a stop before G21)
    for (const more of [{ dryRun: true }, { factory: "safe", txGasCap: 30_000_000, stopAfter: "G20" }, { chainId: 5234, chain: undefined, factory: "safe", txGasCap: 30_000_000, stopAfter: "G20" }]) {
      const e = await refused(deploy({ ...noTip, chain: "humanode", ...more }), "BAD_OPTION");
      assert.match(e.message, /chain 5234 \(Humanode mainnet\) is refused on .*: chains\/humanode\.json says deployable false \(false: a deployment on Humanode mainnet is not approved.*\)\. Nothing was fetched or sent\.$/);
    }
    // the gate itself, on profiles that pass deployable but not the factory rule, and the reverse
    const t5 = loadChain("humanode-testnet5");
    assert.equal(networkRefusal(t5), null);
    assert.equal(networkRefusal(loadChain("sepolia")), null);
    assert.match(networkRefusal(loadChain("local")), /chains\/local\.json says deployable false/);
    for (const presence of ["absent", "unknown"]) {
      const why = networkRefusal({ ...t5, factory: { ...t5.factory, presence } }, { factory: "safe", stopAfter: "G20" });
      assert.match(why, new RegExp(`chains/humanode-testnet5\\.json says its factory \\(arachnid\\) is ${presence}, .*could never be completed; --factory safe and --stop-after G20 do not change that`));
    }
    // a profile from a path outside this checkout's chains/ is refused off a rehearsal: a copy that names chain 1
    // (Ethereum mainnet), and a copy of Sepolia's that says target shanghai
    const copies = mkdtempSync(join(tmpdir(), "efs-chain-copies-"));
    const sepolia = JSON.parse(readFileSync(join(REPO, "chains/sepolia.json"), "utf8"));
    mkdirSync(join(copies, "a"));
    mkdirSync(join(copies, "b"));
    writeFileSync(join(copies, "a", "eth.json"), JSON.stringify({ ...sepolia, chainId: 1, name: "Ethereum", shortName: "eth", schedule: "prague", hardfork: "prague" }));
    writeFileSync(join(copies, "b", "sepolia.json"), JSON.stringify({ ...sepolia, target: "shanghai", schedule: "shanghai", hardfork: "shanghai", txGasCap: { cap: 30_000_000, protocol: false } }));
    for (const file of [join(copies, "a", "eth.json"), join(copies, "b", "sepolia.json")]) {
      const e = await refused(deploy({ ...live, chain: file, dryRun: true }), "BAD_OPTION");
      assert.match(e.message, /is not a file of this checkout's chains\/ directory, and a deployment to a network uses only a reviewed profile there .*Nothing was fetched or sent\.$/);
    }
    const { priorityFee: _q, ...plain } = live;
    // --tx-gas-ceiling may not go past the chain's own limit off a rehearsal
    assert.match((await refused(deploy({ ...plain, chain: "humanode-testnet5", dryRun: true, txGasCeiling: 52_000_001, txGasCap: 30_000_000 }), "BAD_OPTION")).message, /--tx-gas-ceiling 52,000,001 is above Humanode Testnet 5's own per-transaction limit 52,000,000/);
    rmSync(copies, { recursive: true, force: true });
    for (const more of [{ testNoDebug: true }, { testKill: { step: "G1", at: "before-send" } }]) {
      assert.match((await refused(deploy({ ...live, chainId: 11155111, dryRun: true, ...more }), "BAD_OPTION")).message, /switches for the tests, on a rehearsal only/);
    }
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = real; }
  assert.deepEqual(childEnv({ PATH: "/bin", EFS_DEPLOY_KEY: "x", EFS_DEPLOY_RPC: "y" }), { PATH: "/bin" });
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  // the URL from the variable; --rpc wins over it
  await chain({ arachnid: true });
  const cli = (args, e) => spawnSync(process.execPath, [TOOL, "--chain-id", String(CHAIN_ID), "--owner", OWNER, "--realm-salt", SALT, "--dry-run", "--json", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...e } });
  const byVar = cli([], { EFS_DEPLOY_RPC: url });
  assert.equal(byVar.status, 0, byVar.stderr.slice(-1000));
  assert.equal(JSON.parse(byVar.stdout).rpc, url);
  const both = cli(["--rpc", url], { EFS_DEPLOY_RPC: "http://127.0.0.1:1" });
  assert.equal(both.status, 0, both.stderr.slice(-1000));
  const none = cli([], {});
  assert.equal(none.status, 2);
  assert.match(none.stdout + none.stderr, /--rpc \(or the EFS_DEPLOY_RPC variable\) is required/);
  await untouched();
});

// A node that refuses to estimate above a cap (publicnode's Sepolia backends: 50,000,000, Geth's -32003 "gas required
// exceeds"). The test switch makes the tool's own RPC layer answer so whenever the true estimate is above the cap. This
// chain prices like Prague (anvil prices Amsterdam only on a fork), so the cap here is 3,000,000: G1's creation needs
// more on Prague, and the amsterdam reference measured every step above it, as 50,000,000 is against Sepolia's steps.
test("a node that caps eth_estimateGas: refused up front by default; with --size-from-reference a step is sized from the trusted reference; a revert is never sized around", { timeout: 300_000 }, async (t) => {
  if (planError) return t.skip(`the plan cannot be built from the current artifacts: ${planError}`);
  const CAP = 3_000_000;
  assert.equal(estimateCapOf({ rpc: { code: -32003, message: "out of gas: gas required exceeds: 50000000" } }), 50_000_000);
  assert.equal(estimateCapOf({ rpc: { code: -32000, message: "gas required exceeds 16777216" } }), 16_777_216);
  assert.equal(estimateCapOf({ rpc: { code: 3, message: "execution reverted" } }), null);
  assert.equal(estimateCapOf({ transport: true, message: "gas required exceeds: 1" }), null);
  // the other wording (Geth, Erigon, Nethermind, reth), any code, a figure with separators; no figure: 0, a cap not stated
  assert.equal(estimateCapOf({ rpc: { code: -32000, message: "gas required exceeds allowance (50000000)" } }), 50_000_000);
  assert.equal(estimateCapOf({ rpc: { code: -32003, message: "Gas required exceeds allowance: 16,777,216" } }), 16_777_216);
  assert.equal(estimateCapOf({ rpc: { code: 3, message: "err: gas required exceeds allowance (30000000) (supplied gas 30000000)" } }), 30_000_000);
  assert.equal(estimateCapOf({ message: "eth_estimateGas: gas required exceeds allowance (25000000)" }), 25_000_000);
  assert.equal(estimateCapOf({ rpc: { code: -32003, message: "out of gas: gas required exceeds" } }), 0);
  assert.equal(estimateCapOf({ rpc: { code: -32000, message: "insufficient funds for gas * price + value" } }), null);
  const repo = resolve(fileURLToPath(import.meta.url), "../../..");

  // (i) no flag: the probe sees the cap, steps are above it: refused before the journal opens, nothing sent
  await chain({ arachnid: true });
  const out1 = join(tmp, "cap-default");
  const e = await refused(deploy(options({ out: out1, feeSchedule: "amsterdam", testEstimateCap: CAP })), "ESTIMATE_CAP");
  assert.deepEqual([e.details.cap, e.details.probe.tries, e.details.probe.failures], [CAP, 8, 8]);
  assert.ok(e.details.steps.includes("G1") && e.details.steps.includes("G22.big.0"), e.message);
  assert.match(e.message, /refuses to estimate above 3,000,000 gas .*Use an endpoint without the cap .*Or pass --size-from-reference/);
  assert.ok(!existsSync(join(out1, "journal.json")));
  await untouched();
  const dry = await deploy(options({ dryRun: true, feeSchedule: "amsterdam", testEstimateCap: CAP }));
  assert.deepEqual([dry.ok, dry.wouldStop.includes("ESTIMATE_CAP"), dry.estimateCapProbe.cap], [true, true, CAP]);

  // (ii) the flag and a reference of another release (its split is not trusted): refused up front too
  const committed = JSON.parse(readFileSync(join(repo, "deploy/gas-amsterdam.json"), "utf8"));
  const other = join(tmp, "gas-amsterdam-cap-other.json");
  writeFileSync(other, JSON.stringify({ ...committed, releaseDigest: `0x${"cd".repeat(32)}` }));
  const u = await refused(deploy(options({ out: join(tmp, "cap-untrusted"), feeSchedule: "amsterdam", testEstimateCap: CAP, sizeFromReference: true, gasReference: other })), "ESTIMATE_CAP");
  assert.match(u.message, /--size-from-reference needs a measured split in a reference of this release/);
  await untouched();

  // (iii) the flag and the committed reference: G1 is refused an estimate, sized from its measured split, sent
  // without the node simulating it, and mined; the journal and the gas table say so
  const out3 = join(tmp, "cap-sized");
  const r = await deploy(options({ out: out3, feeSchedule: "amsterdam", testEstimateCap: CAP, sizeFromReference: true, stopAfter: "G2" }));
  assert.deepEqual([r.ok, r.partial, r.estimateCapProbe.cap], [true, true, CAP]);
  const [g1] = JSON.parse(readFileSync(join(out3, "journal.json"), "utf8")).steps.G1.transactions;
  assert.deepEqual([g1.gasEstimate, g1.unsimulated, g1.estimateCap, g1.status], [null, true, CAP, "success"]);
  assert.match(g1.gasLimitRule, /^the node refused to estimate above its cap of 3,000,000 gas \(4 tries\); the limit is from the measured reference \(deploy\/gas-amsterdam.json: \d+ gas\)/);
  const row = JSON.parse(readFileSync(join(out3, "gas-table.json"), "utf8")).steps.find((x) => x.id === "G1");
  assert.equal(row.unsimulated, true);
  assert.match(row.note, /sized from the reference/);

  // (iv) a revert is not a cap: ESTIMATE as before, with the flag, and nothing is sized from the reference
  await chain({ arachnid: true });
  const p = proxyFetch("https://unused.example.org", { answers: { eth_estimateGas: { error: { code: 3, message: "execution reverted: E_TEST", data: "0x" } } } });
  try {
    const x = await refused(deploy(options({ out: join(tmp, "cap-revert"), feeSchedule: "amsterdam", sizeFromReference: true })), "ESTIMATE");
    assert.equal(x.details.step, "G1");
    assert.match(x.message, /E_TEST/);
  } finally { p.restore(); }
  await untouched();

  // (v) mid-run, no flag (no probe ran: prague has no reservoir, as a probe passed by luck): four tries, then
  // ESTIMATE_CAP for that step, unsent; resumed against another URL of the same chain without the cap, it goes on
  const out5 = join(tmp, "cap-midrun");
  const m = await refused(deploy(options({ out: out5, testEstimateCap: CAP, stopAfter: "G2" })), "ESTIMATE_CAP");
  assert.deepEqual([m.details.step, m.details.attempts], ["G1", 4]);
  assert.match(m.message, /--resume against an endpoint of chain 3133710 without the cap \(the journal does not pin the RPC URL/);
  await untouched();
  const elsewhere = url.replace("127.0.0.1", "localhost");
  const resumed = await deploy({ ...options({ out: out5, stopAfter: "G2", resume: true }), rpc: elsewhere });
  assert.deepEqual([resumed.ok, resumed.sent, await nonce()], [true, 2, 2]);
});

test("before the first transaction of a network run the chain is probed for the target's opcodes; a chain that rejects one is refused", async () => {
  // what is probed: PUSH0 for every target; MCOPY, TLOAD, TSTORE and the blob reads for prague (compat/targets.json)
  assert.deepEqual(probeOpcodes("shanghai"), ["0x5f"]);
  assert.deepEqual(new Set(probeOpcodes("prague")), new Set(["0x5f", "0x49", "0x4a", "0x5c", "0x5d", "0x5e"]));
  assert.equal(opcodeProbe("0x5e"), "0x6000600060005e00");
  assert.equal(opcodeProbe("0x5c"), "0x60005c00");
  assert.equal(opcodeProbe("0x5f"), "0x5f00");
  // a fake node that runs Shanghai: it rejects MCOPY and the transient-storage opcodes, as an invalid opcode
  const calls = [];
  const shanghaiNode = { call: async (method, [tx]) => {
    assert.equal(method, "eth_call");
    assert.equal(tx.to, undefined, "a creation: no `to`");
    calls.push(tx.data);
    const op = `0x${tx.data.slice(-4, -2)}`;
    if (["0x49", "0x4a", "0x5c", "0x5d", "0x5e"].includes(op)) throw Object.assign(new Error(`invalid opcode: opcode ${op} not defined`), { code: -32000 });
    return "0x";
  } };
  await probeTarget(shanghaiNode, "shanghai");
  const e = await refused(probeTarget(shanghaiNode, "prague", { rpc: "https://rpc.example.org (path withheld)" }), "TARGET_OPCODES");
  assert.match(e.message, /^this chain does not run the prague target: https:\/\/rpc\.example\.org \(path withheld\) rejects opcode 0x[0-9a-f]{2} \(eth_call of creation code that executes it: invalid opcode.*\)\. Nothing was sent\.$/);
  // a pre-Shanghai node rejects PUSH0: neither target runs there
  const parisNode = { call: async () => { throw Object.assign(new Error("invalid opcode: PUSH0"), { code: -32000 }); } };
  for (const target of ["shanghai", "prague"]) assert.match((await refused(probeTarget(parisNode, target), "TARGET_OPCODES")).message, new RegExp(`does not run the ${target} target: .* rejects opcode 0x5f`));
  // an error that is not an opcode rejection proves nothing: inconclusive (the run stops on it; a dry run reports it)
  const sullen = { call: async () => { throw Object.assign(new Error("out of gas"), { code: -32000 }); } };
  assert.match((await probeTarget(sullen, "shanghai", { rpc: "R" })).inconclusive, /^R did not run the shanghai target's opcode probe for 0x5f .*"out of gas".*not known$/);
  assert.deepEqual(await probeTarget(shanghaiNode, "shanghai"), { inconclusive: null });
  // a transport failure is not a verdict about the chain: it is thrown as it is
  const dead = { call: async () => { throw Object.assign(new Error("ECONNREFUSED"), { transport: true }); } };
  await assert.rejects(probeTarget(dead, "shanghai"), /ECONNREFUSED/);
});
