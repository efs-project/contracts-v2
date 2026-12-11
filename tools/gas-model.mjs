// SPDX-License-Identifier: MIT
// gas/model.json: a per-action gas model for the SDK's write planner, so a large write can be split into
// publications without one eth_estimateGas round trip per guess (eth_estimateGas stays the authority before sending).
// It runs test/integration/GasModel.t.sol with `--json -vv` once per measured (target, schedule) pair
// (tools/targets.mjs PAIRS, each run in its own out/ and cache/ so no target's identity build is touched by another):
// prague/prague (the default target's release bytes, out/), prague/amsterdam (the same source under solc's
// experimental amsterdam target, EIP-8037/8038; never release bytes) and shanghai/shanghai (the shanghai target's
// release bytes, out/shanghai). Every per-pair figure is keyed "<target>/<schedule>": profiles,
// planning.txGasCapBySchedule, reads.schedules. It reads the "model <key> frame gas" lines (and "frame state gas"
// under amsterdam), fits
//
//   gas(publication) = fixed + Σ cost(action) + firstUse + laterProbe·Σ probes
//   firstUse = Σ over the DISTINCT constants the actions are priced by: first[key]
//     + first.anyIndexed (any action but CREATE) + first.anyPublish (any PUBLISH or REUSE)
//     + first.anyBind (any BIND, UNBIND or RELEASE)                       (tools/gas-plan.mjs firstUse)
//   probes(short-tier LATER statement that searches the author's list) = floor(log2(entries))  (gas-plan laterProbes)
//   cost(PUBLISH new, shape S, body n bytes) = base[S] + perWord·ceil(n/32) + perByte·n
//   cost(PUBLISH existing), cost(REUSE), cost(CREATE), cost(BIND fresh|rebind, purpose), cost(UNBIND|RELEASE, purpose),
//   cost(BIND TAG number change) (a REBIND to the same target with a new strength), cost(UNBIND TAG lone) (a first mask),
//   cost(BIND PROPERTY fresh|rebind), cost(BIND SAME fresh word|path), cost(BIND BROADER fresh), cost(UNBIND|RELEASE,
//   PROPERTY|SAME|BROADER), cost(restore SAME|BROADER), cost(WITHDRAW), plus firstWriteSurcharge once for a principal
//   that has never written
//   cost(first folder mark, either sign) = bindMarkFresh<W> | bindMarkSecondAuthor<W> (a yes: fresh | existing position)
//     or unbindMarkLone<W> | unbindMarkLoneSecondAuthor<W> (a first "not this"), <W> = Root | Topic by the parent,
//     + the list terms of its two lists at the parent (below);
//     no per-level term (a mark files at its parent only); its later statements as TAG's (bindMarkNumberChange,
//     unbindMark, releaseMark, restoreMark, bindMarkAfterNo and their list tiers)
//   lists: every row that appends to a list is measured with the list in use and the append inside a word; an append
//     to an empty list adds lists.ownNew | postingNew and one that opens a word lists.ownOpen | postingOpen (the
//     top-level `lists` says which lists an action appends to, which counts are which, and how a planner reads them)
//   cost(PUBLISH new topic-word/1) adds wordRule.perByte·n, and for a word with a byte outside ASCII wordRule.wideFixed
//     + (a plain word: wideScalar·scalars + wideAscii·ASCII bytes | any other: wideByteBound·n)   (gas-plan wordRuleCost)
//   cost(first TAG on an n-word topic) = bindTagFresh | bindTagSecondAuthor (fresh | existing position)
//     + Σ over the n − 1 proper ancestors: tagLevel.mine{New|Existing}
//       + (fresh position or a first yes ? tagLevel.shared{New|Existing} : 0)
//
//   cost(LATER statement) by the list tiers (laterLists; tools/gas-plan.mjs laterKey): the author's list at the place
//     has ≤ 48 entries: the row, or <row>NewPlace for the first later statement at its place in the publication;
//     more, or unknown: <row>LongNewPlace (first at its place) | <row>LongSamePlace (the rest), measured at entry 1,024;
//     a re-bind never searches the list and has no tier
//
// the read-set guard of a guarded publication (GasModel.t.sol section 11; profiles.<schedule>.guard): kernel gas only,
//
//   cost(guard of n principals × m positions) = guardFixed + (n − 1)·guardPrincipal + (m − 1)·guardPosition
//     + Σ over the n·m heads: guardHeadWritten | guardHeadWrittenUnread | guardHeadTwoWords | guardHeadOneWord
//     + guardMemoryQuadratic·(n + m + 3·n·m)²
//
// and predicts the suite's validation composites (never fitted). Exit 1 when a validation error within the claim
// exceeds 15% (all gas, and execution gas on amsterdam; composites in state beyondClaim are reported, not bounded).
//
// The floor (design §10.4). Every measured publication is also run with the index's callbacks answered by
// `vm.mockCall` ("model <key> kernel frame gas"); the same fit of those rows is `floor.<schedule>.kernel`, the kernel's
// own execution gas. `floor` also carries the kernel's quote inputs exactly (the work model and the Realm's floor
// prices from tools/deploy-plan.mjs, the per-Type refs and digest specs the suite logs, the 63/64 rule and the
// dispatch overhead) and `planning` the rule a planner sizes a publication by (tools/gas-plan.mjs implements it).
// `ILedgerCommitments.indexFloor` prices every bind as a first statement and is an upper bound on the prefix floor only:
// a consumer plans from the model's rule.
//
// `--check 1` (`pnpm gas:model:check`; CI runs it with one pair per job) writes nothing: it re-measures, refits and exits 1 when a checked profile's
// validation error exceeds 15% or when its fitted constants or measured rows differ from the committed gas/model.json
// (gas is deterministic for identical bytecode, so the comparison is exact). `--pairs a,b` measures those pairs,
// `--target t` one target's pairs, `--skip-amsterdam 1` leaves prague/amsterdam out. CI: `--pairs prague/prague` in
// foundation, `--pairs shanghai/shanghai` in the shanghai job, each on the build its job has. A run
// that measures fewer than every pair writes nothing unless --check (the model is one document over every pair).
// `EFS_GAS_ALARM` (seconds, default 900, at most 3300) is the watchdog of each forge run.
//
//   node tools/gas-model.mjs [--pairs prague/prague,shanghai/shanghai] [--target t] [--skip-amsterdam 1] [--check 1]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GAS_SCHEDULES, GLAMSTERDAM_FLOOR, LIMITS, WORK_MODEL, floorPrices, parseArgs, root, toJSON, validate } from "./deploy-plan.mjs";
import { GRAMMAR_CEILING, allGasOverBoundPercent, grammarCeilingOf, median, overBound as overBoundOf, targetDeltaOf } from "./gas-fit.mjs";
import { GAS_MODEL_SCHEMA, GAS_MODEL_SCHEMA_FILE, NOT_PLAIN, WORD_SHAPE, firstClass, firstUse, historyWordAdds, laterKey, laterProbes, planner, shapes as planShapes, wordOf, wordRuleCost } from "./gas-plan.mjs";
import { ALARM, PAIRS, PAIR_KEYS, measuredPairs, parsePair, runEnv } from "./targets.mjs";

const o = parseArgs(process.argv.slice(2), ["skip-amsterdam", "pairs", "target", "check"]);
/** The pairs this run measures (tools/targets.mjs measuredPairs). */
const MEASURED = measuredPairs(o);
const CHECK = !!o.check && o.check !== "0";
const SUITE = "test/integration/GasModel.t.sol";
const LIMIT_PERCENT = 15;
/** One fresh slot's state gas on amsterdam (EIP-8037; tools/deploy-plan.mjs GAS_SCHEDULES, the single source). */
const FRESH_SLOT_STATE_GAS = GAS_SCHEDULES.amsterdam.freshSlot.stateGas;
const git = (...args) => { try { return execFileSync("git", args, { cwd: root }).toString().trim(); } catch { return null; } };

/** The most forge output one run may print. `forge test --json` prints one document with every event of every test,
 *  the unmeasured list-building publications included: about 306 MB for this suite on prague/prague since the
 *  folder-mark rows (about 250 MB before them, when the buffer was 256 MiB). Node holds it as one string, and a
 *  string holds at most 2^29 − 24 characters (about 512 MiB), so this cannot be raised much further: a suite that
 *  outgrows it has to be run in parts (`--match-test`) and the rows merged. */
const MAX_OUTPUT = 500 << 20;

// foundry.toml leaves this suite out of a plain `forge test` (`no_match_contract`); `--no-match-contract ^$` (a
// pattern no contract name matches) replaces that exclusion for this run.
function run(pair) {
  const profile = pair;
  const env = runEnv(pair);
  const r = spawnSync("perl", ["-e", `alarm ${ALARM}; exec @ARGV`, "forge", "test", "--match-path", SUITE, "--no-match-contract", "^$", "--json", "-vv"], { cwd: root, env, encoding: "utf8", timeout: ALARM * 1000, maxBuffer: MAX_OUTPUT });
  assert.ok(r.error?.code !== "ENOBUFS", `forge test (${profile}) printed more than ${MAX_OUTPUT} bytes (MAX_OUTPUT): run the suite in parts`);
  const start = r.stdout.indexOf("{");
  assert.ok(start >= 0, `forge test (${profile}) printed no JSON (exit ${r.status}): ${r.stderr.slice(-3000)}`);
  const json = JSON.parse(r.stdout.slice(start));
  const rows = {};
  const types = {};
  for (const result of Object.values(json)) {
    for (const [test, res] of Object.entries(result.test_results)) {
      assert.equal(res.status, "Success", `${profile}: ${test} ${res.status} ${res.reason ?? ""}`);
      for (const line of res.decoded_logs ?? []) {
        const t = line.match(/^model type (\S+) (refs|specs): (\d+)$/);
        if (t) {
          (types[t[1]] ??= {})[t[2]] = Number(t[3]);
          continue;
        }
        // the list facts of a measured publication (GasModel.t.sol `_listFacts`), logged before its gas
        const f = line.match(/^model (.*?) lists (ownNew|ownOpen|postingNew|postingOpen): (\d+)$/);
        if (f) {
          rows[f[1]] ??= { key: f[1], test };
          (rows[f[1]].lists ??= {})[f[2]] = Number(f[3]);
          continue;
        }
        const m = line.match(/^model (.*?) (kernel frame gas|frame state gas|frame gas|gas): (-?\d+)$/);
        if (!m) continue;
        rows[m[1]] ??= { key: m[1], test };
        rows[m[1]][{ gas: "gas", "frame gas": "frameGas", "frame state gas": "frameStateGas", "kernel frame gas": "kernelFrameGas" }[m[2]]] = Number(m[3]);
      }
    }
  }
  assert.ok(Object.keys(types).length > 0, `${profile}: no "model type" lines (test_model_floor_types)`);
  return { rows: Object.values(rows).sort((a, b) => a.key.localeCompare(b.key)), types };
}

const words = (n) => Math.ceil(n / 32);

// The PUBLISH shapes the suite measures with their body length in bytes (GasModel.t.sol; the record bodies of
// src/lib/EfsFiles.sol). Bytes sizes fit the slopes; every other shape gets its own base.
const BYTES_SIZES = [64, 100, 1000, 1024, 4096, 8192];
const SHAPES = {
  "files-span/1": [["pub span", 96]],
  "files-content/1 carrier 0": [["pub content c0", 320]],
  "files-content/1 carrier 2": [["pub content c2", 320]],
  "files-external/1": [["pub external 40", 264], ["pub external 400", 624]],
  "files-directory/1": [["pub directory", 64]],
  "files-name/3": [["pub name 12", 12], ["pub name 200", 200]],
  "files-root/1 form 0": [["pub root f0", 164]],
  "files-root/1 form 1": [["pub root f1", 96]],
  "files-child/1 form 0": [["pub child f0", 196]],
  "files-child/1 form 1": [["pub child f1", 128]],
  "topic-word/1": [["pub topic word 12", 12], ["pub topic word 40", 40]],
  "topic/1": [["pub topic", 64]],
  "text/1": [["pub text 24", 24]],
};
const ACTIONS = {
  publishExisting: "pub existing",
  reuse: "reuse",
  create: "create",
  bindHeadFresh: "bind head fresh",
  bindHeadRebind: "bind head rebind",
  bindFolderFreshFile: "bind folder fresh file",
  bindFolderFreshDirectory: "bind folder fresh dir",
  bindFolderRebind: "bind folder rebind",
  unbindFolder: "unbind folder",
  releaseFolder: "release folder",
  restoreFolder: "restore folder",
  bindTagFresh: "bind tag fresh",
  bindTagSecondAuthor: "bind tag second author",
  bindTagNumberChange: "bind tag number change",
  unbindTagLone: "unbind tag lone",
  unbindTag: "unbind tag",
  releaseTag: "release tag",
  restoreTag: "restore tag",
  // statements about topics (design §12.5): PROPERTY (a label: labelKey("en") → an existing text/1), SAME (word page
  // to word page, or 2-word path to path) and BROADER (word page to word page); each first statement and its later
  // statements
  bindPropertyFresh: "bind property fresh",
  bindPropertyRebind: "bind property rebind",
  unbindProperty: "unbind property",
  releaseProperty: "release property",
  bindSameFreshWord: "bind same fresh word",
  bindSameFreshPath: "bind same fresh path",
  unbindSame: "unbind same",
  releaseSame: "release same",
  restoreSame: "restore same",
  bindBroaderFresh: "bind broader fresh",
  unbindBroader: "unbind broader",
  releaseBroader: "release broader",
  restoreBroader: "restore broader",
  // folder marks (BIND(CHILD_MARK, parent, role = child → child), docs/design/folder-marks.md; GasModel.t.sol "folder
  // marks"). A first statement, of either sign, is measured under the root (the child a word page: FilesFinalValidator
  // reads one record) and under a registered topic (the child a path record: it reads three), at a position nobody has
  // stated and at one another author marked; the later statements at one parent (the root), and the list tiers as TAG's
  bindMarkFreshRoot: "bind mark fresh root",
  bindMarkFreshTopic: "bind mark fresh topic",
  bindMarkSecondAuthorRoot: "bind mark second author root",
  bindMarkSecondAuthorTopic: "bind mark second author topic",
  unbindMarkLoneRoot: "unbind mark lone root",
  unbindMarkLoneTopic: "unbind mark lone topic",
  unbindMarkLoneSecondAuthorRoot: "unbind mark lone second author root",
  unbindMarkLoneSecondAuthorTopic: "unbind mark lone second author topic",
  bindMarkNumberChange: "bind mark number change",
  unbindMark: "unbind mark",
  releaseMark: "release mark",
  restoreMark: "restore mark",
  bindMarkAfterNo: "bind mark after no",
  unbindMarkNewPlace: "unbind mark new place",
  releaseMarkNewPlace: "release mark new place",
  restoreMarkNewPlace: "restore mark new place",
  bindMarkNumberChangeNewPlace: "bind mark number change new place",
  bindMarkAfterNoNewPlace: "bind mark after no new place",
  ...Object.fromEntries(
    [["unbindMark", "unbind mark"], ["releaseMark", "release mark"], ["restoreMark", "restore mark"], ["bindMarkAfterNo", "bind mark after no"]]
      .flatMap(([name, key]) => [[`${name}LongNewPlace`, `${key} long new place`], [`${name}LongSamePlace`, `${key} long same place`]]),
  ),
  withdraw: "withdraw",
  // the list tiers (laterLists; GasModel.t.sol section 9): TAG and FOLDER rows at a place new to the publication (their
  // single-place rows are measured at ONE topic or folder; the folder-mark tier rows are with the mark rows above), and
  // for every later statement that searches the author's
  // list (masks, releases, restores) the rows at entry 1,024 of a 1,025-entry list, first at its place and not
  unbindTagNewPlace: "unbind tag new place",
  releaseTagNewPlace: "release tag new place",
  restoreTagNewPlace: "restore tag new place",
  bindTagNumberChangeNewPlace: "bind tag number change new place",
  unbindFolderNewPlace: "unbind folder new place",
  releaseFolderNewPlace: "release folder new place",
  restoreFolderNewPlace: "restore folder new place",
  bindFolderRebindNewPlace: "bind folder rebind new place",
  ...Object.fromEntries(
    [["unbindTag", "unbind tag"], ["releaseTag", "release tag"], ["restoreTag", "restore tag"], ["unbindFolder", "unbind folder"], ["releaseFolder", "release folder"], ["restoreFolder", "restore folder"],
      ["unbindProperty", "unbind property"], ["releaseProperty", "release property"], ["unbindSame", "unbind same"], ["releaseSame", "release same"], ["restoreSame", "restore same"],
      ["unbindBroader", "unbind broader"], ["releaseBroader", "release broader"], ["restoreBroader", "restore broader"]]
      .flatMap(([name, key]) => [[`${name}LongNewPlace`, `${key} long new place`], [`${name}LongSamePlace`, `${key} long same place`]]),
  ),
  // the list release's later rows (GasModel.t.sol sections 4, 9 and the tier tests with `afterNo`/`newTarget`): a BIND on
  // a head that never bound (a yes after a lone no), the restore of a label, HEAD masks, releases and restores, and
  // the restore at a word-opening position that `historyWordOpen` is derived from
  bindTagAfterNo: "bind tag after no",
  bindFolderAfterNo: "bind folder after no",
  bindPropertyAfterNo: "bind property after no",
  bindSameAfterNo: "bind same after no",
  bindBroaderAfterNo: "bind broader after no",
  bindHeadAfterNo: "bind head after no",
  bindTagAfterNoNewPlace: "bind tag after no new place",
  bindFolderAfterNoNewPlace: "bind folder after no new place",
  restoreProperty: "restore property",
  unbindHead: "unbind head",
  releaseHead: "release head",
  restoreHead: "restore head",
  restoreTagAtHistoryWord: "restore tag at history word",
  ...Object.fromEntries(
    [["bindTagAfterNo", "bind tag after no"], ["bindFolderAfterNo", "bind folder after no"], ["bindPropertyAfterNo", "bind property after no"],
      ["bindSameAfterNo", "bind same after no"], ["bindBroaderAfterNo", "bind broader after no"], ["restoreProperty", "restore property"]]
      .flatMap(([name, key]) => [[`${name}LongNewPlace`, `${key} long new place`], [`${name}LongSamePlace`, `${key} long same place`]]),
  ),
};
/** Rows measured for their notes only (never constants): restores to the KEPT target, against which the new-target
 *  restore rows state their over-price (no planner can select them: the head view does not show the stored target). */
