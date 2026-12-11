# Limits register

Every fixed number in the contracts, where it lives, why it is there and what it would take to change it. The rule it is judged against (2026-12-08): a fixed number must be read from the chain, raisable by the caller, or a page that can be continued, and its reason is written beside it. Rows whose verdict is WEAK or UNJUDGED do not meet that rule yet. Citations were checked line by line against the `fable/2026-12-09-compat-targets` branch on 2026-12-09; line numbers drift, the names do not.

## Legend

All paths are relative to the worktree. "Docs" means `docs/DESIGN.md` unless named. Marked **(inferred)** means I derived it from code or arithmetic, not from a stated sentence.

- **RL** is a Realm limit: a `Limits` field stored in the ledger's realm words +13/+14 (`DESIGN.md:240-243`).
  - It is hashed into `limitsProfileId`, which is an input of the `executionSet` (`DESIGN.md:1130`). Changing it voids pending signed plans and cursors.
  - Only a controller activation changes it, and `DESIGN.md:251` says "C1 may change any value by activation".
  - An ordinary activation may lower any field except that `maxActions` must stay 1..64 (`src/core/LedgerControl.sol:156-158`).
  - The freeze pre-check refuses a lower value in only 11 of the 17 fields (`LedgerControl.sol:143-151`, `QUESTIONS-FOR-JAMES.md:46`).
  - After freeze there is no controller, so RL values are fixed.
- **Kernel** is ledger implementation code. Only the ledger (`LedgerCore`) and `TypeRegistry` are proxied (`DESIGN.md:128,133,160`).
  - The ingress and apply delegates are immutables of the implementation, so they change only with an implementation activation.
  - After freeze they are fixed.
- **Rule** is a Files/Topics validator. `DESIGN.md:148`: "never; a change is a new Type".
- **Idx** is an immutable index generation or store. It changes by a new generation, with fresh stores where needed (`DESIGN.md:1282`, `EVOLUTION.md` E4).
- **Reader** is an immutable stateless contract. "A facet fix is a redeploy plus a `ReaderDirectory` listing" (`DESIGN.md:1136`). This also works after freeze.
- **Off** is a library used off-chain only.
- **SDK** is a planning value, not a contract limit.

"Weak" in the flag column means "reason looks weak / arbitrary".

## Realm limits at genesis

These are data written at genesis by `tools/deploy-plan.mjs` (`LIMITS`), per Realm, changed only by a controller activation, fixed after a freeze.

| Field | Value |
|---|---|
| maxActions | 64 |
| maxBody | 8,192 |
| maxRefs | 8 |
| maxReadSetPrincipals | 64 |
| maxReadSetPositions | 128 |
| maxWitness | 4,096 |
| maxTransitionBlocks | 7,200 |
| inlineWordMax | 256 |
| witnessRetention | 1 |
| maxBindsPerPublication | 64 |
| maxBodyBytesPerPublication | 16,384 |
| maxFreshSlotsPerPublication | 600 |
| maxReadIds | 64 |
| maxReadCount | 256 |
| floorFreshGas | 22,100 |
| floorRewriteGas | 5,000 |
| kernelTail | 20,000 |

`kernelTail` was measured in the build-targets release: the value stays 20,000 on all three pairs, a tail that is too
low fails closed (the whole transaction reverts), and the proof is `test/integration/FloorPlan.t.sol` (figures in
`tools/RELEASE.md`, "Planned gas: what this release measured").

## A. Write path and kernel

