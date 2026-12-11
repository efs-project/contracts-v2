// SPDX-License-Identifier: MIT
// The folder-mark vectors (docs/design/folder-marks.md): the file on disk is what tools/folder-mark-vectors.mjs writes
// today, the two proposed constants are the keccak256 of their names, and the walk for /a/b/c/d/ is one mark per level
// from the folder up to the root. test/readers/FolderMarks.t.sol asserts the ids against `Keys` and `EfsTopics`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { keccak256, stringToHex } from "viem";
import { PINNED, PURPOSE_NAME, ROOT, ROOT_NAME, CHILD_MARK, vectors } from "../folder-mark-vectors.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const onDisk = readFileSync(join(root, "test/vectors/folder-marks.json"), "utf8");

test("the vectors file is what the generator writes", () => {
  assert.equal(onDisk, JSON.stringify(vectors(), null, 2) + "\n");
});

test("the purpose word and the root are the keccak256 of their names", () => {
  assert.equal(CHILD_MARK, keccak256(stringToHex(PURPOSE_NAME)));
  assert.equal(ROOT, keccak256(stringToHex(ROOT_NAME)));
  // the root is no home: an address-shaped word has its top 96 bits zero
  assert.notEqual(BigInt(ROOT) >> 160n, 0n);
  assert.equal(PINNED, 1);
});

test("the walk for /a/b/c/d/ is one mark per level, the folder first, the root last", () => {
  const v = JSON.parse(onDisk);
  const steps = v.walk.steps;
  assert.deepEqual(steps.map((s) => s.shows), ["/a/b/c/d/", "/a/b/c/", "/a/b/", "/a/"]);
  assert.deepEqual(steps.map((s) => s.in), ["/a/b/c/", "/a/b/", "/a/", "/"]);
  for (let i = 0; i < steps.length; i++) {
    const a = steps[i].action;
    assert.equal(a.kind, 3);
    assert.equal(a.purpose, v.purpose.id);
    assert.equal(a.target, a.role);
    assert.equal(BigInt(a.saltOrStrength), 0n);
    // each level's parent is the next step's child; the last parent is the root
    assert.equal(a.subject, i + 1 < steps.length ? steps[i + 1].action.role : v.root.id);
  }
  assert.equal(v.childCheck.cases.filter((c) => c.isChild).length, 2);
});

test("every pricing row names rows of the gas model that are measured on marks, and none is a stand-in", (t) => {
  const v = JSON.parse(onDisk);
  const model = JSON.parse(readFileSync(join(root, "gas/model.json"), "utf8"));
  const named = (r) => [r.row, r.atRoot, r.secondAuthor, r.secondAuthorAtRoot].filter((x) => x !== undefined);
  for (const r of v.pricing.rows) {
    for (const k of named(r)) assert.match(k, /Mark/, `${r.statement}: ${k} is not a mark row`);
    assert.equal(r.honest, true, r.statement);
    // a first statement names its four rows and adds the list terms; a later one names one row
    assert.equal(named(r).length, r.first ? 4 : 1, r.statement);
    assert.equal(r.lists, r.first, r.statement);
  }
  // a model measured before the mark rows has none of them: the rows are checked from the regeneration on
  if (!("bindMarkFreshTopic" in model.profiles["prague/prague"].constants)) return t.skip("gas/model.json has no mark rows yet: waits for regeneration");
  for (const [pair, profile] of Object.entries(model.profiles)) {
    for (const r of v.pricing.rows) for (const k of named(r)) assert.ok(Number.isFinite(profile.constants[k]), `${pair} has no ${k}`);
    for (const k of ["ownNew", "ownOpen", "postingNew", "postingOpen"]) assert.ok(Number.isFinite(profile.constants.lists?.[k]), `${pair} has no lists.${k}`);
  }
  for (const k of ["own", "posting"]) assert.ok(model.lists?.[k]?.new && model.lists[k].open, `the model has no lists.${k} rule`);
});