const SAME_TARGET = { restoreFolder: "restore folder same target", restoreProperty: "restore property same target", restoreHead: "restore head same target" };

/** First use (GasModel.t.sol section 6b). A pair row's marginal is the SECOND action of its kind; `2·k1 − k2` is what
 *  a publication of that one kind costs before any action. CREATE's is the lowest and is `fixed`; a kind's excess over
 *  it is its first use. Two kinds in one publication share part of theirs: each `cross <A> + <B>` row publishes the k1
 *  action of pair rows A and B together, from the state both k1 rows are measured in, so
 *  k1(A) + k1(B) − cross(A, B) − fixed is what the two share. One figure per class, the median of its rows. */
const CROSS = {
  // two new PUBLISHes of different shapes
  publish: [["pub root f0", "pub name 12"], ["pub root f0", "pub directory"], ["pub name 12", "pub directory"], ["pub topic word 12", "pub root f0"], ["pub text 24", "pub root f0"], ["pub topic word 12", "pub name 12"]],
  // two first binds of different purposes
  bind: [["bind head fresh", "bind folder fresh file"], ["bind tag fresh", "bind folder fresh file"], ["bind tag fresh", "bind head fresh"]],
  // a new PUBLISH and a first bind: what every indexed action shares
  indexed: [["pub root f0", "bind head fresh"], ["pub root f0", "bind folder fresh file"], ["pub name 12", "bind head fresh"], ["pub name 12", "bind folder fresh file"], ["pub topic word 12", "bind folder fresh file"], ["pub topic", "bind folder fresh file"]],
};
/** One probe of the index's search of the author's list (RealmIndex._entryIndex, a bisection): 32 TAG masks across 32
 *  topics, each on the last entry of the author's list there, with the lists holding one entry (one probe a statement)
 *  and 48 entries (five: entries 24, 36, 42, 45, 47). */
const LATER_PROBE = { low: "later probe tag masks across topics", high: "later probe tag masks at entry 47 across topics", statements: 32, probes: 4 };

/** The measured statement position of every later row (design §10.4; GasModel.t.sol): the head's revision before the
 *  measured statement, whether the binding's history list opened a word for it, and for a BIND which target it named. */
function laterRowOf(name) {
  if (/^unbind(Tag|Mark)Lone/.test(name)) return null; // a first statement
  if (name === "restoreTagAtHistoryWord") return { revisionBefore: 5, opensHistoryWord: true, target: "same" };
  let m = name.match(/^(unbind|release)(Tag|Folder|Property|Same|Broader|Head|Mark)(NewPlace|LongNewPlace|LongSamePlace)?$/);
  if (m) return { revisionBefore: 1, opensHistoryWord: true, target: null };
  m = name.match(/^restore(Tag|Folder|Property|Same|Broader|Head|Mark)(NewPlace|LongNewPlace|LongSamePlace)?$/);
  if (m) return { revisionBefore: 2, opensHistoryWord: false, target: ["Folder", "Property", "Head"].includes(m[1]) ? "new" : "same" };
  if (/^bind(Tag|Folder|Property|Same|Broader|Head|Mark)AfterNo(NewPlace|LongNewPlace|LongSamePlace)?$/.test(name)) return { revisionBefore: 1, opensHistoryWord: true, target: "neverBound" };
  if (/^bind(Tag|Mark)NumberChange(NewPlace)?$/.test(name)) return { revisionBefore: 1, opensHistoryWord: true, target: "same" };
  if (/^bind(Folder|Property|Head)Rebind(NewPlace)?$/.test(name)) return { revisionBefore: 1, opensHistoryWord: true, target: "new" };
  return null;
}
const LATER_ROWS = {
  rule: "Every later row (a statement on a head that is not UNSET) is measured at one position of its binding, stated in `rows`: `revisionBefore`, the head's revision before the measured statement (a head's revision counts every statement of its binding); `opensHistoryWord`, whether the binding's history list opened a word for it (PostingStore._append opens one when the list's count before the append, which equals the revision before, is 1 or a positive multiple of 5: the binding's 2nd, 6th, 11th, 16th statement and every fifth after); and for a BIND `target`: \"same\" (the head's stored target), \"new\" (another target, already placed elsewhere: the kernel rewrites its stored target and the target's backlink append takes a fresh word, the dearest case), \"neverBound\" (the head never bound: the kernel writes its stored target fresh), null for an UNBIND or RELEASE. A planner selects the row from the head it reads (LedgerReads.head or LedgerViews.headsAt: state, revision, targetKind) and the action alone: an UNBIND or RELEASE of a BOUND or MASKED head is unbind<P> or release<P>; a BIND on a BOUND head is a re-bind (bind<P>Rebind, or bindTagNumberChange for TAG and bindMarkNumberChange for a folder mark, whose target is always the role); a BIND on a MASKED or RELEASED head is bind<P>AfterNo when targetKind == 0 (the head never bound: Head.targetKind is served as stored and is 0 exactly for a head that never bound, while Head.target is 0 for every masked or released head) and restore<P> otherwise; the list tiers (laterLists) then choose among the row and its tier constants. A statement at another position of its binding than its row's differs by the binding's history word: when its revision before opens a word (1, or a positive multiple of 5) and its row's opensHistoryWord is false, add the profile's historyWordOpen constant to E (and its floor.kernel share, which is zero, to K); when its row's opensHistoryWord is true and its revision before opens none, subtract it (symmetric; tools/gas-plan.mjs historyWordAdds, when a bind action carries `revisionBefore`; without it the row is used as it is). The history list's length before a statement is the head's revision (RealmIndex._foldBind appends one entry per statement of every kind, first statements included), and the kernel refuses a BIND, UNBIND or RELEASE whose expected revision is not the head's (E_CAS, nothing written), so a correction made from a stale revision is refused, never admitted under-priced. Nothing else is added by hand: the kernel's stored-target write of a yes after a lone no is in the AfterNo rows, and a restore to a new target's rewrite in the restore rows of FOLDER, PROPERTY and HEAD.",
  note: "historyWordOpen = restoreTagAtHistoryWord − restoreTag: a restore measured as the binding's sixth statement (revision 5 before it, a word opens) against the same restore as its third (none opens), at one topic. TAG, SAME, BROADER and folder-mark restores cannot name a new target (the target is the role), so their restore rows name the stored one. FOLDER, PROPERTY and HEAD restore rows name a new target already placed elsewhere, the dearest restore; a restore to the stored target is over-priced by the kernel's target rewrite (each row's `note`), and a restore to a target never placed before costs less than either (its backlink list's first entry sits in the list's head). Every restore and every yes after a lone no row is measured with its target's backlink list at a word-opening count (one entry before it, its word 0 opening), the dearest state; a planner cannot see that list, so a statement whose target's backlink list is at another count is over-priced by one fresh slot less a rewrite (prague about 17,100 gas; amsterdam about 97,920 of state gas and no execution gas). Re-binds have no tier; HEAD rows have no tiers (a file's HEAD scope list holds one entry per author, the HEAD itself, so every HEAD statement is at a list of one entry and at a place of its own).",
};
/** The list tiers (design §10.4; read by tools/gas-plan.mjs laterKey). */
const LATER_LISTS = {
  shortTierMaxEntries: 48,
  claimEntries: 1024,
  probeRule: "A later statement priced in the short tier (its `entries` known, 1 to shortTierMaxEntries) by a row that searches the author's list (a row with list-tier rows, `<row>LongNewPlace`: masks, releases, restores and binds after a no; never a re-bind) adds constants.laterProbe × floor(log2(entries)). The index finds the entry by bisection (RealmIndex._entryIndex, one store call a probe), at most floor(log2(entries)) + 1 probes; every short-tier row is measured with one (lists of one or two entries), and the term prices the worst case of a list of `entries`. A planner cannot see the entry's index without a read, and the newest entries, the ones most often changed, sit at or one probe under the worst case. The long-tier rows are measured at the claim's eleven probes and take no term.",
  rule: "A LATER statement (a planner bind action with first false: a mask, release, restore or re-bind) is priced by its place and the author's entry count there. Its place is (purpose, subject): the author's scope list keyed by (author, purpose, subject), which holds one entry per position the author has ever stated at that subject (masked and released ones included); `entries` is that list's length (IBitmapStore.scopeHead(Keys.scope(author, purpose, subject)).count, as TopicLookupReader.entryCount(author, purpose, place, false, …) returns it). `firstAtPlace` is true when no earlier later statement of the same publication is at the same place, of any kind. Short tier (entries known and ≤ shortTierMaxEntries): the row, or <row>NewPlace for the first later statement at its place when the constants carry one. Long tier (entries > shortTierMaxEntries, or unknown): <row>LongNewPlace when first at its place, else <row>LongSamePlace, measured at entry 1,024 of a 1,025-entry list (claimEntries). A row with no <row>LongNewPlace (a re-bind: a BIND on a BOUND head, which never searches the list) has no tier: <row>NewPlace when first at its place and the constants carry one, else the row.",
  note: "Cost depends on the list's length (RealmIndex._entryIndex bisects it, one store call per probe) and on the changed entry's index (an entry from 48 up has its live bit in a word of its own); a list of at most 48 entries bounds both. A count lower than the truth (a stale read) puts a long list in the short tier and under-prices it, so treat a count older than what the planner trusts as unknown. Above claimEntries the long tier is still applied but is outside what the stated maxima cover (state beyondClaim), as the floor's documented exception is.",
};

/** The `laterRows` document without its measured notes (predict reads the positions). */
const LATER_ROWS_DOC = {
  ...LATER_ROWS,
  rows: Object.fromEntries(Object.keys(ACTIONS).map((name) => [name, laterRowOf(name)]).filter(([, v]) => v)),
};

// The per-level terms of a first tag (design §10.4): each row's k1 tags a 2-word topic and k2 a 6-word topic from the
// same state, so (k2 − k1) / LEVEL_SPAN is one level of the ancestor walk in that case.
const LEVEL_SPAN = 4;
const LEVEL_ROWS = { allNew: "tag level all new", allExisting: "tag level all existing", mineNew: "tag level mine new", mineExisting: "tag level mine existing" };

// The list terms (GasModel.t.sol "lists"; constants.lists). Every row that appends to a list is measured with the list
// in use and the append inside a word; these five single publications are one first FOLDER statement from five states
// of its two lists, and their differences are what an empty list and a new word add. The author's own list (the
// bitmap store): ownNew = "own new" − "inside", ownOpen = "own open" − "inside" (at six entries, the dearer opening).
// A list of the posting store (a place's shared list, a roll-up, a record list): postingNew = "all new" − "own new",
// postingOpen = "posting open" − "inside" (at five entries, the dearer opening).
const LIST_ROWS = { inside: "list inside", ownNew: "list own new", ownOpen: "list own open", allNew: "list all new", postingOpen: "list posting open" };
const LIST_KEYS = ["ownNew", "ownOpen", "postingNew", "postingOpen"];

// A topic word's bytes (GasModel.t.sol "a word's shape"; constants.wordRule): single topic-word/1 publications from one
// state. `ascii` fits wordRule.perByte (what the word rule's scan adds a byte, beyond the body terms) and the line an
// ASCII word of n bytes costs; every other row is read as its excess over that line at its own length.
// wideFixed and the cost of one more scalar of the same script: the two runs of one kanji (12 and 85 scalars).
// wideScalar: three words of letters alone, each scalar in another stretch of the tables than the one before; the
// dearest a scalar, less wideFixed. wideAscii: (abc + one accented letter) − (the accented letter), an ASCII byte.
// wideByteBound: the larger of the dearest word found (GasModel.t.sol `_dearestFound`, the word of
// test/profiles/TopicNfcVectors.t.sol: 255 bytes), less wideFixed, a byte, and that test's ceiling on the check
// (GRAMMAR_CEILING), less wideFixed, a byte, rounded up.
const WORD_ROWS = {
  ascii: [["word ascii 2", 2], ["word ascii 5", 5], ["word ascii 36", 36], ["word ascii 210", 210], ["word ascii 255", 255]],
  one: ["word e-acute", 2],
  withAscii: ["word abc e-acute", 5],
  withAsciiBytes: 3,
  runs: [["word 12 kanji", 36, 12], ["word 85 kanji", 255, 85]],
  mixed: [["word four scripts 21 times", 210, 84], ["word e-circumflex-acute and em 51 times", 255, 102], ["word four far scripts 25 times", 250, 100]],
  dearest: ["word dearest found", 255],
};
/** The ceiling on one call of the word rule's check (tools/gas-fit.mjs GRAMMAR_CEILING), as the source has it. */
const GRAMMAR_GAS_CEILING = grammarCeilingOf(readFileSync(join(root, GRAMMAR_CEILING.file), "utf8"));

// The composites (GasModel.t.sol `test_model_validate_*`), as the planner would describe them, each in the state it
// is measured in: "listsNew" (the author's lists at the positions it touches are new), "listsExist" (the ordinary
// case), and for later statements (section 8) "acrossPlaces" (at distinct places, the author's lists short: at most 48
// entries), "acrossPlacesBitsWord" (at entry 48 of 49, alone in its bits word), "longLists" (lists of 1,025 entries,
// the floor's claim) and "beyondClaim" (4,097 entries: reported, never counted in the stated maxima or the bound).
const pub = (shape, n, wide) => ({ publish: shape, n, ...(wide ? { wide } : {}) });
/** A topic-word/1 PUBLISH of `text`, classified as the planner does (gas-plan wordOf); `classify` false prices a wide
 *  word by its bytes alone. */
const word = (text, classify = true) => { const w = wordOf(text, { classify }); return pub(WORD_SHAPE, w.bytes, w.wide); };
const utf8 = (hex) => Buffer.from(hex, "hex").toString("utf8");
const levels = (level, n) => ({ level, n });
/** A later statement as the planner describes it (tools/gas-plan.mjs laterKey). */
const later = (cost, firstAtPlace, entries, revisionBefore) => ({ later: cost, firstAtPlace, entries, ...(revisionBefore === undefined ? {} : { revisionBefore }) });
/** k later statements `cost`, each at its own place whose list holds `entries`. */
const acrossK = (cost, k, entries) => Array.from({ length: k }, () => later(cost, true, entries));
/** k later statements `cost` at one place whose list holds `entries`. */
const oneK = (cost, k, entries) => Array.from({ length: k }, (_, i) => later(cost, i === 0, entries));
/** The text posts of test_model_validate_text_posts: [state, key, what, the text, the thread's words when the post
 *  registers them, the roll-up levels' state]. A thread is a three-word path, so the tag has two proper ancestors. */
