// SPDX-License-Identifier: MIT
// Shared arithmetic of gas/model.json's fit and its stated bound (tools/gas-model.mjs; tools/RELEASE.md "The planning
// model"). Until efs-gas-model/2 this file also froze the "anchor" pairs whose median implied fixed cost was `fixed`;
// `fixed` is now the CREATE pair's alone (tools/gas-model.mjs fit), and every kind's first use is a term of its own.
import assert from "node:assert/strict";

/** The ceiling on one call of the word rule's check, for any admitted word: a constant of the test that searches for
 *  the dearest word (it fails when a word of its shapes, or one its fuzz finds, costs more). gas/model.json's
 *  wordRule.wideByteBound is derived from it (tools/gas-model.mjs fit), and tools/test/gas-word-rule.test.mjs compares
 *  the committed model with the constant as the source has it. */
export const GRAMMAR_CEILING = { file: "test/profiles/TopicNfcVectors.t.sol", name: "GRAMMAR_GAS_CEILING" };
/** The constant's value, from the Solidity source text. */
export function grammarCeilingOf(source) {
  const m = source.match(new RegExp(`uint256\\s+internal\\s+constant\\s+${GRAMMAR_CEILING.name}\\s*=\\s*([0-9_]+)\\s*;`));
  assert.ok(m, `${GRAMMAR_CEILING.file} declares no ${GRAMMAR_CEILING.name}`);
  const v = Number(m[1].replaceAll("_", ""));
  assert.ok(Number.isSafeInteger(v) && v > 0, `${GRAMMAR_CEILING.name} = ${m[1]}`);
  return v;
}

export const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// ---- the stated bound (tools/gas-model.mjs refuses a model that breaks it; the integration owner's ruling of 2026-11-26)
// UNDER-predictions are bounded at limitPercent everywhere (all gas on every schedule, execution gas on amsterdam).
// OVER-predictions are bounded at limitPercent on the gas the 2^24 cap counts: all gas on prague, execution gas on
// amsterdam. Amsterdam's ALL-gas over-prediction is bounded per composite at limitPercent plus, over its measured gas,
// its count of later statements × one fresh slot's state gas (the schedule's freshSlot.stateGas): a later row is
// measured at the dearest state of lists a planner cannot see (a backlink or history word that opens), and on amsterdam
// one such word is a fresh slot of state gas and no execution gas, so a composite whose statements open none is
// over-stated by up to one slot a statement. A composite over-predicted for any other reason is refused as before.

/** The all-gas over-prediction bound of one amsterdam composite, in percent of its measured gas. */
export function allGasOverBoundPercent(v, limitPercent, freshSlotStateGas) {
  return limitPercent + ((v.laterStatements ?? 0) * freshSlotStateGas * 100) / v.measured;
}

/** Every bound a profile's composites break (empty when none), for the composites the maxima count. A composite whose
 *  state is in `underOnlyStates` (excluded from the maxima, gas/model.json `midList`) is still held to `limitPercent` of
 *  UNDER-prediction, on all gas and, on amsterdam, on execution gas. */
