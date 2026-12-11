// SPDX-License-Identifier: MIT
// The planning rule of tools/gas-plan.mjs (design §10.4, gas/model.json `planning` and `profiles["<target>/<schedule>"]
// .floor`): it reads nothing but the model, its quote is the kernel's formula, E and K are fixed + Σ cost(action) +
// first use + laterProbe × probes (efs-gas-model/4, every per-pair figure keyed by (target, schedule) pair), the list rule `lists` is read from the model, it refuses past the Realm limits,
// and test/vectors/floor-plan.json is what it computes from the committed model.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEPTH_CASES, DEPTH_SEARCH_LIMIT, GAS_MODEL_SCHEMA, GAS_MODEL_SCHEMA_FILE, PURPOSE, addLists, appendsOf, deepestPaths, firstClass, firstListsOf, firstUse, guardBytes, guardCost, historyWordAdds, isRebind, laterKey, laterProbes, listState, opensHistoryWord, planVectors, plannedCaps, planner, purposeOf, rollUpsOf, shapes, withRecordLists, wordOf, wordRuleCost } from "../gas-plan.mjs";
import { PURPOSE as PLAN_PURPOSE, WORK_MODEL } from "../deploy-plan.mjs";

const root = join(fileURLToPath(import.meta.url), "../../..");
const committed = () => JSON.parse(readFileSync(join(root, "gas/model.json"), "utf8"));
const freeze = (o) => { if (o && typeof o === "object") { Object.values(o).forEach(freeze); Object.freeze(o); } return o; };
/** The model's pairs ("<target>/<schedule>"). */
const schedules = (m) => Object.keys(m.profiles);
/** Whether a pair's schedule splits execution gas from state gas (amsterdam, EIP-8037): its planner counts split.executionGas. */
const isSplit = (s) => s.split("/").pop() === "amsterdam";
/** The planner of a pair at the cap the vectors use: the protocol's, else the first cap the model plans the pair at. */
const plannerAt = (m, s, o = {}) => planner(m, s, { txGasCap: plannedCaps(m, s)?.[0], ...o });
const PRAGUE = "prague/prague";