const thread = (seed) => [`texts${seed}`, `talk${seed}`, `poll${seed}`];
const TEXT_POSTS = [
  ["listsNew", "validate text tagged at a new 3-word topic", "a text tagged at a new three-word topic on a chain with no topic yet, one publication by an author who has written before: three topic-word/1 pages (13, 12 and 12 bytes), two topic/1 paths, a 61-byte text/1, its first TAG at the path. Twelve of its appends land on an empty list and six open a word (the three record lists of each Type, the paths' reference lists, the tag's lists)",
    "First post (k3j9x2ab): the paper theme reads best on a phone.", thread("k3j9x2ab"), "New"],
  ["listsExist", "validate text tagged at that topic, a second post", "the same author's second text at that topic: a 43-byte text/1 and its first TAG at a fresh position. Every list holds one entry, so every append opens a word: the author's own list and the shared list at the topic, four roll-ups, the text Type's two lists",
    "Second post (k3j9x2ab), by the same author.", null, "Existing"],
  ["listsExist", "validate text tagged at that topic, a third post", "the same author's third text there (24 bytes): every list in use, every append inside a word",
    "Third post, same author.", null, "Existing"],
  ["listsExist", "validate text tagged at that topic, a fourth post", "the same author's fourth text there (24 bytes): every list in use",
    "Fourth post, same author", null, "Existing"],
  ["listsNew", "validate text tagged at a second new 3-word topic", "a text tagged at a second new three-word topic on the chain that holds the first: three pages, two paths, a 60-byte text, its first TAG. The record lists are in use; the new paths' reference lists and the tag's lists are new",
    "First post (zz81qq07): another thread, all of it new today..", thread("zz81qq07"), "New"],
];
/** The words of test_model_validate_words: [label, the word]. */
const WORDS = [
  ["cafe", "caf\u00e9"], ["moskva", "\u043c\u043e\u0441\u043a\u0432\u0430"], ["nihongo", "\u65e5\u672c\u8a9e"], ["hiragana", "\u306b\u307b\u3093\u3054"],
  ["katakana voiced", "\u30ac\u30ae\u30b0\u30b2\u30b4"], ["greek", "\u03b5\u03bb\u03bb\u03b7\u03bd\u03b9\u03ba\u03ac"], ["angstrom", "\u00e5ngstr\u00f6m"], ["naive-cafe", "na\u00efve-caf\u00e9"],
  ["hangul", "\ud55c\uad6d\uc5b4"], ["tieng-viet", "ti\u1ebfng-vi\u1ec7t"], ["arabic", "\u0627\u0644\u0639\u0631\u0628\u064a\u0629"], ["hebrew", "\u05e2\u05d1\u05e8\u05d9\u05ea"],
  ["japanese mixed", "\u65e5\u672c\u8a9e\u306e\u30c6\u30ad\u30b9\u30c8"], ["thai", "\u0e20\u0e32\u0e29\u0e32\u0e44\u0e17\u0e22"], ["thai tone mark", utf8("e0b899e0b989e0b8b2")],
  ["hindi", utf8("e0a4b9e0a4bfe0a4a8e0a58de0a4a6e0a580")], ["hebrew points", utf8("d7a9d6b8d7812dd79cd795d79d")], ["x 10 acutes", `x${"\u0301".repeat(10)}`],
  ["85 hangul", "\uac01".repeat(85)], ["127 e-acute", "\u00e9".repeat(127)], ["126 e-acute cyrillic", "\u00e9\u043c".repeat(63)], ["63 four-byte", "\u{20000}".repeat(63)],
  ["42 hangul with trailing jamo", "\uac01\u11a8".repeat(42)], ["85 x acute", "x\u0301".repeat(85)], ["36 e-circumflex-acute 2 overlays", "\u1ebf\u0334\u0335".repeat(36)],
  ["e-circumflex-acute 126 overlays", `\u1ebf${"\u0334\u0335\u0336".repeat(42)}`], ["ascii 100", "abcde".repeat(20)], ["ascii 255 dots", "a.b".repeat(85)],
  // the seven named shapes of test/profiles/TopicNfcVectors.t.sol, the same bytes as GasModel.t.sol
  ["ceiling dearest found", utf8(`e0b79dccb4${"f09684a7".repeat(31)}cc81${"f09684a7".repeat(31)}`)],
  ["ceiling 01df 05c2 and 16127", utf8(`c79fd782${"f09684a7".repeat(35)}cc81${"f09684a7".repeat(27)}61`)],
  ["ceiling 63 times 16127", utf8(`${"f09684a7".repeat(63)}616161`)],
  ["ceiling 16121 and 113c5 by turns", utf8(`${"f09684a1f0918f85".repeat(31)}f09684a1616161`)],
  ["ceiling a letter and 63 times 16121", utf8(`616161${"f09684a1".repeat(63)}`)],
  ["ceiling e-acute 0316 63 times", utf8(`${"c3a9cc96".repeat(63)}616161`)],
  ["ceiling e-circumflex-acute 126 overlays", `\u1ebf${"\u0334\u0335\u0336".repeat(42)}`],
  ["51 times e-circumflex-acute overlay", "\u1ebf\u0334".repeat(51)],
  ["63 times 16d68", utf8(`${"f096b5a8".repeat(63)}616161`)], ["16d43 16d67 31 times", utf8(`${"f096b583f096b5a7".repeat(31)}616161`)],
  ["yoruba", utf8("e1bb8dcc8072e1bb8dcc80")], ["bengali", utf8("e0a6ace0a6bee0a682e0a6b2e0a6be")], ["tamil", utf8("e0aea4e0aeaee0aebfe0aeb4e0af8d")],
  ["20000 and e-acute 42 times", utf8("f0a08080c3a9".repeat(42))],
];
const WIDE_WORDS_NOTE = "wideWords: a topic word with a byte outside ASCII is priced by an upper bound (constants.wordRule: wideScalar and wideAscii for a plain word, wideByteBound for every other), each an upper bound over its class (wideScalar: the dearest word of letters alone found; wideByteBound: the ceiling of test/profiles/TopicNfcVectors.t.sol on the check, above the dearest word its search found), so every other word is over-predicted: stated here (maxOverErrorPercent, maxOverGas), excluded from the profile's maxima, and still held to 15% of under-prediction (minOverGas is the smallest margin; negative when a word costs more than its price).";
const BEYOND_CLAIM = "beyondClaim";
/** A composite whose later statements run in a list of more than laterLists.shortTierMaxEntries and fewer than
 *  laterLists.claimEntries entries (assigned from its actions, whatever state it names). */
const MID_LIST = "midList";
/** Words with a byte outside ASCII: wordRule prices them by an upper bound (the dearest word of their class), so their
 *  over-prediction is stated on its own (profiles.<pair>.wideWords) and only their under-prediction is held to the
 *  bound. */
const WIDE_WORDS = "wideWords";
const MID_LIST_NOTE = "midList: between 49 and 1,023 entries a later statement is priced by the long-tier rows, which are measured at entry 1,024 of a 1,025-entry list, so it is over-priced. midList composites are predicted and reported like every composite and are excluded from the stated maxima (maximaExcludeStates); their over-prediction is stated on its own (maxMidListOverErrorPercent, and on amsterdam maxMidListOverExecutionErrorPercent), taken over the midList composites, among them the measured worst cases (32 TAG or FOLDER masks or releases at one place holding exactly 49 entries: the rows with the largest long-over-short ratios). Their UNDER-prediction is still held to 15%: a midList composite under-predicted beyond 15% (all gas, or execution gas on amsterdam) fails the run.";
/** The guarded composites' sizes, [prague, amsterdam]: the planner's largest guarded batch of each shape
 *  (tools/gas-plan.mjs shapes movesToFreshGuarded, folderMasksGuarded, folderRestoresGuarded,
 *  tagNumberChangesGuarded), the constants G_* of GasModel.t.sol. */
const GUARDED = { moves: [20, 24], masks: [53, 53], restores: [47, 47], numbers: [61, 63] };
/** The removed-names composites (GasModel.t.sol `_sizes`): [create, withName, k] for k = 2 and the planner's largest
 *  batch of the shape on each schedule (the constants CREATE_REMOVED_* and MOVE_REMOVED_* there). */
