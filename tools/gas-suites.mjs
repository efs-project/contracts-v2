// SPDX-License-Identifier: MIT
// Runs the suites a plain `forge test` leaves out: every test contract matching `no_match_contract` of foundry.toml
// (the three gas suites; the reason is beside that key). One source for the list: this tool asks forge for the
// pattern and turns it round, so the suites cannot be named in two places and drift.
//
//   node tools/gas-suites.mjs [forge test arguments]        (pnpm test:gas)
//
// The profile is the caller's: FOUNDRY_PROFILE=shanghai, =ci or =amsterdam (with its FOUNDRY_OUT and
// FOUNDRY_CACHE_PATH) run the same suites on that build. Exit status is forge's. Under a watchdog, as every forge run
// here: EFS_GAS_ALARM seconds (tools/targets.mjs `alarmOf`), 3,300 by default.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { alarmOf } from "./targets.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const config = spawnSync("forge", ["config", "--json"], { cwd: root, encoding: "utf8" });
assert.equal(config.status, 0, `forge config failed: ${config.stderr}`);
const leftOut = JSON.parse(config.stdout).no_match_contract;
assert.ok(typeof leftOut === "string" && leftOut.length > 0, "foundry.toml sets no no_match_contract: a plain `forge test` already runs every suite");
// `^$` matches no contract name: it replaces the configured exclusion, which would otherwise still apply.
const args = ["test", "--match-contract", leftOut, "--no-match-contract", "^$", ...process.argv.slice(2)];
const alarm = alarmOf(3300);
const r = spawnSync("perl", ["-e", `alarm ${alarm}; exec @ARGV`, "forge", ...args], { cwd: root, stdio: "inherit" });
process.exit(r.status ?? 1);
