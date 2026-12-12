#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Deploys GatedPoll and its two gates (the Biomapper gate and the TEST gate) through Arachnid's CREATE2 proxy, then
// checks what is on the chain. Three small transactions, outside the EFS release. On a chain where Arachnid's proxy
// cannot exist (Humanode mainnet, 5234: artifacts safeFactory) the contracts go through the Safe singleton factory, the
// same proxy at its own address: two transactions, the Biomapper gate then the counter, never the TEST gate, and a
// sending run needs --i-understand-this-spends-real-money as well. Same habits as tools/efs-deploy.mjs:
//   - the key comes from --key-file or EFS_DEPLOY_KEY, never from the command line, and is never printed;
//   - --dry-run reads the chain, estimates, shows the cost and sends nothing;
//   - a network needs --i-understand-this-is-a-live-network; without it only a local anvil or Hardhat node is written to;
//   - the cost and the balance are shown before anything is sent;
//   - what is already deployed is skipped, so the same command can be run again after any stop;
//   - every address and code hash is checked on the chain before poll-deployment.json is written;
//   - on a chain whose coin is real money the most a run can spend is fixed before it sends: the fee you state
//     (--fixed-base-fee WEI) times the committed gas limit of each step (gas.json), and printed;
//   - every transaction is written to poll-sent.json in --out before the node is asked, and a transaction is
//     recorded in a written file only when this chain confirms it;
//   - the node guard of tools/efs-deploy.mjs (docs/design/node-guard.md): one JSON-RPC client (efs-fixture's), every
//     read at the head behind eth_blockNumber and not believed while that head is below the highest block this run
//     holds a receipt from (NODE_BEHIND); "no code there" is believed only beside the factory's pinned code in the same
//     batch, and that read is also the check, just before each transaction is signed, that the address it calls holds
//     the factory (TARGET_CODE);
//   - a step is done only when its block is final by the chain profile's `finality` rule (a rehearsal: chains/local.json's,
//     depth 0); until then poll-sent.json holds it as mined, and a later run checks it before going on (NOT_FINAL,
//     NO_FINALITY_TAG, DROPPED_BY_REORG; --finality-wait SECONDS bounds one wait). A chain whose rule is undecided takes
//     no run that would send, refused before any key is read;
//   - poll-deployment.json is written only over final state: one wait for the last receipt's block, every receipt read
//     again beside its block's hash, and the checks made at one block behind the factory's code (pinGuard).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { concat, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, formatEther, getAddress, getContractAddress, keccak256, pad } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { LIVE_FLAG, finalityRefusal, isDevNode, isLoopback, isPublicDevAccount, keyFileCommittable, readAgain, ruleWords, shownRpc, untilBlockFinal, untilFinal, waitWordsOf, waits } from "../../tools/efs-deploy.mjs";
import { FixtureError, GUARD_RETRIES, headGuard, pinGuard, rpcClient } from "../../tools/efs-fixture.mjs";
import { FACTORIES } from "../../tools/deploy-plan.mjs";
import { loadChain, loadChains } from "../../tools/chains.mjs";
import { PROXY_RUNTIME_CODEHASH, SAFE_FACTORY, SALT, create2, create2At, fillImmutables, recordDeployment, recordOf, serialize, unrecorded } from "./tools/build-artifacts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ARTIFACTS = join(HERE, "artifacts", "poll-artifacts.json");
export const MANIFEST = "poll-deployment.json";
/** The networks this tool sends to, from the chain profiles (chains/<name>.json): every real network whose profile has a
 *  `modules.biomapper` block naming its BiomapperLog and that proxy's runtime code hash, and for which
 *  artifacts/poll-artifacts.json has a Biomapper gate built (BiomapperGate.byChain). Any other chain is refused before
 *  anything is fetched. */
const COMMITTED = JSON.parse(readFileSync(ARTIFACTS, "utf8"));
const GATES = COMMITTED.contracts.BiomapperGate.byChain;
/** The chains whose contracts go through the Safe singleton factory (artifacts safeFactory). */
export const SAFE_ROUTE = COMMITTED.safeFactory?.byChain ?? {};
/** The chains whose coin is real money, fixed here and not read from any file: sending there needs REAL_MONEY_FLAG,
 *  a stated fee and committed gas limits, on a rehearsal too. The artifact file must agree (checkRealMoneyRoute). */
export const REAL_MONEY = Object.freeze({ 5234: "Humanode mainnet" });
/** The gas limit of each step on a real-money chain: committed numbers (gas.json, measured on a rehearsal of that
 *  chain: the node's estimate × 1.25, rounded up), never the estimate of the node the run talks to. */
const GAS = JSON.parse(readFileSync(join(HERE, "gas.json"), "utf8"));
export const COMMITTED_LIMITS = Object.freeze({ 5234: Object.fromEntries((GAS.mainnetSafeFactory?.rows ?? []).map((r) => [r.step, BigInt(r.limit)])) });
/** In --out: every transaction the node took, written before its receipt is awaited. */
export const SENT_JOURNAL = "poll-sent.json";
export const REAL_MONEY_FLAG = "i-understand-this-spends-real-money";
/** Written to --out on a Safe-factory chain after the checks pass: the artifact file with this deployment's
 *  transactions recorded (the one to commit), or, from a rehearsal, the same under a name never to be committed. */
export const RECORD_FILE = "poll-artifacts.json";
/** A real-money chain must have a Safe route marked as real money in the artifact file, and the file must mark no
 *  other chain so. Pure. */
export function checkRealMoneyRoute(artifacts) {
  const byChain = artifacts?.safeFactory?.byChain ?? {};
  for (const [id, name] of Object.entries(REAL_MONEY)) if (byChain[id]?.realMoney !== true) fail("BAD_ARTIFACTS", `chain ${id} (${name}) is a real-money chain, and ${ARTIFACTS} has no Safe-factory route for it marked as real money. Nothing was sent.`);
  for (const [id, e] of Object.entries(byChain)) if (e.realMoney === true && !REAL_MONEY[id]) fail("BAD_ARTIFACTS", `${ARTIFACTS} marks chain ${id} as real money; this tool does not. Nothing was sent.`);
}
export const REHEARSAL_RECORD_FILE = "poll-artifacts.rehearsal.json";
export const NETWORKS = Object.fromEntries(loadChains()
  .filter((c) => c.realNetwork && c.modules?.biomapper?.log && c.modules.biomapper.logRuntimeHash && GATES[c.chainId])
  .map((c) => [c.chainId, { name: c.name, unit: c.coin.symbol, profile: `chains/${c.shortName}.json`, biomapperLog: getAddress(c.modules.biomapper.log), biomapperLogRuntimeCodeHash: c.modules.biomapper.logRuntimeHash, finality: c.finality, finalityNote: c.notes?.finality ?? null }]));
/** A rehearsal's BiomapperLog: chains/local.json's (the stand-in installs Humanode's mock at Testnet 5's address). */
const LOCAL = loadChain("local");
const REHEARSAL_LOG = getAddress(LOCAL.modules.biomapper.log);
export const EXIT = { OK: 0, FAILURE: 1, USAGE: 2 };
const DEFAULTS = { gasMargin: 1.25, feeMultiplier: 2, receiptTimeout: 180, finalityWait: 600 };
/** Every method this tool asks a node; the client refuses any other (a run that sends adds eth_sendRawTransaction). */
export const READ_METHODS = Object.freeze(["eth_chainId", "web3_clientVersion", "eth_blockNumber", "eth_getBlockByNumber", "eth_getCode", "eth_call", "eth_getTransactionCount", "eth_gasPrice", "eth_estimateGas", "eth_getBalance", "eth_getTransactionReceipt", "eth_getTransactionByHash"]);
/** How many receipts one read-again batch carries before the manifest. */
const READ_AGAIN = 40;
/** When a mined step is done on this run's chain: a rehearsal (a loopback anvil or Hardhat node) is a local chain,
 *  whatever chain id it is dressed as, and runs by chains/local.json's rule; a network by its profile's. */
export function finalityOf({ rehearsal, chainId, finalityWait = null }) {
  const fin = rehearsal
    ? { ...LOCAL.finality, source: "chains/local.json (a rehearsal is a local chain)", reason: LOCAL.notes?.finality ?? "" }
    : { ...NETWORKS[chainId].finality, source: NETWORKS[chainId].profile, reason: NETWORKS[chainId].finalityNote ?? "" };
  fin.waitMs = Math.round(1000 * (finalityWait ?? fin.waitSeconds ?? DEFAULTS.finalityWait));
  return fin;
}

export class PollDeployError extends Error {
  constructor(code, message, exitCode = EXIT.FAILURE) { super(message); this.code = code; this.exitCode = exitCode; }
}
const fail = (code, message, exitCode = EXIT.FAILURE, details = undefined) => {
  const error = new PollDeployError(code, message, exitCode);
  error.details = details;
  throw error;
};
/** A key is 64 hex digits. A usage message repeats what was typed, so any run of 64 or more hex digits in one is
 *  replaced: a key pasted into the wrong option is never printed back. (Messages about the chain keep their hashes.) */
