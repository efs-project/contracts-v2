// SPDX-License-Identifier: MIT
// The fit of gas/model.json's fixed and first-use terms (tools/gas-model.mjs fit; method.fixed, method.firstUse): `fixed`
// is the CREATE pair's implied fixed cost, and the shared first-use terms are the class medians of the `cross` rows
// (fit.sharedByPair), checked here on the committed model. Also the stated bound's arithmetic (tools/gas-fit.mjs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { allGasOverBoundPercent, median, overBound, targetDeltaOf } from "../gas-fit.mjs";
import { GAS_MODEL_SCHEMA } from "../gas-plan.mjs";

const root = join(fileURLToPath(import.meta.url), "../../..");
const committed = () => JSON.parse(readFileSync(join(root, "gas/model.json"), "utf8"));

test("fixed is the implied fixed cost of the pair fit.fixedFrom names (CREATE's), on every schedule", () => {
  const model = committed();
  assert.equal(model.schema, GAS_MODEL_SCHEMA);
  for (const [s, p] of Object.entries(model.profiles)) {
    assert.equal(p.fit.fixedFrom, "create", `${s}: fixed is CREATE's`);
    assert.equal(p.fit.fixedAnchors, undefined, `${s}: the anchor list of efs-gas-model/1 is gone`);
    // both are the same integer (2·k1 − k2 of measured gas), so they are equal with no rounding allowance
    assert.equal(p.constants.fixed, p.fit.impliedFixedByPair[p.fit.fixedFrom], `${s}: fixed`);
  }
  assert.ok(Object.keys(model.profiles).length >= 1);
});

test("the shared first-use terms are the class medians of fit.sharedByPair: I, P − I and B − I, on every schedule", () => {
  const model = committed();
  for (const [s, p] of Object.entries(model.profiles)) {
    const by = p.fit.sharedByPair;
    assert.deepEqual(Object.keys(by).sort(), ["bind", "indexed", "publish"], `${s}: one class per shared term`);
    for (const [cls, rows] of Object.entries(by)) assert.ok(Object.keys(rows).length >= 3, `${s}: ${cls} has its cross rows`);
    const [I, P, B] = ["indexed", "publish", "bind"].map((cls) => median(Object.values(by[cls])));
    const f = p.constants.first;
    // sharedByPair is rounded per row, so a median of the rounded rows (and a difference of two) is within 1 of the
    // rounded term the model was fitted with
    assert.ok(Math.abs(f.anyIndexed - I) <= 1, `${s}: anyIndexed ${f.anyIndexed} is median(indexed) ${I}`);
    assert.ok(Math.abs(f.anyPublish - (P - I)) <= 1, `${s}: anyPublish ${f.anyPublish} is median(publish) − I = ${P - I}`);
    assert.ok(Math.abs(f.anyBind - (B - I)) <= 1, `${s}: anyBind ${f.anyBind} is median(bind) − I = ${B - I}`);
  }
});

test("every cross row of fit.sharedByPair is within 50 gas of its class median, on every schedule", () => {
  // measured on the committed model: at most 34 gas on prague (indexed: pub root f0 + bind head fresh, 8,432 against
  // 8,466) and 38.5 on amsterdam (publish: pub root f0 + pub directory, 38,814 against 38,852.5); one figure per class is
  // a fair summary only while its rows agree, so a row that drifts past this fails here rather than moving the median
  const SPREAD = 50;
  const model = committed();
  for (const [s, p] of Object.entries(model.profiles)) {
    for (const [cls, rows] of Object.entries(p.fit.sharedByPair)) {
      const m = median(Object.values(rows));
      for (const [k, v] of Object.entries(rows)) assert.ok(Math.abs(v - m) <= SPREAD, `${s} ${cls}: ${k} = ${v} is ${Math.abs(v - m)} gas from the median ${m}`);
    }
  }
});

// ---- the stated bound (tools/gas-fit.mjs overBound) ----------------------------------------------------------------

const composite = (key, errorPercent, extra = {}) => ({ key, state: "acrossPlaces", measured: 20_000_000, predicted: Math.round(20_000_000 * (1 + errorPercent / 100)), errorPercent, executionErrorPercent: 0, laterStatements: 32, ...extra });
const profileOf = (name, validation) => ({ [name]: { validation, maximaExcludeStates: ["beyondClaim"], maxUnderErrorPercent: 0, ...(name === "amsterdam" ? { maxUnderExecutionErrorPercent: 0, maxOverExecutionErrorPercent: 0 } : { maxOverErrorPercent: 0 }) } });
const bound = { limitPercent: 15, freshSlotStateGas: 97_920 };

