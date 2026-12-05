// SPDX-License-Identifier: MIT
// The network deployer: the genesis plan of design §8.2 (tools/deploy-plan.mjs) run against a JSON-RPC endpoint.
// It is the fixture's `up` without the fixture: no anvil is started, no factory is created, nothing is assumed
// about the node. The plan, the step semantics and the checks are the fixture's own code (buildPlan, runPlanSteps,
// deploymentDocument, verifyChain); this file adds what a real chain needs: a factory that is already there, fees,
// gas limits under a cap, a balance check, a journal, resuming, and a gas table.
//
//   EFS_DEPLOY_KEY=0x… node tools/efs-deploy.mjs --rpc URL --chain-id N --owner 0x… --realm-salt 0x… --out DIR
//        [--key-file PATH]                      the signing key: this file, or the EFS_DEPLOY_KEY variable; never argv
//        [--factory auto|arachnid|safe|0x…]     default auto: Arachnid's proxy when it is there, else Safe's; on the
//                                               two Humanode chains auto is Safe's (CHAIN_RULES below says why)
//        [--fee-schedule prague|amsterdam|shanghai] [--hardfork NAME]     recorded in the manifest (default prague)
//        [--tx-gas-cap N] [--gas-margin 1.2]    no transaction above N gas (shanghai: 30,000,000 unless given);
//                                               limit = estimate × margin
//        [--tx-gas-ceiling N]                   a sanity check only: the cap may not be above it (Humanode: 48,000,000
//                                               unless given; the chain itself refuses above 52,000,000)
//        [--fee-multiplier 2] [--priority-fee WEI] [--fixed-base-fee [WEI]]
//        [--receipt-timeout 180] [--poll-ms 1000] [--gas-reference FILE] [--artifacts DIR]
//        [--resume] [--dry-run] [--no-verify] [--json]
//        [--i-understand-this-is-a-live-network]   needed to SEND to an RPC that is not loopback
//
// What it does, in order: checks the options; checks `eth_chainId`; finds the factory and compares its runtime code
// hash with the pinned one; builds the plan; reads the fee and the signer's balance and stops when the balance cannot
// pay for the plan; then runs each step. A step is first looked for on the chain, so nothing is sent twice. Every
// transaction is signed locally and written to the journal before it is sent. Afterwards it writes the deployment
// manifest and runs every `verify` check (reads only).
//
// Files in --out: journal.json, plan.json, efs-deployment.json, expected.json, gas-table.json, gas-table.md,
// verify.json. Exit codes: 0 ok, 1 a verify check failed, 2 usage, 5 any other failure. tools/RELEASE.md has the rest.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatEther, getAddress, keccak256, size } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { FACTORIES, GAS_SCHEDULES, buildPlan, factoryOf, planDocument, toJSON, validate } from "./deploy-plan.mjs";
import { clients, deploymentDocument, expectedDocument, runPlanSteps, verifyChain, whatTheChainKnew } from "./efs-fixture.mjs";
import { EXIT, FixtureError, procInfo, procMatches, writeAtomic } from "./fixture-registry.mjs";

export const LIVE_FLAG = "i-understand-this-is-a-live-network";
export const JOURNAL_SCHEMA = "efs-deploy-journal/1";
export const GAS_TABLE_SCHEMA = "efs-deploy-gas/1";
/** The fee schedules the tool knows by name. A schedule that the release prices itself (a key of GAS_SCHEDULES and
 *  of release.json `gasModel.schedules`) is used as it is. `shanghai` has neither on this release line: Shanghai
 *  charges storage what Prague does (the EIP-2929 and EIP-3529 prices have not moved since London), so its Realm
 *  takes Prague's floor prices and `verify` compares them with Prague's gas-model floor. The manifest still says
 *  `feeSchedule: "shanghai"`, and `gasModelSchedule` names the schedule that was used. */
export const FEE_SCHEDULES = { prague: { like: "prague" }, amsterdam: { like: "amsterdam" }, shanghai: { like: "prague" } };
/** What the tool knows about particular chains. Read on 2026-12-04, without sending anything: `eth_getCode` at the
 *  two factory addresses on Humanode Testnet 5 (https://explorer-rpc-http.testnet5.stages.humanode.io) by this
 *  tool's author, and the mainnet facts, the gas limits and the fee history from the integration session's read-only
 *  probe of both chains the same night.
 *   - factory: Arachnid's proxy is on Testnet 5 and NOT on mainnet, and mainnet cannot get it: its presigned
 *     transaction offers 100 gwei a gas against a base fee of 715,000 gwei. The Safe singleton factory is on both.
 *     A Testnet 5 rehearsal must predict mainnet's addresses, so `auto` means Safe's factory on both chains
 *     (the integration owner's ruling, 2026-12-04); `--factory arachnid` given explicitly still works on Testnet 5.
 *   - txGasLimit: one transaction may carry at most 52,000,000 gas (the runtime's weight limit for a normal
 *     extrinsic), though the block is 60,000,000. `eth_estimateGas` there answers figures above the block limit with
 *     no error and overshoots by up to about 10%, so the node is never trusted to refuse an over-size step.
 *   - txGasCeiling: this tool's own ceiling for --tx-gas-cap, 48,000,000: nothing between 48M and 52M is planned
 *     until a real transaction has proved inclusion. `--tx-gas-ceiling` raises it explicitly.
 *   - the base fee is a constant of the runtime, changed by upgrade and not block by block: 10,000 gwei, then
 *     4,300,000 gwei, then, since late October 2026, 715,000 gwei. A total cost can move by a large factor at any
 *     runtime upgrade. */
const HUMANODE = {
  factory: "safe", txGasLimit: 52_000_000, txGasCeiling: 48_000_000,
  feeNote: "Humanode's base fee is a runtime constant that changed three times in autumn 2026 (10,000, then 4,300,000, then 715,000 gwei): this total can move by a large factor at any runtime upgrade",
};
export const CHAIN_RULES = {
  14853: { name: "Humanode Testnet 5", sibling: "Humanode mainnet (5234)", arachnid: "present", ...HUMANODE },
  5234: { name: "Humanode mainnet", sibling: "Humanode Testnet 5 (14853)", arachnid: "absent", ...HUMANODE },
};
/** The per-transaction cap used when --tx-gas-cap is not given, by fee schedule (shanghai: the Humanode default). */
const DEFAULT_TX_GAS_CAP = { shanghai: 30_000_000 };
/** Every JSON-RPC method the tool sends. Nothing that asks the node to sign, and no node admin method. */
const READ_METHODS = [
  "eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getCode", "eth_getBalance", "eth_getTransactionCount", "eth_getStorageAt", "eth_call",
  "eth_estimateGas", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_accounts", "web3_clientVersion",
  "debug_traceCall",
];
const SEND_METHODS = [...READ_METHODS, "eth_sendRawTransaction"];
const DEFAULTS = { factory: "auto", feeSchedule: "prague", gasMargin: 1.2, feeMultiplier: 2, receiptTimeout: 180, pollMs: 1000 };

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

/** A loopback RPC URL: 127.0.0.0/8, ::1 or `localhost`, over http or https. Anything else is a network. */
export function isLoopback(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!["http:", "https:"].includes(u.protocol)) return false;
  const h = u.hostname.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
}
/** The RPC URL as it may be written down: whole when loopback; otherwise the origin only, because a provider's path
 *  or query usually carries an API key. */
export function shownRpc(url) {
  if (isLoopback(url)) return url;
  try { return `${new URL(url).origin} (path and query withheld)`; } catch { return "(unparsable)"; }
}