const REMOVED_NAMES = [
  ...[[true, true, [2, 11, 12]], [true, false, [2, 13, 16]], [false, true, [2, 18, 19]], [false, false, [2, 25, 25]]]
    .flatMap(([create, withName, ks]) => [...new Set(ks)].map((k) => [create, withName, k])),
];
const VALIDATION = [
  { state: "listsNew", key: "validate create file", what: "M1 create file: CREATE, PUBLISH root form 0 (18-byte document), PUBLISH name (10 B), BIND HEAD, BIND FOLDER (first entry of a folder)",
    actions: ["create", pub("files-root/1 form 0", 82), pub("files-name/3", 10), "bindHeadFresh", "bindFolderFreshFile"] },
  { state: "listsNew", key: "validate edit", what: "edit: PUBLISH child form 0 (18-byte document), BIND HEAD rebind",
    actions: [pub("files-child/1 form 0", 114), "bindHeadRebind"] },
  { state: "listsNew", key: "validate rename move", what: "rename + move (EfsFiles.move): PUBLISH name (9 B), RELEASE FOLDER, BIND FOLDER fresh (another folder)",
    actions: [pub("files-name/3", 9), later("releaseFolder", true, 1), "bindFolderFreshFile"] },
  { state: "listsNew", key: "validate create file at a path", what: "create file at a shared path (the FOLDER place is a registered two-word topic; the first entry at the path): CREATE, PUBLISH root form 0 (18-byte document), PUBLISH name (10 B), BIND HEAD, BIND FOLDER",
    actions: ["create", pub("files-root/1 form 0", 82), pub("files-name/3", 10), "bindHeadFresh", "bindFolderFreshFile"] },
  { state: "listsNew", key: "validate create file at a new path", what: "create file at a new shared path, registered in the same publication: PUBLISH topic-word (5 B), PUBLISH topic, CREATE, PUBLISH root form 0 (18-byte document), BIND HEAD, BIND FOLDER (the name published before)",
    actions: [pub("topic-word/1", 5), pub("topic/1", 64), "create", pub("files-root/1 form 0", 82), "bindHeadFresh", "bindFolderFreshFile"] },
  { state: "listsNew", key: "validate two chunks", what: "two 8,192-byte files-bytes/1 records (16,384 body bytes, the publication cap)",
    actions: [pub("files-bytes/1", 8192), pub("files-bytes/1", 8192)] },
  { state: "listsNew", key: "validate 40kb last publication", what: "last publication of a 40,000-byte file: chunk 4 (7,392 B), four spans, files-content/1 carrier 2, CREATE, root form 1, name (7 B), BIND HEAD, BIND FOLDER",
    actions: [pub("files-bytes/1", 7392), pub("files-span/1", 96), pub("files-span/1", 96), pub("files-span/1", 96), pub("files-span/1", 96), pub("files-content/1 carrier 2", 320), "create", pub("files-root/1 form 1", 96), pub("files-name/3", 7), "bindHeadFresh", "bindFolderFreshFile"] },
  { state: "listsNew", key: "validate tag 6 words all new", what: "a first tag on a fresh 6-word path: the fresh-position term plus five levels, every per-author and shared roll-up new",
    actions: ["bindTagFresh", levels("mineNew", 5), levels("sharedNew", 5)] },
  { state: "listsNew", key: "validate label new text", what: "a label with its text (EfsTopics.label): PUBLISH a new 24-byte text/1, BIND PROPERTY labelKey(\"en\") to it (a first statement)",
    actions: [pub("text/1", 24), "bindPropertyFresh"] },
  // the ordinary state: the author's lists exist (a folder that already holds one of the author's files, a file
  // already edited, a folder that already holds the author's entries, roll-ups that already hold entries)
  { state: "listsExist", key: "validate create file lists exist", what: "M1 create file in a folder that already holds one of the author's files: CREATE, PUBLISH root form 0 (18-byte document), PUBLISH name (10 B), BIND HEAD, BIND FOLDER",
    actions: ["create", pub("files-root/1 form 0", 82), pub("files-name/3", 10), "bindHeadFresh", "bindFolderFreshFile"] },
  { state: "listsExist", key: "validate create file at a path lists exist", what: "create file at a shared path that already holds one of the author's files: CREATE, PUBLISH root form 0 (18-byte document), PUBLISH name (10 B), BIND HEAD, BIND FOLDER",
    actions: ["create", pub("files-root/1 form 0", 82), pub("files-name/3", 10), "bindHeadFresh", "bindFolderFreshFile"] },
  { state: "listsExist", key: "validate edit lists exist", what: "a second edit of a file: PUBLISH child form 0 (18-byte document), BIND HEAD rebind",
    actions: [pub("files-child/1 form 0", 114), "bindHeadRebind"] },
  { state: "listsExist", key: "validate rename move lists exist", what: "rename + move into a folder that already holds the author's entries: PUBLISH name (9 B), RELEASE FOLDER, BIND FOLDER fresh",
    actions: [pub("files-name/3", 9), later("releaseFolder", true, 2), "bindFolderFreshFile"] },
  { state: "listsExist", key: "validate tag 6 words all existing", what: "a first tag on an existing 6-word path, every per-author and shared roll-up holding two entries: the fresh-position term plus five existing levels",
    actions: ["bindTagFresh", levels("mineExisting", 5), levels("sharedExisting", 5)] },
  // later statements across places and in long lists (GasModel.t.sol sections 8 and 9b)
  ...[
    ["across topics", "acrossPlaces", (c) => acrossK(c, 32, 1), true],
    ["at entry 11 across topics", "acrossPlaces", (c) => acrossK(c, 32, 12), false],
    ["at entry 47 across topics", "acrossPlaces", (c) => acrossK(c, 32, 48), false],
    ["at entry 48 across topics", "acrossPlacesBitsWord", (c) => acrossK(c, 32, 49), false],
    ["at entry 1024 across topics", "longLists", (c) => acrossK(c, 16, 1025), false],
    ["at entry 4096 across topics", BEYOND_CLAIM, (c) => acrossK(c, 8, 4097), false],
    ["of 32 entries of 1025 at one topic", "longLists", (c) => oneK(c, 32, 1025), false],
  ].flatMap(([what, state, of, numbers]) => [
    // the masks at one entry and at entry 47 are fitted (LATER_PROBE), so they are not composites
    ...(LATER_PROBE.low.endsWith(` masks ${what}`) || LATER_PROBE.high.endsWith(` masks ${what}`) ? [] : [["masks", "unbindTag"]]), ["releases", "releaseTag"], ["restores", "restoreTag"], ...(numbers ? [["number changes", "bindTagNumberChange"]] : []),
  ].map(([kind, cost]) => ({ state, key: `validate tag ${kind} ${what}`, what: `tag ${kind} ${what}${state === BEYOND_CLAIM ? " (BEYOND THE CLAIM: reported, not in the stated maxima)" : ""}`, actions: of(cost) }))),
  { state: "longLists", key: "validate tag number changes of 32 entries of 1025 at one topic", what: "tag number changes (re-binds: no tier) of 32 spread entries of a 1,025-entry list at one topic", actions: oneK("bindTagNumberChange", 32, 1025) },
  ...[
    ["across folders", "acrossPlaces", (c) => acrossK(c, 32, 1), ["masks", "releases", "re-binds", "restores"]],
    ["at entry 48 across folders", "acrossPlacesBitsWord", (c) => acrossK(c, 32, 49), ["masks", "releases", "restores"]],
    ["at entry 1024 across folders", "longLists", (c) => acrossK(c, 16, 1025), ["masks", "releases", "restores"]],
    ["of 8 entries of 1025 in one folder", "longLists", (c) => oneK(c, 8, 1025), ["masks", "releases", "re-binds", "restores"]],
  ].flatMap(([what, state, of, kinds]) => kinds.map((kind) => ({ state, key: `validate folder ${kind} ${what}`, what: `folder ${kind} ${what}`,
    actions: of({ masks: "unbindFolder", releases: "releaseFolder", "re-binds": "bindFolderRebind", restores: "restoreFolder" }[kind]) }))),
  ...[["property", "unbindProperty"], ["same", "unbindSame"], ["broader", "unbindBroader"]].map(([p, cost]) => ({ state: "longLists", key: `validate ${p} masks of 8 entries of 1025 at one topic`,
    what: `${p.toUpperCase()} masks of 8 spread entries of a 1,025-entry list at one topic`, actions: oneK(cost, 8, 1025) })),
  // the list release: a yes after a lone no, its later variants, a restore at a word-opening position, folders, HEADs
  // (GasModel.t.sol section 10)
  { state: "acrossPlaces", key: "validate tag yeses after lone noes across 32 topics of 48", what: "yeses after lone noes across 32 topics, each list 48 lone noes (count known: the short tier), each thing linked once", actions: acrossK("bindTagAfterNo", 32, 48) },
  { state: "withinClaim", key: "validate tag yeses after lone noes across 32 topics of 256", what: "yeses after lone noes across 32 topics, each list 256 lone noes (the long tier)", actions: acrossK("bindTagAfterNo", 32, 256) },
  { state: "longLists", key: "validate tag yeses after lone noes across 16 topics of 1025", what: "yeses after lone noes across 16 topics, each list 1,025 lone noes, the yes at entry 1,024", actions: acrossK("bindTagAfterNo", 16, 1025) },
  { state: "longLists", key: "validate tag yeses after lone noes of 32 entries of 1025 at one topic", what: "yeses after 32 spread lone noes of a 1,025-entry list at one topic", actions: oneK("bindTagAfterNo", 32, 1025) },
  { state: "acrossPlaces", key: "validate tag yeses after no then release across 32 topics", what: "no → release → yes across 32 topics (revision 2 before the yes: no history word; priced by bindTagAfterNo with revisionBefore 2)", actions: Array.from({ length: 32 }, () => later("bindTagAfterNo", true, 1, 2)) },
  { state: "acrossPlaces", key: "validate tag yeses after no then no across 32 topics", what: "no → no → yes across 32 topics (revision 2 before the yes)", actions: Array.from({ length: 32 }, () => later("bindTagAfterNo", true, 1, 2)) },
  { state: "acrossPlaces", key: "validate tag restores at revision 5 across 32 topics", what: "restores as the binding's sixth statement (revision 5 before them: a history word opens; restoreTag + historyWordOpen) across 32 topics", actions: Array.from({ length: 32 }, () => later("restoreTag", true, 1, 5)) },
  { state: "acrossPlaces", key: "validate folder yeses after hides across 32 folders", what: "binds after hides of entries never bound, across 32 folders holding the one hide, each file placed once elsewhere", actions: acrossK("bindFolderAfterNo", 32, 1) },
  { state: "acrossPlaces", key: "validate folder yeses after hide then release across 32 folders", what: "hide → release → bind across 32 folders (revision 2 before the bind)", actions: Array.from({ length: 32 }, () => later("bindFolderAfterNo", true, 1, 2)) },
  { state: "acrossPlaces", key: "validate folder yeses after hide then hide across 32 folders", what: "hide → hide → bind across 32 folders (revision 2 before the bind)", actions: Array.from({ length: 32 }, () => later("bindFolderAfterNo", true, 1, 2)) },
  { state: "longLists", key: "validate folder yeses after hides at entry 1024 across 16 folders", what: "binds after hides at entry 1,024 of 1,025-entry folders, across 16 folders", actions: acrossK("bindFolderAfterNo", 16, 1025) },
  { state: "longLists", key: "validate folder yeses after hides of 8 entries of 1025 in one folder", what: "binds after 8 spread hides of a 1,025-entry folder", actions: oneK("bindFolderAfterNo", 8, 1025) },
  { state: "acrossPlaces", key: "validate folder restores to new targets across 32 folders", what: "restores of hidden entries to new files already placed elsewhere, across 32 folders holding one entry", actions: acrossK("restoreFolder", 32, 1) },
  { state: "acrossPlaces", key: "validate head masks across 32 files", what: "masks of 32 files' HEADs (BOUND, revision 1)", actions: acrossK("unbindHead", 32, 1) },
  { state: "acrossPlaces", key: "validate head releases across 32 files", what: "releases of 32 files' HEADs", actions: acrossK("releaseHead", 32, 1) },
  { state: "acrossPlaces", key: "validate head restores to new revisions across 32 files", what: "restores of 32 masked HEADs to child revisions a second author's HEAD names", actions: acrossK("restoreHead", 32, 1) },
  { state: "acrossPlaces", key: "validate head yeses after lone noes across 32 files", what: "a second author's yeses after its lone noes on 32 files, naming the roots the first author's HEADs name", actions: acrossK("bindHeadAfterNo", 32, 1) },
  ...REMOVED_NAMES.flatMap(([create, withName, k]) => {
    const how = withName ? "name repeated" : "no name publish";
    const removed = Array.from({ length: k }, (_, j) => create
      ? ["create", pub("files-root/1 form 0", 82), ...(withName ? ["publishExisting"] : []), "bindHeadFresh", later("restoreFolder", j === 0, k)]
      : [...(withName ? ["publishExisting"] : []), later("releaseFolder", j === 0, k), later("restoreFolder", j === 0, k)]).flat();
    const fresh = Array.from({ length: k }, (_, j) => create
      ? ["create", pub("files-root/1 form 0", 82), ...(withName ? [pub("files-name/3", 10)] : []), "bindHeadFresh", "bindFolderFreshFile"]
      : [...(withName ? [pub("files-name/3", 10)] : []), later("releaseFolder", j === 0, k), "bindFolderFreshFile"]).flat();
    const freshHow = withName ? "name published" : "no name publish";
    return create
      ? [
        { state: "listsExist", key: `validate create ${k} files at removed names, ${how}`, what: `${k} create-file recipes at names the author removed from the root folder (the folder bind restores a RELEASED head to the new file), ${withName ? "each name PUBLISH a repeat (publishExisting)" : "no name PUBLISH"}`, actions: removed },
        { state: "listsNew", key: `validate create ${k} files at fresh names, ${freshHow}`, what: `the same ${k} create-file recipes at fresh names (an ordinary batch, for comparison), ${withName ? "each name PUBLISH new" : "the names published before"}`, actions: fresh },
      ]
      : [
        { state: "listsExist", key: `validate move ${k} files into removed names, ${how}`, what: `${k} moves into names the author removed from a folder (RELEASE at the old place, restore at the new), ${withName ? "each name PUBLISH a repeat (publishExisting)" : "no name PUBLISH"}`, actions: removed },
        { state: "listsNew", key: `validate move ${k} files to fresh names, ${freshHow}`, what: `the same ${k} moves to fresh names (an ordinary batch, for comparison), ${withName ? "each name PUBLISH new" : "the names published before"}`, actions: fresh },
      ];
  }),
  // guarded publications (GasModel.t.sol section 11b): the planner's largest guarded batch of each shape on each
  // schedule (GUARDED, the constants G_* there), the guard naming every head the batch writes with one principal
  ...[...new Set(GUARDED.moves)].map((k) => ({ state: "guarded", key: `validate guarded ${k} moves guarding their ${2 * k} heads`, what: `${k} moves of root-folder files to fresh names in another folder (no name PUBLISH: RELEASE, BIND FOLDER fresh), guarded over their ${2 * k} heads (1 principal × ${2 * k} positions, all written)`,
    actions: Array.from({ length: k }, (_, j) => [later("releaseFolder", j === 0, k), "bindFolderFreshFile"]).flat(), guard: { principals: 1, positions: 2 * k, written: 2 * k } })),
  ...[...new Set(GUARDED.masks)].map((k) => ({ state: "guarded", key: `validate guarded ${k} folder masks guarding their heads`, what: `${k} masks of root-folder entries (UNBIND of BOUND heads, the author's list holding ${k}), guarded over their ${k} heads`,
    actions: oneK("unbindFolder", k, k), guard: { principals: 1, positions: k, written: k } })),
  ...[...new Set(GUARDED.restores)].map((k) => ({ state: "guarded", key: `validate guarded ${k} folder restores to kept files guarding their heads`, what: `${k} restores of masked root-folder entries to their kept files (priced by restoreFolder, the new-target row), guarded over their ${k} heads`,
    actions: oneK("restoreFolder", k, k), guard: { principals: 1, positions: k, written: k } })),
  ...[...new Set(GUARDED.numbers)].map((k) => ({ state: "guarded", key: `validate guarded ${k} tag number changes guarding their heads`, what: `${k} number changes of asserted tags at one topic (the author's list holding ${k + 3}), guarded over their ${k} heads`,
    actions: oneK("bindTagNumberChange", k, k + 3), guard: { principals: 1, positions: k, written: k } })),
  { state: "guarded", key: "validate guarded lens edit 64 principals", what: "an edit of one file (PUBLISH child form 0, 114 B; BIND HEAD rebind) guarded by a 64-principal lens at its HEAD position: the author's head written, 63 other authors' BOUND HEADs (two words)",
    actions: [pub("files-child/1 form 0", 114), "bindHeadRebind"], guard: { principals: 64, positions: 1, written: 1, twoWords: 63 } },
  { state: "guarded", key: "validate guarded create 1 x 128 bound", what: "one CREATE guarded over 1 × 128 BOUND TAG heads (two words each, none written)", actions: ["create"], guard: { principals: 1, positions: 128, twoWords: 128 } },
  { state: "guarded", key: "validate guarded create 2 x 128 bound", what: "one CREATE guarded over 2 × 128 BOUND TAG heads (two words each, none written)", actions: ["create"], guard: { principals: 2, positions: 128, twoWords: 256 } },
  // mid-list (GasModel.t.sol section 10b and the guarded masks' plain twin): later statements at one place of 49 entries
  ...[["tag masks", "unbindTag", "at one topic"], ["tag releases", "releaseTag", "at one topic"], ["folder masks", "unbindFolder", "in one folder"], ["folder releases", "releaseFolder", "in one folder"]].map(([kind, cost, where]) => ({
    state: MID_LIST, key: `validate ${kind} of 32 entries of 49 ${where}`, what: `${kind} of 32 entries (17..48) of a 49-entry list ${where}: the mid-list worst case`, actions: oneK(cost, 32, 49) })),
  ...[...new Set(GUARDED.masks)].map((k) => ({ state: MID_LIST, key: `guard ${k} folder masks plain`, what: `the unguarded twin of "validate guarded ${k} folder masks guarding their heads": ${k} masks of root-folder entries, the author's list holding ${k}`, actions: oneK("unbindFolder", k, k) })),
  // folder marks (GasModel.t.sol section 10c): the walk on save, a save with its walk, a new folder, hides, and the later
  // statements across parents, at one parent and in a parent of 1,025 children
  { state: "listsNew", key: "validate marks of a new 5-word path", what: "the walk of a five-word path nobody has marked: five first marks, the top-level place's under the root (the lists at the root in use), four under topics nobody has marked at (both lists new at each)",
    actions: ["bindMarkFreshRoot", ...Array(4).fill("bindMarkFreshTopic")] },
  { state: "listsExist", key: "validate marks of a 5-word path another author marked", what: "the same walk by a second author: five first marks at positions that exist. Its own list holds one entry at the root and none below; the shared list holds four at the root and one at each level below. Its own list opens a word at the root and is new at the four below; the shared list opens a word at each of the four below (the list facts the suite logs)",
    actions: ["bindMarkSecondAuthorRoot", ...Array(4).fill("bindMarkSecondAuthorTopic")] },
  { state: "listsNew", key: "validate create file in a new 4-word folder with its marks", what: "a file saved into a new four-word folder (the path registered before; the lists at the root in use): the walk's four first marks, then CREATE, PUBLISH root form 0 (18-byte document), PUBLISH name (10 B), BIND HEAD, BIND FOLDER",
    actions: ["bindMarkFreshRoot", ...Array(3).fill("bindMarkFreshTopic"), "create", pub("files-root/1 form 0", 82), pub("files-name/3", 10), "bindHeadFresh", "bindFolderFreshFile"] },
  { state: "listsNew", key: "validate new folder", what: "a new folder under a two-word path nobody has marked anything under: PUBLISH topic-word (5 B), PUBLISH topic, BIND its pinned mark (a first mark under a topic, both lists new)",
    actions: [pub("topic-word/1", 5), pub("topic/1", 64), "bindMarkFreshTopic"] },
  { state: "listsExist", key: "validate new folder beside one", what: "a second new folder beside the first (both lists at the parent hold one entry: each opens a word): PUBLISH topic-word (6 B), PUBLISH topic, BIND its pinned mark",
    actions: [pub("topic-word/1", 6), pub("topic/1", 64), "bindMarkFreshTopic"] },
  { state: "listsExist", key: "validate new folder lists exist", what: "a third new folder beside those (both lists at the parent hold two entries: in use): PUBLISH topic-word (6 B), PUBLISH topic, BIND its pinned mark",
    actions: [pub("topic-word/1", 6), pub("topic/1", 64), "bindMarkFreshTopic"] },
  { state: "listsExist", key: "validate first marks of 3 children of one parent", what: "three first marks of children of one parent the author holds two marks at (lists in use). The row is measured one statement a parent, so the second and third, which find the parent warm, are over-stated",
    actions: Array(3).fill("bindMarkFreshTopic") },
  { state: "listsNew", key: "validate first marks at 3 parents another author marked in", what: "three first marks at fresh positions, one under each of three parents another author holds two marks at: the author's own list new at each, the shared list in use",
    actions: [...Array(3).fill("bindMarkFreshTopic")] },
  { state: "listsExist", key: "validate mark lone noes at fresh positions", what: "six first \"not this\" statements at positions nobody has stated: three children of the root, three of one topic, the author holding two marks at each parent (lists in use)",
    actions: [...Array(3).fill("unbindMarkLoneRoot"), ...Array(3).fill("unbindMarkLoneTopic")] },
  { state: "listsNew", key: "validate mark hides of children another author marked", what: "six hides (first \"not this\" statements) of children another author marked: three of the root, where the author's own list holds one entry, and three of one topic, where it holds none. A hide files nothing; the author's list opens a word for the first at the root (a list of one), is new for the first at the topic and opens a word for the second",
    actions: [...Array(3).fill("unbindMarkLoneSecondAuthorRoot"), ...Array(3).fill("unbindMarkLoneSecondAuthorTopic")] },
  // lists (GasModel.t.sol "lists"): the openings the constants are not fitted on, and two at once
  { state: "listsExist", key: "list own open at one", what: "a first FOLDER statement, the author's own list at the folder holding one entry (it opens a word; lists.ownOpen is fitted at six entries, which reads one word more), the shared list two",
    actions: ["bindFolderFreshFile"] },
  { state: "listsNew", key: "list posting open at one", what: "a first FOLDER statement by an author with nothing in the folder, another author's one entry there: its own list new, the shared list opening a word at one entry (lists.postingOpen is fitted at five)",
    actions: ["bindFolderFreshFile"] },
  { state: "listsExist", key: "list both open", what: "a first FOLDER statement with the author's own list at six entries and the shared list at ten: both open a word",
    actions: ["bindFolderFreshFile"] },
  // a text tagged at a topic (the SDK's text save; GasModel.t.sol test_model_validate_text_posts)
  ...TEXT_POSTS.map(([state, key, what, text, registers, level]) => ({ state, key, what,
    actions: [...(registers ? [...registers.map((w) => word(w)), pub("topic/1", 64), pub("topic/1", 64)] : []), pub("text/1", Buffer.byteLength(text)), "bindTagFresh", levels(`mine${level}`, 2), levels(`shared${level}`, 2)] })),
  // a word's shape (GasModel.t.sol test_model_validate_words): one topic-word/1 record a publication, the record lists in use
  ...WORDS.map(([key, text]) => {
    const a = word(text);
    const shape = a.wide ? `${a.wide.scalars} scalars outside ASCII and ${a.wide.asciiBytes} ASCII bytes, ${a.wide.plain ? "plain (no scalar that can make the rule take a segment apart): wideScalar and wideAscii" : "not plain: priced by its bytes (wideByteBound)"}` : "ASCII";
    return { state: a.wide ? WIDE_WORDS : "listsExist", key: `word validate ${key}`, what: `a topic-word/1 page of ${a.n} bytes, ${shape}`, actions: [a] };
  }),
  ...[
    ["across 32 parents", "one entry", "acrossPlaces", (c) => acrossK(c, 32, 1), true],
    ["of 8 children of 12 at one parent", "12 entries", "acrossPlaces", (c) => oneK(c, 8, 12), true],
    ["of 8 children of 1025 at one parent", "1,025 entries", "longLists", (c) => oneK(c, 8, 1025), true],
    ["at entry 1024 across 4 parents", "1,025 entries", "longLists", (c) => acrossK(c, 4, 1025), false],
  ].flatMap(([what, holds, state, of, numbers]) => [
    ...[["masks", "unbindMark"], ["releases", "releaseMark"], ["restores", "restoreMark"], ...(numbers ? [["number changes", "bindMarkNumberChange"]] : [])]
      .map(([kind, cost]) => ({ state, key: `validate mark ${kind} ${what}`, what: `folder-mark ${kind} ${what} (the author's list at a parent holds ${holds})`, actions: of(cost) })),
    { state, key: `validate mark yeses after lone noes ${what}`, what: `folder-mark yeses after lone noes ${what} (the author's list at a parent holds ${holds}), each child marked once by another author`, actions: of("bindMarkAfterNo") },
  ]),
  { state: "acrossPlaces", key: "validate untag a file from six topics", what: "untag one file from six topics (six RELEASEs), the author's list at each holding three entries", actions: acrossK("releaseTag", 6, 3) },
  { state: "acrossPlaces", key: "validate delete six files from three folders", what: "delete (RELEASE) six files from three folders, two from each, each folder holding four of the author's entries",
    actions: Array.from({ length: 6 }, (_, i) => later("releaseFolder", i % 2 === 0, 4)) },
];