export const unshown = (text) => String(text).replace(/(0x)?[0-9a-fA-F]{64,}/g, "(64 hex digits, not shown)");
const usage = (code, message) => fail(code, unshown(message), EXIT.USAGE);
const KEY_SHAPED = /^(0x)?[0-9a-fA-F]{64}$/;
const n = (x) => BigInt(x).toLocaleString("en-US");
const gwei = (wei) => { const [i, f] = formatEther(BigInt(wei) * 10n ** 9n).split("."); return `${BigInt(i).toLocaleString("en-US")}${f && f !== "0" ? `.${f}` : ""} gwei`; };
const hex = (x) => `0x${BigInt(x).toString(16)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the node -------------------------------------------------------------------------------------------------------

/** The JSON-RPC client is tools/efs-fixture.mjs's, the one tools/efs-deploy.mjs sends with: it carries the node guard
 *  (`setGuard`), batches, and an allow-list of methods. Exported again here for the tools that import it from this file. */
export { rpcClient };

// ---- options and the key ----------------------------------------------------------------------------------------------

const VALUES = ["rpc", "chain-id", "key-file", "owner", "out", "priority-fee", "gas-margin", "fee-multiplier", "receipt-timeout", "finality-wait", "biomapper-log"];
const FLAGS = ["dry-run", "verify-only", LIVE_FLAG, REAL_MONEY_FLAG, "help"];
const OPTIONAL = ["fixed-base-fee"];
export const USAGE = `usage: node integrations/poll/deploy.mjs --chain-id N --out DIR --key-file PATH [options]

  --rpc URL               the node (or the EFS_DEPLOY_RPC variable)
  --chain-id N            the chain the node must answer with
  --key-file PATH         the signing key, 64 hex digits, mode 600 (or the EFS_DEPLOY_KEY variable); never on the command line
  --out DIR               where ${MANIFEST} is written after the checks pass
  --dry-run               read the chain, estimate, show the cost; send nothing
  --owner 0x…             with --dry-run: the sending address, when no key is given
  --${LIVE_FLAG}
                          required to send to anything but a local anvil or Hardhat node
  --fixed-base-fee [WEI]  the chain's base fee is a constant (Humanode): no tip; WEI is the fee you believe it has.
                          On a real-money chain WEI is required: it is the highest fee the run pays, and a chain
                          reporting more is refused
  --priority-fee WEI      the tip, on a chain whose base fee moves
  --gas-margin X          gas limit = estimate × X (default ${DEFAULTS.gasMargin})
  --fee-multiplier X      max fee = base fee × X + tip, on a chain whose base fee moves (default ${DEFAULTS.feeMultiplier})
  --receipt-timeout S     how long to wait for each transaction (default ${DEFAULTS.receiptTimeout})
  --finality-wait S       how long one wait for a final block may last before the run stops with NOT_FINAL
                          (default: the chain profile's waitSeconds, else ${DEFAULTS.finalityWait})
  --biomapper-log 0x…     on a local rehearsal only: a BiomapperLog other than Humanode Testnet 5's address
  --verify-only           send nothing: check what is on the chain and write ${MANIFEST}
  --${REAL_MONEY_FLAG}
                          required as well to send on a chain whose coin is real money (${Object.entries(REAL_MONEY).map(([id, name]) => `${name}, ${id}`).join("; ")}), rehearsals included

Networks this tool sends to: ${Object.entries(NETWORKS).map(([id, c]) => `${c.name} (${id})`).join(", ")}.`;

export function parseCli(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) usage("USAGE", `unexpected argument ${KEY_SHAPED.test(a) ? "(64 hex digits, not shown: a key is never given on the command line)" : JSON.stringify(a)}`);
    const k = a.slice(2);
    const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (k === LIVE_FLAG) o.live = true;
    else if (k === REAL_MONEY_FLAG) o.realMoney = true;
    else if (FLAGS.includes(k)) o[camel] = true;
    else if (OPTIONAL.includes(k)) {
      o[camel] = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      if (o[camel] !== true && KEY_SHAPED.test(o[camel].trim())) usage("BAD_OPTION", `--${k} was given 64 hex digits (not shown). That looks like a key: a key is never given on the command line. Nothing was read or sent.`);
    }
    else if (VALUES.includes(k)) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) usage("USAGE", `--${k} needs a value`);
      o[camel] = argv[++i];
      // no option of this tool takes 64 hex digits: that is a key in the wrong place
      if (KEY_SHAPED.test(o[camel].trim())) usage("BAD_OPTION", `--${k} was given 64 hex digits (not shown). That looks like a key: a key is never given on the command line, it goes in the file --key-file names. Nothing was read or sent. If it was a key, it is now in your shell history: clear it.`);
    } else usage("USAGE", `unknown option --${k}`);
  }
  return o;
}

/** The signing key: 64 hex digits from --key-file (mode 600, not a file git could commit) or EFS_DEPLOY_KEY. The
 *  same rules as tools/efs-deploy.mjs. No message contains it. */
function readKey({ keyFile, env }) {
  const fromEnv = env.EFS_DEPLOY_KEY;
  if (keyFile && fromEnv) usage("BAD_KEY", "give the key one way: --key-file or EFS_DEPLOY_KEY, not both");
  if (!keyFile && !fromEnv) return null;
  let text = fromEnv;
  if (keyFile) {
    const path = resolve(keyFile);
    let st;
    try { st = statSync(path); } catch (e) { usage("BAD_KEY", `--key-file ${path}: ${e.code ?? "unreadable"}`); }
    if (!st.isFile()) usage("BAD_KEY", `--key-file ${path} is not a file`);
    if (st.mode & 0o077) usage("BAD_KEY", `--key-file ${path} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
    if (keyFileCommittable(path)) usage("BAD_KEY", `--key-file ${path} is inside this repository and git does not ignore it, so it could be committed. Move it out (the documented place is ~/.config/efs/deploy.key, mode 600). Nothing was read from it and nothing was sent.`);
    text = readFileSync(path, "utf8");
  }
  const key = text.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(key)) usage("BAD_KEY", `the signing key (${keyFile ? "--key-file" : "EFS_DEPLOY_KEY"}) is not 64 hex digits`);
  return `0x${key.toLowerCase()}`;
}

function checkOptions(raw, env) {
  const o = { ...raw, rpc: raw.rpc ?? env.EFS_DEPLOY_RPC };
  if (!o.rpc) usage("USAGE", "--rpc (or the EFS_DEPLOY_RPC variable) is required");
  if (o.chainId === undefined) usage("USAGE", "--chain-id is required");
  let url;
  try { url = new URL(o.rpc); } catch { usage("BAD_OPTION", "--rpc is not a URL"); }
  if (!["http:", "https:"].includes(url.protocol)) usage("BAD_OPTION", `--rpc must be http or https (got ${url.protocol})`);
  if (url.username || url.password) usage("BAD_OPTION", "--rpc carries credentials (user:password@ before the host, not shown): give the endpoint without them. Nothing was fetched or sent.");
  const chainId = Number(o.chainId);
  if (!Number.isSafeInteger(chainId) || chainId < 1) usage("BAD_OPTION", `--chain-id must be a positive integer (got ${JSON.stringify(o.chainId)})`);
  const sends = !o.dryRun && !o.verifyOnly;
  if (o.dryRun && o.verifyOnly) usage("BAD_OPTION", "--dry-run and --verify-only are two different runs: give one");
  if (!o.dryRun && !o.out) usage("USAGE", "--out is required");
  const loopbackHost = isLoopback(o.rpc);
  // off loopback, the chain must be one this tool knows, and sending needs the long flag: both before anything is fetched
  if (!loopbackHost && !NETWORKS[chainId]) usage("BAD_OPTION", `--chain-id ${chainId} is refused on ${shownRpc(o.rpc)}: this tool sends to a network only on ${Object.entries(NETWORKS).map(([id, c]) => `${c.name} (${id})`).join(", ")}. Nothing was fetched or sent.`);
  if (!loopbackHost && sends && !o.live) fail("LIVE_NETWORK", `${shownRpc(o.rpc)} is not a loopback address: this would send transactions to a network. Nothing was fetched or sent. Run with --dry-run first; to send for real, pass --${LIVE_FLAG}.`, EXIT.USAGE);
  // a chain whose coin is real money: one more flag, on a rehearsal too, so that the rehearsed command is the real one
  if (REAL_MONEY[chainId] && sends && !o.realMoney) fail("REAL_MONEY", `chain ${chainId} is ${REAL_MONEY[chainId]}: what this sends is paid in real money. Nothing was fetched or sent. Run with --dry-run first and read the cost; to send, pass --${REAL_MONEY_FLAG} as well.`, EXIT.USAGE);
  if (o.realMoney && !REAL_MONEY[chainId]) usage("BAD_OPTION", `--${REAL_MONEY_FLAG} is for a chain whose coin is real money (${Object.entries(REAL_MONEY).map(([id, name]) => `${name}, ${id}`).join("; ")}); chain ${chainId} is not one. Check --chain-id. Nothing was fetched or sent.`);
  const given = (v) => v !== undefined && v !== null;
  const address = (v, flag) => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(v)) usage("BAD_OPTION", `${flag} must be an address (got ${/[0-9a-fA-F]{64}/.test(v) ? "64 hex digits, not shown: a key is never given on the command line" : JSON.stringify(v)})`);
    return getAddress(v);
  };
  const num = (v, flag, min) => { const x = Number(v); if (!Number.isFinite(x) || x < min) usage("BAD_OPTION", `${flag} must be a number ≥ ${min} (got ${JSON.stringify(v)})`); return x; };
  if (given(o.owner) && !o.dryRun && !o.verifyOnly) usage("BAD_OPTION", "--owner is for --dry-run without a key; a run that sends takes its address from the key");
  if (o.fixedBaseFee && given(o.priorityFee)) usage("BAD_OPTION", "--fixed-base-fee sends with no tip; it cannot be combined with --priority-fee");
  let statedBaseFee = null;
  if (given(o.fixedBaseFee) && o.fixedBaseFee !== true) {
    if (!/^[0-9]+$/.test(String(o.fixedBaseFee))) usage("BAD_OPTION", `--fixed-base-fee takes no value or a fee in wei (got ${JSON.stringify(o.fixedBaseFee)})`);
    statedBaseFee = BigInt(o.fixedBaseFee);
  }
  if (given(o.priorityFee) && !/^[0-9]+$/.test(String(o.priorityFee))) usage("BAD_OPTION", `--priority-fee is a fee in wei (got ${JSON.stringify(o.priorityFee)})`);
  // a real-money chain: the fee is the one you state, and nothing above it is paid
  if (REAL_MONEY[chainId] && !o.verifyOnly && (statedBaseFee === null || statedBaseFee === 0n)) usage("FEE_REQUIRED", `chain ${chainId} is ${REAL_MONEY[chainId]}: give --fixed-base-fee WEI, the fee you will pay at most (715000000000000 on Humanode today). Nothing was fetched or sent.`);
  return {
    rpc: o.rpc, chainId, loopbackHost, sends, dryRun: !!o.dryRun, verifyOnly: !!o.verifyOnly, live: !!o.live, realMoney: !!o.realMoney, keyFile: o.keyFile ?? null,
    owner: given(o.owner) ? address(o.owner, "--owner") : null, out: o.out ? resolve(o.out) : null,
    biomapperLog: given(o.biomapperLog) ? address(o.biomapperLog, "--biomapper-log") : null,
    fixedBaseFee: !!o.fixedBaseFee, statedBaseFee, priorityFee: given(o.priorityFee) ? BigInt(o.priorityFee) : null,
    gasMargin: given(o.gasMargin) ? num(o.gasMargin, "--gas-margin", 1) : DEFAULTS.gasMargin,
    feeMultiplier: given(o.feeMultiplier) ? num(o.feeMultiplier, "--fee-multiplier", 1) : DEFAULTS.feeMultiplier,
    receiptTimeoutMs: 1000 * (given(o.receiptTimeout) ? num(o.receiptTimeout, "--receipt-timeout", 1) : DEFAULTS.receiptTimeout),
    finalityWait: given(o.finalityWait) ? num(o.finalityWait, "--finality-wait", 0) : null,
  };
}

// ---- the plan ---------------------------------------------------------------------------------------------------------

/** The contracts, in the order they are sent: what each one's creation call is, where it lands, and the runtime
 *  code it must have there. Through Arachnid's proxy: the counter and both gates. Through the Safe singleton factory
 *  (`safe`): the Biomapper gate, then the counter, and never the TEST gate. Pure: nothing is read from a chain. */