test("the gas model's schema name is written in one place (GAS_MODEL_SCHEMA), and every file that must say the same does", () => {
  const read = (f) => JSON.parse(readFileSync(join(root, f), "utf8"));
  const file = `schemas/${GAS_MODEL_SCHEMA_FILE}`;
  const schema = read(file);
  assert.equal(schema.$id, GAS_MODEL_SCHEMA, `${file}: $id`);
  assert.equal(schema.properties.schema.const, GAS_MODEL_SCHEMA, `${file}: properties.schema.const`);
  assert.ok(schema.title.startsWith(GAS_MODEL_SCHEMA), `${file}: title`);
  assert.equal(read("schemas/efs-contracts-release-2.schema.json").properties.gasModel.properties.schema.const, GAS_MODEL_SCHEMA, "schemas/efs-contracts-release-2.schema.json: gasModel.schema");
  assert.equal(committed().schema, GAS_MODEL_SCHEMA, "gas/model.json: run `pnpm run gas:model`");
  // no tool writes the name a second time: each imports the constant
  for (const f of ["tools/gas-model.mjs", "tools/release.mjs"]) {
    const code = readFileSync(join(root, f), "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
    assert.doesNotMatch(code, /"efs-gas-model\/\d+"|efs-gas-model-\d+\.schema\.json/, `${f} writes the schema name itself`);
  }
});

test("the planner imports nothing but node:assert, so it can use only the model it is given", () => {
  const src = readFileSync(join(root, "tools/gas-plan.mjs"), "utf8");
  const imports = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["node:assert/strict"]);
  assert.doesNotMatch(src, /readFileSync|process\.env|fetch\(/);
});

test("every shape plans on every schedule of a frozen model", () => {
  const model = freeze(formula3());
  for (const s of schedules(model)) {
    const pl = plannerAt(model, s);
    for (const [name, sh] of Object.entries(shapes(model))) {
      const k = pl.largest(sh.of, Math.floor(model.planning.limits.maxActions / sh.units));
      assert.ok(k >= 1, `${s} ${name}`);
      const c = pl.check(sh.of(k));
      assert.ok(c.fits && Math.max(c.E, c.V) <= c.budget, `${s} ${name}: the largest fits`);
      assert.ok(c.V >= c.E, "V is never below E (the final check needs E + F·64/63 + T)");
    }
  }
});

/** The committed model with the deploy plan's work model (formula 3) on every schedule: until the release is
 *  regenerated the committed gas/model.json may carry an older formula, and these tests check the planner's formula,
 *  not the committed numbers. */
const formula3 = () => {
  const m = committed();
  for (const p of Object.values(m.profiles)) p.floor.workModel = { ...WORK_MODEL };
  return m;
};
const ZERO = `0x${"0".repeat(64)}`;
/** The surcharge fields of a work model, all zero (no purpose surcharged). */
const NO_SURCHARGE = {
  surchargePurpose: ZERO, surchargeFreshFirst: 0, surchargeRwFirst: 0, surchargeComputeFirst: 0,
  surchargeFreshRebind: 0, surchargeRwRebind: 0, surchargeComputeRebind: 0,
  surchargeFreshLater: 0, surchargeRwLater: 0, surchargeComputeLater: 0,
};
/** `formula3()` with the surcharge cleared. */
const withoutSurcharge = () => {
  const m = formula3();
  for (const p of Object.values(m.profiles)) Object.assign(p.floor.workModel, NO_SURCHARGE);
  return m;
};

test("the planner's purpose words are the deploy plan's", () => {
  assert.deepEqual(PURPOSE, PLAN_PURPOSE);
  assert.equal(purposeOf({ cost: "bindHeadRebind" }), PURPOSE.HEAD);
  assert.equal(purposeOf({ cost: "releaseFolder" }), PURPOSE.FOLDER);
  assert.equal(purposeOf({ cost: "unbindTagLone" }), PURPOSE.TAG);
  assert.equal(purposeOf({ cost: "bindTagFresh", purpose: PURPOSE.SAME }), PURPOSE.SAME, "an explicit purpose wins");
  assert.deepEqual(["bindHeadRebind", "bindFolderRebind", "bindTagNumberChange", "bindPropertyRebind"].map((cost) => isRebind({ cost })), [true, true, true, true]);
  assert.deepEqual(["unbindTag", "releaseFolder", "restoreTag", "restoreSame"].map((cost) => isRebind({ cost })), [false, false, false, false]);
  // a folder mark's rows say "Mark", whatever else their name says (where it is measured, which author)
  for (const cost of MARK_ROWS) assert.equal(purposeOf({ cost }), PURPOSE.CHILD_MARK, cost);
  assert.deepEqual(MARK_ROWS.filter((cost) => isRebind({ cost })), ["bindMarkNumberChange", "bindMarkNumberChangeNewPlace"], "a mark's only re-bind is a change of number");
});

const LISTS_RULE = { lists: { posting: { new: { entries: [0] }, open: { entries: [1], entriesMultipleOf: 5 } }, own: { new: { entries: [0] }, open: { entriesModulo: 5, remainders: [1] } } } };

test("lists is read from the model: an empty list, a new word, inside a word; the two stores open words at different counts", () => {
  const model = LISTS_RULE;
  const st = (kind) => [0, 1, 2, 4, 5, 6, 7, 10, 11].map((n) => listState(model, kind, n)[0]).join("");
  assert.equal(st("own"), "noiiioiio"); // new, open, inside
  assert.equal(st("posting"), "noiioiioi");
  assert.throws(() => listState({}, "own", 0), /no lists\.own/);
  assert.throws(() => listState(model, "own", -1), /non-negative integer/);
  // one first statement: the author's own list and, when it files, the shared list
  assert.deepEqual(firstListsOf(model, null, 0, 0), { ownNew: 1, postingNew: 1 });
  assert.deepEqual(firstListsOf(model, null, 2, 5), { postingOpen: 1 });
  assert.deepEqual(firstListsOf(model, null, 6, 7), { ownOpen: 1 });
  assert.deepEqual(firstListsOf(model, null, 3, 3), {});
  // a first "not this" at a position that exists files nothing: only the author's list
  assert.deepEqual(firstListsOf(model, null, 0, null), { ownNew: 1 });
  // n appends to one list count the publication's own earlier ones
  assert.deepEqual(appendsOf(model, null, "posting", 0, 7), { postingNew: 1, postingOpen: 2 });
  assert.deepEqual(appendsOf(model, null, "own", 4, 3), { ownOpen: 1 });
  assert.deepEqual(appendsOf(model, null, "own", 4, 0), {});
  // a count not read: the dearer of "empty" and "one entry" by the constants; without them, by the measured relation
  const c = { lists: { ownNew: 10, ownOpen: 19, postingNew: 11, postingOpen: 17 } };
  assert.deepEqual(appendsOf(model, c, "posting", undefined, 1), { postingOpen: 1 });
  assert.deepEqual(appendsOf(model, c, "posting", undefined, 2), { postingNew: 1, postingOpen: 1 });
  assert.deepEqual(appendsOf(model, c, "posting", undefined, 5), { postingOpen: 2 }, "from one entry: opens at 1 and 5 (34) against new + one opening (28)");
  for (const n of [1, 2, 3, 5, 6, 12]) for (const kind of ["own", "posting"]) assert.deepEqual(appendsOf(model, null, kind, undefined, n), appendsOf(model, c, kind, undefined, n), `${kind} ${n}`);
  assert.deepEqual(appendsOf(model, { lists: { postingNew: 30, postingOpen: 17 } }, "posting", undefined, 5), { postingNew: 1, postingOpen: 1 }, "a dearer empty list is chosen by price");
  assert.deepEqual(addLists({ ownNew: 1 }, undefined, { ownNew: 2, postingOpen: 0 }), { ownNew: 3 });
  // roll-ups: empty is a new level and no list term; not empty is an existing level, plus an opening when it opens a word
  assert.deepEqual(rollUpsOf(model, [0, 1, 2], [0, 5, 7]), { levels: { mineNew: 1, mineExisting: 2, sharedNew: 1, sharedExisting: 2 }, lists: { postingOpen: 2 } });
  assert.deepEqual(rollUpsOf(model, [3], null), { levels: { mineExisting: 1 }, lists: {} });
  // the record lists of a publication: the author's, each Type's, each Type's distinct records
  const acts = [
    { kind: "publish", shape: "files-root/1 form 0", bytes: 82, fresh: true },
    { kind: "publish", shape: "files-name/3", bytes: 10, fresh: true },
    { kind: "bind", cost: "bindHeadFresh", first: true },
    { kind: "publish", shape: "files-name/3", bytes: 10, fresh: false },
    { kind: "reuse", type: "files-root/1" },
  ];
  const read = withRecordLists(model, null, acts, { byAuthor: 3, byType: { "files-root/1": 4, "files-name/3": 2 }, distinct: { "files-root/1": 0, "files-name/3": 2 } });
  // the author's list at 3, 4, 5, 6: one opening; root's at 4, 5: one opening; its distinct list empty; name's at 2, 3 and 2: none
  assert.deepEqual(read.map((a) => a.lists ?? {}), [{ postingOpen: 2, postingNew: 1 }, {}, {}, {}, {}]);
  assert.deepEqual(acts.map((a) => a.lists), Array(5).fill(undefined), "the caller's actions are not changed");
  // nothing read: each list at its dearest start
  assert.deepEqual(withRecordLists(model, null, acts)[0].lists, addLists(appendsOf(model, null, "posting", undefined, 4), appendsOf(model, null, "posting", undefined, 2), appendsOf(model, null, "posting", undefined, 1)));
});

test("a topic word's bytes: ASCII by the byte, a wide word by its class or by its bytes alone", () => {
  const c = { wordRule: { perByte: 100, wideFixed: 9000, wideScalar: 5000, wideAscii: 1000, wideByteBound: 6000 } };
  assert.deepEqual(wordOf("tesla"), { bytes: 5 });
  assert.deepEqual(wordOf("caf\u00e9"), { bytes: 5, wide: { asciiBytes: 3, scalars: 1, plain: true } });
  assert.deepEqual(wordOf("\u65e5\u672c\u8a9e"), { bytes: 9, wide: { asciiBytes: 0, scalars: 3, plain: true } });
  assert.deepEqual(wordOf("\u{20000}x"), { bytes: 5, wide: { asciiBytes: 1, scalars: 1, plain: true } });
  // a combining mark and a conjoining jamo are not plain; neither is anything for a planner that does not classify
  assert.equal(wordOf("x\u0301").wide.plain, false);
  assert.equal(wordOf("\uac01\u11a8").wide.plain, false);
  assert.equal(wordOf("\u0939\u093f").wide.plain, false);
  assert.equal(wordOf("caf\u00e9", { classify: false }).wide.plain, false);
  assert.equal(wordRuleCost(c, 5, undefined), 500);
  assert.equal(wordRuleCost(c, 5, wordOf("caf\u00e9").wide), 500 + 9000 + 5000 + 3000);
  assert.equal(wordRuleCost(c, 5, wordOf("caf\u00e9", { classify: false }).wide), 500 + 9000 + 30000);
  assert.throws(() => wordRuleCost({}, 5), /no constants\.wordRule/);
});

/** A folder mark's rows (tools/gas-model.mjs ACTIONS): the first statements, the later ones, and their list tiers. */
const MARK_FIRST = ["bindMarkFreshRoot", "bindMarkFreshTopic", "bindMarkSecondAuthorRoot", "bindMarkSecondAuthorTopic", "unbindMarkLoneRoot", "unbindMarkLoneTopic", "unbindMarkLoneSecondAuthorRoot", "unbindMarkLoneSecondAuthorTopic"];
const MARK_TIERED = ["unbindMark", "releaseMark", "restoreMark", "bindMarkAfterNo"];
const MARK_ROWS = [...MARK_FIRST, ...MARK_TIERED, "bindMarkNumberChange", "bindMarkNumberChangeNewPlace",
  ...MARK_TIERED.flatMap((k) => [`${k}NewPlace`, `${k}LongNewPlace`, `${k}LongSamePlace`])];

test("a folder mark has no floor row of its own: the kernel's quote is its class row's, a TAG statement's of the same class, and the HEAD surcharge never applies", () => {
  const model = formula3();
  const same = [
    ["bindMarkFreshRoot", "bindTagFresh", true], ["bindMarkSecondAuthorTopic", "bindTagSecondAuthor", true], ["unbindMarkLoneTopic", "unbindTagLone", true],
    ["bindMarkNumberChange", "bindTagNumberChange", false], ["unbindMark", "unbindTag", false], ["releaseMark", "releaseTag", false],
    ["restoreMark", "restoreTag", false], ["bindMarkAfterNo", "bindTagAfterNo", false],
  ];
  for (const s of schedules(model)) {
    const pl = plannerAt(model, s);
    const w = model.profiles[s].floor.workModel;
    assert.notEqual(PURPOSE.CHILD_MARK, w.surchargePurpose, `${s}: the surcharge is not the mark's`);
    for (const [mark, tag, first] of same) {
      // the quote reads the class and the purpose only, never a constant, so it needs no mark row in the model
      const q = pl.quote([{ kind: "bind", cost: mark, first }]);
      assert.deepEqual(q, pl.quote([{ kind: "bind", cost: tag, first }]), `${s}: ${mark} is quoted as ${tag}`);
      const cls = first ? "BindFirst" : isRebind({ cost: mark }) ? "Rebind" : "BindLater";
      assert.equal(q.freshSlots, Math.ceil((w.freshPerPublication + w[`freshPer${cls}`]) / 10), `${s}: ${mark} pays the ${cls} row alone`);
      assert.equal(q.rewrites, Math.ceil((w.rwPerPublication + w[`rwPer${cls}`]) / 10));
    }
    // the same statement at HEAD pays the surcharge on top, so the two quotes differ
    assert.notDeepEqual(pl.quote([{ kind: "bind", cost: "bindMarkFreshRoot", first: true }]), pl.quote([{ kind: "bind", cost: "bindHeadFresh", first: true }]));
  }
});

test("folder-mark statements are priced from the model alone, on every schedule", (t) => {
  const model = freeze(formula3());
  if (!(MARK_ROWS[0] in model.profiles[PRAGUE].constants)) return t.skip("the committed gas/model.json predates the folder-mark rows (regenerate with pnpm run gas:model)");
  for (const s of schedules(model)) {
    const p = model.profiles[s];
    const exec = !isSplit(s) ? p.constants : p.split.executionGas;
    const pl = plannerAt(model, s);
    for (const cost of MARK_ROWS) for (const c of [p.constants, exec, p.floor.kernel]) assert.ok(Number.isInteger(c[cost]) && Number.isFinite(c.first[cost]), `${s}: ${cost} and its first use`);
    const alone = (c, key) => c.fixed + c[key] + c.first[key] + c.first.anyIndexed + c.first.anyBind;
    // a first statement alone: its row, its own first use and what every indexed action and every bind shares
    for (const cost of MARK_FIRST) {
      const one = pl.check([{ kind: "bind", cost, first: true }]);
      assert.ok(one.fits, `${s} ${cost}`);
      assert.equal(one.E, alone(exec, cost), `${s}: E of ${cost}`);
      assert.equal(one.K, alone(p.floor.kernel, cost), `${s}: K of ${cost}`);
    }
    // the later statements are tiered as TAG's: the new-place row for the first at a place with a short list, the row
    // for the rest (with its probes), the long rows for a long or unknown list
    for (const cost of MARK_TIERED) {
      const key = (a) => laterKey((k) => k in exec, { kind: "bind", cost, first: false, ...a }, model.laterLists);
      assert.equal(key({ firstAtPlace: true, entries: 1 }), `${cost}NewPlace`);
      assert.equal(key({ firstAtPlace: false, entries: 12 }), cost);
      assert.equal(key({ firstAtPlace: true }), `${cost}LongNewPlace`);
      assert.equal(key({ firstAtPlace: false, entries: 49 }), `${cost}LongSamePlace`);
      assert.equal(pl.check([{ kind: "bind", cost, first: false, firstAtPlace: true, entries: 12 }]).E, alone(exec, `${cost}NewPlace`) + 3 * exec.laterProbe, `${s}: ${cost} in a list of 12 takes three probes`);
    }
    // a pin never searches the list: no tier and no probe
    assert.equal(laterKey((k) => k in exec, { kind: "bind", cost: "bindMarkNumberChange", first: false, firstAtPlace: false, entries: 4096 }, model.laterLists), "bindMarkNumberChange");
    assert.equal(laterProbes((k) => k in exec, { kind: "bind", cost: "bindMarkNumberChange", first: false, entries: 12 }, model.laterLists), 0);
    // the list terms: each is added once per statement whose list is priced as new, on E and on K
    const lone = { kind: "bind", cost: "bindMarkFreshTopic", first: true };
    for (const [lists, terms] of [[{ ownNew: 1 }, ["ownNew"]], [{ ownNew: 1, postingNew: 1 }, ["ownNew", "postingNew"]], [{ ownOpen: 1, postingOpen: 2 }, ["ownOpen", "postingOpen", "postingOpen"]]]) {
      const [a, b] = [pl.check([lone]), pl.check([{ ...lone, lists }])];
      assert.equal(b.E - a.E, terms.reduce((t, k) => t + exec.lists[k], 0), `${s}: E of ${terms}`);
      assert.equal(b.K - a.K, terms.reduce((t, k) => t + p.floor.kernel.lists[k], 0), `${s}: K of ${terms}`);
      assert.deepEqual(pl.quote([lone]), pl.quote([{ ...lone, lists }]), `${s}: the lists are no input of the kernel's quote`);
    }
    // the walk of a new path as the shapes plan it: nobody has marked anything at any parent, the root included
    const shaped = shapes(model).markWalk.of(5);
    assert.deepEqual(shaped.map((a) => a.cost), ["bindMarkFreshRoot", ...Array(4).fill("bindMarkFreshTopic")]);
    assert.deepEqual(shaped.map((a) => a.lists), Array(5).fill({ ownNew: 1, postingNew: 1 }));
    // k first marks at one parent: the lists grow with the publication's own statements (the author's opens a word at
    // 1 and 6 entries, the shared list at 1 and 5), and a hide files nothing
    assert.deepEqual(shapes(model).markFirstsTopic.of(7).map((a) => Object.keys(a.lists).join("+")), ["ownNew+postingNew", "ownOpen+postingOpen", "", "", "", "postingOpen", "ownOpen"]);
    assert.deepEqual(shapes(model).markHides.of(7).map((a) => Object.keys(a.lists).join("+")), ["ownNew", "ownOpen", "", "", "", "", "ownOpen"]);
    // the walk of a five-word path with the root's lists in use: the planner's E is the model's prediction of the composite
    const walk = shaped.map((a, j) => (j === 0 ? { ...a, lists: firstListsOf(model, null, 2, 2) } : a));
    assert.deepEqual(walk[0].lists, {});
    const v = p.validation.find((x) => x.key === "validate marks of a new 5-word path");
    assert.ok(v, `${s}: the walk composite is validated`);
    assert.ok(Math.abs((!isSplit(s) ? v.predicted : v.predictedExecutionGas) - pl.check(walk).E) <= 4, `${s}: the planner's E is the model's prediction up to rounding`);
  }
});

test("the planner refuses a work model of another formula", () => {
  const m = formula3();
  m.profiles[PRAGUE].floor.workModel.formulaVersion = 2;
  assert.throws(() => plannerAt(m, PRAGUE), /formula 3/);
});

test("the quote is the kernel's formula (design §10.4, formula 3) on a hand-computed publication", () => {
  const model = formula3();
  for (const s of schedules(model)) {
    const { workModel: w, limits: l, types } = model.profiles[s].floor;
    const acts = [
      { kind: "create" },
      { kind: "publish", shape: "files-child/1 form 0", bytes: 100, fresh: true },
      { kind: "publish", shape: "files-bytes/1", bytes: 64, fresh: false },
      { kind: "bind", cost: "bindHeadFresh", first: true },
      { kind: "bind", cost: "bindHeadRebind", first: false },
    ];
    const t = types["files-child/1"];
    // the existing files-bytes/1 pays freshPerPublishExisting; the first HEAD statement the first row, the HEAD
    // re-bind the re-bind row
    // both HEAD statements also pay generation 1's HEAD surcharge (the all-authors list) of their class
    assert.equal(w.surchargePurpose, PURPOSE.HEAD, "generation 1 surcharges HEAD");
    const fresh10 = w.freshPerPublication + w.freshPerPublishFresh + w.freshPerDigestSpec * t.specs + w.freshPerRef * t.refs + w.freshPerRef * types["files-bytes/1"].refs + w.freshPerPublishExisting + w.freshPerBindFirst + w.freshPerRebind + w.surchargeFreshFirst + w.surchargeFreshRebind;
    const rw10 = w.rwPerPublication + 2 * w.rwPerPublish + w.rwPerBindFirst + w.rwPerRebind + w.surchargeRwFirst + w.surchargeRwRebind;
    const fresh = Math.ceil(fresh10 / 10);
    const rw = Math.ceil(rw10 / 10);
    const q = plannerAt(model, s).quote(acts);
    assert.equal(q.freshSlots, fresh);
    assert.equal(q.rewrites, rw);
    assert.equal(q.prefixFloor, w.computeBase + 5 * w.computePerAction + w.computePerBindFirst + w.computePerRebind + w.surchargeComputeFirst + w.surchargeComputeRebind + fresh * l.floorFreshGas + rw * l.floorRewriteGas);
    assert.equal(q.finalReserve, w.finalComputeBase + 2 * w.finalComputePerBind + 2 * w.finalComputePerPublish);
  }
});

test("the surcharge charges its purpose only, and every WITHDRAW after the first pays the later row", () => {
  const model = withoutSurcharge();
  for (const s of schedules(model)) {
    const w = model.profiles[s].floor.workModel;
    const plain = plannerAt(model, s);
    const tag = [{ kind: "bind", cost: "unbindTagLone", first: true }, { kind: "bind", cost: "unbindTag", first: false }];
    const head = [{ kind: "bind", cost: "bindHeadFresh", first: true }, { kind: "bind", cost: "bindHeadRebind", first: false }];
    const m = withoutSurcharge();
    Object.assign(m.profiles[s].floor.workModel, {
      surchargePurpose: PURPOSE.HEAD, surchargeFreshFirst: 10, surchargeRwFirst: 10, surchargeComputeFirst: 4500,
      surchargeFreshRebind: 0, surchargeRwRebind: 0, surchargeComputeRebind: 0,
      surchargeFreshLater: 0, surchargeRwLater: 10, surchargeComputeLater: 10_000,
    });
    const sur = plannerAt(m, s);
    assert.deepEqual(sur.quote(tag), plain.quote(tag), `${s}: TAG statements pay nothing for a HEAD surcharge`);
    const a = plain.quote(head);
    const b = sur.quote(head);
    assert.equal(b.freshSlots - a.freshSlots, 1);
    assert.equal(b.rewrites - a.rewrites, 1, "the re-bind's surcharge share is zero");
    const l = model.profiles[s].floor.limits;
    assert.equal(b.prefixFloor - a.prefixFloor, l.floorFreshGas + l.floorRewriteGas + 4500);
    const mask = [{ kind: "bind", cost: "unbindTag", first: false, purpose: PURPOSE.HEAD }];
    assert.equal(sur.quote(mask).prefixFloor - plain.quote(mask).prefixFloor, l.floorRewriteGas + 10_000, `${s}: a HEAD mask pays the later share`);
    // withdraws: the first pays computePerAction only, every later one the later row
    const one = plain.quote([{ kind: "withdraw" }]);
    const two = plain.quote([{ kind: "withdraw" }, { kind: "withdraw" }]);
    assert.equal(two.prefixFloor - one.prefixFloor, w.computePerAction + w.computePerBindLater
      + (two.freshSlots - one.freshSlots) * l.floorFreshGas + (two.rewrites - one.rewrites) * l.floorRewriteGas);
  }
});

test("the surcharge applies on plain equality with surchargePurpose, zero included, as the kernel compares them", () => {
  // LedgerIngress._foldOne: `a.purpose == bytes32(_w(wm, W_SURCHARGE_PURPOSE))`, no special case for zero. A statement's
  // purpose is never zero (the kernel refuses it, E_SHAPE(leaf, 1): test/unit/kernel/Shape.t.sol
  // test_missing_required_field_is_E_SHAPE_1_for_every_kind, for a BIND, an UNBIND and a RELEASE), so a zero
  // surchargePurpose surcharges nothing that can be admitted; the planner still compares exactly as the kernel does.
  for (const s of schedules(withoutSurcharge())) {
    const m = withoutSurcharge();
    Object.assign(m.profiles[s].floor.workModel, { surchargeFreshFirst: 10, surchargeRwFirst: 10, surchargeComputeFirst: 7_000 });
    const pl = plannerAt(m, s);
    const plain = plannerAt(withoutSurcharge(), s);
    const zero = [{ kind: "bind", cost: "bindTagFresh", first: true, purpose: ZERO }];
    const tag = [{ kind: "bind", cost: "bindTagFresh", first: true }];
    const l = m.profiles[s].floor.limits;
    assert.equal(pl.quote(zero).prefixFloor - plain.quote(zero).prefixFloor, l.floorFreshGas + l.floorRewriteGas + 7_000, `${s}: a zero purpose equals a zero surchargePurpose`);
    assert.deepEqual(pl.quote(tag), plain.quote(tag), `${s}: a real purpose never equals a zero surchargePurpose`);
  }
});

test("V adds the two 63/64 steps, the dispatch overhead, the final reserve and the kernel tail", () => {
  const model = formula3();
  const f = model.profiles[PRAGUE].floor;
  const pl = plannerAt(model, PRAGUE);
  const P = 1_000_000;
  const need = Math.ceil(((Math.ceil((P * 64) / 63) + f.dispatchOverhead) * 64) / 63);
  assert.ok(Math.abs(pl.prefixNeed(P) - need) <= 1);
  const q = { prefixFloor: P, finalReserve: 63_000 };
  assert.equal(pl.visible(0, 5_000_000, q), 5_000_000 + pl.prefixNeed(P) + 64_000 + f.limits.kernelTail);
  assert.equal(pl.visible(9_000_000, 0, q), 9_000_000 + 64_000 + f.limits.kernelTail, "E dominates when the floor is small");
});

test("the roll-up rule is read from the model's lists", () => {
  const model = committed();
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 10].map((n) => listState(model, "posting", n)), ["new", "open", "inside", "inside", "inside", "open", "inside", "open"]);
  const other = { ...model, lists: { ...model.lists, posting: { new: { entries: [0] }, open: { entriesMultipleOf: 2 } } } };
  assert.deepEqual([0, 1, 2, 3].map((n) => listState(other, "posting", n)), ["new", "inside", "open", "inside"]);
  const deep = shapes(model).firstTagsDepth8New.of(3).map((a) => Object.keys(a.levels).sort().join());
  // tag j finds j entries in every roll-up: empty is a new level; one entry is an existing level whose append opens a word
  assert.deepEqual(deep, ["mineNew,sharedNew", "mineExisting,sharedExisting", "mineExisting,sharedExisting"]);
  const firsts = shapes(model).firstTagsDepth8New.of(3).map((a) => a.lists);
  assert.deepEqual(firsts, [{ ownNew: 1, postingNew: 1 }, { ownOpen: 1, postingOpen: 1 + 14 }, {}]);
});