/** The signing key from `--key-file` or `EFS_DEPLOY_KEY`: 64 hex digits, with or without 0x. Never from argv, and
 *  no message of this tool contains it. */
function readKey({ keyFile, env = process.env }) {
  const fromEnv = env.EFS_DEPLOY_KEY;
  if (keyFile && fromEnv) usage("BAD_KEY", "give the key one way: --key-file or EFS_DEPLOY_KEY, not both");
  if (!keyFile && !fromEnv) usage("BAD_KEY", "no signing key: set EFS_DEPLOY_KEY or pass --key-file PATH (the key is never read from the command line)");
  let text = fromEnv;
  if (keyFile) {
    const path = resolve(keyFile);
    let st;
    try { st = statSync(path); } catch (e) { usage("BAD_KEY", `--key-file ${path}: ${e.code ?? "unreadable"}`); }
    if (st.mode & 0o077) usage("BAD_KEY", `--key-file ${path} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
    text = readFileSync(path, "utf8");
  }
  const key = text.trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(key)) usage("BAD_KEY", `the signing key (${keyFile ? "--key-file" : "EFS_DEPLOY_KEY"}) is not 64 hex digits`);
  return `0x${key.toLowerCase()}`;
}

/** Options checked before anything touches the network. */
function checkOptions(o) {
  const need = (k, flag) => { if (o[k] === undefined || o[k] === null || o[k] === "") usage("USAGE", `${flag} is required`); };
  need("rpc", "--rpc");
  need("chainId", "--chain-id");
  need("owner", "--owner");
  need("realmSalt", "--realm-salt");
  if (!o.dryRun) need("out", "--out");
  let url;
  try { url = new URL(o.rpc); } catch { usage("BAD_OPTION", "--rpc is not a URL"); }
  if (!["http:", "https:"].includes(url.protocol)) usage("BAD_OPTION", `--rpc must be http or https (got ${url.protocol})`);
  const loopback = isLoopback(o.rpc);
  // the one rule that keeps a rehearsal a rehearsal: no transaction leaves this machine without the long flag
  if (!loopback && !o.dryRun && !o.live) {
    fail("LIVE_NETWORK", `${shownRpc(o.rpc)} is not a loopback address: this would send transactions to a network. Nothing was sent. Rehearse on a local anvil first; to send for real, pass --${LIVE_FLAG}. --dry-run reads the chain and sends nothing.`, EXIT.USAGE);
  }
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
  const chainId = int(o.chainId, "--chain-id", { min: 1 });
  if (!/^0x[0-9a-fA-F]{40}$/.test(o.owner)) usage("BAD_OPTION", `--owner must be an address (got ${JSON.stringify(o.owner)})`);
  if (!/^0x[0-9a-fA-F]{64}$/.test(o.realmSalt)) usage("BAD_OPTION", `--realm-salt must be 0x + 64 hex digits (got ${JSON.stringify(o.realmSalt)})`);
  const factory = o.factory ?? DEFAULTS.factory;
  if (factory !== "auto" && !FACTORIES[factory] && !/^0x[0-9a-fA-F]{40}$/.test(factory)) usage("BAD_OPTION", `--factory must be auto, ${Object.keys(FACTORIES).join(", ")} or an address (got ${JSON.stringify(factory)})`);
  const feeSchedule = o.feeSchedule ?? DEFAULTS.feeSchedule;
  if (!FEE_SCHEDULES[feeSchedule] && !GAS_SCHEDULES[feeSchedule]) usage("BAD_OPTION", `--fee-schedule must be one of ${[...new Set([...Object.keys(FEE_SCHEDULES), ...Object.keys(GAS_SCHEDULES)])].join(", ")} (got ${JSON.stringify(feeSchedule)})`);
  if (o.fixedBaseFee && o.priorityFee !== undefined) usage("BAD_OPTION", "--fixed-base-fee sends with no tip; it cannot be combined with --priority-fee");
  // --fixed-base-fee alone, or with the fee the operator believes the chain has, in wei
  let statedBaseFee = null;
  if (o.fixedBaseFee !== undefined && o.fixedBaseFee !== null && o.fixedBaseFee !== false && o.fixedBaseFee !== true) {
    if (!/^[0-9]+$/.test(String(o.fixedBaseFee))) usage("BAD_OPTION", `--fixed-base-fee takes no value or a fee in wei (got ${JSON.stringify(o.fixedBaseFee)})`);
    statedBaseFee = BigInt(o.fixedBaseFee);
  }
  const known = CHAIN_RULES[chainId] ?? null;
  const given = (v) => v !== undefined && v !== null;
  const txGasCap = given(o.txGasCap) ? int(o.txGasCap, "--tx-gas-cap", { min: 21000 }) : DEFAULT_TX_GAS_CAP[feeSchedule] ?? null;
  const txGasCeiling = given(o.txGasCeiling) ? int(o.txGasCeiling, "--tx-gas-ceiling", { min: 21000 }) : known?.txGasCeiling ?? null;
  if (txGasCeiling !== null && txGasCap !== null && txGasCap > txGasCeiling) {
    usage("BAD_OPTION", `--tx-gas-cap ${n(txGasCap)} is above the ceiling ${n(txGasCeiling)} (${given(o.txGasCeiling) ? "--tx-gas-ceiling" : `this tool's ceiling on ${known.name}: the chain refuses above ${n(known.txGasLimit)}, and nothing above ${n(known.txGasCeiling)} is planned until a real transaction has proved inclusion; --tx-gas-ceiling raises it`}). Nothing was sent.`);
  }
  if (known && txGasCap === null) usage("BAD_OPTION", `${known.name}: --tx-gas-cap is required (at most ${n(known.txGasCeiling)}): the node does not refuse an over-size estimate, so the tool must hold the limit itself`);
  return {
    ...o, chainId, loopback, factory, feeSchedule, hardfork: o.hardfork ?? feeSchedule, known,
    owner: getAddress(o.owner), realmSalt: o.realmSalt.toLowerCase(),
    fixedBaseFee: !!o.fixedBaseFee, statedBaseFee, txGasCap, txGasCeiling, txGasCapSource: given(o.txGasCap) ? "--tx-gas-cap" : txGasCap === null ? null : `the default for --fee-schedule ${feeSchedule}`,
    gasMargin: o.gasMargin === undefined ? DEFAULTS.gasMargin : num(o.gasMargin, "--gas-margin", { min: 1 }),
    feeMultiplier: o.feeMultiplier === undefined ? DEFAULTS.feeMultiplier : num(o.feeMultiplier, "--fee-multiplier", { min: 1 }),
    priorityFee: o.priorityFee === undefined ? null : BigInt(int(o.priorityFee, "--priority-fee")),
    receiptTimeoutMs: 1000 * (o.receiptTimeout === undefined ? DEFAULTS.receiptTimeout : num(o.receiptTimeout, "--receipt-timeout", { min: 1 })),
    pollMs: o.pollMs === undefined ? (loopback ? 50 : DEFAULTS.pollMs) : int(o.pollMs, "--poll-ms", { min: 10 }),
    out: o.out ? resolve(o.out) : null,
  };
}

// ---- the factory ---------------------------------------------------------------------------------------------------

/** The CREATE2 factory this deployment goes through, found on the chain. Its runtime code hash is compared with the
 *  pinned value (tools/deploy-plan.mjs FACTORIES) before anything else happens; the tool never creates a factory. */
export async function findFactory(rpc, choice, { known = null, log = () => {} } = {}) {
  const at = async (f) => {
    const code = await rpc.call("eth_getCode", [f.address, "latest"]);
    return { ...f, present: code !== "0x", runtimeCodehash: code === "0x" ? null : keccak256(code), pinnedRuntimeCodehash: f.runtimeCodehash, runtimeBytes: size(code) };
  };
  const wrong = (f) => fail("FACTORY_CODE", `the factory at ${f.address} (${f.kind}) holds ${f.runtimeBytes} bytes of code with hash ${f.runtimeCodehash}; the pinned runtime hashes to ${f.pinnedRuntimeCodehash}. Nothing was sent.`, EXIT.FAILURE, { factory: f });
  if (choice === "auto" && known?.factory) {
    // a chain where `auto` is ruled: the factory its sibling chain also has
    const found = await at(factoryOf(known.factory));
    log(`efs-deploy: ${known.name}: --factory auto means the ${known.factory} factory here. Arachnid's proxy is ${known.arachnid} on this chain and ${known.arachnid === "present" ? "absent" : "present"} on ${known.sibling}; mainnet cannot get it (its presigned transaction offers 100 gwei a gas against a 715,000 gwei base fee), and a Testnet 5 rehearsal must predict mainnet's addresses. --factory arachnid, given explicitly, is still accepted.`);
    if (!found.present) fail("FACTORY_MISSING", `${known.name}: the ${known.factory} factory ${found.address} holds no code on this chain. Nothing was sent.`, EXIT.FAILURE, { factory: found });
    if (found.runtimeCodehash !== found.pinnedRuntimeCodehash) wrong(found);
    return { ...found, selection: `auto (${known.name}: ${known.factory})` };
  }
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
  if (known?.factory && found.kind !== known.factory) log(`efs-deploy: WARNING: ${known.name}: --factory ${choice} was given. Addresses created through it cannot be reproduced on ${known.sibling} unless that chain has the same factory (Arachnid's proxy is ${known.arachnid} here); the ruled default on this chain is the ${known.factory} factory.`);
  if (!found.present) fail("FACTORY_MISSING", `--factory ${choice}: ${found.address} holds no code on this chain. Nothing was sent.`, EXIT.FAILURE, { factory: found });
  if (found.runtimeCodehash !== found.pinnedRuntimeCodehash) wrong(found);
  return { ...found, selection: choice };
}

// ---- fees ----------------------------------------------------------------------------------------------------------

/** The fee one transaction offers, from the chain as it is now. EIP-1559 when the latest block has a base fee:
 *  maxFeePerGas = base fee × multiplier + tip; with `fixedBaseFee` (a chain whose base fee never moves) maxFeePerGas
 *  is the base fee read at the start and the tip is 0. Legacy `gasPrice` (eth_gasPrice) when there is no base fee. */
async function feeReader(rpc, o) {
  const baseOf = async () => {
    const b = await rpc.call("eth_getBlockByNumber", ["latest", false]);
    return { number: Number(b.number), gasLimit: BigInt(b.gasLimit), baseFee: b.baseFeePerGas === undefined || b.baseFeePerGas === null ? null : BigInt(b.baseFeePerGas) };
  };
  const first = await baseOf();
  let tip = 0n;
  if (first.baseFee !== null && !o.fixedBaseFee) {
    tip = o.priorityFee ?? (await rpc.call("eth_maxPriorityFeePerGas").then(BigInt, (e) => { if (e.transport) throw e; return 0n; }));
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
  return { first, start: await of(first), now: async () => { const b = await baseOf(); return { block: b, fee: await of(b) }; } };
}

// ---- gas: the estimate before anything is sent ---------------------------------------------------------------------

/** What a step cannot cost less than: the intrinsic gas of its calldata and, for a CREATE2, the creation and the code
 *  deposit at the schedule's price. Used only for a step the reference has no measurement for. */
function lowerBound(step, like) {
  if (!step.data) return 21000;
  const bytes = Buffer.from(step.data.slice(2), "hex");
  let gas = 21000;
  for (const b of bytes) gas += b === 0 ? 4 : 16;
  if (step.kind === "CREATE2") {
    const s = GAS_SCHEDULES[like];
    gas += 32000 + step.runtimeBytes * (s.codeDepositPerByte.executionGas + s.codeDepositPerByte.stateGas);
  }
  return gas;
}

/** Per-step gas from an earlier run of the same plan: this tool's gas-table.json, a fixture journal (fixture.json)
 *  or gas/report.json (its `fixtureReceipts.journal`: the fixture's receipts on the release's default plan). */
function readReference(path) {
  const j = JSON.parse(readFileSync(path, "utf8"));
  const rows = j.schema === GAS_TABLE_SCHEMA ? j.steps : j.fixtureReceipts?.journal ?? j.journal;
  assert.ok(Array.isArray(rows), `${path}: no per-step gas (expected a gas-table.json, a fixture.json or gas/report.json)`);
  const out = new Map();
  for (const r of rows) if (r.gasUsed !== null && r.gasUsed !== undefined) out.set(r.id, (out.get(r.id) ?? 0) + Number(r.gasUsed));
  return { path, schedule: j.schema === GAS_TABLE_SCHEMA ? j.chain?.feeSchedule ?? null : "prague", steps: out };
}

function estimatePlan({ plan, reference, like, feeSchedule, done }) {
  const rows = [];
  for (const step of plan.steps) {
    if (step.kind === "FACTORY") continue;
    const measured = reference?.steps.get(step.id);
    rows.push({ id: step.id, what: step.label ?? step.contract, gas: done.has(step.id) ? 0 : measured ?? lowerBound(step, like), basis: done.has(step.id) ? "done" : measured !== undefined ? "reference" : "lower-bound" });
  }
  const weak = [];
  if (!reference) weak.push("no gas reference: every step is a lower bound (calldata and code deposit only)");
  else if (reference.schedule !== feeSchedule) weak.push(`the reference was measured on the ${reference.schedule ?? "unknown"} schedule, this chain is ${feeSchedule}`);
  const bounds = rows.filter((r) => r.basis === "lower-bound").length;
  if (reference && bounds) weak.push(`${bounds} step(s) are not in the reference and count as lower bounds`);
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
export async function waitReceipt({ rpc, pub, hash, step, sender, timeoutMs, pollMs, unreachableMs = Math.min(30_000, timeoutMs), pool = false }) {
  const t0 = Date.now();
  let downSince = null;
  let lastError = null;
  for (;;) {
    try {
      const r = await rpc.call("eth_getTransactionReceipt", [hash]);
      downSince = null;
      if (r && r.blockNumber) return r;
    } catch (e) {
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
      fail("NOT_MINED", `step ${step}: the node answers, but ${hash} has no receipt after ${Math.round(timeoutMs / 1000)} s. It is in the journal as pending; run again with --resume (a longer --receipt-timeout waits longer). What the chain knew:\n${JSON.stringify(found, null, 2)}`, EXIT.FAILURE, { step, hash, found });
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
 * pollMs, gasReference, artifacts, out, resume, dryRun, verify (default true), live), plus `env` (default
 * process.env, read for EFS_DEPLOY_KEY) and `log`. `testKill: {step, at}` ends the process with SIGKILL at one point
 * of one step ("before-send", "after-send": sent and in the journal, receipt not yet read; "after-step"); only the
 * tests use it. Returns the result object the CLI prints; throws FixtureError {code, message, exitCode, details}.
 */
export async function deploy(options = {}) {
  const log = options.log ?? (() => {});
  const o = checkOptions(options);
  const key = readKey({ keyFile: o.keyFile, env: o.env });
  const account = privateKeyToAccount(key);
  if (account.address !== o.owner) {
    usage("OWNER", `--owner ${o.owner} is not the address of the signing key (${account.address}). The owner holds the controller and the declaration key and publishes the seed, so for now the owner is the signer: activation, the thirteen declarations and the seed all need its key.`);
  }
  const rpcOptions = { allow: new Set(o.dryRun ? READ_METHODS : SEND_METHODS), timeoutMs: o.loopback ? 60_000 : 30_000 };
  const { rpc, pub } = clients(o.rpc, o.chainId, { ...rpcOptions, key, pollingInterval: o.pollMs });
  const started = Date.now();

  // 1. the chain is the one named
  let chainHex;
  try { chainHex = await rpc.call("eth_chainId"); } catch (e) { fail(e.transport ? "NODE_UNREACHABLE" : "RPC", `eth_chainId at ${shownRpc(o.rpc)}: ${e.cause?.code ?? e.message}`); }
  if (Number(chainHex) !== o.chainId) fail("CHAIN_ID", `--chain-id is ${o.chainId}, but ${shownRpc(o.rpc)} answers chain ${Number(chainHex)}. Nothing was sent.`, EXIT.MISMATCH, { expected: o.chainId, got: Number(chainHex) });
  const client = await rpc.call("web3_clientVersion").catch((e) => { if (e.transport) throw e; return null; });

  // 2. the factory, by its pinned runtime code hash
  const factory = await findFactory(rpc, o.factory, { known: o.known, log });

  // 3. the plan: every address follows from the factory, the chain id, the salt, the owner and the artifacts
  const like = GAS_SCHEDULES[o.feeSchedule] ? o.feeSchedule : FEE_SCHEDULES[o.feeSchedule].like;
  const planOptions = { key, factory: factory.address, floorSchedule: like };
  let plan;
  try { plan = await buildPlan({ chainId: o.chainId, realmSalt: o.realmSalt, artifacts: o.artifacts, ...planOptions }); } catch (e) { fail("ARTIFACTS", `the plan cannot be built: ${e.message}`); }
  const planDoc = planDocument(plan);
  // the registry of this build registers a NATIVE rule only at the address its own factory constant gives; a plan
  // through another factory would create about fifty contracts and then fail at the first registration (G21)
  const registry = plan.local.registryFactory;
  if (!registry.admitsPlanFactory) {
    const arachnid = factory.address === FACTORIES.arachnid.address ? null : await rpc.call("eth_getCode", [FACTORIES.arachnid.address, "latest"]);
    fail("FACTORY_REGISTRY", `this build's TypeRegistry admits NATIVE rule instances only at CREATE2(${registry.admitted.join(" or ") || "an address this tool does not know"}, 0, initcode): TypeRegistry.FACTORY is a constant of the contract. The factory chosen here is ${factory.kind} ${factory.address} (${factory.selection}). Every contract could be created through it, but each of the ${plan.profile.length} registrations (step G21) would revert E_INSTANCE, after the steps before them were paid for. Nothing was sent.${arachnid === null ? "" : ` Arachnid's proxy ${FACTORIES.arachnid.address} ${arachnid === "0x" ? "holds no code on this chain: this build cannot register its Types here" : "holds code on this chain: use --factory arachnid"}.`}`, EXIT.FAILURE, { factory, registry });
  }
  const relPath = join(plan.local.repoRoot, "release/release.json");
  const relSchedules = existsSync(relPath) ? JSON.parse(readFileSync(relPath, "utf8")).gasModel?.schedules ?? {} : {};
  const gasModelSchedule = relSchedules[o.feeSchedule] ? o.feeSchedule : like;

  // 4. the chain's rules and fee, the signer's balance, the estimate
  const fees = await feeReader(rpc, o);
  const blockGasLimit = fees.first.gasLimit;
  const capOf = (limit) => (o.txGasCap !== null && BigInt(o.txGasCap) < limit ? BigInt(o.txGasCap) : limit);
  const balance = BigInt(await rpc.call("eth_getBalance", [account.address, "latest"]));
  const nonceLatest = Number(await rpc.call("eth_getTransactionCount", [account.address, "latest"]));
  const reference = (() => {
    const path = o.gasReference ? resolve(o.gasReference) : join(plan.local.repoRoot, "gas/report.json");
    if (!existsSync(path)) { if (o.gasReference) usage("BAD_OPTION", `--gas-reference ${path} does not exist`); return null; }
    try { return readReference(path); } catch (e) { return o.gasReference ? usage("BAD_OPTION", e.message) : null; }
  })();
  // steps whose contract is already there cost nothing (a resumed run, or shared units someone deployed before)
  const creations = plan.steps.filter((s) => s.kind === "CREATE2" || s.id.startsWith("G11."));
  const codes = await rpc.batch(creations.map((s) => ["eth_getCode", [s.address, "latest"]]));
  const done = new Set(creations.filter((_, i) => codes[i] !== "0x").map((s) => s.id));
  const journalOnDisk = o.out && existsSync(join(o.out, "journal.json")) ? JSON.parse(readFileSync(join(o.out, "journal.json"), "utf8")) : null;
  for (const [id, s] of Object.entries(journalOnDisk?.steps ?? {})) if (s.state === "done") done.add(id);
  const estimate = estimatePlan({ plan, reference, like, feeSchedule: o.feeSchedule, done });
  const need = BigInt(estimate.total) * fees.start.expected;
  const needAtCeiling = BigInt(estimate.total) * fees.start.ceiling;
  const facts = { chainId: o.chainId, realmSalt: o.realmSalt, owner: account.address, factory: factory.address, feeSchedule: o.feeSchedule, planHash: planDoc.planHash };
  const summary = {
    rpc: shownRpc(o.rpc), loopback: o.loopback, client, ...facts, factoryKind: factory.kind, factorySelection: factory.selection, factoryRuntimeCodehash: factory.runtimeCodehash,
    ledger: plan.addresses.ledgerProxy, realmId: plan.realm.realmId, artifacts: plan.local.artifacts.dir, artifactsMode: plan.local.artifacts.mode,
    hardfork: o.hardfork, gasModelSchedule, txGasCap: o.txGasCap, txGasCapSource: o.txGasCapSource, txGasCeiling: o.txGasCeiling, blockGasLimit: Number(blockGasLimit), atBlock: fees.first.number,
    fee: feeFacts(fees.start), balanceWei: balance.toString(), nonce: nonceLatest,
    estimate: { steps: estimate.rows.length, remaining: estimate.rows.filter((r) => r.basis !== "done").length, gas: estimate.total, costWei: need.toString(), costAtMaxFeeWei: needAtCeiling.toString(), reference: estimate.reference, weak: estimate.weak },
  };
  log(`efs-deploy: chain ${o.chainId}${o.known ? ` (${o.known.name})` : ""} at ${summary.rpc}${client ? ` (${client})` : ""}, block ${fees.first.number}, block gas limit ${n(blockGasLimit)}${o.txGasCap ? `, tx gas cap ${n(o.txGasCap)} (${o.txGasCapSource}${o.txGasCeiling ? `; ceiling ${n(o.txGasCeiling)}` : ""})` : ", no tx gas cap"}`);
  log(`efs-deploy: factory ${factory.kind} ${factory.address} (${factory.selection}), runtime code hash ${factory.runtimeCodehash} = pinned`);
  log(`efs-deploy: owner and signer ${account.address}, balance ${eth(balance)}, nonce ${nonceLatest}`);
  log(`efs-deploy: plan ${planDoc.planHash} from ${plan.local.artifacts.dir} (${plan.local.artifacts.mode}): ${plan.steps.length} steps, ledger ${plan.addresses.ledgerProxy}, realm ${plan.realm.realmId}`);
  log(`efs-deploy: fee ${feeLine(fees.start)}; fee schedule ${o.feeSchedule}${gasModelSchedule !== o.feeSchedule ? ` (priced like ${gasModelSchedule})` : ""}`);
  log(`efs-deploy: estimate ${n(estimate.total)} gas for ${summary.estimate.remaining} of ${estimate.rows.length} steps = ${eth(need)} at ${gwei(fees.start.expected)} a gas (${eth(needAtCeiling)} at ${gwei(fees.start.ceiling)}, the most a transaction offers)${estimate.weak.length ? `; weak: ${estimate.weak.join("; ")}` : ""}`);
  const feeNote = fees.start.mode !== "fixed-base-fee" ? null : o.known?.feeNote ?? "a fixed base fee is a constant of the chain that can change at an upgrade: this total moves with it";
  if (feeNote) log(`efs-deploy: ${feeNote}`);
  if (balance < need) {
    const shortfall = need - balance;
    const message = `the signer ${account.address} holds ${eth(balance)} (${balance} wei); the plan needs about ${n(estimate.total)} gas × ${fees.start.expected} wei (${gwei(fees.start.expected)}) = ${eth(need)} (${need} wei). Short by ${eth(shortfall)} (${shortfall} wei).`;
    if (!o.dryRun) fail("FUNDS", `${message} Nothing was sent.`, EXIT.FAILURE, { balanceWei: balance.toString(), needWei: need.toString(), shortfallWei: shortfall.toString(), gas: estimate.total, feePerGasWei: fees.start.expected.toString() });
    log(`efs-deploy: NOT ENOUGH FUNDS: ${message}`);
    summary.shortfallWei = shortfall.toString();
  }

  if (o.dryRun) {
    const table = estimate.rows.map((r) => ({ ...r, costWei: (BigInt(r.gas) * fees.start.expected).toString() }));
    if (o.out) {
      mkdirSync(o.out, { recursive: true });
      writeFileSync(join(o.out, "plan.json"), toJSON(planDoc));
      writeFileSync(join(o.out, "dry-run.json"), toJSON({ ...summary, steps: table }));
    }
    for (const s of plan.steps) {
      const r = table.find((x) => x.id === s.id);
      log(`  ${s.id.padEnd(11)} ${s.kind.padEnd(8)} ${(s.label ?? s.contract).slice(0, 44).padEnd(44)} ${s.address ?? s.to ?? ""} ${r ? `${n(r.gas).padStart(11)} gas (${r.basis})` : ""}`);
    }
    log("efs-deploy: dry run: nothing was sent");
    return { ok: true, command: "dry-run", ...summary, steps: table, out: o.out, sent: 0, wallMs: Date.now() - started };
  }

  // 5. the journal, then the steps
  const journal = openJournal({ out: o.out, resume: !!o.resume, facts, fee: { ...feeFacts(fees.start), feePerGasWei: fees.start.expected.toString(), feePerGas: gwei(fees.start.expected), line: feeLine(fees.start), ...(feeNote ? { note: feeNote } : {}) }, log });
  const kill = (step, at) => { if (o.testKill && o.testKill.step === step.id && o.testKill.at === at) process.kill(process.pid, "SIGKILL"); };
  let sent = 0;
  try {
    writeFileSync(join(o.out, "plan.json"), toJSON(planDoc));
    await settle({ journal, rpc, pub, o, account, log });
    // the journal's own pending transactions are settled; anything still pending from this signer is someone else's
    const [nonceMined, noncePending] = (await rpc.batch([["eth_getTransactionCount", [account.address, "latest"]], ["eth_getTransactionCount", [account.address, "pending"]]])).map(Number);
    if (noncePending > nonceMined) fail("PENDING", `the signer has ${noncePending - nonceMined} transaction(s) pending on this node that this journal did not send (nonce ${nonceMined} mined, ${noncePending} pending). Wait for them, then run again with --resume.`, EXIT.CONFLICT);
    let nextNonce = nonceMined;

    const send = async (step, { to, data, publication }) => {
      const entry = journal.stepOf(step);
      kill(step, "before-send");
      const { block, fee } = await fees.now();
      const cap = capOf(block.gasLimit);
      const call = { from: account.address, to, data };
      let estimated;
      try { estimated = BigInt(await rpc.call("eth_estimateGas", [call])); } catch (e) {
        if (e.transport) throw e;
        const why = await diagnose(rpc, call);
        entry.state = "failed";
        entry.failure = { at: "eth_estimateGas", error: e.rpc?.message ?? e.message, ...why };
        journal.save();
        fail("ESTIMATE", `step ${step.id} (${entry.what}) was not sent: the node cannot estimate it: ${e.rpc?.message ?? e.message}. The same call: ${why.call}.${Array.isArray(why.haltedAt) && why.haltedAt.length ? ` The trace stops on ${why.haltedAt.map((h) => `${h.op} (depth ${h.depth}, pc ${h.pc})`).join(", ")}.` : ""}`, EXIT.FAILURE, { step: step.id, ...entry.failure });
      }
      if (estimated > cap) {
        entry.state = "failed";
        entry.failure = { at: "gas cap", estimated: estimated.toString(), cap: cap.toString() };
        journal.save();
        fail("GAS_CAP", `step ${step.id} (${entry.what}) was not sent: it needs an estimated ${n(estimated)} gas, and one transaction may carry ${n(cap)} (${o.txGasCap !== null && BigInt(o.txGasCap) === cap ? `the cap, ${o.txGasCapSource}` : "the block gas limit"}; block gas limit ${n(block.gasLimit)}). It cannot fit one transaction.`, EXIT.FAILURE, { step: step.id, estimated: estimated.toString(), cap: cap.toString(), txGasCap: o.txGasCap, blockGasLimit: block.gasLimit.toString() });
      }
      const margined = (estimated * BigInt(Math.round(o.gasMargin * 1000))) / 1000n;
      const gas = margined > cap ? cap : margined;
      const have = BigInt(await rpc.call("eth_getBalance", [account.address, "latest"]));
      if (have < gas * fee.ceiling) {
        fail("FUNDS", `step ${step.id} (${entry.what}) was not sent: a transaction of ${n(gas)} gas offering ${fee.ceiling} wei a gas needs ${eth(gas * fee.ceiling)}; the signer holds ${eth(have)}. Short by ${eth(gas * fee.ceiling - have)} (${gas * fee.ceiling - have} wei). Fund ${account.address} and run again with --resume.`, EXIT.FAILURE, { step: step.id, balanceWei: have.toString(), needWei: (gas * fee.ceiling).toString(), shortfallWei: (gas * fee.ceiling - have).toString() });
      }
      const nonce = Math.max(nextNonce, Number(await rpc.call("eth_getTransactionCount", [account.address, "latest"])));
      const raw = await account.signTransaction({ chainId: o.chainId, to, data, value: 0n, gas, nonce, ...fee.tx });
      const hash = keccak256(raw);
      // on record before it leaves: a run that dies after this line still knows the hash
      const tx = { hash, nonce, to, gasLimit: gas.toString(), gasEstimate: estimated.toString(), ...feeFacts(fee), publication, sentAt: new Date().toISOString(), state: "pending" };
      entry.transactions.push(tx);
      entry.state = "pending";
      delete entry.failure;
      journal.save();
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
      const r = await waitReceipt({ rpc, pub, hash, step: step.id, sender: account.address, timeoutMs: o.receiptTimeoutMs, pollMs: o.pollMs, pool: false });
      mined(tx, r);
      journal.save();
      log(`efs-deploy: ${step.id.padEnd(11)} ${entry.what.slice(0, 40).padEnd(40)} ${tx.status === "success" ? "ok " : "REVERTED"} ${n(tx.gasUsed).padStart(11)} gas (limit ${n(gas)}) block ${tx.blockNumber} ${hash}`);
      if (tx.status !== "success") {
        entry.state = "failed";
        journal.save();
        const why = await diagnose(rpc, call);
        fail("REVERTED", `step ${step.id} (${entry.what}) was mined and reverted (${hash}, block ${tx.blockNumber}, ${n(tx.gasUsed)} of ${n(gas)} gas). The same call now: ${why.call}.`, EXIT.FAILURE, { step: step.id, hash, gasUsed: tx.gasUsed, gasLimit: gas.toString(), ...why });
      }
      return { ...r, transactionHash: hash };
    };

    await runPlanSteps({
      plan, pub, sender: account.address, send,
      onStep: (step, { sent: didSend, why }) => {
        const entry = journal.stepOf(step);
        entry.state = "done";
        if (!didSend) {
          entry.recognised = why;
          if (!entry.transactions.some((t) => t.status === "success")) log(`efs-deploy: ${step.id.padEnd(11)} ${entry.what.slice(0, 40).padEnd(40)} not sent: ${why}`);
        }
        journal.save();
        kill(step, "after-step");
      },
    });
  } catch (e) {
    const down = unreachable(e);
    journal.end(e instanceof FixtureError ? e.code : down ? "NODE_UNREACHABLE" : "FAILURE");
    try { writeGasTable({ o, journal: journal.j, plan, summary }); } catch { /* the failure below is the one to report */ }
    if (e instanceof FixtureError) throw e;
    if (down) fail("NODE_UNREACHABLE", `the node stopped answering (${down.cause?.code ?? down.message}). Everything sent so far is in ${journal.path}; run again with --resume.`);
    fail("FAILURE", `${e.shortMessage ?? e.message}\nEverything sent so far is in ${journal.path}; after fixing the cause, run again with --resume.`, EXIT.FAILURE, { stack: e.stack });
  }

  // 6. the manifest, read back from the chain; 7. verify: the fixture's checks, reads only
  const paths = { manifest: join(o.out, "efs-deployment.json"), expected: join(o.out, "expected.json"), journal: journal.path, plan: join(o.out, "plan.json"), verify: join(o.out, "verify.json") };
  let verified = { skipped: true };
  let outcome = "FAILURE";
  try {
    const flat = journalRows(journal.j, plan);
    const accounts = await rpc.call("eth_accounts").catch((e) => { if (e.transport) throw e; return []; });
    const signer = { signerCapable: accounts.length > 0, accounts: accounts.length, signing: "local (eth_sendRawTransaction)", unsignedSend: "not probed" };
    const head = await rpc.call("eth_getBlockByNumber", ["latest", false]);
    const chain = {
      hardfork: o.hardfork, feeSchedule: o.feeSchedule, gasModelSchedule, txGasCap: o.txGasCap, txGasCapEnforced: o.txGasCap !== null,
      txGasCapRule: o.txGasCap === null ? null : `${o.txGasCapSource}; the deployer signed nothing above it and did not probe the chain${o.known ? ` (${o.known.name} refuses a transaction above ${n(o.known.txGasLimit)} gas)` : ""}`,
      blockGasLimit: Number(head.gasLimit), atBlock: Number(head.number), snapshot: "taken when the deployment finished; read live values from the chain",
      // what the chain reported when this run started; a fixed base fee changes only by an upgrade of the chain
      ...(o.fixedBaseFee ? { baseFee: { fixed: fees.start.baseFee.toString() } } : {}),
    };
    const deployment = await deploymentDocument({ plan, planHash: planDoc.planHash, pub, url: o.loopback ? o.rpc : new URL(o.rpc).origin, factoryMethod: "preexisting", journal: flat, account, signer, chain });
    // the fields that describe the fixture itself are replaced: the factory found here, the one actor, the grade
    deployment.factory = { address: factory.address, method: "preexisting", kind: factory.kind, selection: factory.selection, runtimeCodehash: factory.runtimeCodehash };
    deployment.actors = { owner: account.address, fixturePrincipal: account.address, fixturePrincipalId: plan.seed.principalId, declarationKey: account.address, deployer: account.address };
    deployment.evidenceGrade = o.loopback ? "local-rehearsal" : "network-deployment";
    if (deployment.activation.blockNumber === null) {
      // the activation was on the chain before this journal began: the ledger itself says when
      const d = await pub.readContract({ address: plan.addresses.ledgerReads, abi: plan.local.abis.LedgerReads, functionName: "describe", args: [plan.addresses.ledgerProxy] });
      deployment.activation.blockNumber = Number(d.revisionBlock);
    }
    const expected = expectedDocument(plan, deployment);
    const schemaErrors = validate(JSON.parse(toJSON(deployment)), "efs-deployment-1.schema.json");
    if (schemaErrors.length) fail("MANIFEST", `the deployment manifest does not validate against schemas/efs-deployment-1.schema.json: ${schemaErrors.join("; ")}`);
    writeFileSync(paths.manifest, toJSON(deployment));
    writeFileSync(paths.expected, toJSON(expected));
    if (o.verify !== false) {
      const t0 = Date.now();
      const v = await verifyChain({
        name: `chain ${o.chainId}`, url: o.rpc, chainId: o.chainId, realmSalt: o.realmSalt, artifacts: o.artifacts, planOptions, docDir: o.out,
        signerCapable: signer.signerCapable, rules: { hardfork: o.hardfork, feeSchedule: o.feeSchedule, txGasCap: o.txGasCap, txGasCapEnforced: o.txGasCap !== null },
        probeTxGasCap: false, strictBlockGasLimit: o.loopback, gasModelSchedule, planFile: paths.plan,
        rpcOptions: { allow: new Set(READ_METHODS), timeoutMs: rpcOptions.timeoutMs }, label: "efs-deploy verify", log,
      });
      verified = { skipped: false, ok: v.ok, checks: v.checks, failures: v.failures, ms: Date.now() - t0, coldPin: v.coldPin };
      writeFileSync(paths.verify, toJSON({ ...v, rpcUrl: shownRpc(o.rpc) }));
    }
    outcome = verified.skipped ? "deployed" : verified.ok ? "verified" : "VERIFY_FAILED";
  } catch (e) {
    outcome = e instanceof FixtureError ? e.code : unreachable(e) ? "NODE_UNREACHABLE" : "FAILURE";
    if (!(e instanceof FixtureError) && unreachable(e)) fail("NODE_UNREACHABLE", `every step is on the chain, but the node stopped answering before the manifest and the verify checks were done (${unreachable(e).cause?.code ?? unreachable(e).message}). Run again with --resume: nothing will be sent, and they will be written.`);
    throw e;
  } finally {
    journal.end(outcome);
  }
  const gas = writeGasTable({ o, journal: journal.j, plan, summary });
  log(`efs-deploy: ${gas.totals.transactions} transactions, ${n(gas.totals.gasUsed)} gas, ${eth(gas.totals.costAtFeeWei)} at ${journal.j.fee.feePerGas} a gas (paid ${eth(gas.totals.paidWei)}); largest ${gas.totals.largest?.id ?? "-"} ${gas.totals.largest ? n(gas.totals.largest.gasUsed) : ""}; ${(gas.wallMs / 1000).toFixed(1)} s over ${gas.runs} run(s)`);
  log(`efs-deploy: manifest ${paths.manifest}; gas table ${gas.paths.markdown}`);
  const result = {
    ok: verified.skipped || verified.ok, command: "deploy", ...summary, sent, resumed: !!o.resume,
    out: o.out, ...paths, gasTable: gas.paths.json, gasTableMarkdown: gas.paths.markdown, totals: gas.totals, wallMs: gas.wallMs, thisRunMs: Date.now() - started, runs: gas.runs,
    addresses: plan.addresses, root: plan.seed.root, verified,
  };
  if (!result.ok) fail("VERIFY_FAILED", `the deployment is on the chain, but ${verified.failures.length} of ${verified.checks} verify checks failed:\n  ${verified.failures.join("\n  ")}`, EXIT.MISMATCH, result);
  return result;
}

const feeFacts = (fee) => (fee.mode === "legacy"
  ? { feeMode: fee.mode, gasPrice: fee.gasPrice.toString() }
  : { feeMode: fee.mode, baseFeePerGas: fee.baseFee.toString(), maxFeePerGas: fee.tx.maxFeePerGas.toString(), maxPriorityFeePerGas: fee.tx.maxPriorityFeePerGas.toString(), ...(fee.multiplier ? { multiplier: fee.multiplier } : {}), ...(fee.stated ? { statedBaseFeePerGas: fee.stated.toString() } : {}) });
const feeLine = (fee) => (fee.mode === "legacy" ? `legacy gasPrice ${fee.gasPrice} wei (${gwei(fee.gasPrice)})`
  : fee.mode === "fixed-base-fee" ? `fixed base fee ${fee.baseFee} wei (${gwei(fee.baseFee)}) as the chain reports it${fee.stated !== null ? `, ${gwei(fee.stated)} stated` : ""}; maxFeePerGas ${gwei(fee.tx.maxFeePerGas)} (the larger), tip 0`
  : `EIP-1559: base fee ${fee.baseFee} wei (${gwei(fee.baseFee)}) × ${fee.multiplier} + tip ${fee.tip} = maxFeePerGas ${fee.tx.maxFeePerGas}`);

function mined(tx, r) {
  tx.state = "mined";
  tx.status = Number(r.status) === 1 ? "success" : "reverted";
  tx.gasUsed = Number(r.gasUsed);
  tx.effectiveGasPrice = r.effectiveGasPrice === undefined || r.effectiveGasPrice === null ? null : BigInt(r.effectiveGasPrice).toString();
  tx.blockNumber = Number(r.blockNumber);
  tx.blockHash = r.blockHash;
}

/** A resumed run starts by asking the chain about every transaction the journal still calls pending. A receipt
 *  completes it. A transaction the node still holds is waited for. One the node does not know is marked dropped when
 *  its nonce is still free (the step is then sent again, with that same nonce, so at most one of the two can ever be
 *  mined) and replaced when the nonce was used by something else. What the step needs is decided afterwards by the
 *  chain's state, not by this bookkeeping. */
async function settle({ journal, rpc, pub, o, account, log }) {
  for (const [id, entry] of Object.entries(journal.j.steps)) {
    for (const tx of entry.transactions) {
      if (tx.state !== "pending") continue;
      let r = await rpc.call("eth_getTransactionReceipt", [tx.hash]);
      if (!r) {
        const known = await rpc.call("eth_getTransactionByHash", [tx.hash]);
        if (known) {
          log(`efs-deploy: ${id}: ${tx.hash} from the earlier run is still pending on the node; waiting for it`);
          r = await waitReceipt({ rpc, pub, hash: tx.hash, step: id, sender: account.address, timeoutMs: o.receiptTimeoutMs, pollMs: o.pollMs });
        } else {
          const latest = Number(await rpc.call("eth_getTransactionCount", [account.address, "latest"]));
          tx.state = latest > tx.nonce ? "replaced" : "dropped";
          log(`efs-deploy: ${id}: ${tx.hash} from the earlier run is unknown to the node (${tx.state}: its nonce ${tx.nonce} is ${latest > tx.nonce ? "used" : "free"})`);
        }
      }
      if (r) {
        mined(tx, r);
        log(`efs-deploy: ${id}: ${tx.hash} from the earlier run was mined in block ${tx.blockNumber} (${tx.status}, ${n(tx.gasUsed)} gas)`);
      }
      journal.save();
    }
  }
}

/** The journal as the fixture's flat list (one row per step: its successful transaction), for deploymentDocument. */
function journalRows(j, plan) {
  const rows = [];
  for (const step of plan.steps) {
    const tx = j.steps[step.id]?.transactions.find((t) => t.status === "success");
    if (tx) rows.push({ id: step.id, label: step.label ?? step.contract, txHash: tx.hash, blockNumber: tx.blockNumber, blockHash: tx.blockHash, gasUsed: tx.gasUsed, publication: tx.publication });
  }
  return rows;
}

/** gas-table.json and gas-table.md: per step, the transactions that were mined (a reverted one counts: it was paid
 *  for), the gas they used, what that costs at the chain's fee as read when the first run started, and what was paid. */
function writeGasTable({ o, journal: j, plan, summary }) {
  const feePerGas = BigInt(j.fee.feePerGasWei);
  const steps = [];
  let largest = null;
  for (const step of plan.steps) {
    if (step.kind === "FACTORY") continue;
    const entry = j.steps[step.id];
    const txs = (entry?.transactions ?? []).filter((t) => t.state === "mined");
    const gasUsed = txs.reduce((x, t) => x + t.gasUsed, 0);
    const paid = txs.reduce((x, t) => x + BigInt(t.gasUsed) * BigInt(t.effectiveGasPrice ?? feePerGas), 0n);
    for (const t of txs) if (!largest || t.gasUsed > largest.gasUsed) largest = { id: step.id, what: entry.what, gasUsed: t.gasUsed, gasLimit: Number(t.gasLimit), hash: t.hash };
    steps.push({
      id: step.id, what: step.label ?? step.contract, kind: step.kind, state: entry?.state ?? "not reached", transactions: txs.length,
      gasUsed: txs.length ? gasUsed : null, costAtFeeWei: txs.length ? (BigInt(gasUsed) * feePerGas).toString() : null, paidWei: txs.length ? paid.toString() : null,
      note: entry?.state === "done" && !txs.length ? `not sent: ${entry.recognised ?? "already on the chain"}` : entry?.state === "failed" ? `failed${entry.failure ? ` at ${entry.failure.at}` : ""}` : txs.some((t) => t.status === "reverted") ? "includes a reverted transaction" : undefined,
    });
  }
  const totalGas = steps.reduce((x, s) => x + (s.gasUsed ?? 0), 0);
  const totals = {
    steps: steps.length, done: steps.filter((s) => s.state === "done").length, transactions: steps.reduce((x, s) => x + s.transactions, 0), gasUsed: totalGas,
    costAtFeeWei: (BigInt(totalGas) * feePerGas).toString(), paidWei: steps.reduce((x, s) => x + BigInt(s.paidWei ?? 0), 0n).toString(), largest,
  };
  const wallMs = j.runs.reduce((x, r) => x + (r.wallMs ?? 0), 0);
  const doc = {
    schema: GAS_TABLE_SCHEMA, chainId: j.chainId, planHash: j.planHash, factory: j.factory, owner: j.owner,
    chain: { feeSchedule: o.feeSchedule, hardfork: o.hardfork, txGasCap: o.txGasCap, blockGasLimit: summary.blockGasLimit },
    fee: { ...j.fee, note: "costAtFeeWei = gasUsed × feePerGasWei, the fee read when the first run started (base fee + tip, the fixed base fee, or the gas price); paidWei = gasUsed × each receipt's effectiveGasPrice" },
    runs: j.runs.length, wallMs, totals, steps,
  };
  const row = (c) => `| ${c.join(" | ")} |`;
  const md = [
    `# Deployment gas: chain ${j.chainId}`,
    "",
    `Plan \`${j.planHash}\`, factory \`${j.factory}\`, fee schedule ${o.feeSchedule}, hardfork ${o.hardfork}. Fee: ${j.fee.line}.`,
    `Cost is gas used × ${feePerGas} wei (at ${j.fee.feePerGas} a gas), in units of 10^18 wei. Paid is what the receipts say was charged.`,
    ...(j.fee.note ? [`Note: ${j.fee.note}.`] : []),
    "",
    row(["Step", "What", "Txs", "Gas used", `Cost at ${j.fee.feePerGas}`, "Paid", "Note"]),
    row(["---", "---", "---:", "---:", "---:", "---:", "---"]),
    ...steps.map((s) => row([s.id, s.what, s.transactions, s.gasUsed === null ? "-" : n(s.gasUsed), s.costAtFeeWei === null ? "-" : eth(s.costAtFeeWei), s.paidWei === null ? "-" : eth(s.paidWei), s.note ?? ""])),
    row(["**Total**", `${totals.done} of ${totals.steps} steps done`, totals.transactions, n(totals.gasUsed), eth(totals.costAtFeeWei), eth(totals.paidWei), ""]),
    "",
    `Largest transaction: ${largest ? `${largest.id} (${largest.what}), ${n(largest.gasUsed)} gas used of a ${n(largest.gasLimit)} limit` : "none"}.`,
    `Wall time: ${(wallMs / 1000).toFixed(1)} s over ${j.runs.length} run(s).`,
    "",
  ].join("\n");
  const paths = { json: join(o.out, "gas-table.json"), markdown: join(o.out, "gas-table.md") };
  writeFileSync(paths.json, toJSON(doc));
  writeFileSync(paths.markdown, md);
  return { totals, wallMs, runs: j.runs.length, paths };
}

// ---- CLI -----------------------------------------------------------------------------------------------------------

const VALUES = ["rpc", "chain-id", "realm-salt", "owner", "key-file", "factory", "fee-schedule", "hardfork", "tx-gas-cap", "tx-gas-ceiling", "gas-margin", "fee-multiplier", "priority-fee", "receipt-timeout", "poll-ms", "gas-reference", "artifacts", "out"];
const FLAGS = ["resume", "dry-run", "no-verify", "json", LIVE_FLAG];
/** A flag that may be followed by a value. */
const OPTIONAL = ["fixed-base-fee"];
const USAGE = `usage: EFS_DEPLOY_KEY=0x… node tools/efs-deploy.mjs --rpc URL --chain-id N --owner 0x… --realm-salt 0x… --out DIR [options]
  --key-file PATH            the signing key, in a file only its owner can read (else the EFS_DEPLOY_KEY variable)
  --factory auto|arachnid|safe|0x…     default auto: Arachnid's proxy when it is on the chain, else Safe's.
                             On Humanode (chains 14853 and 5234) auto is the Safe factory: mainnet has no Arachnid
                             proxy and cannot get one (its presigned transaction offers 100 gwei against a 715,000
                             gwei base fee), and a Testnet 5 rehearsal must predict mainnet's addresses.
  --fee-schedule prague|amsterdam|shanghai   default prague        --hardfork NAME   default: the fee schedule's name
  --tx-gas-cap N             never sign a transaction with a gas limit above N; the tool holds this itself and never
                             trusts the node to refuse (default: none; 30,000,000 with --fee-schedule shanghai)
  --tx-gas-ceiling N         a sanity check: --tx-gas-cap may not be above it. Humanode refuses a transaction above
                             52,000,000 gas; on its two chains the ceiling is 48,000,000 unless this raises it
  --gas-margin 1.2           gas limit = eth_estimateGas × margin, or the cap when that is lower and the bare estimate
                             fits; a step whose estimate is above the cap or the block gas limit is not sent
  --fee-multiplier 2         maxFeePerGas = base fee × multiplier + tip      --priority-fee WEI
  --fixed-base-fee [WEI]     the base fee is a constant of the chain, changed only by an upgrade: the chain's current
                             base fee is read and offered with no tip (the larger of it and WEI, when WEI is given).
                             Humanode's has been 10,000, 4,300,000 and, since late October 2026, 715,000 gwei, so a
                             total cost can move by a large factor at any runtime upgrade.
  --receipt-timeout 180      seconds to wait for one receipt              --poll-ms 1000
  --gas-reference FILE       per-step gas of an earlier run, for the estimate (default gas/report.json)
  --artifacts DIR            default $EFS_ARTIFACTS_DIR, else out/ of this checkout
  --resume                   continue the journal in --out               --dry-run   read the chain, send nothing
  --no-verify                skip the verify checks                      --json      one JSON object on stdout
  --${LIVE_FLAG}   required to send to an RPC that is not loopback
  exit: 0 ok, 1 a verify check failed or a mismatch, 2 usage, 3 conflict, 5 any other failure`;

function parseCli(argv) {
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) throw new FixtureError("USAGE", USAGE, EXIT.USAGE);
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") continue; // pnpm run passes it through
    const k = a.startsWith("--") ? a.slice(2) : null;
    if (k && FLAGS.includes(k)) { o[k] = true; continue; }
    if (k && OPTIONAL.includes(k)) { o[k] = argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true; continue; }
    if (!k || !VALUES.includes(k)) throw new FixtureError("USAGE", `unknown option ${JSON.stringify(a)}${/key/i.test(a) ? " (the signing key is never given on the command line: use EFS_DEPLOY_KEY or --key-file)" : ""}\n${USAGE}`, EXIT.USAGE);
    if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) throw new FixtureError("USAGE", `${a} needs a value`, EXIT.USAGE);
    o[k] = argv[++i];
  }
  return o;
}

async function main() {
  const json = process.argv.includes("--json");
  const log = json ? (...a) => console.error(...a) : (...a) => console.log(...a);
  const print = (obj) => process.stdout.write(`${JSON.stringify(obj, (_, v) => (typeof v === "bigint" ? v.toString() : v))}\n`);
  try {
    const o = parseCli(process.argv.slice(2));
    // the tests' only hook: EFS_DEPLOY_TEST_KILL=<step id>:<before-send|after-send|after-step> ends this process with SIGKILL there
    const [killStep, killAt] = (process.env.EFS_DEPLOY_TEST_KILL ?? "").split(":");
    const result = await deploy({
      rpc: o.rpc, chainId: o["chain-id"], realmSalt: o["realm-salt"], owner: o.owner, keyFile: o["key-file"], factory: o.factory, feeSchedule: o["fee-schedule"], hardfork: o.hardfork,
      txGasCap: o["tx-gas-cap"], txGasCeiling: o["tx-gas-ceiling"], gasMargin: o["gas-margin"], feeMultiplier: o["fee-multiplier"], priorityFee: o["priority-fee"], fixedBaseFee: o["fixed-base-fee"],
      receiptTimeout: o["receipt-timeout"], pollMs: o["poll-ms"], gasReference: o["gas-reference"], artifacts: o.artifacts, out: o.out, resume: o.resume, dryRun: o["dry-run"],
      verify: !o["no-verify"], live: o[LIVE_FLAG], testKill: killStep && killAt ? { step: killStep, at: killAt } : null, log,
    });
    if (json) print(result);
    process.exitCode = EXIT.OK;
  } catch (e) {
    const fe = e instanceof FixtureError ? e : new FixtureError("FAILURE", e.stack ?? e.message, EXIT.FAILURE);
    if (json) print({ ok: false, command: "deploy", error: { code: fe.code, message: fe.message, exitCode: fe.exitCode, details: fe.details } });
    else console.error(fe.code === "USAGE" ? fe.message : `efs-deploy: ${fe.code}: ${fe.message}`);
    process.exitCode = fe.exitCode;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