export function planOf(artifacts, biomapperLog, { safe = false } = {}) {
  // the salt sent in each transaction must be the one every address is computed with
  if (artifacts.factory.salt !== SALT) fail("BAD_ARTIFACTS", `${ARTIFACTS}: factory.salt ${artifacts.factory.salt} is not ${SALT}, the salt the addresses are computed with. Nothing was sent.`);
  const c = artifacts.contracts;
  const gateInit = concat([c.BiomapperGate.creation, encodeAbiParameters([{ type: "address" }], [biomapperLog])]);
  const gateRuntime = fillImmutables(c.BiomapperGate.runtimeTemplate, c.BiomapperGate.immutables.BIOMAPPER_LOG, pad(biomapperLog, { size: 32 }).toLowerCase());
  const at = (initcode) => (safe ? create2At(SAFE_FACTORY, initcode) : create2(initcode));
  const step = (id, contract, initcode, runtime) => ({ id, contract, initcode, address: at(initcode), runtimeCodeHash: keccak256(runtime), runtimeBytes: (runtime.length - 2) / 2, data: concat([artifacts.factory.salt, initcode]) });
  const poll = step("P1", "GatedPoll", c.GatedPoll.creation, c.GatedPoll.runtime);
  const bio = step("P3", "BiomapperGate", gateInit, gateRuntime);
  if (safe) return refuseTestGate(artifacts, [bio, poll]);
  return [poll, step("P2", "TestGate", c.TestGate.creation, c.TestGate.runtime), bio];
}

/** On a Safe-factory chain the TEST gate is never deployed: refused by name and by its bytes, when the plan is made and
 *  again before each transaction is signed. Returns the steps. */
export function refuseTestGate(artifacts, steps) {
  const tg = artifacts.contracts.TestGate.creation.slice(2).toLowerCase();
  for (const s of steps) {
    if (s.contract === "TestGate" || String(s.data ?? s.initcode ?? "").toLowerCase().includes(tg)) fail("TEST_GATE_REFUSED", "the TEST gate is never deployed on a chain whose coin is real money or whose contracts go through the Safe singleton factory: anyone can make any account eligible in it. Nothing was sent.");
  }
  return steps;
}

async function feeOf(rpc, o, rehearsal, realMoney = false) {
  const b = await rpc.call("eth_getBlockByNumber", ["latest", false]);
  const block = { number: Number(b.number), gasLimit: BigInt(b.gasLimit), baseFee: b.baseFeePerGas === undefined || b.baseFeePerGas === null ? null : BigInt(b.baseFeePerGas) };
  if (realMoney) {
    // exactly the stated fee, no tip, never a legacy transaction; a chain asking more is refused
    if (block.baseFee === null) fail("NO_BASE_FEE", `the blocks of chain ${o.chainId} carry no base fee: a real-money run sends only EIP-1559 transactions at the fee you stated. Nothing more was sent.`);
    if (block.baseFee > o.statedBaseFee) fail("FEE_MOVED", `the chain reports a base fee of ${gwei(block.baseFee)}, above the ${gwei(o.statedBaseFee)} you stated with --fixed-base-fee. Nothing more was sent. Read the new cost with a dry run before deciding.`);
    return { block, mode: "fixed-base-fee", expected: block.baseFee, ceiling: o.statedBaseFee, stated: o.statedBaseFee, tx: { type: "eip1559", maxFeePerGas: o.statedBaseFee, maxPriorityFeePerGas: 0n } };
  }
  if (block.baseFee === null) {
    if (o.fixedBaseFee) usage("BAD_OPTION", "--fixed-base-fee: this chain's blocks carry no base fee");
    const gasPrice = BigInt(await rpc.call("eth_gasPrice"));
    return { block, mode: "legacy", expected: gasPrice, ceiling: gasPrice, tx: { type: "legacy", gasPrice } };
  }
  if (o.fixedBaseFee) {
    // the fee is read from the chain; a stated fee only raises the offer, it never replaces what the chain reports
    const ceiling = o.statedBaseFee !== null && o.statedBaseFee > block.baseFee ? o.statedBaseFee : block.baseFee;
    return { block, mode: "fixed-base-fee", expected: block.baseFee, ceiling, stated: o.statedBaseFee, tx: { type: "eip1559", maxFeePerGas: ceiling, maxPriorityFeePerGas: 0n } };
  }
  let tip = o.priorityFee;
  if (tip === null) {
    if (!rehearsal) usage("BAD_OPTION", `the blocks of ${shownRpc(o.rpc)} carry a base fee: give --fixed-base-fee (a chain whose base fee is a constant, such as Humanode) or --priority-fee WEI (the tip, on a chain whose base fee moves). Nothing was sent.`);
    tip = 0n;
  }
  const ceiling = (block.baseFee * BigInt(Math.round(o.feeMultiplier * 1000))) / 1000n + tip;
  return { block, mode: "eip1559", expected: block.baseFee + tip, ceiling, tx: { type: "eip1559", maxFeePerGas: ceiling, maxPriorityFeePerGas: tip } };
}

async function waitReceipt(rpc, hash, { timeoutMs, pollMs, step }) {
  const t0 = Date.now();
  let last = null;
  for (;;) {
    try {
      const r = await rpc.call("eth_getTransactionReceipt", [hash]);
      if (r && r.blockNumber) return r;
    } catch (e) { last = e.message; }
    if (Date.now() - t0 >= timeoutMs) fail("NOT_MINED", `step ${step}: ${hash} has no receipt after ${Math.round(timeoutMs / 1000)} s${last ? ` (last error: ${last})` : ""}. It may still be mined. Run the same command again later: it refuses to send while a transaction of this account is pending, and skips what is already deployed.`);
    await sleep(pollMs);
  }
}

// ---- the checks -------------------------------------------------------------------------------------------------------

const SEL = { generationsHead: "0x14c78bba" };

/** Everything a reader relies on, read back from the chain. Returns the list of checks; throws VERIFY_FAILED with
 *  every failed one. */
export async function verify({ rpc, artifacts, plan, biomapperLog, logPin = null, log = () => {}, safe = false, route = null }) {
  const checks = [];
  const check = (name, ok, got) => { checks.push({ name, ok: !!ok, ...(ok ? {} : { got: String(got).slice(0, 200) }) }); };
  const c = artifacts.contracts;
  const poll = plan.find((s) => s.contract === "GatedPoll"), testGate = plan.find((s) => s.contract === "TestGate"), bioGate = plan.find((s) => s.contract === "BiomapperGate");
  // through the Safe singleton factory, creation is proved from state alone: the factory is the proxy (it has no state,
  // so its code is all it is), and each address is CREATE2 over that factory, the salt and the published creation code
  if (safe) {
    const fcode = await rpc.call("eth_getCode", [SAFE_FACTORY, "latest"]);
    check(`Safe singleton factory at ${SAFE_FACTORY}: runtime code hash ${PROXY_RUNTIME_CODEHASH}, the proxy's`, fcode !== "0x" && keccak256(fcode) === PROXY_RUNTIME_CODEHASH, fcode === "0x" ? "no code" : keccak256(fcode));
    // against the artifact file's committed values, worked out here from the file's own fields (not from the plan):
    // its creation code (and constructor argument), its salt, and the predicted address and init code hash it states
    if (route) {
      for (const s of plan) {
        const want = route.contracts[s.contract];
        const init = s.contract === "BiomapperGate" ? concat([c.BiomapperGate.creation, encodeAbiParameters([{ type: "address" }], [getAddress(want.biomapperLog)])]) : c[s.contract].creation;
        const at = getContractAddress({ opcode: "CREATE2", from: SAFE_FACTORY, salt: artifacts.factory.salt, bytecode: init });
        check(`${s.contract} at ${want.address}, the committed address: CREATE2(Safe factory, the file's salt, the file's creation code${s.contract === "BiomapperGate" ? `, BiomapperLog ${want.biomapperLog}` : ""}), init code hash ${want.initcodeHash}`, at === want.address && keccak256(init) === want.initcodeHash && s.address === want.address, `${at}, ${keccak256(init)}, checked at ${s.address}`);
      }
    }
  }
  const read = async (address, abi, functionName, args = []) => decodeFunctionResult({ abi, functionName, data: await rpc.call("eth_call", [{ to: address, data: encodeFunctionData({ abi, functionName, args }) }, "latest"]) });
  // the node guard's failure (NODE_LACKS_BLOCK, REORG, NODE_BEHIND) ends the checks: it is never a failed check
  const attempt = async (name, body) => { try { await body(); } catch (e) { if (e.transport || e.guard || rpc.guard?.failure) throw rpc.guard?.failure ?? e; check(name, false, e.message); } };

  for (const s of plan) {
    const code = await rpc.call("eth_getCode", [s.address, "latest"]);
    check(`${s.contract} at ${s.address}: runtime code hash ${s.runtimeCodeHash}`, code !== "0x" && keccak256(code) === s.runtimeCodeHash, code === "0x" ? "no code" : keccak256(code));
  }
  await attempt("GatedPoll.POLL_DOMAIN", async () => { const v = await read(poll.address, c.GatedPoll.abi, "POLL_DOMAIN"); check("GatedPoll.POLL_DOMAIN is the published domain", v === artifacts.pollDomain, v); });
  await attempt("GatedPoll.MAX_CHOICES", async () => { const v = await read(poll.address, c.GatedPoll.abi, "MAX_CHOICES"); check("GatedPoll.MAX_CHOICES is 256", Number(v) === 256, v); });
  for (const v of artifacts.vectors) {
    await attempt(`pollId vector ${v.name}`, async () => { const id = await read(poll.address, c.GatedPoll.abi, "pollId", [v.poll]); check(`GatedPoll.pollId, vector "${v.name}"`, id === v.pollId, id); });
  }
  await attempt("GatedPoll.tally", async () => {
    const v = artifacts.vectors[0];
    const [id, counts, total] = await read(poll.address, c.GatedPoll.abi, "tally", [v.poll]);
    check("GatedPoll.tally of an unused poll: its id, one zero for each choice, total 0", id === v.pollId && counts.length === v.poll.choices && counts.every((x) => x === 0n) && total === 0n, `${id} ${counts} ${total}`);
  });
  await attempt("GatedPoll.choiceOf", async () => { const [voted, choice] = await read(poll.address, c.GatedPoll.abi, "choiceOf", [artifacts.vectors[0].pollId, bioGate.address]); check("GatedPoll.choiceOf of a non-voter is (false, 0)", voted === false && choice === 0, `${voted} ${choice}`); });

  if (testGate) {
    await attempt("TestGate.KIND", async () => { const v = await read(testGate.address, c.TestGate.abi, "KIND"); check('TestGate.KIND is "efs.gate.TEST/1"', v === "efs.gate.TEST/1", v); });
    await attempt("TestGate.WARNING", async () => { const v = await read(testGate.address, c.TestGate.abi, "WARNING"); check('TestGate.WARNING starts with "TEST GATE"', v.startsWith("TEST GATE"), v); });
    // the TEST gate is open to everyone, so any fixed (scope, account) can be allowed by anyone to spoil this check:
    // the scope asked about is 32 fresh random bytes
    await attempt("TestGate.eligible", async () => { const v = await read(testGate.address, c.TestGate.abi, "eligible", [poll.address, `0x${randomBytes(32).toString("hex")}`]); check("TestGate.eligible is false in a scope nobody has used", v === false, v); });
  }

  // `logPin`: on a network, the hash of Humanode's own proxy; null on a rehearsal, where the stand-in is expected
  const logCode = await rpc.call("eth_getCode", [biomapperLog, "latest"]);
  const logHash = logCode === "0x" ? null : keccak256(logCode);
  if (logPin) check(`BiomapperLog at ${biomapperLog} is Humanode's proxy: runtime code hash ${logPin}`, logHash === logPin, logHash ?? "no code");
  else check(`BiomapperLog at ${biomapperLog} has code (a rehearsal: a stand-in is expected)`, logHash !== null, "no code");
  await attempt("BiomapperGate.KIND", async () => { const v = await read(bioGate.address, c.BiomapperGate.abi, "KIND"); check('BiomapperGate.KIND is "efs.gate.biomapper/1"', v === "efs.gate.biomapper/1", v); });
  await attempt("BiomapperGate.BIOMAPPER_LOG", async () => { const v = await read(bioGate.address, c.BiomapperGate.abi, "BIOMAPPER_LOG"); check(`BiomapperGate.BIOMAPPER_LOG is ${biomapperLog}`, getAddress(v) === biomapperLog, v); });
  let scope = null;
  await attempt("BiomapperGate.currentScope", async () => {
    const head = BigInt(await rpc.call("eth_call", [{ to: biomapperLog, data: SEL.generationsHead }, "latest"]));
    scope = await read(bioGate.address, c.BiomapperGate.abi, "currentScope");
    check("BiomapperGate.currentScope is BiomapperLog's current generation, and not zero", BigInt(scope) === head && head !== 0n, `${scope} against ${hex(head)}`);
  });
  await attempt("BiomapperGate.eligible", async () => {
    const zero = await read(bioGate.address, c.BiomapperGate.abi, "eligible", [poll.address, pad("0x00", { size: 32 })]);
    const contract = scope === null ? null : await read(bioGate.address, c.BiomapperGate.abi, "eligible", [poll.address, scope]);
    check("BiomapperGate.eligible answers, and is false for scope zero and for a contract that is nobody", zero === false && contract === false, `${zero} ${contract}`);
  });

  const failed = checks.filter((x) => !x.ok);
  for (const x of checks) log(`  ${x.ok ? "ok  " : "FAIL"} ${x.name}${x.ok ? "" : ` (got ${x.got})`}`);
  if (failed.length) fail("VERIFY_FAILED", `${failed.length} of ${checks.length} checks failed; ${MANIFEST} was not written:\n${failed.map((x) => `  ${x.name}: got ${x.got}`).join("\n")}`);
  return { checks, scope, logHash };
}

