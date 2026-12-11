// SPDX-License-Identifier: MIT
// The planning rule (tools/gas-plan.mjs, unchanged) applied to the work model of a generation that adds one list LATER
// (docs/INDEX-BUILD.md §6, step 4, part D): the example generation of step 3b, `file-versions` in a third store
// (test/harness/HeadAuthors.sol `HeadAuthorsGenesis.workModel`; generation 1's own `head-authors` list kept a second
// time under another id). Under work-model formula 3 the list's reservation is added to the HEAD purpose surcharge
// (generation 1's, for `head-authors`), so only HEAD statements pay it (under formula 2, which had no per-purpose term,
// it was charged on every bind-kind action). For each shape it prints the largest publication the rule plans under
// generation 1's model (gas/model.json as committed) and under the example generation's, on both schedules.
//
// Two readings of the example generation:
//   - "reservation only": only floor.workModel changes (E and K are generation 1's), which isolates what the
//     over-reservation of TAG and FOLDER statements costs;
//   - "reservation and list": also the list's own live execution gas added to E on HEAD statements (measured,
//     test/index/HeadAuthorsFloor.t.sol: E of the example generation − E of generation 1 for the same shape, the
//     constants below), so HEAD shapes carry the list's real price as well.
//
// It reads gas/model.json only and writes nothing; no gate runs it. `node tools/gas-plan-later.mjs [--json]`.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PURPOSE, planner, shapes, withRecordLists } from "./gas-plan.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** HeadAuthorsGenesis.workModel(): generation 1's model with this ADDED to its HEAD surcharge (formula 3). */
export const EXAMPLE_SURCHARGE = {
  surchargeFreshFirst: 10, surchargeRwFirst: 10, surchargeComputeFirst: 27_000,
  surchargeFreshRebind: 0, surchargeRwRebind: 0, surchargeComputeRebind: 0, surchargeFreshLater: 0, surchargeRwLater: 10, surchargeComputeLater: 27_000,
};

/** The example list's live execution gas per HEAD statement (measured cold, test/index/HeadAuthorsFloor.t.sol, E of
 *  the example generation − E of generation 1, which keeps head-authors itself, the same shape from the same state;
 *  re-measured at the list release): a first statement on a new list (create file),
 *  a later statement's counter (mask / release / restore of a BOUND head), a re-bind (an edit). */
export const LIST_LIVE = {
  "prague/prague": { first: 41_715, later: 23_092, rebind: 1_137 },
  "prague/amsterdam": { first: 32_215, later: 30_692, rebind: 1_149 },
};
/** The pairs the example was measured on (keys "<target>/<schedule>"): prague/prague and prague/amsterdam. The
 *  shanghai target has no measurement of the example list and no protocol cap, so this harness leaves it out. */
const measuredPairs = (model) => Object.keys(model.profiles).filter((s) => LIST_LIVE[s]);

/** The model with the example generation's work model on both schedules (and, with `list`, the list's E per HEAD
 *  statement added to the HEAD bind constants). */
export function exampleModel(model, { list = false } = {}) {
  const m = structuredClone(model);
  for (const schedule of measuredPairs(m)) {
    const p = m.profiles[schedule];
    const wm = p.floor.workModel;
    if (wm.surchargePurpose !== PURPOSE.HEAD) throw new Error(`${schedule}: generation 1's surcharge is not HEAD's`);
    for (const [k, v] of Object.entries(EXAMPLE_SURCHARGE)) wm[k] += v;
    if (!list) continue;
    const l = LIST_LIVE[schedule];
    const exec = p.split ? p.split.executionGas : p.constants;
    exec.bindHeadFresh += l.first;
    exec.bindHeadRebind += l.rebind;
  }
  return m;
}

/** The shapes of part D: four of tools/gas-plan.mjs and plain edits (PUBLISH files-child/1 form 0 with an 18-byte
 *  document, then BIND HEAD re-bind; 2 actions a unit). */
export function laterShapes(model) {
  const s = shapes(model);
  const range = (k) => [...Array(k).keys()];
  return {
    loneNegatives: s.loneNegatives,
    firstTagsDepth8New: s.firstTagsDepth8New,
    firstTagsDepth64New: s.firstTagsDepth64New,
    createFiles: s.createFiles,
    edits: {
      what: "plain edits (PUBLISH files-child/1 form 0, 64-byte header + 18-byte document, then a HEAD re-bind)", units: 2,
      // the record lists unread, as every shape of tools/gas-plan.mjs prices them (model.lists.records)
      of: (k) => withRecordLists(model, null, range(k).flatMap(() => [
        { kind: "publish", shape: "files-child/1 form 0", bytes: 96 + 18, fresh: true },
        { kind: "bind", cost: "bindHeadRebind", first: false },
      ])),
    },
  };
}

export function table(model) {
  const variants = { generation1: model, exampleReservation: exampleModel(model), exampleReservationAndList: exampleModel(model, { list: true }) };
  const out = {};
  for (const schedule of measuredPairs(model)) {
    out[schedule] = {};
    for (const [name, shape] of Object.entries(laterShapes(model))) {
      const row = {};
      for (const [v, m] of Object.entries(variants)) {
        const pl = planner(m, schedule);
        const max = Math.floor(m.planning.limits.maxActions / shape.units);
        const k = pl.largest(shape.of, max);
        const at = k > 0 ? pl.check(shape.of(k)) : null;
        const next = (k + 1) * shape.units <= m.planning.limits.maxActions ? pl.check(shape.of(k + 1)) : null;
        row[v] = { k, E: at?.E, V: at?.V, prefixFloor: at?.prefixFloor, next: next ? { V: next.V, E: next.E, refused: next.refused } : "maxActions" };
      }
      out[schedule][name] = row;
    }
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const model = JSON.parse(readFileSync(join(root, "gas/model.json"), "utf8"));
  const t = table(model);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(t, null, 2));
  } else {
    for (const [schedule, rows] of Object.entries(t)) {
      for (const [name, r] of Object.entries(rows)) {
        const g = r.generation1;
        const e = r.exampleReservation;
        const l = r.exampleReservationAndList;
        console.log(`${schedule.padEnd(9)} ${name.padEnd(20)} generation 1 k=${g.k} (V ${g.V}) -> example k=${e.k} (V ${e.V}), with the list's E k=${l.k} (V ${l.V}, E ${l.E})`);
      }
    }
  }
}
