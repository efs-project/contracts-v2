// SPDX-License-Identifier: MIT
// The deploy tool's static bounds for a step it has no measurement of (tools/efs-deploy.mjs staticStateGas and
// lowerBound) count every contract the step creates: TopicWordRule's constructor creates its context table, a second
// account and code deposit that the plan's runtimeBytes does not hold. Held against the committed reference tables
// (deploy/gas-amsterdam.json, deploy/gas-shanghai.json), which are measured runs of the same plan. No chain is used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GAS_SCHEDULES, root as REPO } from "../deploy-plan.mjs";
import { lowerBound, nestedCreations, staticStateGas } from "../efs-deploy.mjs";
import { TOPIC_CONTEXT_TABLE } from "../efs-fixture.mjs";

const json = (p) => JSON.parse(readFileSync(join(REPO, p), "utf8"));
const planOf = (target) => json(`deploy/${target}/plan.json`);
const stepOf = (plan, contract) => plan.steps.find((s) => s.contract === contract);

test("the word rule's step counts its context table: the static state gas is what a measured run drew", () => {
  const plan = planOf("prague");
  const rule = stepOf(plan, TOPIC_CONTEXT_TABLE.creator);
  assert.deepEqual(nestedCreations(rule), [{ what: "its context table", runtimeBytes: TOPIC_CONTEXT_TABLE.runtimeBytes }]);
  const ref = json("deploy/gas-amsterdam.json");
  const measured = ref.steps.find((s) => s.id === rule.id);
  assert.equal(measured.runtimeBytes, rule.runtimeBytes, "the reference measured this plan's rule");
  assert.deepEqual(measured.stateDiff, { freshSlots: 0, accounts: 2, codeBytes: rule.runtimeBytes + TOPIC_CONTEXT_TABLE.runtimeBytes });
  const bound = staticStateGas(rule);
  assert.equal(bound.stateGas, measured.stateGas, "two accounts and both code deposits");
  assert.match(bound.basis, /context table/);
  // without the table the bound was one account and 4,633 bytes of deposit short
  const s = GAS_SCHEDULES.amsterdam;
  assert.equal(bound.stateGas - staticStateGas({ kind: "CREATE2", runtimeBytes: rule.runtimeBytes }).stateGas, s.newAccount.stateGas + TOPIC_CONTEXT_TABLE.runtimeBytes * s.codeDepositPerByte.stateGas);
});

test("every other creation of the plan has no nested creation, and its static state gas is its measured state gas", () => {
  const plan = planOf("prague");
  const ref = json("deploy/gas-amsterdam.json");
  let checked = 0;
  for (const step of plan.steps.filter((s) => s.kind === "CREATE2" && s.contract !== TOPIC_CONTEXT_TABLE.creator)) {
    assert.deepEqual(nestedCreations(step), [], step.contract);
    const measured = ref.steps.find((s) => s.id === step.id);
    if (!measured?.stateDiff) continue;
    // a constructor may also write storage (fresh slots), which the plan does not know: the bound is never above
    assert.ok(staticStateGas(step).stateGas <= measured.stateGas, `${step.id} ${step.contract}`);
    if (measured.stateDiff.freshSlots === 0 && measured.stateDiff.accounts === 1) assert.equal(staticStateGas(step).stateGas, measured.stateGas, `${step.id} ${step.contract}`);
    checked++;
  }
  assert.ok(checked > 20, `only ${checked} creations compared`);
});

test("the lower bound of the rule's step is under what a run used on each schedule, and close to it", () => {
  for (const [target, like, table] of [["prague", "amsterdam", "deploy/gas-amsterdam.json"], ["shanghai", "shanghai", "deploy/gas-shanghai.json"]]) {
    const planned = stepOf(planOf(target), TOPIC_CONTEXT_TABLE.creator);
    // the step as a run sends it: the factory's calldata is the salt, then the creation code (the plan document
    // keeps only its hash)
    const initcode = json(`artifacts/${target}/${planned.contract}.json`).bytecode;
    assert.equal((initcode.length - 2) / 2, planned.initcodeBytes);
    const rule = { ...planned, data: `${planned.salt}${initcode.slice(2)}` };
    const used = json(table).steps.find((s) => s.id === rule.id).gasUsed;
    const bound = lowerBound(rule, like);
    assert.ok(bound <= used, `${like}: the bound ${bound} is above the ${used} a run used`);
    assert.ok(bound * 100 >= used * 90, `${like}: the bound ${bound} is under 90% of the ${used} a run used`);
  }
  assert.equal(lowerBound({ kind: "CALL" }, "prague"), 21000);
});