const isHash = (value) => typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
const validBlock = (r) => Number.isSafeInteger(r.blockNumber) && r.blockNumber >= 0 && isHash(r.blockHash);
// The original efs-poll-sent/1 had no state or block. Its entries, like "pending", must be checked on resume.
function validEntry(e) {
  if (!e || !Number.isSafeInteger(e.chainId) || e.chainId <= 0 || typeof e.rehearsal !== "boolean" ||
      !isHash(e.hash) || !/^0x[0-9a-fA-F]{40}$/.test(e.address) || typeof e.step !== "string" ||
      !["GatedPoll", "TestGate", "BiomapperGate"].includes(e.contract) || !Number.isSafeInteger(e.nonce) || e.nonce < 0) return false;
  if (e.state === undefined || e.state === "pending") return e.blockNumber == null && e.blockHash == null;
  if (!validBlock(e) || !["success", "reverted"].includes(e.status)) return false;
  return e.state === "mined" || (e.state === "done" && ["final", "depth"].includes(e.final?.rule) && Number.isSafeInteger(e.final.block) && e.final.block >= e.blockNumber);
}

// ---- the run ----------------------------------------------------------------------------------------------------------

/** Runs the tool. Throws PollDeployError; a stop of the node guard or the finality rule (efs-fixture's and
 *  efs-deploy's FixtureError) comes out as a PollDeployError with the same code, message and details. `timing` is for
 *  the tests only (not on the command line): `guardPauseMs` (the pause before the k-th asking again, × k) and `pollMs`
 *  (between two reads of a wait). */
export async function deploy(raw = {}, { env = process.env, log = (line) => console.log(`poll-deploy: ${line}`), timing = {} } = {}) {
  try {
    return await run(raw, { env, log, timing });
  } catch (e) {
    if (e instanceof FixtureError) {
      const out = new PollDeployError(e.code, e.message, e.exitCode === EXIT.USAGE ? EXIT.USAGE : EXIT.FAILURE);
      out.details = e.details;
      throw out;
    }
    throw e;
  }
}