/** The statements about topics (design §12.5) and the model rows they are priced by (tools/gas-model.mjs ACTIONS). */
const STATEMENTS = {
  bindPropertyFresh: true, bindPropertyRebind: false, unbindProperty: false, releaseProperty: false,
  bindSameFreshWord: true, bindSameFreshPath: true, unbindSame: false, releaseSame: false, restoreSame: false,
  bindBroaderFresh: true, unbindBroader: false, releaseBroader: false, restoreBroader: false,
};

test("labels, SAME and BROADER statements are priced from the model alone, on every schedule", () => {
  const model = freeze(formula3());
  for (const s of schedules(model)) {
    const p = model.profiles[s];
    const exec = !isSplit(s) ? p.constants : p.split.executionGas;
    const pl = plannerAt(model, s);
    for (const [cost, first] of Object.entries(STATEMENTS)) {
      for (const c of [p.constants, exec, p.floor.kernel]) assert.ok(Number.isInteger(c[cost]), `${s}: ${cost}`);
      // a later statement in a short list (the list tiers: these rows are measured at distinct subjects, so they are
      // their own new-place rows)
      const act = { kind: "bind", cost, first, ...(first ? {} : { firstAtPlace: true, entries: 1 }) };
      // priced by its own row (no <cost>NewPlace row), and a one-entry list takes no probe (floor(log2(1)) = 0)
      assert.equal(laterKey((k) => k in exec, act, model.laterLists), cost, `${s}: ${cost} is its own row`);
      const one = pl.check([act]);
      assert.ok(one.fits, `${s} ${cost}`);
      // one statement alone: its row, its own first use, and the first use every indexed action and every bind shares
      const alone = (c) => c.fixed + c[cost] + c.first[cost] + c.first.anyIndexed + c.first.anyBind;
      assert.equal(one.E, alone(exec), `${s}: E of ${cost}`);
      assert.equal(one.K, alone(p.floor.kernel), `${s}: K of ${cost}`);
    }
    // a label with its text (EfsTopics.label) composes the text/1 publish row and the first PROPERTY statement
    const label = [{ kind: "publish", shape: "text/1", bytes: 24, fresh: true }, { kind: "bind", cost: "bindPropertyFresh", first: true }];
    const c = pl.check(label);
    const f = exec.first;
    assert.equal(c.E, Math.round(exec.fixed + exec.publishNew["text/1"] + exec.perWord + exec.perByte * 24 + exec.bindPropertyFresh
      + f.publishNew["text/1"] + f.bindPropertyFresh + f.anyIndexed + f.anyPublish + f.anyBind));
    const v = p.validation.find((x) => x.key === "validate label new text");
    assert.ok(v, `${s}: the label composite is validated`);
    // the composite's own list facts (its text's record lists as the suite found them) are the planner's `lists`
    const withLists = pl.check([{ ...label[0], lists: v.lists }, label[1]]);
    assert.ok(Math.abs((!isSplit(s) ? v.predicted : v.predictedExecutionGas) - withLists.E) <= 4, `${s}: the planner's E is the model's prediction up to rounding`);
  }
});

