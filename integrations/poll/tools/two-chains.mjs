#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Two local chains side by side, for tools and node tests (the SDK's node tests, this module's own): one dressed as
// Humanode Testnet 5 (14853), where EFS lives, and one dressed as Humanode mainnet (5234), where the demo's votes are
// counted. Both are anvil with
// Shanghai rules, 60M-gas blocks and a base fee that starts at 715,000 gwei. Each gets the Biomapper stand-in at its
// own chain's addresses, and (unless --no-poll) the poll contracts, deployed by deploy.mjs exactly as on the real
// chains: through Arachnid's proxy on 14853 (three contracts, the TEST gate among them), and on 5234 through the Safe
// singleton factory (two contracts, no TEST gate). As on the real 5234, the dressed chain has the proxy's runtime at
// the Safe factory's address and nothing at Arachnid's.
// The chains keep running after this command returns, until `stop`, or until --lifetime runs out.
// A local chain dressed as 5234 is for tools and node tests only, never for a browser app that can reach a real
// wallet: a wallet asked for chain 5234 switches to the real Humanode mainnet and sends there for real HMND.
// `start` prints that sentence first (NOT_FOR_BROWSERS). A browser rehearsal uses a chain id no real network has.
//
//   node integrations/poll/tools/two-chains.mjs start --testnet5-port 8751 --mainnet-port 8752 [--biomap 0xA,0xB] [--no-poll] [--lifetime S] [--dir DIR]
//   node integrations/poll/tools/two-chains.mjs stop  --testnet5-port 8751 --mainnet-port 8752 [--dir DIR]
//
// `start` prints the RPC URLs and the addresses, and writes them to DIR/chains.json. Signs only with the repository's
// public fixture key (anvil's first account), on the two chains it started on 127.0.0.1. `stop` stops only the two
// anvils this command started (it checks each process's own command line first) and nothing else.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FACTORY_RUNTIME, FIXTURE_KEY } from "../../../tools/deploy-plan.mjs";
import { childEnv } from "../../../tools/efs-deploy.mjs";
import { MANIFEST, REHEARSAL_RECORD_FILE, deploy, rpcClient } from "../deploy.mjs";
import { SAFE_FACTORY } from "./build-artifacts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STANDIN = join(HERE, "..", "..", "biomapper", "standin", "standin.mjs");
const HUMANODE = ["--hardfork", "shanghai", "--base-fee", "715000000000000", "--gas-limit", "60000000"];
/** The two chains: what each is dressed as, its anvil arguments, and the stand-in's --chain. */
export const CHAINS = {
  testnet5: { chainId: 14853, name: "Humanode Testnet 5", anvil: [...HUMANODE, "--chain-id", "14853"], standin: [] },
  // the real 5234 has no proxy at Arachnid's address and has the Safe singleton factory: so does this one
  mainnet: { chainId: 5234, name: "Humanode mainnet", anvil: [...HUMANODE, "--chain-id", "5234", "--disable-default-create2-deployer"], standin: ["--chain", "5234"], safeFactory: true },
};

/** A local anvil dressed as 5234 gets the proxy's runtime at the Safe singleton factory's address (anvil_setCode: a
 *  dev-node method, refused by any real node), as the real chain has it. */
export async function installSafeFactory(rpc) {
  await rpc.call("anvil_setCode", [SAFE_FACTORY, FACTORY_RUNTIME()]);
  if ((await rpc.call("eth_getCode", [SAFE_FACTORY, "latest"])) !== FACTORY_RUNTIME()) fail(`the proxy's runtime is not at ${SAFE_FACTORY} after anvil_setCode`);
}
const DEFAULT_LIFETIME = 4 * 3600;
/** The rule for the chain dressed as 5234 (the PM's, 2026-12-09, from the client review). Printed by `start`, written
 *  into chains.json, and quoted by both READMEs (test/docs.test.mjs). */
export const NOT_FOR_BROWSERS = "A local chain dressed as 5234 is for tools and node tests only, never for a browser app that can reach a real wallet: a wallet asked for chain 5234 switches to the real Humanode mainnet and sends there for real HMND.";

