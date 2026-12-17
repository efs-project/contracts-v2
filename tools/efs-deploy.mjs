// SPDX-License-Identifier: MIT
// The network deployer: the genesis plan of design §8.2 (tools/deploy-plan.mjs) run against a JSON-RPC endpoint.
// It is the fixture's `up` without the fixture: no anvil is started, no factory is created, nothing is assumed
// about the node. The plan, the step semantics and the checks are the fixture's own code (buildPlan, runPlanSteps,
// deploymentDocument, verifyChain); this file adds what a real chain needs: a factory that is already there, fees,
// gas limits under a cap, a balance check, a journal, resuming, and a gas table.
//
//   node tools/efs-deploy.mjs --key-file ~/.config/efs/deploy.key --rpc URL --chain NAME --realm-salt 0x… --out DIR
//        --rpc URL may instead be the EFS_DEPLOY_RPC variable. --chain names a chain profile (chains/<name>.json, or
//        a path to one); --chain-id N finds the profile by chain id instead. An RPC that is not loopback is accepted
//        only for a chain with a profile, before anything is fetched: the profile gives the target (and so the
//        committed artifact set, artifacts/<target>/), the fee schedule, the hardfork, the fee model, the cap and the
//        factory, and a flag that contradicts it is refused. On a rehearsal the flags override the profile.
//        EFS_DEPLOY_TEST_KILL and EFS_DEPLOY_TEST_NO_DEBUG (the tests' switches) work on loopback only.
//        "Loopback" here and below is a rehearsal: a loopback host (127.0.0.0/8, ::1, localhost) whose node
//        answers web3_clientVersion as anvil or Hardhat. A loopback host with any other node (a local node of a
//        real network, a tunnel, a wallet's RPC) gets every rule for a network, after two reads.
//        [--owner 0x…]                          the controller owner and declaration key: the signer (the default)
//        [--key-file PATH]                      the signing key: a file only its owner can read (mode 600), outside
//                                               this repository unless git ignores it; or the EFS_DEPLOY_KEY variable,
//                                               for CI or a secrets manager (typed, it lands in shell history); never
//                                               argv
//        [--factory auto|arachnid|safe|0x…]     default: the profile's factory; without a profile, auto (Arachnid's
//                                               proxy when it is there, else Safe's)
//        [--fee-schedule prague|amsterdam|shanghai] [--hardfork NAME]     default: the profile's (without one,
//                                               prague, and the hardfork named like the schedule)
//        [--tx-gas-cap N] [--gas-margin 1.25]   default: the profile's cap, else the schedule's protocol cap (EIP-7825,
//                                               2^24); shanghai has none, so a chain without a profile cap needs it.
//                                               On prague and shanghai no transaction's gas limit is above it; on
//                                               amsterdam it bounds execution gas only (gasLimitFor below)
//        [--tx-gas-ceiling N]                   a sanity check only: the cap may not be above it (default: the
//                                               profile's txGasCap.toolCeiling)
//        [--fee-multiplier 2] [--priority-fee WEI] [--fixed-base-fee [WEI]]   --priority-fee is required off
//                                               loopback when blocks carry a base fee
//        [--receipt-timeout 180] [--poll-ms 1000] [--finality-wait SECONDS] [--finality final|N] [--artifacts DIR]
//        [--accept-weak-estimate]               off loopback a weak estimate is refused without it
//        [--size-from-reference]                a step the node refuses to estimate (its cap) is sized from the
//                                               trusted reference, unsimulated; without it ESTIMATE_CAP
//        [--gas-reference FILE]                 per-step gas of an earlier run (default by schedule: amsterdam
//                                               deploy/gas-amsterdam.json, else gas/report.json)
//        [--type-declarations FILE]             reuse a published set of the standard Types (the release's:
//                                               release/type-declarations.json), so that this deployment's thirteen
//                                               Type ids are the set's; default: the signer declares its own
//        [--seed | --no-seed] [--stop-after STEP] [--resume [--replace]] [--dry-run] [--no-verify] [--json]
//        [--i-understand-this-is-a-live-network]   needed to SEND to an RPC that is not loopback
//
// What it does, in order: checks the options; checks a Type declarations file whole, against this source and these
// artifacts, before the key or the RPC is touched (tools/type-declarations.mjs); checks `eth_chainId`; finds the factory and compares its runtime code
// hash with the pinned one; builds the plan; reads the fee and the signer's balance and stops when the balance cannot
// pay for the plan; then runs each step. A step is first looked for on the chain, so nothing is sent twice. Every
// transaction is signed locally and written to the journal before it is sent. Afterwards it writes the deployment
// manifest and runs every `verify` check (reads only). A dry run needs no key when --owner is given.
//
// Files in --out: journal.json, plan.json, type-declarations.json (with --type-declarations: the exact input, used again
// by --resume and by every later check, never rebuilt), efs-deployment.json and expected.json (written as *.unverified.json and
// renamed only once verify passes), gas-table.json, gas-table.md, verify.json. Exit codes: 0 ok, 1 a verify check failed, 2 usage, 5 any other failure. tools/RELEASE.md has the rest.
//
// The node guard (docs/design/node-guard.md). A node may answer "nothing is there" (`0x`, zero, no log) with no
// error for a block it does not hold, and a public endpoint may put a node that is behind in front of this tool. So
// an absence is believed only when the same JSON-RPC batch carries a positive sign that the node holds the block the
// question was asked at; no proof rests on the wording of an error. Three places:
//   - before a send: every read at the head (a creation's code, the genesis and activation state, the listings and
//     registrations, a seed step's mark, the nonces, the balance, the estimate) travels in one batch behind
//     eth_blockNumber, and is not believed while that head is below the highest block this run holds a receipt from
//     (its journal's at the start, then every receipt it reads). Asked again a few times, then NODE_BEHIND: the step
//     it belongs to is named, and nothing is sent on the answer;
//   - the block of a step this journal did not send (creationBlock): "no code at block b" counts only beside the
//     CREATE2 factory's code at b and block b itself, in one batch; the block found must hold the proxy's creation
//     event, and the block before it must answer a single-request proof of absence. Otherwise MANIFEST, as before;
//   - the checks afterwards (verifyChain, tools/efs-fixture.mjs): every state read at one block number, each in one
//     batch with the factory's code at that block, and the block's hash confirmed at the end (NODE_LACKS_BLOCK,
//     REORG).
//
// A step is done only when its block is final (same note). The chain's profile states the rule (`finality`); a
// rehearsal, being a local chain, runs by chains/local.json's (depth 0: done at the first receipt, nothing waits).
//   - final (the two Humanode profiles): after a receipt in block B the step is `mined` in the journal, and `done` only
//     when the node's `finalized` block is at or past B and the receipt, read again in the same batch, names the same
//     block. The wait is bounded (the profile's waitSeconds, or --finality-wait): then NOT_FINAL, nothing further is
//     sent, and --resume checks the same thing before going on. A node that does not answer the tag: NO_FINALITY_TAG;
//   - depth N: the same with "the head is N blocks past B";
//   - a transaction whose receipt now names another block, or is gone while block B has another hash, was dropped by
//     a reorganisation: DROPPED_BY_REORG. The journal holds it as pending again, and --resume judges the step afresh
//     from the chain (the guarded reads above) and sends it again only if the chain does not show it;
//   - undecided (Sepolia, until its depth is written): every run that would send is refused (FINALITY_UNDECIDED);
//     --dry-run and a rehearsal on a local fork are not;
//   - on every chain the manifest is written only over final state: one wait for the last receipt's block (by the
//     rule; `finalized` for any rule that waits), then every receipt of the journal is read again and must name the
//     block the journal holds, and where the rule waits the block the checks ran at must be final as well;
//   - a transaction that calls a contract is not sent to an address without the planned code (TARGET_CODE): just
//     before each send the code at its target is read at the head and its hash compared with the plan's, and for
//     the two proxies also the implementation the proxy names and that implementation's code. A call to an address
//     with no code is mined and does nothing, so a creation dropped by a reorganisation must not be followed by one.
//
// The smoke send (same note): one transfer, so that this tool's send path meets a real node before a deployment does.
//
//   node tools/efs-deploy.mjs smoke-send --key-file ~/.config/efs/deploy.key --rpc URL --chain NAME [--smoke-out FILE]
//
// ONE transfer of 0 from the signer to itself, 21,000 gas, through the code a deployment sends with: the options
// check and the chain profile, the key rules, the chain id, the fee reader, the nonce read, local signing, the send,
// the receipt wait, the node guard, and the wait for final by the profile's rule. No chain is built in and there is
// no default network. It prints the chain id, the sender, its balance, the gas, the fee a gas as the chain reports it
// and the cost before it asks for anything, refuses when the balance is below the cost (FUNDS), and off a rehearsal
// sends only with the same long flag a deployment needs. It writes one small record (--smoke-out FILE, else
// smoke-send-<chain id>.json in --out DIR, else in the current directory), no journal, and never writes over a file
// that is not an earlier record of its own. Every stop says whether a transaction went out. It deploys nothing, so
// what a profile says of deploying (deployable, the factory, the cap, the artifact set) is not asked; the profile
// itself, a reviewed file of chains/, still is, and so is a finality rule that is decided.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeEventLog, decodeFunctionData, encodeFunctionData, formatEther, formatTransaction, getAddress, getContractAddress, keccak256, recoverTransactionAddress, serializeTransaction, size, toEventSelector, toHex, zeroHash } from "viem";
import { mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { chainById, chainNames, isCommittedChain, loadChain, loadChains } from "./chains.mjs";
import { FACTORIES, GAS_SCHEDULES, IMPLEMENTATION_SLOT, buildPlan, factoryOf, planDocument, preflightDeclarations, root as REPO_ROOT, toJSON, typesLine, validate } from "./deploy-plan.mjs";
import { GUARD_RETRIES, TOPIC_CONTEXT_TABLE, clients, deploymentDocument, expectedDocument, guardFailure, headGuard, runPlanSteps, typeDeclarationsOf, verifyChain, whatTheChainKnew } from "./efs-fixture.mjs";
import { EXIT, FixtureError, procInfo, procMatches, writeAtomic } from "./fixture-registry.mjs";
import { probeCode } from "./state-gas-probe.mjs";
import { DEFAULT_TARGET, PAIRS, TARGETS, artifactTargetOf, artifactsDirOf, outOf, pairKey } from "./targets.mjs";
import { RETAINED_FILE, isDeclarationRefusal, readDeclarationsText, retainedInput } from "./type-declarations.mjs";

export const LIVE_FLAG = "i-understand-this-is-a-live-network";
/** The artifact set a deployment to a network is made from: the committed release artifacts of this checkout for the
 *  chain's target (artifacts/<target>/). */
export const committedArtifacts = (target) => join(REPO_ROOT, artifactsDirOf(target));
/** The manifest's names in --out: verified, and before verify (or with --no-verify on loopback). */
export const MANIFEST = "efs-deployment.json";
export const EXPECTED = "expected.json";
export const UNVERIFIED_MANIFEST = "efs-deployment.unverified.json";
export const UNVERIFIED_EXPECTED = "expected.unverified.json";
export const JOURNAL_SCHEMA = "efs-deploy-journal/1";
export const GAS_TABLE_SCHEMA = "efs-deploy-gas/1";
/** EIP-7825's per-transaction cap, 2^24. */
export const EIP7825_CAP = 16_777_216;
/** EIP-8037's ceiling on a transaction's whole gas limit (2^32 − 1). */
export const TX_GAS_HARD_MAX = 2n ** 32n - 1n;
/** Creation code that executes one opcode (its arguments pushed with PUSH1 0) and stops: the probes of probeTarget. */
const OPCODE_ARGS = { "0x49": 1, "0x4a": 0, "0x5c": 1, "0x5d": 2, "0x5e": 3, "0x5f": 0 };
export const opcodeProbe = (op) => `0x${"6000".repeat(OPCODE_ARGS[op])}${op.slice(2)}00`;
/** The opcodes a chain must run for `target`: PUSH0 (Shanghai's, which every target's bytes use) and every opcode
 *  another target of compat/targets.json lacks that this one does not (MCOPY, TLOAD, TSTORE and the blob reads for
 *  the prague target; none beyond PUSH0 for shanghai). */
export const probeOpcodes = (target) => {
  const own = new Set(TARGETS[target].missingOpcodes);
  return ["0x5f", ...new Set(Object.values(TARGETS).flatMap((t) => t.missingOpcodes).filter((op) => !own.has(op)))];
};
/** How a node says it does not have an opcode (Geth "invalid opcode: opcode 0x5c not defined", Erigon and Nethermind
 *  "undefined"/"bad instruction", revm "NotActivated"/"OpcodeNotFound"). Any other error says nothing about the chain. */
const OPCODE_REJECTED = /invalid opcode|opcode .*not defined|undefined (instruction|opcode)|bad instruction|not ?activated|opcode ?not ?found|InvalidFEOpcode/i;
/** Probes the chain for the target's opcodes. Refuses (TARGET_OPCODES) a chain that rejects any of them, before
 *  anything is sent. An error that is not an opcode rejection (a node that will not simulate creations at all) proves
 *  nothing either way: it is returned as `{ inconclusive }`, for the caller to stop a run on (and report on a dry run). */
export async function probeTarget(rpc, target, { rpc: shown = "the node", log = () => {} } = {}) {
  for (const op of probeOpcodes(target)) {
    try {
      await rpc.call("eth_call", [{ data: opcodeProbe(op) }, "latest"]);
    } catch (e) {
      if (e.transport || e.guard) throw e;
      const why = String(e.message ?? e).slice(0, 200);
      if (OPCODE_REJECTED.test(why)) fail("TARGET_OPCODES", `this chain does not run the ${target} target: ${shown} rejects opcode ${op} (eth_call of creation code that executes it: ${why}). Nothing was sent.`);
      return { inconclusive: `${shown} did not run the ${target} target's opcode probe for ${op} (eth_call of creation code that executes it answered ${JSON.stringify(why)}, which is not an opcode rejection), so whether this chain runs the ${target} target is not known` };
    }
  }
  log(`efs-deploy: the chain runs the ${target} target's opcodes (${probeOpcodes(target).join(", ")}, each executed once by eth_call)`);
  return { inconclusive: null };
}

/** Why a network run (off a rehearsal) may not use this reviewed profile, or null. Deployable only when the profile
 *  says so (`deployable`, with its note when false), and only where its factory is on the chain (`factory.presence`
 *  "present"): until the registry takes its factory as a constructor value (docs/design/compat-targets.md section 9)
 *  a Realm there could never be completed, so no flag (`--factory`, `--stop-after`) lets a run start. */
export function networkRefusal(profile, { factory = null, stopAfter = null } = {}) {
  const file = `chains/${profile.shortName}.json`;
  if (profile.deployable !== true) return `${file} says deployable ${profile.deployable}${profile.notes?.deployable ? ` (${profile.notes.deployable})` : ""}`;
  if (profile.factory?.presence !== "present") {
    const flags = [factory !== null && factory !== undefined ? `--factory ${factory}` : null, stopAfter !== null && stopAfter !== undefined ? `--stop-after ${stopAfter}` : null].filter(Boolean);
    return `${file} says its factory (${profile.factory?.name}) is ${profile.factory?.presence}, and this release's TypeRegistry admits rule instances only through that factory, so a deployment there could never be completed${flags.length ? `; ${flags.join(" and ")} do${flags.length === 1 ? "es" : ""} not change that` : ""}`;
  }
  return null;
}

/** The chain profiles a network deployment may name, as one line for a message: "sepolia (11155111), …". */
const knownChains = () => { try { return loadChains().map((c) => `${c.shortName} (${c.chainId})`).join(", "); } catch { return chainNames().join(", "); } };
/** Every JSON-RPC method the tool sends. Nothing that asks the node to sign, and no node admin method. */
const READ_METHODS = [
  "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getCode", "eth_getBalance", "eth_getTransactionCount", "eth_getStorageAt", "eth_call",
  "eth_estimateGas", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getLogs", "eth_accounts", "web3_clientVersion",
  "debug_traceCall", "debug_traceTransaction",
];
const SEND_METHODS = [...READ_METHODS, "eth_sendRawTransaction"];
const DEFAULTS = { factory: "auto", feeSchedule: "prague", gasMargin: 1.25, feeMultiplier: 2, receiptTimeout: 180, pollMs: 1000, finalityWait: 600 };
/** How many of the journal's transactions one batch reads again (two requests each, and the tag's block). */
const READ_AGAIN = 40;
/** The steps of the sample seed (its four files, bound at the root directory): --no-seed leaves them out. The root
 *  directory (G22.root) is always published: the web3:// gateway (R5) is bound to it. */
export const isSampleFile = (id) => id.startsWith("G22.") && id !== "G22.root";

const fail = (code, message, exitCode = EXIT.FAILURE, details) => { throw new FixtureError(code, message, exitCode, details); };
const usage = (code, message) => fail(code, message, EXIT.USAGE);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const n = (x) => BigInt(x).toLocaleString("en-US");
const eth = (wei) => formatEther(BigInt(wei));
/** A fee per gas in gwei, exactly: "715,000 gwei", "1.5 gwei". */
const gwei = (wei) => { const [i, f] = formatEther(BigInt(wei) * 10n ** 9n).split("."); return `${BigInt(i).toLocaleString("en-US")}${f ? `.${f}` : ""} gwei`; };
const hex = (x) => `0x${BigInt(x).toString(16)}`;
/** True when an error, or anything it wraps, is a failure to reach the node (rpcClient marks those). */
const unreachable = (e) => { for (let x = e; x; x = x.cause) if (x.transport) return x; return null; };

/** A loopback RPC URL: 127.0.0.0/8, ::1 or `localhost`, over http or https. Anything else is a network. A loopback
 *  host alone does not make a rehearsal: see `isDevNode`. */
export function isLoopback(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!["http:", "https:"].includes(u.protocol)) return false;
  const h = u.hostname.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}
/** A development node, by its own account of itself (web3_clientVersion): anvil ("anvil/v1.8.3") or Hardhat
 *  ("HardhatNetwork/2.22.1/…"). A loopback port can lead to a real network (a local node of that network, an SSH
 *  tunnel, a wallet's local RPC), so the rehearsal rules need both a loopback host and a node that says it is one of
 *  these two; a node that says anything else, or nothing, gets the rules for a network. */
export const isDevNode = (clientVersion) => typeof clientVersion === "string" && /^(anvil|hardhatnetwork)\//i.test(clientVersion.trim());
/** A path segment that looks like a provider's API key: 16 or more URL-safe characters. */
const KEY_LIKE = /[A-Za-z0-9_-]{16,}/;
/** The RPC URL as it may be written down, in a log or in a document: never credentials (user:password@), never a
 *  query, never a path that looks like a key. Off loopback the origin only, because a provider's path usually
 *  carries an API key; on loopback the origin and a short path. `withheld` names what was left out. */
export function safeRpc(url) {
  let u;
  try { u = new URL(url); } catch { return { url: null, withheld: [] }; }
  if (!isLoopback(url)) return { url: u.origin, withheld: ["path and query"] };
  const withheld = [];
  if (u.username || u.password) withheld.push("credentials");
  let path = u.pathname === "/" ? "" : u.pathname;
  if (KEY_LIKE.test(path)) { path = ""; withheld.push("path"); }
  if (u.search) withheld.push("query");
  return { url: `${u.origin}${path}`, withheld };
}
/** `safeRpc` as one line for a message. */
export function shownRpc(url) {
  const { url: safe, withheld } = safeRpc(url);
  return safe === null ? "(unparsable)" : `${safe}${withheld.length ? ` (${withheld.join(", ")} withheld)` : ""}`;
}

/** The signing key from `--key-file` or `EFS_DEPLOY_KEY`: 64 hex digits, with or without 0x. Never from argv, and
 *  no message of this tool contains it. */