test("the Realm limits refuse before gas", () => {
  const model = formula3();
  const pl = plannerAt(model, PRAGUE);
  const create = { kind: "create" };
  assert.equal(pl.check(Array(model.planning.limits.maxActions + 1).fill(create)).refused, "maxActions");
  assert.equal(pl.check([]).refused, "empty");
  const big = { kind: "publish", shape: "files-bytes/1", bytes: 8192, fresh: true };
  assert.equal(pl.check([big, big, big]).refused, "maxBodyBytesPerPublication");
});

test("test/vectors/floor-plan.json is the rule's verdict on the committed model", () => {
  const model = committed();
  const have = JSON.parse(readFileSync(join(root, "test/vectors/floor-plan.json"), "utf8"));
  assert.deepEqual(have, JSON.parse(JSON.stringify(planVectors(model))));
});

test("the stated maximum errors: all gas on every schedule, execution gas on amsterdam as its own field, each with its composite, and the bounds", () => {
  const model = committed();
  const pct = (pred, meas) => Number((((pred - meas) / meas) * 100).toFixed(2)) + 0; // + 0: JSON writes -0 as 0
  const worst = (rows, field) => rows.reduce((a, v) => (Math.abs(v[field]) > Math.abs(a[field]) ? v : a));
  const under = (rows, field) => { const v = rows.reduce((a, x) => (x[field] < a[field] ? x : a)); return v[field] < 0 ? [Number((-v[field]).toFixed(2)), v.key] : [0, null]; };
  for (const s of schedules(model)) {
    const p = model.profiles[s];
    for (const v of p.validation) assert.equal(v.errorPercent, pct(v.predicted, v.measured), `${s} ${v.key}: errorPercent is all gas`);
    // the maxima count every composite within the claim; beyondClaim ones are listed and excluded (maximaExcludeStates)
    const excluded = p.maximaExcludeStates ?? [];
    const rows = p.validation.filter((v) => !excluded.includes(v.state));
    if (model.laterLists) {
      assert.deepEqual(excluded, ["beyondClaim", "midList", "wideWords"], `${s}: beyondClaim, midList and wideWords are excluded`);
      // wideWords: priced by an upper bound; the over-prediction stated on its own, no word under-predicted beyond the headroom
      const wide = p.validation.filter((v) => v.state === "wideWords");
      assert.ok(wide.length >= 20, `${s}: at least twenty words of different shapes`);
      for (const v of wide) assert.ok(-v.errorPercent <= model.planning.headroomPercent, `${s} ${v.key}: a wide word is not under-predicted beyond the headroom`);
      assert.equal(p.wideWords.maxOverGas, Math.max(...wide.map((v) => v.predicted - v.measured)), `${s}: wideWords.maxOverGas`);
      assert.equal(p.wideWords.minOverGas, Math.min(...wide.map((v) => v.predicted - v.measured)), `${s}: wideWords.minOverGas`);
      assert.ok(p.validation.some((v) => v.state === "beyondClaim"), `${s}: the beyond-the-claim composites are still reported`);
      // midList: its over-prediction stated on its own, its under-prediction held to the headroom
      const mid = p.validation.filter((v) => v.state === "midList");
      assert.ok(mid.length >= 4, `${s}: the mid-list composites are reported`);
      const midOver = (field) => { const v = mid.reduce((a, x) => (x[field] > a[field] ? x : a)); return [Number(v[field].toFixed(2)), v.key]; };
      assert.deepEqual([p.maxMidListOverErrorPercent, p.maxMidListOverErrorComposite], midOver("errorPercent"), `${s}: maxMidListOverErrorPercent`);
      if (isSplit(s)) assert.deepEqual([p.maxMidListOverExecutionErrorPercent, p.maxMidListOverExecutionErrorComposite], midOver("executionErrorPercent"), `${s}: maxMidListOverExecutionErrorPercent`);
      for (const v of mid) {
        assert.ok(-v.errorPercent <= model.planning.headroomPercent, `${s} ${v.key}: a midList composite is not under-predicted beyond the headroom`);
        if (isSplit(s)) assert.ok(-v.executionErrorPercent <= model.planning.headroomPercent, `${s} ${v.key}: nor on execution gas`);
      }
      // the guarded composites are counted in the stated maxima, except those in a mid-sized list
      for (const v of p.validation.filter((x) => /^validate guarded/.test(x.key))) assert.ok(v.state === "guarded" || v.state === "midList", `${s} ${v.key}: state ${v.state}`);
      assert.deepEqual([p.maxUnderErrorPercent, p.maxUnderErrorComposite], under(rows, "errorPercent"), `${s}: maxUnderErrorPercent names the largest under-prediction`);
      assert.ok(p.maxUnderErrorPercent <= model.planning.headroomPercent, `${s}: the all-gas under-prediction is inside the headroom`);
      if (isSplit(s)) {
        assert.deepEqual([p.maxUnderExecutionErrorPercent, p.maxUnderExecutionErrorComposite], under(rows, "executionErrorPercent"), `${s}: maxUnderExecutionErrorPercent`);
        assert.ok(p.maxUnderExecutionErrorPercent <= model.planning.headroomPercent, `${s}: the execution-gas under-prediction (the cap condition's) is inside the headroom`);
      } else assert.equal(p.maxUnderExecutionErrorPercent, undefined);
    }
    const all = worst(rows, "errorPercent");
    assert.equal(p.maxAbsErrorPercent, Math.abs(all.errorPercent), `${s}: maxAbsErrorPercent`);
    assert.equal(p.maxAbsErrorComposite, all.key, `${s}: maxAbsErrorComposite names the composite that sets it`);
    const over = (field) => { const v = rows.reduce((a, x) => (x[field] > a[field] ? x : a)); return v[field] > 0 ? [Number(v[field].toFixed(2)), v.key] : [0, null]; };
    assert.deepEqual([p.maxOverErrorPercent, p.maxOverErrorComposite], over("errorPercent"), `${s}: maxOverErrorPercent names the largest over-prediction`);
    assert.equal(p.maxAbsErrorPercent, Math.max(p.maxUnderErrorPercent, p.maxOverErrorPercent), `${s}: maxAbsErrorPercent is the larger of under and over`);
    if (!isSplit(s)) {
      // prague: the cap counts all gas, so over- and under-predictions of all gas are bounds
      assert.ok(p.maxAbsErrorPercent <= model.planning.headroomPercent, `${s}: the all-gas maximum is inside the headroom`);
      assert.equal(p.maxAbsExecutionErrorPercent, undefined, "prague has one figure: the cap counts all gas there");
      continue;
    }
    for (const v of p.validation) assert.equal(v.executionErrorPercent, pct(v.predictedExecutionGas, v.measuredExecutionGas), `${s} ${v.key}: executionErrorPercent`);
    const ex = worst(rows, "executionErrorPercent");
    assert.equal(p.maxAbsExecutionErrorPercent, Math.abs(ex.executionErrorPercent), `${s}: maxAbsExecutionErrorPercent`);
    assert.equal(p.maxAbsExecutionErrorComposite, ex.key, `${s}: maxAbsExecutionErrorComposite`);
    assert.ok(p.maxAbsExecutionErrorPercent <= model.planning.headroomPercent, `${s}: the execution-gas maximum (the cap condition's) is inside the headroom`);
    assert.deepEqual([p.maxOverExecutionErrorPercent, p.maxOverExecutionErrorComposite], over("executionErrorPercent"), `${s}: maxOverExecutionErrorPercent`);
    // amsterdam all gas: each composite inside its own bound (15% + its later statements' fresh-slot state gas)
    for (const v of rows) assert.ok(v.errorPercent <= v.allGasOverBoundPercent, `${s} ${v.key}: all-gas over-prediction ${v.errorPercent}% inside its bound ${v.allGasOverBoundPercent}%`);
    assert.match(model.planning.headroomCovers, /maxUnderExecutionErrorPercent/, "headroomCovers names the figure the cap condition is tested against on amsterdam");
    assert.match(model.planning.headroomCovers, /maxUnderErrorPercent/, "headroomCovers names the figure the cap condition is tested against on prague");
  }
});

