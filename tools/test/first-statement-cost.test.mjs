// SPDX-License-Identifier: MIT
// Tripwire for docs/design/first-statement-cost.md. The note says what the gas model does not yet carry for a lone
// first statement; these assertions hold while that is so. When the refit changes the model, this file fails: update
// the note's "what the model says today" figures and this file together.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const model = JSON.parse(readFileSync(join(root, "gas/model.json"), "utf8"));
const note = readFileSync(join(root, "docs/design/first-statement-cost.md"), "utf8");

test("the model has no term for the store's attach", () => {
  for (const [pair, p] of Object.entries(model.profiles)) {
    assert.equal(p.constants.storeAttach, undefined, pair);
  }
});

test("firstWriteSurcharge is below the kernel's own figure by one list's 'one entry, not new'", () => {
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

test("the note quotes the model's rows as they are", () => {
  const p = model.profiles["prague/prague"].constants;
  // a lone first statement = fixed + the row + its first-use terms; the note's two modelled figures
  const lone = (row) => p.fixed + p[row] + p.first[row] + p.first.anyIndexed + p.first.anyBind;
  assert.equal(Math.round(lone("bindPropertyFresh")), 630027);
  assert.equal(Math.round(lone("bindTagFresh")), 705775);
  for (const figure of ["630,027", "705,775", "11,786", "85,506"]) assert.ok(note.includes(figure), figure);
});