async function run(raw, { env, log, timing }) {
  const o = checkOptions(raw, env);
  const artifacts = JSON.parse(readFileSync(ARTIFACTS, "utf8"));
  if (artifacts.schema !== "efs-poll-artifacts/1") fail("BAD_ARTIFACTS", `${ARTIFACTS}: unknown schema ${JSON.stringify(artifacts.schema)}`);
  checkRealMoneyRoute(artifacts);
  const realMoney = !!REAL_MONEY[o.chainId];
  const limits = realMoney ? COMMITTED_LIMITS[o.chainId] : null;
  if (realMoney && !o.verifyOnly && !(limits.BiomapperGate > 0n && limits.GatedPoll > 0n)) fail("BAD_ARTIFACTS", `gas.json has no committed gas limits for chain ${o.chainId} (mainnetSafeFactory). Nothing was fetched or sent.`);
  // a refusal that needs no key is decided before any key is read: off loopback the chain profile's finality rule is
  // known now, and a chain whose rule is undecided takes no run that would send (a dry run only reads)
  const refuseUndecided = (fin, untouched) => finalityRefusal({ finality: fin, dryRun: o.dryRun, chainId: o.chainId, rpc: o.rpc }, untouched);
  if (!o.loopbackHost) refuseUndecided(finalityOf({ rehearsal: false, chainId: o.chainId, finalityWait: o.finalityWait }), "Nothing was fetched or sent.");
  const rpc = rpcClient(o.rpc, { allow: new Set(o.sends ? [...READ_METHODS, "eth_sendRawTransaction"] : READ_METHODS), timeoutMs: 30_000 });
  // the node guard, set before the first read of any block: every read at the head travels behind eth_blockNumber,
  // and a head below the mark (the highest block this run holds a receipt from) is asked again, then NODE_BEHIND.
  // The mark is raised below from the sent journal once the run knows which of its entries are this chain's, and by
  // the client from every receipt the node shows it
  const guard = rpc.setGuard(headGuard({ mark: 0, retries: GUARD_RETRIES, pauseMs: timing.guardPauseMs ?? 2000 }));
  // where the run is, for the guard's message: the step a refused read belongs to, and whether its transaction went out
  const where = { phase: "start", step: null, hash: null };
  const again = () => `Run the same command again once the node has caught up, or against another node of chain ${o.chainId}.`;
  guard.context = () => {
    if (where.step !== null && where.hash !== null) return { text: `This was a read after step ${where.step}'s transaction ${where.hash} had been sent; it is in ${SENT_JOURNAL}, and nothing was sent after it. ${again()}`, details: { step: where.step, sentForStep: true, hash: where.hash } };
    if (where.step !== null) return { text: `This was a read of step ${where.step}, before its transaction was signed. Nothing was sent for this step. ${again()}`, details: { step: where.step, sentForStep: false } };
    return { text: `${where.phase === "manifest" ? `Every step was on the chain; nothing was sent for the checks, and ${MANIFEST} was not written` : "Nothing was sent on this answer"}. ${again()}`, details: { step: null, sentForStep: false } };
  };

  // the node: its chain, and whether it is a rehearsal (a loopback host AND a node that says it is anvil or Hardhat)
  const chainId = Number(await rpc.call("eth_chainId"));
  if (chainId !== o.chainId) fail("WRONG_CHAIN", `${shownRpc(o.rpc)} answers chain id ${chainId}, not --chain-id ${o.chainId}. Nothing was sent.`, EXIT.USAGE);
  const client = o.loopbackHost ? await rpc.call("web3_clientVersion").catch((e) => { if (e.transport) throw e; return null; }) : null;
  const rehearsal = o.loopbackHost && isDevNode(client);
  if (!rehearsal) {
    const why = o.loopbackHost ? `is a loopback address, but its node ${client ? `answers web3_clientVersion with ${JSON.stringify(String(client).slice(0, 80))}` : "does not answer web3_clientVersion"}, not as anvil or Hardhat, so it is treated as a network` : "is not a loopback address";
    if (!NETWORKS[chainId]) usage("BAD_OPTION", `chain ${chainId} is refused: ${shownRpc(o.rpc)} ${why}, and this tool sends to a network only on ${Object.entries(NETWORKS).map(([id, c]) => `${c.name} (${id})`).join(", ")}. Nothing was sent.`);
    if (o.sends && !o.live) fail("LIVE_NETWORK", `${shownRpc(o.rpc)} ${why}: this would send transactions to a network. Nothing was sent. Run with --dry-run first; to send for real, pass --${LIVE_FLAG}.`, EXIT.USAGE);
    if (o.biomapperLog) usage("BAD_OPTION", `--biomapper-log is for a local rehearsal; on ${NETWORKS[chainId].name} the gate is fixed to Humanode's BiomapperLog. Nothing was sent.`);
  }
  // when a mined step is done: the profile's rule on a network (decided above off loopback; here for a loopback node
  // that is not anvil or Hardhat), chains/local.json's on a rehearsal. Before any key is read
  const fin = finalityOf({ rehearsal, chainId, finalityWait: o.finalityWait });
  if (!rehearsal) refuseUndecided(fin, "Nothing was sent.");
  const stepTag = fin.rule === "final" ? "finalized" : "latest";
  const waitWords = waitWordsOf(fin, o.finalityWait);
  const pollMs = timing.pollMs ?? (rehearsal ? 50 : 1000);
  if (rehearsal && timing.guardPauseMs === undefined) guard.pauseMs = 50;
  const unit = NETWORKS[chainId]?.unit ?? "ETH";
  const amount = (wei) => `${formatEther(BigInt(wei))} ${unit}`;
  // Humanode Testnet 5's address is the default everywhere: the local stand-in installs Humanode's mock at that address
  // a Safe-factory chain (a rehearsal dressed as one included): its BiomapperLog is the real one's address, where the
  // stand-in installs the mock (standin.mjs --chain 5234), and the plan's addresses must be the predicted ones
  const route = SAFE_ROUTE[chainId] ?? null;
  if (route && !rehearsal && getAddress(route.contracts.BiomapperGate.biomapperLog) !== NETWORKS[chainId].biomapperLog) fail("BAD_ARTIFACTS", `${ARTIFACTS} names BiomapperLog ${route.contracts.BiomapperGate.biomapperLog} for chain ${chainId}; ${NETWORKS[chainId].profile} names ${NETWORKS[chainId].biomapperLog}. Nothing was sent.`);
  const biomapperLog = o.biomapperLog ?? (route ? getAddress(route.contracts.BiomapperGate.biomapperLog) : rehearsal ? REHEARSAL_LOG : NETWORKS[chainId].biomapperLog);
  const plan = planOf(artifacts, biomapperLog, { safe: route !== null });
  const bioStep = plan.find((s) => s.contract === "BiomapperGate");
  const pinned = artifacts.contracts.BiomapperGate.byChain[chainId];
  if (!rehearsal && (!pinned || getAddress(pinned.address) !== bioStep.address || pinned.runtimeCodeHash !== bioStep.runtimeCodeHash)) fail("BAD_ARTIFACTS", `the Biomapper gate planned for chain ${chainId} is not the one ${ARTIFACTS} publishes. Nothing was sent.`);
  if (route && !o.biomapperLog) {
    for (const s of plan) {
      const want = route.contracts[s.contract];
      if (want.address !== s.address || want.runtimeCodeHash !== s.runtimeCodeHash || want.initcodeHash !== keccak256(s.initcode)) fail("BAD_ARTIFACTS", `${s.contract}: the plan gives ${s.address}, not the address ${ARTIFACTS} predicts for chain ${chainId} (${want.address}). Nothing was sent.`);
    }
  }

  // the journal of what this run signed for a node: each transaction is written BEFORE it is handed over (its hash is
  // the hash of what was signed), so a process that dies between the send and the next line loses nothing; the node's
  // answer, and then the chain's (its block, and whether that block is final), are written into the same entry
  const journalPath = o.out ? join(o.out, SENT_JOURNAL) : null;
  let journalBytes; // undefined on the first read, null for a missing file
  const badJournal = () => fail("BAD_JOURNAL", `${SENT_JOURNAL} is unreadable, malformed or changed during this run. Nothing further was sent. Preserve the folder and reconcile its transactions against the chain before trying again.`);
  const readJournal = () => {
    if (!journalPath) return [];
    let bytes = null;
    try { bytes = readFileSync(journalPath, "utf8"); } catch (e) { if (e.code !== "ENOENT") badJournal(); }
    if (journalBytes !== undefined && journalBytes !== bytes) badJournal();
    journalBytes = bytes;
    if (bytes === null) return [];
    let file;
    try { file = JSON.parse(bytes); } catch { badJournal(); }
    if (file?.schema !== "efs-poll-sent/1" || !Array.isArray(file.sent) || !file.sent.every(validEntry)) badJournal();
    return file.sent;
  };
  const writeJournal = (sent) => {
    mkdirSync(o.out, { recursive: true });
    const bytes = JSON.stringify({ schema: "efs-poll-sent/1", note: "every transaction this tool's runs in this folder signed for a node, written before it was handed over; `node` says what the node answered (\"not answered yet\": the run stopped before the answer, and the node may hold the transaction); `state` is what the chain showed: pending (no receipt yet, or dropped by a reorganisation: see `reorganised`), mined (a receipt in blockNumber/blockHash, that block not yet final by the chain's rule), done (final); a written file records one only when the chain confirms it", sent }, null, 2) + "\n";
    // A process stopped during the write must leave the preceding evidence intact.
    const tmp = `${journalPath}.${randomBytes(8).toString("hex")}.tmp`;
    writeFileSync(tmp, bytes, { flag: "wx", flush: true });
    renameSync(tmp, journalPath);
    journalBytes = bytes;
  };
  const journal = (entry) => writeJournal([...readJournal(), entry]);
  /** Writes `answer` into the newest entry of that hash. */
  const journalAnswer = (hash, answer) => {
    const sent = readJournal();
    const i = sent.findLastIndex((e) => ours(e) && e.hash.toLowerCase() === hash.toLowerCase());
    if (i >= 0) { sent[i] = { ...sent[i], ...answer }; writeJournal(sent); }
  };
  const ours = (e) => e.chainId === chainId && e.rehearsal === rehearsal;
  // Retries can sign identical bytes. Keep all attempts on disk; only the newest entry for this hash
  // can be updated, so only it contributes to the mark, the finality wait and the manifest.
  const activeEntries = () => [...new Map(readJournal().filter(ours).map((e) => [e.hash.toLowerCase(), e])).values()];
  const heldOf = (e) => e.state === "mined" || e.state === "done" ? { hash: e.hash, blockNumber: e.blockNumber, blockHash: e.blockHash } : null;
  const mined = (s, hash, r) => {
    const block = { blockNumber: Number(r.blockNumber), blockHash: r.blockHash };
    if (!validBlock(block) || !r.blockNumber || !/^0x0*[01]$/.test(r.status) || !/^0x[0-9a-fA-F]+$/.test(r.gasUsed) ||
        (r.transactionHash !== undefined && r.transactionHash?.toLowerCase() !== hash.toLowerCase())) {
      fail("ODD_RECEIPT", `${s.contract}: invalid receipt for ${hash}. Nothing further was sent. Check the transaction and run the same command again.`);
    }
    journalAnswer(hash, { state: "mined", status: BigInt(r.status) === 1n ? "success" : "reverted", ...block });
  };
  /** A transaction the chain no longer shows in the journal's block: pending again, with the block it was dropped from. */
  const unmine = (hash, now) => {
    const e = readJournal().findLast((x) => ours(x) && x.hash.toLowerCase() === hash.toLowerCase());
    if (!e) return false;
    journalAnswer(hash, { state: "pending", reorganised: [...(e.reorganised ?? []), { blockNumber: e.blockNumber, blockHash: e.blockHash, ...(now ? { now } : {}) }], blockNumber: null, blockHash: null, final: null });
    return true;
  };
  // the mark: the highest block of any receipt this chain's journal holds (read by a dry run too)
  const previous = activeEntries();
  guard.mark = previous.reduce((mark, e) => Math.max(mark, e.blockNumber ?? 0), 0);

  /** Ends the run unless `out` (untilFinal, untilBlockFinal) says final. `what` names the step; `sentence` says what
   *  was and was not sent. A dropped transaction goes back to pending in the journal first. */
  const finalOrStop = (out, { what, sentence, onReorg = sentence, step = null }) => {
    if (out.state === "final") return out;
    const details = { step, finality: { rule: fin.rule, blocks: fin.blocks ?? null, source: fin.source }, seen: out.seen ?? null, need: out.need ?? null };
    if (out.state === "reorganised") {
      const { tx, verdict } = out;
      const journalState = unmine(tx.hash, verdict.now) ? `${SENT_JOURNAL} holds it as pending again.` : `This transaction was not recorded in ${SENT_JOURNAL}.`;
      fail("DROPPED_BY_REORG", `${what}: ${tx.hash} was mined in block ${tx.blockNumber} (${tx.blockHash}), and that block is no longer part of the chain: ${verdict.state === "moved" ? `the node now shows the transaction in block ${verdict.now.blockNumber} (${verdict.now.blockHash})` : `block ${tx.blockNumber} now has the hash ${verdict.now.blockHash}, and the node shows no receipt for the transaction`}. The transaction was dropped by a reorganisation. ${onReorg} ${journalState} Reconcile the hash on a synchronized node before running the command again.`, EXIT.FAILURE, { ...details, hash: tx.hash, was: { blockNumber: tx.blockNumber, blockHash: tx.blockHash }, now: verdict.now });
    }
    if (out.state === "no tag") fail("NO_FINALITY_TAG", `${what}: the node does not answer eth_getBlockByNumber("finalized"): asked ${out.tries} times, ${out.error}. ${fin.source} says a step on this chain is done only when its block is final, and the finalized block is how that is read, so nothing is taken as final without it. ${sentence} Run the same command again against a node of chain ${chainId} that answers the finalized tag.`, EXIT.FAILURE, { ...details, error: out.error });
    fail("NOT_FINAL", `${what}: not final after ${Math.round(out.waitedMs / 100) / 10} s (the bound: ${waitWords}): the node's ${out.tag === "latest" ? "head" : "finalized block"} must be at or past block ${out.need}, and ${out.last}. ${sentence} Run the same command again: it checks the same thing before it goes on (--finality-wait SECONDS waits longer).`, EXIT.FAILURE, { ...details, last: out.last, waitedMs: out.waitedMs });
  };
  const finish = (hash, block, seen) => journalAnswer(hash, { state: "done", final: { rule: fin.rule, ...(fin.rule === "depth" ? { blocks: fin.blocks } : {}), block: block + (fin.rule === "depth" ? fin.blocks : 0), seen } });
  /** The step's transaction is mined (its receipt in `r`): it is done when its block is final by the chain's rule and
   *  its receipt, read again beside the chain's block of that number, still names that block. Until then the journal
   *  says mined. Depth 0 (a rehearsal) waits for nothing and reads nothing more. */
  const untilDone = async (s, hash, r) => {
    if (!waits(fin)) return finish(hash, Number(r.blockNumber));
    const out = finalOrStop({ ...(await untilFinal({ rpc, txs: [{ hash, blockNumber: Number(r.blockNumber), blockHash: r.blockHash }], tag: stepTag, depth: fin.blocks ?? 0, waitMs: fin.waitMs, pollMs })), tag: stepTag }, {
      step: s.id, what: `${s.id} ${s.contract}`, sentence: `The transaction is in ${SENT_JOURNAL} as mined, not done, and nothing further was sent.`,
      onReorg: "The transaction was sent; nothing further was sent.",
    });
    finish(hash, Number(r.blockNumber), out.seen);
    if (out.waitedMs >= 1000) log(`${s.id}  ${s.contract.padEnd(13)} final after ${Math.round(out.waitedMs / 100) / 10} s (${stepTag === "finalized" ? "finalized block" : "head"} ${out.seen})`);
  };

  log(`${rehearsal ? `rehearsal on ${client}${route ? ` (dressed as ${route.chain})` : ""}` : NETWORKS[chainId].name}, chain ${chainId}, ${shownRpc(o.rpc)}${o.dryRun ? " (dry run: nothing will be sent)" : o.verifyOnly ? " (verify only: nothing will be sent)" : ""}`);
  if (route) log("through the Safe singleton factory: two contracts, the Biomapper gate then the counter; the TEST gate is never deployed on this chain");
  log(`a step is done by the rule ${ruleWords(fin)}, from ${fin.source}${waits(fin) ? `; one wait lasts at most ${waitWords}` : ""}`);

  // The run may have stopped after the send but before a receipt was written. Recover any receipt now, before
  // judging the next step (also for legacy entries). Code and an advanced nonce cannot prove finality.
  if (o.sends) {
    for (const e of previous) {
      if (heldOf(e)) continue;
      let r = await rpc.call("eth_getTransactionReceipt", [e.hash]);
      if (!r) {
        // Like efs-deploy, wait if the node has the transaction but its receipt lags. Unlike that tool,
        // /1 does not bind the previous sender, so a nonce cannot prove a missing hash was superseded.
        const known = await rpc.call("eth_getTransactionByHash", [e.hash]);
        const stop = (reason) => fail("RECEIPTS_UNREAD", `${e.step} ${e.contract}: ${e.hash} in ${SENT_JOURNAL} has no receipt. ${reason} Nothing was sent by this run. Preserve the journal and reconcile the hash on a synchronized node of chain ${chainId} before continuing.`);
        if (!known) stop("This node does not show the transaction either; that does not prove it was dropped.");
        const whereTx = known.blockNumber ? `in block ${Number(known.blockNumber)}` : "pending";
        try {
          r = await waitReceipt(rpc, e.hash, { timeoutMs: o.receiptTimeoutMs, pollMs, step: e.step });
        } catch (err) {
          if (err.code !== "NOT_MINED") throw err;
          stop(`The node showed it ${whereTx}, but its receipt never arrived within the wait.`);
        }
      }
      mined(e, e.hash, r);
      if (!waits(fin)) await untilDone(e, e.hash, r);
    }
  }
  // Also reconcile a local run stopped between journalling the receipt and marking it done. Depth zero
  // does one receipt/block comparison at the head on restart; it never waits or reads the finalized tag.
  if (o.sends) {
    const held = activeEntries().filter((e) => e.state === "mined").map(heldOf).filter(Boolean);
    if (held.length) {
      const out = await untilFinal({ rpc, txs: held, tag: stepTag, depth: fin.blocks ?? 0, waitMs: waits(fin) ? fin.waitMs : 0, pollMs });
      finalOrStop({ ...out, tag: stepTag }, { what: `an earlier run's ${held.length === 1 ? "transaction" : `${held.length} transactions`} (${held.map((t) => t.hash).join(", ")})`, sentence: "Nothing was sent by this run." });
      for (const t of held) finish(t.hash, t.blockNumber, out.seen);
      log(`${held.length} transaction(s) an earlier run left mined are final now (${stepTag === "finalized" ? "finalized block" : "head"} ${out.seen})`);
    }
  }

  // the factory and the BiomapperLog must be there, with the code this tool expects
  const factory = route ? SAFE_FACTORY : getAddress(artifacts.factory.address);
  const factoryName = route ? "the Safe singleton factory" : "Arachnid's deployment proxy";
  const factoryHash = FACTORIES.arachnid.runtimeCodehash;
  const factoryCode = await rpc.call("eth_getCode", [factory, "latest"]);
  if (factoryCode === "0x") fail("NO_FACTORY", `${factoryName} ${factory} has no code on chain ${chainId}${rehearsal ? (route ? " (install the proxy's runtime there: tools/two-chains.mjs does)" : " (start anvil without --no-create2, or install the proxy)") : ""}. Nothing was sent.`);
  if (keccak256(factoryCode) !== factoryHash) fail("BAD_FACTORY", `the code at ${factory} is not ${factoryName} (code hash ${keccak256(factoryCode)}, not ${factoryHash}). Nothing was sent.`);
  const logCode = await rpc.call("eth_getCode", [biomapperLog, "latest"]);
  if (logCode === "0x") fail("NO_BIOMAPPER", `BiomapperLog ${biomapperLog} has no code on chain ${chainId}${rehearsal ? ": install the stand-in first (node integrations/biomapper/standin/standin.mjs --rpc URL)" : ""}. Nothing was sent.`);
  // on a network the code there must be Humanode's own proxy: a gate fixed to anything else is not a Biomapper gate
  // the chain profile's pin, which the gate's own artifact must agree with
  const logPin = NETWORKS[chainId]?.biomapperLogRuntimeCodeHash ?? null;
  if (!rehearsal && pinned?.biomapperLogRuntimeCodeHash !== logPin) fail("BAD_ARTIFACTS", `${ARTIFACTS} pins BiomapperLog code hash ${pinned?.biomapperLogRuntimeCodeHash ?? "(none)"} for chain ${chainId}; ${NETWORKS[chainId].profile} pins ${logPin}. Nothing was sent.`);
  if (!rehearsal && keccak256(logCode) !== logPin) fail("BAD_BIOMAPPER", `the code at BiomapperLog ${biomapperLog} on chain ${chainId} has hash ${keccak256(logCode)}, not ${logPin}, the proxy this tool knows as Humanode's. Either this node is not ${NETWORKS[chainId].name} or Humanode replaced the contract. Nothing was sent: tell the contracts dev.`);
  // said when it passes too: the gate is fixed to this contract for good
  log(rehearsal ? `BiomapperLog ${biomapperLog}: code hash ${keccak256(logCode)} (a rehearsal: no pin is checked)` : `BiomapperLog ${biomapperLog}: code hash ${keccak256(logCode)} matches the pin (${NETWORKS[chainId].profile} and ${ARTIFACTS})`);

  // what is there already: the pinned runtime is skipped, anything else at the address is refused. "No code" decides a
  // send, so it is believed only from a node whose head is not below the mark (the guard) and that shows, in the same
  // batch, the factory's pinned code at the head. That same read is the check, just before a transaction is signed,
  // that the address it calls holds the factory (TARGET_CODE): a call to an address without code is mined and does nothing
  const completed = new Set(activeEntries().filter((e) => e.state === "done" && e.status === "success").map((e) => e.address.toLowerCase()));
  const codeNow = async (s) => {
    const [fcode, code] = await rpc.batch([["eth_getCode", [factory, "latest"]], ["eth_getCode", [s.address, "latest"]]]);
    if (typeof fcode !== "string" || fcode === "0x" || keccak256(fcode) !== factoryHash) fail("TARGET_CODE", `${s.id} ${s.contract}: ${factoryName} at ${factory}, the address every transaction of this tool calls, holds ${typeof fcode !== "string" || fcode === "0x" ? "no code" : `code with the hash ${keccak256(fcode)}`} now, not the planned code (hash ${factoryHash}). ${where.hash ? `Transaction ${where.hash} was sent and reverted; ${SENT_JOURNAL} records it as mined. Nothing further was sent.` : "Nothing was sent for this step, and nothing after it."} If it repeats, the node or the chain is not the one planned.`, EXIT.FAILURE, { step: s.id, to: factory, sentForStep: where.hash !== null, hash: where.hash });
    if (typeof code !== "string") fail("WRONG_CODE", `${s.contract}: the node answered eth_getCode(${s.address}) with ${JSON.stringify(code)}, not code. Nothing more was sent.`);
    if (code === "0x" && completed.has(s.address.toLowerCase())) fail("WRONG_CODE", `${s.contract}: the node shows no code at ${s.address}, but ${SENT_JOURNAL} records a successful deployment there. Nothing further was sent. Check the transaction against another node of chain ${chainId}.`);
    if (code !== "0x" && keccak256(code) !== s.runtimeCodeHash) fail("WRONG_CODE", `${s.contract}: ${s.address} holds code with hash ${keccak256(code)}, not ${s.runtimeCodeHash}. Nothing more was sent.`);
    return code !== "0x";
  };
  where.phase = "scan";
  for (const s of plan) { where.step = s.id; s.deployed = await codeNow(s); }
  where.step = null;
  let todo = plan.filter((s) => !s.deployed);
  for (const s of plan) log(`${s.id}  ${s.contract.padEnd(13)} ${s.address}  ${s.deployed ? "already deployed, code hash matches" : route ? "to deploy (the address the artifact file predicts)" : "to deploy"}; runtime code hash ${s.runtimeCodeHash}`);
  const raceLine = (s) => `${s.id}  ${s.contract.padEnd(13)} created by someone else first: ${s.address} holds the pinned runtime; the contract is the pinned one`;

  const result = { chainId, rehearsal, biomapperLog, plan, sent: [], dryRun: o.dryRun };
  if (o.verifyOnly) {
    if (todo.length) fail("NOT_DEPLOYED", `--verify-only: ${todo.map((s) => s.contract).join(", ")} ${todo.length === 1 ? "is" : "are"} not deployed on chain ${chainId}.`);
  } else if (todo.length) {
    where.phase = "steps";
    // the fee: it needs no key, so its refusals (NO_BASE_FEE, FEE_MOVED, a network without --fixed-base-fee or
    // --priority-fee) are decided before the key is read; and on a real-money chain the committed limits against the
    // block gas limit (GAS_CAP), which need no estimate
    const fee = await feeOf(rpc, o, rehearsal, realMoney);
    if (realMoney) for (const s of todo) if (limits[s.contract] > fee.block.gasLimit) fail("GAS_CAP", `${s.id} ${s.contract}: the committed gas limit ${n(limits[s.contract])} is above the block gas limit ${n(fee.block.gasLimit)}. Nothing was sent.`);
    // who sends
    const key = readKey({ keyFile: o.keyFile, env });
    if (key === null && !(o.dryRun && o.owner)) usage("BAD_KEY", `no signing key: set EFS_DEPLOY_KEY or pass --key-file PATH${o.dryRun ? " (a dry run can also take --owner 0x…, the address that will send)" : ""}`);
    let account = null;
    // a key that is zero or not below the curve's order: the library's own message would repeat it
    if (key !== null) { try { account = privateKeyToAccount(key); } catch { usage("BAD_KEY", `the signing key (${o.keyFile ? "--key-file" : "EFS_DEPLOY_KEY"}) is 64 hex digits but not a valid key`); } }
    if (account && o.owner && account.address !== o.owner) usage("BAD_OPTION", "--owner is not the address of the key");
    const sender = account ? account.address : o.owner;
    if (!rehearsal && isPublicDevAccount(sender)) usage("BAD_KEY", `${sender} is one of anvil's public accounts: anyone holds its key. It is refused on a network. Nothing was sent.`);
    // a rehearsal of a real-money chain signs transactions valid on the real chain: only with a key everyone knows
    if (rehearsal && realMoney && account && !isPublicDevAccount(account.address)) usage("BAD_KEY", `this is a rehearsal of ${REAL_MONEY[chainId]} (chain ${chainId}): what it signs is valid on the real chain, so it signs only with one of anvil's public development keys, never a real one. Nothing was sent.`);
    const [nonceHex, pendingHex] = await rpc.batch([["eth_getTransactionCount", [sender, "latest"]], ["eth_getTransactionCount", [sender, "pending"]]]);
    const nonce = BigInt(nonceHex), pending = BigInt(pendingHex);
    if (pending !== nonce) fail("PENDING", `${sender} has ${pending - nonce} pending transaction(s) (nonce ${nonce} mined, ${pending} with the pool). Nothing was sent: wait for them to be mined, then run the same command again.`);

    // gas, fee, cost: shown before anything is sent
    for (const s of todo) {
      where.step = s.id;
      let estimate;
      try { estimate = BigInt(await rpc.call("eth_estimateGas", [{ from: sender, to: factory, data: s.data }])); } catch (e) {
        if (e.transport || e.guard || rpc.guard?.failure) throw rpc.guard?.failure ?? e;
        // the creation fails when the contract is already there: someone created it since this run read the chain
        if (await codeNow(s)) { s.deployed = true; log(raceLine(s)); continue; }
        fail("ESTIMATE", `${s.id} ${s.contract}: the node could not estimate the deployment (${e.message}). Nothing was sent.`);
      }
      s.estimate = estimate;
      if (realMoney) {
        s.gas = limits[s.contract];
        if (estimate > s.gas) fail("GAS_ABOVE_LIMIT", `${s.id} ${s.contract}: the node estimates ${n(estimate)} gas, above the committed limit of ${n(s.gas)} (gas.json). Nothing was sent: tell the contracts dev.`);
      } else s.gas = (estimate * BigInt(Math.round(o.gasMargin * 1000)) + 999n) / 1000n;
      if (s.gas > fee.block.gasLimit) fail("GAS_CAP", `${s.id} ${s.contract}: the gas limit ${n(s.gas)} is above the block gas limit ${n(fee.block.gasLimit)}. Nothing was sent.`);
    }
    where.step = null;
    todo = todo.filter((s) => !s.deployed);
    const expected = todo.reduce((a, s) => a + s.estimate * fee.expected, 0n);
    const required = todo.reduce((a, s) => a + s.gas * fee.ceiling, 0n);
    const balance = BigInt(await rpc.call("eth_getBalance", [sender, "latest"]));
    log(`sender ${sender}, nonce ${nonce}, balance ${amount(balance)}`);
    log(`fee: ${fee.mode}, ${gwei(fee.expected)} expected, at most ${gwei(fee.ceiling)} (block ${fee.block.number})${fee.mode === "fixed-base-fee" && fee.stated !== null && fee.stated !== fee.block.baseFee ? `; you stated ${gwei(fee.stated)}, the chain reports ${gwei(fee.block.baseFee)}` : ""}`);
    for (const s of todo) log(`${s.id}  ${s.contract.padEnd(13)} estimate ${n(s.estimate)} gas, limit ${n(s.gas)}${realMoney ? " (committed)" : ""}, expected ${amount(s.estimate * fee.expected)}`);
    log(`cost: ${todo.length} transaction(s), ${n(todo.reduce((a, s) => a + s.estimate, 0n))} gas, expected ${amount(expected)}`);
    log(`the most this run can spend is ${amount(required)} (${n(todo.reduce((a, s) => a + s.gas, 0n))} gas of limits × ${gwei(fee.ceiling)}); the balance must cover it`);
    Object.assign(result, { sender, fee: { mode: fee.mode, expected: fee.expected, ceiling: fee.ceiling }, expected, required, most: required, balance });
    if (balance < required) {
      const short = `the balance ${amount(balance)} is ${amount(required - balance)} short of ${amount(required)}`;
      if (!o.dryRun) fail("INSUFFICIENT_FUNDS", `${short}. Nothing was sent.`);
      log(`WARNING: ${short}`);
      result.short = required - balance;
    }
    if (o.dryRun) { log("dry run: nothing was sent"); return result; }

    // send, one at a time, each final before the next
    let next = nonce;
    for (const s of todo) {
      where.step = s.id; where.hash = null;
      const now = await feeOf(rpc, o, rehearsal, realMoney);
      if (now.expected > fee.ceiling) fail("FEE_MOVED", `${s.id} ${s.contract}: the fee is now ${gwei(now.expected)}, above the ${gwei(fee.ceiling)} this run offers. Nothing more was sent. Run the same command again to see the new cost.`);
      if (route) refuseTestGate(artifacts, [s]);
      // created by someone else since the run began: nothing to send for it. (And the factory is checked here, the
      // last read before the transaction is signed: TARGET_CODE)
      if (await codeNow(s)) { s.deployed = true; log(raceLine(s)); continue; }
      const signed = await account.signTransaction({ chainId, nonce: Number(next), to: factory, data: s.data, gas: s.gas, value: 0n, ...fee.tx });
      // the transaction's hash is the hash of what was signed, whatever the node answers
      const hash = keccak256(signed);
      // written before the node is asked; if this write fails, nothing is sent
      journal({ chainId, rehearsal, step: s.id, contract: s.contract, address: s.address, hash, nonce: Number(next), factory, at: new Date().toISOString(), node: "not answered yet", state: "pending" });
      where.hash = hash;
      let taken = true, why = null;
      try { await rpc.call("eth_sendRawTransaction", [signed]); } catch (e) { taken = false; why = e.message; }
      // a node that refused may still have taken it: the entry stays, and a written file records it only if the chain confirms it
      journalAnswer(hash, taken ? { node: "took it" } : { node: "refused", nodeRefused: String(why).slice(0, 200) });
      if (!taken) fail("SEND", `${s.id} ${s.contract}: the node did not take the transaction ${hash} (${why}). It may or may not have been accepted: run the same command again, it skips what is deployed and refuses while a transaction is pending.`);
      const r = await waitReceipt(rpc, hash, { timeoutMs: o.receiptTimeoutMs, pollMs: rehearsal ? 50 : 1000, step: s.id });
      mined(s, hash, r);
      next += 1n;
      const measured = typeof r.effectiveGasPrice === "string";
      const price = measured ? BigInt(r.effectiveGasPrice) : fee.expected;
      const cost = BigInt(r.gasUsed) * price;
      if (BigInt(r.status) !== 1n) {
        // losing the race: the same creation landed first; the contract is the pinned one, only this fee is lost
        if (await codeNow(s)) {
          await untilDone(s, hash, r);
          s.deployed = true;
          s.lost = { hash, cost };
          log(`${raceLine(s)}; this transaction ${hash} reverted in block ${Number(r.blockNumber)} and its fee was spent (${amount(cost)})`);
          continue;
        }
        fail("REVERTED", `${s.id} ${s.contract}: ${hash} was mined in block ${Number(r.blockNumber)} and reverted (gas used ${n(r.gasUsed)} of ${n(s.gas)}), and ${s.address} holds no code. Nothing more was sent.`);
      }
      const code = await rpc.call("eth_getCode", [s.address, "latest"]);
      if (code === "0x" || keccak256(code) !== s.runtimeCodeHash) fail("WRONG_CODE", `${s.id} ${s.contract}: ${hash} was mined, but ${s.address} holds ${code === "0x" ? "no code" : `code with hash ${keccak256(code)}`}. Nothing more was sent.`);
      await untilDone(s, hash, r);
      s.tx = { hash, block: Number(r.blockNumber), gasUsed: BigInt(r.gasUsed), effectiveGasPrice: price, cost, priceMeasured: measured };
      result.sent.push(s.id);
      log(`${s.id}  ${s.contract.padEnd(13)} ok  ${n(s.tx.gasUsed)} gas  ${amount(s.tx.cost)}  block ${s.tx.block}  ${hash}`);
    }
    where.step = where.hash = null;
    const spent = todo.reduce((a, s) => a + (s.tx?.cost ?? s.lost?.cost ?? 0n), 0n);
    log(`sent ${result.sent.length + todo.filter((s) => s.lost).length} transaction(s), ${amount(spent)}`);
    result.spent = spent;
  } else if (o.dryRun) { log("dry run: everything is already deployed; nothing to send"); }

  if (o.dryRun && todo.length) return result;
  const writes = !!o.out && !o.dryRun; // a dry run reads and checks; it never writes a file
  where.phase = "manifest";
  const manifestStop = `${MANIFEST} was not written, and nothing further was sent.`;

  // the manifest is written only over final state. First the transactions it will name: a transaction is written only
  // when this chain confirms it (mined with status 1, sent to the factory, its input the salt and init code of this
  // step): this run's, then the journal's, then an earlier file's
  let path = null, earlier = null, committedRec = null;
  const txOf = {};
  const held = new Map();
  if (writes) {
    path = join(o.out, MANIFEST);
    if (existsSync(path)) { try { earlier = JSON.parse(readFileSync(path, "utf8")); } catch { earlier = null; } }
    // an earlier manifest of another chain, or of a rehearsal when this is not one (or the reverse), is ignored
    if (earlier && (earlier.chainId !== chainId || earlier.schema !== "efs-poll-deployment/1" || earlier.rehearsal !== rehearsal)) earlier = null;
    committedRec = rehearsal ? null : recordOf(artifacts, chainId);
    const sentBefore = activeEntries();
    const confirmed = async (s, hash) => {
      if (typeof hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return null;
      const [r, t] = await rpc.batch([["eth_getTransactionReceipt", [hash]], ["eth_getTransactionByHash", [hash]]]);
      if (!r || !t || typeof r.status !== "string" || BigInt(r.status) !== 1n || !r.to || getAddress(r.to) !== factory || String(t.input ?? t.data ?? "").toLowerCase() !== s.data.toLowerCase() || typeof r.blockHash !== "string") return null;
      const measured = typeof r.effectiveGasPrice === "string";
      const price = measured ? BigInt(r.effectiveGasPrice) : BigInt(t.gasPrice ?? 0);
      // read again below beside its block's hash: the journal's block when the journal holds it, else the receipt's
      const j = sentBefore.filter((e) => e.hash === hash).map(heldOf).filter(Boolean).pop();
      const now = { blockNumber: Number(r.blockNumber), blockHash: r.blockHash };
      if (!validBlock(now)) fail("ODD_RECEIPT", `Invalid block on receipt ${hash}. ${manifestStop}`);
      if (j && (j.blockNumber !== now.blockNumber || j.blockHash.toLowerCase() !== now.blockHash.toLowerCase())) {
        finalOrStop({ state: "reorganised", tx: j, verdict: { state: "moved", now } }, { what: `confirming ${s.contract}`, sentence: manifestStop });
      }
      held.set(hash, j ?? { hash, ...now });
      return { hash, block: Number(r.blockNumber), gasUsed: Number(BigInt(r.gasUsed)), effectiveGasPrice: price.toString(), cost: (BigInt(r.gasUsed) * price).toString(), ...(measured ? {} : { priceNote: "the receipt gave no effectiveGasPrice: the transaction's gasPrice is shown" }) };
    };
    for (const s of plan) {
      const candidates = [s.tx?.hash, ...sentBefore.filter((j) => j.contract === s.contract && j.address === s.address).map((j) => j.hash).reverse(), earlier?.contracts?.[s.contract]?.address === s.address ? earlier.contracts[s.contract].transaction?.hash : null, committedRec?.contracts?.[s.contract]?.transaction?.hash];
      txOf[s.contract] = null;
      for (const h of [...new Set(candidates.filter(Boolean))]) { txOf[s.contract] = await confirmed(s, h); if (txOf[s.contract]) break; }
      if (!txOf[s.contract] && sentBefore.some((e) => e.address === s.address && e.status === "success" && heldOf(e))) {
        fail("RECEIPTS_UNREAD", `${s.contract}: the node did not confirm a successful transaction recorded in ${SENT_JOURNAL}. ${manifestStop} Run again against a node that serves the transaction and receipt.`);
      }
      if (!txOf[s.contract]) log(`${s.id}  ${s.contract.padEnd(13)} no transaction recorded: this chain confirms none that this folder knows of (created by another account, or sent by a run whose journal is not in this folder)`);
    }
    // and every other receipt this chain's journal holds (a reverted race, say): each is read again too
    for (const e of sentBefore) { const h = heldOf(e); if (h && !held.has(h.hash)) held.set(h.hash, h); }
  }
  // one wait until the last receipt's block is final (the finalized block, for every rule that waits; depth 0 says the
  // chain does not reorganise, so nothing waits and the tag is not read), then every receipt read again: each must still
  // name the block the journal holds, beside the chain's block of that number with that hash
  const heldAll = [...held.values()];
  if (heldAll.length) {
    const lastTx = heldAll.reduce((a, t) => (t.blockNumber > a.blockNumber ? t : a));
    const tag = waits(fin) ? "finalized" : "latest";
    const sentence = `Every step is on the chain; ${manifestStop}`;
    if (waits(fin)) finalOrStop({ ...(await untilFinal({ rpc, txs: [lastTx], tag, waitMs: fin.waitMs, pollMs })), tag }, { what: `the last transaction (block ${lastTx.blockNumber})`, sentence });
    for (let i = 0; i < heldAll.length; i += READ_AGAIN) {
      const part = heldAll.slice(i, i + READ_AGAIN);
      for (let attempt = 0; ; attempt++) {
        const { at, verdicts } = await readAgain(rpc, tag, part);
        const bad = verdicts.findIndex((v) => v.state === "moved" || v.state === "gone");
        if (bad >= 0) finalOrStop({ state: "reorganised", tx: part[bad], verdict: verdicts[bad], seen: at.number }, { what: "before the manifest, every receipt was read again", sentence: manifestStop });
        const unsure = verdicts.find((v) => v.state === "cannot say");
        const lacks = unsure ? unsure.why : at.number === null ? `eth_getBlockByNumber("${tag}"): ${at.error}` : waits(fin) && at.number < lastTx.blockNumber ? `the node's finalized block is ${at.number}, below the last receipt's block ${lastTx.blockNumber}, which it had reached a moment before` : null;
        if (lacks === null) break;
        if (attempt >= GUARD_RETRIES) fail("RECEIPTS_UNREAD", `before ${MANIFEST}, every receipt this folder holds is read again and must name the block the journal holds; the node could not confirm that (asked ${attempt + 1} times): ${lacks}. ${sentence} Run the same command again, or against another node of chain ${chainId}.`, EXIT.FAILURE, { lacks });
        await sleep(pollMs * (attempt + 1));
      }
    }
    log(`${heldAll.length} receipt(s) read again: each names the block the journal holds; the last is in block ${lastTx.blockNumber}${waits(fin) ? ", which is final" : ` (${ruleWords(fin)})`}`);
  }

  // verify what is on the chain at ONE block, not below the mark, every read in one batch with the factory's code at
  // that block (pinGuard): a node that does not hold that block shows no factory, and none of its answers is used
  log("verify:");
  const b = await rpc.call("eth_getBlockByNumber", ["latest", false]);
  const at = b && typeof b.number === "string" && typeof b.hash === "string" ? { number: Number(b.number), hash: b.hash } : null;
  if (at === null || at.number < guard.mark) fail("NODE_BEHIND", `the node's latest block is ${at === null ? "not a block" : at.number}, below block ${guard.mark}, the last block this run holds a receipt from. Nothing was checked and ${MANIFEST} was not written; nothing was sent for the checks. ${again()}`);
  let checked;
  try {
    rpc.setGuard(pinGuard({ number: at.number, hash: at.hash, witness: { address: factory, runtimeCodehash: factoryHash }, retries: GUARD_RETRIES, pauseMs: timing.guardPauseMs ?? (rehearsal ? 50 : 500) }));
    checked = await verify({ rpc, artifacts, plan, biomapperLog, logPin: rehearsal ? null : logPin, log, safe: route !== null, route: route && !o.biomapperLog ? route : null });
    // the block the checks read still has the hash it had when they began (REORG otherwise)
    await rpc.call("eth_getBlockByNumber", ["latest", false]);
  } finally {
    const failure = rpc.guard?.kind === "pin" ? rpc.guard.failure : null;
    rpc.setGuard(guard);
    if (failure) {
      // The shared verifier is read-only; here earlier steps may already have sent transactions.
      failure.message = failure.message.replace("Nothing was sent.", manifestStop);
      throw failure;
    }
  }
  const { checks, scope, logHash } = checked;
  log(`verify: ${checks.length} checks passed at block ${at.number}`);
  result.checks = checks.length;
  // where the rule waits, the block the checks read must itself be final before the manifest is written: a contract
  // this folder did not send (one found on the chain) has no receipt to wait for, and this covers it
  if (writes && waits(fin)) {
    const out = await untilBlockFinal({ rpc, number: at.number, hash: at.hash, waitMs: fin.waitMs, pollMs });
    if (out.state === "changed") fail("REORG", `the checks read block ${at.number} with the hash ${at.hash}, and before that block was final the chain had another there (${out.now}): what they read is not part of the chain. ${manifestStop} Run the same command again.`, EXIT.FAILURE, { block: at.number, was: at.hash, now: out.now });
    finalOrStop({ ...out, tag: "finalized" }, { what: `block ${at.number}, which the checks read`, sentence: `Every step is on the chain and every check passed; ${manifestStop}` });
  }
  if (o.dryRun) log("dry run: nothing was sent and no file was written");
  if (writes) {
    const entry = (s, extra = {}) => ({ address: s.address, runtimeCodeHash: s.runtimeCodeHash, runtimeBytes: s.runtimeBytes, ...(route ? { initcodeHash: keccak256(s.initcode) } : {}), ...extra, transaction: txOf[s.contract] });
    const testStep = plan.find((s) => s.contract === "TestGate");
    const manifest = {
      schema: "efs-poll-deployment/1",
      chainId, chain: rehearsal ? `rehearsal (${client})` : NETWORKS[chainId].name, rehearsal,
      what: "GatedPoll and its gates. Outside the EFS release. A reader badges a gate \"verified humans\" only when its chain, address and runtime code hash are on the list it ships; the kind below is a courtesy. A transaction is shown only when this chain confirmed it.",
      factory: route ? { name: "safe-singleton-factory", address: factory, runtimeCodeHash: PROXY_RUNTIME_CODEHASH, salt: artifacts.factory.salt } : { name: "arachnid", address: factory, salt: artifacts.factory.salt },
      pollDomain: artifacts.pollDomain,
      contracts: {
        GatedPoll: entry(plan.find((s) => s.contract === "GatedPoll")),
        ...(testStep ? { TestGate: entry(testStep, { kind: "efs.gate.TEST/1", badge: "TEST: anyone can make any account eligible" }) } : {}),
        BiomapperGate: entry(bioStep, { kind: "efs.gate.biomapper/1", biomapperLog, biomapperLogRuntimeCodeHash: logHash, biomapperLogIsHumanodes: !rehearsal && logHash === logPin, badge: rehearsal ? "REHEARSAL: a local chain; the Biomapper behind this gate is a stand-in, whatever the chain id says" : "verified humans (Biomapper)" }),
      },
      currentScope: { scope, readAtBlock: at.number, note: "BiomapperLog's current generation when this was verified; a poll file names the scope it counts in" },
      verified: { checks: checks.length, atBlock: at.number },
      ...(route ? { testGate: "never deployed on this chain by this tool" } : {}),
    };
    mkdirSync(o.out, { recursive: true });
    writeFileSync(path, JSON.stringify(manifest, null, 2) + "\n");
    log(`wrote ${path}`);
    result.manifest = path;
    if (route && !o.biomapperLog) {
      // the artifact file with this deployment's confirmed transactions recorded: the addresses are the predicted
      // ones, so only the transactions (information) and `predicted: false` change. A rehearsal's goes under a name
      // never committed. Nobody running this copies it anywhere: the contracts dev records it after checking it.
      const doc = recordDeployment(unrecorded(artifacts), chainId, { rehearsal, contracts: Object.fromEntries(plan.map((s) => [s.contract, { address: s.address, transaction: txOf[s.contract] ? { hash: txOf[s.contract].hash, block: txOf[s.contract].block } : null }])) });
      const recordPath = join(o.out, rehearsal ? REHEARSAL_RECORD_FILE : RECORD_FILE);
      writeFileSync(recordPath, serialize(doc));
      log(`wrote ${recordPath}${rehearsal ? " (a REHEARSAL's: never commit it)" : ": give this folder to the PM; the contracts dev checks it and records it (copy and commit nothing yourself)"}`);
      result.record = recordPath;
    }
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let raw;
  try {
    raw = parseCli(process.argv.slice(2));
    if (raw.help) { console.log(USAGE); process.exit(EXIT.OK); }
    await deploy(raw);
  } catch (e) {
    if (e instanceof PollDeployError) {
      console.error(`poll-deploy: ${e.code}: ${e.message}`);
      if (e.exitCode === EXIT.USAGE && e.code === "USAGE") console.error(`\n${USAGE}`);
      process.exit(e.exitCode);
    }
    // an error nobody expected: its message only, and nothing key-shaped in it (hex, or the same number in decimal)
    console.error(`poll-deploy: FAILURE: ${unshown(e?.message ?? e).replace(/[0-9]{60,}/g, "(a long number, not shown)")}`);
    process.exit(EXIT.FAILURE);
  }
}