test("the list tiers (laterLists): which row prices a later statement", () => {
  const lists = { shortTierMaxEntries: 48, claimEntries: 1024 };
  const c = { unbindTag: 1, unbindTagNewPlace: 2, unbindTagLongNewPlace: 3, unbindTagLongSamePlace: 4, unbindProperty: 5, unbindPropertyLongNewPlace: 6, unbindPropertyLongSamePlace: 7, bindFolderRebind: 8, bindFolderRebindNewPlace: 9, bindHeadRebind: 10 };
  const key = (a) => laterKey((k) => k in c, { kind: "bind", first: false, ...a }, lists);
  // short tier: a known count of at most 48
  assert.equal(key({ cost: "unbindTag", firstAtPlace: true, entries: 48 }), "unbindTagNewPlace");
  assert.equal(key({ cost: "unbindTag", firstAtPlace: false, entries: 1 }), "unbindTag");
  assert.equal(key({ cost: "unbindProperty", firstAtPlace: true, entries: 3 }), "unbindProperty", "a row measured at distinct subjects is its own new-place row");
  // long tier: more than 48, a count above the claim (still the 1,024 rows: the claim's cap, not a third tier), or unknown
  for (const entries of [49, 1025, 5000, undefined]) {
    assert.equal(key({ cost: "unbindTag", firstAtPlace: true, entries }), "unbindTagLongNewPlace");
    assert.equal(key({ cost: "unbindTag", firstAtPlace: false, entries }), "unbindTagLongSamePlace");
  }
  // omitted firstAtPlace is the dearer reading
  assert.equal(key({ cost: "unbindTag" }), "unbindTagLongNewPlace");
  assert.equal(key({ cost: "unbindTag", entries: 2 }), "unbindTagNewPlace");
  // re-binds never search the list: no tier, only their own new-place row when the model carries one
  assert.equal(key({ cost: "bindFolderRebind", firstAtPlace: true }), "bindFolderRebindNewPlace");
  assert.equal(key({ cost: "bindFolderRebind", firstAtPlace: false, entries: 4096 }), "bindFolderRebind");
  assert.equal(key({ cost: "bindHeadRebind", firstAtPlace: true }), "bindHeadRebind");
  // first statements are never tiered, and a model without laterLists prices by the row
  assert.equal(laterKey((k) => k in c, { cost: "unbindTag", first: true }, lists), "unbindTag");
  assert.equal(laterKey((k) => k in c, { cost: "unbindTag", first: false }, undefined), "unbindTag");
});