export function readKey({ keyFile, env = process.env, optional = false }) {
  const fromEnv = env.EFS_DEPLOY_KEY;
  if (keyFile && fromEnv) usage("BAD_KEY", "give the key one way: --key-file or EFS_DEPLOY_KEY, not both");
  if (!keyFile && !fromEnv && optional) return null;
  if (!keyFile && !fromEnv) usage("BAD_KEY", "no signing key: set EFS_DEPLOY_KEY or pass --key-file PATH (the key is never read from the command line)");
  let text = fromEnv;
  if (keyFile) {
    const path = resolve(keyFile);
    let st;
    try { st = statSync(path); } catch (e) { usage("BAD_KEY", `--key-file ${path}: ${e.code ?? "unreadable"}`); }
    if (st.mode & 0o077) usage("BAD_KEY", `--key-file ${path} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
    if (keyFileCommittable(path)) usage("BAD_KEY", `--key-file ${path} is inside this repository and git does not ignore it, so it could be committed. Move it out of the repository (the documented place is ~/.config/efs/deploy.key, mode 600); a file named *.key is ignored by .gitignore. Nothing was read from it and nothing was sent.`);
    text = readFileSync(path, "utf8");
  }
  const key = text.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(key)) usage("BAD_KEY", `the signing key (${keyFile ? "--key-file" : "EFS_DEPLOY_KEY"}) is not 64 hex digits`);
  return `0x${key.toLowerCase()}`;
}

/** The mnemonic every anvil and hardhat node prints at start: its keys are public. */
export const PUBLIC_DEV_MNEMONIC = "test test test test test test test test test test test junk";
let publicDev = null;
/** The 20 addresses of PUBLIC_DEV_MNEMONIC (m/44'/60'/0'/0/0..19), derived on first use (about 2 s) and kept. Only
 *  addresses are kept; no key is ever printed. */
export const publicDevAddresses = () => (publicDev ??= new Set(Array.from({ length: 20 }, (_, i) => mnemonicToAccount(PUBLIC_DEV_MNEMONIC, { addressIndex: i }).address)));
/** True when `address` is one of the public anvil/hardhat accounts. */
export const isPublicDevAccount = (address) => !!address && publicDevAddresses().has(getAddress(address));

/** The environment for a child process: this one's, without the signing key and the RPC URL (it may carry an API
 *  key). */
export const childEnv = (env = process.env) => { const { EFS_DEPLOY_KEY: _k, EFS_DEPLOY_RPC: _r, ...rest } = env; return rest; };

/** True when `path` is inside this repository's worktree and git does not ignore it (`git check-ignore`): a key there
 *  could be committed. A path outside the worktree, or no git to ask, is allowed. */
export function keyFileCommittable(path, repoRoot = REPO_ROOT) {
  let real, top;
  try { real = realpathSync(path); top = realpathSync(repoRoot); } catch { return false; }
  if (!real.startsWith(top + sep)) return false;
  const r = spawnSync("git", ["-C", top, "check-ignore", "-q", "--", real], { stdio: "ignore", env: childEnv() });
  // 0: ignored; 1: not ignored; anything else (128: not a repository) or no git at all: allowed
  return r.error === undefined && r.status === 1;
}

/** Options checked before anything touches the network, and, for a loopback host, a second time once the node has
 *  answered web3_clientVersion (`node = {client}`): a rehearsal is a loopback host AND an anvil or Hardhat node.
 *  Until the node has been asked, a loopback host is taken for a rehearsal; a host that is not loopback never is. */
function checkOptions(o, node = null) {
  const need = (k, flag) => { if (o[k] === undefined || o[k] === null || o[k] === "") usage("USAGE", `${flag} is required`); };
  // `smoke`: the smoke send (smokeSend). It deploys nothing, so it has no Realm salt, no --out it must have, no
  // artifact set and no factory, and what the profile says of deploying is not asked; every other rule is this one
  const smoke = o.smoke === true;
  need("rpc", "--rpc (or the EFS_DEPLOY_RPC variable)");
  if (!smoke) need("realmSalt", "--realm-salt");
  if (!o.dryRun && !smoke) need("out", "--out");
  let url;
  try { url = new URL(o.rpc); } catch { usage("BAD_OPTION", "--rpc is not a URL"); }
  if (!["http:", "https:"].includes(url.protocol)) usage("BAD_OPTION", `--rpc must be http or https (got ${url.protocol})`);
  // Node's fetch refuses a URL with credentials, and its error repeats the whole URL: refused here, unshown
  if (url.username || url.password) usage("BAD_OPTION", `--rpc carries credentials (user:password@ before the host, not shown): a URL with credentials is not supported. Give the endpoint without them (a provider's key goes in the path, and EFS_DEPLOY_RPC keeps it out of the shell history). Nothing was fetched or sent.`);
  const loopbackHost = isLoopback(o.rpc);
  const rehearsal = loopbackHost && (node === null || isDevNode(node.client));
  const loopback = rehearsal; // every rule below that says "loopback" means a rehearsal
  // why the rules for a network apply here (null on a rehearsal), as the end of a sentence about the RPC
  const whyNetwork = rehearsal ? null : !loopbackHost ? "is not a loopback address"
    : `is a loopback address, but its node ${node.client ? `answers web3_clientVersion with ${JSON.stringify(String(node.client).slice(0, 80))}` : "does not answer web3_clientVersion"}, not as anvil or Hardhat, so it is treated as a network (a loopback port can lead to one: a local node, a tunnel, a wallet's RPC)`;
  const untouched = node === null ? "Nothing was fetched or sent." : "Nothing was sent.";
  // the one rule that keeps a rehearsal a rehearsal: no transaction leaves this machine without the long flag. (The
  // smoke send applies it itself, after it has printed what the transfer would cost: smokeSend.)
  if (!loopback && !o.dryRun && !o.live && !smoke) {
    fail("LIVE_NETWORK", `${shownRpc(o.rpc)} ${whyNetwork}: this would send transactions to a network. Nothing was sent. Rehearse on a local anvil first; to send for real, pass --${LIVE_FLAG}. --dry-run reads the chain and sends nothing.`, EXIT.USAGE);
  }
  if (o.replace && !o.resume) usage("BAD_OPTION", "--replace is used with --resume: it sends again, at the same nonce and a higher fee, a transaction an earlier run left pending");
  if (!loopback && o.verify === false) usage("BAD_OPTION", `--no-verify is refused on ${shownRpc(o.rpc)}: it ${whyNetwork}, and a deployment to a network is always verified before its manifest is written. Nothing was sent. Leave --no-verify out.`);
  const int = (v, flag, { min = 0 } = {}) => {
    const x = Number(v);
    if (!Number.isSafeInteger(x) || x < min) usage("BAD_OPTION", `${flag} must be an integer ≥ ${min} (got ${JSON.stringify(v)})`);
    return x;
  };
  const num = (v, flag, { min }) => {
    const x = Number(v);
    if (!Number.isFinite(x) || x < min) usage("BAD_OPTION", `${flag} must be a number ≥ ${min} (got ${JSON.stringify(v)})`);
    return x;
  };
  const given = (v) => v !== undefined && v !== null;
  // the chain profile (chains/*.json): named by --chain, else found by --chain-id. It replaces the tables this tool
  // kept before (the networks it may deploy to, and what it knew of particular chains)
  let profile = null;
  if (given(o.chain)) {
    try { profile = loadChain(String(o.chain)); } catch (e) { usage("BAD_OPTION", `--chain ${o.chain}: ${e.message}. ${untouched}`); }
  }
  if (!given(o.chainId) && !profile) usage("USAGE", "--chain NAME or --chain-id N is required");
  const chainId = given(o.chainId) ? int(o.chainId, "--chain-id", { min: 1 }) : profile.chainId;
  if (profile && profile.chainId !== chainId) usage("BAD_OPTION", `--chain ${o.chain} is chain ${profile.chainId} (${profile.file}), not --chain-id ${chainId}. ${untouched}`);
  if (!profile) {
    try { profile = chainById(chainId); } catch (e) { usage("BAD_OPTION", `the chain profiles in chains/ cannot be read: ${e.message}. ${untouched}`); }
  }
  // a deployment to a network goes only to a chain with a profile; anything else, Ethereum mainnet first of all, is
  // refused before anything is fetched (eth_chainId must then answer the same id). realNetwork is a label: it is
  // not read here or anywhere else
  if (!loopback && !profile) usage("BAD_OPTION", `--chain-id ${chainId} is refused on ${shownRpc(o.rpc)}${loopbackHost ? `, which ${whyNetwork}` : ""}: a deployment to a network needs the chain's profile in chains/, and no profile names chain ${chainId} (the profiles: ${knownChains()}). ${untouched}`);
  // off a rehearsal only a reviewed profile may be used: a file of this checkout's chains/ (a copy elsewhere could
  // name any chain id, target or cap), that says it may be deployed to, and whose factory is there. Main allowed exactly
  // two networks and refused every other here, before anything was fetched; these three keep it that strict. The
  // factory rule holds until the registry takes its factory as a constructor value (docs/design/compat-targets.md
  // section 9), whatever --factory or --stop-after say: a run that cannot finish must not start
  if (!loopback && !isCommittedChain(profile.file)) usage("BAD_OPTION", `--chain ${o.chain} is refused on ${shownRpc(o.rpc)}${loopbackHost ? `, which ${whyNetwork}` : ""}: ${profile.file} is not a file of this checkout's chains/ directory, and a deployment to a network uses only a reviewed profile there (${knownChains()}). A path to a profile elsewhere is for a rehearsal. ${untouched}`);
  if (!loopback && !smoke) {
    const why = networkRefusal(profile, { factory: o.factory, stopAfter: o.stopAfter });
    if (why) usage("BAD_OPTION", `chain ${chainId} (${profile.name}) is refused on ${shownRpc(o.rpc)}${loopbackHost ? `, which ${whyNetwork}` : ""}: ${why}. ${untouched}`);
  }
  if (!loopback && (o.testKill || o.testNoDebug || (o.testEstimateCap !== undefined && o.testEstimateCap !== null))) usage("BAD_OPTION", `EFS_DEPLOY_TEST_KILL, EFS_DEPLOY_TEST_NO_DEBUG and EFS_DEPLOY_TEST_ESTIMATE_CAP are switches for the tests, on a rehearsal only (a loopback RPC whose node is anvil or Hardhat); ${shownRpc(o.rpc)} ${whyNetwork}. Unset them. ${untouched}`);
  // off a rehearsal a flag may not contradict the profile: the profile is what was reviewed. On a rehearsal the flags
  // override it (a fork of Testnet 5 priced as another schedule, say)
  const against = (flag, value, fact, what) => {
    if (!loopback && given(value) && value !== fact) usage("BAD_OPTION", `${flag} ${value} contradicts chains/${profile.shortName}.json, whose ${what} is ${fact}: on ${shownRpc(o.rpc)}, which ${whyNetwork}, the chain profile decides. Leave ${flag} out (or correct the profile, which is reviewed like code). ${untouched}`);
  };
  if (profile) {
    against("--fee-schedule", o.feeSchedule, profile.schedule, "fee schedule");
    against("--hardfork", o.hardfork, profile.hardfork, "hardfork");
    if (o.fixedBaseFee && profile.feeModel.kind !== "fixedBaseFee") against("--fixed-base-fee", "given", "not given", `fee model ${profile.feeModel.kind}, so --fixed-base-fee`);
    if (given(o.priorityFee) && profile.feeModel.kind === "fixedBaseFee") against("--priority-fee", o.priorityFee, "none", "fee model fixedBaseFee (no tip), so --priority-fee");
  }
  if (given(o.stopAfter) && !/^[A-Za-z0-9.]+$/.test(String(o.stopAfter))) usage("BAD_OPTION", `--stop-after takes a step id such as R4 (got ${JSON.stringify(o.stopAfter)})`);
  if (given(o.owner) && !/^0x[0-9a-fA-F]{40}$/.test(o.owner)) usage("BAD_OPTION", `--owner must be an address (got ${/[0-9a-fA-F]{64}/.test(o.owner) ? "64 hex digits, not shown: a key is never given on the command line" : JSON.stringify(o.owner)})`);
  if (!smoke && !/^0x[0-9a-fA-F]{64}$/.test(o.realmSalt)) usage("BAD_OPTION", `--realm-salt must be 0x + 64 hex digits (got ${JSON.stringify(o.realmSalt)})`);
  const factory = o.factory && o.factory !== "auto" ? o.factory : profile ? profile.factory.name : DEFAULTS.factory;
  if (factory !== "auto" && !FACTORIES[factory] && !/^0x[0-9a-fA-F]{40}$/.test(factory)) usage("BAD_OPTION", `--factory must be auto, ${Object.keys(FACTORIES).join(", ")} or an address (got ${JSON.stringify(factory)})`);
  const feeSchedule = o.feeSchedule ?? profile?.schedule ?? DEFAULTS.feeSchedule;
  if (!GAS_SCHEDULES[feeSchedule]) usage("BAD_OPTION", `--fee-schedule must be one of ${Object.keys(GAS_SCHEDULES).join(", ")} (got ${JSON.stringify(feeSchedule)})`);
  const ownSchedule = profile !== null && feeSchedule === profile.schedule;
  const fixedFlag = o.fixedBaseFee !== undefined && o.fixedBaseFee !== null && o.fixedBaseFee !== false;
  const fixed = fixedFlag || (ownSchedule && profile.feeModel.kind === "fixedBaseFee" && !given(o.priorityFee));
  if (fixedFlag && o.priorityFee !== undefined) usage("BAD_OPTION", "--fixed-base-fee sends with no tip; it cannot be combined with --priority-fee");
  // --fixed-base-fee alone, or with the fee the operator believes the chain has, in wei
  let statedBaseFee = null;
  if (fixedFlag && o.fixedBaseFee !== true) {
    if (!/^[0-9]+$/.test(String(o.fixedBaseFee))) usage("BAD_OPTION", `--fixed-base-fee takes no value or a fee in wei (got ${JSON.stringify(o.fixedBaseFee)})`);
    statedBaseFee = BigInt(o.fixedBaseFee);
  }
  // the cap: --tx-gas-cap, else the profile's when the run prices the profile's schedule, else the schedule's
  // protocol cap (EIP-7825's 2^24 on prague and amsterdam; none on shanghai)
  const capOfProfile = ownSchedule ? profile.txGasCap.cap : null;
  const txGasCap = given(o.txGasCap) ? int(o.txGasCap, "--tx-gas-cap", { min: 21000 }) : capOfProfile ?? GAS_SCHEDULES[feeSchedule].txGasCap;
  const txGasCapSource = given(o.txGasCap) ? "--tx-gas-cap" : txGasCap === null ? null : capOfProfile !== null ? `chains/${profile.shortName}.json` : `the protocol cap of the ${feeSchedule} schedule`;
  const chainCap = profile?.txGasCap ?? null;
  if (!loopback && chainCap?.protocol && txGasCap !== null && txGasCap > chainCap.cap) usage("BAD_OPTION", `--tx-gas-cap ${n(txGasCap)} is above ${profile.name}'s protocol cap ${n(chainCap.cap)} (EIP-7825): every node refuses such a transaction. ${untouched}`);
  const txGasCeiling = given(o.txGasCeiling) ? int(o.txGasCeiling, "--tx-gas-ceiling", { min: 21000 }) : chainCap?.toolCeiling ?? null;
  // the ceiling may be raised, never past what the chain itself accepts (the profile's chainLimit), off a rehearsal
  if (!loopback && given(o.txGasCeiling) && chainCap?.chainLimit && txGasCeiling > chainCap.chainLimit) usage("BAD_OPTION", `--tx-gas-ceiling ${n(txGasCeiling)} is above ${profile.name}'s own per-transaction limit ${n(chainCap.chainLimit)} (chains/${profile.shortName}.json txGasCap.chainLimit): the chain refuses such a transaction. ${untouched}`);
  if (txGasCeiling !== null && txGasCap !== null && txGasCap > txGasCeiling) {
    usage("BAD_OPTION", `--tx-gas-cap ${n(txGasCap)} is above the ceiling ${n(txGasCeiling)} (${given(o.txGasCeiling) ? "--tx-gas-ceiling" : `this tool's ceiling on ${profile.name} (chains/${profile.shortName}.json txGasCap.toolCeiling)${chainCap.chainLimit ? `: the chain refuses above ${n(chainCap.chainLimit)}` : ""}, and nothing above ${n(txGasCeiling)} is planned until a real transaction has proved inclusion; --tx-gas-ceiling raises it`}). Nothing was sent.`);
  }
  if (txGasCap === null && !smoke) usage("BAD_OPTION", `${profile ? `${profile.name}: ` : ""}--tx-gas-cap is required: the ${feeSchedule} schedule has no protocol cap${profile ? ` and chains/${profile.shortName}.json names none${chainCap.toolCeiling ? ` (at most ${n(chainCap.toolCeiling)})` : ""}` : ""}, and the node is not trusted to refuse an over-size estimate, so the tool must hold the limit itself`);
  // the artifact set: off a rehearsal, the committed release artifacts of the profile's target (artifacts/<target>/),
  // each unit checked against release/release.json, so that the manifest's release digest is true of what was
  // deployed; a rehearsal keeps --artifacts, $EFS_ARTIFACTS_DIR, else the build of the profile's target (out/ when
  // there is no profile). Either way a set built for another target than the profile's is refused
  let artifacts = o.artifacts;
  if (smoke) artifacts = null; // one transfer creates no contract: no artifact set is read
  else if (!loopback) {
    const committed = committedArtifacts(profile.target);
    const chosen = o.artifacts ?? process.env.EFS_ARTIFACTS_DIR ?? committed;
    if (resolve(REPO_ROOT, chosen) !== committed) usage("BAD_OPTION", `${o.artifacts ? `--artifacts ${o.artifacts}` : `$EFS_ARTIFACTS_DIR (${chosen})`} is refused on ${shownRpc(o.rpc)}: it ${whyNetwork}, and a deployment to a network is made only from this checkout's committed ${artifactsDirOf(profile.target)}/ directory (the ${profile.target} target of chains/${profile.shortName}.json), each unit checked against release/release.json, so that the release digest in the manifest is true of what was deployed. Nothing was sent. Leave --artifacts out${o.artifacts ? "" : " and unset EFS_ARTIFACTS_DIR"}.`);
    artifacts = committed;
  } else if (!given(artifacts) && !process.env.EFS_ARTIFACTS_DIR && profile) artifacts = join(REPO_ROOT, outOf(profile.target));
  let artifactTarget = null;
  const artifactDir = smoke ? null : artifacts ?? process.env.EFS_ARTIFACTS_DIR ?? null;
  if (artifactDir !== null && existsSync(resolve(REPO_ROOT, artifactDir))) artifactTarget = artifactTargetOf(artifactDir);
  if (!smoke && profile && artifactTarget !== profile.target && (!loopback || artifactTarget !== null)) {
    usage("ARTIFACT_TARGET", `${artifactDir ?? "the artifact set"} ${artifactTarget === null ? "does not say which target it was built for" : `was built for the ${artifactTarget} target`}, and chains/${profile.shortName}.json runs the ${profile.target} target: its bytes ${artifactTarget === "prague" && profile.target === "shanghai" ? "use opcodes the chain does not have" : "are not the ones this chain is deployed with"}. ${untouched} ${loopback ? `Build the ${profile.target} target (${outOf(profile.target)}/) or pass its --artifacts.` : `Regenerate ${artifactsDirOf(profile.target)}/ (tools/README.md).`}`);
  }
  // the gas-model pair: a combination that is not one of the measured pairs (tools/targets.mjs PAIRS) is a local
  // rehearsal only; no manifest or gas table ever names it as a pair
  const target = profile?.target ?? artifactTarget;
  // when a mined step is done (the header; docs/design/node-guard.md): the chain profile's written rule. A rehearsal is
  // a local chain whatever profile it is dressed as, and runs by chains/local.json's rule; --finality rehearses
  // another rule there. Off a rehearsal the profile decides, and only the length of a wait can be set
  let askedRule = null;
  if (given(o.finality)) {
    const v = String(o.finality);
    if (v === "final") askedRule = { rule: "final" };
    else if (/^(0|[1-9][0-9]*)$/.test(v) && Number.isSafeInteger(Number(v))) askedRule = { rule: "depth", blocks: Number(v) };
    else usage("BAD_OPTION", `--finality takes "final" (a step is done when the finalized block is at or past its receipt's block) or a confirmation depth in blocks (got ${JSON.stringify(o.finality)})`);
  }
  const waitAsked = given(o.finalityWait) ? num(o.finalityWait, "--finality-wait", { min: 0 }) : null;
  let finality;
  if (loopback) {
    let local;
    try { local = loadChain("local"); } catch (e) { usage("BAD_OPTION", `chains/local.json, whose finality rule every rehearsal runs by, cannot be read: ${e.message}. ${untouched}`); }
    finality = askedRule ? { ...askedRule, source: "--finality (a rehearsal)", reason: "asked for on the command line" } : { ...local.finality, source: "chains/local.json (a rehearsal is a local chain)", reason: local.notes.finality };
  } else {
    const stated = profile.finality;
    if (askedRule && (askedRule.rule !== stated.rule || (askedRule.blocks ?? null) !== (stated.blocks ?? null))) usage("BAD_OPTION", `--finality ${o.finality} contradicts chains/${profile.shortName}.json, whose finality rule is ${ruleWords(stated)}: on ${shownRpc(o.rpc)}, which ${whyNetwork}, the chain profile decides. Leave --finality out (--finality-wait sets how long one wait may last). ${untouched}`);
    finality = { ...stated, source: `chains/${profile.shortName}.json`, reason: profile.notes.finality };
  }
  finality.waitMs = Math.round(1000 * (waitAsked ?? finality.waitSeconds ?? DEFAULTS.finalityWait));
  if (!smoke && !loopback && !PAIRS[pairKey(target ?? "?", feeSchedule)]) usage("UNMEASURED_PAIR", `target ${target ?? "(unknown)"} on the ${feeSchedule} schedule is not a measured pair (${Object.keys(PAIRS).join(", ")}); a network deployment runs only a measured pair (chains/<name>.json names one)`);
  return {
    ...o, artifacts, chainId, loopbackHost, rehearsal, whyNetwork, finality, factory, feeSchedule, hardfork: o.hardfork ?? (ownSchedule ? profile.hardfork : feeSchedule), profile,
    target, owner: given(o.owner) ? getAddress(o.owner) : null, realmSalt: smoke ? null : o.realmSalt.toLowerCase(), seed: o.seed !== false, stopAfter: given(o.stopAfter) ? String(o.stopAfter) : null,
    fixedBaseFee: fixed, statedBaseFee, txGasCap, txGasCeiling, txGasCapSource,
    gasMargin: o.gasMargin === undefined ? DEFAULTS.gasMargin : num(o.gasMargin, "--gas-margin", { min: 1 }),
    feeMultiplier: o.feeMultiplier === undefined ? DEFAULTS.feeMultiplier : num(o.feeMultiplier, "--fee-multiplier", { min: 1 }),
    priorityFee: o.priorityFee === undefined ? null : BigInt(int(o.priorityFee, "--priority-fee")),
    receiptTimeoutMs: 1000 * (o.receiptTimeout === undefined ? DEFAULTS.receiptTimeout : num(o.receiptTimeout, "--receipt-timeout", { min: 1 })),
    pollMs: o.pollMs === undefined ? (rehearsal ? 50 : DEFAULTS.pollMs) : int(o.pollMs, "--poll-ms", { min: 10 }),
    out: o.out ? resolve(o.out) : null,
    testEstimateCap: given(o.testEstimateCap) ? int(o.testEstimateCap, "EFS_DEPLOY_TEST_ESTIMATE_CAP", { min: 21000 }) : null,
  };
}

// ---- rules a deployment and the smoke send share -------------------------------------------------------------------

/** A key everyone holds is fine on a local chain and never signs on a network: checked before anything is fetched, on
 *  a dry run too, and again once a loopback node has said it is not anvil or Hardhat. `who` names the key ("the
 *  signing key", "--owner"); `so` says what anyone could then do. */
function publicKeyRefusal(o, address, who, so) {
  if (!o.rehearsal && isPublicDevAccount(address)) usage("PUBLIC_KEY", `${who} ${address} is one of the 20 public anvil/hardhat accounts (the mnemonic "${PUBLIC_DEV_MNEMONIC}"): anyone holds this key, ${so}. ${shownRpc(o.rpc)} ${o.whyNetwork}; nothing was sent. Use a key of your own (tools/RELEASE.md "The network deployer").`);
}
/** A chain whose rule for "done" is not decided takes no run that would send; a dry run only reads. */
export function finalityRefusal(o, untouched) {
  if (o.finality.rule === "undecided" && !o.dryRun) usage("FINALITY_UNDECIDED", `chain ${o.chainId} is refused on ${shownRpc(o.rpc)}: ${o.finality.source} states no rule yet for when a mined step is done (finality.rule undecided), and a run that would send needs one. The confirmation depth must be decided and written there, reviewed like code, before anyone deploys to this chain. ${untouched} --dry-run reads the chain and sends nothing, and a rehearsal on a local anvil runs by chains/local.json's rule. The profile's note: ${o.finality.reason}`);
}
/** The chain is the one named (eth_chainId), and what the node calls itself (web3_clientVersion; null when it does
 *  not say). The first two requests of every run. */
async function nodeIdentity(rpc, o) {
  let chainHex;
  try { chainHex = await rpc.call("eth_chainId"); } catch (e) { fail(e.transport ? "NODE_UNREACHABLE" : "RPC", `eth_chainId at ${shownRpc(o.rpc)}: ${e.cause?.code ?? e.message}`); }
  if (Number(chainHex) !== o.chainId) fail("CHAIN_ID", `--chain-id is ${o.chainId}, but ${shownRpc(o.rpc)} answers chain ${Number(chainHex)}. Nothing was sent.`, EXIT.MISMATCH, { expected: o.chainId, got: Number(chainHex) });
  return rpc.call("web3_clientVersion").then((v) => (typeof v === "string" ? v : null), (e) => { if (e.transport) throw e; return null; });
}
/** How long one wait for final may last, and who said so. */
export const waitWordsOf = (fin, asked) => `${Math.round(fin.waitMs / 100) / 10} s (${asked !== undefined && asked !== null ? "--finality-wait" : fin.waitSeconds !== undefined ? fin.source : "the tool's default"})`;

// ---- the factory ---------------------------------------------------------------------------------------------------

/** The CREATE2 factory this deployment goes through, found on the chain. Its runtime code hash is compared with the
 *  pinned value (tools/deploy-plan.mjs FACTORIES) before anything else happens; the tool never creates a factory. */
export async function findFactory(rpc, choice, { profile = null, log = () => {} } = {}) {
  const at = async (f) => {
    const code = await rpc.call("eth_getCode", [f.address, "latest"]);
    return { ...f, present: code !== "0x", runtimeCodehash: code === "0x" ? null : keccak256(code), pinnedRuntimeCodehash: f.runtimeCodehash, runtimeBytes: size(code) };
  };
  const wrong = (f) => fail("FACTORY_CODE", `the factory at ${f.address} (${f.kind}) holds ${f.runtimeBytes} bytes of code with hash ${f.runtimeCodehash}; the pinned runtime hashes to ${f.pinnedRuntimeCodehash}. Nothing was sent.`, EXIT.FAILURE, { factory: f });
  if (choice === "auto") {
    const seen = [];
    for (const f of [FACTORIES.arachnid, FACTORIES.safe]) {
      const found = await at(f);
      seen.push(found);
      if (!found.present) continue;
      if (found.runtimeCodehash !== found.pinnedRuntimeCodehash) wrong(found);
      return { ...found, selection: "auto" };
    }
    fail("FACTORY_MISSING", `no CREATE2 factory on this chain: neither Arachnid's proxy (${FACTORIES.arachnid.address}) nor the Safe singleton factory (${FACTORIES.safe.address}) holds code. Arachnid's is created by a presigned transaction that offers 100 gwei a gas, so it can be mined only where the base fee is at or below that; Safe's is created per chain by Safe (github.com/safe-global/safe-singleton-factory). Nothing was sent.`, EXIT.FAILURE, { seen });
  }
  const found = await at(factoryOf(choice));
  const fromProfile = profile !== null && choice === profile.factory.name;
  if (profile && !fromProfile) log(`efs-deploy: NOTE: ${profile.name}: --factory ${choice}, not the ${profile.factory.name} factory chains/${profile.shortName}.json names; the addresses differ from a deployment through that one.`);
  if (!found.present) fail("FACTORY_MISSING", `${fromProfile ? `chains/${profile.shortName}.json names the ${choice} factory, but` : `--factory ${choice}:`} ${found.address} holds no code on this chain${fromProfile && profile.factory.presence !== "present" ? ` (the profile says its presence is ${profile.factory.presence})` : ""}. Nothing was sent.`, EXIT.FAILURE, { factory: found });
  if (found.runtimeCodehash !== found.pinnedRuntimeCodehash) wrong(found);
  return { ...found, selection: fromProfile ? `chains/${profile.shortName}.json` : choice };
}

// ---- fees ----------------------------------------------------------------------------------------------------------

/** The fee one transaction offers, from the chain as it is now. EIP-1559 when the latest block has a base fee:
 *  maxFeePerGas = base fee × multiplier + tip; with `fixedBaseFee` (a chain whose base fee never moves) maxFeePerGas
 *  is the base fee read at the start and the tip is 0. Legacy `gasPrice` (eth_gasPrice) when there is no base fee. */
export async function feeReader(rpc, o) {
  const baseOf = async () => {
    const b = await rpc.call("eth_getBlockByNumber", ["latest", false]);
    return { number: Number(b.number), gasLimit: BigInt(b.gasLimit), baseFee: b.baseFeePerGas === undefined || b.baseFeePerGas === null ? null : BigInt(b.baseFeePerGas) };
  };
  const first = await baseOf();
  let tip = 0n;
  let tipNote = null;
  if (first.baseFee !== null && !o.fixedBaseFee) {
    // on a network the tip is the operator's choice: a public node may answer a few wei, and a tip of 0 may never be
    // included; a usage error, before anything is sent
    if (!o.rehearsal && o.priorityFee === null) usage("BAD_OPTION", `${shownRpc(o.rpc)} ${o.whyNetwork}, and its blocks carry a base fee: --priority-fee WEI is required (the tip every transaction offers, in wei; 1 gwei, --priority-fee 1000000000, is a sensible value for Sepolia). Nothing was sent.`);
    if (o.priorityFee !== null) tip = o.priorityFee;
    else {
      tip = await rpc.call("eth_maxPriorityFeePerGas").then(BigInt, (e) => { if (e.transport) throw e; return null; });
      if (tip === null) { tip = 0n; tipNote = "none: the node has no eth_maxPriorityFeePerGas, so the tip is 0 (--priority-fee WEI sets it)"; }
    }
  }
  if (first.baseFee === null && o.fixedBaseFee) usage("BAD_OPTION", "--fixed-base-fee: this chain's blocks carry no base fee");
  // a fixed base fee is still read from the chain (it changes by runtime upgrade): the offer is the larger of what
  // the chain reports and what was stated, never the stated value alone; the cost is at what the chain reports
  const fixedOffer = o.fixedBaseFee ? (o.statedBaseFee !== null && o.statedBaseFee > first.baseFee ? o.statedBaseFee : first.baseFee) : null;
  const scale = (x) => (x * BigInt(Math.round(o.feeMultiplier * 1000))) / 1000n;
  const of = async (block) => {
    if (block.baseFee === null) {
      const gasPrice = BigInt(await rpc.call("eth_gasPrice"));
      return { mode: "legacy", gasPrice, expected: gasPrice, ceiling: gasPrice, tx: { type: "legacy", gasPrice } };
    }
    if (o.fixedBaseFee) {
      if (block.baseFee > fixedOffer) fail("BASE_FEE_MOVED", `--fixed-base-fee was given, but the base fee is now ${block.baseFee} wei (${gwei(block.baseFee)}, block ${block.number}), above the ${fixedOffer} wei (${gwei(fixedOffer)}) this run offers; a transaction would not be mined. A fixed base fee changes at a runtime upgrade: run again with --resume to read the new one.`);
      return { mode: "fixed-base-fee", baseFee: first.baseFee, stated: o.statedBaseFee, expected: first.baseFee, ceiling: fixedOffer, tx: { type: "eip1559", maxFeePerGas: fixedOffer, maxPriorityFeePerGas: 0n } };
    }
    const max = scale(block.baseFee) + tip;
    return { mode: "eip1559", baseFee: block.baseFee, tip, multiplier: o.feeMultiplier, expected: block.baseFee + tip, ceiling: max, tx: { type: "eip1559", maxFeePerGas: max, maxPriorityFeePerGas: tip } };
  };
  const tipSource = first.baseFee === null ? "legacy gasPrice" : o.fixedBaseFee ? "0 (--fixed-base-fee)" : o.priorityFee !== null ? "--priority-fee" : tipNote ?? "the node's eth_maxPriorityFeePerGas (--priority-fee WEI sets it)";
  return { first, tipSource, start: await of(first), now: async () => { const b = await baseOf(); return { block: b, fee: await of(b) }; } };
}

// ---- gas: the limit of one transaction -----------------------------------------------------------------------------

/**
 * The gas limit to sign for one transaction, or a refusal. The SDK's rule (sdk-v2 packages/sdk/src/actions/
 * gaslimit.ts `gasLimitOf`), so a deployment and the SDK's sends size limits the same way:
 *   - not a reservoir schedule (prague, shanghai): one budget. EIP-7825 (or the chain) caps the gas limit itself.
 *     The limit is the estimate × margin, or the cap when that is lower and the bare estimate fits; an estimate
 *     above the cap is refused. The cap is never above the block gas limit.
 *   - a reservoir schedule (amsterdam, EIP-8037): the cap bounds execution gas only; whatever the limit holds above
 *     2^24 is the reservoir that state gas is drawn from first. The step's state gas (`state`: fresh slots, created
 *     accounts and code deposit at the EIP-8037 prices; a rewrite is execution gas) and, where a measurement of the
 *     same step exists, its execution and total gas (`model`) give
 *       execution = max(estimate − state, model.execution)   the smallest reading the estimate allows, floored by
 *                                                             the measurement, so an estimate that leaves out state
 *                                                             gas cannot hide an overrun;
 *       total     = max(estimate, model.total).
 *     Refused when execution > cap or total > the ceiling (the block gas limit, and 2^32 − 1). Otherwise
 *       limit = max(estimate × margin, total × 1.15); once above the cap, at least cap + 1.15 × state, so the
 *     reservoir alone holds the state gas and execution keeps the whole cap; at most the ceiling. Never clamped at
 *     the cap: a contract deployment pays 1,530 gas a byte of state gas, legally above 2^24.
 * Returns {ok: true, gas, rule, execution?, state?} or {ok: false, bound, detail, execution?}.
 */
export function gasLimitFor({ reservoir, cap, blockGasLimit, estimate, margin, state = null, model = null }) {
  const e = BigInt(estimate);
  const up = (x, f) => (BigInt(x) * BigInt(Math.round(f * 1000)) + 999n) / 1000n;
  const margined = up(e, margin);
  const block = BigInt(blockGasLimit);
  if (!reservoir) {
    const c = cap !== null && cap !== undefined && BigInt(cap) < block ? BigInt(cap) : block;
    const which = c === block ? "the block gas limit" : "the cap";
    if (e > c) return { ok: false, bound: c, detail: `it needs an estimated ${n(e)} gas, and one transaction may carry ${n(c)} (${which})` };
    return { ok: true, gas: margined > c ? c : margined, rule: margined > c ? `the estimate × ${margin} is above ${which}; ${which}, which the bare estimate fits` : `the estimate × ${margin}` };
  }
  const c = BigInt(cap ?? EIP7825_CAP);
  const ceiling = block < TX_GAS_HARD_MAX ? block : TX_GAS_HARD_MAX;
  const st = BigInt(state ?? 0);
  const execution = [e > st ? e - st : 0n, BigInt(model?.execution ?? 0)].reduce((x, y) => (x > y ? x : y));
  const total = [e, BigInt(model?.total ?? 0)].reduce((x, y) => (x > y ? x : y));
  if (execution > c) return { ok: false, bound: c, execution, detail: `its execution part is about ${n(execution)} gas (estimate ${n(e)} less ${n(st)} of state gas${model?.execution ? `, at least the ${n(model.execution)} measured` : ""}), above the ${n(c)} cap that EIP-7825 sets on execution gas` };
  if (total > ceiling) return { ok: false, bound: ceiling, execution, detail: `it needs about ${n(total)} gas in all, and no transaction here may carry more than ${n(ceiling)} (the block gas limit)` };
  let gas = [margined, up(total, 1.15)].reduce((x, y) => (x > y ? x : y));
  if (gas > c) { const floor = c + up(st, 1.15); if (floor > gas) gas = floor; }
  const clamped = gas > ceiling;
  return { ok: true, gas: clamped ? ceiling : gas, execution, state: st, rule: `reservoir: max(estimate × ${margin}, total × 1.15)${gas > c ? `, at least ${n(c)} + 1.15 × state` : ""}, never clamped at the ${n(c)} execution cap${clamped ? "; the block gas limit" : ""}` };
}

/** The state gas a call would draw, from the node's simulation of it (debug_traceCall with prestateTracer in diff
 *  mode), counted like stateGasOf. Null when the node does not serve it (most public endpoints do not). */
export async function simulatedStateGas(rpc, call, schedule = GAS_SCHEDULES.amsterdam) {
  let t;
  try { t = await rpc.call("debug_traceCall", [call, "latest", { tracer: "prestateTracer", tracerConfig: { diffMode: true } }]); } catch (e) { if (e.transport || e.guard) throw e; return null; }
  return countStateGas(t, schedule, "simulated (debug_traceCall prestateTracer)");
}

/** The contracts a creation step creates besides its own, which the plan's `runtimeBytes` does not hold. One today:
 *  TopicWordRule's constructor creates its context table (tools/efs-fixture.mjs TOPIC_CONTEXT_TABLE), a second
 *  account with its own code deposit. A step with no `contract` (efs-upgrade's units) has none. */
export const nestedCreations = (step) => (step.kind === "CREATE2" && step.contract === TOPIC_CONTEXT_TABLE.creator ? [{ what: "its context table", runtimeBytes: TOPIC_CONTEXT_TABLE.runtimeBytes }] : []);

/** A lower bound on a step's state gas from the plan alone: a creation's account and code deposit, and the same
 *  for every contract its constructor creates (nestedCreations). For TopicWordRule that is the whole of what a
 *  measured run draws (deploy/gas-amsterdam.json G10.10: 2 accounts, 29,006 code bytes). */
export function staticStateGas(step, schedule = GAS_SCHEDULES.amsterdam) {
  if (step.kind !== "CREATE2") return { stateGas: 0, basis: "no static bound for a call" };
  const nested = nestedCreations(step);
  const bytes = step.runtimeBytes + nested.reduce((a, x) => a + x.runtimeBytes, 0);
  return { stateGas: (1 + nested.length) * schedule.newAccount.stateGas + bytes * schedule.codeDepositPerByte.stateGas, basis: nested.length ? `the plan: its account and code deposit, and ${nested.map((x) => x.what).join(", ")}` : "the plan: one account and its code deposit" };
}

function countStateGas(t, schedule, basis) {
  if (!t?.pre || !t?.post) return null;
  const zero = (v) => v === undefined || v === null || /^0x0*$/.test(v);
  let freshSlots = 0, accounts = 0, codeBytes = 0;
  for (const [addr, post] of Object.entries(t.post)) {
    const pre = t.pre[addr] ?? {};
    if (post.code && post.code !== "0x" && (!pre.code || pre.code === "0x")) { accounts++; codeBytes += (post.code.length - 2) / 2; }
    for (const [slot, v] of Object.entries(post.storage ?? {})) if (!zero(v) && zero(pre.storage?.[slot])) freshSlots++;
  }
  const stateGas = freshSlots * schedule.freshSlot.stateGas + accounts * schedule.newAccount.stateGas + codeBytes * schedule.codeDepositPerByte.stateGas;
  return { stateGas, freshSlots, accounts, codeBytes, basis };
}

/** State gas a mined transaction drew under EIP-8037, from the node's state diff (debug_traceTransaction with
 *  prestateTracer in diff mode): fresh storage slots × 97,920, created accounts × 183,600, deployed code bytes ×
 *  1,530 (GAS_SCHEDULES.amsterdam). A computation from the diff, not a figure the chain reports: receipts carry no
 *  state gas. Best effort: null when the node does not serve the trace. */
export async function stateGasOf(rpc, hash, schedule = GAS_SCHEDULES.amsterdam) {
  let t;
  try { t = await rpc.call("debug_traceTransaction", [hash, { tracer: "prestateTracer", tracerConfig: { diffMode: true } }]); } catch (e) { if (e.transport) throw e; return null; }
  return countStateGas(t, schedule, "computed from the state diff (debug_traceTransaction prestateTracer)");
}

// ---- gas: the estimate before anything is sent ---------------------------------------------------------------------

/** What a step cannot cost less than: the intrinsic gas of its calldata and, for a CREATE2, the creation and the code
 *  deposit at the schedule's price, its own and those of the contracts its constructor creates (nestedCreations).
 *  Used only for a step the reference has no measurement for. */
export function lowerBound(step, like) {
  if (!step.data) return 21000;
  const bytes = Buffer.from(step.data.slice(2), "hex");
  let gas = 21000;
  for (const b of bytes) gas += b === 0 ? 4 : 16;
  if (step.kind === "CREATE2") {
    const s = GAS_SCHEDULES[like];
    for (const made of [step, ...nestedCreations(step)]) gas += 32000 + s.newAccount.stateGas + made.runtimeBytes * (s.codeDepositPerByte.executionGas + s.codeDepositPerByte.stateGas);
  }
  return gas;
}

/** Per-step gas from an earlier run of the same plan: this tool's gas-table.json, a fixture journal (fixture.json)
 *  or gas/report.json (its `fixtureReceipts.journal`: the fixture's receipts on the release's default plan). */
export function readReference(path, plan) {
  const j = JSON.parse(readFileSync(path, "utf8"));
  const rows = j.schema === GAS_TABLE_SCHEMA ? j.steps : j.fixtureReceipts?.journal ?? j.journal;
  assert.ok(Array.isArray(rows), `${path}: no per-step gas (expected a gas-table.json, a fixture.json or gas/report.json)`);
  const out = new Map();
  const split = new Map();
  const stale = [];
  for (const r of rows) {
    if (r.gasUsed === null || r.gasUsed === undefined) continue;
    // a creation measured for other code is no measurement of this one (the size of the code decides its cost)
    const step = plan?.steps.find((x) => x.id === r.id);
    if (step?.kind === "CREATE2" && r.runtimeBytes !== undefined && (r.contract !== step.contract || r.runtimeBytes !== step.runtimeBytes)) { stale.push(r.id); continue; }
    out.set(r.id, (out.get(r.id) ?? 0) + Number(r.gasUsed));
    if (r.stateGas !== null && r.stateGas !== undefined) split.set(r.id, { total: Number(r.gasUsed), execution: Number(r.executionGas), state: Number(r.stateGas) });
  }
  return { path, schedule: j.schema === GAS_TABLE_SCHEMA ? j.chain?.feeSchedule ?? null : "prague", steps: out, split, stale, measuredAt: j.measuredAt ?? null, releaseDigest: j.releaseDigest ?? null, splitRefused: null };
}
/** sha256(release/release.json) of this checkout, the same value the deployment manifest carries; null without one. */
export const releaseDigestOf = (repoRoot) => {
  const path = join(repoRoot, "release/release.json");
  return existsSync(path) ? `0x${createHash("sha256").update(readFileSync(path)).digest("hex")}` : null;
};
/** A reference's state and execution split is used only when the reference was measured on this release: the table
 *  names the release it ran (`releaseDigest`), and it must be this checkout's. A split measured on other code can be
 *  too generous with state gas, which hides execution gas from the cap check, so it is dropped (the per-step totals
 *  stay, for the estimate only) and the reason is kept for the messages. */
export function keyReferenceToRelease(reference, releaseDigest) {
  if (!reference || !reference.split.size) return reference;
  const why = reference.releaseDigest === null ? "it does not name the release it was measured on"
    : releaseDigest === null ? "this checkout has no release/release.json to compare it with"
    : reference.releaseDigest !== releaseDigest ? `it was measured on release ${reference.releaseDigest}, and this checkout is release ${releaseDigest}` : null;
  if (why === null) return reference;
  return { ...reference, split: new Map(), splitRefused: why };
}
/** The per-step reference a (target, schedule) pair is estimated from when --gas-reference is not given: the pair's
 *  `reference` in tools/targets.mjs PAIRS (prague/prague the fixture's receipts in gas/report.json; prague/amsterdam
 *  deploy/gas-amsterdam.json, the gas table of the deployer's run on a fork of Sepolia under --hardfork amsterdam,
 *  with each step's state and execution gas; shanghai/shanghai deploy/gas-shanghai.json). A pair that is not measured
 *  falls back to prague/prague's, which the estimate then calls weak. */
export const referenceOf = (pair) => (PAIRS[pair] ?? PAIRS["prague/prague"]).reference;

/** The cap a node put on eth_estimateGas, from its refusal. The wordings seen or documented: publicnode's Sepolia
 *  backends `{"code": -32003, "message": "out of gas: gas required exceeds: 50000000"}`; Geth, Erigon, Nethermind
 *  and reth "gas required exceeds allowance (50000000)", under -32000 or -32003. Any error whose message holds
 *  "gas required exceeds" is a cap refusal, whatever its code; the figure is read when the message has one, and
 *  CAP_UNSTATED (0) is returned when it has none: every step is then taken to be above the cap. Null for any other
 *  error: a revert ("execution reverted") is never taken for a cap. */
export const CAP_UNSTATED = 0;
export function estimateCapOf(e) {
  if (!e || e.transport) return null;
  const text = e.rpc?.message ?? e.message ?? "";
  if (!/gas required exceeds/i.test(text)) return null;
  const m = /gas required exceeds(?:\s+allowance)?\s*:?\s*\(?\s*(\d[\d,_]*)/i.exec(text);
  return m ? Number(m[1].replace(/[,_]/g, "")) : CAP_UNSTATED;
}
/** "its cap of 50,000,000 gas", or the words for a cap the node did not state. */
const capWords = (cap) => (cap ? `its cap of ${n(cap)} gas` : "a cap it did not state");

/** A node's rate limit: an answer about the caller, not about the call. -32005 ("rate limit exceeded": Tenderly's
 *  gateway, Infura), 429 (Alchemy puts the HTTP status in the error code), or the words. Never taken for a cap. */
export const isThrottled = (e) => !!e && !e.transport && (e.rpc?.code === -32005 || e.rpc?.code === 429 || /rate.?limit|too many requests|exceeded its (compute units|capacity)|throttl/i.test(e.rpc?.message ?? e.message ?? ""));
/** One probe request, asked again after a growing pause while the node answers with its rate limit, at most
 *  `retries` more times; then the rate-limit error is thrown. */
async function unthrottled(ask, { pauseMs, retries = 4 }) {
  for (let attempt = 0; ; attempt++) {
    try { return await ask(); } catch (e) {
      if (!isThrottled(e) || attempt >= retries) throw e;
      await sleep(pauseMs * (attempt + 1));
    }
  }
}

/** A creation's gas on Sepolia under Glamsterdam, measured on 2026-12-05: about 210,697 + 110,925 × N for N fresh
 *  slots (tools/state-gas-probe.mjs probeCode as initcode). */
export const PROBE_BASE_GAS = 210_697;
export const PROBE_SLOT_GAS = 110_925;
/** Before the journal is opened, nothing sent: does the node refuse to estimate a transaction as large as the
 *  largest step left? `eth_estimateGas` of a CREATE (from the owner, no fee fields) whose initcode writes enough
 *  fresh slots to need about `target` gas, `tries` times: a load-balanced endpoint answers from several backends,
 *  and they differ. Returns the tries, how many answered with a cap, the smallest cap seen (CAP_UNSTATED when a
 *  refusal named none), the first refusal's words, and any other errors: an error the probe cannot classify stops
 *  a run on a network before it starts, and is only reported on a rehearsal. The tries are `pauseMs` / 6 apart, and
 *  a try the node rate-limits is asked again after a pause (`unthrottled`): a throttle is not a cap; one that
 *  outlasts the retries is reported among the other errors, as "rate limited". */
export async function estimateCapProbe({ rpc, owner, target, tries = 8, pauseMs = 1500 }) {
  const slots = Math.min(0xffff, Math.max(1, Math.ceil((target - PROBE_BASE_GAS) / PROBE_SLOT_GAS)));
  const call = { from: owner, data: probeCode(slots) };
  const out = { target, slots, tries, failures: 0, cap: null, capMessage: null, estimates: [], otherErrors: [] };
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(pauseMs / 6);
    try { out.estimates.push(Number(BigInt(await unthrottled(() => rpc.call("eth_estimateGas", [call, "latest"]), { pauseMs })))); } catch (e) {
      if (e.transport || e.guard) throw e;
      const cap = estimateCapOf(e);
      if (cap === null) out.otherErrors.push(`${isThrottled(e) ? "rate limited, five times in a row: " : ""}${e.rpc?.message ?? e.message}`.slice(0, 200));
      else { out.failures++; out.cap = out.cap === null ? cap : Math.min(out.cap, cap); out.capMessage ??= (e.rpc?.message ?? e.message).slice(0, 200); }
    }
  }
  out.couldNotProbe = out.otherErrors.length > 0 && out.failures === 0 && out.estimates.length === 0;
  return out;
}

/** Before the journal is opened, nothing sent: does the node simulate (`eth_call`) a transaction as large as the
 *  largest seed publication left? Each publication is simulated with eth_call before it is sent (the fixture's
 *  `publication`: its number comes from the simulation), and a node's RPC gas cap bounds eth_call as it bounds
 *  eth_estimateGas, sometimes lower (on 2026-12-05 some of publicnode's Sepolia backends capped eth_call at 2^24 of
 *  whole gas). The same probe creation as `estimateCapProbe`, `tries` times, paced and retried the same way. Any
 *  failure but a rate limit is a cap: this creation cannot revert. Returns the tries, the failures, the smallest
 *  cap a refusal stated (null when none did), the first error's words, and `unanswered`: the tries the node
 *  rate-limited five times in a row (neither an answer nor a cap). */
export async function callCapProbe({ rpc, owner, target, tries = 8, pauseMs = 1500 }) {
  const slots = Math.min(0xffff, Math.max(1, Math.ceil((target - PROBE_BASE_GAS) / PROBE_SLOT_GAS)));
  const call = { from: owner, data: probeCode(slots) };
  const out = { target, slots, tries, failures: 0, cap: null, error: null, unanswered: 0, unansweredError: null };
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(pauseMs / 6);
    try { await unthrottled(() => rpc.call("eth_call", [call, "latest"]), { pauseMs }); } catch (e) {
      if (e.transport || e.guard) throw e;
      if (isThrottled(e)) { out.unanswered++; out.unansweredError ??= (e.rpc?.message ?? e.message).slice(0, 200); continue; }
      out.failures++;
      out.error ??= (e.rpc?.message ?? e.message).slice(0, 200);
      const cap = estimateCapOf(e);
      if (cap) out.cap = out.cap === null ? cap : Math.min(out.cap, cap);
    }
  }
  return out;
}

/** On a reservoir schedule, before the journal is opened and before anything is sent: does the node simulate a
 *  call's state diff (debug_traceCall with prestateTracer in diff mode)? If not, a call's state gas can come only
 *  from a measured split in a reference of the same schedule (a creation still has its static bound: its account
 *  and code deposit). `missing` lists the call steps of this run that could draw more than the cap in all and have
 *  no such split: a step the reference does not hold, a reference of another schedule, or a measured total above
 *  the cap without a split. Each would be refused at its turn, so the run must not start. */
export async function stateGasPreflight({ rpc, owner, steps, done, reference, cap, feeSchedule, like }) {
  const probe = await simulatedStateGas(rpc, { from: owner, to: owner, data: "0x" });
  const traceCall = probe !== null;
  const sameSchedule = !!reference && (reference.schedule === feeSchedule || reference.schedule === like);
  const missing = [];
  if (!traceCall) {
    for (const step of steps) {
      if (step.kind === "FACTORY" || step.kind === "CREATE2" || done.has(step.id)) continue;
      if (sameSchedule && reference.split.has(step.id)) continue;
      const measured = reference?.steps.get(step.id);
      const why = !reference ? "no reference" : reference.splitRefused ? `the reference's split is not used: ${reference.splitRefused}` : !sameSchedule ? `the reference is ${reference.schedule ?? "of an unknown"} schedule` : measured === undefined ? "not in the reference" : measured > cap ? `measured ${n(measured)} gas, no split` : null;
      if (why) missing.push({ id: step.id, what: step.label ?? step.contract, why });
    }
  }
  return { traceCall, reference: sameSchedule && !reference.splitRefused ? reference.path.split("/").slice(-2).join("/") : null, splitRefused: reference?.splitRefused ?? null, missing };
}

/** Before the journal is opened: the remaining steps that a reference already shows cannot fit one transaction, so
 *  that a run never pays for the steps before one that will be refused at its turn. On a reservoir schedule a step
 *  is listed when its measured split (a trusted reference of this schedule) has execution above the cap, or a total
 *  above the block gas limit; otherwise when its measured total is above the cap or the block gas limit. Steps the
 *  reference does not measure are left to the check at their turn. */
export function planCapCheck({ steps, done, reference, reservoir, cap, blockGasLimit, feeSchedule, like }) {
  const over = [];
  if (!reference || !(reference.schedule === feeSchedule || reference.schedule === like)) return over;
  const block = BigInt(blockGasLimit);
  for (const step of steps) {
    if (step.kind === "FACTORY" || done.has(step.id)) continue;
    const what = step.label ?? step.contract;
    if (reservoir) {
      const m = reference.split.get(step.id);
      if (!m) continue;
      const c = BigInt(cap ?? EIP7825_CAP);
      const ceiling = block < TX_GAS_HARD_MAX ? block : TX_GAS_HARD_MAX;
      if (BigInt(m.execution) > c) over.push({ id: step.id, what, gas: m.execution, bound: Number(c), detail: `measured execution ${n(m.execution)} gas, above the ${n(c)} cap on execution gas` });
      else if (BigInt(m.total) > ceiling) over.push({ id: step.id, what, gas: m.total, bound: Number(ceiling), detail: `measured ${n(m.total)} gas in all, above the block gas limit ${n(ceiling)}` });
    } else {
      const total = reference.steps.get(step.id);
      if (total === undefined) continue;
      const c = cap !== null && cap !== undefined && BigInt(cap) < block ? BigInt(cap) : block;
      if (BigInt(total) > c) over.push({ id: step.id, what, gas: total, bound: Number(c), detail: `measured ${n(total)} gas, and one transaction may carry ${n(c)} (${c === block ? "the block gas limit" : "the cap"})` });
    }
  }
  return over;
}

function estimatePlan({ steps, reference, like, feeSchedule, done }) {
  const rows = [];
  // a reference measured on another schedule is still a floor; a creation's lower bound on this schedule (its code
  // deposit and account, 7.65× dearer on amsterdam) can be above it
  const sameSchedule = reference && (reference.schedule === feeSchedule || reference.schedule === like);
  for (const step of steps) {
    if (step.kind === "FACTORY") continue;
    const measured = reference?.steps.get(step.id);
    const bound = lowerBound(step, like);
    const gas = done.has(step.id) ? 0 : measured === undefined ? bound : sameSchedule ? measured : Math.max(measured, bound);
    rows.push({ id: step.id, what: step.label ?? step.contract, gas, basis: done.has(step.id) ? "done" : measured === undefined ? "lower-bound" : sameSchedule || measured >= bound ? "reference" : "lower-bound" });
  }
  const weak = [];
  if (!reference) weak.push("no gas reference: every step is a lower bound (calldata and code deposit only)");
  else if (!sameSchedule) weak.push(`the reference was measured on the ${reference.schedule ?? "unknown"} schedule, this chain is ${feeSchedule}: the estimate is far too low for storage-heavy steps (on amsterdam a fresh slot costs about five times as much). Pass --gas-reference with the gas-table.json of a rehearsal on a fork of this chain`);
  const bounds = rows.filter((r) => r.basis === "lower-bound").length;
  if (reference && bounds) weak.push(`${bounds} step(s) are not in the reference and count as lower bounds`);
  if (reference?.splitRefused) weak.push(`the reference's state and execution split is not used (${reference.splitRefused}); its totals are still the estimate`);
  if (reference?.stale.length) weak.push(`the reference measured other code for ${reference.stale.join(", ")}: lower bounds there`);
  return { rows, total: rows.reduce((x, r) => x + r.gas, 0), reference: reference?.path ?? null, weak };
}

// ---- the journal ---------------------------------------------------------------------------------------------------

/** journal.json in --out: one entry per step, each transaction written BEFORE it is sent (its hash is known once it
 *  is signed), then completed from its receipt. Replaced atomically on every change. */
function openJournal({ out, resume, facts, fee, log }) {
  const path = join(out, "journal.json");
  const lock = join(out, "efs-deploy.lock");
  mkdirSync(out, { recursive: true });
  if (existsSync(lock)) {
    let held = null;
    try { held = JSON.parse(readFileSync(lock, "utf8")); } catch { /* unreadable: stale */ }
    if (held && procMatches(held)) fail("LOCKED", `another efs-deploy (pid ${held.pid}) is running on ${out}`, EXIT.CONFLICT);
    rmSync(lock, { force: true });
  }
  const me = procInfo(process.pid) ?? { pid: process.pid, startTime: null };
  writeFileSync(lock, toJSON({ pid: me.pid, startTime: me.startTime }), { flag: "wx" });
  const unlock = () => rmSync(lock, { force: true });
  try {
    let j;
    if (existsSync(path)) {
      if (!resume) usage("JOURNAL_EXISTS", `${path} exists: this directory holds an earlier run. Pass --resume to continue it, or another --out.`);
      j = JSON.parse(readFileSync(path, "utf8"));
      if (j.schema !== JOURNAL_SCHEMA) fail("JOURNAL", `${path} is not an ${JOURNAL_SCHEMA} document`);
      for (const [k, v] of Object.entries(facts)) {
        if (JSON.stringify(j[k]) !== JSON.stringify(v)) fail("JOURNAL_MISMATCH", `${path} was written for ${k} ${JSON.stringify(j[k])}; this run has ${JSON.stringify(v)}. A journal is resumed only with the same chain, salt, owner, factory, fee schedule and plan.`, EXIT.MISMATCH);
      }
      // a run that never closed its entry was killed or crashed: it lasted until its last write
      for (const r of j.runs) if (r.endedAt === null) Object.assign(r, { endedAt: r.lastAt, wallMs: Date.parse(r.lastAt) - Date.parse(r.startedAt), outcome: "ended without closing the journal (killed or crashed)" });
      log(`efs-deploy: resuming ${path} (${Object.keys(j.steps).length} steps on record, ${j.runs.length} earlier run(s))`);
    } else {
      // `fee` is the fee read when the first run started: the gas table prices every run at it
      j = { schema: JOURNAL_SCHEMA, ...facts, fee, runs: [], steps: {} };
    }
    const run = { startedAt: new Date().toISOString(), lastAt: null, pid: process.pid, endedAt: null, wallMs: null, outcome: null };
    j.runs.push(run);
    const t0 = Date.now();
    const save = () => { j.updatedAt = run.lastAt = new Date().toISOString(); writeAtomic(path, toJSON(j)); };
    const stepOf = (step) => (j.steps[step.id] ??= { what: step.label ?? step.contract, kind: step.kind, state: "pending", recognised: null, transactions: [] });
    save();
    return {
      path, j, save, stepOf, unlock,
      end: (outcome) => { run.endedAt = new Date().toISOString(); run.wallMs = Date.now() - t0; run.outcome = outcome; save(); unlock(); },
    };
  } catch (e) {
    unlock();
    throw e;
  }
}

// ---- receipts ------------------------------------------------------------------------------------------------------

/**
 * The receipt of `hash`, by a bounded poll that keeps two failures apart. The node not answering (a connection
 * error, a timeout, a reply that is not JSON) for `unreachableMs` in a row is NODE_UNREACHABLE: nothing is known
 * about the transaction, and the journal keeps it as pending for the next --resume. The node answering all along
 * with no receipt until `timeoutMs` is NOT_MINED, with what the node knows about the transaction, the head and the
 * sender's nonces. viem's own wait hides the first kind inside the second.
 */
export async function waitReceipt({ rpc, pub, hash, others = [], step, sender, timeoutMs, pollMs, unreachableMs = Math.min(30_000, timeoutMs), pool = false }) {
  const t0 = Date.now();
  let downSince = null;
  let lastError = null;
  for (;;) {
    try {
      // `others`: transactions at the same nonce (a replaced one); the first of them with a receipt ends the wait
      for (const h of [hash, ...others]) {
        const r = await rpc.call("eth_getTransactionReceipt", [h]);
        downSince = null;
        if (r && r.blockNumber) return { ...r, transactionHash: r.transactionHash ?? h };
      }
    } catch (e) {
      if (e.guard) throw e;
      if (!e.transport) lastError = e.message;
      else {
        downSince ??= Date.now();
        lastError = e.cause?.code ?? e.message;
        if (Date.now() - downSince >= unreachableMs) {
          fail("NODE_UNREACHABLE", `step ${step}: the node has not answered for ${Math.round((Date.now() - downSince) / 1000)} s (${lastError}) while waiting for ${hash}. The transaction may or may not be mined; it is in the journal as pending. Run again with --resume when the node answers.`, EXIT.FAILURE, { step, hash, lastError });
        }
      }
    }
    if (Date.now() - t0 >= timeoutMs) {
      const found = await whatTheChainKnew(pub, hash, { step, sender, error: lastError, pool });
      fail("NOT_MINED", `step ${step}: the node answers, but ${hash} has no receipt after ${Math.round(timeoutMs / 1000)} s. It is in the journal as pending. Run again with --resume to wait for it (a longer --receipt-timeout waits longer), or with --resume --replace to send the same step again at the same nonce with a higher fee (when its fee is too low to be mined). What the chain knew:\n${JSON.stringify(found, null, 2)}`, EXIT.FAILURE, { step, hash, found });
    }
    await sleep(pollMs);
  }
}

/** Why an estimate failed, as far as the node will say: the error of the same call, and, where the node serves
 *  `debug_traceCall`, the opcode each frame stopped on when it did not end with RETURN, STOP or REVERT (an opcode the
 *  chain does not have shows here, by name, with its depth and program counter). Best effort; never throws. */
async function diagnose(rpc, call) {
  const out = { call: null, haltedAt: null };
  try { await rpc.call("eth_call", [call, "latest"]); out.call = "the same call succeeds as an eth_call"; } catch (e) { out.call = `${e.rpc?.message ?? e.message}${e.rpc?.data ? ` (data ${String(e.rpc.data).slice(0, 138)})` : ""}`; }
  try {
    const t = await rpc.call("debug_traceCall", [call, "latest", { disableStorage: true, disableMemory: true, disableStack: true, enableMemory: false }]);
    const logs = t?.structLogs ?? [];
    const clean = new Set(["RETURN", "STOP", "REVERT", "SELFDESTRUCT"]);
    const halts = [];
    for (let i = 0; i < logs.length; i++) {
      const next = logs[i + 1];
      const ended = !next || next.depth < logs[i].depth;
      if (ended && !clean.has(logs[i].op)) halts.push({ depth: logs[i].depth, pc: logs[i].pc, op: logs[i].op, error: logs[i].error ?? undefined });
    }
    out.haltedAt = halts.slice(0, 8);
    out.traceFailed = t?.failed ?? null;
  } catch (e) { out.haltedAt = `debug_traceCall not available (${(e.rpc?.message ?? e.message).slice(0, 120)})`; }
  return out;
}

// ---- deploy --------------------------------------------------------------------------------------------------------

/**
 * Run the plan against `rpc`. Options are the CLI flags in camelCase (rpc, chainId, owner, realmSalt, keyFile,
 * factory, feeSchedule, hardfork, txGasCap, gasMargin, feeMultiplier, priorityFee, fixedBaseFee, receiptTimeout,
 * pollMs, gasReference, artifacts, typeDeclarations, out, resume, dryRun, verify (default true), live), plus `env` (default
 * process.env, read for EFS_DEPLOY_KEY) and `log`. `testKill: {step, at}` ends the process with SIGKILL at one point
 * of one step ("before-send", "after-send": sent and in the journal, receipt not yet read; "after-step"); only the
 * tests use it; `testNoDebug: true` makes the tool behave as on a node without debug_traceCall and
 * debug_traceTransaction (it never sends them). Returns the result object the CLI prints; throws FixtureError {code, message, exitCode, details}.
 */
export async function deploy(options = {}) {
  const log = options.log ?? (() => {});
  let o = checkOptions(options);
  // a refusal that needs no key is decided before any key is read: a chain whose finality rule is undecided takes no
  // run that would send, whoever would sign it
  const finalityRule = (untouched) => finalityRefusal(o, untouched);
  finalityRule("Nothing was fetched or sent.");
  const journalPath = o.out && join(o.out, "journal.json");
  const journalOnDisk = journalPath && existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, "utf8")) : null;
  // so is a Type declarations file: checked whole before the key, the RPC, the owner or the factory. A run that
  // continues a journal, or a dry run over one, uses the exact file that journal was begun with
  const given = o.typeDeclarations ? readDeclarationsText(o.typeDeclarations) : null;
  const keptFile = o.out && join(o.out, RETAINED_FILE);
  const declarationsText = journalOnDisk && (o.resume || o.dryRun) ? retainedInput({ kept: journalOnDisk.typeDeclarations?.sha256 ?? null, path: keptFile, given, what: `the deployment in ${o.out}` }) : given;
  const declarations = declarationsText === null ? null : await preflightDeclarations({ text: declarationsText, path: o.typeDeclarations, artifacts: o.artifacts });
  // a dry run needs no key when it is told the owner: it then computes every address that follows from the owner
  const key = readKey({ keyFile: o.keyFile, env: o.env, optional: o.dryRun && o.owner !== null });
  const account = key === null ? null : privateKeyToAccount(key);
  if (account && o.owner !== null && account.address !== o.owner) {
    usage("OWNER", `--owner ${o.owner} is not the address of the signing key (${account.address}). The owner holds the controller and publishes the seed, so the owner is the signer: activation, the seed and (without --type-declarations) the thirteen declarations all need its key. Leave --owner out to use the signer.`);
  }
  const owner = account?.address ?? o.owner;
  // a key everyone holds: whoever signs with it next owns the Realm
  const publicKeyRule = () => publicKeyRefusal(o, owner, account ? "the signing key" : "--owner", "so anyone could take over the Realm");
  publicKeyRule();
  // testNoDebug: the tests' switch for a node without debug_traceCall and debug_traceTransaction, as most public
  // endpoints are; the tool then never sends either method
  const allowed = (o.dryRun ? READ_METHODS : SEND_METHODS).filter((m) => !(o.testNoDebug && m.startsWith("debug_trace")));
  const rpcOptions = { allow: new Set(allowed), timeoutMs: o.rehearsal ? 60_000 : 30_000 };
  const { rpc, pub } = clients(o.rpc, o.chainId, { ...rpcOptions, key, pollingInterval: o.pollMs });
  // the node guard (see the header, and docs/design/node-guard.md). The mark is the highest block this tool has
  // itself seen: the receipts of this chain's journal in --out when the run continues it (--resume) or reads it (a
  // dry run), then every receipt the node shows it (the client raises it). From here on a read at the head travels
  // in one batch behind eth_blockNumber, and a head below the mark is not believed: asked again, then NODE_BEHIND.
  // (Without --resume a directory that holds a journal is refused before anything is sent: JOURNAL_EXISTS.)
  const journalBlocks = journalOnDisk?.chainId === o.chainId && (o.resume || o.dryRun) ? Object.values(journalOnDisk.steps ?? {}).flatMap((s) => (s.transactions ?? []).map((t) => Number(t.blockNumber))).filter(Number.isSafeInteger) : [];
  const guard = rpc.setGuard(headGuard({ mark: Math.max(0, ...journalBlocks), retries: GUARD_RETRIES, pauseMs: o.rehearsal ? 50 : 2000 }));
  // where the run is, for the guard's message: the step a refused read belongs to, and whether its transaction went out
  const where = { phase: "start", step: null, sent: null };
  guard.context = () => {
    const again = `Run again${o.dryRun ? "" : " with --resume"} once the node has caught up, or against another node of chain ${o.chainId}.${o.rehearsal ? " (A local chain that was started again has lost the journal's transactions for good: use another --out.)" : ""}`;
    if (where.step !== null && where.sent !== null) return { text: `This was a read after step ${where.step}'s transaction ${where.sent} had been sent; that transaction is in the journal, and nothing was sent after it. ${again}`, details: { step: where.step, sentForStep: true, hash: where.sent } };
    if (where.step !== null) return { text: `This was a read of step ${where.step}, before its transaction was built. Nothing was sent for this step. ${again}`, details: { step: where.step, sentForStep: false } };
    return { text: `${where.phase === "manifest" ? "Every step was on the chain; nothing was sent for the manifest or the checks" : where.phase === "steps" ? "Nothing was sent on this answer" : "Nothing was sent"}. ${again}`, details: { step: null, sentForStep: false } };
  };
  // testEstimateCap (a rehearsal only): the node answers eth_estimateGas as a capped public node does, with Geth's
  // error, whenever the true estimate is above the cap
  if (o.testEstimateCap !== null) {
    const real = rpc.call;
    rpc.call = async (method, params) => {
      const r = await real(method, params);
      if (method === "eth_estimateGas" && BigInt(r) > BigInt(o.testEstimateCap)) {
        const e = new Error(`eth_estimateGas: out of gas: gas required exceeds: ${o.testEstimateCap}`);
        e.rpc = { code: -32003, message: `out of gas: gas required exceeds: ${o.testEstimateCap}` };
        throw e;
      }
      return r;
    };
  }
  const started = Date.now();

  // 1. the chain is the one named
  const client = await nodeIdentity(rpc, o);
  // a loopback host was taken for a rehearsal so far. It is one only when the node says it is anvil or Hardhat: any
  // other answer, or none, and every rule for a network is applied now, before anything else is read
  if (o.loopbackHost && !isDevNode(client)) {
    o = checkOptions(options, { client });
    guard.pauseMs = o.rehearsal ? 50 : 2000;
    publicKeyRule();
    finalityRule("Nothing was sent.");
    log(`efs-deploy: NOTE: ${shownRpc(o.rpc)} ${o.whyNetwork}`);
  }

  // 1b. on a network, the chain runs the target's opcodes: each is executed once by eth_call (a creation, no `to`)
  const targetProbe = o.rehearsal ? { inconclusive: null } : await probeTarget(rpc, o.profile.target, { rpc: shownRpc(o.rpc), log });
  if (targetProbe.inconclusive) {
    if (!o.dryRun) fail("TARGET_PROBE", `${targetProbe.inconclusive}. Nothing was sent. Use another endpoint.`);
    log(`efs-deploy: WOULD STOP: ${targetProbe.inconclusive}`);
  }

  // 2. the factory, by its pinned runtime code hash
  const factory = await findFactory(rpc, o.factory, { profile: o.profile, log });

  // 3. the plan: every address follows from the factory, the chain id, the salt, the owner and the artifacts
  const like = o.feeSchedule;
  const planOptions = { ...(key === null ? { key: null, owner } : { key }), factory: factory.address, floorSchedule: like, declarations: declarations?.text ?? null };
  let plan;
  try { plan = await buildPlan({ chainId: o.chainId, realmSalt: o.realmSalt, artifacts: o.artifacts, ...planOptions }); } catch (e) { if (isDeclarationRefusal(e)) throw e; fail("ARTIFACTS", `the plan cannot be built: ${e.message}`); }
  if (!o.rehearsal && !(plan.local.artifacts.mode === "release" && plan.local.artifacts.checkedAgainstRelease && plan.local.artifacts.repoRoot === REPO_ROOT)) {
    fail("ARTIFACTS", `${plan.local.artifacts.dir} was read as ${plan.local.artifacts.mode} artifacts${plan.local.artifacts.checkedAgainstRelease ? "" : " not checked against release/release.json"}; a deployment to a network needs this checkout's committed artifacts/, every unit checked against release/release.json. Nothing was sent.`);
  }
  const planDoc = planDocument(plan);
  // the steps this run takes: all of them, less the sample files with --no-seed, up to --stop-after
  const stopAt = o.stopAfter === null ? plan.steps.length - 1 : plan.steps.findIndex((s) => s.id === o.stopAfter);
  if (stopAt < 0) usage("BAD_OPTION", `--stop-after ${o.stopAfter}: the plan has no such step (its steps: ${plan.steps.map((s) => s.id).join(" ")})`);
  const runSteps = plan.steps.filter((s, i) => i <= stopAt && (o.seed || !isSampleFile(s.id)));
  const partial = stopAt < plan.steps.length - 1;
  // the registry of this build registers a NATIVE rule only at the address its own factory constant gives; a plan
  // through another factory would create about fifty contracts and then fail at the first registration (G21). A run
  // that stops before the first registration (--stop-after) is allowed: it is how such a factory is rehearsed.
  const registry = plan.local.registryFactory;
  if (!registry.admitsPlanFactory && runSteps.some((s) => s.id.startsWith("G21."))) {
    const arachnid = factory.address === FACTORIES.arachnid.address ? null : await rpc.call("eth_getCode", [FACTORIES.arachnid.address, "latest"]);
    fail("FACTORY_REGISTRY", `this build's TypeRegistry admits NATIVE rule instances only at CREATE2(${registry.admitted.join(" or ") || "an address this tool does not know"}, 0, initcode): TypeRegistry.FACTORY is a constant of the contract. The factory chosen here is ${factory.kind} ${factory.address} (${factory.selection}). Every contract could be created through it, but each of the ${plan.profile.length} registrations (step G21) would revert E_INSTANCE, after the steps before them were paid for. Nothing was sent.${arachnid === null ? "" : ` Arachnid's proxy ${FACTORIES.arachnid.address} ${arachnid === "0x" ? "holds no code on this chain: this build cannot register its Types here" : "holds code on this chain: use --factory arachnid"}.`} --stop-after ${plan.steps[plan.steps.findIndex((s) => s.id.startsWith("G21.")) - 1].id} runs every step before the first registration.`, EXIT.FAILURE, { factory, registry });
  }
  if (!registry.admitsPlanFactory) log(`efs-deploy: WARNING: this build's TypeRegistry cannot register Types created through ${factory.kind} ${factory.address}; this run stops at ${o.stopAfter}, before the first registration, and can never be completed into a Realm with Types.`);
  // the gas-model profile that prices this run: "<target>/<schedule>" (gas/model.json, since efs-gas-model/3), the target the
  // profile names, else the artifact set's own, else the default. Only a measured pair is a key; any other combination
  // (a loopback rehearsal: checkOptions refuses it elsewhere) is written as target and schedule, with pair null
  const target = o.target ?? DEFAULT_TARGET;
  const pair = PAIRS[pairKey(target, o.feeSchedule)] ? pairKey(target, o.feeSchedule) : null;
  const pairNote = pair ? null : `${target} on the ${o.feeSchedule} schedule is not a measured pair (tools/targets.mjs PAIRS): no gas-model profile prices it; a local rehearsal only`;

  // 4. the chain's rules and fee, the signer's balance, the estimate
  const fees = await feeReader(rpc, o);
  const blockGasLimit = fees.first.gasLimit;
  const reservoir = GAS_SCHEDULES[like].freshSlot.stateGas > 0;
  const releaseDigest = releaseDigestOf(plan.local.repoRoot);
  const balance = BigInt(await rpc.call("eth_getBalance", [owner, "latest"]));
  const nonceLatest = Number(await rpc.call("eth_getTransactionCount", [owner, "latest"]));
  const reference = (() => {
    const path = o.gasReference ? resolve(o.gasReference) : join(plan.local.repoRoot, referenceOf(pair));
    if (!existsSync(path)) { if (o.gasReference) usage("BAD_OPTION", `--gas-reference ${path} does not exist`); return null; }
    try { return keyReferenceToRelease(readReference(path, plan), releaseDigest); } catch (e) { return o.gasReference ? usage("BAD_OPTION", e.message) : null; }
  })();
  // steps whose contract is already there cost nothing (a resumed run, or shared units someone deployed before).
  // One batch, read at the head behind eth_blockNumber like every other (the node guard)
  const creations = plan.steps.filter((s) => s.kind === "CREATE2" || s.id.startsWith("G11."));
  const codes = await rpc.batch(creations.map((s) => ["eth_getCode", [s.address, "latest"]]));
  const done = new Set(creations.filter((_, i) => codes[i] !== "0x").map((s) => s.id));
  // so do steps the journal has not marked done but whose transaction is mined and succeeded: a run that stopped
  // between the receipt and the mark, or before it read the receipt. They are paid for; settle completes them later.
  const unsettled = [];
  for (const [id, s] of Object.entries(journalOnDisk?.steps ?? {})) {
    if (s.state === "done" || (s.transactions ?? []).some((t) => t.state === "mined" && t.status === "success")) done.add(id);
    else for (const t of s.transactions ?? []) if (t.state === "pending" || t.state === "replacing") unsettled.push([id, t.hash]);
  }
  if (unsettled.length) {
    const receipts = await rpc.batch(unsettled.map(([, h]) => ["eth_getTransactionReceipt", [h]]));
    unsettled.forEach(([id], i) => { if (receipts[i] && receipts[i].blockNumber && Number(receipts[i].status) === 1) done.add(id); });
  }
  const estimate = estimatePlan({ steps: runSteps, reference, like, feeSchedule: o.feeSchedule, done });
  const need = BigInt(estimate.total) * fees.start.expected;
  const preflight = reservoir ? await stateGasPreflight({ rpc, owner, steps: runSteps, done, reference, cap: o.txGasCap ?? EIP7825_CAP, feeSchedule: o.feeSchedule, like }) : null;
  const needAtCeiling = BigInt(estimate.total) * fees.start.ceiling;
  // the balance the run asks for: the estimate at the most a transaction offers (maxFeePerGas, or gasPrice), × 1.25
  const required = (needAtCeiling * 125n + 99n) / 100n;
  const facts = { chainId: o.chainId, realmSalt: o.realmSalt, owner, factory: factory.address, feeSchedule: o.feeSchedule, ...(plan.typeDeclarations ? { typeDeclarations: plan.typeDeclarations } : {}), planHash: planDoc.planHash };
  const summary = {
    rpc: shownRpc(o.rpc), loopback: o.loopbackHost, rehearsal: o.rehearsal, client, ...facts, factoryKind: factory.kind, factorySelection: factory.selection, factoryRuntimeCodehash: factory.runtimeCodehash,
    ledger: plan.addresses.ledgerProxy, realmId: plan.realm.realmId, artifacts: plan.local.artifacts.dir, artifactsMode: plan.local.artifacts.mode,
    target, hardfork: o.hardfork, feeSchedule: o.feeSchedule, pair, ...(pairNote ? { pairNote } : {}), txGasCap: o.txGasCap, txGasCapSource: o.txGasCapSource, txGasCeiling: o.txGasCeiling, blockGasLimit: Number(blockGasLimit), atBlock: fees.first.number,
    fee: feeFacts(fees.start), balanceWei: balance.toString(), nonce: nonceLatest, gasLimitRule: reservoir ? "reservoir" : "capped",
    seed: o.seed, stopAfter: o.stopAfter, unsignedPlan: plan.local.unsigned, releaseDigest, ...(preflight ? { stateGasSource: preflight } : {}),
    wouldStop: targetProbe.inconclusive ? ["TARGET_PROBE"] : [],
    estimate: { steps: estimate.rows.length, remaining: estimate.rows.filter((r) => r.basis !== "done").length, gas: estimate.total, costWei: need.toString(), costAtMaxFeeWei: needAtCeiling.toString(), requiredBalanceWei: required.toString(), reference: estimate.reference, weak: estimate.weak },
  };
  log(`efs-deploy: chain ${o.chainId}${o.profile ? ` (${o.profile.name}, chains/${o.profile.shortName}.json)` : ""} at ${summary.rpc}${client ? ` (${client})` : ""}, block ${fees.first.number}, block gas limit ${n(blockGasLimit)}${o.txGasCap ? `, tx gas cap ${n(o.txGasCap)} (${o.txGasCapSource}${o.txGasCeiling ? `; ceiling ${n(o.txGasCeiling)}` : ""})` : ", no tx gas cap"}`);
  log(`efs-deploy: factory ${factory.kind} ${factory.address} (${factory.selection}), runtime code hash ${factory.runtimeCodehash} = pinned`);
  log(`efs-deploy: owner and signer ${owner}${key === null ? " (no key: a dry run for this owner)" : ""}, balance ${eth(balance)}, nonce ${nonceLatest}`);
  log(`efs-deploy: plan ${planDoc.planHash} from ${plan.local.artifacts.dir} (${plan.local.artifacts.mode}): ${plan.steps.length} steps, ledger ${plan.addresses.ledgerProxy}, realm ${plan.realm.realmId}; this run: ${runSteps.length - 1} steps${o.seed ? "" : " (--no-seed: the root folder only, no sample files)"}${partial ? `, stopping after ${o.stopAfter}` : ""}`);
  log(`efs-deploy: ${typesLine(plan, declarations)}`);
  if (plan.local.unsigned) log("efs-deploy: no key: the thirteen declaration signatures are placeholders, so the descriptor blob addresses (G11) and the registrations (G21) shown are not the real ones, and the plan hash is not the deployment's; every other address is");
  log(`efs-deploy: gas limits: ${reservoir ? `${like} has the EIP-8037 state-gas reservoir: each limit is eth_estimateGas × ${o.gasMargin}, never clamped at the ${n(o.txGasCap ?? EIP7825_CAP)} cap, which bounds execution gas only; at most the block gas limit` : `each limit is eth_estimateGas × ${o.gasMargin}, at most ${o.txGasCap === null ? "the block gas limit" : `the cap ${n(o.txGasCap)}`}; a step whose estimate is above it is not sent`}`);
  log(`efs-deploy: fee ${feeLine(fees.start)}; fee schedule ${o.feeSchedule}, target ${o.target ?? `unknown (${DEFAULT_TARGET} assumed)`}: gas-model profile ${pair ?? `none (${pairNote})`}`);
  log(`efs-deploy: estimate ${n(estimate.total)} gas for ${summary.estimate.remaining} of ${estimate.rows.length} steps: expected cost ${eth(need)} at ${gwei(fees.start.expected)} a gas; balance required ${eth(required)} (at ${gwei(fees.start.ceiling)}, the most a transaction offers, × 1.25)${estimate.weak.length ? `; weak: ${estimate.weak.join("; ")}` : ""}`);
  if (fees.start.mode === "eip1559") log(`efs-deploy: tip ${fees.start.tip} wei (${gwei(fees.start.tip)}) a gas, from ${fees.tipSource}; every transaction offers it. The cost above is at base fee + tip; a funds check per transaction asks for its gas limit × maxFeePerGas`);
  const feeNote = fees.start.mode !== "fixed-base-fee" ? null : (o.profile?.feeModel.kind === "fixedBaseFee" ? o.profile.notes.feeModel : null) ?? "a fixed base fee is a constant of the chain that can change at an upgrade: this total moves with it";
  if (feeNote) log(`efs-deploy: ${feeNote}`);
  if (preflight) {
    log(`efs-deploy: state gas before each send: ${preflight.traceCall ? "the node simulates each call (debug_traceCall prestateTracer)" : `the node does not serve debug_traceCall: ${preflight.reference ? `the measured split in ${preflight.reference}` : `no reference with a measured split${preflight.splitRefused ? ` (the reference's split is not used: ${preflight.splitRefused})` : ""}`}`}`);
    if (preflight.missing.length) {
      const message = `the node at ${summary.rpc} does not serve debug_traceCall, and ${preflight.missing.length} call step(s) of this run may draw more than the ${n(o.txGasCap ?? EIP7825_CAP)} cap in all but have no measured state and execution split in a ${o.feeSchedule} reference: ${preflight.missing.map((m) => `${m.id} (${m.why})`).join(", ")}. Without the split all of a call's gas counts as execution, so each of them would be refused at its turn, after the steps before it were paid for. Pass --gas-reference with the gas-table.json of a rehearsal of this plan on a fork of this chain under the same schedule, or use a node that serves debug_traceCall.`;
      if (!o.dryRun) fail("STATE_GAS_UNKNOWN", `${message} Nothing was sent.`, EXIT.FAILURE, { missing: preflight.missing });
      log(`efs-deploy: WOULD STOP: ${message}`);
      summary.wouldStop.push("STATE_GAS_UNKNOWN");
    }
  }
  // a node that refuses to estimate above a cap (publicnode's Sepolia backends: 50,000,000) would stop the run at the
  // first step above it, after the steps before were paid for: probed before the journal opens
  const refSameSchedule = !!reference && (reference.schedule === o.feeSchedule || reference.schedule === like);
  if (reservoir && (!o.rehearsal || o.testEstimateCap !== null)) {
    const remaining = estimate.rows.filter((r) => r.basis !== "done");
    const target = remaining.reduce((x, r) => Math.max(x, r.gas), 0);
    const probe = await estimateCapProbe({ rpc, owner, target, pauseMs: o.rehearsal ? 6 : 1500 });
    summary.estimateCapProbe = probe;
    if (probe.otherErrors.length && !o.rehearsal) {
      // on a network an estimate failure this tool cannot classify may be a cap in words it does not know: the run
      // does not start on a guess
      const message = `the node at ${summary.rpc} failed ${probe.otherErrors.length} of ${probe.tries} estimates of a creation of about ${n(target)} gas with an error this tool cannot classify (${JSON.stringify(probe.otherErrors[0])}): it may be a cap on eth_estimateGas in words this tool does not know, and a step above such a cap would be stopped at its turn, after the steps before it were paid for, so the run does not start. Use another endpoint (on 2026-12-05 Alchemy and Tenderly's public gateway estimated every step on Sepolia).`;
      if (!o.dryRun) fail("ESTIMATE_PROBE", `${message} Nothing was sent.`, EXIT.FAILURE, { probe });
      log(`efs-deploy: WOULD STOP: ${message}`);
      summary.wouldStop.push("ESTIMATE_PROBE");
    } else if (probe.couldNotProbe) log(`efs-deploy: could not probe the node's eth_estimateGas cap (${probe.otherErrors[0]}); going on`);
    else if (probe.cap === null) log(`efs-deploy: eth_estimateGas cap probe: ${probe.tries} of ${probe.tries} estimates of a creation of about ${n(target)} gas answered; no cap seen`);
    else {
      const over = remaining.filter((r) => r.gas > probe.cap);
      const unsized = o.sizeFromReference ? over.filter((r) => !(refSameSchedule && reference.split.has(r.id))) : over;
      const seen = `${probe.failures} of ${probe.tries} estimates of a creation of about ${n(target)} gas answered ${JSON.stringify(probe.capMessage)}`;
      const above = probe.cap ? `above ${n(probe.cap)} gas` : `a transaction of about ${n(target)} gas, and its answer does not state the cap, so every step left is taken to be above it`;
      if (over.length && unsized.length) {
        const message = o.sizeFromReference
          ? `the node at ${summary.rpc} refuses to estimate ${above} (${seen}), and --size-from-reference needs a measured split in a reference of this release for every step above it; ${unsized.length} have none: ${unsized.map((r) => `${r.id} (${n(r.gas)} gas)`).join(", ")}. Use an endpoint without the cap (on 2026-12-05 Alchemy and Tenderly's public gateway had none on Sepolia), or --gas-reference with the gas-table.json of a rehearsal of this release.`
          : `the node at ${summary.rpc} refuses to estimate ${above} (${seen}), and ${over.length} step(s) of this run are above it: ${over.map((r) => `${r.id} (${n(r.gas)} gas)`).join(", ")}. Each would be stopped at its turn, after the steps before it were paid for, so the run does not start. Use an endpoint without the cap (on 2026-12-05 Alchemy and Tenderly's public gateway had none on Sepolia). Or pass --size-from-reference: each such step is then sent with its gas limit taken from the measured reference of this release, without this node simulating it, so a revert would be paid for.`;
        if (!o.dryRun) fail("ESTIMATE_CAP", `${message} Nothing was sent.`, EXIT.FAILURE, { cap: probe.cap, probe, steps: (o.sizeFromReference ? unsized : over).map((r) => r.id) });
        log(`efs-deploy: WOULD STOP: ${message}`);
        summary.wouldStop.push("ESTIMATE_CAP");
      } else {
        log(`efs-deploy: WARNING: the node refuses to estimate ${above} (${seen}).${over.length ? ` --size-from-reference, ${over.map((r) => r.id).join(", ")}: each is sized from the measured reference if the node refuses to estimate it, and is then sent without this node simulating it.` : " No step of this run is above it."}`);
      }
    }
  }
  // each seed publication is simulated with eth_call before it is sent; a node that will not simulate one that
  // large would stop the run at that step, after everything before it was paid for, whatever --size-from-reference
  // says: probed before the journal opens
  if (reservoir && !o.rehearsal) {
    const kinds = new Map(runSteps.map((s) => [s.id, s.kind]));
    const publications = estimate.rows.filter((r) => r.basis !== "done" && kinds.get(r.id) === "EXECUTE");
    const target = publications.reduce((x, r) => Math.max(x, r.gas), 0);
    if (target > 0) {
      const probe = await callCapProbe({ rpc, owner, target });
      summary.callCapProbe = probe;
      if (probe.failures === 0 && probe.unanswered) {
        // rate-limited five times in a row on one request: the probe could not tell, and this endpoint could not
        // carry the run either
        const message = `the node at ${summary.rpc} rate-limited ${probe.unanswered} of ${probe.tries} eth_call probes five times in a row each (${JSON.stringify(probe.unansweredError)}), so the tool cannot tell whether it would simulate the seed publications, and an endpoint that throttles this hard would stall the run. The run does not start. Use an endpoint with more room (your own key at a provider, not a shared public gateway).`;
        if (!o.dryRun) fail("ESTIMATE_PROBE", `${message} Nothing was sent.`, EXIT.FAILURE, { probe });
        log(`efs-deploy: WOULD STOP: ${message}`);
        summary.wouldStop.push("ESTIMATE_PROBE");
      } else if (probe.failures === 0) log(`efs-deploy: eth_call probe: ${probe.tries} of ${probe.tries} simulations of a creation of about ${n(target)} gas answered; the seed publications can be simulated`);
      else {
        const stated = probe.cap ? publications.filter((r) => r.gas > probe.cap) : [];
        const stopped = stated.length ? stated : publications.filter((r) => r.gas === target);
        const message = `the node at ${summary.rpc} refuses to simulate (eth_call) a transaction of about ${n(target)} gas: ${probe.failures} of ${probe.tries} tries failed with ${JSON.stringify(probe.error)}${probe.cap ? ` (its cap: ${n(probe.cap)} gas)` : ""}. Each seed publication is simulated with eth_call before it is sent, so ${stopped.map((r) => `${r.id} (${n(r.gas)} gas)`).join(", ")}${stated.length ? "" : ", and any smaller publication above the node's cap,"} would be stopped at its turn, after the steps before it were paid for; --size-from-reference does not change that. The run does not start. Use an endpoint without the cap (on 2026-12-05 Alchemy and Tenderly's public gateway had none on Sepolia), or --no-seed to leave the sample files out.`;
        if (!o.dryRun) fail("CALL_CAP", `${message} Nothing was sent.`, EXIT.FAILURE, { probe, steps: stopped.map((r) => r.id) });
        log(`efs-deploy: WOULD STOP: ${message}`);
        summary.wouldStop.push("CALL_CAP");
      }
    }
  }
  const overCap = planCapCheck({ steps: runSteps, done, reference, reservoir, cap: o.txGasCap, blockGasLimit, feeSchedule: o.feeSchedule, like });
  summary.overCap = overCap;
  if (overCap.length) {
    const message = `${overCap.length} step(s) of this run cannot fit one transaction, by ${reference.path.split("/").slice(-2).join("/")}: ${overCap.map((x) => `${x.id} (${x.what}): ${x.detail}`).join("; ")}. Each would be refused at its turn, after the steps before it were paid for, so the run does not start.${o.txGasCap !== null ? ` (--tx-gas-cap ${n(o.txGasCap)}: ${o.txGasCapSource}.)` : ""} Raise the cap only where the chain allows it, or deploy a build whose steps fit.`;
    if (!o.dryRun) fail("GAS_CAP", `${message} Nothing was sent.`, EXIT.FAILURE, { step: overCap[0].id, steps: overCap, cap: o.txGasCap, blockGasLimit: blockGasLimit.toString() });
    log(`efs-deploy: WOULD STOP: ${message}`);
    summary.wouldStop.push("GAS_CAP");
  }
  // a weak estimate (lower bounds, a reference of another schedule or release) cannot be trusted with real money
  if (!o.rehearsal && estimate.weak.length && !o.acceptWeakEstimate) {
    const message = `the estimate is weak: ${estimate.weak.join("; ")}. On a network the balance check is only as good as the estimate, so the run does not start. Pass --gas-reference with the gas-table.json of a rehearsal of this plan on a fork of this chain, or, knowing the cost may be higher than shown, --accept-weak-estimate.`;
    if (!o.dryRun) fail("WEAK_ESTIMATE", `${message} Nothing was sent.`, EXIT.FAILURE, { weak: estimate.weak });
    log(`efs-deploy: WOULD STOP: ${message}`);
    summary.wouldStop.push("WEAK_ESTIMATE");
  }
  if (balance < required) {
    const shortfall = required - balance;
    const message = `the signer ${owner} holds ${eth(balance)} (${balance} wei). The plan is about ${n(estimate.total)} gas: expected cost ${eth(need)} at ${gwei(fees.start.expected)} a gas; balance required ${eth(required)} (${required} wei), the gas at ${gwei(fees.start.ceiling)} (the most a transaction offers) × 1.25. Short by ${eth(shortfall)} (${shortfall} wei).`;
    if (!o.dryRun) fail("FUNDS", `${message} Nothing was sent.`, EXIT.FAILURE, { balanceWei: balance.toString(), needWei: required.toString(), expectedCostWei: need.toString(), shortfallWei: shortfall.toString(), gas: estimate.total, feePerGasWei: fees.start.expected.toString(), maxFeePerGasWei: fees.start.ceiling.toString(), margin: 1.25 });
    summary.wouldStop.push("FUNDS");
    log(`efs-deploy: NOT ENOUGH FUNDS: ${message}`);
    summary.shortfallWei = shortfall.toString();
  }

  if (o.dryRun) {
    const table = estimate.rows.map((r) => ({ ...r, costWei: (BigInt(r.gas) * fees.start.expected).toString() }));
    if (o.out) {
      mkdirSync(o.out, { recursive: true });
      writeFileSync(join(o.out, "plan.json"), toJSON(planDoc));
      if (declarations) writeAtomic(keptFile, declarations.text);
      writeFileSync(join(o.out, "dry-run.json"), toJSON({ ...summary, steps: table }));
    }
    for (const s of plan.steps) {
      const r = table.find((x) => x.id === s.id);
      const skipped = s.kind !== "FACTORY" && !runSteps.includes(s) ? (isSampleFile(s.id) && !o.seed ? " (--no-seed: not sent)" : " (after --stop-after: not sent)") : "";
      log(`  ${s.id.padEnd(11)} ${s.kind.padEnd(8)} ${(s.label ?? s.contract).slice(0, 44).padEnd(44)} ${s.address ?? s.to ?? ""} ${r ? `${n(r.gas).padStart(11)} gas (${r.basis})` : ""}${skipped}`);
    }
    log("efs-deploy: dry run: nothing was sent");
    return { ok: true, command: "dry-run", ...summary, steps: table, out: o.out, sent: 0, wallMs: Date.now() - started };
  }

  // 5. the journal, then the steps
  const journal = openJournal({ out: o.out, resume: !!o.resume, facts, fee: { ...feeFacts(fees.start), feePerGasWei: fees.start.expected.toString(), feePerGas: gwei(fees.start.expected), line: feeLine(fees.start), ...(feeNote ? { note: feeNote } : {}) }, log });
  // the input is kept before anything is sent; it is the journal's own, by digest
  if (declarations) writeAtomic(keptFile, declarations.text);
  const kill = (step, at) => { if (o.testKill && o.testKill.step === step.id && o.testKill.at === at) process.kill(process.pid, "SIGKILL"); };
  let sent = 0;
  // what each transaction must find at the address it calls (TARGET_CODE)
  const targets = plannedTargets(plan, factory);
  // when a mined step is done: the rule, the tag it reads and how long one wait may last
  const fin = o.finality;
  const stepTag = fin.rule === "final" ? "finalized" : "latest";
  const waitWords = waitWordsOf(fin, options.finalityWait);
  log(`efs-deploy: a step is done by the rule ${ruleWords(fin)}, from ${fin.source}${waits(fin) ? `; one wait lasts at most ${waitWords}` : ""}`);
  /** Ends the run unless `out` (untilFinal, untilBlockFinal) says final. `what` names the step or "the last
   *  transaction"; `sentence` says what was and was not sent. A dropped transaction goes back to pending first. */
  const finalOrStop = (out, { what, sentence, step = null }) => {
    if (out.state === "final") return out;
    const details = { step, finality: { rule: fin.rule, blocks: fin.blocks ?? null, source: fin.source }, seen: out.seen ?? null, need: out.need ?? null };
    if (out.state === "reorganised") {
      const { tx, verdict } = out;
      const was = { blockNumber: tx.blockNumber, blockHash: tx.blockHash };
      const entry = Object.values(journal.j.steps).find((e) => e.transactions.includes(tx));
      unmine(tx, verdict.now);
      if (entry) { entry.state = "pending"; delete entry.final; }
      journal.save();
      fail("DROPPED_BY_REORG", `${what}: ${tx.hash} was mined in block ${was.blockNumber} (${was.blockHash}), and that block is no longer part of the chain: ${verdict.state === "moved" ? `the node now shows the transaction in block ${verdict.now.blockNumber} (${verdict.now.blockHash})` : `block ${was.blockNumber} now has the hash ${verdict.now.blockHash}, and the node shows no receipt for the transaction`}. The transaction was dropped by a reorganisation. ${sentence} The journal holds it as pending again. Run again with --resume: the step is judged afresh from the chain, and is sent again only if the chain does not show it.`, EXIT.FAILURE, { ...details, hash: tx.hash, was, now: verdict.now });
    }
    if (out.state === "no tag") fail("NO_FINALITY_TAG", `${what}: the node does not answer eth_getBlockByNumber("finalized"): asked ${out.tries} times, ${out.error}. ${fin.source} says a step on this chain is done only when its block is final, and the finalized block is how that is read, so nothing is taken as final without it. ${sentence} Run again with --resume against a node of chain ${o.chainId} that answers the finalized tag.`, EXIT.FAILURE, { ...details, error: out.error });
    fail("NOT_FINAL", `${what}: not final after ${Math.round(out.waitedMs / 100) / 10} s (the bound: ${waitWords}): the node's ${out.tag === "latest" ? "head" : "finalized block"} must be at or past block ${out.need}, and ${out.last}. ${sentence} Run again with --resume: it checks the same thing before it goes on (--finality-wait SECONDS waits longer).`, EXIT.FAILURE, { ...details, last: out.last, waitedMs: out.waitedMs });
  };
  where.phase = "steps";
  try {
    writeFileSync(join(o.out, "plan.json"), toJSON(planDoc));
    await settle({ journal, rpc, pub, o, account, log, reservoir });
    // the journal's own pending transactions are settled; anything still pending from this signer is someone else's
    const [nonceMined, noncePending] = (await rpc.batch([["eth_getTransactionCount", [account.address, "latest"]], ["eth_getTransactionCount", [account.address, "pending"]]])).map(Number);
    // with --replace, the journal's own pending transactions stay in the pool until their replacements are sent
    const replacing = new Set(Object.values(journal.j.steps).flatMap((e) => e.transactions.filter((t) => t.state === "replacing").map((t) => t.nonce)));
    if (noncePending - nonceMined > replacing.size) fail("PENDING", `the signer has ${noncePending - nonceMined} transaction(s) pending on this node that this journal did not send (nonce ${nonceMined} mined, ${noncePending} pending). Wait for them, then run again with --resume.`, EXIT.CONFLICT);
    let nextNonce = nonceMined;

    const send = async (step, { to, data, publication }) => {
      const entry = journal.stepOf(step);
      kill(step, "before-send");
      const { block, fee: feeNow } = await fees.now();
      // --replace: this step's transaction from an earlier run is still pending; this one goes out at its nonce, with a
      // fee of at least the old one × 1.125 + 1 wei, and whichever of them is mined first is the step's
      const replacement = entry.replace ?? null;
      const fee = replacement ? replacementFee(feeNow, replacement.floor) : feeNow;
      const pendingOld = entry.transactions.filter((t) => t.state === "replacing");
      if (replacement) {
        const latest = Number(await rpc.call("eth_getTransactionCount", [account.address, "latest"]));
        if (latest > replacement.nonce) {
          // the old one was mined meanwhile (or the nonce went to something else): never sent again. Every hash this
          // step ever signed at that nonce is asked for, the ones marked dropped or refused too: a node may have
          // held one it later said it did not know
          const atNonce = entry.transactions.filter((t) => t.nonce === replacement.nonce && t.state !== "mined");
          for (const t of atNonce) {
            const r = await rpc.call("eth_getTransactionReceipt", [t.hash]);
            if (r && r.blockNumber) {
              mined(t, r);
              delete entry.replace;
              for (const u of atNonce) if (u !== t) u.state = "replaced";
              journal.save();
              log(`efs-deploy: ${step.id}: ${t.hash} from the earlier run was mined (block ${t.blockNumber}) before its replacement was sent; nothing was sent`);
              if (t.status !== "success") fail("REVERTED", `step ${step.id} (${entry.what}) was mined and reverted (${t.hash}, block ${t.blockNumber}).`, EXIT.FAILURE, { step: step.id, hash: t.hash });
              return { ...r, transactionHash: t.hash };
            }
          }
          fail("NONCE_USED", `step ${step.id}: nonce ${replacement.nonce} of ${account.address} was used by a transaction this journal did not send: none of ${atNonce.map((t) => t.hash).join(", ")} has a receipt. Nothing was sent. Find out what used it, then run again with --resume.`, EXIT.CONFLICT, { step: step.id, nonce: replacement.nonce });
        }
      }
      const call = { from: account.address, to, data };
      let estimated;
      let unsimulated = null;
      // at "latest", named: a node may estimate at "pending" by default (anvil does), where a transaction of this
      // step still in the pool (one --replace is replacing) would already have run. A refusal to estimate above the
      // node's cap is asked again three times (a load-balanced endpoint may answer from another backend); then, with
      // --size-from-reference, the step is sized from the trusted reference's measurement, else it stops unsent.
      for (let attempt = 1; ; attempt++) {
      try { estimated = BigInt(await rpc.call("eth_estimateGas", [call, "latest"])); break; } catch (e) {
        if (e.transport || e.guard) throw e;
        const cap = estimateCapOf(e);
        if (cap !== null && attempt < 4) { await sleep(o.rehearsal ? 50 : 2000); continue; }
        if (cap !== null) {
          const m = refSameSchedule ? reference.split.get(step.id) : undefined;
          if (o.sizeFromReference && m) {
            estimated = BigInt(m.total);
            unsimulated = { cap, attempts: attempt, reference: reference.path.split("/").slice(-2).join("/") };
            log(`efs-deploy: ${step.id} (${entry.what}): the node refused ${attempt} times to estimate above ${capWords(cap)}; --size-from-reference: its limit is from the measured ${n(m.total)} gas in ${unsimulated.reference}, and it is sent without this node simulating it`);
            break;
          }
          entry.state = "failed";
          entry.failure = { at: "eth_estimateGas", error: e.rpc?.message ?? e.message, estimateCap: cap, attempts: attempt };
          journal.save();
          if (!o.sizeFromReference) fail("ESTIMATE_CAP", `step ${step.id} (${entry.what}) was not sent: the node refuses to estimate above ${capWords(cap)} (${attempt} tries: ${e.rpc?.message ?? e.message}). Run again with --resume against an endpoint of chain ${o.chainId} without the cap (the journal does not pin the RPC URL; on 2026-12-05 Alchemy and Tenderly's public gateway had none on Sepolia), or with --resume --size-from-reference to size such steps from the measured reference of this release without this node simulating them.`, EXIT.FAILURE, { step: step.id, cap, attempts: attempt });
          fail("ESTIMATE", `step ${step.id} (${entry.what}) was not sent: the node refuses to estimate above ${capWords(cap)} (${attempt} tries), and this step has no measured split in a reference of this release to size it from. Run again with --resume against an endpoint without the cap.`, EXIT.FAILURE, { step: step.id, cap, attempts: attempt });
        }
        const why = await diagnose(rpc, call);
        entry.state = "failed";
        entry.failure = { at: "eth_estimateGas", error: e.rpc?.message ?? e.message, ...why };
        journal.save();
        fail("ESTIMATE", `step ${step.id} (${entry.what}) was not sent: the node cannot estimate it: ${e.rpc?.message ?? e.message}. The same call: ${why.call}.${Array.isArray(why.haltedAt) && why.haltedAt.length ? ` The trace stops on ${why.haltedAt.map((h) => `${h.op} (depth ${h.depth}, pc ${h.pc})`).join(", ")}.` : ""}`, EXIT.FAILURE, { step: step.id, ...entry.failure });
      }
      }
      // on a reservoir schedule: the step's state gas, from a simulation where the node serves one, else from the
      // reference's measurement of the same step, else the plan's lower bound; the measurement also floors execution
      let split = null;
      if (reservoir) {
        const measured = reference?.split.get(step.id) ?? null;
        const simulated = preflight?.traceCall ? await simulatedStateGas(rpc, call) : null;
        const bound = staticStateGas(step);
        const st = simulated ?? (measured ? { stateGas: measured.state, basis: `measured: ${reference.path.split("/").slice(-2).join("/")}` } : bound);
        split = { state: st.stateGas, basis: st.basis, model: measured ? { execution: measured.execution, total: measured.total } : null };
      }
      const limit = gasLimitFor({ reservoir, cap: o.txGasCap, blockGasLimit: block.gasLimit, estimate: estimated, margin: o.gasMargin, state: split?.state ?? null, model: split?.model ?? null });
      if (!limit.ok) {
        entry.state = "failed";
        entry.failure = { at: "gas cap", estimated: estimated.toString(), cap: limit.bound.toString(), ...(split ? { stateGas: split.state, stateBasis: split.basis, execution: limit.execution?.toString() } : {}) };
        journal.save();
        fail("GAS_CAP", `step ${step.id} (${entry.what}) was not sent: ${limit.detail}${o.txGasCap !== null && !reservoir ? ` (--tx-gas-cap ${n(o.txGasCap)}: ${o.txGasCapSource})` : ""}; block gas limit ${n(block.gasLimit)}. It cannot fit one transaction.`, EXIT.FAILURE, { step: step.id, estimated: estimated.toString(), cap: limit.bound.toString(), txGasCap: o.txGasCap, blockGasLimit: block.gasLimit.toString() });
      }
      const gas = limit.gas;
      const have = BigInt(await rpc.call("eth_getBalance", [account.address, "latest"]));
      if (have < gas * fee.ceiling) {
        fail("FUNDS", `step ${step.id} (${entry.what}) was not sent: a transaction of ${n(gas)} gas offering ${fee.ceiling} wei a gas needs ${eth(gas * fee.ceiling)}; the signer holds ${eth(have)}. Short by ${eth(gas * fee.ceiling - have)} (${gas * fee.ceiling - have} wei). Fund ${account.address} and run again with --resume.`, EXIT.FAILURE, { step: step.id, balanceWei: have.toString(), needWei: (gas * fee.ceiling).toString(), shortfallWei: (gas * fee.ceiling - have).toString() });
      }
      // the proof step: the first transaction whose gas limit is above 2^24 goes out as a hard checkpoint; if it is
      // not mined, or reverts, nothing else is sent. A journal that already holds a mined one has had its proof.
      const proof = gas > BigInt(EIP7825_CAP) && !Object.values(journal.j.steps).some((x) => x.transactions.some((t) => t.status === "success" && BigInt(t.gasLimit) > BigInt(EIP7825_CAP)));
      if (proof) {
        journal.j.proofStep = { id: step.id, gasLimit: gas.toString(), state: "sending" };
        log(`efs-deploy: PROOF STEP ${step.id} (${entry.what}): the first transaction with a gas limit above ${n(EIP7825_CAP)} (${n(gas)}${split ? `; about ${n(split.state)} state gas, ${n(limit.execution)} execution` : ""}). The run waits for it and stops if it is not mined or reverts; nothing else is sent until it is in a block.`);
      }
      // a call to an address with no code is mined and does nothing: the last read before the transaction is signed
      // is of the code it calls, at the head (the node guard), and it must be the plan's
      const target = targets.get(String(to).toLowerCase());
      const fault = target ? await targetFault(rpc, target) : `the plan names no code for ${to}, so nothing says what a call there must find`;
      if (fault) {
        entry.failure = { at: "target code", to, fault };
        journal.save();
        fail("TARGET_CODE", `step ${step.id} (${entry.what}) was not sent: ${fault}. A transaction to an address without the planned code is mined and does nothing, or does something else; a creation that a reorganisation dropped leaves exactly that. Nothing was sent for this step. Run again with --resume: every step is judged afresh from the chain, and what is missing is sent again.`, EXIT.FAILURE, { step: step.id, to, fault });
      }
      const nonce = replacement ? replacement.nonce : Math.max(nextNonce, Number(await rpc.call("eth_getTransactionCount", [account.address, "latest"])));
      const raw = await account.signTransaction({ chainId: o.chainId, to, data, value: 0n, gas, nonce, ...fee.tx });
      const hash = keccak256(raw);
      // on record before it leaves: a run that dies after this line still knows the hash
      const tx = { hash, nonce, to, gasLimit: gas.toString(), gasEstimate: unsimulated ? null : estimated.toString(), gasLimitRule: unsimulated ? `the node refused to estimate above ${capWords(unsimulated.cap)} (${unsimulated.attempts} tries); the limit is from the measured reference (${unsimulated.reference}: ${estimated} gas), not simulated by this node: ${limit.rule}` : limit.rule, ...(unsimulated ? { unsimulated: true, estimateCap: unsimulated.cap } : {}), ...(split ? { plannedStateGas: split.state, plannedStateBasis: split.basis, plannedExecutionGas: limit.execution.toString() } : {}), ...feeFacts(fee), publication, sentAt: new Date().toISOString(), state: "pending", ...(replacement ? { replaces: replacement.of.at(-1) } : {}) };
      entry.transactions.push(tx);
      entry.state = "pending";
      delete entry.failure;
      journal.save();
      let r;
      try {
        where.sent = hash;
        try { await rpc.call("eth_sendRawTransaction", [raw]); } catch (e) {
          if (e.transport) fail("NODE_UNREACHABLE", `step ${step.id}: the node did not answer eth_sendRawTransaction (${e.cause?.code ?? e.message}); ${hash} may or may not have reached it. It is in the journal as pending. Run again with --resume.`, EXIT.FAILURE, { step: step.id, hash });
          if (!/already known|already imported|known transaction/i.test(e.message)) {
            tx.state = "refused";
            tx.error = e.rpc?.message ?? e.message;
            entry.state = "failed";
            journal.save();
            fail("REFUSED", `step ${step.id} (${entry.what}): the node refused the transaction: ${tx.error}`, EXIT.FAILURE, { step: step.id, hash, error: tx.error });
          }
        }
        sent++;
        nextNonce = nonce + 1;
        kill(step, "after-send");
        r = await waitReceipt({ rpc, pub, hash, others: pendingOld.map((t) => t.hash), step: step.id, sender: account.address, timeoutMs: o.receiptTimeoutMs, pollMs: o.pollMs, pool: false });
        if (replacement) {
          // whichever was mined is the step's; the others can no longer be (one nonce)
          const winner = [tx, ...pendingOld].find((t) => t.hash === r.transactionHash) ?? tx;
          for (const t of [tx, ...pendingOld]) if (t !== winner) t.state = "replaced";
          delete entry.replace;
          if (winner !== tx) {
            mined(winner, r);
            if (winner.status === "success") entry.state = "mined";
            journal.save();
            log(`efs-deploy: ${step.id}: the earlier ${winner.hash} was mined (block ${winner.blockNumber}), not its replacement ${hash}`);
            if (winner.status !== "success") fail("REVERTED", `step ${step.id} (${entry.what}) was mined and reverted (${winner.hash}, block ${winner.blockNumber}).`, EXIT.FAILURE, { step: step.id, hash: winner.hash });
            return { ...r, transactionHash: winner.hash };
          }
          log(`efs-deploy: ${step.id}: replacement ${hash} (nonce ${nonce}, ${floorLine(feeFacts(fee))}) was mined; ${replacement.of.join(", ")} replaced`);
        }
        mined(tx, r);
        // mined, not done: done is said after the step's own check, once its block is final by the chain's rule
        if (tx.status === "success") entry.state = "mined";
        if (reservoir) await splitStateGas(rpc, tx, o.txGasCap ?? EIP7825_CAP, log, step.id);
        journal.save();
        log(`efs-deploy: ${step.id.padEnd(11)} ${entry.what.slice(0, 40).padEnd(40)} ${tx.status === "success" ? "ok " : "REVERTED"} ${n(tx.gasUsed).padStart(11)} gas (limit ${n(gas)}${tx.stateGas !== undefined && tx.stateGas !== null ? `; state ${n(tx.stateGas)}, execution ${n(tx.executionGas)}` : ""}) block ${tx.blockNumber} ${hash}`);
        if (tx.status !== "success") {
          entry.state = "failed";
          journal.save();
          const why = await diagnose(rpc, call);
          fail("REVERTED", `step ${step.id} (${entry.what}) was mined and reverted (${hash}, block ${tx.blockNumber}, ${n(tx.gasUsed)} of ${n(gas)} gas). The same call now: ${why.call}.`, EXIT.FAILURE, { step: step.id, hash, gasUsed: tx.gasUsed, gasLimit: gas.toString(), ...why });
        }
      } catch (e) {
        if (!proof || !(e instanceof FixtureError)) throw e;
        journal.j.proofStep.state = `failed: ${e.code}`;
        journal.save();
        fail("PROOF_STEP", `the proof step ${step.id} (${entry.what}, gas limit ${n(gas)}, above ${n(EIP7825_CAP)}) did not go through: ${e.code}: ${e.message}\nNothing else was sent. Find out why this chain did not take a transaction above 2^24 before going on; run again with --resume once it is understood.`, e.exitCode, { step: step.id, hash, cause: e.code, causeDetails: e.details });
      }
      if (proof) { journal.j.proofStep.state = "mined"; journal.j.proofStep.hash = hash; journal.save(); log(`efs-deploy: proof step ${step.id} mined in block ${tx.blockNumber}: this chain takes a gas limit of ${n(gas)}`); }
      return { ...r, transactionHash: hash };
    };

    await runPlanSteps({
      plan: { ...plan, steps: runSteps }, pub, sender: account.address, send,
      beforeStep: (step) => { where.step = step.id; where.sent = null; },
      onStep: async (step, { sent: didSend, why }) => {
        const entry = journal.stepOf(step);
        const wasDone = entry.state === "done";
        // found done on the chain while a --replace was due: the earlier transaction was mined after all, or not
        for (const t of entry.transactions.filter((x) => x.state === "replacing")) {
          const r = await rpc.call("eth_getTransactionReceipt", [t.hash]);
          if (r && r.blockNumber) mined(t, r); else t.state = "replaced";
        }
        delete entry.replace;
        // the step is on the chain. It is done when the block of its transaction is final by the chain's rule and the
        // receipt, read again, still names that block; until then the journal says mined. Depth 0 waits for nothing
        // and reads nothing more. A step the journal already calls done was final when it was written.
        const held = minedOf(entry);
        if (!wasDone && held.length && waits(fin)) {
          entry.state = "mined";
          journal.save();
          const out = finalOrStop({ ...(await untilFinal({ rpc, txs: held, tag: stepTag, depth: fin.blocks ?? 0, waitMs: fin.waitMs, pollMs: o.pollMs })), tag: stepTag }, {
            step: step.id, what: `step ${step.id} (${entry.what})`,
            sentence: `The step is in the journal as mined, not done, and nothing further was sent.`,
          });
          entry.final = { rule: fin.rule, ...(fin.rule === "depth" ? { blocks: fin.blocks } : {}), block: out.need, seen: out.seen };
          if (out.waitedMs >= 1000) log(`efs-deploy: ${step.id.padEnd(11)} final after ${Math.round(out.waitedMs / 100) / 10} s (${stepTag === "finalized" ? "finalized block" : "head"} ${out.seen})`);
        }
        entry.state = "done";
        if (!didSend) {
          entry.recognised = why;
          if (!entry.transactions.some((t) => t.status === "success")) log(`efs-deploy: ${step.id.padEnd(11)} ${entry.what.slice(0, 40).padEnd(40)} not sent: ${why}`);
        }
        journal.save();
        kill(step, "after-step");
      },
    });
  } catch (thrown) {
    // a read the node guard refused comes out of viem wrapped: the guard's own failure (NODE_BEHIND) is the one to report
    const e = thrown instanceof FixtureError ? thrown : guardFailure(rpc, thrown) ?? thrown;
    const down = unreachable(e);
    journal.end(e instanceof FixtureError ? e.code : down ? "NODE_UNREACHABLE" : "FAILURE");
    try { writeGasTable({ o, journal: journal.j, plan, summary, runSteps }); } catch { /* the failure below is the one to report */ }
    if (e instanceof FixtureError) throw e;
    if (down) fail("NODE_UNREACHABLE", `the node stopped answering (${down.cause?.code ?? down.message}). Everything sent so far is in ${journal.path}; run again with --resume.`);
    fail("FAILURE", `${e.shortMessage ?? e.message}\nEverything sent so far is in ${journal.path}; after fixing the cause, run again with --resume.`, EXIT.FAILURE, { stack: e.stack });
  }

  // a run that stopped where it was told to: no manifest and no verify (they describe a whole Realm)
  if (partial) {
    journal.end(`stopped after ${o.stopAfter}`);
    const gas = writeGasTable({ o, journal: journal.j, plan, summary, runSteps });
    log(`efs-deploy: stopped after ${o.stopAfter} as asked: ${gas.totals.transactions} transactions, ${n(gas.totals.gasUsed)} gas; largest ${gas.totals.largest?.id ?? "-"} ${gas.totals.largest ? n(gas.totals.largest.gasUsed) : ""}. No manifest and no verify: the Realm is not complete. Run again with --resume (and a later --stop-after, or none) to continue.`);
    return { ok: true, command: "deploy", partial: true, stoppedAfter: o.stopAfter, ...summary, finality: { rule: fin.rule, blocks: fin.blocks ?? null, waitMs: fin.waitMs, source: fin.source }, sent, resumed: !!o.resume, out: o.out, journal: journal.path, gasTable: gas.paths.json, gasTableMarkdown: gas.paths.markdown, totals: gas.totals, wallMs: gas.wallMs, thisRunMs: Date.now() - started, runs: gas.runs, addresses: plan.addresses, verified: { skipped: true } };
  }

  // 6. the manifest, read back from the chain; 7. verify: the fixture's checks, reads only
  // the manifest and expected.json are written under a temporary name, verified there, and take their real names
  // only once verify passes: an efs-deployment.json in --out is always a verified one
  const final = { manifest: join(o.out, MANIFEST), expected: join(o.out, EXPECTED) };
  const unverified = { manifest: join(o.out, UNVERIFIED_MANIFEST), expected: join(o.out, UNVERIFIED_EXPECTED) };
  const paths = { ...final, journal: journal.path, plan: join(o.out, "plan.json"), verify: join(o.out, "verify.json") };
  const sendNote = sent === 0 ? "nothing was sent." : `this run sent ${sent} transaction${sent === 1 ? "" : "s"} (journal: ${journal.path}).`;
  let verified = { skipped: true };
  let outcome = "FAILURE";
  where.step = where.sent = null;
  where.phase = "manifest";
  try {
    // a lagging node may have answered "unknown" for a transaction that was mined (it was then marked dropped or
    // replaced, and the step found done on the chain): ask once more for the receipt of every such transaction
    for (const entry of Object.values(journal.j.steps)) {
      if (entry.state !== "done" || entry.transactions.some((t) => t.status === "success")) continue;
      for (const t of entry.transactions.filter((x) => x.state !== "mined")) {
        const r = await rpc.call("eth_getTransactionReceipt", [t.hash]);
        if (r && r.blockNumber) { const was = t.state; mined(t, r); log(`efs-deploy: ${t.hash} (${entry.what}), marked ${was} earlier, has a receipt now: block ${t.blockNumber}`); }
      }
    }
    journal.save();
    // the manifest is written only over final state. One wait until the last receipt's block is final (the node's
    // finalized block, for every rule that waits; depth 0 says the chain does not reorganise, so nothing waits and
    // the tag is not read: anvil answers it with its head less 64 blocks). Then every receipt of the journal is read
    // again, and each must still name the block the journal holds.
    const attempts = manifestAttempts(journal.j, runSteps);
    const heldAll = [...attempts.keys()];
    const flat = [];
    let genesisPin = null;
    if (heldAll.length) {
      const lastTx = heldAll.reduce((a, t) => (t.blockNumber > a.blockNumber ? t : a));
      const tag = waits(fin) ? "finalized" : "latest";
      const sentence = `Every step is on the chain; no manifest was written, and ${sendNote}`;
      if (waits(fin)) finalOrStop({ ...(await untilFinal({ rpc, txs: [lastTx], tag, waitMs: fin.waitMs, pollMs: o.pollMs })), tag }, { what: `the last transaction of the deployment (block ${lastTx.blockNumber})`, sentence });
      let seen = null;
      for (let i = 0; i < heldAll.length; i += READ_AGAIN) {
        const part = heldAll.slice(i, i + READ_AGAIN);
        for (let attempt = 0; ; attempt++) {
          const { at, verdicts, receipts, blocks } = await readAgain(rpc, tag, part);
          const bad = verdicts.findIndex((v) => v.state === "moved" || v.state === "gone");
          if (bad >= 0) finalOrStop({ state: "reorganised", tx: part[bad], verdict: verdicts[bad], seen: at.number }, { what: "before the manifest, every receipt was read again", sentence: `No manifest was written, and ${sendNote}` });
          const unsure = verdicts.find((v) => v.state === "cannot say");
          let lacks = unsure ? unsure.why : at.number === null ? `eth_getBlockByNumber("${tag}"): ${at.error}` : waits(fin) && at.number < lastTx.blockNumber ? `the node's finalized block is ${at.number}, below the last receipt's block ${lastTx.blockNumber}, which it had reached a moment before` : null;
          if (lacks === null) {
            // Keep the receipt batch bounded. Ask for just these signed calls, not whole blocks of transactions.
            const claims = part.flatMap((tx, k) => {
              const { id, step } = attempts.get(tx);
              const receipt = receipts[k];
              if (!sameHash(receipt.transactionHash, tx.hash) || receipt.status !== (tx.status === "success" ? "0x1" : "0x0")) {
                fail("MANIFEST", `${id}: the receipt does not confirm ${tx.hash} as ${tx.status}; no manifest was written`);
              }
              return tx.status === "success" ? [{ step, tx, receipt, block: blocks[k] }] : [];
            });
            const calls = claims.length ? await rpc.batch(claims.map(({ tx }) => ["eth_getTransactionByHash", [tx.hash]]), { settled: true }) : [];
            const missing = calls.findIndex((c) => c.error || !c.result);
            if (missing < 0) {
              for (const [k, claim] of claims.entries()) {
                const { step, tx, receipt } = claim;
                if (step.id === "G18") genesisPin = creationReceipt(receipt, tx, plan.addresses);
                flat.push(await manifestRow(plan, pub, claim, calls[k].result));
              }
              seen = at.number;
              break;
            }
            lacks = `the node did not return the transaction for ${claims[missing].step.id} (${claims[missing].tx.hash})`;
          }
          if (attempt >= GUARD_RETRIES) fail("RECEIPTS_UNREAD", `before the manifest, every receipt of the journal is read again and must name the block the journal holds; the node could not confirm that (asked ${attempt + 1} times): ${lacks}. ${sentence} Run again with --resume, or against another node of chain ${o.chainId}.`, EXIT.FAILURE, { lacks });
          await sleep((o.rehearsal ? 50 : 1500) * (attempt + 1));
        }
      }
      journal.j.final = { rule: fin.rule, ...(fin.rule === "depth" ? { blocks: fin.blocks } : {}), tag, lastBlock: lastTx.blockNumber, seen, receiptsReadAgain: heldAll.length };
      journal.save();
      log(`efs-deploy: ${heldAll.length} receipts read again: each names the block the journal holds; the last is in block ${lastTx.blockNumber}${waits(fin) ? `, and the finalized block is ${seen}` : ` (${ruleWords(fin)})`}`);
    }
    const accounts = await rpc.call("eth_accounts").catch((e) => { if (e.transport) throw e; return []; });
    const signer = { signerCapable: accounts.length > 0, accounts: accounts.length, signing: "local (eth_sendRawTransaction)", unsignedSend: "not probed" };
    const head = await rpc.call("eth_getBlockByNumber", ["latest", false]);
    const chain = {
      target, hardfork: o.hardfork, feeSchedule: o.feeSchedule, pair, ...(pairNote ? { pairNote } : {}), txGasCap: o.txGasCap, txGasCapEnforced: o.txGasCap !== null,
      txGasCapRule: o.txGasCap === null ? null : reservoir
        ? `${o.txGasCapSource}; EIP-8037: the cap bounds execution gas only, and a gas limit above it holds a state-gas reservoir, so the deployer sized each limit from eth_estimateGas without clamping it at the cap; it did not probe the chain`
        : `${o.txGasCapSource}; the deployer signed nothing above it and did not probe the chain${o.profile?.txGasCap.chainLimit ? ` (${o.profile.name} refuses a transaction above ${n(o.profile.txGasCap.chainLimit)} gas)` : ""}`,
      blockGasLimit: Number(head.gasLimit), atBlock: Number(head.number), snapshot: "taken when the deployment finished; read live values from the chain",
      // what the chain reported when this run started; a fixed base fee changes only by an upgrade of the chain
      ...(o.fixedBaseFee ? { baseFee: { fixed: fees.start.baseFee.toString() } } : {}),
    };
    // runPlanSteps annotates the fixture's seed steps with send-time hashes and simulation results. Even on
    // a fresh run, deploymentDocument must take those fields only from the checked receipts.
    const steps = plan.steps.map(({ txHash, publication, ...step }) => step);
    const deployment = await deploymentDocument({ plan: { ...plan, steps }, planHash: planDoc.planHash, pub, url: safeRpc(o.rpc).url, factoryMethod: "preexisting", journal: flat, account, signer, chain });
    // the fields that describe the fixture itself are replaced: the factory found here, the one actor, the grade
    deployment.factory = { address: factory.address, method: "preexisting", kind: factory.kind, selection: factory.selection, runtimeCodehash: factory.runtimeCodehash };
    deployment.actors = { owner: account.address, fixturePrincipal: account.address, fixturePrincipalId: plan.seed.principalId, declarationKey: plan.declarationKey, deployer: account.address };
    // a network is open to anyone: the Types' planned evidence and what the chain holds, side by side
    deployment.typeDeclarations = await typeDeclarationsOf(pub, plan, Object.fromEntries(flat.map((j) => [j.id, j])));
    deployment.evidenceGrade = o.rehearsal ? "local-rehearsal" : "network-deployment";
    // --no-seed: the root folder is published (the gateway is bound to it), the sample files are not
    deployment.seed.sampleFiles = o.seed;
    if (deployment.activation.blockNumber === null) {
      // the activation was on the chain before this journal began: the ledger itself says when
      const d = await pub.readContract({ address: plan.addresses.ledgerReads, abi: plan.local.abis.LedgerReads, functionName: "describe", args: [plan.addresses.ledgerProxy] });
      deployment.activation.blockNumber = Number(d.revisionBlock);
    }
    let unproved = null;
    if (!genesisPin) {
      // the genesis call (G18) is not in this journal: the first block in which the ledger proxy it creates holds
      // code, proved from the chain (creationBlock: no empty answer is believed without the factory's code beside it)
      const why = [];
      const found = await creationBlock(rpc, plan.addresses.ledgerProxy, Number(head.number), { witness: { address: factory.address, runtimeCodehash: factory.pinnedRuntimeCodehash }, why });
      if (found) {
        genesisPin = { blockNumber: found.number, blockHash: found.hash, txHash: null };
        Object.assign(deployment.genesis, genesisPin);
      }
      else unproved = why.at(-1) ?? null;
      log(`efs-deploy: the genesis call (G18) is not in this journal; ${found ? `the ledger proxy ${plan.addresses.ledgerProxy} first holds code in block ${found.number}: its creation event is in that block, and block ${found.number - 1} has the factory's code and none at the proxy's address (${found.probes} blocks asked)` : `its block could not be proved from the chain: ${unproved}`}`);
    }
    if (!genesisPin || deployment.genesis.blockNumber === null || deployment.activation.blockNumber === null) {
      fail("MANIFEST", `the ${deployment.genesis.blockNumber === null ? "genesis" : "activation"} block is not known: this journal has no receipt for it, and the node could not ${unproved ? `prove it (${unproved})` : "say"} (a node that lags, or one that keeps no state for older blocks). No manifest was written, and ${sendNote} Run again with --resume once the node has caught up, or against a node that serves recent state.`, EXIT.FAILURE, unproved ? { unproved } : undefined);
    }
    const expected = expectedDocument(plan, deployment);
    const schemaErrors = validate(JSON.parse(toJSON(deployment)), "efs-deployment-2.schema.json");
    if (schemaErrors.length) fail("MANIFEST", `the deployment manifest does not validate against schemas/efs-deployment-2.schema.json: ${schemaErrors.join("; ")}`);
    // an older verified manifest in --out no longer describes this run until this one is verified
    for (const p of Object.values(final)) rmSync(p, { force: true });
    writeFileSync(unverified.manifest, toJSON(deployment));
    writeFileSync(unverified.expected, toJSON(expected));
    if (o.verify !== false) {
      const t0 = Date.now();
      const v = await verifyChain({
        name: `chain ${o.chainId}`, url: o.rpc, chainId: o.chainId, realmSalt: o.realmSalt, artifacts: o.artifacts, planOptions, docDir: o.out,
        docName: UNVERIFIED_MANIFEST, expectedName: UNVERIFIED_EXPECTED, signerCapable: signer.signerCapable, rules: chain,
        genesisPin, evidenceGrade: o.rehearsal ? "local-rehearsal" : "network-deployment",
        probeTxGasCap: false, strictBlockGasLimit: o.rehearsal, gasModelPair: pair, planFile: paths.plan, seed: o.seed,
        rpcOptions: { allow: new Set(READ_METHODS), timeoutMs: rpcOptions.timeoutMs }, label: "efs-deploy verify", log,
        // the block the checks are made at may not be below the last block this run holds a receipt from
        minBlock: guard.mark, guard: { retries: GUARD_RETRIES, pauseMs: o.rehearsal ? 50 : 1500 },
      });
      verified = { skipped: false, ok: v.ok, checks: v.checks, failures: v.failures, notes: v.notes, ms: Date.now() - t0, coldPin: v.coldPin, block: v.block, guard: v.guard };
      writeFileSync(paths.verify, toJSON({ ...v, rpcUrl: shownRpc(o.rpc) }));
      // where the rule waits, the block the checks read must itself be final before their manifest takes its name:
      // a step this journal did not send (one found on the chain) has no receipt to wait for, and this covers it
      if (v.ok && waits(fin) && v.block) {
        const out = await untilBlockFinal({ rpc, number: v.block.number, hash: v.block.hash, waitMs: fin.waitMs, pollMs: o.pollMs });
        if (out.state === "changed") fail("REORG", `the checks read block ${v.block.number} with the hash ${v.block.hash}, and before that block was final the chain had another there (${out.now}): what they read is not part of the chain. No manifest was written, and ${sendNote} Run again with --resume.`, EXIT.FAILURE, { block: v.block.number, was: v.block.hash, now: out.now });
        finalOrStop({ ...out, tag: "finalized" }, { what: `block ${v.block.number}, which the verify checks read`, sentence: `Every step is on the chain and every check passed; no manifest was written, and ${sendNote}` });
        verified.final = { block: v.block.number, finalized: out.seen };
      }
      // Verification and finality can take minutes. Do not promote documents changed during that wait.
      if (v.ok && [[unverified.manifest, deployment], [unverified.expected, expected], [paths.plan, planDoc], ...(declarations ? [[keptFile, declarations.text]] : [])]
        .some(([file, body]) => !existsSync(file) || readFileSync(file, "utf8") !== (typeof body === "string" ? body : toJSON(body)))) {
        verified.ok = v.ok = false;
        v.failures.push("documents changed during verification; run again with --resume");
        writeFileSync(paths.verify, toJSON({ ...v, rpcUrl: shownRpc(o.rpc) }));
      }
      if (v.ok) {
        renameSync(unverified.manifest, final.manifest);
        renameSync(unverified.expected, final.expected);
      } else {
        // verify.json keeps the failures; no manifest is left that a reader could take for a deployment
        for (const p of Object.values(unverified)) rmSync(p, { force: true });
        paths.manifest = paths.expected = null;
      }
    } else {
      Object.assign(paths, unverified);
      log(`efs-deploy: --no-verify: the manifest is ${unverified.manifest}, not verified; run again with --resume (without --no-verify) to verify it and give it its name`);
    }
    outcome = verified.skipped ? "deployed" : verified.ok ? "verified" : "VERIFY_FAILED";
  } catch (thrown) {
    const e = thrown instanceof FixtureError ? thrown : guardFailure(rpc, thrown) ?? thrown;
    outcome = e instanceof FixtureError ? e.code : unreachable(e) ? "NODE_UNREACHABLE" : "FAILURE";
    if (!(e instanceof FixtureError) && unreachable(e)) fail("NODE_UNREACHABLE", `every step is on the chain, but the node stopped answering before the manifest and the verify checks were done (${unreachable(e).cause?.code ?? unreachable(e).message}). Run again with --resume: nothing will be sent, and they will be written.`);
    throw e;
  } finally {
    journal.end(outcome);
  }
  const gas = writeGasTable({ o, journal: journal.j, plan, summary, runSteps });
  log(`efs-deploy: ${gas.totals.transactions} transactions, ${n(gas.totals.gasUsed)} gas, ${eth(gas.totals.costAtFeeWei)} at ${journal.j.fee.feePerGas} a gas (paid ${eth(gas.totals.paidWei)}); largest ${gas.totals.largest?.id ?? "-"} ${gas.totals.largest ? n(gas.totals.largest.gasUsed) : ""}; ${(gas.wallMs / 1000).toFixed(1)} s over ${gas.runs} run(s)`);
  log(`efs-deploy: ${paths.manifest ? `manifest ${paths.manifest}` : `no manifest (verify failed; ${paths.verify} lists the failures)`}; gas table ${gas.paths.markdown}`);
  const result = {
    ok: verified.skipped || verified.ok, command: "deploy", ...summary, finality: { rule: fin.rule, blocks: fin.blocks ?? null, waitMs: fin.waitMs, source: fin.source, ...(journal.j.final ?? {}) }, sent, resumed: !!o.resume,
    out: o.out, ...paths, gasTable: gas.paths.json, gasTableMarkdown: gas.paths.markdown, totals: gas.totals, wallMs: gas.wallMs, thisRunMs: Date.now() - started, runs: gas.runs,
    addresses: plan.addresses, root: plan.seed.root, verified,
  };
  if (!result.ok) fail("VERIFY_FAILED", `the deployment is on the chain, but ${verified.failures.length} of ${verified.checks} verify checks failed, so no efs-deployment.json was written (${paths.verify} lists the failures):\n  ${verified.failures.join("\n  ")}`, EXIT.MISMATCH, result);
  return result;
}

const feeFacts = (fee) => (fee.mode === "legacy"
  ? { feeMode: fee.mode, gasPrice: fee.gasPrice.toString() }
  : { feeMode: fee.mode, baseFeePerGas: fee.baseFee.toString(), maxFeePerGas: fee.tx.maxFeePerGas.toString(), maxPriorityFeePerGas: fee.tx.maxPriorityFeePerGas.toString(), ...(fee.multiplier ? { multiplier: fee.multiplier } : {}), ...(fee.stated ? { statedBaseFeePerGas: fee.stated.toString() } : {}) });
export const feeLine = (fee) => (fee.mode === "legacy" ? `legacy gasPrice ${fee.gasPrice} wei (${gwei(fee.gasPrice)})`
  : fee.mode === "fixed-base-fee" ? `fixed base fee ${fee.baseFee} wei (${gwei(fee.baseFee)}) as the chain reports it${fee.stated !== null ? `, ${gwei(fee.stated)} stated` : ""}; maxFeePerGas ${gwei(fee.tx.maxFeePerGas)} (the larger), tip 0`
  : `EIP-1559: base fee ${fee.baseFee} wei (${gwei(fee.baseFee)}) × ${fee.multiplier} + tip ${fee.tip} = maxFeePerGas ${fee.tx.maxFeePerGas}`);

/** On a reservoir schedule: the state gas a mined transaction drew (stateGasOf) and the execution part, its gas used
 *  less that. The execution part is what EIP-7825's cap counts; above the cap less the intrinsic cost it would not
 *  run on a chain that enforces the split (anvil's amsterdam does not: it neither caps execution gas nor holds a
 *  reservoir), so the journal and the gas table flag it. */
async function splitStateGas(rpc, tx, cap, log, id) {
  const sg = await stateGasOf(rpc, tx.hash);
  if (!sg) { tx.stateGas = null; return; }
  tx.stateGas = sg.stateGas;
  tx.executionGas = tx.gasUsed - sg.stateGas;
  tx.stateDiff = { freshSlots: sg.freshSlots, accounts: sg.accounts, codeBytes: sg.codeBytes };
  tx.executionOverCap = tx.executionGas > cap;
  if (tx.executionOverCap) log(`efs-deploy: WARNING: ${id}: execution gas ${n(tx.executionGas)} (gas used ${n(tx.gasUsed)} less ${n(sg.stateGas)} of state gas, ${sg.basis}) is above the ${n(cap)} cap: a chain that enforces EIP-7825 on execution gas would not run it`);
}

// ---- when a mined step is done (the header; docs/design/node-guard.md) ----------------------------------------------

/** A finality rule in a few words. */
export const ruleWords = (f) => (f.rule === "final" ? "final (the node's finalized block is at or past the receipt's block)"
  : f.rule === "depth" ? `depth ${f.blocks} (${f.blocks === 0 ? "the chain does not reorganise: done at the first receipt" : `the head is ${f.blocks} block${f.blocks === 1 ? "" : "s"} past the receipt's block`})` : "undecided");
/** True when the rule makes a step wait after its receipt: every rule but depth 0. */
export const waits = (f) => !(f.rule === "depth" && f.blocks === 0);
const sameHash = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const blockHex = (b) => `0x${BigInt(b).toString(16)}`;
/** The transactions a journal entry holds as mined, each with the block the journal says it is in. */
const minedOf = (entry) => entry.transactions.filter((t) => t.state === "mined" && Number.isSafeInteger(t.blockNumber) && typeof t.blockHash === "string");
/** What `tag`'s block is, from a settled reply: {number, hash} or {number: null, error}. */
const tagBlock = (t) => (!t.error && t.result && /^0x[0-9a-fA-F]+$/.test(String(t.result.number)) ? { number: Number(t.result.number), hash: t.result.hash }
  : { number: null, error: t.error ? `the node answered it with an error (${String(t.error.message ?? t.error.code).slice(0, 160)})` : "the node answered it with no block" });

/**
 * What the chain says now of transactions the journal holds as mined, in ONE batch: the block the node answers for
 * `tag` ("finalized", or "latest" for the head), and for each transaction the chain's block of the journal's number
 * and the transaction's receipt. The batch reads at a tag, so the node guard sends it behind eth_blockNumber and does
 * not believe a node whose head is below the run's mark (NODE_BEHIND). Each transaction is one of:
 *   same        its receipt names the journal's block number and hash, and the chain's block of that number has
 *               that hash;
 *   moved       its receipt names another block: it was mined again elsewhere;
 *   gone        no receipt, AND the chain's block of that number has another hash. The absence is believed only
 *               beside that positive sign that the journal's block is no longer part of the chain;
 *   cannot say  anything else (an error, no receipt beside the journal's own block, no block of that number): the
 *               caller asks again.
 * Nothing is thrown for a request the node answers with an error, and nothing is read from an error's wording.
 */
export async function readAgain(rpc, tag, txs) {
  const [t, ...rest] = await rpc.batch([["eth_getBlockByNumber", [tag, false]], ...txs.flatMap((x) => [["eth_getBlockByNumber", [blockHex(x.blockNumber), false]], ["eth_getTransactionReceipt", [x.hash]]])], { settled: true });
  const verdicts = txs.map((x, i) => {
    const [blk, rec] = [rest[2 * i], rest[2 * i + 1]];
    if (blk.error || rec.error) return { state: "cannot say", why: `the node answered ${blk.error ? `eth_getBlockByNumber(${x.blockNumber})` : `eth_getTransactionReceipt(${x.hash})`} with an error` };
    const b = blk.result && typeof blk.result.hash === "string" && Number(blk.result.number) === x.blockNumber ? blk.result : null;
    const r = rec.result && typeof rec.result.blockHash === "string" && rec.result.blockNumber ? rec.result : null;
    if (r && sameHash(r.blockHash, x.blockHash) && Number(r.blockNumber) === x.blockNumber) {
      return b && sameHash(b.hash, x.blockHash) ? { state: "same" } : { state: "cannot say", why: `the receipt of ${x.hash} names block ${x.blockNumber} (${x.blockHash}), but the node ${b ? `shows that block with the hash ${b.hash}` : "shows no block of that number"}` };
    }
    if (r) return { state: "moved", now: { blockNumber: Number(r.blockNumber), blockHash: r.blockHash } };
    if (b && !sameHash(b.hash, x.blockHash)) return { state: "gone", now: { blockNumber: x.blockNumber, blockHash: b.hash } };
    return { state: "cannot say", why: `the node shows no receipt for ${x.hash}, ${b ? `though it shows block ${x.blockNumber} with the journal's hash` : `and no block ${x.blockNumber}`}` };
  });
  return { at: tagBlock(t), verdicts, blocks: txs.map((_, i) => rest[2 * i].result), receipts: txs.map((_, i) => rest[2 * i + 1].result) };
}

/** Bind G18 to the success in the final receipt batch, not another mined step copied into the journal. */
function creationReceipt(r, tx, { genesis, ledgerProxy }) {
  const created = Array.isArray(r.logs) && r.logs.some((l) => l && l.removed !== true && sameHash(l.address, ledgerProxy)
    && sameHash(l.topics?.[0], UPGRADED_TOPIC) && sameHash(l.transactionHash, tx.hash)
    && Number(l.blockNumber) === tx.blockNumber && sameHash(l.blockHash, tx.blockHash));
  if (Number(r.status) !== 1 || !sameHash(r.transactionHash, tx.hash) || !sameHash(r.to, genesis) || !created) {
    fail("MANIFEST", `G18: the receipt for ${tx.hash} does not prove the creation of ledger proxy ${ledgerProxy} by ${genesis}; no manifest was written`);
  }
  return { blockNumber: Number(r.blockNumber), blockHash: r.blockHash, txHash: r.transactionHash };
}

/**
 * Wait, at most `waitMs`, until `txs` (transactions the journal holds as mined) are final:
 *   tag "finalized": the node's finalized block is at or past each one's block;
 *   tag "latest":    the head is `depth` blocks past it;
 * and each one's receipt, read again in the same batch, still names the journal's block (readAgain). Returns
 *   {state: "final", seen, waitedMs}            seen: the finalized block (or the head) the node showed
 *   {state: "reorganised", tx, verdict, seen}   a receipt moved, or is gone beside another block of that number
 *   {state: "not final", seen, need, last}      the bound passed; `last` says what the last answer lacked
 *   {state: "no tag", error, tries}             the node did not answer the tag, GUARD_RETRIES + 1 times running
 */
export async function untilFinal({ rpc, txs, tag, depth = 0, waitMs, pollMs }) {
  const need = Math.max(...txs.map((t) => t.blockNumber)) + (tag === "finalized" ? 0 : depth);
  const t0 = Date.now();
  for (let silent = 0; ;) {
    const { at, verdicts } = await readAgain(rpc, tag, txs);
    const bad = verdicts.findIndex((v) => v.state === "moved" || v.state === "gone");
    if (bad >= 0) return { state: "reorganised", tx: txs[bad], verdict: verdicts[bad], seen: at.number };
    let last;
    if (at.number === null) {
      if (++silent > GUARD_RETRIES) return { state: "no tag", error: at.error, tries: silent };
      last = at.error;
    } else {
      silent = 0;
      const unsure = verdicts.find((v) => v.state === "cannot say");
      if (!unsure && at.number >= need) return { state: "final", seen: at.number, need, waitedMs: Date.now() - t0 };
      last = unsure ? unsure.why : `${tag === "finalized" ? "its finalized block" : "its head"} is ${at.number}`;
    }
    if (Date.now() - t0 >= waitMs) return { state: "not final", seen: at.number, need, last, waitedMs: Date.now() - t0 };
    await sleep(pollMs);
  }
}

/** The same wait for one block with no transaction of the journal in it (the block the checks ran at): the node's
 *  finalized block is at or past `number`, and the chain's block of that number still has `hash`. Returns "final",
 *  "not final", "no tag" as untilFinal does, or {state: "changed", now} when that block has another hash. */
export async function untilBlockFinal({ rpc, number, hash, waitMs, pollMs }) {
  const t0 = Date.now();
  for (let silent = 0; ;) {
    const [t, b] = await rpc.batch([["eth_getBlockByNumber", ["finalized", false]], ["eth_getBlockByNumber", [blockHex(number), false]]], { settled: true });
    const at = tagBlock(t);
    const now = !b.error && b.result && typeof b.result.hash === "string" && Number(b.result.number) === number ? b.result.hash : null;
    if (now !== null && !sameHash(now, hash)) return { state: "changed", now, seen: at.number };
    let last;
    if (at.number === null) {
      if (++silent > GUARD_RETRIES) return { state: "no tag", error: at.error, tries: silent };
      last = at.error;
    } else {
      silent = 0;
      if (now !== null && at.number >= number) return { state: "final", seen: at.number, need: number, waitedMs: Date.now() - t0 };
      last = now === null ? `the node shows no block ${number}` : `its finalized block is ${at.number}`;
    }
    if (Date.now() - t0 >= waitMs) return { state: "not final", seen: at.number, need: number, last, waitedMs: Date.now() - t0 };
    await sleep(pollMs);
  }
}

/** A transaction the chain no longer shows in the journal's block: the journal holds it as pending again (settle then
 *  asks the chain about it like any other), and keeps the block it was dropped from. */
function unmine(tx, now) {
  tx.reorganised = [...(tx.reorganised ?? []), { blockNumber: tx.blockNumber, blockHash: tx.blockHash, ...(now ? { now } : {}) }];
  tx.state = "pending";
  for (const k of ["status", "gasUsed", "effectiveGasPrice", "blockNumber", "blockHash"]) delete tx[k];
}

/**
 * The code each transaction of the plan must find at the address it calls, by address (lower case): the CREATE2
 * factory, every contract a creation step puts in place, and what RealmGenesis creates. The two proxies also carry
 * the implementation they must name (ERC-1967) and its code. A call to an address with no code is mined and does
 * nothing, so nothing is sent to an address that does not hold this (TARGET_CODE).
 */
export function plannedTargets(plan, factory) {
  const t = new Map();
  const put = (address, label, runtimeCodehash) => { if (address && runtimeCodehash) t.set(address.toLowerCase(), { address: getAddress(address), label, runtimeCodehash }); };
  put(factory.address, `the CREATE2 factory (${factory.kind})`, factory.pinnedRuntimeCodehash);
  for (const s of plan.steps) {
    if (s.kind === "CREATE2") put(s.address, s.contract, s.runtimeCodehash);
    for (const c of s.creates ?? []) put(c.address, c.label, c.runtimeCodehash);
  }
  const a = plan.addresses;
  for (const [proxy, impl] of [[a.ledgerProxy, a.ledgerImpl], [a.registryProxy, a.registryImpl]]) {
    const [p, i] = [t.get(proxy.toLowerCase()), t.get(impl.toLowerCase())];
    assert.ok(p && i, `the plan names no code for the proxy ${proxy} or its implementation ${impl}`);
    p.implementation = i;
  }
  return t;
}

/** Null when `to` holds the code the plan names for it (and, for a proxy, names the planned implementation, which
 *  holds its planned code); else what is wrong, as the end of a sentence. One batch at the head, under the node guard. */
export async function targetFault(rpc, t) {
  const [code, slot, implCode] = await rpc.batch([["eth_getCode", [t.address, "latest"]], ...(t.implementation ? [["eth_getStorageAt", [t.address, IMPLEMENTATION_SLOT, "latest"]], ["eth_getCode", [t.implementation.address, "latest"]]] : [])]);
  const holds = (c) => (typeof c !== "string" || c === "0x" ? "no code" : `code with the hash ${keccak256(c)}`);
  const is = (c, hash) => typeof c === "string" && c !== "0x" && keccak256(c) === hash;
  if (!is(code, t.runtimeCodehash)) return `${t.label} at ${t.address} holds ${holds(code)}, not the planned code (hash ${t.runtimeCodehash})`;
  if (!t.implementation) return null;
  const named = typeof slot === "string" && /^0x[0-9a-fA-F]{64}$/.test(slot) ? getAddress(`0x${slot.slice(26)}`) : null;
  if (named !== t.implementation.address) return `${t.label} at ${t.address} names the implementation ${named ?? "(no answer)"}, not the planned ${t.implementation.label} at ${t.implementation.address}`;
  if (!is(implCode, t.implementation.runtimeCodehash)) return `${t.implementation.label} at ${t.implementation.address}, the implementation ${t.label} names, holds ${holds(implCode)}, not the planned code (hash ${t.implementation.runtimeCodehash})`;
  return null;
}

function mined(tx, r) {
  tx.state = "mined";
  tx.status = Number(r.status) === 1 ? "success" : "reverted";
  tx.gasUsed = Number(r.gasUsed);
  tx.effectiveGasPrice = r.effectiveGasPrice === undefined || r.effectiveGasPrice === null ? null : BigInt(r.effectiveGasPrice).toString();
  tx.blockNumber = Number(r.blockNumber);
  tx.blockHash = r.blockHash;
}

/** A resumed run starts by asking the chain about every transaction the journal still calls pending (or, from an
 *  earlier --replace, replacing). A receipt completes it. A transaction the node still holds is waited for; with
 *  --replace it is not: it is marked `replacing` and its step records the nonce to reuse and the fee floor
 *  (`entry.replace`), so that at the step's turn the same step is sent again at that nonce with a higher fee
 *  (`send`). One the node does not know is marked dropped when its nonce is still free (the step is then sent again,
 *  with that same nonce, so at most one of the two can ever be mined) and replaced when the nonce was used by
 *  something else. What the step needs is decided afterwards by the chain's state, not by this bookkeeping. */
async function settle({ journal, rpc, pub, o, account, log, reservoir = false }) {
  // first, what the journal holds as mined: is each transaction still in the block the journal names? One that
  // moved, or is gone beside another block of that number, was dropped by a reorganisation since: it is pending
  // again, the loop below asks the chain about it, and its step is judged afresh from the chain at its turn. What
  // the node cannot say now is asked again where it matters (the step's own wait, and before the manifest)
  const held = Object.entries(journal.j.steps).flatMap(([id, entry]) => minedOf(entry).map((tx) => ({ id, entry, tx })));
  for (let i = 0; i < held.length; i += READ_AGAIN) {
    const part = held.slice(i, i + READ_AGAIN);
    const { verdicts } = await readAgain(rpc, "latest", part.map((h) => h.tx));
    for (const [k, v] of verdicts.entries()) {
      if (v.state !== "moved" && v.state !== "gone") continue;
      const { id, entry, tx } = part[k];
      log(`efs-deploy: ${id}: ${tx.hash} was in block ${tx.blockNumber} (${tx.blockHash}) when the journal was written and is not there now (${v.state === "moved" ? `the node shows it in block ${v.now.blockNumber}` : `that block now has the hash ${v.now.blockHash}`}): dropped by a reorganisation. The step is judged afresh from the chain`);
      unmine(tx, v.now);
      entry.state = "pending";
      delete entry.final;
    }
  }
  if (held.length) journal.save();
  for (const [id, entry] of Object.entries(journal.j.steps)) {
    delete entry.replace;
    for (const tx of entry.transactions) {
      if (tx.state !== "pending" && tx.state !== "replacing") continue;
      let r = await rpc.call("eth_getTransactionReceipt", [tx.hash]);
      if (!r) {
        const known = await rpc.call("eth_getTransactionByHash", [tx.hash]);
        if (known && known.blockNumber) {
          // already in a block; only its receipt lags (another backend, an index still catching up): mined, never
          // replaced. Waited for like any receipt
          log(`efs-deploy: ${id}: ${tx.hash} from the earlier run is in block ${Number(known.blockNumber)}; waiting for its receipt`);
          r = await waitReceipt({ rpc, pub, hash: tx.hash, step: id, sender: account.address, timeoutMs: o.receiptTimeoutMs, pollMs: o.pollMs });
        } else if (known && o.replace) {
          tx.state = "replacing";
          const floor = replaceFloor(tx);
          const prev = entry.replace;
          entry.replace = { nonce: tx.nonce, of: [...(prev?.of ?? []), tx.hash], floor: prev ? maxFloor(prev.floor, floor) : floor };
          log(`efs-deploy: ${id}: ${tx.hash} from the earlier run is still pending on the node; --replace: the step will be sent again at nonce ${tx.nonce} with a fee of at least ${floorLine(entry.replace.floor)}`);
        } else if (known) {
          log(`efs-deploy: ${id}: ${tx.hash} from the earlier run is still pending on the node; waiting for it (run again with --resume --replace to send it again at the same nonce with a higher fee)`);
          r = await waitReceipt({ rpc, pub, hash: tx.hash, step: id, sender: account.address, timeoutMs: o.receiptTimeoutMs, pollMs: o.pollMs });
        } else {
          const latest = Number(await rpc.call("eth_getTransactionCount", [account.address, "latest"]));
          tx.state = latest > tx.nonce ? "replaced" : "dropped";
          log(`efs-deploy: ${id}: ${tx.hash} from the earlier run is unknown to the node (${tx.state}: its nonce ${tx.nonce} is ${latest > tx.nonce ? "used" : "free"})`);
        }
      }
      if (r) {
        mined(tx, r);
        // the same split the send path records, so a resumed run's gas table is as whole as an uninterrupted one's
        if (reservoir) await splitStateGas(rpc, tx, o.txGasCap ?? EIP7825_CAP, log, id);
        log(`efs-deploy: ${id}: ${tx.hash} from the earlier run was mined in block ${tx.blockNumber} (${tx.status}, ${n(tx.gasUsed)} gas)`);
      }
      journal.save();
    }
    // a replacement is due only while one of the step's transactions is still pending
    if (entry.replace && !entry.transactions.some((t) => t.state === "replacing")) delete entry.replace;
  }
}

/** The least fee a replacement of `tx` may offer: each of its fee fields × 1.125 + 1 wei (nodes ask for a 10% bump;
 *  12.5% clears every common rule). */
export const bump = (x) => (BigInt(x) * 1125n + 999n) / 1000n + 1n;
function replaceFloor(tx) {
  return tx.gasPrice !== undefined ? { gasPrice: bump(tx.gasPrice).toString() } : { maxFeePerGas: bump(tx.maxFeePerGas).toString(), maxPriorityFeePerGas: bump(tx.maxPriorityFeePerGas).toString() };
}
function maxFloor(a, b) {
  const out = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = (BigInt(a[k] ?? 0) > BigInt(b[k] ?? 0) ? a[k] : b[k]);
  return out;
}
const floorLine = (f) => (f.gasPrice !== undefined ? `gasPrice ${f.gasPrice} wei` : `maxFeePerGas ${f.maxFeePerGas} wei, tip ${f.maxPriorityFeePerGas} wei`);
/** The fee of a replacement: what the fee reader gives now, raised field by field to the floor. */
export function replacementFee(fee, floor) {
  const up = (x, f) => (f !== undefined && BigInt(f) > x ? BigInt(f) : x);
  if (fee.tx.type === "legacy") {
    const gasPrice = up(fee.tx.gasPrice, floor.gasPrice);
    return { ...fee, ceiling: gasPrice, tx: { type: "legacy", gasPrice }, gasPrice };
  }
  const maxFeePerGas = up(fee.tx.maxFeePerGas, floor.maxFeePerGas);
  const maxPriorityFeePerGas = up(fee.tx.maxPriorityFeePerGas, floor.maxPriorityFeePerGas);
  return { ...fee, ceiling: maxFeePerGas, tx: { type: "eip1559", maxFeePerGas, maxPriorityFeePerGas } };
}

/** The topic of ERC-1967's `Upgraded(address)`: a proxy's constructor emits it in the transaction that creates it. */
export const UPGRADED_TOPIC = "0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b";
const ABSENCE_SALT = keccak256(toHex("efs/node-guard/absent-at/1"));
/**
 * One request that proves an absence by a positive answer: calldata for the CREATE2 factory (salt ‖ creation code)
 * whose creation code succeeds only when `address` holds no code and the block's own number is `block`, and reverts
 * otherwise. Simulated with eth_call at `block`, the factory answers the 20 bytes of the address it would create
 * (`expected`) only when the factory itself has code in the state the node answered from, that state's block number
 * is `block`, and `address` is empty there. Nothing is created. The creation code:
 *   PUSH20 address, EXTCODESIZE, PUSH8 block, NUMBER, XOR, OR, PUSH1 0x2a, JUMPI, RETURN(0, 0); JUMPDEST, REVERT(0, 0)
 */
export function absenceProbe(factory, address, block) {
  const initcode = `0x73${address.slice(2).toLowerCase()}3b67${BigInt(block).toString(16).padStart(16, "0")}431817602a5760006000f35b60006000fd`;
  return { data: `${ABSENCE_SALT}${initcode.slice(2)}`, expected: getContractAddress({ opcode: "CREATE2", from: factory, salt: ABSENCE_SALT, bytecode: initcode }) };
}

/**
 * The block that created the contract at `address` (the first block in which it holds code), or null when the node
 * cannot prove it. A node answers "no code" (`0x`), with no error, for a block it does not hold or whose state it has
 * discarded, so an empty answer by itself proves nothing (the header's "node guard"). `witness` is a contract that
 * held code long before `address` did: the plan's CREATE2 factory, {address, runtimeCodehash}.
 *
 * One probe of block b is ONE batch: the address's code at b, the witness's code at b, and eth_getBlockByNumber(b).
 * It says PRESENT (the address holds code), NOT YET (the address is empty, the witness's code hashes to the pinned
 * hash, and the block returned has number b) or CANNOT SAY (anything else, an error included). The search goes back
 * from `head` in doubling steps, then halves; where the node cannot say, it looks nearer the head for a block the
 * node can speak for. The answer c stands only with all of:
 *   - PRESENT at c, with block c's hash, and NOT YET at c − 1;
 *   - the absence at c − 1 once more as a single request (`absenceProbe`), which a gateway cannot split between two
 *     backends as it can a batch;
 *   - a log in block c: eth_getLogs for that block alone returns a log of `address` with that block's number and
 *     hash and topic `event` (ERC-1967's Upgraded, which the proxy's constructor emits; null accepts any log). Logs
 *     prove what is in a block, never what is not, and this one is how a node that shows the newest state for every
 *     block is caught.
 * PRESENT in every block down to block 0 is null too: there is no block before it to show the absence in.
 * `why` collects the reason for a null, in words. A failure to reach the node is thrown.
 */
export async function creationBlock(rpc, address, head, { witness, event = UPGRADED_TOPIC, why = [] } = {}) {
  assert.ok(witness?.address && /^0x[0-9a-fA-F]{64}$/.test(witness?.runtimeCodehash ?? ""), "creationBlock needs a witness: a contract that held code before the address did, and its pinned runtime code hash");
  const no = (text) => { why.push(text); return null; };
  const isCode = (x) => !x.error && typeof x.result === "string" && /^0x([0-9a-fA-F]{2})+$/.test(x.result);
  const seen = new Map();
  const probe = async (b) => {
    if (seen.has(b)) return seen.get(b);
    const [code, held, block] = await rpc.batch([["eth_getCode", [address, hex(b)]], ["eth_getCode", [witness.address, hex(b)]], ["eth_getBlockByNumber", [hex(b), false]]], { settled: true });
    const hash = !block.error && block.result && typeof block.result.hash === "string" && Number(block.result.number) === b ? block.result.hash : null;
    const witnessed = isCode(held) && keccak256(held.result) === witness.runtimeCodehash;
    const out = { state: isCode(code) ? "present" : !code.error && code.result === "0x" && witnessed && hash !== null ? "not yet" : "cannot say", hash };
    seen.set(b, out);
    return out;
  };
  const stateAt = async (b) => (await probe(b)).state;
  if ((await stateAt(head)) !== "present") return no(`the node does not show code at ${address} in the head block ${head}`);
  let hi = head; // PRESENT
  let lo = null; // NOT YET
  let dark = null; // CANNOT SAY
  for (let step = 1; lo === null && dark === null; step *= 2) {
    const b = Math.max(0, hi - step);
    const state = await stateAt(b);
    if (state === "not yet") lo = b;
    else if (state === "cannot say") dark = b;
    else if (b === 0) return no(`the node shows code at ${address} in every block asked, down to block 0: there is no earlier block to show its absence in (a node that answers the newest state for any block looks the same)`);
    else hi = b;
  }
  // the node cannot say for `dark`: look between it and the earliest block known to hold the code
  while (lo === null) {
    if (hi - dark <= 1) return no(`the node shows the code in block ${hi} and cannot say for block ${dark}: asked for the code of ${address} there, it did not show the factory's code (${witness.address}) and the block beside an empty answer, so the block before the creation is not one this node holds`);
    const mid = Math.floor((dark + hi) / 2);
    const state = await stateAt(mid);
    if (state === "present") hi = mid; else if (state === "not yet") lo = mid; else dark = mid;
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const state = await stateAt(mid);
    if (state === "present") hi = mid; else if (state === "not yet") lo = mid;
    else return no(`the node cannot say for block ${mid}, between block ${lo} (no code) and block ${hi} (code): its answers are not those of one chain`);
  }
  const created = await probe(hi);
  if (created.hash === null) return no(`the node shows the code in block ${hi} but not block ${hi} itself`);
  // the absence in the block before, as one request: the factory answers an address only from a state numbered
  // hi − 1 in which it has code and `address` has none
  const single = absenceProbe(witness.address, address, lo);
  const answer = await rpc.call("eth_call", [{ to: witness.address, data: single.data }, hex(lo)]).catch((e) => { if (e.transport || e.guard) throw e; return null; });
  if (typeof answer !== "string" || answer.toLowerCase() !== single.expected.toLowerCase()) return no(`block ${lo} looked empty at ${address} in a batch, but a single request did not confirm it: an eth_call of the factory at block ${lo}, which answers only when it has code there and ${address} has none, did not answer the address expected`);
  // presence, from the block itself: the creation's event
  const logs = await rpc.call("eth_getLogs", [{ fromBlock: hex(hi), toBlock: hex(hi), address }]).catch((e) => { if (e.transport || e.guard) throw e; return null; });
  const inBlock = (Array.isArray(logs) ? logs : []).filter((l) => l && l.removed !== true && typeof l.address === "string" && l.address.toLowerCase() === address.toLowerCase() && Number(l.blockNumber) === hi && l.blockHash === created.hash);
  if (!inBlock.some((l) => event === null || String(l.topics?.[0]).toLowerCase() === event)) return no(`block ${hi} is the first in which the node shows the code, but eth_getLogs for that block returns no ${event === null ? "log" : "Upgraded event"} of ${address} with that block's number and hash: the block that created the contract has one`);
  return { number: hi, hash: created.hash, probes: seen.size, logs: inBlock.length };
}

/** A pre-existing step need not have a transaction. Reread every mined attempt, even a reported revert:
 *  only a confirmed revert may be left out. Keep the association by object identity through that reread. */
function manifestAttempts(journal, steps) {
  const planned = new Map(steps.filter((s) => s.kind !== "FACTORY").map((s) => [s.id, s]));
  const attempts = new Map();
  const hashes = new Set();
  for (const [id, entry] of Object.entries(journal.steps)) {
    let succeeded = false;
    for (const tx of entry.transactions) {
      if (tx.state !== "mined" && tx.status !== "success") continue;
      if (tx.state !== "mined" || !["success", "reverted"].includes(tx.status) || !Number.isSafeInteger(tx.blockNumber) || tx.blockNumber < 0
        || !/^0x[0-9a-f]{64}$/i.test(tx.blockHash) || !/^0x[0-9a-f]{64}$/i.test(tx.hash)) {
        fail("MANIFEST", `${id}: expected a mined outcome with a transaction hash and block pin; no manifest was written`);
      }
      if (tx.status === "success") {
        if (!planned.has(id) || succeeded || hashes.has(tx.hash.toLowerCase())) {
          fail("MANIFEST", `${id}: expected one unique success for a planned step; no manifest was written`);
        }
        succeeded = true;
        hashes.add(tx.hash.toLowerCase());
      }
      attempts.set(tx, { id, step: planned.get(id) });
    }
  }
  return attempts;
}

/** Check the signature over the actual input, not just the node's 'from'. The deployer signs EIP-155 legacy
 *  or type 2. Legacy RPC replies can omit chainId: it is already committed in v. */
async function signedByOwner(call, plan) {
  const signed = formatTransaction(call);
  if (signed.type === "eip1559") {
    delete signed.gasPrice;
    if (signed.yParity !== 0 && signed.yParity !== 1) return false;
  } else if (signed.type === "legacy" || call.type === undefined) {
    if (signed.v === undefined || signed.v < 35n || (signed.v - 35n) / 2n !== BigInt(plan.chainId)) return false;
    signed.type = "legacy";
    signed.chainId ??= plan.chainId;
  } else return false;
  if (signed.chainId !== plan.chainId || signed.value !== 0n || !signed.r || !signed.s) return false;
  const raw = serializeTransaction({ ...signed, data: call.input }, signed);
  return sameHash(keccak256(raw), call.hash) && sameHash(await recoverTransactionAddress({ serializedTransaction: raw }), plan.owner);
}

/** Only a unique event emitted by this ledger at the checked receipt position can describe its outcome. */
function ledgerEvent(plan, receipt, name) {
  const event = plan.local.abis.LedgerCore.find((x) => x.type === "event" && x.name === name);
  const topic = toEventSelector(event);
  const logs = receipt.logs.filter((l) => sameHash(l.address, plan.addresses.ledgerProxy) && sameHash(l.topics?.[0], topic));
  const [l] = logs;
  if (logs.length !== 1 || l.removed === true || !sameHash(l.transactionHash, receipt.transactionHash)
    || !sameHash(l.blockHash, receipt.blockHash) || l.blockNumber !== receipt.blockNumber || l.transactionIndex !== receipt.transactionIndex) {
    throw new Error(`expected one ledger ${name} event in the receipt`);
  }
  return decodeEventLog({ abi: [event], topics: l.topics, data: l.data }).args;
}

/** The native nonce and acceptance profile depend on state when the transaction ran. The successful, bound
 *  call checked them then; rebuilding them from today's state (or the block before) is not equivalent. */
async function seedPublication(plan, pub, step, tx, receipt, data) {
  const abi = plan.local.abis.LedgerCore;
  const { functionName, args } = decodeFunctionData({ abi, data });
  const ctx = args[2];
  if (functionName !== "execute" || ctx.deadline !== 0n || sameHash(ctx.expectedAcceptanceProfile, zeroHash)
    || !sameHash(ctx.expectedExecutionSet, plan.activation.expectedExecutionSet) || !sameHash(ctx.expectedPrincipal, plan.seed.principalId)
    || !sameHash(data, encodeFunctionData({ abi, functionName: "execute", args: [step.actions, step.bodies, ctx, "0x"] }))) {
    throw new Error("not the planned, bound seed execution");
  }
  const published = ledgerEvent(plan, receipt, "Published");
  const number = Number(published.publication);
  // tx.publication is a simulation, not a receipt. Concurrent admissions can advance the number before mining.
  if (!sameHash(published.principalId, plan.seed.principalId) || published.proofKind !== 1 || published.leafCount !== step.actions.length
    || published.revision !== plan.activation.revision || !Number.isSafeInteger(number) || number < 1
    || (tx.publication !== undefined && (!Number.isSafeInteger(tx.publication) || tx.publication < 1 || tx.publication > number))) {
    throw new Error("the ledger publication contradicts the seed step");
  }
  // The ledger retains this assignment permanently. Its guarded head can distinguish an intervening admission
  // from a substituted log without reconstructing pre-transaction state or asking for historical state.
  const [recorded] = await pub.readContract({ address: plan.addresses.ledgerProxy, abi, functionName: "publicationAt", args: [plan.seed.principalId, ctx.nonce] });
  if (recorded !== published.publication) throw new Error("the Published event differs from publicationAt for the signed nonce");
  return number;
}

/** One deploymentDocument row from the final batch. This checks consistency at one RPC, not consensus. */
async function manifestRow(plan, pub, { step, tx, receipt, block }, call) {
  const to = step.kind === "CREATE2" ? plan.factory : step.to;
  const pos = receipt.transactionIndex;
  try {
    if (!sameHash(call.hash, tx.hash)
      || !sameHash(call.blockHash, tx.blockHash) || Number(call.blockNumber) !== tx.blockNumber
      || !/^0x[0-9a-f]+$/i.test(pos) || call.transactionIndex !== pos || !sameHash(block.transactions?.[Number(pos)], tx.hash)
      || !sameHash(receipt.from, plan.owner) || !sameHash(call.from, plan.owner) || Number(call.nonce) !== tx.nonce
      || ![call.to, receipt.to, tx.to].every((a) => sameHash(a, to)) || !(await signedByOwner(call, plan))) {
      throw new Error("receipt, block position or signed transaction does not match the planned sender and destination");
    }
    if (step.kind !== "EXECUTE" && !sameHash(call.input, step.data)) throw new Error("the signed input differs from the plan");
    if (step.id === "G20" || step.id === "G20b") {
      const activation = step.id === "G20" ? plan.genesisActivation : plan.activation;
      const event = ledgerEvent(plan, receipt, "Activated");
      if (event.revision !== activation.revision || !sameHash(event.executionSet, activation.expectedExecutionSet)
        || event.activationBlock !== BigInt(tx.blockNumber)) throw new Error("the ledger activation differs from the plan");
    }
    const publication = step.kind === "EXECUTE" ? await seedPublication(plan, pub, step, tx, receipt, call.input) : undefined;
    return { id: step.id, label: step.label ?? step.contract, txHash: receipt.transactionHash, blockNumber: tx.blockNumber, blockHash: receipt.blockHash, gasUsed: Number(receipt.gasUsed), publication };
  } catch (e) {
    if (guardFailure(null, e) || unreachable(e)) throw e;
    fail("MANIFEST", `${step.id}: cannot attribute ${tx.hash}: ${String(e.shortMessage ?? e.message).slice(0, 200)}; no manifest was written`);
  }
}

/** gas-table.json and gas-table.md: per step of this run, the transactions that were mined (a reverted one counts:
 *  it was paid for), the gas they used, what that costs at the chain's fee as read when the first run started, and
 *  what was paid; on a reservoir schedule also the state gas and the execution part (computed from state diffs where
 *  the node serves them). Totals, the largest transaction, and every transaction whose gas limit is above 2^24. */
function writeGasTable({ o, journal: j, plan, summary, runSteps = plan.steps }) {
  const feePerGas = BigInt(j.fee.feePerGasWei);
  const steps = [];
  let largest = null;
  const aboveCap = [];
  const executionOverCap = [];
  let stateGas = 0;
  let stateKnown = true;
  for (const step of runSteps) {
    if (step.kind === "FACTORY") continue;
    const entry = j.steps[step.id];
    const txs = (entry?.transactions ?? []).filter((t) => t.state === "mined");
    const gasUsed = txs.reduce((x, t) => x + t.gasUsed, 0);
    const paid = txs.reduce((x, t) => x + BigInt(t.gasUsed) * BigInt(t.effectiveGasPrice ?? feePerGas), 0n);
    const split = txs.length && txs.every((t) => t.stateGas !== undefined && t.stateGas !== null);
    if (txs.length && !split) stateKnown = false;
    const sg = split ? txs.reduce((x, t) => x + t.stateGas, 0) : null;
    if (sg !== null) stateGas += sg;
    for (const t of txs) {
      if (!largest || t.gasUsed > largest.gasUsed) largest = { id: step.id, what: entry.what, gasUsed: t.gasUsed, gasLimit: Number(t.gasLimit), hash: t.hash };
      if (BigInt(t.gasLimit) > BigInt(EIP7825_CAP)) aboveCap.push({ id: step.id, what: entry.what, gasLimit: Number(t.gasLimit), gasEstimate: t.gasEstimate === null ? null : Number(t.gasEstimate), gasUsed: t.gasUsed, stateGas: t.stateGas ?? null, executionGas: t.executionGas ?? null });
      if (t.executionOverCap) executionOverCap.push({ id: step.id, executionGas: t.executionGas, hash: t.hash });
    }
    steps.push({
      id: step.id, what: step.label ?? step.contract, kind: step.kind, contract: step.contract, ...(step.kind === "CREATE2" ? { runtimeBytes: step.runtimeBytes } : {}),
      state: entry?.state ?? "not reached", transactions: txs.length, ...(txs.some((t) => t.unsimulated) ? { unsimulated: true } : {}),
      ...(split ? { stateDiff: ["freshSlots", "accounts", "codeBytes"].reduce((m, k) => ({ ...m, [k]: txs.reduce((x, t) => x + (t.stateDiff?.[k] ?? 0), 0) }), {}) } : {}),
      gasUsed: txs.length ? gasUsed : null,
      stateGas: sg, executionGas: sg === null ? null : gasUsed - sg,
      ...(sg === null && txs.some((t) => t.plannedStateGas !== undefined) ? { planned: { stateGas: txs.reduce((x, t) => x + (t.plannedStateGas ?? 0), 0), executionGas: txs.reduce((x, t) => x + Number(t.plannedExecutionGas ?? 0), 0), basis: txs[0].plannedStateBasis } } : {}),
      gasLimit: txs.length ? txs.reduce((x, t) => Math.max(x, Number(t.gasLimit)), 0) : null,
      costAtFeeWei: txs.length ? (BigInt(gasUsed) * feePerGas).toString() : null, paidWei: txs.length ? paid.toString() : null,
      note: txs.some((t) => t.unsimulated) ? "sized from the reference: the node refused to estimate it (its cap), so it was sent without the node simulating it" : entry?.state === "done" && !txs.length ? `not sent: ${entry.recognised ?? "already on the chain"}` : entry?.state === "failed" ? `failed${entry.failure ? ` at ${entry.failure.at}` : ""}` : txs.some((t) => t.status === "reverted") ? "includes a reverted transaction" : undefined,
    });
  }
  const totalGas = steps.reduce((x, s) => x + (s.gasUsed ?? 0), 0);
  const reservoir = summary.gasLimitRule === "reservoir";
  const totals = {
    steps: steps.length, done: steps.filter((s) => s.state === "done").length, transactions: steps.reduce((x, s) => x + s.transactions, 0), gasUsed: totalGas,
    costAtFeeWei: (BigInt(totalGas) * feePerGas).toString(), paidWei: steps.reduce((x, s) => x + BigInt(s.paidWei ?? 0), 0n).toString(), largest,
    gasLimitAbove2to24: aboveCap,
    ...(reservoir ? {
      stateGas: stateKnown ? stateGas : null, executionGas: stateKnown ? totalGas - stateGas : null,
      stateGasShare: stateKnown && totalGas ? Number((stateGas / totalGas).toFixed(4)) : null,
      stateGasBasis: stateKnown ? "computed from each transaction's state diff (debug_traceTransaction prestateTracer): fresh slots × 97,920, accounts × 183,600, code bytes × 1,530; receipts carry no state gas" : "no measured split for this run: the node did not serve a state diff (debug_traceTransaction) for every transaction. stateGas and executionGas are null, not zero; a step's `planned` holds the split its gas limit was sized from (a simulation, a reference's measurement or the static bound)",
      executionOverCap,
    } : {}),
  };
  const wallMs = j.runs.reduce((x, r) => x + (r.wallMs ?? 0), 0);
  const doc = {
    schema: GAS_TABLE_SCHEMA, releaseDigest: summary.releaseDigest ?? null, chainId: j.chainId, planHash: j.planHash, factory: j.factory, owner: j.owner,
    measuredAt: { client: summary.client ?? null, firstBlock: summary.atBlock, chainId: j.chainId, hardfork: o.hardfork },
    chain: { target: o.target ?? DEFAULT_TARGET, feeSchedule: o.feeSchedule, ...(PAIRS[pairKey(o.target ?? DEFAULT_TARGET, o.feeSchedule)] ? { pair: pairKey(o.target ?? DEFAULT_TARGET, o.feeSchedule) } : { pair: null, pairNote: "not a measured pair (tools/targets.mjs PAIRS): a local rehearsal only" }), hardfork: o.hardfork, txGasCap: o.txGasCap, blockGasLimit: summary.blockGasLimit, gasLimitRule: summary.gasLimitRule },
    fee: { ...j.fee, note: "costAtFeeWei = gasUsed × feePerGasWei, the fee read when the first run started (base fee + tip, the fixed base fee, or the gas price); paidWei = gasUsed × each receipt's effectiveGasPrice" },
    runs: j.runs.length, wallMs, totals, steps,
  };
  const row = (c) => `| ${c.join(" | ")} |`;
  const md = [
    `# Deployment gas: chain ${j.chainId}`,
    "",
    `Plan \`${j.planHash}\`, factory \`${j.factory}\`, fee schedule ${o.feeSchedule}, hardfork ${o.hardfork}. Fee: ${j.fee.line}.`,
    `Cost is gas used × ${feePerGas} wei (at ${j.fee.feePerGas} a gas), in units of 10^18 wei. Paid is what the receipts say was charged.`,
    ...(reservoir ? [stateKnown ? `State gas is computed from each transaction's state diff (fresh slots × 97,920, accounts × 183,600, code bytes × 1,530); execution is gas used less state gas, the part EIP-7825's ${n(o.txGasCap ?? EIP7825_CAP)} cap counts.` : `No measured split for this run: the node did not serve a state diff for every transaction, so state gas and execution show "-" where it is missing. gas-table.json gives each such step the planned split its gas limit was sized from.`] : []),
    ...(j.fee.note ? [`Note: ${j.fee.note}.`] : []),
    "",
    row(["Step", "What", "Txs", "Gas limit", "Gas used", ...(reservoir ? ["State gas", "Execution"] : []), `Cost at ${j.fee.feePerGas}`, "Paid", "Note"]),
    row(["---", "---", "---:", "---:", "---:", ...(reservoir ? ["---:", "---:"] : []), "---:", "---:", "---"]),
    ...steps.map((s) => row([s.id, s.what, s.transactions, s.gasLimit === null ? "-" : n(s.gasLimit), s.gasUsed === null ? "-" : n(s.gasUsed), ...(reservoir ? [s.stateGas === null ? "-" : n(s.stateGas), s.executionGas === null ? "-" : n(s.executionGas)] : []), s.costAtFeeWei === null ? "-" : eth(s.costAtFeeWei), s.paidWei === null ? "-" : eth(s.paidWei), s.note ?? ""])),
    row(["**Total**", `${totals.done} of ${totals.steps} steps done`, totals.transactions, "", n(totals.gasUsed), ...(reservoir ? [totals.stateGas === null ? "-" : n(totals.stateGas), totals.executionGas === null ? "-" : n(totals.executionGas)] : []), eth(totals.costAtFeeWei), eth(totals.paidWei), ""]),
    "",
    `Largest transaction: ${largest ? `${largest.id} (${largest.what}), ${n(largest.gasUsed)} gas used of a ${n(largest.gasLimit)} limit` : "none"}.`,
    `Transactions with a gas limit above 16,777,216: ${aboveCap.length ? aboveCap.map((t) => `${t.id} (${n(t.gasLimit)})`).join(", ") : "none"}.`,
    ...(reservoir && totals.stateGasShare !== null ? [`State gas: ${n(totals.stateGas)} of ${n(totals.gasUsed)} (${(totals.stateGasShare * 100).toFixed(1)}%). Execution above the cap: ${executionOverCap.length ? executionOverCap.map((t) => `${t.id} (${n(t.executionGas)})`).join(", ") : "none"}.`] : []),
    `Wall time: ${(wallMs / 1000).toFixed(1)} s over ${j.runs.length} run(s).`,
    "",
  ].join("\n");
  const paths = { json: join(o.out, "gas-table.json"), markdown: join(o.out, "gas-table.md") };
  writeFileSync(paths.json, toJSON(doc));
  writeFileSync(paths.markdown, md);
  return { totals, wallMs, runs: j.runs.length, paths };
}

// ---- the smoke send (the header; docs/design/node-guard.md) ---------------------------------------------------------

/** The gas of a transfer to an account without code: all a smoke send carries. */
const SMOKE_GAS = 21_000n;
export const SMOKE_SCHEMA = "efs-smoke-send/1";
/** Every method a smoke send asks a node; the client refuses any other. */
const SMOKE_READS = ["eth_chainId", "web3_clientVersion", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBalance", "eth_getTransactionCount", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_getTransactionReceipt", "eth_getTransactionByHash"];

/**
 * ONE transfer of 0 from the signer to itself, 21,000 gas, through the code a deployment sends with: checkOptions and
 * the chain profile, readKey, the public-key rule, the finality rule, the chain id, feeReader, the nonce read, local
 * signing, eth_sendRawTransaction, waitReceipt, the head guard, and untilFinal by the profile's rule. Options as
 * `deploy` takes them (rpc, chain, chainId, keyFile, env, feeSchedule, feeMultiplier, priorityFee, fixedBaseFee,
 * receiptTimeout, pollMs, finality, finalityWait, dryRun, live, log), and where the record goes: `smokeOut` (a file),
 * else smoke-send-<chain id>.json in `out` (a directory), else in the current directory.
 *
 * Before anything is sent it logs the chain id, the sender, its balance, the gas, the fee a gas as the chain reports
 * it and the cost. Off a rehearsal it then sends only with `live` (the deployment's long flag). It writes no journal
 * and reads none, and never writes over a file that is not an earlier record of its own.
 *
 * Returns {ok, command, sent, file, record}; a dry run {ok, command, sent: false, dryRun: true, wouldStop, …}.
 * Throws FixtureError; `details.sent` is false (nothing went out), true (the transaction went out, with its hash),
 * or null (the node did not answer the send, so it may have).
 */
export async function smokeSend(options = {}) {
  const log = options.log ?? (() => {});
  const say = (line) => log(`efs-deploy smoke-send: ${line}`);
  const asked = { ...options, smoke: true };
  let o = checkOptions(asked);
  // decided before the key is read, as in a deployment: it needs no key
  finalityRefusal(o, "Nothing was fetched or sent.");
  const file = options.smokeOut !== undefined && options.smokeOut !== null && options.smokeOut !== "" ? resolve(String(options.smokeOut)) : join(o.out ?? process.cwd(), `smoke-send-${o.chainId}.json`);
  if (existsSync(file)) {
    let held = null;
    try { held = JSON.parse(readFileSync(file, "utf8")); } catch { /* not JSON: not a record of this command */ }
    if (held?.schema !== SMOKE_SCHEMA) usage("BAD_OPTION", `${file} exists and is not the record of an earlier smoke send (no schema ${SMOKE_SCHEMA}): this command writes over nothing else. Nothing was fetched or sent. Name another file with --smoke-out.`);
  }
  const key = readKey({ keyFile: o.keyFile, env: o.env });
  const account = privateKeyToAccount(key);
  const sender = account.address;
  const anyone = "so what it holds on a network is anyone's to spend, and a transfer from it says nothing of a key of your own";
  publicKeyRefusal(o, sender, "the signing key", anyone);
  const { rpc, pub } = clients(o.rpc, o.chainId, { allow: new Set(o.dryRun ? SMOKE_READS : [...SMOKE_READS, "eth_sendRawTransaction"]), timeoutMs: o.rehearsal ? 60_000 : 30_000, key, pollingInterval: o.pollMs });
  // the node guard, as in a deployment: a read at the head travels behind eth_blockNumber, and once this run holds
  // the transfer's receipt a head below its block is not believed (NODE_BEHIND)
  const guard = rpc.setGuard(headGuard({ mark: 0, retries: GUARD_RETRIES, pauseMs: o.rehearsal ? 50 : 2000 }));
  const went = { hash: null };
  const unwritten = "No record was written.";
  guard.context = () => (went.hash === null ? { text: "Nothing was sent.", details: { sent: false } }
    : { text: `The transaction ${went.hash} had been sent, and nothing was sent after it. ${unwritten} Nothing needs sending again: look the transaction up on another node of chain ${o.chainId}.`, details: { sent: true, hash: went.hash } });

  // 1. the chain is the one named; a loopback node that is not anvil or Hardhat gets every rule for a network
  const client = await nodeIdentity(rpc, o);
  if (o.loopbackHost && !isDevNode(client)) {
    o = checkOptions(asked, { client });
    guard.pauseMs = o.rehearsal ? 50 : 2000;
    publicKeyRefusal(o, sender, "the signing key", anyone);
    finalityRefusal(o, "Nothing was sent.");
    say(`NOTE: ${shownRpc(o.rpc)} ${o.whyNetwork}`);
  }
  const fin = o.finality;
  const rule = { rule: fin.rule, ...(fin.blocks !== undefined ? { blocks: fin.blocks } : {}), source: fin.source };
  const tag = fin.rule === "final" ? "finalized" : "latest";
  const waitWords = waitWordsOf(fin, options.finalityWait);

  // 2. the fee as the chain reports it, the balance and the nonces: one batch at the head
  const fees = await feeReader(rpc, o);
  const fee = fees.start;
  const [balance, nonceMined, noncePending] = (await rpc.batch([["eth_getBalance", [sender, "latest"]], ["eth_getTransactionCount", [sender, "latest"]], ["eth_getTransactionCount", [sender, "pending"]]])).map(BigInt);
  const nonce = Number(nonceMined);
  const cost = SMOKE_GAS * fee.expected;
  const most = SMOKE_GAS * fee.ceiling;
  say(`chain ${o.chainId}${o.profile ? ` (${o.profile.name}, chains/${o.profile.shortName}.json)` : ""} at ${shownRpc(o.rpc)} (${client ?? "the node does not answer web3_clientVersion"})`);
  say(`sender ${sender}, balance ${eth(balance)} (${balance} wei), nonce ${nonce}`);
  say(`one transfer of 0 from the sender to itself: gas ${n(SMOKE_GAS)}; fee a gas as the chain reports it: ${fee.expected} wei (${gwei(fee.expected)}): ${feeLine(fee)}; cost ${cost} wei (${eth(cost)}), at most ${most} wei at the fee offered`);
  say(`the transfer is done by the rule ${ruleWords(fin)}, from ${fin.source}; one wait lasts at most ${waitWords}`);
  say("This spends real funds when the chain is a main network: the fee is paid from the sender's balance and does not come back.");

  // 3. the refusals, each before anything is signed
  const would = [];
  const stop = (code, message, exitCode, details) => {
    if (!o.dryRun) fail(code, `${message} Nothing was sent.`, exitCode, { sent: false, ...details });
    would.push(code);
    say(`WOULD STOP: ${code}: ${message}`);
  };
  if (noncePending > nonceMined) stop("PENDING", `the sender ${sender} has ${noncePending - nonceMined} transaction(s) pending on this node (nonce ${nonceMined} mined, ${noncePending} pending): a transfer now would queue behind them, and its times would be theirs. Wait for them.`, EXIT.CONFLICT, { nonceMined: nonce, noncePending: Number(noncePending) });
  if (balance < most) stop("FUNDS", `the sender ${sender} holds ${balance} wei, and one transfer of ${n(SMOKE_GAS)} gas at the fee offered (${fee.ceiling} wei a gas) needs ${most} wei: short by ${most - balance} wei.`, EXIT.FAILURE, { balanceWei: balance.toString(), needWei: most.toString(), shortfallWei: (most - balance).toString() });
  if (o.dryRun) {
    say("dry run: nothing was sent, and no record was written");
    return { ok: true, command: "smoke-send", sent: false, dryRun: true, wouldStop: would, chainId: o.chainId, sender, balanceWei: balance.toString(), nonce, gas: Number(SMOKE_GAS), feePerGasWei: fee.expected.toString(), maxFeePerGasWei: fee.ceiling.toString(), costWei: cost.toString(), maxCostWei: most.toString(), finality: rule };
  }
  // the confirmation a deployment needs, asked for once the figures above are on the screen
  if (!o.rehearsal && !o.live) fail("LIVE_NETWORK", `${shownRpc(o.rpc)} ${o.whyNetwork}: this would send one transaction to chain ${o.chainId} and spend up to ${most} wei of the sender's funds. Nothing was sent. To send it, run the same command with --${LIVE_FLAG}.`, EXIT.USAGE, { sent: false });

  // 4. sign here, send, wait for the receipt
  const raw = await account.signTransaction({ chainId: o.chainId, to: sender, value: 0n, gas: SMOKE_GAS, nonce, ...fee.tx });
  const hash = keccak256(raw);
  const taken = `it is from ${sender} at nonce ${nonce}, and until it is mined or replaced that nonce is taken`;
  const sentAt = Date.now();
  try { await rpc.call("eth_sendRawTransaction", [raw]); } catch (e) {
    if (e.transport) fail("NODE_UNREACHABLE", `the node did not answer eth_sendRawTransaction (${e.cause?.code ?? e.message}): the transaction ${hash} may or may not have reached it. If it did, ${taken}. ${unwritten} Look it up before sending anything else from this account.`, EXIT.FAILURE, { sent: null, hash, nonce });
    if (!/already known|already imported|known transaction/i.test(e.message)) fail("REFUSED", `the node refused the transaction (${e.rpc?.message ?? e.message}). Nothing was sent.`, EXIT.FAILURE, { sent: false, hash, error: e.rpc?.message ?? e.message });
  }
  went.hash = hash;
  say(`sent ${hash} (nonce ${nonce}); waiting for its receipt, at most ${Math.round(o.receiptTimeoutMs / 1000)} s`);
  let r;
  try { r = await waitReceipt({ rpc, pub, hash, step: "smoke-send", sender, timeoutMs: o.receiptTimeoutMs, pollMs: o.pollMs, pool: false }); } catch (e) {
    if (e.code === "NOT_MINED") fail("NOT_MINED", `the transaction ${hash} was sent, and the node shows no receipt for it after ${Math.round(o.receiptTimeoutMs / 1000)} s. It may still be mined: ${taken}. ${unwritten} Nothing needs sending again; --receipt-timeout SECONDS waits longer another time. What the chain knew:\n${JSON.stringify(e.details?.found ?? null, null, 2)}`, EXIT.FAILURE, { sent: true, hash, nonce, found: e.details?.found ?? null });
    if (e.code === "NODE_UNREACHABLE") fail("NODE_UNREACHABLE", `the transaction ${hash} was sent, and the node then stopped answering (${e.details?.lastError ?? "no answer"}) before it showed a receipt. It may or may not be mined: ${taken}. ${unwritten}`, EXIT.FAILURE, { sent: true, hash, nonce });
    throw e;
  }
  const receiptAt = Date.now();
  const tx = { hash, blockNumber: Number(r.blockNumber), blockHash: r.blockHash };
  const at = { sent: true, hash, nonce, blockNumber: tx.blockNumber, blockHash: tx.blockHash, finality: rule };
  if (Number(r.status) !== 1) fail("REVERTED", `the transaction ${hash} was sent and is mined in block ${tx.blockNumber}, and it failed (status ${r.status}). A transfer of 0 to an account without code cannot fail, so ${sender} holds code (a delegation, or a contract) that 21,000 gas does not run. Its fee was paid. ${unwritten}`, EXIT.FAILURE, at);

  // 5. final by the chain's rule: the finalized block (or the head, less the depth) has reached the receipt's block,
  // and the receipt, read again in the same batch beside the chain's block of that number, names the same block. At
  // depth 0 this is one read, as before a deployment's manifest
  const end = await untilFinal({ rpc, txs: [tx], tag, depth: fin.blocks ?? 0, waitMs: fin.waitMs, pollMs: o.pollMs });
  const finalAt = Date.now();
  const minedIn = `the transaction ${hash} was sent and is mined in block ${tx.blockNumber}`;
  if (end.state === "reorganised") {
    const now = end.verdict.now;
    fail("DROPPED_BY_REORG", `the transaction ${hash} was sent and was mined in block ${tx.blockNumber} (${tx.blockHash}), and that block is no longer part of the chain: ${end.verdict.state === "moved"
      ? `the node now shows the transaction in block ${now.blockNumber} (${now.blockHash}). A reorganisation moved it; it is mined, and its fee was paid`
      : `block ${tx.blockNumber} now has the hash ${now.blockHash}, and the node shows no receipt for the transaction. It was dropped by a reorganisation, and may be mined again by itself: it is still signed and valid at nonce ${nonce}`}. Nothing more was sent. ${unwritten} Run the command again for a record once nonce ${nonce} of ${sender} is used: that sends a new transfer.`, EXIT.FAILURE, { ...at, now, seen: end.seen ?? null });
  }
  if (end.state === "no tag") fail("NO_FINALITY_TAG", `${minedIn}, but the node does not answer eth_getBlockByNumber("${tag}") (asked ${end.tries} times, ${end.error}). ${fin.source} says a transaction on this chain is done only when its block is final, and that tag is how it is read, so the block is not taken as final. Nothing more was sent, and nothing needs sending again. ${unwritten} Use a node of chain ${o.chainId} that answers the tag.`, EXIT.FAILURE, { ...at, error: end.error });
  if (end.state !== "final") fail("NOT_FINAL", `${minedIn}, but that block was not final after ${Math.round(end.waitedMs / 100) / 10} s (the bound: ${waitWords}): the node's ${tag === "latest" ? "head" : "finalized block"} must be at or past block ${end.need}, and ${end.last}. Nothing more was sent, and nothing needs sending again. ${unwritten} Look at the chain's finality; --finality-wait SECONDS waits longer another time.`, EXIT.FAILURE, { ...at, seen: end.seen ?? null, need: end.need, last: end.last, waitedMs: end.waitedMs });

  // 6. the record: what is on the chain, and the two times. No key, no endpoint, no path
  const gasUsed = BigInt(r.gasUsed);
  const price = r.effectiveGasPrice === undefined || r.effectiveGasPrice === null ? null : BigInt(r.effectiveGasPrice);
  const paid = price === null ? null : gasUsed * price;
  const record = {
    schema: SMOKE_SCHEMA, chainId: o.chainId, sender, transactionHash: hash, blockNumber: tx.blockNumber, blockHash: tx.blockHash, transactionType: fee.tx.type, status: "success",
    gasUsed: Number(gasUsed), effectiveGasPriceWei: price === null ? null : price.toString(), feePaidWei: paid === null ? null : paid.toString(),
    finality: rule, finalizedBlockSeen: tag === "finalized" ? end.seen : null, headBlockSeen: tag === "latest" ? end.seen : null,
    secondsFromSendToReceipt: (receiptAt - sentAt) / 1000, secondsFromReceiptToFinal: (finalAt - receiptAt) / 1000,
  };
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
  say(`transaction ${hash} in block ${tx.blockNumber} (${tx.blockHash}): gas used ${n(gasUsed)}, fee paid ${paid === null ? "not known (the receipt names no effectiveGasPrice)" : `${paid} wei (${eth(paid)}) at ${price} wei a gas`}`);
  say(`${tag === "finalized" ? `final: the node's finalized block was ${end.seen}` : `read again at the head, block ${end.seen}`}; ${record.secondsFromSendToReceipt} s from the send to the receipt, ${record.secondsFromReceiptToFinal} s from the receipt to final`);
  say(`record: ${file}`);
  return { ok: true, command: "smoke-send", sent: true, file, record };
}

// ---- CLI -----------------------------------------------------------------------------------------------------------

const SMOKE = "smoke-send";
/** The options `smoke-send` takes: a deployment's chain, RPC, key, fee and finality options, and where its record goes. */
const SMOKE_OPTIONS = ["rpc", "chain", "chain-id", "key-file", "fee-schedule", "fee-multiplier", "priority-fee", "fixed-base-fee", "receipt-timeout", "poll-ms", "finality", "finality-wait", "out", "smoke-out", "dry-run", "json", LIVE_FLAG];

const VALUES = ["rpc", "chain", "chain-id", "realm-salt", "owner", "key-file", "factory", "fee-schedule", "hardfork", "tx-gas-cap", "tx-gas-ceiling", "gas-margin", "fee-multiplier", "priority-fee", "receipt-timeout", "poll-ms", "gas-reference", "artifacts", "type-declarations", "out", "stop-after", "finality", "finality-wait", "smoke-out"];
const FLAGS = ["resume", "replace", "accept-weak-estimate", "size-from-reference", "dry-run", "no-verify", "json", "seed", "no-seed", LIVE_FLAG];
/** A flag that may be followed by a value. */
const OPTIONAL = ["fixed-base-fee"];
const USAGE = `usage: node tools/efs-deploy.mjs --key-file ~/.config/efs/deploy.key --rpc URL --chain NAME --realm-salt 0x… --out DIR [options]
       node tools/efs-deploy.mjs smoke-send --key-file ~/.config/efs/deploy.key --rpc URL --chain NAME [--smoke-out FILE]
  smoke-send                 as the first word: ONE transfer of 0 from the signer to itself (21,000 gas) through this
                             tool's send path, and nothing else: no deployment, no journal. It prints the chain id,
                             the sender, its balance, the gas, the fee a gas as the chain reports it and the cost,
                             then sends: off loopback only with --${LIVE_FLAG}. This spends
                             real funds when the chain is a main network. It takes --rpc, --chain, --chain-id,
                             --key-file, --fee-schedule, --fee-multiplier, --priority-fee, --fixed-base-fee,
                             --receipt-timeout, --poll-ms, --finality, --finality-wait, --dry-run and --json as below,
                             and writes one record: --smoke-out FILE, else smoke-send-<chain id>.json in --out DIR,
                             else in the current directory. A chain whose finality rule is undecided is refused
  --rpc URL                  the JSON-RPC endpoint; else the EFS_DEPLOY_RPC variable (a provider URL carries an API
                             key: keep it out of shell history). Not loopback: only a chain with a profile in chains/,
                             checked before anything is fetched
  --chain NAME|FILE          the chain profile: chains/NAME.json, or a path to a profile file. It gives the target
                             (and so artifacts/<target>/), the fee schedule, the hardfork, the fee model, the cap and
                             the factory; off loopback a flag that contradicts it is refused, on loopback flags
                             override it
  --chain-id N               the chain id (default: the profile's); without --chain, the profile naming this id is
                             used when there is one. eth_chainId must answer it
                             "Loopback" below is a rehearsal: a loopback host whose node answers
                             web3_clientVersion as anvil or Hardhat; any other node there gets the network rules
  --type-declarations FILE   reuse a published set of the thirteen standard Types, such as this release's own
                             release/type-declarations.json: the Type ids are then the set's, and the same text or
                             topic has the same id as on every deployment with that set. The file is checked whole
                             against this source before the key or the RPC is touched (DECLARATION_*), and its exact
                             bytes are kept in --out for --resume. The owner stays the signer. Default: the signer
                             declares the Types with its own key, and their ids are its own
  --owner 0x…                the controller owner: the signer's address (the default), and without
                             --type-declarations the declaration key as well. A dry run
                             with --owner and no key computes every address that follows from that owner. Off
                             loopback, one of the 20 public anvil/hardhat accounts is refused as owner or signer
  --key-file PATH            the signing key, in a file only its owner can read (mode 600), kept outside this
                             repository (refused inside it unless git ignores it). Else the EFS_DEPLOY_KEY variable,
                             for CI or a secrets manager; do not type it (it lands in shell history)
  --factory auto|arachnid|safe|0x…     default: the profile's factory; without a profile auto, Arachnid's proxy
                             when it is on the chain, else Safe's. This build's registry admits rule instances only
                             through Arachnid's proxy, so any other factory is refused before anything is sent
                             (FACTORY_REGISTRY); a chain without Arachnid's proxy cannot be deployed with this build.
  --fee-schedule prague|amsterdam|shanghai   default: the profile's, else prague
  --hardfork NAME            default: the profile's, else the fee schedule's name
  --tx-gas-cap N             the per-transaction cap (default: the profile's cap, else the schedule's protocol cap,
                             16,777,216 on prague and amsterdam; shanghai has none, so it is then required).
                             prague and shanghai: no transaction's gas limit is above it; the tool holds this itself
                             and never trusts the node to refuse. amsterdam: it bounds execution gas only (EIP-8037):
                             a limit is eth_estimateGas × margin, never clamped at it, at most the block gas limit
  --tx-gas-ceiling N         a sanity check: --tx-gas-cap may not be above it (default: the profile's
                             txGasCap.toolCeiling, below the chain's own limit)
  --gas-margin 1.25          gas limit = eth_estimateGas × margin, or the cap when that is lower and the bare estimate
                             fits; a step whose estimate is above the cap or the block gas limit is not sent
  --fee-multiplier 2         maxFeePerGas = base fee × multiplier + tip
  --priority-fee WEI         the tip. Required on an RPC that is not loopback when blocks carry a base fee (1 gwei,
                             1000000000, suits Sepolia); on loopback the node's eth_maxPriorityFeePerGas, else 0
  --fixed-base-fee [WEI]     the base fee is a constant of the chain, changed only by an upgrade: the chain's current
                             base fee is read and offered with no tip (the larger of it and WEI, when WEI is given).
                             The default on a profile whose fee model is fixedBaseFee; refused off loopback on any
                             other. A total cost can move by a large factor at any runtime upgrade.
  --receipt-timeout 180      seconds to wait for one receipt              --poll-ms 1000
  --finality-wait SECONDS    how long one wait for a final block may last before the run stops with NOT_FINAL
                             (default: the chain profile's finality.waitSeconds). A step is done only when its block
                             is final by the profile's rule: "final" (the node's finalized block has reached it) or
                             a depth in blocks; a rehearsal runs by chains/local.json's rule, depth 0, and waits for
                             nothing. A profile whose rule is undecided takes no run that would send
  --finality final|N         a rehearsal only: run by another rule (the finalized block, or a depth of N blocks);
                             off a rehearsal the profile decides and a contradiction is refused
  --size-from-reference      on a node that refuses to estimate above a cap (publicnode's Sepolia: 50,000,000): send a
                             step it will not estimate with its limit from the measured reference of this release,
                             without the node simulating it (a revert would be paid for). Off by default: without it
                             such a run is refused before anything is sent (ESTIMATE_CAP)
  --accept-weak-estimate     off loopback, a weak estimate (steps counted at their lower bound, a reference of
                             another schedule or release) is refused unless this is given
  --gas-reference FILE       per-step gas of an earlier run, for the estimate and, on amsterdam, each call's
                             state gas where the node has no debug_traceCall (default by target and schedule, the
                             pair's reference in tools/targets.mjs: gas/report.json, deploy/gas-amsterdam.json,
                             deploy/gas-shanghai.json)
  --artifacts DIR            loopback: default $EFS_ARTIFACTS_DIR, else the build of the profile's target (out/,
                             out/shanghai), else out/. Any other RPC: only the committed artifacts/<target>/ of this
                             checkout (the default there), each unit checked against release/release.json; another
                             directory is refused before anything is fetched. A set built for another target than
                             the profile's is refused (ARTIFACT_TARGET)
  --seed | --no-seed         publish the four sample files at the root directory (default --seed); the root
                             directory is always published
  --stop-after STEP          stop after this plan step (no manifest, no verify); --resume continues
  --resume                   continue the journal in --out               --dry-run   read the chain, send nothing
  --replace                  with --resume: a transaction left pending (NOT_MINED) is not waited for; its step is
                             sent again at the same nonce with each fee at least the old × 1.125 + 1 wei, and
                             whichever of the two is mined is the step's
  --no-verify                skip the verify checks: loopback only; the manifest stays efs-deployment.unverified.json
                             until a --resume without it verifies it       --json      one JSON object on stdout
  --${LIVE_FLAG}   required to send to an RPC that is not loopback
  exit: 0 ok, 1 a verify check failed or a mismatch, 2 usage, 3 conflict, 5 any other failure`;

function parseCli(argv, smoke = false) {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) throw new FixtureError("USAGE", USAGE, EXIT.USAGE);
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue; // pnpm run passes it through
    const k = a.startsWith("--") ? a.slice(2) : null;
    if (k && FLAGS.includes(k)) { o[k] = true; continue; }
    if (k === "key" || k?.startsWith("key=")) throw new FixtureError("USAGE", `unknown option ${JSON.stringify(a.split("=")[0])} (the signing key is never given on the command line: use EFS_DEPLOY_KEY or --key-file)\n${USAGE}`, EXIT.USAGE);
    if (k && OPTIONAL.includes(k)) { o[k] = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true; continue; }
    // never echo what may be a key: a name with "key" in it is shown without its value, 64 hex digits not at all
    const shown = /key/i.test(a) ? a.split("=")[0] : /[0-9a-fA-F]{64}/.test(a) ? "(an argument of 64 hex digits, not shown)" : a;
    if (!k || !VALUES.includes(k)) throw new FixtureError("USAGE", `unknown option ${JSON.stringify(shown)}${/key/i.test(a) ? " (the signing key is never given on the command line: use EFS_DEPLOY_KEY or --key-file)" : ""}\n${USAGE}`, EXIT.USAGE);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) throw new FixtureError("USAGE", `${a} needs a value`, EXIT.USAGE);
    o[k] = argv[++i];
  }
  const other = Object.keys(o).find((k) => (smoke ? !SMOKE_OPTIONS.includes(k) : k === "smoke-out"));
  if (other) throw new FixtureError("USAGE", smoke ? `--${other} is not an option of ${SMOKE}: it sends one transfer and deploys nothing (its options: ${SMOKE_OPTIONS.map((k) => `--${k}`).join(", ")})` : `--smoke-out is an option of ${SMOKE} (node tools/efs-deploy.mjs ${SMOKE} …)`, EXIT.USAGE);
  return o;
}

async function main() {
  const json = process.argv.includes("--json");
  const log = json ? (...a) => console.error(...a) : (...a) => console.log(...a);
  const print = (obj) => process.stdout.write(`${JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v))}\n`);
  const smoke = process.argv[2] === SMOKE;
  try {
    const o = parseCli(process.argv.slice(smoke ? 3 : 2), smoke);
    if (o.seed && o["no-seed"]) throw new FixtureError("USAGE", "--seed and --no-seed: give one", EXIT.USAGE);
    // the tests' hooks: EFS_DEPLOY_TEST_KILL=<step id>:<before-send|after-send|after-step> ends this process with SIGKILL
    // there; EFS_DEPLOY_TEST_NO_DEBUG=1 never sends debug_traceCall or debug_traceTransaction, like a public endpoint
    const [killStep, killAt] = (process.env.EFS_DEPLOY_TEST_KILL ?? "").split(":");
    // the key and the RPC URL leave this process's environment once read: no child process (git, ps) gets them
    const env = { EFS_DEPLOY_KEY: process.env.EFS_DEPLOY_KEY };
    const rpc = o.rpc ?? process.env.EFS_DEPLOY_RPC;
    delete process.env.EFS_DEPLOY_KEY;
    delete process.env.EFS_DEPLOY_RPC;
    const result = smoke ? await smokeSend({
      env, rpc, chain: o.chain, chainId: o["chain-id"], keyFile: o["key-file"], feeSchedule: o["fee-schedule"], feeMultiplier: o["fee-multiplier"], priorityFee: o["priority-fee"], fixedBaseFee: o["fixed-base-fee"],
      receiptTimeout: o["receipt-timeout"], pollMs: o["poll-ms"], finality: o.finality, finalityWait: o["finality-wait"], out: o.out, smokeOut: o["smoke-out"], dryRun: o["dry-run"], live: o[LIVE_FLAG], log,
    }) : await deploy({
      env, rpc, chain: o.chain, chainId: o["chain-id"], realmSalt: o["realm-salt"], owner: o.owner, keyFile: o["key-file"], factory: o.factory, feeSchedule: o["fee-schedule"], hardfork: o.hardfork,
      txGasCap: o["tx-gas-cap"], txGasCeiling: o["tx-gas-ceiling"], gasMargin: o["gas-margin"], feeMultiplier: o["fee-multiplier"], priorityFee: o["priority-fee"], fixedBaseFee: o["fixed-base-fee"],
      receiptTimeout: o["receipt-timeout"], pollMs: o["poll-ms"], finality: o.finality, finalityWait: o["finality-wait"], gasReference: o["gas-reference"], artifacts: o.artifacts, typeDeclarations: o["type-declarations"], out: o.out, resume: o.resume, replace: o.replace, acceptWeakEstimate: o["accept-weak-estimate"], sizeFromReference: o["size-from-reference"], dryRun: o["dry-run"], seed: !o["no-seed"], stopAfter: o["stop-after"],
      verify: !o["no-verify"], live: o[LIVE_FLAG], testKill: killStep && killAt ? { step: killStep, at: killAt } : null, testNoDebug: process.env.EFS_DEPLOY_TEST_NO_DEBUG === "1", testEstimateCap: process.env.EFS_DEPLOY_TEST_ESTIMATE_CAP || null, log,
    });
    if (json) print(result);
    process.exitCode = EXIT.OK;
  } catch (e) {
    const fe = e instanceof FixtureError ? e : new FixtureError("FAILURE", e.stack ?? e.message, EXIT.FAILURE);
    if (json) print({ ok: false, command: smoke ? SMOKE : "deploy", error: { code: fe.code, message: fe.message, exitCode: fe.exitCode, details: fe.details } });
    else console.error(fe.code === "USAGE" ? fe.message : `efs-deploy: ${fe.code}: ${fe.message}`);
    process.exitCode = fe.exitCode;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