const fail = (message) => { const e = new Error(message); e.twoChains = true; throw e; };
const say = (line) => console.log(`two-chains: ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!["start", "stop"].includes(command)) fail("the first word is start or stop");
  const o = { command, poll: true, lifetime: DEFAULT_LIFETIME, biomap: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => { const v = rest[++i]; if (v === undefined || v.startsWith("--")) fail(`${a} needs a value`); return v; };
    if (a === "--testnet5-port") o.testnet5 = port(value(), a);
    else if (a === "--mainnet-port") o.mainnet = port(value(), a);
    else if (a === "--biomap") o.biomap = value().split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--no-poll") o.poll = false;
    else if (a === "--lifetime") { o.lifetime = Number(value()); if (!Number.isSafeInteger(o.lifetime) || o.lifetime < 10) fail("--lifetime is a number of seconds, at least 10"); }
    else if (a === "--dir") o.dir = value();
    else fail(`unknown option ${a}`);
  }
  if (o.testnet5 === undefined || o.mainnet === undefined) fail("--testnet5-port and --mainnet-port are required");
  if (o.testnet5 === o.mainnet) fail("the two ports must differ");
  for (const b of o.biomap) if (!/^0x[0-9a-fA-F]{40}$/.test(b)) fail(`--biomap: ${b} is not an address`);
  o.dir ??= join(tmpdir(), "efs-poll-two-chains", `${o.testnet5}-${o.mainnet}`);
  return o;
}
function port(v, flag) { const p = Number(v); if (!Number.isSafeInteger(p) || p < 1024 || p > 65535) fail(`${flag} must be a port from 1024 to 65535`); return p; }

/** Something answers on the port: refused, whatever it is (it is not ours to replace). */
async function portTaken(p) {
  try { await fetch(`http://127.0.0.1:${p}`, { method: "POST", body: "{}", signal: AbortSignal.timeout(1000) }); return true; } catch (e) { return e.cause?.code !== "ECONNREFUSED"; }
}
/** The command line of a running process, or null when there is none. */
function commandOf(pid) {
  const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
const ours = (entry) => { const cmd = commandOf(entry.pid); return cmd !== null && /(^|\/)anvil\b/.test(cmd) && cmd.includes(`--port ${entry.port}`); };

async function stopEntries(entries) {
  for (const e of entries) {
    if (!ours(e)) { say(`${e.role}: no anvil of ours on port ${e.port} (process ${e.pid} is gone or is something else): left alone`); continue; }
    process.kill(e.pid, "SIGTERM");
    for (let i = 0; i < 50 && ours(e); i++) await sleep(100);
    if (ours(e)) process.kill(e.pid, "SIGKILL");
    say(`${e.role}: stopped the anvil on port ${e.port} (process ${e.pid})`);
  }
}

export async function stop(o) {
  const statePath = join(o.dir, "state.json");
  if (!existsSync(statePath)) { say(`nothing to stop: no ${statePath}`); return; }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  await stopEntries(state.anvils.filter((e) => e.port === o.testnet5 || e.port === o.mainnet));
  rmSync(statePath);
}

export async function start(o) {
  say(NOT_FOR_BROWSERS);
  mkdirSync(o.dir, { recursive: true });
  const statePath = join(o.dir, "state.json");
  if (existsSync(statePath)) fail(`${statePath} exists: these ports were started before. Run stop with the same ports first.`);
  for (const [role, p] of [["testnet5", o.testnet5], ["mainnet", o.mainnet]]) if (await portTaken(p)) fail(`port ${p} (${role}) is in use. Nothing was started.`);
  const state = { schema: "efs-poll-two-chains/1", anvils: [] };
  try {
    const chains = {};
    for (const role of ["testnet5", "mainnet"]) {
      const c = CHAINS[role], p = o[role];
      const logFile = join(o.dir, `anvil-${role}.log`);
      // under a watchdog: the anvil ends by itself after --lifetime seconds, even if stop is never run
      const child = spawn("perl", ["-e", "alarm shift @ARGV; exec @ARGV or die", String(o.lifetime), "anvil", "--host", "127.0.0.1", "--port", String(p), ...c.anvil], { detached: true, stdio: ["ignore", openSync(logFile, "a"), openSync(logFile, "a")], env: childEnv() });
      child.unref();
      state.anvils.push({ role, port: p, pid: child.pid, chainId: c.chainId, startedAt: new Date().toISOString(), lifetime: o.lifetime });
      writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n");
      const url = `http://127.0.0.1:${p}`;
      const rpc = rpcClient(url, { timeoutMs: 5000 });
      let up = false;
      for (let i = 0; i < 100 && !up; i++) { try { up = Number(await rpc.call("eth_chainId")) === c.chainId; } catch { await sleep(100); } }
      if (!up) fail(`${role}: anvil did not answer on port ${p} as chain ${c.chainId} (its log: ${logFile})`);
      if (c.safeFactory) await installSafeFactory(rpc);
      say(`${role}: anvil on ${url}, chain ${c.chainId}, dressed as ${c.name}`);
      for (const args of [[], ...(o.biomap.length ? [["--biomap", o.biomap.join(",")]] : [])]) {
        const r = spawnSync(process.execPath, [STANDIN, "--rpc", url, ...c.standin, ...args], { encoding: "utf8", env: childEnv() });
        if (r.status !== 0) fail(`${role}: the Biomapper stand-in failed: ${r.stderr.trim()}`);
      }
      chains[role] = { chainId: c.chainId, rpc: url, dressedAs: c.name, rehearsal: true };
    }
    if (o.poll) {
      const env = { EFS_DEPLOY_KEY: FIXTURE_KEY };
      const quiet = () => {};
      // Testnet 5: through Arachnid's proxy, three contracts, as in docs/HUMANODE-TESTNET5-RUNBOOK.md section 8
      const t5out = join(o.dir, "testnet5");
      await deploy({ rpc: chains.testnet5.rpc, chainId: "14853", out: t5out, fixedBaseFee: true }, { env, log: quiet });
      await deploy({ rpc: chains.testnet5.rpc, chainId: "14853", out: t5out, verifyOnly: true }, { env: {}, log: quiet });
      const t5 = JSON.parse(readFileSync(join(t5out, MANIFEST), "utf8"));
      Object.assign(chains.testnet5, { factory: t5.factory.address, GatedPoll: t5.contracts.GatedPoll.address, BiomapperGate: t5.contracts.BiomapperGate.address, TestGate: t5.contracts.TestGate.address, biomapperLog: t5.contracts.BiomapperGate.biomapperLog });
      // mainnet: the owner's commands, as a rehearsal: the dry run, then the send with every flag
      const mout = join(o.dir, "mainnet");
      const base = { rpc: chains.mainnet.rpc, chainId: "5234", out: mout, fixedBaseFee: "715000000000000" };
      await deploy({ ...base, dryRun: true }, { env, log: quiet });
      await deploy({ ...base, realMoney: true, live: true }, { env, log: quiet });
      await deploy({ rpc: chains.mainnet.rpc, chainId: "5234", out: mout, verifyOnly: true }, { env: {}, log: quiet });
      const m = JSON.parse(readFileSync(join(mout, MANIFEST), "utf8"));
      Object.assign(chains.mainnet, { factory: m.factory.address, GatedPoll: m.contracts.GatedPoll.address, BiomapperGate: m.contracts.BiomapperGate.address, TestGate: null, biomapperLog: m.contracts.BiomapperGate.biomapperLog, artifacts: join(mout, REHEARSAL_RECORD_FILE) });
    }
    const summary = { schema: "efs-poll-two-chains/1", what: "Two local rehearsal chains (anvil). Nothing here is a real network: a reader must give no verified-humans badge on them (the node answers as anvil).", notForBrowsers: NOT_FOR_BROWSERS, biomapped: o.biomap, chains };
    writeFileSync(join(o.dir, "chains.json"), JSON.stringify(summary, null, 2) + "\n");
    for (const [role, c] of Object.entries(chains)) say(`${role}: ${c.rpc} chain ${c.chainId}${c.GatedPoll ? `, GatedPoll ${c.GatedPoll}, BiomapperGate ${c.BiomapperGate}${c.TestGate ? `, TestGate ${c.TestGate}` : ", no TEST gate"}, factory ${c.factory}` : ""}`);
    say(`wrote ${join(o.dir, "chains.json")}; the anvils stop by themselves after ${o.lifetime} s, or with: node integrations/poll/tools/two-chains.mjs stop --testnet5-port ${o.testnet5} --mainnet-port ${o.mainnet}${o.dir.startsWith(tmpdir()) ? "" : ` --dir ${o.dir}`}`);
    return summary;
  } catch (e) {
    await stopEntries(state.anvils);
    rmSync(statePath, { force: true });
    throw e;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.command === "start") await start(o); else await stop(o);
  } catch (e) {
    console.error(`two-chains: ${e.twoChains ? "" : "FAILURE: "}${e.message}`);
    process.exit(1);
  }
}
