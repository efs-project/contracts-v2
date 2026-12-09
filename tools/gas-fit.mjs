// SPDX-License-Identifier: MIT
// Shared arithmetic of gas/model.json's fit and its stated bound (tools/gas-model.mjs; tools/RELEASE.md "The planning
// model"). Until efs-gas-model/2 this file also froze the "anchor" pairs whose median implied fixed cost was `fixed`;
// `fixed` is now the CREATE pair's alone (tools/gas-model.mjs fit), and every kind's first use is a term of its own.
import assert from "node:assert/strict";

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
    const amsterdam = name === "amsterdam";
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
