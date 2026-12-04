// SPDX-License-Identifier: MIT
// How each fee schedule of gas/model.json and gas/report.json is measured: the Foundry environment of its forge run.
// One compiler target per output directory. The default profile compiles for Shanghai (the release bytes,
// docs/SHANGHAI-PORT.md) and owns out/; the Prague build of the same source and the amsterdam profile each have
// their own out/ and cache/ subdirectories, so no tool ever builds one target into another's output.
//
// `prague` rows are measured on the source compiled for Prague, where solc copies memory with MCOPY. The release is
// one bytecode, the Shanghai build: on a Prague chain those bytes run under Prague's prices, which for every opcode
// they use are Shanghai's, so their execution gas there is the `shanghai` rows'. The `prague` rows say what the same
// source costs when it is compiled for Prague.
export const RUNS = {
  prague: {
    env: { FOUNDRY_PROFILE: "default", FOUNDRY_EVM_VERSION: "prague", FOUNDRY_OUT: "out/prague", FOUNDRY_CACHE_PATH: "cache/prague" },
    how: "FOUNDRY_EVM_VERSION=prague FOUNDRY_OUT=out/prague FOUNDRY_CACHE_PATH=cache/prague (the same source compiled for Prague and run under Prague's rules; never release bytes: the release is the Shanghai build, and on a Prague chain those bytes cost what the shanghai rows say)",
  },
  amsterdam: {
    env: { FOUNDRY_PROFILE: "amsterdam", FOUNDRY_OUT: "out/amsterdam", FOUNDRY_CACHE_PATH: "cache/amsterdam" },
    how: "FOUNDRY_PROFILE=amsterdam FOUNDRY_OUT=out/amsterdam FOUNDRY_CACHE_PATH=cache/amsterdam (solc experimental amsterdam target; never release bytes)",
  },
  shanghai: {
    env: { FOUNDRY_PROFILE: "default" },
    how: "FOUNDRY_PROFILE=default (evm shanghai, the release bytes)",
  },
};
/** The schedules in the order the documents list them. */
export const SCHEDULES = Object.keys(RUNS);
/** The watchdog of one forge run, in seconds: `EFS_GAS_ALARM` when set, else the caller's default; at least 60 and
 *  at most 3300 (no forge run of these tools is left alone for longer). */
export const alarmOf = (fallback) => Math.min(3300, Math.max(60, Number(process.env.EFS_GAS_ALARM ?? fallback) || fallback));
/** The publication suites' watchdog (15 minutes unless `EFS_GAS_ALARM` says otherwise). */
export const ALARM = alarmOf(900);
/** The environment of one schedule's forge run: the caller's, less every Foundry target override, plus the run's own. */
export function runEnv(schedule) {
  const env = { ...process.env };
  for (const k of ["FOUNDRY_PROFILE", "FOUNDRY_EVM_VERSION", "FOUNDRY_OUT", "FOUNDRY_CACHE_PATH"]) delete env[k];
  return Object.assign(env, RUNS[schedule].env);
}
/** `--skip-amsterdam 1` / `--skip-prague 1` (parsed options) → the schedules a tool measures. shanghai, the release
 *  bytes, is always measured. */
export function measured(o) {
  const on = (k) => !!o[k] && o[k] !== "0";
  return SCHEDULES.filter((s) => !(s === "amsterdam" && on("skip-amsterdam")) && !(s === "prague" && on("skip-prague")));
}