| # | Limit and value | Defined → enforced | Reason given | If raised | Lives in | Flag |
|---|---|---|---|---|---|---|
| A1 | Actions per publication: `maxActions` 64, hard ceiling 64 | `Limits.sol:12`; `tools/deploy-plan.mjs:208`. `LedgerCore.sol:310` (`_bounds` starts at :305) raises `E_BATCH_SHAPE(n, bodies)` at :311 for n=0 or n>max. `LedgerControl.sol:157` refuses an activation with `maxActions` outside 1..64 (`E_RESERVED(32)`). | `LedgerControl.sol:153-155`: replay "`maxFacts ≤ 64`, the decoder's one extsloadBatch of two slots per leaf, the evidence cell's uint8 leaf count, so a Realm limit above it would admit publications no later generation could replay". | A Realm limit above 64 is refused. Replay decoder uses `2*leafCount` slots (`IndexReplayDecoder.sol:80`) and `replayNextPublication` rejects `maxFacts > 64` (`RealmIndex.sol:660`). By arithmetic, 256-slot batches would fit 128 leaves and the uint8 count 255 (inferred), so 64 is not itself forced by those two. | The 64 is a kernel constant (`LedgerControl.sol:157`) plus the index replay constant (`RealmIndex.sol:660`). Changing it means a kernel upgrade and a new index generation, and not after freeze. | Weak (round number; the cited constraints allow more, inferred) |
| A2 | Bind-kind actions (BIND/UNBIND/RELEASE) per publication: `maxBindsPerPublication` 64 | `Limits.sol:21`. `LedgerCore.sol:320` raises `E_BATCH_SHAPE` at :322. | `DESIGN.md:467`: the joint-envelope fields are "the values C1 executes at the 2^24 cap and publishes". | Not stated. It equals `maxActions`, so it never binds alone (inferred). | RL | Weak (same number as A1, no separate reason) |
| A3 | Body bytes per publication: `maxBodyBytesPerPublication` 16,384 | `Limits.sol:22`. `LedgerCore.sol:320-322` raises `E_BATCH_SHAPE`. | Same sentence as A2. `LARGE-FILES.md:587`: "allows 16,384 body bytes (two chunks). Today the 16.78M per-transaction gas cap allows the same and no more". | A larger value lets a publication carry more than 2 chunks. Whether gas then allows it depends on the chain (`LARGE-FILES.md:587-590`). | RL | |
| A4 | Body size: `maxBody` 8,192 bytes | `Limits.sol:13`. `LedgerIngress.sol:587` raises `E_BODY(leaf,1)`. Readers answer `LIMIT_EXCEEDED` above it (`LedgerReads.sol:579,628`). | `DESIGN.md:1682,1888` (Q4): "8,192 B (≈ 28.2M state gas, reservoir-only) or ≈ 4 KiB inline… measure at C1, publish in `limits`, keep the seam". `FilesProfile.sol:34` says a cheaper chain raises the chunk size by activation. | State gas ≈ 28.2M for a full body, "sendable only with tx.gas > 2^24" (`DESIGN.md:1682`). Raising it also changes the canonical chunk (8,160 + 32; `EfsFiles.sol:87-88`) only by convention. Lowering makes existing larger records unreadable in one call (`READER-CAPS.md:103`; I read that note, I did not re-verify the gateway 503). | RL | |
| A5 | Body size for described (codec-1) Types: `DescribedCodec.BODY_MAX` 8,192 | `DescribedCodec.sol:19`. `:183` raises `E_BODY(leaf,4)`; `:155` caps a declared fixed length. | Comment at `:19`: "the codec's own cap: validity never reads a Realm limit (§9.5 ii)". | Cannot move with RL. Needs a new codec version. | Rule/codec (`DescribedTypeRule` is immutable) | |
| A6 | Reference FIELDS in one record's shape: 8 (`maxRefs` 8; `MAX_REFS` 8; `D_MAX_REFS` 8; `bytes32[8]`). Not a cap on how many records, tags or folder entries point at a thing | `Limits.sol:14` (Realm limit, uint8, may only grow, `LedgerControl.sol:144`). `DescribedCodec.sol:18,136` refuses a 9th reference field at registration (`E_CODEC`). `LedgerApply.sol:64,115,165,171` return `bytes32[8]`; `LedgerCore.sol:66` `LEAF_BLOB_SIZE = 33 * 32`, checked at :423; `LedgerIngress.sol:767-776` slices the same blob. `IndexReplayDecoder.sol:41`. `LedgerCore.sol:262` sizes the publication's buffer as actions x maxRefs. Not capped at 8: the callback's refs array, the index fold, the work model, `TypeRow.refCount` (uint8) | `DESIGN.md` row 20 (corrected 2026-12-09: it used to say "a codec-2 question, never a kernel change", which is wrong as built) | A fixed-size return from the apply delegate keeps the leaf blob a constant 33 words, so the kernel checks one length. That is a convenience, not a need: a variable tail costs the same or less for today's Types (0 to 2 references) | Kernel (apply + ingress + ledger, one execution set) + registry codec + replay decoder + the Realm limit. Before a freeze: an ordinary upgrade. After a freeze: permanent for that Realm | WEAK. Fails the limits rule (not chain-read, not caller-raisable, not a continuable page). Recommended: make the leaf's refs a variable tail bounded by the Type's own uint8 count and by gas, keep `maxRefs` as the Realm's raisable number; test of the claim (PM, from Codex): a nine-reference record and a repeated-reference field (the August B0 grammar had `ARRAY(REF)`; it was not carried into codec 1) both work. Design note after the targets release; the change must land before any freeze |
| A7 | Fields per described Type: `MAX_FIELDS` 16 | `DescribedCodec.sol:17`. `:75` raises `E_CODEC(3,12)`. | No reason stated. | Not stated. | Codec | Weak |
| A8 | Descriptor size: `DESCRIPTOR_MAX` 4,096 bytes. `DescriptorStore` blob 24,576 bytes | `Limits.sol:36` (closure constant, not a Realm field). `DescribedCodec.sol:67`, `DescribedTypeRule.sol:181` raise `E_CODEC(0,1)`. `DescriptorStore.sol:16,49`. | `DESIGN.md:1866` row 23: "the measured prototype cap; same bytes deploy on every chain". The 24,576 equals the EIP-170 code-size limit (inferred). | Descriptor limit is in Type identity. Closure constants "enter validity, identity or liveness" (`Limits.sol:6-9`). | Closure constant (kernel) | 4,096: weak (round, "measured prototype cap") |
| A9 | Guard read set: principals ≤ 64, positions ≤ 128, heads (n×m) ≤ 256 | `Limits.sol:15,16,25`. `LedgerIngress.sol:268,269,271` raise `E_READSET_SHAPE(1/2/5)`. Mirrored in `LedgerViews.headSnapshots` (`:343-345`). Planner copy: `gas/model.json planning.limits`. | `READER-CAPS.md:184` (computed, not measured): worst case 256 × 2 × 2,100 ≈ 1.08M gas per guarded write. | `maxReadSetPositions` is a `uint8` (max 255), `maxReadSetPrincipals` a `uint16`. The genesis value for positions is 128 (`tools/deploy-plan.mjs` `LIMITS`, `release/release.json` limits block); `DESIGN.md` and `READER-CAPS.md` said 4 until 2026-12-09. | RL | Weak for 64 and 256 (round, cost argument only) |
| A10 | Tag or binding number (strength): 0..65,535 (mask is −1..−65,536) | `Actions.sol:98` (`MAX_STRENGTH`). `LedgerCore.sol:475-478` raises `E_SHAPE(leaf,2)`. | `LedgerCore.sol:472`: "a larger word is refused, never truncated, so a later widening cannot change the meaning of an action already admitted". The 16-bit width is not explained. | Needs a new action meaning. The value is part of closure code. | Kernel | Weak (no reason for 16 bits) |
| A11 | Transition deadline: `maxTransitionBlocks` 7,200 | `Limits.sol:18`. `LedgerControl.sol:579-581` raises `E_DEADLINE_BOUND`. Cooldown at `:546,572,598`. | `DESIGN.md:68` row 21: "A live controller cannot renew the pause and cannot pause more than half the time". | Longer pauses by the controller. Owner-facing only, not a user or writer limit. | RL | |
| A12 | Counter saturation: 2^48 − 64 for records, admissions, publications, occurrences, ordinals | `Limits.sol:49`. `LedgerApply.sol:133,139,255` and `LedgerCore.sol:259` raise `E_COUNTER_SATURATED`. | `DESIGN.md` row 27: "48-bit storage / 64-bit ABI, measured at C1". | Layout revision (`EVOLUTION.md` E12). Not reachable by a realistic user (inferred: about 2.8×10^14). | Kernel layout, "impossible after freeze" (`EVOLUTION.md:E12`) | |
| A13 | Index gas: floors `floorFreshGas` 22,100 or 12,100 on the Amsterdam profile, `floorRewriteGas` 5,000 or 12,100, `kernelTail` 20,000; `maxFreshSlotsPerPublication` 600 | `Limits.sol:23,26-28`. `LedgerCore.sol:570,601` and `LedgerIngress.sol:763` raise `E_INDEX_GAS(quoted, available)`. `tools/deploy-plan.mjs:175-176`, `:184-185` and `:207-212` for the values. | `DESIGN.md:1866` row 24: no frozen number can refuse a class of writes after a repricing. `maxFreshSlots` is "advisory (the SDK's estimator), not a refusal" (`Limits.sol:23`). Row is a pointer to `docs/WORK-MODEL-V3.md`. Measured in the build-targets release: `kernelTail` stays 20,000 on all three pairs, a tail that is too low fails closed (the whole transaction reverts), and the proof is `test/integration/FloorPlan.t.sol` (figures in `tools/RELEASE.md`, "Planned gas: what this release measured"). | n/a | RL; floors "re-tuned by a limits activation before freeze" (`EVOLUTION.md` E15) | |
| A14 | Witness: `maxWitness` 4,096 | `Limits.sol:17`. It appears only in `LedgerControl.sol:146` (freeze superset check) and the layout. No enforcement in `src` (grep, inferred). `LedgerIngress.sol:303` fixes the native witness to exactly 65 bytes. | `DESIGN.md:1866`: "the measured prototype cap". `DESIGN.md:150`: the SignatureStore holds "≤ `limits.maxWitness`". The ERC-1271 capability is not implemented (`LedgerControl.sol:163-170`). | n/a (not enforced yet) | RL, inert today | Weak and unenforced |
| A15 | `inlineWordMax` 256 | `Limits.sol:19`. Used only in the freeze superset check. No enforcement and no stated meaning in `src` or `docs` (grep, inferred). | `DESIGN.md:2014`: only that it needs a `uint16`. | Not stated. | RL, inert | Unclassified |
| A16 | `BODY_EVENT_MAX` 256 bytes: a body above it is not logged in `Body` | `Limits.sol:44`. `LedgerCore.sol:560` skips the event silently. | `Limits.sol:39-44`: bounds the log cost; 256 "covers every name and word (both capped at 255 bytes)". | A larger value makes flagged Types log larger bodies. | Closure constant | Truncation of a log, not a refusal |
| A17 | Hook returndata bound 4,096 bytes; revert-copy bound 4,164 bytes | `LedgerIngress.sol:72`. `:840` raises `E_INDEX_RETURNDATA`. `LedgerCore.sol:67`. `:644` raises `E_INGRESS`. | No reason stated. | Not stated. | Kernel | Internal, not user-hit |
| A18 | Role rows per (purpose, role) in the registry: 65,535 | `TypeRegistry.sol:423` raises `E_ROLE_ROWS` (declared `TypeRegistry.sol:24`, `Errors.sol:98`). | Not stated. | Not stated. | Registry (proxied) | UNJUDGED |
| A19 | Enum field in a described Type: upper value at most 255 and width exactly 1 byte | `DescribedCodec.sol:154` raises `E_CODEC(offset, 26)`. | Not stated. | Not stated. | Codec | UNJUDGED |
| A20 | Described scalar (uint) width: 1 to 32 bytes | `DescribedCodec.sol:148` raises `E_CODEC(offset, 26)`. | Not stated. | Not stated. | Codec | UNJUDGED |
| A21 | `witnessRetention`: a `uint8` Realm field, genesis value 1 | `Limits.sol:20` (`uint8 witnessRetention`). `DESIGN.md:242`: 1 and 2 are the `Retention` values (LOG_ONLY, STATE); 0 and 3..255 are refused. Genesis value at `tools/deploy-plan.mjs` (`LIMITS`). | The width is not stated. The field selects a retention profile (`DESIGN.md:1122`). | Not stated. | RL | UNJUDGED |

