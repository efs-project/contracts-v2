// SPDX-License-Identifier: MIT
// Tripwire for docs/design/first-statement-cost.md. The note quotes figures of one gas model, named in the note by its
// sha256 ("as of"). While the committed gas/model.json is that model, the quoted figures are checked to the unit. After
// a refit they are history and are not checked; what the note says about the model's shape is checked on every model:
// no term for the store's attach, and from efs-gas-model/4 the list terms and a first-write surcharge that agrees with
// the kernel's own.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const modelText = readFileSync(join(root, "gas/model.json"), "utf8");
const model = JSON.parse(modelText);
const note = readFileSync(join(root, "docs/design/first-statement-cost.md"), "utf8");
const asOf = note.match(/as of `gas\/model\.json` sha256\s+`([0-9a-f]{64})`/)?.[1];
const isNotesModel = createHash("sha256").update(modelText).digest("hex") === asOf;
const history = "the committed gas/model.json is not the one the note's figures are as of: they are history";

test("the note names the model its figures are as of", () => {
  assert.ok(asOf, "docs/design/first-statement-cost.md: no \"as of `gas/model.json` sha256 `<digest>`\" line");
});

test("the model has no term for the store's attach", () => {
  for (const [pair, p] of Object.entries(model.profiles)) {
    assert.equal(p.constants.storeAttach, undefined, pair);
  }
});

test("as of the note's model: firstWriteSurcharge is below the kernel's own figure by one list's 'one entry, not new'", (t) => {
  if (!isNotesModel) return t.skip(history);
  for (const pair of ["prague/prague", "shanghai/shanghai"]) {
    const p = model.profiles[pair];
    assert.equal(p.constants.firstWriteSurcharge, 11786, pair);
    assert.equal(p.floor.kernel.firstWriteSurcharge, 17088, pair);
  }
  const a = model.profiles["prague/amsterdam"];
  assert.equal(a.constants.firstWriteSurcharge, 85506);
  assert.equal(a.split.executionGas.firstWriteSurcharge, -12414);
  assert.equal(a.split.stateGas.firstWriteSurcharge, 97920);
  assert.equal(a.floor.kernel.firstWriteSurcharge, -12);
});

test("as of the note's model: the note quotes the model's rows as they are", (t) => {
  if (!isNotesModel) return t.skip(history);
  const p = model.profiles["prague/prague"].constants;
  // a lone first statement = fixed + the row + its first-use terms; the note's two modelled figures
  const lone = (row) => p.fixed + p[row] + p.first[row] + p.first.anyIndexed + p.first.anyBind;
  assert.equal(Math.round(lone("bindPropertyFresh")), 630027);
  assert.equal(Math.round(lone("bindTagFresh")), 705775);
  for (const figure of ["630,027", "705,775", "11,786", "85,506"]) assert.ok(note.includes(figure), figure);
});

test("from efs-gas-model/4: the list terms are in the model and the first-write surcharge agrees with the kernel's own", (t) => {
  if (!Object.values(model.profiles).every((p) => p.constants.lists)) return t.skip("a model before efs-gas-model/4: no constants.lists");
  assert.ok(note.includes("Since `efs-gas-model/4`"), "the note says what the model carries since efs-gas-model/4");
  for (const [pair, p] of Object.entries(model.profiles)) {
    for (const k of ["ownNew", "ownOpen", "postingNew", "postingOpen"]) assert.ok(Number.isFinite(p.constants.lists[k]), `${pair}: lists.${k}`);
  }
  // the kernel sets the author's nonce slot; the model's row is the same publication less its list terms, so the two
  // agree up to the difference between a list's opening at one entry and the fitted one (27 gas on prague)
  for (const pair of ["prague/prague", "shanghai/shanghai"]) {
    const p = model.profiles[pair];
    if (!p) continue;
    assert.ok(Math.abs(p.constants.firstWriteSurcharge - p.floor.kernel.firstWriteSurcharge) <= 100, `${pair}: firstWriteSurcharge ${p.constants.firstWriteSurcharge} against the kernel's ${p.floor.kernel.firstWriteSurcharge}`);
  }
});
