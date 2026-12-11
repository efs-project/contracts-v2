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

test("every pricing row names a row of the gas model, and exactly two are marked as not honest", () => {
  const v = JSON.parse(onDisk);
  const model = JSON.parse(readFileSync(join(root, "gas/model.json"), "utf8"));
  for (const [pair, profile] of Object.entries(model.profiles)) {
    for (const r of v.pricing.rows) assert.ok(r.row in profile.constants, `${pair} has no ${r.row}`);
  }
  assert.deepEqual(v.pricing.rows.filter((r) => !r.honest).map((r) => r.statement), ["a change of number (pin, unpin)", "a first not-this"]);
  // the model still has no row of its own for either; when the refit adds one, this test says to update the table
  const c = model.profiles["prague/prague"].constants;
  assert.ok(!("bindPropertyNumberChange" in c) && !("unbindPropertyLone" in c));
});