## B. Files and Topics rules

| # | Limit and value | Defined → enforced | Reason given | If raised | Lives in | Flag |
|---|---|---|---|---|---|---|
| B1 | File and folder name: 1..255 bytes (`files-name/3`) | `FilesNameRule.sol:36` (`n == 0` or `n > 255` returns false, so the rule reverts with refusal 2). Copies: `FilesPageReader.sol:101` (`NAME_MAX`), `EfsWeb3Gateway.sol:108`. | No reason stated for 255. The nearest mention is `Limits.sol:41`, "(both capped at 255 bytes)", used to size `BODY_EVENT_MAX`. | A name above 255 bytes would also not fit `BODY_EVENT_MAX` 256. Two copies of the number in readers and the gateway would have to change (inferred). | Rule (`files-name/3`); a change is a new Type | Weak |
| B2 | Topic word 1..255 bytes; `text/1` label 1..255 bytes. Inside that length a `text/1` is RFC 9839 "Unicode Assignables" less the four line breaks (LF, CR, U+2028, U+2029): it refuses every control but tab, the line breaks (the owner's ruling: a short text is one line) and the noncharacters. The chain stores a text as its author wrote it and does not make it safe to show. A text may hold a tab, direction controls and characters nobody can see, but no line break. Whoever puts a text somewhere else must still escape it for that place: HTML, a JSON string, an HTTP header, a log line, a terminal, or a prompt given to a model. A `text/1` cannot start a new header or a new log entry, since it holds no line break, but a later text Type will hold line breaks, so a consumer escapes now. A reader that shows a stored text beside other text does two things. (1) It draws every stored text in its own isolating element (HTML `bdi`, or `dir="auto"` with `unicode-bidi: isolate`). (2) It balances the text for display: it opens what the text closes without opening and closes what the text opens without closing (the direction controls U+202A to U+202E and U+2066 to U+2069). The balancing marks are added to the drawn copy only; nothing is removed and the stored bytes are unchanged. Isolation alone is not enough: measured in Chromium, Firefox and WebKit on 2026-12-11, a text holding a lone U+2069 followed by U+202E, drawn inside a `bdi` element, ends the isolation early and reverses the words after it, while an unclosed U+202E or U+2067 alone is held. This is a browser measurement, not what UAX #9 requires (UAX #9 says an unmatched U+2069 is ignored). | `TopicProfile.sol` (`WORD_MAX`, `TEXT_MAX`): `wordRefusal` returns code 1, `textRefusal` returns code 20. | No reason stated for 255. | Same as B1. | Rule | Weak |
| B3 | Media type ≤ 255 bytes; type and subtype each 1..127 bytes | `FilesProfile.sol:42` (`MEDIA_MAX`). `FilesContentRule.sol:69` (code 11), `FilesExternalContentRule.sol:72` (code 8). 127: `FilesProfile.sol:56,88`. | Type and subtype are "RFC 6838 restricted-names… 1..127 bytes" (`FilesProfile.sol:56`). 255 for the whole: no reason stated. | The `files-content/1` body maximum is 575 bytes, derived from 320 + 255 (`FilesContentRule.sol:12`). | Rule | 255: weak. 127: structural (RFC 6838) |
| B4 | External locator: 1..2,048 bytes | `FilesExternalContentRule.sol:38`. `:69` refusal 5. | `LARGE-FILES.md:154`: "2,048 printable ASCII bytes hold every form above. The edge is a long non-ASCII path… 1,977 bytes after a Swarm root". | Not stated. | Rule | |
| B5 | Swarm reference length | No rule exists. A `bzz://` reference is just part of the locator (no scheme allowlist, `FilesExternalContentRule.sol:12-17`). 64 hex for a public root. An encrypted 128-hex reference is admitted, and the SDK refuses to build it (`LARGE-FILES.md:162-176`). | `LARGE-FILES.md`: "a rule that refused 128 digits would be evaded". | n/a | Rule (none) and SDK | Not a contract limit |
| B6 | Content length: ≤ 2^64 − 1 (`files-content/1` length and plaintextLength, `files-external/1`, `files-span/1`) | `FilesProfile.sol:35`. Enforced at `FilesContentRule.sol:82`, `FilesSpanRule.sol:47,66`, `FilesExternalContentRule.sol:65`. | `LARGE-FILES.md:45`: "Lengths are bounded by 2^64 − 1, not 1 MiB". | `LARGE-FILES.md:55`: "record lengths are 32-bit, content lengths 64-bit, ordinals 48-bit". | Rule | Structural |
| B7 | `files-bytes/1` chunk: no codec cap; body ≥ 32 bytes; payload ≤ `maxBody` − 32 | `FilesBytesRule.sol:13,26`. Cap enters through A4. | `FilesBytesRule.sol:13`: `limits.maxBody` "is the only one and a chain with cheaper state raises the chunk size by activation". | See A4. | Rule + RL | |
| B8 | Canonical chunk payload 8,160 bytes | `EfsFiles.sol:88` (`CHUNK_PAYLOAD`). Never enforced on chain: `EfsFiles.sol:599` says "a convention, never enforced". | `EfsFiles.sol:87`: 8,160 + 32 = the 8,192 `maxBody`. | n/a | Off (`EfsFiles`) | Not a contract limit |
| B9 | Inline file bytes: no rule cap. Bound is `maxBody` less the head: 64 bytes for `files-root/1`, 96 bytes for `files-child/1`, so about 8,128 and 8,096 (inferred) | `FilesRootRule.sol:40`, `FilesChildRule.sol:54`; cap enters through A4. | n/a | n/a | RL | |
| B10 | Span tree: exactly 2 children, no depth cap, no part-count cap in the contracts. `maxParts` does not occur anywhere in this repo (grep) | `FilesSpanRule.sol:38-39`. Content server walks the tree "bounded by the span tree's depth" (`EfsWeb3Content.sol:19`). | Depth for 1 GiB is 18 (`LARGE-FILES.md:55`). | A real limit today is the publication cap (A1, A3, gas): "two 8 KB chunks per publication" (`LARGE-FILES.md:56-57`). | Rule | `maxParts` is SDK-only |
| B11 | Topic path depth: **no cap, confirmed** | `TopicRule.sol:45-47`: "Depth is deliberately not stored". `RealmIndex.sol:340`: "a topic's ancestor walk has no depth cap". `RealmIndex.sol:545`: "No depth cap: the walk is bounded by gas alone". `docs/TAG-DESIGN.md:34`: "A 64-word path works. There is no depth limit". `EfsTopics.sol:126` has only `require(n != 0)`. | n/a | Gas is the bound. A first tag costs one roll-up write per ancestor level (`TAG-DESIGN.md:280-338`, `gas/model.json`). | n/a | Confirmed no depth cap |
| B12 | Files folder depth: no cap found. `FilesFinalValidator.sol` has one loop over effects (`:191`). The readers resolve one name per step. (inferred from grep) | n/a | n/a | Only the gateway URL cap (D6) bounds a path link. | n/a | Inferred |
| B13 | `EfsTopics`, `EfsFiles` | Off-chain libraries. Their constants are B8 and the `split` arguments (`EfsFiles.sol:696-708`, which take `maxActions`/`maxBodyBytes` from the caller). | n/a | n/a | Off | Not limits |

## C. Index, readers and facets

All reads at or above `LIMIT_EXCEEDED` return it as data. Reads without a status revert. "READER-CAPS" is `docs/READER-CAPS.md`, a 2026-12-04 note I cross-checked line by line against current code. The line numbers matched.

| # | Limit and value | Defined → enforced | Reason given | If raised | Lives in | Flag |
|---|---|---|---|---|---|---|
| C1 | Lens width 64 accounts. Seen as `LensReader.MAX_PRINCIPALS`, `FilesPageReader.MAX_PRINCIPALS`, `TopicReaderBase.MAX_PRINCIPALS`, gateway `MAX_PRINCIPALS`, and `maxReadIds` | `LensReader.sol:54` → `:614` (`LIMIT_EXCEEDED`). `FilesPageReader.sol:100` → `:338`. `TopicReaderBase.sol:53` → `:192`. `EfsWeb3Gateway.sol:109` → `:457` (HTTP 400). `LedgerViews.sol:301`. | `LensReader.sol:53`: "design §11: one `headsAt` for up to 64 principals". `TopicReaderBase.sol:54-57`: "the facets' batch bound (`limits.maxReadIds`… is 64)". | `headsAt` cost is linear, about 9,000 gas per account (computed, `READER-CAPS.md`). 255 principals are accepted, highest index 254: the lens index is a `uint8` and 255 (`SELECTED_NONE`) means "none"; `LedgerViews.sol:301` refuses only n > 255 (`Readers.sol:37`, `LedgerViews.sol:301`, `LedgerReads.sol:50`). | Five readers/gateway: Reader (redeploy). `maxReadIds` is RL. | Weak (round; the facet bound is itself a chosen RL) |
| C2 | `maxReadIds` 64: ids or keys per facet call (`records`, `heads`, `headStates`, `bindingCells`, `lensRule`, `authorHeads`, `principalsOf`) | `Limits.sol:24`. `LedgerViews.sol:209,249,267,578` (`LIMIT_EXCEEDED` or revert `E_RESERVED(31)`). `LedgerReads.sol:845`. | `Limits.sol` and `DESIGN.md:467`: "the read maxima… are the values C1 executes at the 2^24 cap and publishes". | READER-CAPS: reads are about 40-60 times below what a 30M call carries (computed). | RL (facet reads it from the Realm) | Weak |
| C3 | `maxReadCount` 256: `admissions` rows per page (silent clamp), `bodyWords` words, `headSnapshots` n×m | `Limits.sol:25`. `LedgerReads.sol:607` (`LIMIT_EXCEEDED`), `:787` (clamps with no status; the sign is `next`). `LedgerViews.sol:345`. | Same as C2. Shared with the write guard (A9). | Cannot be raised for reads alone (shares A9). | RL | Silent cut at `LedgerReads.sol:787` |
| C4 | `extsloadBatch` 256 slots per call; `LedgerRows.BATCH` 256 | `LedgerCore.sol:788` (`E_RESERVED(30)`). `LedgerReads.sol:46`. | Etched hot ABI (`ILedgerHot.sol:119`). | Kernel ABI change. | Kernel (Etched) | Structural |
| C5 | `LensReader.MAX_HOPS` 64: history hops per account in `resolveAt` and `resolveManyAt` | `LensReader.sol:58` → `:728`. On exhaustion the facet answers `UNKNOWN`, which reads as a fault (`:710`). | `LensReader.sol:56`: "`historyAt` hops per principal in the as-of reads". No other reason. | Cost is linear, about 6,000 gas per hop (computed). A new argument needs a new ABI. | Reader | Weak. READER-CAPS calls it a true cut (not a rereading of mine). |
| C6 | `LensReader.MAX_COORDINATES` 64 per `resolveManyAt` | `LensReader.sol:56` → `:286` (`LIMIT_EXCEEDED`). | `LensReader.sol:54`: "Coordinates per `resolveManyAt`". | Not stated. | Reader | Weak |
| C7 | `LensReader.MAX_BUDGET` 256: scan entries per `list` page; larger is clamped, page says scan status LIMIT | `LensReader.sol:60` → `:373`. | `LensReader.sol:58`. READER-CAPS: `_scan` allocates all rows up front, so no clamp means an enormous memory cost (computed). | Memory term grows with the square of the page. | Reader | |
| C8 | Topic readers: `WINDOW` 16, `MAX_KEYS` 64, `sample` ≤ 64 authors, `BY_NAME_MAX` 64 rows per `byName`, `wordPage`, `children`, `about` page | `TopicReaderBase.sol:55,57` (`:625`), `:436` (`sample > 64 ? 64`, row says `sampled`/`incomplete`), `TopicLookupReader.sol:71` → `:111,335` (clamp, scan status LIMIT with a continuation). | `TopicLookupReader.sol:70`: "the facets' batch bound". `TopicReaderBase.sol:54-57` as C1. | `READER-CAPS.md:146`: a larger page would loop facet calls in rounds. | Reader | Round numbers, no reason beyond the facet bound |
| C9 | `ROW_GAS_FLOOR`: `FilesPageReader` 20,000, topic readers 15,000 | `FilesPageReader.sol:104` → `:280`. `TopicReaderBase.sol:63` → `:312`. | `FilesPageReader.sol:101-102`: "a lower bound on the gas one returned row costs (≈ 150k measured), so the row pointer array is sized by what the call can still pay for". | Sizing only. | Reader | Not a limit |
| C10 | Page `limit`, `maxRows`, `gasReserve`, `maxHops` | Caller arguments, 0 means no bound in the Files and topic readers. | READER-CAPS's "already the caller's". | n/a | Reader | Not limits |
| C11 | Index slice width `uint16 n` (65,535) | `IndexReads.sol:550`; `PostingStore.sol:215,229`; `BitmapStore.sol:275,294`. No code check; only the type bounds it. | Etched store ABI. The doc and interface say `n ≤ maxReadCount` but nothing enforces it (`IIndexReads.sol:82`, READER-CAPS #28). | n/a | Idx | Doc says a cap that the code does not have |
| C12 | `occurrencesOf` returns at most 65,535 entries; it cuts silently | `IndexReads.sol:595`. | No reason stated. | n/a | Idx (generation) | Silent cut |
| C13 | Index families per store: `PostingStore.FAMILY_CAPACITY` 17, `BitmapStore.FAMILY_CAPACITY` 4 | `PostingStore.sol:26`, `BitmapStore.sol:26` → `StoreBase.sol:101` (`E_FAMILY`). | `PostingStore.sol:14`: "generation 1's sixteen APPEND families… with room for one more". `BitmapStore.sol:55`. | Constructor-fixed immutables. A new store set. | Idx store | Deployer-facing only |
| C14 | Replay: `maxFacts` ≤ 64 leaves per `replayNextPublication` | `RealmIndex.sol:660` (`E_REPLAY(6)`). `build(maxFacts)` takes any value; it folds at least one publication (`INDEX-BUILD.md:359`; `IRealmIndex.sol:35`). | Same ceiling as A1. | n/a | Idx | |
| C15 | `ReaderDirectory`: 65,535 listings per (ledger, kind); caller's `max` per page | `ReaderDirectory.sol:45` (`E_READER(reader,4)`); `:86`. | No reason stated. | n/a | `ReaderDirectory` (immutable) | |
| C16 | Index pins: `IndexReads.MAX_COPY` 24,575 | `IndexReads.sol:63,134` (`E_PIN(…,12)`). | No reason stated; equals 24,576 − 1 (EIP-170 size, inferred). | n/a | Idx constructor | Deploy-time only |

## D. Gateway and content server

All are in `EfsWeb3Gateway` / `EfsWeb3Content`, replaceable by redeploy (`EfsWeb3Gateway.sol:26`, READER-CAPS).

| # | Limit and value | Defined → enforced | Reason given | If raised | Lives in | Flag |
|---|---|---|---|---|---|---|
| D1 | Names per URL path: `MAX_NAMES` 32 | `EfsWeb3Gateway.sol:107` → `:434` (HTTP 400 "too many segments"). | No reason stated. READER-CAPS (computed): each name costs about 11,000 gas, so 32 protects nothing. A deeper folder is reachable by an object link (`/~efs/o/<id>/…`). | Not stated. | Gateway | Weak |
| D2 | Name bytes per segment: 255 | `EfsWeb3Gateway.sol:108` → `:438`. | A copy of B1. | n/a | Gateway | Copy |
| D3 | Lens in a link: `?lens=` ≤ 64 principals | `EfsWeb3Gateway.sol:109` → `:457` (HTTP 400). | See C1. | See C1. | Gateway | Weak |
| D4 | Directory listing: `LISTING_LIMIT` 64 rows, and no next page | `EfsWeb3Gateway.sol:110` → `:356`. Body says `"complete":false`, header says partial. | Comment at `:110`; `LARGE-FILES.md:557`: a longer directory is partial. | Cost per row about 120,000 + 9,000 × (L−1) (computed, READER-CAPS). | Gateway | Weak. READER-CAPS says rows beyond 64 cannot be reached over `web3://` |
| D5 | Listing gas reserve 300,000 | `EfsWeb3Gateway.sol:112` → `:356`. Failure is HTTP 500 "listing failed" (`:367-369`). | `:110`: the page reader's `gasReserve`. | READER-CAPS (computed, not run): from a lens of about 21 accounts one row costs more than the reserve. | Gateway | Weak |
| D6 | Offset query parameter: ≤ 20 digits and ≤ uint64 | `EfsWeb3Gateway.sol:518-524` (HTTP 400). | Structural (uint64). | n/a | Gateway | |
| D7 | Body per response: one stored chunk (size is whatever was stored, so ≤ `maxBody` − 32), with a next-chunk link | `EfsWeb3Content.sol:218-220`, `EfsWeb3Gateway.sol:327-333`. | `READER-CAPS.md:167`. | n/a | Gateway | Not a cap |
| D8 | `MAX_HEADERS` 3 (gateway), 7 (content) | `EfsWeb3Gateway.sol:120`, `EfsWeb3Content.sol:84`. | n/a | n/a | Gateway | Array size, not a limit |

## E. SDK and planning values (not contract limits)

All in `gas/model.json` or `release/release.json`. The contracts never read them.

| Name and value | Where | What it is |
|---|---|---|
| `headroomPercent` 15 | `gas/model.json planning` | Plans stay at or below `txGasCap × 85%` (`tools/gas-plan.mjs:299`). |
| `txGasCap` 16,777,216 (2^24) | `gas/model.json planning` | EIP-7825 chain rule; "gas limits" below it come from the chain, not EFS. |
| `shortTierMaxEntries` 48 | `gas/model.json laterLists` | Pricing tier. Reason in `BitmapStore.sol:14`: the live-scope family keeps its first 48 bits in the head word. Layout, not a refusal. |
| `claimEntries` 1,024 | `gas/model.json laterLists` | The measurement point; above it "outside what the stated maxima cover". |
| `lists.posting`: new at 0 entries, a word opens at 1 and at every multiple of 5 | `gas/model.json` | Five 48-bit entries per posting word, the first entry in the head word (`PostingStore.sol:11,181,211`). Layout. Every posting list: a place's shared list, a roll-up, a record list. |
| `lists.own`: new at 0 entries, a word opens at 1, 6, 11, ... | `gas/model.json` | An author's own list at a place keeps its first entry in the head and five per word after (`BitmapStore.sol:94`). Layout. First TAG, FOLDER and folder-mark statements. |
| `reads.callGasCap` 10,000,000; `marginPercent` 10; `maxRows` 150; `limitEntries` 245; `pageTimesLens` 768, 416, 688, 408 | `gas/model.json reads` | Recommended read-call sizes. |
| `maxParts`, SDK chunk counts, 1 MiB planner ceiling | Not in this repo (grep) | SDK only. |
| Limits profile (`release/release.json:2611`, `profiles.limits`; genesis values `tools/deploy-plan.mjs:207-212`) | Release data | The RL values above, copied. |

## (a) Look like limits but are not

- Layout widths: `uint16`/`uint48` fields, `MASK48`, five 48-bit entries per posting word, 48 live bits in the scope head word, `Effect` 24 words, `PREPARED_SIZE`, `LEAF_BLOB_SIZE`.
- Exact-size bodies, which are shape laws: 64 bytes for `files-directory/1`, `directory-alias/1` and `topic/1`; 96 bytes for `files-span/1`; `files-root/1` form 1 is 96 and `files-child/1` form 1 is 128.
- `ACCEPTOR_GAS_DEFAULT` 300,000 and `WALLET_GAS_FLOOR` 300,000. Floors, "never a cap" (`Limits.sol:33-38`).
- `witnessRetention`, a selector (1 or 2).
- `DescribedTypeRule.RESERVE` 5,000, `SLACK` 2,000, `REVERT_MAX` 0x84. Gas margins and a copy size for nested calls.
- `NOBODY_MIN_ASK` 4 (`TopicReaderBase.sol:61`). A cost heuristic.
- `CONTINUATION_BYTES` 288 and `CONTINUATION_VERSION`. Cursor format.
- `LedgerRows.BATCH` 256, which only chunks calls toward C4.
- `FACET_VERSION`, `KIND_*`, `T_*`, `SCAN_*` and state codes.
- `maxFreshSlotsPerPublication` 600. Advisory (`Limits.sol:23`).
- Build gate: reader runtime 19,660 bytes (`tools/RELEASE.md:2987`, as quoted in READER-CAPS). Not user-hit.
- `WORK_MODEL_WORDS` 32 (`Index.sol:113`). Manifest format.
- `SECP256K1_HALF_ORDER`. A crypto constant.
- `SELECTED_NONE` 255 (`LedgerReads.sol:50`; copies `TopicReaderBase.sol:58`, `FilesPageReader.sol:105`). The "no winner" marker of the lens index (see C1).
- `READ_IDS` 31 (`LedgerReads.sol:49`). The error code for an over-limit batch, not a limit.
- `DESIGNATOR_SIZE` 23 (`CodePins.sol:28`). A layout size.
- `PREPARED_SIZE` 21 * 32 and `EFFECT_SIZE` 24 * 32 (`LedgerCore.sol:68,70`). Layout sizes.
- `REV_LIMITS` 1 << 7 (`LedgerControl.sol:82`). A revision flag.

## (b) Could not classify

- `inlineWordMax` 256 and `maxWitness` 4,096 are stored and hashed but enforced nowhere in `src` (A14, A15). I cannot tell whether a later build will read them. I found no explanation of `inlineWordMax`.
- Whether any v2 Realm is deployed or frozen. That decides if "raise an RL value" is cheap or impossible. Not in the worktree (`READER-CAPS.md:217` says the same).
- `headsAt` cost at 64 or more accounts is derived, not measured (`gas/report.json notCovered`, via READER-CAPS). Every lens-scaled figure rests on it.
- I did not re-read the SDK. Only the contracts, docs and gas data in this worktree were read. READER-CAPS says the SDK hard-codes 64 in four places (sdk-v2 `8a7bf76`). I did not check that.
- The Topic readers' own `limit` / `maxRows` clamps beyond C8 and the `TopicMineReader` / `TopicEveryoneReader` merge bounds were skimmed, not exhaustively audited.