test("amsterdam all-gas over-predictions are bounded per composite by 15% plus its later statements' fresh-slot state gas", () => {
  // 32 later statements × 97,920 over 20,000,000 measured = 15.67 points: the bound is 30.6688%
  assert.equal(allGasOverBoundPercent(composite("x", 0), 15, 97_920).toFixed(2), "30.67");
  assert.deepEqual(overBound(profileOf("amsterdam", [composite("at the edge", 30.66)]), bound), [], "at the edge it passes");
  const out = overBound(profileOf("amsterdam", [composite("over for another reason", 30.68)]), bound);
  assert.equal(out.length, 1, "an over-prediction past the bound is refused");
  assert.match(out[0], /over for another reason.*over its bound 30\.67%/);
  // a composite with no later statements gets no allowance: 15%
  assert.equal(overBound(profileOf("amsterdam", [composite("no later statements", 15.5, { laterStatements: 0 })]), bound).length, 1);
  assert.deepEqual(overBound(profileOf("amsterdam", [composite("beyond", 99, { state: "beyondClaim" })]), bound), [], "beyondClaim is excluded");
});

test("under-predictions are bounded everywhere, over-predictions on the gas the cap counts", () => {
  assert.equal(overBound(profileOf("amsterdam", [composite("under all gas", -15.5)]), bound).length, 1, "amsterdam all-gas under-prediction");
  assert.equal(overBound(profileOf("amsterdam", [composite("over execution", 1, { executionErrorPercent: 15.5 })]), bound).length, 1, "amsterdam execution over-prediction");
  assert.equal(overBound(profileOf("amsterdam", [composite("under execution", 1, { executionErrorPercent: -15.5 })]), bound).length, 1, "amsterdam execution under-prediction");
  assert.equal(overBound(profileOf("prague", [composite("prague over", 15.5, { executionErrorPercent: undefined })]), bound).length, 1, "prague all-gas over-prediction (the cap counts all gas)");
  assert.equal(overBound(profileOf("prague", [composite("prague under", -15.5, { executionErrorPercent: undefined })]), bound).length, 1, "prague all-gas under-prediction");
  assert.deepEqual(overBound(profileOf("prague", [composite("prague inside", 14.9, { executionErrorPercent: undefined })]), bound), []);
  // a stated maximum over the limit is refused as well
  assert.equal(overBound({ amsterdam: { validation: [], maximaExcludeStates: [], maxUnderErrorPercent: 15.1 } }, bound).length, 1);
});

test("targetDelta: shanghai/shanghai minus prague/prague per measured row, min, median, max and the worst row; unmeasured without both pairs", () => {
  const rows = (pairs) => pairs.map(([key, frameGas, kernelFrameGas]) => ({ key, frameGas, kernelFrameGas }));
  const profiles = {
    "prague/prague": { rows: rows([["a", 100, 50], ["b", 200, 80], ["c", 1000, 400], ["only prague", 5, 5]]) },
    "shanghai/shanghai": { rows: rows([["a", 110, 50], ["b", 260, 90], ["c", 1020, 401], ["only shanghai", 7, 7]]) },
  };
  const d = targetDeltaOf(profiles);
  assert.deepEqual([d.from, d.to, d.measured], ["prague/prague", "shanghai/shanghai", true]);
  assert.deepEqual(d.frameGas, { rows: 3, minGas: 10, minRow: "a", medianGas: 20, maxGas: 60, maxRow: "b", worstPercent: 30, worstPercentRow: "b" });
  assert.deepEqual([d.kernelFrameGas.rows, d.kernelFrameGas.minGas, d.kernelFrameGas.maxGas, d.kernelFrameGas.maxRow], [3, 0, 10, "b"]);
  assert.deepEqual(targetDeltaOf({ "prague/prague": profiles["prague/prague"] }), { from: "prague/prague", to: "shanghai/shanghai", note: d.note, measured: false });
  const model = committed();
  if (model.targetDelta?.measured) assert.deepEqual(model.targetDelta, targetDeltaOf(model.profiles), "the committed targetDelta is the profiles' own");
});
