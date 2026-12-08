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
// anvil's own unlocked accounts. Nothing here can reach a network: both nodes are started here, on 127.0.0.1.
//   node integrations/poll/tools/integration.mjs [--write]      --write: replace integrations/poll/gas.json
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFunctionResult, encodeFunctionData, formatEther, keccak256, pad, stringToHex } from "viem";
import { FIXTURE_KEY } from "../../../tools/deploy-plan.mjs";
import { childEnv } from "../../../tools/efs-deploy.mjs";
import { MANIFEST, deploy, rpcClient } from "../deploy.mjs";
import { pollId } from "./build-artifacts.mjs";

const HERE = join(dirname(fileURLToPath(import.meta.url)), "..");
const STANDIN = join(HERE, "..", "biomapper", "standin", "standin.mjs");
const artifacts = JSON.parse(readFileSync(join(HERE, "artifacts", "poll-artifacts.json"), "utf8"));
const C = artifacts.contracts;
const HUMANODE_FEE = 715_000n * 10n ** 9n;
const REAL_READ = 32_265; // eth_estimateGas of generationBiomapping on Testnet 5 itself (research/probe-2026-12-08.log)
const children = [];
const stopAll = () => { for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } } };
for (const s of ["SIGINT", "SIGTERM", "SIGALRM", "SIGHUP"]) process.on(s, () => { stopAll(); process.exit(1); });

const freePort = () => new Promise((res, rej) => { const s = createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); }); });
async function startAnvil(args) {
  const port = await freePort();
  const child = spawn("anvil", ["--host", "127.0.0.1", "--port", String(port), "--silent", ...args], { stdio: "ignore", env: childEnv() });
  children.push(child);
  const url = `http://127.0.0.1:${port}`;
  const rpc = rpcClient(url, { timeoutMs: 5000 });
  for (let i = 0; i < 100; i++) {
    try { await rpc.call("eth_chainId"); return { url, rpc, child }; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error("anvil did not start");
}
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
try {
  const humanode = await scenario("humanode-shaped", ["--hardfork", "shanghai", "--chain-id", "14853", "--base-fee", "715000000000000", "--gas-limit", "60000000"], { fixedBaseFee: true });
  const modern = await scenario("modern", [], {});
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
  const doc = {
    schema: "efs-poll-gas/1",
    what: "Measured gas of the Shanghai-compiled GatedPoll and gates on two local anvils (integrations/poll/tools/integration.mjs). HMND = gas × 715,000 gwei, Humanode's fixed base fee since late October 2026.",
    limits: "Both nodes are anvil: its EVM, not Humanode's Frontier runtime. The second node is anvil's default hardfork, before Glamsterdam's repricing of new storage (EIP-8037): these figures say nothing about a chain that has it. Only the Biomapper read was measured on Testnet 5 itself.",
    feeWeiPerGas: HUMANODE_FEE.toString(),
    nodes: [humanode, modern].map((s) => ({ name: s.name, client: s.client, chainId: s.chainId, hardfork: s.hardfork })),
    biomapperRead: { standin: humanode.standinRead, realTestnet5: REAL_READ, addToEveryVoteThroughTheRealGate: extra, note: "eth_estimateGas of generationBiomapping(account, generation) as a call of its own, 21,000 base included; the real BiomapperLog is a proxy" },
    rows: rows.map(([label, key, from]) => ({ step: label, gas: humanode[from][key], hmnd: hmnd(humanode[from][key]), gasOnAnvilDefaultHardfork: modern[from][key], ...(from === "gas" && !key.includes("TestGate") && !key.includes("testGate") && key !== "retract" ? { gasThroughTheRealGate: humanode[from][key] + extra, hmndThroughTheRealGate: hmnd(humanode[from][key] + extra) } : {}) })),
  };
  if (process.argv.includes("--write")) { writeFileSync(join(HERE, "gas.json"), JSON.stringify(doc, null, 2) + "\n"); console.log("wrote integrations/poll/gas.json"); }
  console.log("integration: ok");
} finally { stopAll(); }
