// SPDX-License-Identifier: MIT
// The word rule's context table, as the deploy tools check it (tools/efs-fixture.mjs TOPIC_CONTEXT_TABLE): the pinned
// code hash is the hash of what the source file holds, the address is the CREATE address of (the rule, nonce 1), and
// the step runner stops on a rule that has no table or another one. No build and no anvil: the chain is a map here.
//
//   node --test tools/test/topic-context-table.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { concat, keccak256, size } from "viem";
import { TOPIC_CONTEXT_TABLE, runPlanSteps, topicContextTableFault, topicContextTableOf } from "../efs-fixture.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** A `bytes internal constant NAME = hex"…" hex"…";` of the library, as one hex string. The generated file writes
 *  one row a line with a comment after it, and a comment may hold a `;`, so the comments are dropped first. */
function constant(source, name) {
  const code = source.replace(/\/\/.*$/gm, "");
  const m = code.match(new RegExp(`bytes internal constant ${name} =([^;]*);`));
  assert.ok(m, `src/profiles/TopicContextTables.sol declares ${name}`);
  return `0x${[...m[1].matchAll(/hex"([0-9a-f]*)"/g)].map((x) => x[1]).join("")}`;
}
const source = readFileSync(join(root, "src/profiles/TopicContextTables.sol"), "utf8");
/** The table contract's code: one STOP byte, then the two tables (TopicProfile.createContextTable). */
const tableCode = concat(["0x00", constant(source, "PICTOGRAPH"), constant(source, "JOINING")]);

const RULE = "0x00000000000000000000000000000000000a11ce";
const ruleCode = "0x6001";
const step = { id: "G10.10", kind: "CREATE2", contract: "TopicWordRule", address: RULE, runtimeCodehash: keccak256(ruleCode), data: "0x" };
/** Runs the one step against a chain that is a map of address to code; `created` is what the step's transaction adds. */
async function run(chain, created = {}) {
  const sent = [];
  const pub = { getCode: async ({ address }) => chain[address.toLowerCase()] };
  const send = async (s) => { sent.push(s.id); Object.assign(chain, created); return { status: "success" }; };
  await runPlanSteps({ plan: { steps: [step], factory: "0x4e59b44847b379578588920cA78FbF26c0B4956C", addresses: {}, local: { abis: {} } }, pub, sender: RULE, send });
  return sent;
}
const table = topicContextTableOf(RULE).toLowerCase();

test("the pinned code hash is the hash of 0x00, PICTOGRAPH and JOINING as the source file holds them", () => {
  assert.equal(keccak256(tableCode), TOPIC_CONTEXT_TABLE.runtimeCodehash);
  assert.equal(size(tableCode), TOPIC_CONTEXT_TABLE.runtimeBytes);
  assert.equal(TOPIC_CONTEXT_TABLE.runtimeCodehash, "0x3818fda8f200a8594d9c62287ffa1ae39b8095568aa90c324c57a536d9165009");
});

test("the table stands at the CREATE address of (the rule, nonce 1), as TopicProfile.contextTableOf computes it", () => {
  // rlp([address, 1]) = 0xd6 0x94 ‖ address ‖ 0x01; the address is the last 20 bytes of its hash
  const expected = `0x${keccak256(concat(["0xd694", RULE, "0x01"])).slice(26)}`;
  assert.equal(table, expected);
  assert.equal(TOPIC_CONTEXT_TABLE.nonce, 1);
});

test("a missing table and a wrong one are each named; the pinned one is no fault", () => {
  assert.match(topicContextTableFault(RULE, "0x"), /has no context table.*holds no code.*E_TOPIC_NO_TABLE/);
  assert.match(topicContextTableFault(RULE, "0x00"), /is not the pinned one.*holds 1 bytes/);
  assert.match(topicContextTableFault(RULE, concat([tableCode, "0x00"])), /is not the pinned one.*holds 4634 bytes/);
  assert.equal(topicContextTableFault(RULE, tableCode), null);
});

test("the step runner accepts a rule whose creation left its table, and sends nothing when both are there", async () => {
  assert.deepEqual(await run({}, { [RULE]: ruleCode, [table]: tableCode }), ["G10.10"]);
  assert.deepEqual(await run({ [RULE]: ruleCode, [table]: tableCode }), []);
});

test("the step runner stops on a rule without its table: just created, or already on the chain", async () => {
  await assert.rejects(run({}, { [RULE]: ruleCode }), /G10\.10 TopicWordRule[\s\S]*has no context table/);
  await assert.rejects(run({ [RULE]: ruleCode }), /G10\.10 TopicWordRule[\s\S]*has no context table/);
});

test("the step runner stops on a rule whose table address holds other code", async () => {
  await assert.rejects(run({}, { [RULE]: ruleCode, [table]: "0x00" }), /is not the pinned one/);
  await assert.rejects(run({ [RULE]: ruleCode, [table]: concat([tableCode, "0xff"]) }), /is not the pinned one/);
});

test("a step that creates another contract is not asked for a table", async () => {
  const other = { ...step, id: "G10.11", contract: "TopicRule" };
  const chain = {};
  const pub = { getCode: async ({ address }) => chain[address.toLowerCase()] };
  const send = async () => { chain[RULE] = ruleCode; return { status: "success" }; };
  await runPlanSteps({ plan: { steps: [other], factory: "0x4e59b44847b379578588920cA78FbF26c0B4956C", addresses: {}, local: { abis: {} } }, pub, sender: RULE, send });
});
