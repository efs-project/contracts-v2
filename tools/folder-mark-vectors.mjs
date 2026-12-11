// SPDX-License-Identifier: MIT
// Folder-mark vectors (docs/design/folder-marks.md; `efs/vectors/folder-marks/1`): the CHILD_MARK purpose word, the
// root's id, the number values, the ids and keys of sample marks (a root child, /humanode/projects, every level of
// /a/b/c/d), the walk on a first save at /a/b/c/d as planner actions, and the reader's child check on real children and
// on a path that is not a child. Computed here in JS (viem's ABI encoder and keccak256, the formulas of `Keys` and
// `EfsTopics`); `test/readers/FolderMarks.t.sol` asserts every vector against `Keys` and `EfsTopics`, so the file
// cannot drift.
//
// NOT part of the release: `tools/release.mjs` neither writes nor hashes this file, and nothing here changes the
// release digest. The Type ids are read from test/vectors/topics.json (the release's `topic-word/1` and `topic/1`), so
// this needs no build. `node tools/folder-mark-vectors.mjs` writes test/vectors/folder-marks.json;
// `node tools/folder-mark-vectors.mjs --check` fails when the file on disk differs.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, keccak256, pad, stringToHex, toHex } from "viem";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const h = (s) => keccak256(stringToHex(s));
const enc = (...values) => encodeAbiParameters(values.map(() => ({ type: "bytes32" })), values);
const ZERO = pad("0x", { size: 32 });

export const PURPOSE_NAME = "efs/purpose/child-mark/1";
export const ROOT_NAME = "efs/place/root/1";
export const CHILD_MARK = h(PURPOSE_NAME);
export const ROOT = h(ROOT_NAME);
/** Bit 0 of a mark's strength: the author marked the folder on purpose (New folder, "show this folder here"). */
export const PINNED = 1;
const KIND = { BIND: 3, UNBIND: 4, RELEASE: 7 };

const DOM = { record: h("efs/record/1"), position: h("efs/position/1"), binding: h("efs/binding/1"), scope: h("efs/vk/binding-scope/1") };