test("every list-tier row of the model comes in pairs and the planner reads the tier from the model", (t) => {
  const model = committed();
  if (!model.laterLists) return t.skip("the committed gas/model.json predates the list tiers (regenerate with pnpm run gas:model)");
  assert.equal(model.laterLists.shortTierMaxEntries, 48);
  assert.equal(model.laterLists.claimEntries, 1024);
  for (const s of schedules(model)) {
    const p = model.profiles[s];
    const exec = !isSplit(s) ? p.constants : p.split.executionGas;
    for (const c of [p.constants, exec, p.floor.kernel]) {
      for (const k of Object.keys(c).filter((x) => x.endsWith("LongNewPlace"))) {
        const row = k.slice(0, -"LongNewPlace".length);
        assert.ok(Number.isInteger(c[row]) && Number.isInteger(c[`${row}LongSamePlace`]), `${s}: ${row} has its row and both long rows`);
      }
    }
    const pl = plannerAt(model, s);
    // one mask alone: E less fixed and the first use every indexed action and every bind shares
    const one = (a) => pl.check([{ kind: "bind", cost: "unbindTag", first: false, ...a }]).E - exec.fixed - exec.first.anyIndexed - exec.first.anyBind;
    // short tier: the new-place row and its first use, and one probe for a two-entry list (floor(log2(2)) = 1)
    assert.equal(one({ firstAtPlace: true, entries: 2 }), exec.unbindTagNewPlace + exec.first.unbindTagNewPlace + exec.laterProbe);
    assert.equal(one({ firstAtPlace: true }), exec.unbindTagLongNewPlace + exec.first.unbindTagLongNewPlace, "an unknown count is priced at the claim, with no probe term");
  }
});

// ---- first use and the later probe (gas/model.json method.firstUse, laterLists.probeRule) ---------------------------

/** A `first` object whose terms are distinct powers of ten, so every sum names the terms it counted. */
const FIRST = {
  anyIndexed: 1, anyPublish: 10, anyBind: 100,
  publishNew: { "files-bytes/1": 1_000, "files-root/1 form 0": 10_000 },
  publishExisting: 100_000, reuse: 1_000_000, bindHeadFresh: 10_000_000, unbindTag: 100_000_000, withdraw: 1_000_000_000,
};

test("firstClass: CREATE has none, WITHDRAW is indexed only, every PUBLISH and REUSE is publish, every statement is bind", () => {
  assert.equal(firstClass("create"), null);
  assert.equal(firstClass("withdraw"), "indexed");
  for (const k of ["publishNew files-bytes/1", "publishNew files-child/1 form 0", "publishExisting", "reuse"]) assert.equal(firstClass(k), "publish", k);
  for (const k of ["bindHeadFresh", "bindHeadRebind", "unbindTag", "releaseFolder", "restoreTagLongSamePlace", "unbindTagNewPlace"]) assert.equal(firstClass(k), "bind", k);
});

test("firstUse counts each distinct key once and each shared term once per publication", () => {
  assert.equal(firstUse(FIRST, []), 0, "no actions: nothing");
  assert.equal(firstUse(FIRST, ["create"]), 0, "CREATE alone adds nothing: fixed is its own");
  assert.equal(firstUse(FIRST, ["create", "create", "create"]), 0);
  // a repeated key is counted once, and so is its class's shared term
  assert.equal(firstUse(FIRST, ["publishNew files-bytes/1", "publishNew files-bytes/1", "publishNew files-bytes/1"]), 1_000 + 1 + 10);
  assert.equal(firstUse(FIRST, ["unbindTag", "unbindTag"]), 100_000_000 + 1 + 100);
  // a PUBLISH and a bind: both own terms, and anyIndexed, anyPublish and anyBind once each
  assert.equal(firstUse(FIRST, ["create", "publishNew files-root/1 form 0", "bindHeadFresh"]), 10_000 + 10_000_000 + 1 + 10 + 100);
  // two PUBLISH kinds and two statement kinds still share each term once
  assert.equal(firstUse(FIRST, ["publishNew files-bytes/1", "publishNew files-root/1 form 0", "bindHeadFresh", "unbindTag", "bindHeadFresh"]),
    1_000 + 10_000 + 10_000_000 + 100_000_000 + 1 + 10 + 100);
  // a repeat PUBLISH and a REUSE are publish-class kinds of their own
  assert.equal(firstUse(FIRST, ["publishExisting", "reuse"]), 100_000 + 1_000_000 + 1 + 10);
  // WITHDRAW alone: its own term and anyIndexed, no anyPublish and no anyBind
  assert.equal(firstUse(FIRST, ["withdraw"]), 1_000_000_000 + 1);
  assert.equal(firstUse(FIRST, ["withdraw", "withdraw", "create"]), 1_000_000_000 + 1);
  // terms may be negative and are added as they are
  assert.equal(firstUse({ ...FIRST, anyIndexed: -5, bindHeadFresh: -20 }, ["bindHeadFresh"]), -20 - 5 + 100);
  // a key with no term is refused, never priced at zero
  assert.throws(() => firstUse(FIRST, ["bindFolderRebind"]), /no first-use term for bindFolderRebind/);
  assert.throws(() => firstUse(FIRST, ["publishNew topic/1"]), /no first-use term for publishNew topic\/1/);
});

test("every constants key a planner can price by has a first-use term, in every constants object of the committed model", () => {
  const model = committed();
  const NOT_ACTIONS = new Set(["fixed", "perWord", "perByte", "publishNew", "first", "laterProbe", "firstWriteSurcharge", "tagLevel", "lists", "wordRule", "historyWordOpen", "create"]);
  for (const s of schedules(model)) {
    const p = model.profiles[s];
    const objs = { constants: p.constants, kernel: p.floor.kernel, ...(p.split ? { executionGas: p.split.executionGas, stateGas: p.split.stateGas } : {}) };
    for (const [name, c] of Object.entries(objs)) {
      for (const t of ["anyIndexed", "anyPublish", "anyBind"]) assert.ok(Number.isFinite(c.first[t]), `${s} ${name}: first.${t}`);
      assert.ok(Number.isFinite(c.laterProbe), `${s} ${name}: laterProbe`);
      for (const shape of Object.keys(c.publishNew)) assert.ok(Number.isFinite(c.first.publishNew[shape]), `${s} ${name}: first.publishNew[${shape}]`);
      for (const k of Object.keys(c).filter((x) => !NOT_ACTIONS.has(x))) assert.ok(Number.isFinite(c.first[k]), `${s} ${name}: first.${k}`);
    }
  }
});