// ---- the read-set guard (GasModel.t.sol section 11) ------------------------------------------------------------------
// Every guard row is a pair from one state: `guard <key> plain` (the publication without a guard) and `guard <key>
// guarded` (the same with it); the constants are fitted from the differences. The linear terms come from never-bound
// heads under a one-CREATE publication at n, m ∈ {1, 2, 4} together with the memory term, which is fitted on those and
// on the three mid sizes (16 × 16, 1 × 64, 64 × 1) and checked at the three largest (1 × 128, 2 × 128, 64 × 4:
// guard.nonLinearity).
const GUARD_GRID = [[1, 1], [2, 1], [4, 1], [1, 2], [2, 2], [4, 2], [1, 4], [2, 4], [4, 4]];
const GUARD_MID = [[16, 16], [1, 64], [64, 1]];
const GUARD_CHECK = [[1, 128], [2, 128], [64, 4]];
/** The memory term's variable: the guard's decoded words weigh n + m + 3·n·m (fitted, see guard.note). */
const guardX = (n, m) => n + m + 3 * n * m;
/** Written heads by what a planner sees (the head's state and targetKind before the action, the action's kind). */
const GUARD_WRITTEN = {
  guardHeadWritten: ["bind unset", "unbind unset", "bind bound", "unbind bound", "release bound", "bind masked never bound", "bind masked kept"],
  guardHeadWrittenUnread: ["unbind masked kept", "release masked kept"],
};
const GUARD_NOTE = "The read-set guard of a guarded publication (design §5.1; ILedger.execute's `guard` = abi.encode(ReadSet{principals[n], positions[m], expectedHeads[n·m]}), n ≤ planning.limits.maxReadSetPrincipals, m ≤ maxReadSetPositions, n·m ≤ maxReadCount). The ingress checks it inside prepare, before any action applies and before the index floor is set, and the core stores one fresh evidence word (readSetHash) and emits ReadSetChecked with the guard's bytes; the index does the same work guarded or not, so the guard is kernel gas only (`kernel` equals `constants`, and on amsterdam split.executionGas) and the floor formula and the work model are unchanged. A planner adds, once per guarded publication, guardFixed + (n − 1)·guardPrincipal + (m − 1)·guardPosition + Σ over the n·m heads of one head term + guardMemoryQuadratic·(n + m + 3·n·m)², to E (prague: constants; amsterdam: split.executionGas) and the same terms of `kernel` to K (tools/gas-plan.mjs guardCost). The head terms, by what the planner reads of the head (LedgerReads.head or LedgerViews.headsAt: state and targetKind before this publication) and whether this publication writes it: guardHeadWritten, a head one of this publication's actions writes, except the next case (the action's own access warms the head, and a BIND, or an UNBIND or RELEASE of a BOUND head, reads its target word too; measured at the dearest of a first bind, a first mask, a re-bind, a mask and a release of a BOUND head, a yes after a lone no and a restore to the kept target, which differ by less than 300 gas on both schedules: guard.parts); guardHeadWrittenUnread, a head this publication UNBINDs or RELEASEs while it is MASKED or RELEASED with targetKind ≠ 0 (apply never reads the kept target word, so the guard's read of it is cold); guardHeadTwoWords, a head not written whose targetKind ≠ 0 (BOUND, or MASKED or RELEASED with a kept target: the ingress loads the head's word and its stored target word); guardHeadOneWord, a head not written whose targetKind is 0 (UNSET, or a lone no: one word). The memory term is the kernel's quadratic memory cost of the guard's words (it decodes and re-encodes the read set and copies the guard into the event); its variable n + m + 3·n·m is an empirical fit, not a count (see nonLinearity). Calldata: the guard adds 224 + 32·(n + m + n·m) bytes to ILedger.execute's calldata (the abi encoding of the ReadSet; an empty guard already carries its offset and length words). The measured publications are transactions of their own (the model's note), so these terms already include those bytes at 16 / 4 gas per non-zero / zero byte, as the action constants include the actions' calldata. In a large batch the guard's memory lands on the kernel's larger memory and costs more than these terms, measured on a one-CREATE publication, predict: inside the validate guarded batches the guard itself is under-predicted by 1.3% (20 moves) to 7.4% (63 tag number changes), at most 22,539 gas, about 0.2% of the publication; no term is added for it, and the guarded composites are counted in the stated under-prediction maxima (except the folder masks, in a 53-entry list: midList). An earlier computed estimate (about 0.14M gas for a 50-position guard) was about 40% below the measurement; the rows here are measured.";

/** The guard constants from one measured quantity per row (`q(row)`). */
function fitGuard(rows, q) {
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  const get = (k) => { assert.ok(by[k], `no "model ${k}" measurement`); return q(by[k]); };
  const d = (key) => get(`guard ${key} guarded`) - get(`guard ${key} plain`);
  const unset = (n, m) => get(`guard create unset n${n} m${m} guarded`) - get("guard create plain");
  const sizes = [...GUARD_GRID, ...GUARD_MID];
  const [guardFixed, guardPrincipal, guardPosition, guardHeadOneWord, guardMemoryQuadratic] =
    lsq(sizes.map(([n, m]) => [1, n - 1, m - 1, n * m, guardX(n, m) ** 2]), sizes.map(([n, m]) => unset(n, m)));
  const parts = { headTwoWordsBound: d("create bound") - guardFixed, headTwoWordsMaskedKept: d("create masked kept") - guardFixed, headOneWordLoneNo: d("create lone no") - guardFixed };
  const g = { guardFixed, guardPrincipal, guardPosition, guardHeadOneWord, guardMemoryQuadratic, guardHeadTwoWords: Math.max(parts.headTwoWordsBound, parts.headTwoWordsMaskedKept) };
  for (const [name, keys] of Object.entries(GUARD_WRITTEN)) {
    for (const k of keys) parts[`written ${k}`] = d(`written ${k}`) - guardFixed;
    g[name] = Math.max(...keys.map((k) => parts[`written ${k}`]));
  }
  const predicted = (n, m) => guardCost(g, { principals: n, positions: m, written: 0, writtenUnread: 0, twoWords: 0, oneWord: n * m });
  const nonLinearity = [...GUARD_MID, ...GUARD_CHECK].map(([n, m]) => {
    const measured = unset(n, m);
    const linear = g.guardFixed + (n - 1) * g.guardPrincipal + (m - 1) * g.guardPosition + n * m * g.guardHeadOneWord;
    return { principals: n, positions: m, fitted: GUARD_MID.some(([a, b]) => a === n && b === m), measured, linearPredicted: round(linear), linearErrorGas: round(linear - measured), linearErrorPercent: Number((((linear - measured) / measured) * 100).toFixed(2)), predicted: round(predicted(n, m)), errorGas: round(predicted(n, m) - measured), errorPercent: Number((((predicted(n, m) - measured) / measured) * 100).toFixed(2)) };
  });
  return { ...g, parts, nonLinearity };
}

/** The guard's cost under fitted guard constants `g` (tools/gas-plan.mjs guardCost is the planner's copy). */
function guardCost(g, x) {
  return g.guardFixed + (x.principals - 1) * g.guardPrincipal + (x.positions - 1) * g.guardPosition
    + (x.written ?? 0) * g.guardHeadWritten + (x.writtenUnread ?? 0) * g.guardHeadWrittenUnread
    + (x.twoWords ?? 0) * g.guardHeadTwoWords + (x.oneWord ?? 0) * g.guardHeadOneWord
    + g.guardMemoryQuadratic * guardX(x.principals, x.positions) ** 2;
}
const GUARD_KEYS = ["guardFixed", "guardPrincipal", "guardPosition", "guardHeadWritten", "guardHeadWrittenUnread", "guardHeadTwoWords", "guardHeadOneWord", "guardMemoryQuadratic"];
const roundedGuard = (g) => Object.fromEntries(GUARD_KEYS.map((k) => [k, k === "guardMemoryQuadratic" ? Number(g[k].toFixed(4)) : round(g[k])]));

// every composite with a later statement the long tier prices in a list under the claim is midList, whatever state it names
for (const v of VALIDATION) {
  if (v.state === BEYOND_CLAIM) continue;
  // a later statement the long tier prices (a re-bind has no tier and never searches the list) in a list under the claim
  const longTier = (a) => /Long/.test(laterKey((k) => k in ACTIONS, { cost: a.later, first: false, firstAtPlace: a.firstAtPlace, entries: a.entries }, LATER_LISTS));
  if (v.actions.some((a) => a && typeof a === "object" && a.later && Number.isInteger(a.entries) && a.entries < LATER_LISTS.claimEntries && longTier(a))) v.state = MID_LIST;
}

/** Least squares y = X·β (normal equations, Gaussian elimination; tiny systems). */
function lsq(X, y) {
  const k = X[0].length;
  const A = Array.from({ length: k }, (_, i) => Array.from({ length: k + 1 }, (_, j) => (j < k ? X.reduce((s, r) => s + r[i] * r[j], 0) : X.reduce((s, r, t) => s + r[i] * y[t], 0))));
  for (let c = 0; c < k; c++) {
    let p = c;
    for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]];
    for (let r = 0; r < k; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let j = c; j <= k; j++) A[r][j] -= f * A[c][j];
    }
  }
  return A.map((r, i) => r[k] / r[i]);
}
const round = (x) => Math.round(x);

/** Constants from one measured quantity per row (`q(row)`: prague frame gas, amsterdam total / execution / state). */
function fit(rows, q, ceiling) {
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  const raw = (k) => { assert.ok(by[k], `no "model ${k}" measurement`); return q(by[k]); };
  // the list terms first (LIST_ROWS: one first FOLDER statement from five states of its two lists, no record in it)
  const list = Object.fromEntries(Object.entries(LIST_ROWS).map(([k, key]) => [k, raw(key)]));
  const lists = { ownNew: list.ownNew - list.inside, ownOpen: list.ownOpen - list.inside, postingNew: list.allNew - list.ownNew, postingOpen: list.postingOpen - list.inside };
  // every measurement the constants are fitted on is taken as if each of its list appends landed inside a word: the
  // list terms of the publication's own list facts (GasModel.t.sol _listFacts) come off first, so no constant holds a
  // list word, whatever state its row's lists were in when it was measured
  const listGas = (k) => Object.entries(by[k].lists ?? {}).reduce((g, [f, n]) => g + lists[f] * n, 0);
  const get = (k) => raw(k) - listGas(k);
  const marginal = (key) => get(`${key} k2`) - get(`${key} k1`);
  const impliedFixed = (key) => 2 * get(`${key} k1`) - get(`${key} k2`);
  // slopes and the files-bytes/1 base from the bytes sizes
  const bytesKeys = BYTES_SIZES.map((n) => `pub bytes ${n}`);
  const [bytesBase, perWord, perByte] = lsq(BYTES_SIZES.map((n) => [1, words(n), n]), bytesKeys.map(marginal));
  const body = (n) => perWord * words(n) + perByte * n;
  // a topic word's bytes (WORD_ROWS): the ASCII line, then every other row's excess over it at its own length
  const [asciiBase, wordPerByte] = lsq(WORD_ROWS.ascii.map(([, n]) => [1, n]), WORD_ROWS.ascii.map(([k, n]) => get(k) - body(n)));
  const asciiAt = (n) => asciiBase + body(n) + wordPerByte * n;
  const excess = ([k, n]) => get(k) - asciiAt(n);
  const [runA, runB] = WORD_ROWS.runs;
  const scalarInRun = (excess(runB) - excess(runA)) / (runB[2] - runA[2]);
  const wideFixed = excess(runA) - runA[2] * scalarInRun;
  // a scalar of a word of letters alone: the dearest of the mixed rows
  const perScalar = (r) => (excess(r) - wideFixed) / r[2];
  const dearMixed = WORD_ROWS.mixed.reduce((a, b) => (perScalar(b) > perScalar(a) ? b : a));
  // a byte of any other word: the dearest word found, and the ceiling on the check where the fitted quantity holds
  // the check's gas (`ceiling` is not passed for the state-gas part of a split: the check writes no state). Rounded
  // up, so that wideFixed + wideByteBound × 255 is never under the ceiling by a rounding.
  const byteMeasured = (excess(WORD_ROWS.dearest) - wideFixed) / WORD_ROWS.dearest[1];
  const byteByCeiling = ceiling ? Math.ceil((ceiling - Math.floor(wideFixed)) / 255) : null;
  const wordRule = {
    perByte: wordPerByte,
    wideFixed,
    wideScalar: perScalar(dearMixed),
    wideAscii: (excess(WORD_ROWS.withAscii) - excess(WORD_ROWS.one)) / WORD_ROWS.withAsciiBytes,
    wideByteBound: Math.max(byteMeasured, byteByCeiling ?? -Infinity),
  };
  const wordFit = {
    asciiResiduals: Object.fromEntries(WORD_ROWS.ascii.map(([k, n]) => [n, round(get(k) - asciiAt(n))])),
    scalarInRun: round(scalarInRun),
    excess: Object.fromEntries([WORD_ROWS.one, WORD_ROWS.withAscii, ...WORD_ROWS.runs, ...WORD_ROWS.mixed, WORD_ROWS.dearest].map((r) => [r[0], round(excess(r))])),
    perScalar: Object.fromEntries(WORD_ROWS.mixed.map((r) => [r[0], round(perScalar(r))])),
    wideScalarFrom: dearMixed[0],
    byteBound: {
      dearest: WORD_ROWS.dearest[0], byDearest: Math.ceil(byteMeasured),
      ceiling: ceiling ?? null, ceilingFrom: `${GRAMMAR_CEILING.file} ${GRAMMAR_CEILING.name}`, byCeiling: byteByCeiling,
      boundBy: byteByCeiling !== null && byteByCeiling >= byteMeasured ? "ceiling" : "dearest",
    },
  };
  const publishBase = { "files-bytes/1": bytesBase };
  const publishBaseBySize = {};
  for (const [shape, sizes] of Object.entries(SHAPES)) {
    // a word page's base is what is left at zero bytes: the word rule's scan is a term of its own (wordRule.perByte)
    const each = sizes.map(([key, n]) => marginal(key) - body(n) - (shape === WORD_SHAPE ? wordPerByte * n : 0));
    publishBase[shape] = each.reduce((s, x) => s + x, 0) / each.length;
    if (sizes.length > 1) publishBaseBySize[shape] = Object.fromEntries(sizes.map(([, n], i) => [n, round(each[i])]));
  }
  const action = Object.fromEntries(Object.entries(ACTIONS).map(([name, key]) => [name, marginal(key)]));
  // one history word: the same restore at a word-opening position against its row (LATER_ROWS.note)
  action.historyWordOpen = action.restoreTagAtHistoryWord - action.restoreTag;
  const sameTarget = Object.fromEntries(Object.entries(SAME_TARGET).map(([name, key]) => [name, marginal(key)]));
  // the fixed cost and the first use (CROSS): 2·k1 − k2 of every k1/k2 pair is kept (fit.impliedFixedByPair); `fixed`
  // is CREATE's, the cost of a publication before any indexed action, so a row added later never changes it
  const pairs = [...bytesKeys, ...Object.values(SHAPES).flat().map(([k]) => k), ...Object.values(ACTIONS), ...Object.values(SAME_TARGET)];
  const fixedByPair = Object.fromEntries(pairs.map((k) => [k, impliedFixed(k)]));
  const fixed = fixedByPair[ACTIONS.create];
  const sharedByPair = Object.fromEntries(Object.entries(CROSS).map(([cls, rows]) => [cls,
    Object.fromEntries(rows.map(([a, b]) => [`${a} + ${b}`, get(`${a} k1`) + get(`${b} k1`) - get(`cross ${a} + ${b}`) - fixed]))]));
  const shared = Object.fromEntries(Object.entries(sharedByPair).map(([cls, m]) => [cls, median(Object.values(m))]));
  // a kind's own first use: its implied fixed cost over CREATE's, less what its class shares
  const firstOf = (name, keys) => keys.reduce((t, k) => t + fixedByPair[k], 0) / keys.length - fixed - shared[firstClass(name)];
  const first = {
    anyIndexed: shared.indexed,
    anyPublish: shared.publish - shared.indexed,
    anyBind: shared.bind - shared.indexed,
    publishNew: Object.fromEntries([["files-bytes/1", bytesKeys], ...Object.entries(SHAPES).map(([shape, sizes]) => [shape, sizes.map(([k]) => k)])]
      .map(([shape, keys]) => [shape, firstOf(`publishNew ${shape}`, keys)])),
    ...Object.fromEntries(Object.entries(ACTIONS).filter(([name]) => firstClass(name)).map(([name, key]) => [name, firstOf(name, [key])])),
  };
  const laterProbe = (get(LATER_PROBE.high) - get(LATER_PROBE.low)) / LATER_PROBE.statements / LATER_PROBE.probes;
  const firstWriteSurcharge = get("first write fresh") - get("first write warm");
  const level = Object.fromEntries(Object.entries(LEVEL_ROWS).map(([k, key]) => [k, marginal(key) / LEVEL_SPAN]));
  const tagLevel = { mineNew: level.mineNew, mineExisting: level.mineExisting, sharedNew: level.allNew - level.mineNew, sharedExisting: level.allExisting - level.mineExisting };
  return { fixed, perWord, perByte, publishBase, action, first, laterProbe, firstWriteSurcharge, tagLevel, lists, wordRule, wordFit, inside: get, publishBaseBySize, fixedByPair, sharedByPair, sameTarget, guard: fitGuard(rows, q) };
}

function predict(c, actions, guard, lists) {
  let g = c.fixed + (guard ? guardCost(c.guard, guard) : 0);
  // the list terms, from the publication's own list facts as the suite read them from the chain (a planner computes
  // the same counts from reads: gas-plan firstListsOf, rollUpsOf, recordListsOf)
  for (const [k, n] of Object.entries(lists ?? {})) g += c.lists[k] * n;
  const keys = []; // the constants the actions are priced by (first use)
  let probes = 0;
  const has = (k) => k in c.action;
  for (const a of actions) {
    if (typeof a === "string") { g += c.action[a]; keys.push(a); }
    else if (a.later) {
      const planned = { cost: a.later, first: false, firstAtPlace: a.firstAtPlace, entries: a.entries };
      const key = laterKey(has, planned, LATER_LISTS);
      assert.ok(key in c.action, `no constant ${key}`);
      g += c.action[key] + historyWordAdds(LATER_ROWS_DOC, key, a.revisionBefore) * c.action.historyWordOpen;
      keys.push(key);
      probes += laterProbes(has, planned, LATER_LISTS);
    }
    else if (a.level) g += c.tagLevel[a.level] * a.n;
    else {
      g += c.publishBase[a.publish] + c.perWord * words(a.n) + c.perByte * a.n + (a.publish === WORD_SHAPE ? wordRuleCost(c, a.n, a.wide) : 0);
      keys.push(`publishNew ${a.publish}`);
    }
  }
  return g + firstUse(c.first, keys) + c.laterProbe * probes;
}