export function vectors() {
  const topics = JSON.parse(readFileSync(join(root, "test/vectors/topics.json"), "utf8"));
  const wordType = topics.typeIds["topic-word/1"];
  const topicType = topics.typeIds["topic/1"];
  const record = (typeId, body) => keccak256(enc(DOM.record, typeId, keccak256(body)));
  const wordPage = (word) => record(wordType, stringToHex(word));
  const child = (parent, word) => record(topicType, enc(parent, wordPage(word)));
  /** The place of a path: the root for no words, the word page for one (a top-level place), else the `topic/1` record. */
  const place = (words) => words.reduce((id, w, i) => (i === 0 ? wordPage(w) : child(id, w)), ROOT);
  const position = (subject, role) => keccak256(enc(DOM.position, CHILD_MARK, subject, role));
  // the sample author: the fixture declaration key's principal (a key account's principal is its address, left-padded)
  const author = pad(topics.declarationKey.toLowerCase(), { size: 32 });
  const action = (kind, subject, role, strength) => ({
    kind,
    typeId: ZERO,
    bodyHashOrRecordId: ZERO,
    purpose: CHILD_MARK,
    subject,
    role,
    target: kind === KIND.BIND ? role : ZERO,
    expectedRevision: "0",
    saltOrStrength: toHex(strength, { size: 32 }),
  });

  /** The mark that shows the folder `words` in its parent: every id and key a reader or planner derives. */
  const mark = (words) => {
    const parent = place(words.slice(0, -1));
    const id = place(words);
    const pos = position(parent, id);
    return {
      path: "/" + words.join("/") + "/",
      parentPath: "/" + words.slice(0, -1).map((w) => w + "/").join(""),
      word: words.at(-1),
      parent,
      child: id,
      atRoot: words.length === 1,
      position: pos,
      authorBinding: keccak256(enc(DOM.binding, author, pos)),
      authorScope: keccak256(enc(DOM.scope, author, CHILD_MARK, parent)),
    };
  };

  const samples = [["humanode"], ["humanode", "projects"], ["a"], ["a", "b"], ["a", "b", "c"], ["a", "b", "c", "d"]].map(mark);
  const d = ["a", "b", "c", "d"];
  // the walk for a first save at /a/b/c/d/: one mark per level, the deepest first (the order carries no meaning)
  const walk = d.map((_, i) => mark(d.slice(0, d.length - i))).map((m) => ({ shows: m.path, in: m.parentPath, action: action(KIND.BIND, m.parent, m.child, 0) }));
  const deep = mark(d);
  const check = (label, parentWords, roleWords, isChild) => ({
    label,
    parentPath: parentWords.join("/"),
    rolePath: roleWords.join("/"),
    parent: place(parentWords),
    role: place(roleWords),
    roleType: roleWords.length === 1 ? "topic-word/1" : "topic/1",
    roleBodyWord0: roleWords.length === 1 ? null : place(roleWords.slice(0, -1)),
    isChild,
  });
  const checks = [
    check("a child path of a path", ["a"], ["a", "b"], true),
    check("a top-level folder at the root", [], ["a"], true),
    check("a grandchild is not a child", ["a"], ["a", "b", "c"], false),
    check("another path is not a child", ["a"], ["z", "q"], false),
    check("a deeper path is not a child of the root", [], ["a", "b"], false),
    check("a word page is not a child of a path", ["a"], ["b"], false),
  ];

  return {
    schema: "efs/vectors/folder-marks/1",
    status: "the working purpose word and the root's id of docs/design/folder-marks.md; neither is part of a release yet",
    generator: "tools/folder-mark-vectors.mjs (viem encodeAbiParameters + keccak256; not written by tools/release.mjs)",
    spec: "docs/design/folder-marks.md",
    typeIds: { "topic-word/1": wordType, "topic/1": topicType },
    purpose: { name: PURPOSE_NAME, id: CHILD_MARK },
    root: { name: ROOT_NAME, id: ROOT, note: "keccak256 of the name; `/`, the place of the path with no words; the parent of every top-level place (a one-word path). No record leads to it: a writer or reader that climbs a path adds it after the top-level place" },
    ids: {
      mark: "position (CHILD_MARK, parent place, child place), target = the child place (target kind 1, a record)",
      position: "Keys.position(CHILD_MARK, parent, child) = keccak256(abi.encode(keccak256(\"efs/position/1\"), CHILD_MARK, parent, child))",
      place: "no words: root.id; one word: Keys.record(topic-word/1, word); more: Keys.record(topic/1, abi.encode(place(first n-1 words), wordPage(last word)))",
      authorScope: "Keys.scope(author, CHILD_MARK, parent): the key of the author's own list of marks at the parent (LensReader.list reads it)",
      authorBinding: "Keys.binding(author, position): the key of the author's head at the position",
    },
    number: {
      rule: "BIND strength s states the number s; UNBIND strength s states -1 - s. Bit 0 of a BIND's strength is PINNED; every other bit is reserved and written 0. A reader shows a BOUND mark whatever its strength and reads only bit 0.",
      pinnedBit: PINNED,
      values: [
        { meaning: "added by the walk on save (shown while the author has data inside)", kind: KIND.BIND, strength: 0, number: 0, pinned: false },
        { meaning: "marked on purpose (shown even when empty)", kind: KIND.BIND, strength: 1, number: 1, pinned: true },
        { meaning: "not this: hidden for the author's readers", kind: KIND.UNBIND, strength: 0, number: -1, pinned: false },
      ],
    },
    author,
    marks: samples,
    walk: { for: "/a/b/c/d/", note: "one BIND per level whose head (the author's own, read raw with LedgerViews.heads, never through a lens reader) is never set or released; strength 0; expectedRevision = the head's revision (0 here: never set); in the save's own publication, after the path's registration", steps: walk },
    statements: [
      { label: "pin /a/b/c/d/ in /a/b/c/", action: action(KIND.BIND, deep.parent, deep.child, PINNED) },
      { label: "unpin it while the author still has data inside (a number change)", action: action(KIND.BIND, deep.parent, deep.child, 0) },
      { label: "say nothing about it (remove the author's own mark)", action: action(KIND.RELEASE, deep.parent, deep.child, 0) },
      { label: "not this: hide /a/b/c/d/ in /a/b/c/", action: action(KIND.UNBIND, deep.parent, deep.child, 0) },
      { label: "pin the top-level folder /a/ at the root", action: action(KIND.BIND, ROOT, place(["a"]), PINNED) },
    ],
    pricing: {
      note: "which gas-model row prices each mark statement on the current release: a mark costs what the same statement costs at PROPERTY (asserted by test/readers/FolderMarks.t.sol: the same kernel floor, the same gas within 100)",
      rows: [
        { statement: "a first yes (the walk, New folder)", headBefore: "never set", row: "bindPropertyFresh", first: true, honest: true },
        { statement: "a change of number (pin, unpin)", headBefore: "yes", row: "bindPropertyRebind", first: false, honest: false, why: "the row is measured on a change of target; it over-prices a change of number by about 43k on prague" },
        { statement: "not this on a yes", headBefore: "yes", row: "unbindProperty", first: false, honest: true },
        { statement: "release of a yes (the cascade)", headBefore: "yes", row: "releaseProperty", first: false, honest: true },
        { statement: "yes again after a release, or after a not-this that followed a yes", headBefore: "released or not-this, was yes once", row: "restoreProperty", first: false, honest: true },
        { statement: "a first not-this", headBefore: "never set", row: "bindPropertyFresh", first: true, honest: false, why: "the model has no row for a first not-this at PROPERTY; this row's kernel floor is the same and its planned gas covers the measured cost" },
        { statement: "yes after a first not-this", headBefore: "not-this, never yes", row: "bindPropertyAfterNo", first: false, honest: true },
        { statement: "release of a first not-this", headBefore: "not-this, never yes", row: "releaseProperty", first: false, honest: true },
      ],
    },
    childCheck: {
      rule: "at the root: the role is a topic-word/1 record. Elsewhere: the role is a topic/1 record whose body word 0 is the parent. With the word known: role == place(parent path + word). Anything else is not a sub-folder and is ignored.",
      note: "parentPath and rolePath are the words joined by '/'; an empty parentPath is the root",
      cases: checks,
    },
    flat: {
      marks: { parent: samples.map((m) => m.parent), child: samples.map((m) => m.child), position: samples.map((m) => m.position), authorBinding: samples.map((m) => m.authorBinding), authorScope: samples.map((m) => m.authorScope) },
      words: samples.map((m) => m.path),
      childCheck: { parentPath: checks.map((c) => c.parentPath), rolePath: checks.map((c) => c.rolePath), parent: checks.map((c) => c.parent), role: checks.map((c) => c.role), isChild: checks.map((c) => c.isChild) },
    },
  };
}

const toJSON = (v) => JSON.stringify(v, null, 2) + "\n";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = join(root, "test/vectors/folder-marks.json");
  const text = toJSON(vectors());
  if (process.argv.includes("--check")) {
    if (readFileSync(out, "utf8") !== text) {
      console.error("test/vectors/folder-marks.json is stale: run `node tools/folder-mark-vectors.mjs`");
      process.exit(1);
    }
    console.log("test/vectors/folder-marks.json is current");
  } else {
    writeFileSync(out, text);
    console.log(`wrote ${out}`);
  }
}
