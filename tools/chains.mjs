// SPDX-License-Identifier: MIT
// The chain profiles (chains/*.json, schema chains/efs-chain-1.schema.json; docs/design/compat-targets.md sections 3
// and 7): which build target and fee schedule a chain runs, and the facts a tool needs about it. They replace the
// tables the tools kept before (efs-deploy's NETWORK_CHAINS and CHAIN_RULES, the poll deploy tool's NETWORKS): a chain
// is known to the tools when, and only when, it has a file here. Chain names and chain ids live in these files and
// nowhere in src/ or compat/.
//
// `deployable` is the reviewed gate: tools/efs-deploy.mjs sends to a network only on a profile of this directory that
// says true (and whose factory is present), and refuses every other before anything is fetched. `realNetwork` is a
// label for people and never unlocks anything; one tool narrows by it (integrations/poll/deploy.mjs lists only real
// networks). `samplePack` is a name only, read by no contracts tool (the PM's ruling of 2026-12-09). `finality` is the
// rule for when a mined step is done; every profile states one and a profile without one is refused here.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { FACTORIES, GAS_SCHEDULES, validate } from "./deploy-plan.mjs";
import { PAIRS, TARGETS, pairKey, root } from "./targets.mjs";

export const CHAINS_DIR = join(root, "chains");
export const CHAIN_SCHEMA = "chains/efs-chain-1.schema.json";
/** The fee models the tools implement (a new kind is code, not a file: docs/design/compat-targets.md section 2). */
export const FEE_MODELS = ["eip1559", "fixedBaseFee"];
/** The rules for when a mined deployment step is done (`finality.rule`; docs/design/node-guard.md). `final`: the
 *  node's `finalized` block is at or past the receipt's block. `depth`: the head is `blocks` past it (0: the chain
 *  does not reorganise). `undecided`: no rule yet, and tools/efs-deploy.mjs refuses every run there that would send.
 *  Under each rule the receipt, read again, must name the same block hash. */
export const FINALITY_RULES = ["final", "depth", "undecided"];
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-f]{64}$/;

/** Every value at a dotted path of `doc` that is null, as its path ("txGasCap.cap"). */
function nullPaths(x, at = "") {
  if (x === null) return [at];
  if (typeof x !== "object" || Array.isArray(x)) return [];
  return Object.entries(x).flatMap(([k, v]) => (k === "notes" && at === "" ? [] : nullPaths(v, at ? `${at}.${k}` : k)));
}

/** The problems with one chain profile (an empty list when it is sound): the schema subset, then what the subset
 *  cannot state. `file` is the file's name, which must be `<shortName>.json`. */