const rounded = (c) => ({
  fixed: round(c.fixed),
  perWord: round(c.perWord),
  perByte: Number(c.perByte.toFixed(1)),
  publishNew: Object.fromEntries(Object.entries(c.publishBase).map(([k, v]) => [k, round(v)])),
  ...Object.fromEntries(Object.entries(c.action).map(([k, v]) => [k, round(v)])),
  first: Object.fromEntries(Object.entries(c.first).map(([k, v]) => [k, typeof v === "number" ? round(v) : Object.fromEntries(Object.entries(v).map(([t, x]) => [t, round(x)]))])),
  laterProbe: round(c.laterProbe),
  firstWriteSurcharge: round(c.firstWriteSurcharge),
  tagLevel: Object.fromEntries(Object.entries(c.tagLevel).map(([k, v]) => [k, round(v)])),
  lists: Object.fromEntries(LIST_KEYS.map((k) => [k, round(c.lists[k])])),
  wordRule: Object.fromEntries(Object.entries(c.wordRule).map(([k, v]) => [k, k === "perByte" ? Number(v.toFixed(1)) : k === "wideByteBound" ? Math.ceil(v) : round(v)])),
});

/** The kernel's quote inputs exactly as the Realm of this schedule activates them (design §10.4), by schedule (a
 *  pair's floor limits are its schedule's: the target does not change a Realm's prices). */
const FLOOR_LIMITS = {
  prague: { floorFreshGas: LIMITS.floorFreshGas, floorRewriteGas: LIMITS.floorRewriteGas, kernelTail: LIMITS.kernelTail },
  amsterdam: GLAMSTERDAM_FLOOR,
  // Shanghai's storage prices are Berlin's, which are Prague's (GAS_SCHEDULES): the same floor prices, read from the table
  shanghai: { ...floorPrices("shanghai"), kernelTail: LIMITS.kernelTail },
};
/** An upper bound on the gas the ingress's dispatchIndex spends before its own 63/64 check (the whole dispatch,
 *  calldata decode, encoding, CALL and acknowledgement, is 1,947 on both schedules in the -vvvv traces). */
const DISPATCH_OVERHEAD = 2000;

const FLOOR_FORMULA = [
  "The kernel's quote (LedgerIngress._foldAndQuote, work-model formula 3, docs/WORK-MODEL-V3.md) over a publication of n actions: fresh10 = workModel.freshPerPublication + Σ over PUBLISH/REUSE (freshPerRef·types[T].refs, plus freshPerPublishFresh + freshPerDigestSpec·types[T].specs when the record is new, or freshPerPublishExisting when it exists: a repeat PUBLISH or any REUSE) + Σ over rows (fresh); rw10 = rwPerPublication + rwPerPublish per PUBLISH/REUSE + Σ over rows (rw); compute = computeBase + n·computePerAction + Σ over rows (compute). Each BIND/UNBIND/RELEASE adds one row by class: (freshPerBindFirst, rwPerBindFirst, computePerBindFirst) for a first statement (a BIND or UNBIND whose author's head at the position is UNSET), (freshPerRebind, rwPerRebind, computePerRebind) for a re-bind (a BIND on a BOUND head: a new target, or the same target with a new number), and (freshPerBindLater, rwPerBindLater, computePerBindLater) for every other later statement (a mask, a release, a restore; a RELEASE always); when its purpose word equals surchargePurpose (plain equality, as the kernel compares them; a statement's purpose is never zero, so a zero surchargePurpose surcharges nothing) the surcharge row of the same class is added too (surchargeFreshFirst, surchargeRwFirst, surchargeComputeFirst; surchargeFreshRebind, surchargeRwRebind, surchargeComputeRebind; surchargeFreshLater, surchargeRwLater, surchargeComputeLater). Every WITHDRAW after the first of a publication adds the later-statement row (without the surcharge). With no principal (indexFloor) every bind-kind action adds the largest of the three rows field by field, surcharge included. freshSlots = ceil(fresh10 / 10), rewrites = ceil(rw10 / 10). The kernel refuses a work model whose reply is not 32 words or whose formulaVersion is not 3 (E_WORK_MODEL).",
  "prefixFloor P = compute + freshSlots·limits.floorFreshGas + rewrites·limits.floorRewriteGas; finalReserve F = finalComputeBase + binds·finalComputePerBind + publishes·finalComputePerPublish (binds = the BIND/UNBIND/RELEASE count, publishes = the PUBLISH/REUSE count).",
  "The checks (design §6.4, §6.5): before callback i the kernel requires its gasleft g > F + T and forwards (g − F − T)·63/64 to the ingress, which spends at most dispatchOverhead, then requires (its gasleft)·63/64 ≥ R_i = max(0, P − the callbacks' spend so far) (E_INDEX_GAS otherwise); before the final phase it requires (g − T)·63/64 ≥ F. T = limits.kernelTail.",
  "Sufficient visible execution gas (G = the gas limit less intrinsic gas and calldata; E and K as measured carry the intrinsic cost and the calldata too, the model's note, so the condition is conservative by that much): G ≥ V = max(K + ceil((ceil(P·64/63) + dispatchOverhead)·64/63), E) + ceil(F·64/63) + T, where E is the publication's execution gas and K the kernel's own share of it (callbacks excluded): at callback i the gas spent so far is at most K plus the callbacks' spend s, and R_i·(64/63)² ≥ P·(64/63)² − s, so the kernel's spend and the floor never need more than K + P·(64/63)²; the final check needs at most E + F·64/63 + T.",
  "A planner uses the model's execution estimate for E (constants; split.executionGas where the schedule splits state gas off, amsterdam) and floor.kernel (the same model fitted with the callbacks removed) for K.",
  "ILedgerCommitments.indexFloor quotes without a principal, so it prices every bind-kind action with the largest of the three rows field by field: it is an upper bound on P only, and a consumer plans from this rule, never from indexFloor.",
  "Where F is smaller than the final phase it reserves for (named exceptions, measured on prague/prague in test/integration/FloorPlan.t.sol; the per-bind final reserve is set from first tags on distinct topics, design §10.4): a folder re-bind, F is 0.56 of the final phase; a first folder mark (CHILD_MARK) under a topic, 0.50 to 0.59 at the planned batch and 0.82 for one mark alone (1.04 under the root, covered); a create-file recipe, by design. In these shapes the kernel's final check passes on less gas than the final phase then uses, so only the planner's E pays the final phase: plan them from E as the condition above already does (V ≥ E + ceil(F·64/63) + T), never from P and F alone. The prefix floor P covers the callbacks in every shape measured.",
].join(" ");

function floorOf(rows, name, types) {
  const kernel = fit(rows, (r) => {
    assert.ok(Number.isInteger(r.kernelFrameGas), `${name}: no "model ${r.key} kernel frame gas" measurement`);
    return r.kernelFrameGas;
  }, GRAMMAR_GAS_CEILING);
  return {
    formula: FLOOR_FORMULA,
    quantity: "execution gas visible to the GAS opcode (on amsterdam the EIP-8037 state-gas reservoir is not visible and the cap counts execution gas only; on prague and shanghai all gas is execution gas)",
    workModel: WORK_MODEL,
    limits: FLOOR_LIMITS[parsePair(name).schedule],
    callGasRetained: { numerator: 63, denominator: 64 },
    dispatchOverhead: DISPATCH_OVERHEAD,
    types: Object.fromEntries(Object.entries(types).sort(([a], [b]) => a.localeCompare(b))),
    kernel: rounded(kernel),
    _kernel: kernel,
  };
}

function profile({ rows, types }, name) {
  const amsterdam = parsePair(name).schedule === "amsterdam";
  const total = (r) => r.frameGas + (r.frameStateGas ?? 0);
  const c = fit(rows, total, GRAMMAR_GAS_CEILING);
  const out = { quantity: amsterdam ? "frame gas + frame state gas (EIP-8037 execution + state)" : "frame gas", constants: rounded(c) };
  const sameTargetOf = (fitted) => Object.fromEntries(Object.entries(fitted.sameTarget).map(([k, v]) => [k, round(v)]));
  let ex = null;
  let st = null;
  if (amsterdam) {
    // every constant is a linear combination of measurements, so the split is the same fit on each part
    ex = fit(rows, (r) => r.frameGas, GRAMMAR_GAS_CEILING);
    st = fit(rows, (r) => r.frameStateGas ?? 0);
    out.split = { executionGas: rounded(ex), stateGas: rounded(st), note: "constants = executionGas + stateGas (up to rounding); the EIP-7825 per-transaction cap (2^24) counts executionGas only" };
  }
  out._sameTarget = { all: sameTargetOf(c), ...(amsterdam ? { execution: sameTargetOf(ex) } : {}) };
  out.fit = {
    fixedFrom: ACTIONS.create,
    wordRule: { rows: WORD_ROWS, ...c.wordFit },
    // how many measured publications had a list fact taken off before the fit (the composites keep theirs: validation[].lists)
    rowsWithListFacts: rows.filter((r) => r.lists).length,
    sharedByPair: Object.fromEntries(Object.entries(c.sharedByPair).map(([cls, m]) => [cls, Object.fromEntries(Object.entries(m).map(([k, v]) => [k, round(v)]))])),
    laterProbe: { ...LATER_PROBE },
    publishNewBaseBySize: Object.fromEntries(Object.entries(c.publishBaseBySize)),
    impliedFixedByPair: Object.fromEntries(Object.entries(c.fixedByPair).map(([k, v]) => [k, round(v)])),
    bytesResiduals: Object.fromEntries(BYTES_SIZES.map((n) => {
      const m = c.inside(`pub bytes ${n} k2`) - c.inside(`pub bytes ${n} k1`);
      return [n, round(m - (c.publishBase["files-bytes/1"] + c.perWord * words(n) + c.perByte * n))];
    })),
  };
  const floor = floorOf(rows, name, types);
  out._sameTarget.kernel = sameTargetOf(floor._kernel);
  const kernelFit = floor._kernel;
  delete floor._kernel;
  out.floor = floor;
  const roundParts = (g) => Object.fromEntries(Object.entries(g.parts).map(([k, v]) => [k, round(v)]));
  out.guard = {
    note: GUARD_NOTE,
    bytes: "224 + 32·(n + m + n·m): the guard's length, what it adds to ILedger.execute's calldata",
    constants: roundedGuard(c.guard),
    ...(amsterdam ? { split: { executionGas: roundedGuard(ex.guard), stateGas: roundedGuard(st.guard) } } : {}),
    kernel: roundedGuard(kernelFit.guard),
    parts: { [amsterdam ? "allGas" : "gas"]: roundParts(c.guard), ...(amsterdam ? { executionGas: roundParts(ex.guard) } : {}), kernel: roundParts(kernelFit.guard) },
    nonLinearity: { [amsterdam ? "allGas" : "gas"]: c.guard.nonLinearity, ...(amsterdam ? { executionGas: ex.guard.nonLinearity } : {}) },
  };
  out.rows = rows;
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  out.validation = VALIDATION.map((v) => {
    const m = by[v.key];
    assert.ok(m, `no "model ${v.key}" measurement`);
    const measured = total(m);
    const predicted = round(predict(c, v.actions, v.guard, m.lists));
    const row = { key: v.key, state: v.state, what: v.what, ...(m.lists ? { lists: m.lists } : {}), measured, predicted, errorPercent: Number((((predicted - measured) / measured) * 100).toFixed(2)), measuredKernelGas: m.kernelFrameGas, predictedKernelGas: round(predict(kernelFit, v.actions, v.guard, m.lists)), laterStatements: v.actions.filter((a) => a && typeof a === "object" && a.later).length };
    if (amsterdam) {
      row.measuredExecutionGas = m.frameGas;
      row.predictedExecutionGas = round(predict(ex, v.actions, v.guard, m.lists));
      row.measuredStateGas = m.frameStateGas ?? 0;
      row.predictedStateGas = round(predict(st, v.actions, v.guard, m.lists));
      row.executionErrorPercent = Number((((row.predictedExecutionGas - row.measuredExecutionGas) / row.measuredExecutionGas) * 100).toFixed(2));
      row.allGasOverBoundPercent = Number(allGasOverBoundPercent(row, LIMIT_PERCENT, FRESH_SLOT_STATE_GAS).toFixed(2));
    }
    return row;
  });
  // The stated maxima cover every composite within the claim; composites in state beyondClaim are reported with their
  // errors and excluded (maximaExcludeStates), as the floor excludes lists beyond its claim.
  out.maximaExcludeStates = [BEYOND_CLAIM, MID_LIST, WIDE_WORDS];
  const counted = out.validation.filter((v) => !out.maximaExcludeStates.includes(v.state));
  // the mid-list over-prediction, stated on its own (MID_LIST_NOTE)
  const mid = out.validation.filter((v) => v.state === MID_LIST);
  const midOver = (field) => { const v = mid.reduce((a, b) => (b[field] > a[field] ? b : a)); return [Number(v[field].toFixed(2)), v.key]; };
  out.midList = { note: MID_LIST_NOTE, composites: mid.map((v) => v.key) };
  [out.maxMidListOverErrorPercent, out.maxMidListOverErrorComposite] = midOver("errorPercent");
  // the words priced by an upper bound: their over-prediction stated on its own, in percent and in gas
  const wide = out.validation.filter((v) => v.state === WIDE_WORDS);
  const wideMost = (f) => wide.reduce((a, b) => (f(b) > f(a) ? b : a));
  const overGas = (v) => v.predicted - v.measured;
  out.wideWords = {
    note: WIDE_WORDS_NOTE, composites: wide.map((v) => v.key),
    maxOverErrorPercent: Number(wideMost((v) => v.errorPercent).errorPercent.toFixed(2)), maxOverErrorComposite: wideMost((v) => v.errorPercent).key,
    maxOverGas: overGas(wideMost(overGas)), maxOverGasComposite: wideMost(overGas).key,
    minOverGas: overGas(wideMost((v) => -overGas(v))), minOverGasComposite: wideMost((v) => -overGas(v)).key,
  };
  if (amsterdam) [out.maxMidListOverExecutionErrorPercent, out.maxMidListOverExecutionErrorComposite] = midOver("executionErrorPercent");
  // the largest composite error on ALL gas (prague: all gas is what the cap counts; amsterdam: execution + state gas,
  // the constants), and the composite that sets it
  const worst = (field) => counted.reduce((a, v) => (Math.abs(v[field]) > Math.abs(a[field]) ? v : a));
  // the largest UNDER-prediction (predicted below measured), as a positive percent (0 when no composite is low)
  const under = (field) => counted.reduce((a, v) => (v[field] < a[field] ? v : a));
  const underOf = (field) => { const v = under(field); return v[field] < 0 ? [Number((-v[field]).toFixed(2)), v.key] : [0, null]; };
  out.maxAbsErrorPercent = Math.abs(worst("errorPercent").errorPercent);
  out.maxAbsErrorComposite = worst("errorPercent").key;
  [out.maxUnderErrorPercent, out.maxUnderErrorComposite] = underOf("errorPercent");
  // the largest OVER-prediction on all gas (0 when no composite is high): a bound on prague, stated on amsterdam with
  // each composite's own bound (allGasOverBoundPercent)
  const over = (field) => counted.reduce((a, v) => (v[field] > a[field] ? v : a));
  const overOf = (field) => { const v = over(field); return v[field] > 0 ? [Number(v[field].toFixed(2)), v.key] : [0, null]; };
  [out.maxOverErrorPercent, out.maxOverErrorComposite] = overOf("errorPercent");
  if (amsterdam) {
    // amsterdam only: the largest composite error on EXECUTION gas (split.executionGas against the measured frame gas),
    // the figure that bounds the EIP-7825 2^24 cap condition there (the cap counts execution gas only)
    out.maxAbsExecutionErrorPercent = Math.abs(worst("executionErrorPercent").executionErrorPercent);
    out.maxAbsExecutionErrorComposite = worst("executionErrorPercent").key;
    [out.maxUnderExecutionErrorPercent, out.maxUnderExecutionErrorComposite] = underOf("executionErrorPercent");
    [out.maxOverExecutionErrorPercent, out.maxOverExecutionErrorComposite] = overOf("executionErrorPercent");
  }
  return out;
}