export function overBound(profiles, { limitPercent, freshSlotStateGas, underOnlyStates = [] }) {
  const out = [];
  for (const [name, p] of Object.entries(profiles)) {
    // a profile is keyed "<target>/<schedule>" (gas/model.json, since efs-gas-model/3); the schedule decides what the cap counts
    const amsterdam = (name.includes("/") ? name.split("/")[1] : name) === "amsterdam";
    for (const k of ["maxUnderErrorPercent", "maxUnderExecutionErrorPercent", ...(amsterdam ? ["maxOverExecutionErrorPercent"] : ["maxOverErrorPercent"])]) {
      if (p[k] !== undefined && p[k] > limitPercent) out.push(`${name} ${k} ${p[k]}% exceeds ${limitPercent}%`);
    }
    for (const v of p.validation) {
      if (underOnlyStates.includes(v.state)) {
        if (-v.errorPercent > limitPercent) out.push(`${name} "${v.key}" (${v.state}) predicted ${v.predicted}, measured ${v.measured}: under-predicted ${-v.errorPercent}%, over ${limitPercent}%`);
        if (v.executionErrorPercent !== undefined && -v.executionErrorPercent > limitPercent) out.push(`${name} "${v.key}" (${v.state}) execution gas predicted ${v.predictedExecutionGas}, measured ${v.measuredExecutionGas}: under-predicted ${-v.executionErrorPercent}%, over ${limitPercent}%`);
        continue;
      }
      if ((p.maximaExcludeStates ?? []).includes(v.state)) continue;
      if (-v.errorPercent > limitPercent) out.push(`${name} "${v.key}" predicted ${v.predicted}, measured ${v.measured}: under-predicted ${-v.errorPercent}%, over ${limitPercent}%`);
      if (v.executionErrorPercent !== undefined && Math.abs(v.executionErrorPercent) > limitPercent) out.push(`${name} "${v.key}" execution gas predicted ${v.predictedExecutionGas}, measured ${v.measuredExecutionGas}: ${v.executionErrorPercent}% exceeds ±${limitPercent}%`);
      if (!amsterdam && v.errorPercent > limitPercent) out.push(`${name} "${v.key}" predicted ${v.predicted}, measured ${v.measured}: over-predicted ${v.errorPercent}%, over ${limitPercent}%`);
      if (amsterdam) {
        const bound = allGasOverBoundPercent(v, limitPercent, freshSlotStateGas);
        if (v.errorPercent > bound) out.push(`${name} "${v.key}" all gas over-predicted ${v.errorPercent}%, over its bound ${bound.toFixed(2)}% (${limitPercent}% + ${v.laterStatements ?? 0} later statements × ${freshSlotStateGas} state gas)`);
      }
    }
  }
  return out;
}

/** `targetDelta`: the shanghai/shanghai row minus the prague/prague row, per publication both measured (frame gas, the
 *  gas a transaction pays, and kernel frame gas, the kernel's own share): min, median, max and the worst row, in gas
 *  and in percent of the prague/prague row. `measured: false` (and no statistics) when either pair was not measured. */
export function targetDeltaOf(profiles, from = "prague/prague", to = "shanghai/shanghai") {
  const note = `${to} row − ${from} row, per measured publication: what the shanghai target's bytes cost above the default target's, each under its own identity schedule. prague and shanghai price every opcode the shanghai bytes use alike, so the difference is the compiler's and the port's (copy loops for MCOPY, a storage slot for the transient publication lock). A planner never uses one pair's constants for another: each pair has its own profile.`;
  if (!profiles[from] || !profiles[to]) return { from, to, note, measured: false };
  const by = Object.fromEntries(profiles[from].rows.map((r) => [r.key, r]));
  const stats = (field) => {
    const d = profiles[to].rows.filter((r) => by[r.key] && Number.isFinite(r[field]) && Number.isFinite(by[r.key][field]) && by[r.key][field] !== 0)
      .map((r) => ({ key: r.key, gas: r[field] - by[r.key][field], percent: ((r[field] - by[r.key][field]) / by[r.key][field]) * 100 }));
    assert.ok(d.length, `targetDelta: no row both ${from} and ${to} measured with ${field}`);
    const sorted = d.map((x) => x.gas).sort((a, b) => a - b);
    const pick = (f, cmp) => d.reduce((a, b) => (cmp(f(b), f(a)) ? b : a));
    const max = pick((x) => x.gas, (a, b) => a > b);
    const min = pick((x) => x.gas, (a, b) => a < b);
    const worst = pick((x) => Math.abs(x.percent), (a, b) => a > b);
    return {
      rows: d.length, minGas: min.gas, minRow: min.key, medianGas: sorted[(sorted.length - 1) >> 1], maxGas: max.gas, maxRow: max.key,
      worstPercent: Number(worst.percent.toFixed(3)), worstPercentRow: worst.key,
    };
  };
  return { from, to, note, measured: true, frameGas: stats("frameGas"), kernelFrameGas: stats("kernelFrameGas") };
}