test("laterProbes: floor(log2(entries)) for a short-tier later statement of a row that searches the list, else 0", () => {
  const model = committed();
  const c = model.profiles[PRAGUE].constants;
  const has = (k) => k in c;
  const lists = model.laterLists;
  assert.equal(lists.shortTierMaxEntries, 48);
  const mask = (entries, extra = {}) => laterProbes(has, { kind: "bind", cost: "unbindTag", first: false, entries, ...extra }, lists);
  // exact values
  const exact = { 1: 0, 2: 1, 3: 1, 4: 2, 7: 2, 8: 3, 31: 4, 32: 5, 48: 5 };
  for (const [n, want] of Object.entries(exact)) assert.equal(mask(Number(n)), want, `entries ${n}`);
  // every short-tier count: 0, 1, 1, 2, ..., 5
  for (let n = 1; n <= 48; n++) assert.equal(mask(n), Math.floor(Math.log2(n)), `entries ${n}`);
  // the place does not matter: the search runs at the first statement at a place and at every later one
  assert.equal(mask(8, { firstAtPlace: false }), 3);
  // no term: a first statement, a re-bind (no list-tier rows), an unknown or out-of-range count, the long tier
  assert.equal(laterProbes(has, { kind: "bind", cost: "unbindTag", first: true, entries: 8 }, lists), 0, "a first statement");
  assert.ok(!has("bindTagNumberChangeLongNewPlace"), "a re-bind has no list-tier rows");
  assert.equal(laterProbes(has, { kind: "bind", cost: "bindTagNumberChange", first: false, entries: 8 }, lists), 0, "a re-bind never searches");
  for (const entries of [undefined, 0, -1, 2.5, 49, 64, 1024, 5000]) assert.equal(mask(entries), 0, `entries ${entries}`);
  assert.equal(laterProbes(has, { kind: "bind", cost: "unbindTag", first: false, entries: 8 }, undefined), 0, "a model without laterLists");
});

test("end to end: E and K of a mixed publication are the hand-computed sums of the committed constants, on every schedule", () => {
  const model = committed();
  const acts = [
    { kind: "create" },
    { kind: "publish", shape: "files-root/1 form 0", bytes: 100, fresh: true },
    { kind: "publish", shape: "files-root/1 form 0", bytes: 100, fresh: true }, // the same key again: no second first use
    { kind: "publish", shape: "files-name/3", bytes: 12, fresh: true },
    { kind: "publish", shape: "files-bytes/1", bytes: 64, fresh: false },
    { kind: "bind", cost: "bindHeadFresh", first: true },
    { kind: "bind", cost: "bindFolderFreshFile", first: true },
    { kind: "bind", cost: "unbindTag", first: false, firstAtPlace: true, entries: 5 }, // unbindTagNewPlace, 2 probes
    { kind: "bind", cost: "unbindTag", first: false, firstAtPlace: false, entries: 5 }, // unbindTag, 2 probes
    { kind: "withdraw" },
  ];
  const sum = (c) => {
    const f = c.first;
    const rows = c.fixed + c.create + 2 * (c.publishNew["files-root/1 form 0"] + c.perWord * 4 + c.perByte * 100)
      + c.publishNew["files-name/3"] + c.perWord * 1 + c.perByte * 12 + c.publishExisting
      + c.bindHeadFresh + c.bindFolderFreshFile + c.unbindTagNewPlace + c.unbindTag + c.withdraw;
    const first = f.publishNew["files-root/1 form 0"] + f.publishNew["files-name/3"] + f.publishExisting
      + f.bindHeadFresh + f.bindFolderFreshFile + f.unbindTagNewPlace + f.unbindTag + f.withdraw
      + f.anyIndexed + f.anyPublish + f.anyBind;
    return { total: rows + first + c.laterProbe * (2 + 2), first };
  };
  for (const s of schedules(model)) {
    const p = model.profiles[s];
    const exec = !isSplit(s) ? p.constants : p.split.executionGas;
    const got = plannerAt(model, s).check(acts);
    const [e, k] = [sum(exec), sum(p.floor.kernel)];
    assert.notEqual(e.first, 0, `${s}: the first-use terms are not zero, so the test tells the formulas apart`);
    assert.ok(exec.laterProbe > 0, `${s}: the probe term is not zero on E`);
    assert.equal(got.E, Math.round(e.total), `${s}: E`);
    assert.equal(got.K, Math.round(k.total), `${s}: K`);
  }
});

test("deepestPaths: per schedule and case the deepest one-statement path the rule plans, one word more refused for gas", () => {
  const model = committed();
  const deep = deepestPaths(model);
  assert.deepEqual(Object.keys(deep), schedules(model));
  for (const s of schedules(model)) {
    const pl = plannerAt(model, s);
    const c = !isSplit(s) ? model.profiles[s].constants : model.profiles[s].split.executionGas;
    assert.deepEqual(Object.keys(deep[s]), Object.keys(DEPTH_CASES));
    for (const [name, row] of Object.entries(deep[s])) {
      const d = DEPTH_CASES[name];
      const one = (depth) => [{ kind: "bind", cost: d.cost, first: true, levels: Object.fromEntries(d.levels.map((k) => [k, depth - 1])) }];
      const at = pl.check(one(row.depth));
      assert.ok(at.fits, `${s} ${name}: depth ${row.depth} is planned`);
      assert.deepEqual({ E: row.E, K: row.K, V: row.V, budget: row.budget }, { E: at.E, K: at.K, V: at.V, budget: at.budget });
      // E by hand: the statement's row, its first use, and one tagLevel term of each kind per proper ancestor
      const perLevel = d.levels.reduce((x, k) => x + c.tagLevel[k], 0);
      assert.equal(row.E, Math.round(c.fixed + c[d.cost] + firstUse(c.first, [d.cost]) + perLevel * (row.depth - 1)), `${s} ${name}: E`);
      assert.ok(row.depth > 64 && row.depth < DEPTH_SEARCH_LIMIT, `${s} ${name}: past the measured 64 words and inside the search`);
      assert.equal(row.reachedSearchLimit, undefined);
      const next = pl.check(one(row.depth + 1));
      assert.equal(next.fits, false);
      assert.deepEqual(row.next, { depth: row.depth + 1, refused: "gas", E: next.E, K: next.K, V: next.V });
      // every statement of a path this deep is one action: no Realm limit is in the way, only gas
      assert.equal(next.refused, "gas");
    }
  }
  assert.deepEqual(planVectors(model).deepestPaths, deep, "the vectors carry it");
});

test("the history-word correction is symmetric and reads the row's measured position (laterRows)", () => {
  const laterRows = { rows: { opens: { revisionBefore: 1, opensHistoryWord: true, target: "neverBound" }, closed: { revisionBefore: 2, opensHistoryWord: false, target: "same" } } };
  // revision before 1 or a positive multiple of 5 opens a word
  assert.deepEqual([0, 1, 2, 4, 5, 6, 10, 15].map(opensHistoryWord), [false, true, false, false, true, false, true, true]);
  assert.equal(historyWordAdds(laterRows, "opens", undefined), 0, "no revisionBefore: the row as it is");
  assert.equal(historyWordAdds(laterRows, "opens", 1), 0);
  assert.equal(historyWordAdds(laterRows, "opens", 2), -1, "the row opened a word, this position does not: subtract");
  assert.equal(historyWordAdds(laterRows, "opens", 5), 0);
  assert.equal(historyWordAdds(laterRows, "closed", 2), 0);
  assert.equal(historyWordAdds(laterRows, "closed", 5), 1, "the row opened none, this position does: add");
  assert.equal(historyWordAdds(null, "closed", 5), 0, "a model without laterRows");
  assert.throws(() => historyWordAdds(laterRows, "missing", 5), /laterRows has no missing/);
});

