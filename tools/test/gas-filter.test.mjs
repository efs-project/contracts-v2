// SPDX-License-Identifier: MIT
// The `gas` jobs of .github/workflows/check.yml run on a pull request only when its diff can move a measured figure:
// a list of paths in that workflow. This test keeps the list honest. It takes the suites those jobs run (the contracts
// `no_match_contract` of foundry.toml names), walks everything they import, transitively, and fails when a file
// resolves outside the list, which it reads from check.yml itself. A new import from a directory the list does not
// name fails here, not months later as a pull request that changed a figure without running the suites.
//
// Dependencies (dependencies/, not in the repository) are not walked: soldeer.lock and remappings.txt pin them, and
// both must be in the list.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => readFileSync(join(root, p), "utf8");
const rel = (abs) => relative(root, abs).split(sep).join("/");

/** The contracts a plain `forge test` leaves out (the default profile's `no_match_contract`). */
function suites() {
  const m = /^no_match_contract\s*=\s*"([^"]+)"/m.exec(read("foundry.toml"));
  assert.ok(m, "foundry.toml sets no no_match_contract");
  return m[1].split("|");
}

/** The paths of the gas job's `git diff --name-only "$BASE" HEAD -- <paths> | grep`, as check.yml has them. */
export function filterPaths(workflow = read(".github/workflows/check.yml")) {
  const joined = workflow.replace(/\\\n\s*/g, " ");
  const found = [...joined.matchAll(/git diff --name-only "\$BASE" HEAD -- ([^|\n]+)\|/g)].map((m) => m[1].trim().split(/\s+/));
  // the poll job has a filter of its own; the gas job's is the one that names the gas directory
  const gas = found.filter((paths) => paths.includes("gas"));
  assert.equal(gas.length, 1, `expected one path filter naming gas/ in check.yml, found ${gas.length}`);
  return gas[0];
}

/** Every `prefix=target` of remappings.txt and of each profile of foundry.toml (a prefix may have several targets:
 *  `efs-target/` is one directory per build target, and the suites run on each). */
function remappings() {
  const out = [];
  const add = (line) => { const i = line.indexOf("="); if (i > 0) out.push([line.slice(0, i), line.slice(i + 1)]); };
  for (const line of read("remappings.txt").split("\n")) if (line.trim()) add(line.trim());
  for (const m of read("foundry.toml").matchAll(/^remappings\s*=\s*\[([^\]]*)\]/gm)) {
    for (const s of m[1].matchAll(/"([^"]+)"/g)) add(s[1]);
  }
  return out;
}

function solidityFiles(dir, out = []) {
  for (const name of readdirSync(join(root, dir))) {
    const p = posix.join(dir, name);
    if (statSync(join(root, p)).isDirectory()) solidityFiles(p, out);
    else if (name.endsWith(".sol")) out.push(p);
  }
  return out;
}

/** The import paths of a Solidity source, comments removed first (a commented-out import is not an import). */
export function importsOf(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  return [...code.matchAll(/\bimport\s+(?:[^"';]*?\bfrom\s+)?["']([^"']+)["']\s*;/g)].map((m) => m[1]);
}

/** Where an import of `from` resolves: repository paths (several for a prefix with several targets). */
function resolveImport(from, path, maps) {
  if (path.startsWith("./") || path.startsWith("../")) return [posix.normalize(posix.join(posix.dirname(from), path))];
  const hits = maps.filter(([prefix]) => path.startsWith(prefix));
  assert.ok(hits.length > 0, `${from} imports ${path}, which no remapping resolves`);
  const longest = Math.max(...hits.map(([prefix]) => prefix.length));
  return hits.filter(([prefix]) => prefix.length === longest).map(([prefix, target]) => posix.normalize(target + path.slice(prefix.length)));
}

const under = (file, paths) => paths.some((p) => file === p || file.startsWith(p.endsWith("/") ? p : `${p}/`));

/** Every repository file the suites compile from, by the file that first imported it. */
function closure(names) {
  const maps = remappings();
  const tests = solidityFiles("test");
  const seen = new Map();
  const queue = [];
  for (const name of names) {
    const defining = tests.filter((p) => new RegExp(`\\bcontract\\s+${name}\\b`).test(read(p)));
    assert.equal(defining.length, 1, `expected one file under test/ defining contract ${name}, found ${defining.length}`);
    seen.set(defining[0], "(a gas suite)");
    queue.push(defining[0]);
  }
  while (queue.length) {
    const file = queue.shift();
    for (const path of importsOf(read(file))) {
      for (const target of resolveImport(file, path, maps)) {
        if (target.startsWith("dependencies/") || seen.has(target)) continue;
        assert.ok(existsSync(join(root, target)), `${file} imports ${path}, which resolves to ${target}: no such file`);
        seen.set(target, file);
        queue.push(target);
      }
    }
  }
  return seen;
}

test("every file the gas suites compile from is under a path of the gas jobs' filter", () => {
  const paths = filterPaths();
  for (const p of paths) assert.ok(existsSync(join(root, p)), `the filter names ${p}, which does not exist: a renamed file leaves a hole`);
  for (const pin of ["soldeer.lock", "remappings.txt", "foundry.toml"]) assert.ok(paths.includes(pin), `the filter must name ${pin}: it decides what the suites compile`);
  const files = closure(suites());
  assert.ok(files.size > 50, `the walk found only ${files.size} files: it is not following imports`);
  const outside = [...files].filter(([file]) => !under(file, paths)).map(([file, by]) => `${file} (imported by ${by})`);
  assert.deepEqual(outside, [], `the gas suites compile from files a pull request can change without running them. Add their directories to the path filter of the gas job in .github/workflows/check.yml`);
});

test("the walk reads imports of every form, and the filter is read from the workflow text", () => {
  const source = `
    import "./A.sol";
    import {B, C as D} from "../lib/B.sol";
    import {
        E,
        F
    } from "efs-target/E.sol";
    import * as G from 'forge-std/G.sol';
    // import "./Commented.sol";
    /* import "./Block.sol"; */
    contract X { string s = "import nothing"; }`;
  assert.deepEqual(importsOf(source), ["./A.sol", "../lib/B.sol", "efs-target/E.sol", "forge-std/G.sol"]);
  const workflow = `
          if git diff --name-only "$BASE" HEAD -- src gas \\
              tools/x.mjs test/integration | grep -q .; then
          if git diff --name-only "$BASE" HEAD -- integrations/poll docs | grep -q .; then`;
  assert.deepEqual(filterPaths(workflow), ["src", "gas", "tools/x.mjs", "test/integration"]);
  assert.equal(under("test/integration/a/B.sol", ["test/integration"]), true);
  assert.equal(under("test/integrationX/B.sol", ["test/integration"]), false);
  assert.equal(under("foundry.toml", ["foundry.toml"]), true);
});