const LISTS_METHOD = `Every row that appends to a list is measured with that list in use and the append inside a word; the list terms add what an empty list and a new word cost: gas += lists.ownNew | ownOpen for the author's own list at the place of a first TAG, FOLDER or folder-mark statement, lists.postingNew | postingOpen for every other list the action appends to (the top-level lists says which lists, which counts, and the reads). Measured: one first FOLDER statement from five states of its two lists, each a single publication from the same snapshot (rows "${Object.values(LIST_ROWS).join('", "')}"): ownNew = own new − inside, ownOpen = own open − inside (the own list at six entries), postingNew = all new − own new, postingOpen = posting open − inside (the shared list at five entries). TAG, FOLDER and folder-mark statements file in the same two stores, and a record list is a list of the posting store like a place's shared list, so the four constants serve them all. The suite reads every measured publication's list facts from the chain (GasModel.t.sol _listFacts) and logs them. The tool takes the list terms of a publication's own facts off its measurement before it fits any constant, so no constant holds a list word whatever state its row's lists were in (fit.rowsWithListFacts counts the publications that had any; the Topics Types' rows and the first TAG, FOLDER and folder-mark rows are also set up with their lists in use), and it adds the terms to each composite from that composite's facts (validation[].lists)`;
const WORD_RULE_METHOD = `A topic-word/1 record runs the word rule on its bytes (src/profiles/TopicProfile.sol wordRefusal, TopicNfc.sol): cost = publishNew["topic-word/1"] + perWord·ceil(n/32) + perByte·n + wordRule.perByte·n, and for a word with a byte outside ASCII + wordRule.wideFixed + (a plain word: wideScalar × its scalars outside ASCII + wideAscii × its ASCII bytes; any other word, and any word a planner does not classify: wideByteBound × n). Plain: no scalar of the word can make the rule take a segment apart (the top-level wordRule.plain; tools/gas-plan.mjs NOT_PLAIN, wordOf). The wide terms are upper bounds: what the rule costs depends on which stretch of its tables each scalar falls in and on whether a scalar forces a segment to be taken apart, which a planner without the tables cannot tell, so each class is priced at an upper bound over the class and every other word is over-predicted (profiles.<pair>.wideWords). Measured: single publications of one word from one state (fit.wordRule.rows). perByte: least squares of the ASCII rows less the body terms, over their lengths (fit.wordRule.asciiResiduals); every other row is its excess over that line at its own length (fit.wordRule.excess). wideFixed = excess(12 kanji) − 12 × (excess(85 kanji) − excess(12 kanji)) / 73; wideScalar = the dearest, a scalar, of three words of letters alone whose scalars are each in another stretch of the tables than the one before: (excess − wideFixed) / scalars (fit.wordRule.perScalar, wideScalarFrom); wideAscii = (excess(abc + an accented letter) − excess(the accented letter)) / 3; wideByteBound = the larger of two figures, rounded up (fit.wordRule.byteBound): (excess of the dearest admitted word found − wideFixed) / 255, that word being the one the search of ${GRAMMAR_CEILING.file} ended on (U+0DDD U+0334, then U+16127 sixty-two times with one U+0301 in the middle, 255 bytes), measured here as a whole registration; and (${GRAMMAR_CEILING.name} − wideFixed) / 255, that test's ceiling on one call of the check for any admitted word. So wideFixed + wideByteBound × 255 covers a check that costs the ceiling. If the ceiling is ever raised the model must be regenerated (tools/test/gas-word-rule.test.mjs fails until it is). publishNew["topic-word/1"] is therefore the base at zero bytes (until efs-gas-model/3 it was the average base of a 12-byte and a 40-byte word, the scan inside it)`;
const TAG_LEVELS_METHOD = `a first TAG statement (either sign) on an n-word topic = bindTagFresh (no author has stated anything at the position) or bindTagSecondAuthor (the position exists; measured as a first yes, which files one place entry, so it is an upper bound for a first no there) + Σ over its n − 1 proper ancestors of tagLevel.mineNew | mineExisting (the author's scope-below list at that ancestor is empty | not) + (a fresh position, either sign, or a first yes at an existing position: every filing) tagLevel.sharedNew | sharedExisting (the place-below list at that ancestor is empty | not); a roll-up that is not empty and whose append opens a word (one entry, or a multiple of five) is priced as existing plus lists.postingOpen (until efs-gas-model/3 it was priced as new, about 5,300 gas too low). Measured: (k2 − k1) / ${LEVEL_SPAN} of a first statement on a 2-word and on a 6-word topic from the same state (rows "tag level all new | all existing": a first tag at a fresh position; "mine new | mine existing": a first no at an existing position, which files nothing below); shared = all − mine`;
/** The planning rule (tools/gas-plan.mjs implements it; tools/release.mjs reads txGasCap and headroomPercent from here). */
/** The caps the shanghai/shanghai pair, whose schedule has no protocol cap, is given planned batch sizes at. */
const SHANGHAI_PLANNED_CAPS = [16_777_216, 30_000_000, 60_000_000];
/** The per-transaction cap of each measured pair (keyed "<target>/<schedule>"): the schedule's protocol cap
 *  (tools/deploy-plan.mjs GAS_SCHEDULES), or a parameter where it has none. */
const CAP_RULES = {
  prague: "EIP-7825 (Osaka): a transaction whose gas limit exceeds the cap is invalid; the cap counts all gas",
  amsterdam: "EIP-7825, and EIP-8037: the cap counts execution gas only; state gas is drawn from the reservoir above it",
  shanghai: "No EIP-7825 on this schedule. The cap is the chain's own per-transaction gas limit: what one transaction may use there, at most the block gas limit, and lower where the chain or its nodes say so (chains/<name>.json txGasCap). It is a parameter a planner must be given (a deployment document's chain.txGasCap, a chain profile, or a value read from the chain); this model has no default for it. The cap counts all gas.",
};
const txGasCapOfPair = (pair) => {
  const { schedule } = parsePair(pair);
  const cap = GAS_SCHEDULES[schedule].txGasCap;
  return cap === null
    ? { cap: null, parameter: true, rule: CAP_RULES[schedule], plannedAt: SHANGHAI_PLANNED_CAPS, plannedAtNote: "The caps this model gives planned batch sizes for (profiles[pair].plannedAtCaps; test/vectors/floor-plan.json caps[pair]): 16,777,216 (the cap of the other schedules, and the one test/integration/FloorPlan.t.sol proves), 30,000,000 (Humanode Testnet 5's planning cap, chains/humanode-testnet5.json) and 60,000,000. They are examples, not limits of the model." }
    : { cap, parameter: false, rule: CAP_RULES[schedule] };
};
/** The planning rule (tools/gas-plan.mjs implements it; tools/release.mjs reads txGasCapBySchedule and headroomPercent from here). */
const PLANNING = {
  rule: "A publication is planned when it is inside limits (1 ≤ actions ≤ maxActions, bind-kind actions ≤ maxBindsPerPublication, PUBLISH body bytes ≤ maxBodyBytesPerPublication) and max(E, V) ≤ floor(txGasCap × (100 − headroomPercent) / 100), on the (target, schedule) pair of the chain: txGasCap the per-transaction gas limit of that pair (txGasCapBySchedule, keyed \"<target>/<schedule>\": EIP-7825's on the prague and amsterdam schedules; on shanghai, which has no such rule, the chain's own per-transaction gas limit, a parameter the planner is given), E the model's execution estimate (constants; split.executionGas where the schedule splits state gas off, amsterdam), V the floor's visible-gas requirement (profiles[\"<target>/<schedule>\"].floor.formula). A guarded publication is also inside the read-set limits (principals ≤ maxReadSetPrincipals, positions ≤ maxReadSetPositions, principals × positions ≤ maxReadCount) and its E and K carry profiles[\"<target>/<schedule>\"].guard once. A shape that does not fit is split into publications before it is signed, never shortened; eth_estimateGas on the exact call stays the authority before sending, and the gas limit comes from the estimate, never from V.",
  txGasCapBySchedule: Object.fromEntries(PAIR_KEYS.map((k) => [k, txGasCapOfPair(k)])),
  headroomPercent: 15,
  headroomCovers: "the model's own error over the validation composites (the 21,000 intrinsic cost and the calldata are inside E, K and V: the model's note; earlier releases listed them here) in both states (the author's lists new and existing). The cap condition is tested against the under-prediction of the gas the cap counts (headroom exists to stop a plan coming out too small; an over-prediction only costs batch size): on prague all gas, profiles.prague.maxUnderErrorPercent; on amsterdam execution gas only, profiles.amsterdam.maxUnderExecutionErrorPercent. The maximum-error fields keep their meaning (maxAbsErrorPercent, and on amsterdam maxAbsExecutionErrorPercent); profiles.amsterdam.maxAbsErrorPercent is the all-gas error (execution + state gas), which bounds the publication's total against the block, never the 2^24 cap. Each figure names its composite (maxAbsErrorComposite, maxUnderErrorComposite, maxAbsExecutionErrorComposite, maxUnderExecutionErrorComposite), each is taken over the composites whose state is not in maximaExcludeStates. The under-prediction fields and the over-prediction of the gas the cap counts (profiles.prague.maxOverErrorPercent, profiles.amsterdam.maxOverExecutionErrorPercent) are at most headroomPercent; profiles.amsterdam.maxOverErrorPercent (all gas) is stated with a per-composite bound (method.maxima)",
  limits: { maxActions: LIMITS.maxActions, maxBindsPerPublication: LIMITS.maxBindsPerPublication, maxBodyBytesPerPublication: LIMITS.maxBodyBytesPerPublication, maxReadSetPrincipals: LIMITS.maxReadSetPrincipals, maxReadSetPositions: LIMITS.maxReadSetPositions, maxReadCount: LIMITS.maxReadCount },
};
/** Read by the planner with constants.lists: the state of a list's next append from its count, which lists an action
 *  appends to, and the read of each count (tools/gas-plan.mjs listState, appendsOf, firstListsOf, rollUpsOf,
 *  recordListsOf). */
const LISTS = {
  posting: { new: { entries: [0] }, open: { entries: [1], entriesMultipleOf: 5 }, constants: { new: "postingNew", open: "postingOpen" },
    note: "A list of the posting store: the first entry in the head word, word 0 written with the second, then five to a word. Empty: its next append is new. One entry, or a multiple of five: its next append opens a word." },
  own: { new: { entries: [0] }, open: { entriesModulo: 5, remainders: [1] }, constants: { new: "ownNew", open: "ownOpen" },
    note: "An author's own list at a place (the bitmap store): the first entry in the head, then five to a word from entry 1. Empty: new. 1, 6, 11, ... entries: its next append opens a word (at one entry it costs about 2,100 less than ownOpen, which is measured at six)." },
  firstStatements: {
    purposes: ["TAG", "FOLDER", "CHILD_MARK"],
    own: "every first statement (the author's head at the position UNSET; either sign) appends to the author's own list at the place (purpose, subject): TopicLookupReader.entryCount(author, purpose, place, below = false).count",
    shared: "a first statement at a position nobody has stated (either sign) and a first yes at one that exists append to the place's shared list, a posting list: TopicLookupReader.placeCount(purpose, place, below = false).filings. A first \"not this\" at a position another author has stated appends nothing there.",
    notCounted: "The position's own list of authors and, for a tag, the lists keyed by the thing tagged are inside the rows: new in the fresh rows, in use (one author before: a word opens) in the second-author rows. A third and later author is over-priced by the second-author rows (about 34,100 for a tag, 17,100 for a folder entry or a mark); a thing tagged at exactly one other place costs about 10,600 more than the row.",
  },
  rollUps: "A first TAG statement appends to the author's roll-up at each proper ancestor (entryCount(author, TAG, ancestor, below = true).count) and, when it files, to the shared roll-up there (placeCount(TAG, ancestor, below = true).filings); both are posting lists. Empty: the level is tagLevel.mineNew | sharedNew and no list term. Not empty: tagLevel.mineExisting | sharedExisting, plus lists.postingOpen when the append opens a word.",
  records: {
    lists: "Every PUBLISH and every REUSE, of any Type, appends to two posting lists: the author's records (IIndexReads.postingHeadOf(family by-author, Type 0, ordinal 0, the author's principal id)) and the Type's records (family by-type, the Type, ordinal 0, value 0). A new record appends to a third, the Type's distinct records (family unique-by-type, the same key as by-type). A new topic/1 record appends to two more, one per reference: its parent's children (family reference-position, the Type, ordinal 0, the parent's id) and its word's paths (ordinal 1, the word page's id); a record whose parent or word is new in the same publication finds that list empty.",
    referenceLists: ["topic/1"],
    note: "The author's list takes every record the author publishes, of any Type, so within a publication count its earlier records. Over a long batch a posting list opens a word every fifth append, so each record list adds postingOpen / 5 an append on average: a planner that reads no count prices each list by the unread rule, at most one postingNew above the truth a list. Not counted, and so inside the rows as they were measured: the reference lists of every Type but topic/1 (a new file's records name the file, so those lists are new, as in the rows), a repeated record's own list, the digest lists.",
  },
  unread: "A count the planner has not read is priced at the dearest start: the dearer of an empty list and a list of one entry over the appends the publication makes to it (tools/gas-plan.mjs appendsOf).",
  note: "The count is the list's before the append, so a publication with several appends to one list counts its own earlier ones. An opening costs more than an empty list in both stores (a new word and a rewrite of the head against the head alone).",
};
/** Read by the planner with constants.wordRule. */
const WORD_RULE = {
  shape: WORD_SHAPE,
  wide: "a word with a byte of 0x80 or more",
  plain: `no scalar of the word has General_Category M (Mn, Mc, Me), none is a conjoining jamo vowel or trailing consonant (U+1160 to U+11FF, U+D7B0 to U+D7FF), none is U+16D67 or U+16D68 (the two scalars that join the one before and are letters), none is a joiner (U+200C, U+200D: the rule judges each by its neighbours), and none is unassigned in the planner's own Unicode (Cn: a planner whose Unicode is older than the chain's tables, Unicode 18.0, must not class a mark it does not know as plain). At Unicode 18.0 that is every scalar with a combining class or NFC_Quick_Check = Maybe, and the two joiners. JavaScript: !${NOT_PLAIN}.test(word)`,
  scalars: "the word's scalars outside ASCII: its UTF-8 bytes of 0xC0 or more",
  note: `A planner that does not classify prices every wide word by wideByteBound × all of its bytes. wideByteBound is derived from the dearest word of ${GRAMMAR_CEILING.file} and from its ceiling on the check, ${GRAMMAR_CEILING.name} (method.wordRule; profiles.<pair>.fit.wordRule.byteBound): it must be refitted, by regenerating this document, if that ceiling is ever raised, and a word dearer than the ceiling makes a plan too small by the difference. wideScalar is the dearest word of letters alone found, not a proven maximum.`,
};

const profiles = Object.fromEntries(MEASURED.map((pair) => [pair, profile(run(pair), pair)]));

/** `laterRows`: the positions, and for the new-target restore rows the measured over-price of a same-target restore. */
function laterRowsOf(profiles) {
  const rows = JSON.parse(JSON.stringify(LATER_ROWS_DOC.rows));
  for (const base of Object.keys(SAME_TARGET)) {
    const parts = Object.entries(profiles).map(([name, p]) => {
      const st = p._sameTarget;
      const d = (fitted, same) => fitted[base] - same[base];
      const all = d(p.constants, st.all);
      const kernel = d(p.floor.kernel, st.kernel);
      return parsePair(name).schedule === "amsterdam"
        ? `${name} ${all} all gas (${d(p.split.executionGas, st.execution)} of execution), kernel share ${kernel}`
        : `${name} ${all} gas, kernel share ${kernel}`;
    });
    for (const k of Object.keys(rows).filter((k) => k === base || k.startsWith(`${base}LongNewPlace`) || k.startsWith(`${base}LongSamePlace`) || k === `${base}NewPlace`)) {
      rows[k].note = `Measured restoring to a NEW target already placed elsewhere (the dearest restore). A restore to the head's stored target costs less by the kernel's target rewrite: ${base} against the same restore to the stored target (GasModel.t.sol, "${SAME_TARGET[base]}"), ${parts.join("; ")}. A planner cannot tell the two apart (the head view does not show the stored target), so it prices every restore by this row.`;
    }
  }
  return { rule: LATER_ROWS_DOC.rule, note: LATER_ROWS_DOC.note, historyWordConstant: "historyWordOpen", rows };
}
const laterRows = laterRowsOf(profiles);
for (const p of Object.values(profiles)) delete p._sameTarget;