test("every later row of the committed model states its measured position, and the symmetric correction prices from the model", () => {
  const model = committed();
  if (!model.laterRows) return; // a model before the list release
  for (const s of schedules(model)) {
    const c = model.profiles[s].constants;
    for (const k of Object.keys(model.laterRows.rows)) assert.ok(k in c, `${s}: laterRows names ${k}, a constant`);
    for (const k of Object.keys(c).filter((k) => /^(unbind|release|restore)(Tag|Folder|Property|Same|Broader|Head|Mark)|AfterNo|Rebind|NumberChange/.test(k) && !/^unbind(Tag|Mark)Lone/.test(k))) {
      assert.ok(k in model.laterRows.rows, `${s}: ${k} has a measured position`);
    }
    const pl = plannerAt(model, s);
    const exec = !isSplit(s) ? c : model.profiles[s].split.executionGas;
    // the symmetric correction on a yes after a lone no at revision 2 (no → release → yes)
    const yes = (revisionBefore) => [{ kind: "bind", cost: "bindTagAfterNo", first: false, entries: 1, revisionBefore }];
    assert.equal(pl.check(yes(2)).E - pl.check(yes(1)).E, 0 - exec.historyWordOpen + 0, `${s}: revision 2 subtracts one history word`);
  }
});

// ---- guarded publications (design §5.1; profiles.<schedule>.guard) --------------------------------------------------

const GUARD = { principals: 2, positions: 3, written: 1, writtenUnread: 1, twoWords: 2, oneWord: 2 };

test("the guard's terms: guardCost is the model's formula, guardBytes the read set's encoding, and the head counts must sum to n·m", () => {
  const g = { guardFixed: 1000, guardPrincipal: 10, guardPosition: 20, guardHeadWritten: 3, guardHeadWrittenUnread: 5, guardHeadTwoWords: 7, guardHeadOneWord: 11, guardMemoryQuadratic: 0.5 };
  const x = 2 + 3 + 3 * 6;
  assert.equal(guardCost(g, GUARD), 1000 + 10 + 2 * 20 + 3 + 5 + 2 * 7 + 2 * 11 + 0.5 * x * x);
  assert.equal(guardBytes(GUARD), 224 + 32 * (2 + 3 + 6));
  assert.equal(guardBytes({ principals: 1, positions: 1 }), 320, "abi.encode(ReadSet) of one head is 10 words");
  assert.throws(() => guardCost(g, { ...GUARD, oneWord: 1 }), /must equal principals × positions/);
  assert.throws(() => guardCost(g, { ...GUARD, written: 4, oneWord: 0 }), /must equal principals × positions/);
  assert.throws(() => guardCost(g, { ...GUARD, twoWords: -1, oneWord: 5 }), /must be a count/);
  assert.throws(() => guardCost(g, { principals: 0, positions: 1 }), /at least one principal/);
});

test("a guard over the read-set limits is refused with its reason, as the kernel refuses it (E_READSET_SHAPE)", () => {
  const model = committed();
  for (const s of schedules(model)) {
    const pl = plannerAt(model, s);
    const L = model.planning.limits;
    assert.deepEqual([L.maxReadSetPrincipals, L.maxReadSetPositions, L.maxReadCount], [64, 128, 256]);
    const acts = [{ kind: "create" }];
    const g = (n, m) => ({ principals: n, positions: m, oneWord: n * m });
    assert.equal(pl.check(acts, { guard: g(64, 4) }).fits, true, `${s}: 64 × 4 = 256 heads is inside every limit`);
    assert.equal(pl.check(acts, { guard: g(65, 1) }).refused, "maxReadSetPrincipals");
    assert.equal(pl.check(acts, { guard: g(1, 129) }).refused, "maxReadSetPositions");
    assert.equal(pl.check(acts, { guard: g(64, 5) }).refused, "maxReadCount");
    assert.equal(pl.check(acts, { guard: g(3, 128) }).refused, "maxReadCount");
    assert.equal(pl.check(Array(65).fill({ kind: "create" }), { guard: g(1, 1) }).refused, "maxActions", "the Realm limits come first");
  }
});

test("a guarded plan is the unguarded plan of the same actions plus exactly the guard's terms in E and K, on both schedules", () => {
  const model = committed();
  for (const s of schedules(model)) {
    const p = model.profiles[s];
    const pl = plannerAt(model, s);
    const exec = !isSplit(s) ? p.guard.constants : p.guard.split.executionGas;
    assert.deepEqual(p.guard.kernel, exec, `${s}: the guard is kernel gas only (kernel = execution terms)`);
    if (isSplit(s)) for (const k of Object.keys(p.guard.constants)) assert.ok(Math.abs(p.guard.constants[k] - p.guard.split.executionGas[k] - p.guard.split.stateGas[k]) <= 1e-3 + 1, `${s}: ${k} = execution + state`);
    const acts = [{ kind: "publish", shape: "files-child/1 form 0", bytes: 114, fresh: true }, { kind: "bind", cost: "bindHeadRebind", first: false }];
    for (const guard of [GUARD, { principals: 64, positions: 1, written: 1, twoWords: 63 }, { principals: 2, positions: 128, twoWords: 256 }]) {
      const plain = pl.check(acts);
      const guarded = pl.check(acts, { guard });
      const ge = guardCost(exec, guard);
      const gk = guardCost(p.guard.kernel, guard);
      // a new PUBLISH and a re-bind (no new-place row, no list search: no probe term), each with its first use
      const estimate = (c) => c.fixed + c.publishNew["files-child/1 form 0"] + c.perWord * 4 + c.perByte * 114 + c.bindHeadRebind
        + c.first.publishNew["files-child/1 form 0"] + c.first.bindHeadRebind + c.first.anyIndexed + c.first.anyPublish + c.first.anyBind;
      assert.equal(guarded.E, Math.round(estimate(!isSplit(s) ? p.constants : p.split.executionGas) + ge), `${s}: E carries the guard once`);
      assert.equal(guarded.K, Math.round(estimate(p.floor.kernel) + gk), `${s}: K carries the guard once`);
      assert.ok(Math.abs(guarded.E - plain.E - ge) <= 1 && Math.abs(guarded.K - plain.K - gk) <= 1, `${s}: the difference is the guard's terms (rounding)`);
      for (const k of ["prefixFloor", "finalReserve", "freshSlots", "rewrites"]) assert.equal(guarded[k], plain[k], `${s}: the floor's quote does not change with a guard (${k})`);
      assert.equal(guarded.V, pl.visible(guarded.E, guarded.K, guarded), `${s}: V is the formula's on the guarded E and K`);
    }
  }
});

test("unguarded planning is unchanged: every unguarded shape plans with no guard, and the guard-free check ignores the guard terms", () => {
  const model = committed();
  const stripped = JSON.parse(JSON.stringify(model));
  for (const p of Object.values(stripped.profiles)) delete p.guard;
  for (const s of schedules(model)) {
    const a = plannerAt(model, s);
    const b = plannerAt(stripped, s);
    for (const [name, sh] of Object.entries(shapes(model))) {
      if (sh.guard) continue;
      const max = Math.floor(model.planning.limits.maxActions / sh.units);
      const k = a.largest(sh.of, max);
      assert.equal(k, b.largest(sh.of, max), `${s} ${name}: the same largest batch without the guard terms in the model`);
      assert.deepEqual(a.check(sh.of(k)), b.check(sh.of(k)), `${s} ${name}: the same verdict`);
    }
    assert.throws(() => b.check([{ kind: "create" }], { guard: { principals: 1, positions: 1, oneWord: 1 } }), /no .* guard terms/);
  }
});

test("every guarded shape has its unguarded twin, and the vectors carry each guard and its bytes", () => {
  const model = committed();
  const sh = shapes(model);
  const v = planVectors(model);
  for (const [name, s] of Object.entries(sh).filter(([, x]) => x.guard)) {
    const twin = name.replace(/(Lens.*)?Guarded.*$/, "");
    assert.ok(sh[twin] && !sh[twin].guard, `${name}: its unguarded twin ${twin}`);
    for (const schedule of schedules(model)) {
      const row = v.schedules[schedule][name];
      assert.deepEqual(row.guard, s.guard(row.k));
      assert.equal(row.guardBytes, guardBytes(row.guard));
      assert.ok(row.k <= v.schedules[schedule][twin].k || name === "createsGuarded1x128" || name === "createsGuarded2x128", `${schedule} ${name}: a guard never grows the batch`);
    }
  }
});