export function chainProblems(doc, file = null) {
  const errs = validate(doc, CHAIN_SCHEMA);
  // the schemas/ subset (tools/deploy-plan.mjs validate) does not enforce `additionalProperties: false`: checked here,
  // so a provider limit or any other field the schema does not name is refused
  const schema = JSON.parse(readFileSync(join(root, CHAIN_SCHEMA), "utf8"));
  const closed = (v, s, at) => {
    if (!s || v === null || typeof v !== "object" || Array.isArray(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (s.properties?.[k]) closed(x, s.properties[k], at ? `${at}.${k}` : k);
      else if (s.additionalProperties === false) errs.push(`${at ? `${at}.` : ""}${k}: not a field of ${CHAIN_SCHEMA}`);
    }
  };
  closed(doc, schema, "");
  // the rule for when a mined step is done is written in every profile, never taken from a missing field
  if (doc !== null && typeof doc === "object" && !("finality" in doc)) errs.push(`finality: the profile states no rule for when a mined step is done. Every profile states one (${FINALITY_RULES.join(", ")}), with its reason in notes.finality`);
  if (errs.length) return errs;
  const out = [];
  if (file !== null && basename(file) !== `${doc.shortName}.json`) out.push(`${file}: shortName ${doc.shortName} is not the file's name`);
  if (!Number.isSafeInteger(doc.chainId) || doc.chainId < 1) out.push(`chainId ${doc.chainId}: a positive integer`);
  const pair = pairKey(doc.target, doc.schedule);
  if (!TARGETS[doc.target]) out.push(`target ${doc.target}: not in compat/targets.json`);
  if (!PAIRS[pair]) out.push(`target ${doc.target} with schedule ${doc.schedule}: the pair ${pair} is not one tools/targets.mjs measures (${Object.keys(PAIRS).join(", ")})`);
  if (!GAS_SCHEDULES[doc.schedule]) out.push(`schedule ${doc.schedule}: not in tools/deploy-plan.mjs GAS_SCHEDULES`);
  if (!FEE_MODELS.includes(doc.feeModel.kind)) out.push(`feeModel.kind ${doc.feeModel.kind}: the tools implement ${FEE_MODELS.join(", ")}`);
  if (doc.feeModel.kind === "fixedBaseFee" && !("baseFeeWei" in doc.feeModel)) out.push("feeModel.baseFeeWei: a fixed base fee names its value (or null with a note)");
  if (doc.feeModel.kind !== "fixedBaseFee" && "baseFeeWei" in doc.feeModel) out.push("feeModel.baseFeeWei: only a fixed base fee has one");
  if (typeof doc.feeModel.baseFeeWei === "string" && !/^(0|[1-9][0-9]*)$/.test(doc.feeModel.baseFeeWei)) out.push(`feeModel.baseFeeWei ${doc.feeModel.baseFeeWei}: a decimal string of wei`);
  // the cap: the protocol's is the schedule's own; a chain's own needs no protocol rule
  const scheduleCap = GAS_SCHEDULES[doc.schedule]?.txGasCap ?? null;
  if (doc.txGasCap.protocol) {
    if (scheduleCap === null) out.push(`txGasCap.protocol: the ${doc.schedule} schedule has no protocol cap`);
    else if (doc.txGasCap.cap !== scheduleCap) out.push(`txGasCap.cap ${doc.txGasCap.cap}: the ${doc.schedule} schedule's protocol cap is ${scheduleCap}`);
    for (const k of ["chainLimit", "toolCeiling"]) if (k in doc.txGasCap) out.push(`txGasCap.${k}: only a chain's own cap (protocol false) has one`);
  } else if (scheduleCap !== null) out.push(`txGasCap.protocol false on the ${doc.schedule} schedule, whose protocol cap is ${scheduleCap}`);
  const { cap, chainLimit = null, toolCeiling = null } = doc.txGasCap;
  for (const [k, v] of [["cap", cap], ["chainLimit", chainLimit], ["toolCeiling", toolCeiling]]) if (v !== null && !(Number.isSafeInteger(v) && v >= 21000)) out.push(`txGasCap.${k} ${v}: an amount of gas`);
  if (cap !== null && toolCeiling !== null && cap > toolCeiling) out.push(`txGasCap.cap ${cap} is above txGasCap.toolCeiling ${toolCeiling}`);
  if (toolCeiling !== null && chainLimit !== null && toolCeiling > chainLimit) out.push(`txGasCap.toolCeiling ${toolCeiling} is above txGasCap.chainLimit ${chainLimit}`);
  if (cap !== null && doc.blockGasLimit !== null && cap > doc.blockGasLimit) out.push(`txGasCap.cap ${cap} is above blockGasLimit ${doc.blockGasLimit}`);
  // the factory: one this release knows, at its own address
  const f = FACTORIES[doc.factory.name];
  if (!f) out.push(`factory.name ${doc.factory.name}: one of ${Object.keys(FACTORIES).join(", ")}`);
  else if (!ADDRESS.test(doc.factory.address) || doc.factory.address.toLowerCase() !== f.address.toLowerCase()) out.push(`factory.address ${doc.factory.address}: ${doc.factory.name} is at ${f.address}`);
  // when a mined step is done: one rule, exactly the fields that rule has, and the reason beside it
  const fin = doc.finality;
  const count = (v, min) => Number.isSafeInteger(v) && v >= min;
  const only = (...keys) => { for (const k of Object.keys(fin)) if (k !== "rule" && !keys.includes(k)) out.push(`finality.${k}: the ${fin.rule} rule has no such field`); };
  if (fin.rule === "final") {
    only("waitSeconds");
    if (!count(fin.waitSeconds, 1)) out.push(`finality.waitSeconds ${fin.waitSeconds}: the final rule names how long one wait may last, in whole seconds, at least 1`);
  } else if (fin.rule === "depth") {
    only("blocks", "waitSeconds");
    if (!count(fin.blocks, 0)) out.push(`finality.blocks ${fin.blocks}: the depth rule names its depth in blocks, 0 or more`);
    else if (fin.blocks === 0 && "waitSeconds" in fin) out.push("finality.waitSeconds: depth 0 waits for nothing");
    else if (fin.blocks > 0 && !count(fin.waitSeconds, 1)) out.push(`finality.waitSeconds ${fin.waitSeconds}: a depth above 0 names how long one wait may last, in whole seconds, at least 1`);
  } else only();
  if (typeof doc.notes.finality !== "string" || !doc.notes.finality.trim()) out.push("finality with no reason (notes.finality: why this rule, and where its figures come from)");
  // the deploy gate: a profile that may not be deployed to says why
  if (doc.deployable === false && !doc.notes.deployable) out.push("deployable false with no note (notes.deployable: why)");
  // modules
  const bio = doc.modules.biomapper;
  if (bio) {
    for (const k of ["log", "biomapper", "multicall3"]) if (bio[k] !== null && !ADDRESS.test(bio[k])) out.push(`modules.biomapper.${k} ${bio[k]}: an address`);
    if (bio.logRuntimeHash !== null && !HASH.test(bio.logRuntimeHash)) out.push(`modules.biomapper.logRuntimeHash ${bio.logRuntimeHash}: a 32-byte hash in lowercase hex`);
  }
  // a value that could not be sourced is null with a note, never a guess (samplePack null is a value: no pack)
  for (const p of nullPaths(doc)) {
    if (p === "samplePack") continue;
    const covered = Object.keys(doc.notes).some((n) => p === n || p.startsWith(`${n}.`));
    if (!covered) out.push(`${p} is null with no note (notes["${p}"])`);
  }
  const ABSENT = Symbol("absent");
  const at = (path) => path.split(".").reduce((o, k) => (o !== ABSENT && o !== null && typeof o === "object" && k in o ? o[k] : ABSENT), doc);
  for (const n of Object.keys(doc.notes)) if (at(n) === ABSENT) out.push(`notes["${n}"] names no field`);
  return out;
}

/** A chain profile, checked: by short name (`local`, `sepolia`, …, the file chains/<name>.json) or by a path to a
 *  file (absolute, or relative to the working directory, ending in .json). Refused with every problem named. */
export function loadChain(nameOrPath) {
  assert.ok(typeof nameOrPath === "string" && nameOrPath.length, "a chain: a name in chains/ or a path to a chain file");
  const path = nameOrPath.endsWith(".json") ? (isAbsolute(nameOrPath) ? nameOrPath : resolve(nameOrPath)) : join(CHAINS_DIR, `${nameOrPath}.json`);
  assert.ok(/^[A-Za-z0-9._/-]+$/.test(nameOrPath) || nameOrPath.endsWith(".json"), `chain ${JSON.stringify(nameOrPath)}: a name in chains/ or a path to a .json file`);
  assert.ok(existsSync(path), `chain ${JSON.stringify(nameOrPath)}: no chain file ${path} (known: ${chainNames().join(", ")})`);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  const problems = chainProblems(doc, path);
  assert.deepEqual(problems, [], `${path} is not a sound chain profile:\n  ${problems.join("\n  ")}`);
  return Object.freeze({ ...doc, pair: pairKey(doc.target, doc.schedule), file: path });
}
/** True when `file` (a profile's resolved path) is a file of this checkout's chains/ directory, not a copy elsewhere:
 *  off a rehearsal only such a profile, the reviewed one, may be used. */
export const isCommittedChain = (file) => {
  const rel = relative(realpathSync(CHAINS_DIR), realpathSync(file));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.includes(sep);
};
/** The short names of chains/*.json. */
export const chainNames = () => (existsSync(CHAINS_DIR) ? readdirSync(CHAINS_DIR).filter((f) => f.endsWith(".json") && !f.endsWith(".schema.json")).map((f) => f.slice(0, -5)).sort() : []);
/** Every chain profile, checked. Two files may not name the same chain id. */
export function loadChains() {
  const all = chainNames().map(loadChain);
  const ids = new Map();
  for (const c of all) {
    assert.ok(!ids.has(c.chainId), `chains/${c.shortName}.json and chains/${ids.get(c.chainId)}.json both name chain ${c.chainId}`);
    ids.set(c.chainId, c.shortName);
  }
  return all;
}
/** The profile of a chain id, or null when no file names it. */
export const chainById = (chainId) => loadChains().find((c) => c.chainId === Number(chainId)) ?? null;
