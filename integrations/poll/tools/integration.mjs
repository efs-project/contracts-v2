// SPDX-License-Identifier: MIT
// The whole thing on two local anvils, with the Shanghai-compiled bytes of artifacts/poll-artifacts.json:
//   1. a Humanode-shaped chain: anvil with Shanghai rules, chain id 14853, 60M-gas blocks, and a base fee that starts
//      at 715,000 gwei (anvil lets it fall from block to block; Humanode's does not move). It is anvil's EVM, not
//      Humanode's Frontier runtime: only the Biomapper read was measured on Testnet 5 itself;
//   2. a modern chain: anvil's default hardfork. That is before Glamsterdam's repricing of new storage (EIP-8037),
//      so it says nothing about what a vote costs on a chain that has it, Sepolia among them.
// On each: install the Biomapper stand-in, run deploy.mjs (dry run, then for real, then again to prove it is
// idempotent), vote, change a vote, retract, try every refusal and the hijack, change the generation, and record
// the gas of every step. Writes gas.json. Signs only with the repository's public fixture key; the voters are
// anvil's own unlocked accounts. Nothing here can reach a network: every node is started here, on 127.0.0.1.
// Then Humanode mainnet (5234), as a rehearsal: a third anvil dressed as 5234 (no proxy at Arachnid's address, the
// proxy's runtime at the Safe singleton factory's, as there), the refusals of the real-money route, a run that stopped
// after the gate resumed, votes through the gate; and the two-chain rehearsal of tools/two-chains.mjs (14853 and 5234
// side by side) from start to stop.
//   node integrations/poll/tools/integration.mjs [--write] [--ports P1,P2,P3,P4,P5]
//     --write: replace integrations/poll/gas.json; --ports: the five local ports to use (otherwise free ones)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFunctionResult, encodeFunctionData, formatEther, getAddress, getContractAddress, keccak256, pad, stringToHex } from "viem";
import { FIXTURE_KEY } from "../../../tools/deploy-plan.mjs";
import { childEnv } from "../../../tools/efs-deploy.mjs";
import { COMMITTED_LIMITS, MANIFEST, PollDeployError, REHEARSAL_RECORD_FILE, SENT_JOURNAL, deploy, rpcClient } from "../deploy.mjs";
import { SAFE_FACTORY, pollId, recordOf, serialize, unrecorded } from "./build-artifacts.mjs";
import { installSafeFactory } from "./two-chains.mjs";

const HERE = join(dirname(fileURLToPath(import.meta.url)), "..");
const STANDIN = join(HERE, "..", "biomapper", "standin", "standin.mjs");
const artifacts = JSON.parse(readFileSync(join(HERE, "artifacts", "poll-artifacts.json"), "utf8"));
const C = artifacts.contracts;
const HUMANODE_FEE = 715_000n * 10n ** 9n;
/** eth_estimateGas of the two creations on Humanode mainnet itself (a keyless dry run of deploy.mjs, nothing sent).
 *  Humanode's node estimates above anvil's; the runbook's stop rule compares the owner's dry run with these. */
const MAINNET_NODE = { block: 21_051_213, on: "2026-12-09", tolerancePercent: 2, estimates: { BiomapperGate: 261_842, GatedPoll: 703_328 } };
const REAL_READ = 32_265; // eth_estimateGas of generationBiomapping on Testnet 5 itself (research/probe-2026-12-08.log)
const children = [];
const stopAll = () => { for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } } };
for (const s of ["SIGINT", "SIGTERM", "SIGALRM", "SIGHUP"]) process.on(s, () => { stopAll(); process.exit(1); });