const model = {
  schema: GAS_MODEL_SCHEMA,
  note: "Planning only: predicts the gas of one native-lane ILedger.execute publication from its actions, so the SDK can split a large write into publications without an eth_estimateGas round trip per guess. eth_estimateGas stays the authority before sending. INCLUDED, in every measured publication (corrected at the guard release; earlier releases of this note said excluded): the 21,000 intrinsic cost and the call's calldata at 16 / 4 gas per non-zero / zero byte. The suites run under Foundry's isolate mode (forge 1.8.3 reports `isolate = true` in `forge config`; nothing in this repository sets it), where each state-changing call a test makes is a transaction of its own, so `vm.lastFrameGas().gasTotalUsed` is that transaction's gas. Shown by a probe: one call measures 26,410 gas with isolation and 406 without, the difference being 21,000 + 204 (its 36 bytes of calldata) + 4,800 (the cold accesses a new transaction pays); and a 32-byte calldata word with no zero byte costs 372 gas (31 × 12) more than one with 31. So `fixed` carries the 21,000 once, every constant carries its action's calldata, and floor.<schedule>.kernel carries both too: E estimates the transaction's gas used before refunds, and K and V are high by 21,000 plus the calldata's gas against the visible execution gas they are compared with (conservative). A planner that also adds the intrinsic cost or the calldata from the encoded transaction counts them twice (conservative). One visible effect: turning b0 on or changing a Realm limit changes the execution-set and acceptance-profile words the call sends, and each byte of them that turns zero or non-zero moves a row by 12 gas. Excluded: any EIP-7623 floor excess (it applies only when execution gas is small against calldata, never here), refunds (EIP-3529; not applied, so the model errs high on clears), the signed lane and STAGE/COMMIT. A guarded publication adds profiles.<schedule>.guard (kernel gas only; its terms include the guard's calldata, as the action constants include the actions'). The measured Realm is the fixture's live set (b0 NATIVE_GUARD on).",
  method: {
    suite: SUITE,
    pairs: Object.fromEntries(PAIR_KEYS.map((k) => [k, profiles[k] ? PAIRS[k].how : "skipped"])),
    pairKey: "Every per-pair figure is keyed \"<target>/<schedule>\" (tools/targets.mjs): the target is the bytecode set (compat/targets.json), the schedule the gas prices (tools/deploy-plan.mjs GAS_SCHEDULES). A chain runs one pair (chains/<name>.json target and schedule).",
    measurement: "vm.lastFrameGas() of the execute call frame (gasTotalUsed, and gasStateUsed under amsterdam); every account the setUp touched is cooled (vm.cool) before each measured execute, so each publication pays the cold costs of a transaction of its own; the principal has written before except in the first-write pair",
    marginal: "cost of one action = gas(k = 2) − gas(k = 1) of two publications of the same shape with distinct bodies",
    slopes: `perWord and perByte: least squares of the files-bytes/1 marginal over body sizes ${BYTES_SIZES.join(", ")} (100 and 1,000 are not word multiples, which separates the two terms); publishNew[shape] = its marginal − perWord·ceil(n/32) − perByte·n, averaged over the measured sizes (fit.publishNewBaseBySize); for topic-word/1 also − wordRule.perByte·n (method.wordRule)`,
    fixed: "2·gas(k = 1) − gas(k = 2) of the CREATE pair (fit.fixedFrom): the cost of a publication before any indexed action, the lowest of every pair's (fit.impliedFixedByPair keeps them all). Until efs-gas-model/2 this was the median over a frozen list of pairs, one constant that averaged every kind's first use; it is now the base the first-use terms add to, so a planner written for efs-gas-model/1 (fixed + Σ cost(action)) under-predicts with these constants and must not read them.",
    firstUse: "The first action of a kind in a publication pays cold state that later ones find warm, and a marginal (k2 − k1) is a later one. constants.first prices it once per kind: gas = fixed + Σ cost(action) + firstUse, firstUse = Σ over the DISTINCT constants the actions are priced by of first[key] (first.publishNew[shape] for a new PUBLISH; the constants key for every other action, a later statement's the key its tier selects; CREATE has none) + first.anyIndexed when the publication has any action but CREATE + first.anyPublish when it has any PUBLISH (new or repeat) or REUSE + first.anyBind when it has any BIND, UNBIND or RELEASE (tools/gas-plan.mjs firstUse is the planner's copy). A term may be negative. Fitted: the pair's implied fixed cost over `fixed` is the kind's whole first use; what two kinds share is measured by the `cross <A> + <B>` rows (GasModel.t.sol section 6b: the k1 actions of two pair rows in one publication, so k1(A) + k1(B) − cross − fixed is what they share; fit.sharedByPair), one figure per class, the median of its rows: two new PUBLISHes of different shapes (P), two first binds of different purposes (B), a PUBLISH and a bind (I). anyIndexed = I, anyPublish = P − I, anyBind = B − I, and first[key] is the kind's whole first use less P (a PUBLISH or REUSE), B (a BIND, UNBIND or RELEASE row) or I (WITHDRAW). Known and small: a repeat PUBLISH or a REUSE shares about 4,000 gas less with a new PUBLISH than P (under by that much when they mix); a repeat PUBLISH and a REUSE share nearly all of their first use and are priced as two kinds (over by about 33,000 on amsterdam's execution gas when one publication has both); a WITHDRAW shares about 12,000 more with a PUBLISH than I (over); several rows of one purpose (a mask and a restore, say) are priced as distinct kinds sharing B, and share more (over). The split and floor.<schedule>.kernel carry the same terms, fitted on their own quantity.",
    laterProbe: "(gas of fit.laterProbe.high − gas of fit.laterProbe.low) / statements / probes: 32 TAG masks across 32 topics, each on the last entry of the author's list there, with lists of 48 entries (five bisection probes a statement) against lists of one (one probe). Charged by laterLists.probeRule. The same rows' releases and restores, and the composites at entry 11 of 12, validate it and are never fitted.",
    firstWriteSurcharge: "(CREATE + PUBLISH files-directory/1 as a principal's first publication ever) − (the same shape by a principal that has written once)",
    keys: "PUBLISH new: publishNew[shape] + perWord·ceil(n/32) + perByte·n, n = body bytes; FOLDER binds run FilesFinalValidator; rebind = CAS to a new target; UNBIND/RELEASE from BOUND; restore = BIND from MASKED to the kept target; PROPERTY binds are a label (labelKey(\"en\") on a word page → an existing text/1; a label with a new text is publishNew[\"text/1\"] + its body terms + bindPropertyFresh, validated by \"validate label new text\"); SAME and BROADER first statements run FilesFinalValidator's topic checks on subject and role (word page to word page; bindSameFreshPath 2-word path to path), their later statements are on word pages; WITHDRAW of one occurrence; a folder mark is BIND(CHILD_MARK, parent, role = child → child) (purpose word efs/purpose/child-mark/1; the constants keys say Mark; docs/design/folder-marks.md). Its first statement (the author's head at (parent, child) is UNSET) is priced by three things a planner knows: the sign, whether any author has stated at the position (TopicLookupReader.authorCount(position).statements > 0, the position-authors list's count), and the parent. A yes: bindMarkFresh<W> at a position nobody has stated, bindMarkSecondAuthor<W> at one that exists. A first \"not this\": unbindMarkLone<W> at a position nobody has stated, unbindMarkLoneSecondAuthor<W> at one that exists (the ordinary hide of a child another author marked; it files nothing in the place list). <W> is Root when the parent is the root place (the child a word page: FilesFinalValidator reads one record) and Topic when it is a registered topic (the child a path record: it reads the parent, the child and the child's parent word). A planner that has not read the position prices it as one nobody has stated (the dearer row). The second-author rows are measured at a position one author has stated, where the position's list of authors opens a word: the dear case for any later author. Each row is measured with the two lists at the parent in use; method.lists adds the terms for an empty list and a new word. A mark has no per-level term (the index files it at its parent only, in no roll-up) and its target is always its role, so its only re-bind is a change of number (a pin or an unpin: bindMarkNumberChange). Its later statements are selected as laterRows.rule says with <P> = Mark (unbindMark, releaseMark, restoreMark, bindMarkAfterNo, bindMarkNumberChange) and tiered by laterLists; they are measured with the root as the parent and cost the same under a topic (no law reads anything for a later statement)",
    tagLevels: TAG_LEVELS_METHOD,
    lists: LISTS_METHOD,
    wordRule: WORD_RULE_METHOD,
    laterLists: "later statements are priced by laterLists (the list tiers); the tier rows are their own k1/k2 pairs (GasModel.t.sol section 9: `<row> new place` at three places whose lists hold one entry; `<row> long new place` at three places whose lists hold 1,025 entries, each statement at entry 1,024; `<row> long same place` at one place of 1,025 entries, k1 the entry at 512, k2 those at 256 and 768), never anchors, so no tier row moves `fixed` or an existing row; PROPERTY, SAME and BROADER rows are already measured at distinct subjects, so they carry no `NewPlace` row; folder-mark rows are measured at one parent, so they carry `NewPlace` rows as TAG's and FOLDER's do",
    maxima: "Every maximum is taken over the validation composites whose state is not in maximaExcludeStates (beyondClaim: lists over laterLists.claimEntries, the floor's documented exception; midList: lists of 49 to 1,023 entries, whose over-prediction is stated on its own, profiles.<schedule>.midList and maxMidListOver*, and whose under-prediction is still held to 15%). maxAbsErrorPercent is the largest |error| on all gas (the larger of maxUnderErrorPercent and maxOverErrorPercent), and on amsterdam maxAbsExecutionErrorPercent the same on execution gas; each names its composite. What tools/gas-model.mjs refuses (tools/gas-fit.mjs overBound): an UNDER-prediction above 15% anywhere (prague all gas, amsterdam all gas, amsterdam execution gas: maxUnderErrorPercent, maxUnderExecutionErrorPercent); an OVER-prediction above 15% of the gas the 2^24 cap counts (prague all gas, maxOverErrorPercent; amsterdam execution gas, maxOverExecutionErrorPercent); and on amsterdam an all-gas over-prediction above the composite's own allGasOverBoundPercent = 15 + laterStatements × freshSlot.stateGas (97,920, docs/GAS-SCHEDULES.md) × 100 / measured. That last term is the later rows' worst-case state: each is measured where its target's backlink word and its binding's history word open, which a planner cannot see, and on amsterdam one such word is a fresh slot of state gas only, so a composite whose statements open none is over-stated by up to one slot a statement. So amsterdam's maxAbsErrorPercent and maxOverErrorPercent are stated, not bounded at 15%: they bound a publication's total against the block, never the cap",
  },
  planning: PLANNING,
  lists: LISTS,
  wordRule: WORD_RULE,
  laterLists: LATER_LISTS,
  laterRows,
  profiles,
  source: { test: SUITE, commit: git("rev-parse", "HEAD"), dirtyFiles: (git("status", "--porcelain") || "").split("\n").filter(Boolean).length, date: new Date().toISOString(), foundry: execFileSync("forge", ["--version"]).toString().split("\n")[0].trim() },
};
// The shanghai target's bytes against the default target's, both priced by their own identity schedule (prague and
// shanghai charge every opcode the shanghai bytes use alike, so the difference is the compiler's: the copy loops for
// MCOPY and a storage lock for the transient one), row by row over the publications both runs measured.
model.targetDelta = targetDeltaOf(profiles);
// The planned batch sizes of a pair whose cap is a parameter, at each cap the model names (the planning rule of
// tools/gas-plan.mjs on this very model, as a consumer reads it).
for (const [pair, p] of Object.entries(profiles)) {
  const at = PLANNING.txGasCapBySchedule[pair].plannedAt;
  if (!at) continue;
  const view = JSON.parse(toJSON(model));
  p.plannedAtCaps = Object.fromEntries(at.map((cap) => {
    const pl = planner(view, pair, { txGasCap: cap });
    const maxActions = view.planning.limits.maxActions;
    return [String(cap), {
      budget: pl.budget,
      shapes: Object.fromEntries(Object.entries(planShapes(view)).map(([name, sh]) => {
        const opt = (j) => (sh.guard ? { guard: sh.guard(j) } : {});
        const k = sh.fixedK ?? pl.largest(sh.of, Math.floor(maxActions / sh.units), sh.guard);
        const next = !sh.fixedK && (k + 1) * sh.units <= maxActions ? pl.check(sh.of(k + 1), opt(k + 1)) : null;
        return [name, { k, actions: k * sh.units, boundBy: sh.fixedK ? "fixedK" : next ? next.refused : "maxActions" }];
      })),
    }];
  }));
}
// the topic readers' read terms and call bounds (tools/gas-reads.mjs; a section of its own beside the profiles)
const { measureReads, checkReads } = await import("./gas-reads.mjs");
model.reads = measureReads({ pairs: MEASURED });
// The schema describes the whole document, every pair. A run that measured only some pairs (`--pairs`, `--target`,
// `--skip-amsterdam`: each CI job measures the pairs of the build it has) is validated with the committed document's
// rows standing in for the pairs it did not measure, so the measured pairs are still held to the schema.
const measuredDoc = JSON.parse(toJSON(model));
let schemaDoc = measuredDoc;
if (MEASURED.length < PAIR_KEYS.length) {
  const rest = JSON.parse(readFileSync(join(root, "gas/model.json"), "utf8"));
  schemaDoc = {
    ...measuredDoc,
    profiles: { ...rest.profiles, ...measuredDoc.profiles },
    reads: { ...measuredDoc.reads, schedules: { ...rest.reads?.schedules, ...measuredDoc.reads.schedules } },
  };
}
const errs = validate(schemaDoc, GAS_MODEL_SCHEMA_FILE);
assert.deepEqual(errs, [], `gas/model.json does not match its schema:\n${errs.join("\n")}`);
if (CHECK) {
  const committed = JSON.parse(readFileSync(join(root, "gas/model.json"), "utf8"));
  const stale = checkReads(committed.reads, JSON.parse(toJSON(model.reads)));
  for (const d of stale.slice(0, 8)) console.error(`gas-model --check: ${d}`);
  if (!stale.length) console.log(`gas-model --check: OK, the committed reads rows equal the measurement (${Object.keys(model.reads.schedules).join(" + ")})`);
  process.exit(check(committed) | (stale.length ? 1 : 0));
}
// the model is one document over every pair: a partial run checks, it never writes
if (MEASURED.length < PAIR_KEYS.length) {
  console.error(`gas-model: measured ${MEASURED.join(" + ")} only; gas/model.json covers every pair (${PAIR_KEYS.join(", ")}), so nothing was written. Run without --pairs, --target or --skip-amsterdam to write it, or with --check 1 to compare.`);
  process.exit(2);
}
mkdirSync(join(root, "gas"), { recursive: true });
writeFileSync(join(root, "gas/model.json"), toJSON(model));

console.log(`gas-model: gas/model.json (${MEASURED.join(" + ")})`);
for (const [name, p] of Object.entries(model.profiles)) {
  console.log(`  ${name}: ${JSON.stringify(p.constants)}`);
  for (const v of p.validation) console.log(`    ${v.key.padEnd(32)} measured ${String(v.measured).padStart(10)} predicted ${String(v.predicted).padStart(10)} ${v.errorPercent.toFixed(2).padStart(7)}%${v.executionErrorPercent === undefined ? "" : ` (execution ${v.executionErrorPercent.toFixed(2)}%)`}`);
  console.log(`    max |error| ${p.maxAbsErrorPercent}% (${p.maxAbsErrorComposite})${p.maxAbsExecutionErrorPercent === undefined ? "" : `; execution gas ${p.maxAbsExecutionErrorPercent}% (${p.maxAbsExecutionErrorComposite})`}`);
  console.log(`    max over-prediction ${p.maxOverErrorPercent}% (${p.maxOverErrorComposite})${p.maxOverExecutionErrorPercent === undefined ? "" : `; execution gas ${p.maxOverExecutionErrorPercent}% (${p.maxOverExecutionErrorComposite})`}`);
  console.log(`    max under-prediction ${p.maxUnderErrorPercent}% (${p.maxUnderErrorComposite})${p.maxUnderExecutionErrorPercent === undefined ? "" : `; execution gas ${p.maxUnderExecutionErrorPercent}% (${p.maxUnderExecutionErrorComposite})`} (excluding ${p.maximaExcludeStates.join(", ")})`);
}
const bad = overBound(model.profiles);
if (bad.length) {
  for (const m of bad) console.error(`gas-model: ${m}`);
  process.exit(1);
}

/** The stated bound (tools/gas-fit.mjs overBound): under-predictions everywhere, over-predictions on the gas the cap
 *  counts, amsterdam all-gas over-predictions per composite at LIMIT_PERCENT plus its later statements' fresh-slot
 *  state gas. */
function overBound(profiles) {
  return overBoundOf(profiles, { limitPercent: LIMIT_PERCENT, freshSlotStateGas: FRESH_SLOT_STATE_GAS, underOnlyStates: [MID_LIST, WIDE_WORDS] });
}

/** Paths at which `a` and `b` (parsed JSON) differ, each with both values. */
function diff(a, b, path, out) {
  if (a === b) return out;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], `${path}${Array.isArray(a) ? `[${k}]` : `.${k}`}`, out);
    return out;
  }
  out.push(`${path}: committed ${JSON.stringify(a)}, measured ${JSON.stringify(b)}`);
  return out;
}

/** --check: the error bound, and exact equality of the fitted constants and the measured rows, per checked profile. */
function check(committed) {
  const fresh = JSON.parse(toJSON(model));
  const bound = [];
  const differences = [];
  bound.push(...overBound(fresh.profiles));
  for (const [name, p] of Object.entries(fresh.profiles)) {
    const c = committed.profiles?.[name];
    if (!c) { differences.push(`profiles.${name}: absent from the committed gas/model.json`); continue; }
    for (const k of ["constants", "split", "floor", "guard", "rows", "plannedAtCaps"]) diff(c[k], p[k], `profiles.${name}.${k}`, differences);
  }
  // the target delta is compared when both its pairs were measured
  if (fresh.targetDelta.measured) diff(committed.targetDelta, fresh.targetDelta, "targetDelta", differences);
  for (const k of ["planning", "lists", "wordRule", "laterLists"]) diff(committed[k], fresh[k], k, differences);
  // laterRows: its rows' notes quote every measured schedule, so with a schedule skipped only the positions, the rule
  // and the note are compared (the notes' prague figures are in the compared constants either way)
  const positions = (lr) => lr && { ...lr, rows: Object.fromEntries(Object.entries(lr.rows ?? {}).map(([k, { note, ...v }]) => [k, v])) };
  if (MEASURED.length < PAIR_KEYS.length) diff(positions(committed.laterRows), positions(fresh.laterRows), "laterRows", differences);
  else diff(committed.laterRows, fresh.laterRows, "laterRows", differences);
  for (const m of bound) console.error(`gas-model --check: ${m}`);
  if (differences.length) {
    const shown = Math.min(8, differences.length);
    console.error(`gas-model --check: gas/model.json is stale (${Object.keys(fresh.profiles).join(" + ")}): ${differences.length} difference(s), the first ${shown}:`);
    for (const d of differences.slice(0, shown)) console.error(`  ${d}`);
    console.error("gas-model --check: regenerate with `pnpm run gas:model`, then `pnpm run release`");
  }
  if (bound.length || differences.length) return 1;
  const checked = Object.entries(fresh.profiles).map(([n, p]) => `${n} (${p.rows.length} rows, max |error| ${p.maxAbsErrorPercent}%)`).join(", ");
  console.log(`gas-model --check: OK, the committed gas/model.json equals the measurement: ${checked}`);
  return 0;
}