const portsArg = process.argv.indexOf("--ports");
const PORTS = portsArg < 0 ? [] : process.argv[portsArg + 1].split(",").map(Number);
if (PORTS.some((p) => !Number.isSafeInteger(p) || p < 1024)) throw new Error("--ports: a list of ports");
const nextPort = async () => (portsArg < 0 ? freePort() : PORTS.shift() ?? Promise.reject(new Error("--ports: not enough ports given (five are used)")));
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); }); });
/** Something answers on the port already: it is not ours, and nothing here may talk to it. */
async function portTaken(p) {
  try { await fetch(`http://127.0.0.1:${p}`, { method: "POST", body: "{}", signal: AbortSignal.timeout(1000) }); return true; } catch (e) { return e.cause?.code !== "ECONNREFUSED"; }
}
async function startAnvil(args) {
  const port = await nextPort();
  if (await portTaken(port)) throw new Error(`port ${port} is in use: refusing to start an anvil there or to talk to what holds it`);
  const child = spawn("anvil", ["--host", "127.0.0.1", "--port", String(port), "--silent", ...args], { stdio: "ignore", env: childEnv() });
  children.push(child);
  let exited = false;
  child.once("exit", () => { exited = true; });
  const url = `http://127.0.0.1:${port}`;
  const rpc = rpcClient(url, { timeoutMs: 5000 });
  for (let i = 0; i < 100 && !exited; i++) {
    try {
      // our own child, still running, and answering as anvil: anything else on the port is not used
      const client = await rpc.call("web3_clientVersion");
      if (exited) break;
      if (!/^anvil\//.test(String(client))) throw new Error(`port ${port} answers as ${client}, not anvil`);
      return { url, rpc, child };
    } catch (e) { if (/not anvil/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error(`anvil did not start on port ${port}${exited ? " (it exited)" : ""}`);
}
const waitFor = async (rpc, hash) => {
  let r = null;
  for (let i = 0; i < 200 && !(r && r.blockNumber); i++) { r = await rpc.call("eth_getTransactionReceipt", [hash]); if (!r) await new Promise((res) => setTimeout(res, 25)); }
  assert.ok(r && r.blockNumber, `no receipt for ${hash}`);
  assert.equal(BigInt(r.status), 1n, `${hash} reverted`);
  return r;
};
function standin(url, ...args) {
  const r = spawnSync(process.execPath, [STANDIN, "--rpc", url, ...args], { encoding: "utf8", env: childEnv() });
  assert.equal(r.status, 0, `stand-in failed: ${r.stderr}`);
  return r.stdout;
}

async function scenario(name, anvilArgs, deployArgs) {
  const lines = [];
  const log = (line) => lines.push(line);
  const { url, rpc, child } = await startAnvil(anvilArgs);
  const out = mkdtempSync(join(tmpdir(), "efs-poll-"));
  try {
    const client = await rpc.call("web3_clientVersion");
    const chainId = Number(await rpc.call("eth_chainId"));
    const hardfork = (await rpc.call("anvil_nodeInfo")).hardFork;
    const [, ann, bob, cat, dan] = await rpc.call("eth_accounts");
    const read = async (to, abi, functionName, args = []) => decodeFunctionResult({ abi, functionName, data: await rpc.call("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]) });
    const send = async (from, to, abi, functionName, args) => {
      const hash = await rpc.call("eth_sendTransaction", [{ from, to, data: encodeFunctionData({ abi, functionName, args }) }]);
      let r = null;
      for (let i = 0; i < 200 && !(r && r.blockNumber); i++) { r = await rpc.call("eth_getTransactionReceipt", [hash]); if (!r) await new Promise((res) => setTimeout(res, 25)); }
      assert.ok(r && r.blockNumber, `${functionName}: no receipt`);
      assert.equal(BigInt(r.status), 1n, `${functionName} reverted`);
      return Number(r.gasUsed);
    };
    /** The custom error a call reverts with, as its 4-byte selector. */
    const refusal = async (from, to, abi, functionName, args) => {
      try { await rpc.call("eth_call", [{ from, to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]); } catch (e) {
        const data = typeof e.rpc?.data === "string" ? e.rpc.data : e.rpc?.data?.data ?? "";
        return data.slice(0, 10);
      }
      return "no revert";
    };

    // the Biomapper stand-in, with three unique humans; dan is nobody
    standin(url);
    standin(url, "--biomap", [ann, bob, cat].join(","));

    // deploy.mjs: a dry run sends nothing; the run deploys three contracts; a second run sends nothing
    const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
    const base = { rpc: url, chainId: String(chainId), out, ...deployArgs };
    const before = Number(await rpc.call("eth_blockNumber"));
    const dry = await deploy({ ...base, dryRun: true }, { env, log });
    assert.equal(Number(await rpc.call("eth_blockNumber")), before, "the dry run sent something");
    assert.deepEqual(dry.sent, []);
    const ran = await deploy(base, { env, log });
    assert.deepEqual(ran.sent, ["P1", "P2", "P3"]);
    const again = await deploy(base, { env, log });
    assert.deepEqual(again.sent, [], "the second run sent something");
    const manifest = JSON.parse(readFileSync(join(out, MANIFEST), "utf8"));
    const poll = manifest.contracts.GatedPoll.address, testGate = manifest.contracts.TestGate.address, bioGate = manifest.contracts.BiomapperGate.address;
    // the bytes are the same on every chain, so the addresses and code hashes are the ones published for Testnet 5
    const t5 = C.BiomapperGate.byChain[14853];
    assert.equal(poll, C.GatedPoll.address);
    assert.equal(testGate, C.TestGate.address);
    assert.equal(bioGate, t5.address);
    assert.equal(manifest.contracts.GatedPoll.runtimeCodeHash, C.GatedPoll.runtimeCodeHash);
    assert.equal(manifest.contracts.TestGate.runtimeCodeHash, C.TestGate.runtimeCodeHash);
    assert.equal(manifest.contracts.BiomapperGate.runtimeCodeHash, t5.runtimeCodeHash);
    for (const k of ["GatedPoll", "TestGate", "BiomapperGate"]) assert.equal(manifest.contracts[k].transaction.hash.length, 66, "the second run lost the transaction of the first");
    // a dry run never writes a file, even when everything is deployed and it has an --out
    rmSync(join(out, MANIFEST));
    await deploy({ ...base, dryRun: true }, { env, log });
    assert.ok(!existsSync(join(out, MANIFEST)), "a dry run wrote the deployment file");
    // the TEST gate is open to everyone: allowing the obvious (scope, account) pairs must not spoil the checks
    for (const scope0 of [pad("0x00", { size: 32 }), pad("0x01", { size: 32 })]) for (const who of [poll, bioGate, testGate]) await send(dan, testGate, C.TestGate.abi, "allow", [scope0, who]);
    const still = await deploy({ ...base, verifyOnly: true }, { env: {}, log });
    assert.equal(still.checks, ran.checks, "someone could spoil the checks through the open TEST gate");
    assert.ok(existsSync(join(out, MANIFEST)));
    // the stand-in sits at the real BiomapperLog's address, but its code is not Humanode's proxy: the pin tells them apart
    assert.notEqual(manifest.contracts.BiomapperGate.biomapperLogRuntimeCodeHash, t5.biomapperLogRuntimeCodeHash, "the stand-in has the real proxy's code hash");
    assert.equal(manifest.contracts.BiomapperGate.biomapperLogIsHumanodes, false);
    assert.match(manifest.contracts.BiomapperGate.badge, /^REHEARSAL/);
    const deployGas = Object.fromEntries(["GatedPoll", "TestGate", "BiomapperGate"].map((k) => [k, manifest.contracts[k].transaction.gasUsed]));

    // a poll behind the Biomapper gate, in the current generation, with six choices (two storage words of counts)
    const scope = await read(bioGate, C.BiomapperGate.abi, "currentScope");
    assert.equal(scope, manifest.currentScope.scope);
    const p = { author: pad(dan, { size: 32 }), gate: bioGate, scope, choices: 6, subject: keccak256(stringToHex(`integration ${name}`)) };
    const id = pollId(p);
    const counts = async (q = p) => { const [, c, total] = await read(poll, C.GatedPoll.abi, "tally", [q]); return { counts: c.map(Number), total: Number(total) }; };
    const gas = {};
    gas.voteFirstInPoll = await send(ann, poll, C.GatedPoll.abi, "vote", [p, 0]);
    gas.voteChoiceWithVotes = await send(bob, poll, C.GatedPoll.abi, "vote", [p, 0]);
    gas.voteFirstForAChoiceInAnotherWord = await send(cat, poll, C.GatedPoll.abi, "vote", [p, 4]);
    assert.deepEqual(await counts(), { counts: [2, 0, 0, 0, 1, 0], total: 3 });
    gas.changeWithinAWord = await send(bob, poll, C.GatedPoll.abi, "vote", [p, 1]);
    gas.changeAcrossWords = await send(bob, poll, C.GatedPoll.abi, "vote", [p, 4]);
    assert.deepEqual(await counts(), { counts: [1, 0, 0, 0, 2, 0], total: 3 });
    assert.deepEqual(await read(poll, C.GatedPoll.abi, "choiceOf", [id, bob]), [true, 4]);

    // refusals, by their error
    const E = Object.fromEntries(Object.entries(C.GatedPoll.errors).map(([sig, sel]) => [sig.slice(0, sig.indexOf("(")), sel]));
    assert.equal(await refusal(dan, poll, C.GatedPoll.abi, "vote", [p, 0]), E.NotEligible, "someone who is not biomapped voted");
    assert.equal(await refusal(ann, poll, C.GatedPoll.abi, "vote", [p, 6]), E.ChoiceOutOfRange);
    assert.equal(await refusal(ann, poll, C.GatedPoll.abi, "vote", [p, 0]), E.SameChoice);
    assert.equal(await refusal(dan, poll, C.GatedPoll.abi, "retract", [p]), E.NoVote);
    assert.equal(await refusal(ann, poll, C.GatedPoll.abi, "vote", [{ ...p, choices: 0 }, 0]), E.BadChoices);
    assert.equal(await refusal(ann, poll, C.GatedPoll.abi, "vote", [{ ...p, choices: 257 }, 0]), E.BadChoices);
    assert.equal(await refusal(ann, poll, C.GatedPoll.abi, "vote", [{ ...p, scope: pad("0x00", { size: 32 }) }, 0]), E.NotEligible, "scope zero counted");

    // the hijack: dan makes himself eligible at the open TEST gate and votes "in the same poll" through it. It is
    // another poll with another id: the tally a reader recomputes from the poll's own five values does not move.
    const forged = { ...p, gate: testGate };
    gas.testGateAllow = await send(dan, testGate, C.TestGate.abi, "allow", [scope, dan]);
    gas.voteThroughTestGate = await send(dan, poll, C.GatedPoll.abi, "vote", [forged, 2]);
    assert.notEqual(pollId(forged), id);
    assert.deepEqual(await counts(), { counts: [1, 0, 0, 0, 2, 0], total: 3 }, "a vote through another gate reached the real tally");
    assert.deepEqual(await counts(forged), { counts: [0, 0, 1, 0, 0, 0], total: 1 });
    for (const other of [{ ...p, choices: 5 }, { ...p, author: pad(ann, { size: 32 }) }, { ...p, subject: keccak256("0x01") }]) assert.deepEqual((await counts(other)).total, 0);

    // retract, and vote again
    gas.retract = await send(ann, poll, C.GatedPoll.abi, "retract", [p]);
    assert.deepEqual(await counts(), { counts: [0, 0, 0, 0, 2, 0], total: 2 });
    gas.voteAgainAfterRetract = await send(ann, poll, C.GatedPoll.abi, "vote", [p, 3]);
    assert.deepEqual(await counts(), { counts: [0, 0, 0, 1, 2, 0], total: 3 });

    // a new generation: nobody is a unique human in it until they biomap again; the old poll keeps its voters
    standin(url, "--new-generation");
    const scope2 = await read(bioGate, C.BiomapperGate.abi, "currentScope");
    assert.notEqual(scope2, scope);
    const p2 = { ...p, scope: scope2 };
    assert.equal(await refusal(ann, poll, C.GatedPoll.abi, "vote", [p2, 0]), E.NotEligible, "a vote counted in a generation the voter is not biomapped in");
    standin(url, "--biomap", ann);
    await send(ann, poll, C.GatedPoll.abi, "vote", [p2, 0]);
    assert.deepEqual(await counts(p2), { counts: [1, 0, 0, 0, 0, 0], total: 1 });
    await send(ann, poll, C.GatedPoll.abi, "vote", [p, 5]); // still a human of the first generation, in the first poll
    assert.deepEqual(await counts(), { counts: [0, 0, 0, 0, 2, 1], total: 3 });

    // what the stand-in's read costs, to carry the figures over to the real BiomapperLog (a proxy)
    const standinRead = Number(await rpc.call("eth_estimateGas", [{ to: manifest.contracts.BiomapperGate.biomapperLog, data: `0x35d12af5${pad(ann, { size: 32 }).slice(2)}${scope.slice(2)}` }]));
    return { name, client, chainId, hardfork, deploy: deployGas, gas, standinRead, addresses: { GatedPoll: poll, TestGate: testGate, BiomapperGate: bioGate }, checks: ran.checks, log: lines };
  } finally {
    child.kill("SIGKILL");
    rmSync(out, { recursive: true, force: true });
  }
}

const hmnd = (gas) => Number(formatEther(BigInt(gas) * HUMANODE_FEE)).toFixed(2);

/** Humanode mainnet, rehearsed: the route through the Safe singleton factory, its refusals, and two resumes:
 *  into a folder another chain's run wrote (`otherChainFolder`, from the two-chain run), after another account created
 *  the gate; and after a run that stopped once the gate was sent. A recorded transaction must be this chain's. */
async function mainnetScenario(otherChainFolder) {
  const lines = [];
  const log = (line) => lines.push(line);
  const { url, rpc, child } = await startAnvil(["--hardfork", "shanghai", "--chain-id", "5234", "--base-fee", "715000000000000", "--gas-limit", "60000000", "--disable-default-create2-deployer"]);
  const out = mkdtempSync(join(tmpdir(), "efs-poll-5234-"));
  try {
    const [deployer, ann, bob, , dan] = await rpc.call("eth_accounts");
    assert.equal(await rpc.call("eth_getCode", [artifacts.factory.address, "latest"]), "0x", "the dressed 5234 has Arachnid's proxy");
    standin(url, "--chain", "5234");
    standin(url, "--chain", "5234", "--biomap", [ann, bob].join(","));
    const route = artifacts.safeFactory.byChain[5234];
    assert.notEqual(await rpc.call("eth_getCode", [route.contracts.BiomapperGate.biomapperLog, "latest"]), "0x", "the stand-in is not at mainnet's BiomapperLog");
    const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
    const base = { rpc: url, chainId: "5234", out, fixedBaseFee: "715000000000000" };
    const refused = async (code, options, e = env) => {
      const before = Number(await rpc.call("eth_blockNumber"));
      await assert.rejects(deploy({ ...base, ...options }, { env: e, log }), (x) => x instanceof PollDeployError && x.code === code, code);
      assert.equal(Number(await rpc.call("eth_blockNumber")), before, `${code}: something was sent`);
    };
    // before the factory is there: refused, nothing sent; then the chain is dressed as the real one
    await refused("NO_FACTORY", { dryRun: true });
    await installSafeFactory(rpc);
    // the dry run prints the addresses the artifact file predicts, and the most the run can spend
    const dry = await deploy({ ...base, dryRun: true }, { env, log });
    assert.deepEqual(dry.plan.map((s) => [s.contract, s.address]), [["BiomapperGate", route.contracts.BiomapperGate.address], ["GatedPoll", route.contracts.GatedPoll.address]]);
    // the committed limits are the ones this rehearsal measures (estimate × 1.25, rounded up), unless --write is renewing them
    const estimates = Object.fromEntries(dry.plan.map((s) => [s.contract, Number(s.estimate)]));
    if (!process.argv.includes("--write")) for (const s of dry.plan) assert.equal((s.estimate * 125n + 99n) / 100n, COMMITTED_LIMITS[5234][s.contract], `${s.contract}: gas.json's committed limit is not this rehearsal's estimate × 1.25; run with --write and review`);
    const mostLine = `the most this run can spend is ${formatEther(dry.most)} HMND (${dry.plan.reduce((a, s) => a + s.gas, 0n).toLocaleString("en-US")} gas of limits × 715,000 gwei); the balance must cover it`;
    assert.ok(lines.includes(mostLine), "the dry run does not print the most the run can spend");
    assert.equal(dry.most, (COMMITTED_LIMITS[5234].BiomapperGate + COMMITTED_LIMITS[5234].GatedPoll) * HUMANODE_FEE);
    await refused("REAL_MONEY", {});
    await refused("FEE_REQUIRED", { realMoney: true, fixedBaseFee: true });
    // a stated fee below the chain's (1 gwei here): refused before anything is sent
    await refused("FEE_MOVED", { realMoney: true, fixedBaseFee: "1000000000" });
    // a rehearsal of a real-money chain never signs with a key that is not a public development key
    await refused("BAD_KEY", { realMoney: true }, { EFS_DEPLOY_KEY: `0x${"11".repeat(32)}` });
    const snapshot = await rpc.call("evm_snapshot");

    // 1. into the folder of a run on ANOTHER chain with the same chain id (the two-chain run's 5234), after another
    //    account created the gate. That folder's journal holds the other chain's receipts, and the tool cannot tell
    //    two chains of one id apart: it refuses, sends nothing and writes nothing. First because this chain's head is
    //    below the journal's last receipt (NODE_BEHIND); then, once the head has reached it, because the journal
    //    records a deployment this chain does not show (WRONG_CODE)
    const otherFiles = () => Object.fromEntries([SENT_JOURNAL, MANIFEST, REHEARSAL_RECORD_FILE].map((f) => [f, existsSync(join(otherChainFolder, f)) ? readFileSync(join(otherChainFolder, f), "utf8") : null]));
    const otherBefore = otherFiles();
    const otherSent = JSON.parse(otherBefore[SENT_JOURNAL]).sent;
    assert.equal(otherSent.length, 2);
    const other = { sent: otherSent.map((j) => j.hash), mark: Math.max(...otherSent.map((j) => j.blockNumber)) };
    const gate = dry.plan[0];
    await waitFor(rpc, await rpc.call("eth_sendTransaction", [{ from: bob, to: SAFE_FACTORY, data: gate.data }]));
    const nonce = await rpc.call("eth_getTransactionCount", [deployer, "latest"]);
    const head = Number(await rpc.call("eth_blockNumber"));
    assert.ok(head < other.mark, `this step needs this chain's head (${head}) below the other chain's last receipt (${other.mark})`);
    await refused("NODE_BEHIND", { out: otherChainFolder, realMoney: true });
    await rpc.call("anvil_mine", [`0x${(other.mark - head).toString(16)}`]);
    assert.equal(Number(await rpc.call("eth_blockNumber")), other.mark);
    await refused("WRONG_CODE", { out: otherChainFolder, realMoney: true });
    assert.deepEqual(otherFiles(), otherBefore, "a refused run changed the other chain's folder");
    assert.equal(await rpc.call("eth_getTransactionCount", [deployer, "latest"]), nonce, "a refused run sent a transaction");
    //    the same chain state into a new folder: the gate was created by another account, so the tool sends only the
    //    counter and has no transaction of its own to record for the gate; nothing of the other chain's is recorded
    const fresh = mkdtempSync(join(tmpdir(), "efs-poll-5234-fresh-"));
    const first = await deploy({ ...base, out: fresh, realMoney: true }, { env, log });
    assert.deepEqual(first.sent, ["P1"], "the run sent something other than the counter");
    const rec1 = recordOf(JSON.parse(readFileSync(join(fresh, REHEARSAL_RECORD_FILE), "utf8")), 5234);
    assert.equal(rec1.contracts.BiomapperGate.transaction, null, "the gate was created by another account: no transaction of this tool's to record");
    assert.ok(!other.sent.includes(rec1.contracts.GatedPoll.transaction.hash), "the record carries the other chain's transaction");
    const m1 = JSON.parse(readFileSync(join(fresh, MANIFEST), "utf8"));
    for (const h of other.sent) assert.ok(!JSON.stringify(m1).includes(h.slice(2)) && !JSON.stringify(rec1).includes(h.slice(2)), `the other chain's ${h} was recorded`);
    assert.ok(lines.some((l) => /P3 {2}BiomapperGate no transaction recorded: this chain confirms none/.test(l)));
    rmSync(fresh, { recursive: true, force: true });

    // 2. back to the chain before any of that; a run stops (the terminal closed) once the gate's transaction is mined
    assert.equal(await rpc.call("evm_revert", [snapshot]), true);
    assert.equal(await rpc.call("eth_getCode", [gate.address, "latest"]), "0x");
    const stop = new Error("the run stopped after the gate");
    await assert.rejects(deploy({ ...base, realMoney: true }, { env, log: (l) => { log(l); if (/^P3 {2}BiomapperGate ok /.test(l)) throw stop; } }), (e) => e === stop);
    const journal = JSON.parse(readFileSync(join(out, SENT_JOURNAL), "utf8")).sent;
    assert.deepEqual(journal.map((j) => [j.step, j.contract, j.rehearsal, j.chainId]), [["P3", "BiomapperGate", true, 5234]]);
    assert.ok(!existsSync(join(out, MANIFEST)));
    const resumed = await deploy({ ...base, realMoney: true }, { env, log });
    assert.deepEqual(resumed.sent, ["P1"], "the resume sent something other than the counter");
    const again = await deploy({ ...base, realMoney: true }, { env, log });
    assert.deepEqual(again.sent, []);
    const verified = await deploy({ ...base, verifyOnly: true }, { env: {}, log });
    assert.equal(verified.checks, resumed.checks);
    // the TEST gate: never sent by the tool
    const testAt = getContractAddress({ opcode: "CREATE2", from: SAFE_FACTORY, salt: artifacts.factory.salt, bytecode: C.TestGate.creation });
    assert.equal(await rpc.call("eth_getCode", [testAt, "latest"]), "0x");
    assert.equal(await rpc.call("eth_getCode", [C.TestGate.address, "latest"]), "0x");
    // what the tool wrote: the rehearsal's artifact file (never to be committed), with the gate's transaction from the
    // journal, confirmed by this chain, and the manifest
    const written = JSON.parse(readFileSync(join(out, REHEARSAL_RECORD_FILE), "utf8"));
    // with its record removed it is the committed file with its own record removed: the committed file may hold the
    // record of a real deployment, the rehearsal's file holds the rehearsal's
    assert.equal(serialize(unrecorded(written)), serialize(unrecorded(artifacts)));
    const rec = recordOf(written, 5234);
    assert.equal(rec.rehearsal, true);
    assert.equal(rec.contracts.BiomapperGate.transaction.hash, journal[0].hash, "the gate's transaction (in the journal) is not in the record");
    assert.ok(/^0x[0-9a-f]{64}$/.test(rec.contracts.GatedPoll.transaction.hash));
    const manifest = JSON.parse(readFileSync(join(out, MANIFEST), "utf8"));
    assert.equal(manifest.contracts.BiomapperGate.transaction.hash, journal[0].hash);
    assert.ok(manifest.contracts.BiomapperGate.transaction.gasUsed > 0);
    assert.ok(!("TestGate" in manifest.contracts));
    assert.equal(manifest.factory.address, SAFE_FACTORY);
    assert.match(manifest.contracts.BiomapperGate.badge, /^REHEARSAL/);
    assert.equal(manifest.contracts.BiomapperGate.runtimeCodeHash, route.contracts.BiomapperGate.runtimeCodeHash);
    assert.equal(manifest.contracts.GatedPoll.runtimeCodeHash, route.contracts.GatedPoll.runtimeCodeHash);
    // the two "wrote" lines, in the order the runbook shows them
    const wrote = lines.filter((l) => l.startsWith("wrote ")).slice(-2);
    assert.match(wrote[0], /poll-deployment\.json$/);
    assert.match(wrote[1], /poll-artifacts\.rehearsal\.json \(a REHEARSAL's: never commit it\)$/);
    // a vote counts through the gate; someone who is not biomapped is refused
    const poll = manifest.contracts.GatedPoll.address, bioGate = manifest.contracts.BiomapperGate.address;
    const read = async (to, abi, functionName, args = []) => decodeFunctionResult({ abi, functionName, data: await rpc.call("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]) });
    const scope = await read(bioGate, C.BiomapperGate.abi, "currentScope");
    const p = { author: pad(dan, { size: 32 }), gate: bioGate, scope, choices: 2, subject: keccak256(stringToHex("integration 5234")) };
    await waitFor(rpc, await rpc.call("eth_sendTransaction", [{ from: ann, to: poll, data: encodeFunctionData({ abi: C.GatedPoll.abi, functionName: "vote", args: [p, 1] }) }]));
    await assert.rejects(rpc.call("eth_call", [{ from: dan, to: poll, data: encodeFunctionData({ abi: C.GatedPoll.abi, functionName: "vote", args: [p, 0] }) }, "latest"]));
    const [, counts, total] = await read(poll, C.GatedPoll.abi, "tally", [p]);
    assert.deepEqual(counts.map(Number), [0, 1]);
    assert.equal(Number(total), 1);
    return { checks: verified.checks, estimates, mostLine, log: lines };
  } finally {
    child.kill("SIGKILL");
    rmSync(out, { recursive: true, force: true });
    rmSync(otherChainFolder, { recursive: true, force: true });
  }
}

/** tools/two-chains.mjs from start to stop: both chains up, each deployed as on its real chain, a vote on each. */
async function twoChains() {
  const t5port = await nextPort(), mport = await nextPort();
  const dir = mkdtempSync(join(tmpdir(), "efs-poll-two-"));
  const script = join(HERE, "tools", "two-chains.mjs");
  const ports = ["--testnet5-port", String(t5port), "--mainnet-port", String(mport), "--dir", dir];
  const voters = ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"];
  try {
    const r = spawnSync(process.execPath, [script, "start", ...ports, "--biomap", voters.join(","), "--lifetime", "600"], { encoding: "utf8", env: childEnv() });
    assert.equal(r.status, 0, `two-chains start: ${r.stderr}`);
    const summary = JSON.parse(readFileSync(join(dir, "chains.json"), "utf8"));
    const gas = {};
    for (const role of ["testnet5", "mainnet"]) {
      const c = summary.chains[role];
      const rpc = rpcClient(c.rpc, { timeoutMs: 5000 });
      assert.equal(Number(await rpc.call("eth_chainId")), c.chainId);
      assert.equal(role === "mainnet" ? c.TestGate === null : typeof c.TestGate === "string", true);
      // verify-only passes again on both, from the files the start wrote
      const v = await deploy({ rpc: c.rpc, chainId: String(c.chainId), out: join(dir, role), verifyOnly: true }, { env: {}, log: () => {} });
      assert.ok(v.checks >= 18);
      const read = async (to, abi, functionName, args = []) => decodeFunctionResult({ abi, functionName, data: await rpc.call("eth_call", [{ to, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]) });
      const scope = await read(c.BiomapperGate, C.BiomapperGate.abi, "currentScope");
      const p = { author: pad(voters[0], { size: 32 }), gate: c.BiomapperGate, scope, choices: 3, subject: keccak256(stringToHex(`two chains ${role}`)) };
      await waitFor(rpc, await rpc.call("eth_sendTransaction", [{ from: voters[1], to: c.GatedPoll, data: encodeFunctionData({ abi: C.GatedPoll.abi, functionName: "vote", args: [p, 2] }) }]));
      const [, counts, total] = await read(c.GatedPoll, C.GatedPoll.abi, "tally", [p]);
      assert.deepEqual([counts.map(Number), Number(total)], [[0, 0, 1], 1], `${role}: the vote did not count`);
      const m = JSON.parse(readFileSync(join(dir, role, MANIFEST), "utf8"));
      if (role === "mainnet") Object.assign(gas, { BiomapperGate: m.contracts.BiomapperGate.transaction.gasUsed, GatedPoll: m.contracts.GatedPoll.transaction.gasUsed });
    }
    // a copy of the 5234 run's folder (its journal, manifest and record), for the resume into another chain's folder
    const keep = mkdtempSync(join(tmpdir(), "efs-poll-other-5234-"));
    cpSync(join(dir, "mainnet"), keep, { recursive: true });
    return { gas, addresses: summary.chains, mainnetFolder: keep };
  } finally {
    const r = spawnSync(process.execPath, [script, "stop", ...ports], { encoding: "utf8", env: childEnv() });
    assert.equal(r.status, 0, `two-chains stop: ${r.stderr}`);
    for (const p of [t5port, mport]) await assert.rejects(fetch(`http://127.0.0.1:${p}`, { method: "POST", body: "{}", signal: AbortSignal.timeout(1000) }), `port ${p} still answers after stop`);
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  const humanode = await scenario("humanode-shaped", ["--hardfork", "shanghai", "--chain-id", "14853", "--base-fee", "715000000000000", "--gas-limit", "60000000"], { fixedBaseFee: true });
  const modern = await scenario("modern", [], {});
  const two = await twoChains();
  const mainnet = await mainnetScenario(two.mainnetFolder);
  assert.deepEqual(humanode.addresses, modern.addresses, "the addresses differ between the two chains");
  const extra = REAL_READ - humanode.standinRead;
  const row = (label, key, from) => `${label.padEnd(52)} ${String(humanode[from][key]).padStart(9)} ${hmnd(humanode[from][key]).padStart(9)}  ${String(modern[from][key]).padStart(9)}`;
  console.log(humanode.log.join("\n"));
  console.log(`\n${humanode.name}: ${humanode.client}, chain ${humanode.chainId}, hardfork ${humanode.hardfork}; ${modern.name}: ${modern.client}, chain ${modern.chainId}, hardfork ${modern.hardfork}`);
  console.log(`${"".padEnd(52)} ${"gas".padStart(9)} ${"HMND".padStart(9)}  ${`anvil ${modern.hardfork}`.padStart(9)}`);
  const rows = [
    ["deploy GatedPoll", "GatedPoll", "deploy"], ["deploy BiomapperGate", "BiomapperGate", "deploy"], ["deploy TestGate", "TestGate", "deploy"],
    ["vote, the first in the poll", "voteFirstInPoll", "gas"], ["vote, for a choice that has votes", "voteChoiceWithVotes", "gas"],
    ["vote, first for a choice in another count word", "voteFirstForAChoiceInAnotherWord", "gas"],
    ["change of vote, both choices in one count word", "changeWithinAWord", "gas"], ["change of vote, across count words", "changeAcrossWords", "gas"],
    ["retract", "retract", "gas"], ["vote again after a retract", "voteAgainAfterRetract", "gas"],
    ["TEST gate: allow an account", "testGateAllow", "gas"], ["vote through the TEST gate, first in the poll", "voteThroughTestGate", "gas"],
  ];
  for (const r of rows) console.log(row(...r));
  console.log(`\nthe stand-in's generationBiomapping costs ${humanode.standinRead} gas as a call of its own; the real BiomapperLog on Testnet 5, a proxy, ${REAL_READ}: a vote through the real gate costs about ${extra} gas more (${hmnd(extra)} HMND)`);
  console.log(`${humanode.checks} deploy checks passed on each chain; every refusal and the hijack behaved the same on both`);
  console.log(`\nHumanode mainnet (5234), rehearsed on a dressed anvil: refusals, a resume into another chain's folder, a resume after the gate, ${mainnet.checks} checks, a vote through the gate`);
  console.log(`the dry run prints: ${mainnet.mostLine}`);
  // the mainnet runbook quotes the line the tool prints and the number of checks it counts
  const mainnetRunbook = readFileSync(join(HERE, "..", "..", "docs", "HUMANODE-MAINNET-POLL-RUNBOOK.md"), "utf8");
  assert.ok(mainnetRunbook.includes(`poll-deploy: ${mainnet.mostLine}`), "the mainnet runbook does not quote the line the dry run prints");
  const counts = [...mainnetRunbook.matchAll(/verify: (\d+) checks passed/g)].map((m) => Number(m[1]));
  assert.ok(counts.length > 0 && counts.every((c) => c === mainnet.checks), `the mainnet runbook says ${counts.join(", ")} checks; the rehearsal counts ${mainnet.checks}`);
  console.log("deploy through the Safe singleton factory (two-chain rehearsal, one run):");
  for (const [k, g] of Object.entries(two.gas)) console.log(`  ${k.padEnd(14)} ${String(g).padStart(9)} gas ${hmnd(g).padStart(9)} HMND`);
  const own = Object.values(two.gas).reduce((a, g) => a + g, 0);
  console.log(`  ${"total".padEnd(14)} ${String(own).padStart(9)} gas ${hmnd(own).padStart(9)} HMND`);
  console.log("two chains: started, deployed, verified, a vote on each, stopped");
  const doc = {
    schema: "efs-poll-gas/1",
    what: "Measured gas of the Shanghai-compiled GatedPoll and gates on two local anvils (integrations/poll/tools/integration.mjs). HMND = gas × 715,000 gwei, Humanode's fixed base fee since late October 2026.",
    limits: "Both nodes are anvil: its EVM, not Humanode's Frontier runtime. The second node is anvil's default hardfork, before Glamsterdam's repricing of new storage (EIP-8037): these figures say nothing about a chain that has it. Only the Biomapper read was measured on Testnet 5 itself.",
    feeWeiPerGas: HUMANODE_FEE.toString(),
    nodes: [humanode, modern].map((s) => ({ name: s.name, client: s.client, chainId: s.chainId, hardfork: s.hardfork })),
    biomapperRead: { standin: humanode.standinRead, realTestnet5: REAL_READ, addToEveryVoteThroughTheRealGate: extra, note: "eth_estimateGas of generationBiomapping(account, generation) as a call of its own, 21,000 base included; the real BiomapperLog is a proxy" },
    mainnetSafeFactory: (() => {
      const rows = Object.entries(two.gas).map(([step, gas]) => { const estimate = mainnet.estimates[step]; const limit = Math.ceil((estimate * 125) / 100); assert.ok(MAINNET_NODE.estimates[step] * (100 + MAINNET_NODE.tolerancePercent) <= limit * 100, `${step}: the committed limit ${limit} does not cover Humanode's own estimate plus the stop rule's tolerance`); return { step, gas, estimate, estimateOnHumanode: MAINNET_NODE.estimates[step], limit, hmnd: hmnd(gas), mostHmnd: hmnd(limit) }; });
      const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
      return {
        what: "Humanode mainnet (5234): the gate and the counter through the Safe singleton factory, the same proxy as Arachnid's at its own address. Measured on an anvil dressed as 5234 (tools/two-chains.mjs).",
        limitRule: "limit = the node's estimate on the rehearsal × 1.25, rounded up. deploy.mjs sends each step on Humanode mainnet with exactly this gas limit, and refuses (GAS_ABOVE_LIMIT) when the node it talks to estimates more.",
        fee: { wei: HUMANODE_FEE.toString(), hmndPerGas: "0.000715" },
        realNode: { what: "estimateOnHumanode: eth_estimateGas on Humanode mainnet's own node (a keyless dry run of deploy.mjs; nothing was sent). It estimates above anvil. The runbook's stop rule: an estimate more than tolerancePercent off these stops the run.", block: MAINNET_NODE.block, on: MAINNET_NODE.on, tolerancePercent: MAINNET_NODE.tolerancePercent },
        rows,
        total: { gas: sum("gas"), hmnd: hmnd(sum("gas")), estimateOnHumanode: sum("estimateOnHumanode"), estimateOnHumanodeHmnd: hmnd(sum("estimateOnHumanode")), limit: sum("limit"), mostHmnd: hmnd(sum("limit")) },
      };
    })(),
    rows: rows.map(([label, key, from]) => ({ step: label, gas: humanode[from][key], hmnd: hmnd(humanode[from][key]), gasOnAnvilDefaultHardfork: modern[from][key], ...(from === "gas" && !key.includes("TestGate") && !key.includes("testGate") && key !== "retract" ? { gasThroughTheRealGate: humanode[from][key] + extra, hmndThroughTheRealGate: hmnd(humanode[from][key] + extra) } : {}) })),
  };
  if (process.argv.includes("--write")) { writeFileSync(join(HERE, "gas.json"), JSON.stringify(doc, null, 2) + "\n"); console.log("wrote integrations/poll/gas.json"); }
  console.log("integration: ok");
} finally { stopAll(); }
