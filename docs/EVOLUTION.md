# Evolution ledger

Maintained copy of [DESIGN.md](DESIGN.md) §19: every class of change the contracts are expected to absorb, the mechanism that absorbs it, and whether it touches the kernel ABI, the layout or old rows. One test per row lives in `test/evolution/` (added with the stage that enables the row).

| # | Change class | Mechanism | Kernel ABI? | Layout? | Old rows re-read? | Who, before / after freeze |
|---|---|---|---|---|---|---|
| E1 | New lane or verifier suite | new `LedgerIngress` build + capability bit + activation; evidence rows carry `proofKind`/`verifierProfile` | no (import's selector exists from S1 as a stub) | no | no | controller / frozen (or steward B) |
| E2 | New descriptor codec or wrapper build | `codecVersion` and `ruleCodehash` in the header; `activateWrapper` appends; old Types keep their pinned wrapper | no | no | no | permissionless registration; controller activation |
| E3 | New developer predicate semantics | new Type; `RefuseAllPolicy` on the old; supersession evidence | no | no | no | anyone / controller |
| E4 | New index family or physical layout | new generation re-pinning the stores and adding a fresh store per new family set (created with it by `IndexDeployer`); APPEND families built ascending into it before attachment; BITMAP families hooked at declaration with per-scope backfill by `liveSemantics`; never a re-materialization of untouched families | no | no | no | controller / steward |
| E5 | New action kind (incl. stage-then-commit) | kernel upgrade + new callback profile + new generation; kinds 8/9 and `efs.ledger.staging` reserved | implementation, not selector | no | no | controller / frozen |
| E6 | New reader or Lens algorithm | immutable contracts over the facets; listed in `ReaderDirectory`; never in the execution set; readers resolve the live index per call | no | no | no | anyone, before and after freeze |
| E7 | New profile (tags, lists, homes) | Types + a unit (new generation only if families change) + readers | no | no | no | anyone / controller |
| E8 | Larger bodies and carriers | `carrierKind`; `limits.maxBody`; `BodyStore` behind b6 | no | no | no | controller |
| E9 | Multichain portability of ids | `Keys` chain-free except the origin-qualified contract principal; NATIVE rule instances at the same address on every chain | no | no | no | one-way door |
| E10 | Privacy profiles | opaque roles and bodies | no | no | no | anyone |
| E11 | Chain fork or renumbering | `acceptedChainId` by activation; domain separator recomputed | no | no | no | controller; frozen = read-only on a fork |
| E12 | Counter widths beyond 48 bits | layout revision; `layoutId` re-versioned; `PREDECESSOR_LAYOUT_ID`; decoder per layout; hot ABI unchanged (`uint64`) | no | yes | no | controller / impossible after freeze |
| E13 | Controller, controller code or owner change | activation (`migrate`, `acceptOwnershipAndActivate`) | no | no | no | owner |
| E14 | Freeze | terminal activation + canary + renounce; steward optional | no | no | no | owner, once |
| E15 | Gas repricing | floors re-tuned by a limits activation before freeze; after freeze, satisfied by `tx.gas` | no | no | no | controller / nobody needed |
| E16 | Hot read additions | a new `HOT_ABI_ID`; `SUPPORTED_HOT_ABI_IDS` grows by one and never shrinks; existing selectors and layouts never change | additive | no | no | controller |


## A later word Type (law, ruled 2026-12-11)

**A later word Type is accepted as a topic only for bytes that every earlier word rule refuses. A word that an
earlier rule admits keeps its one id forever.**

Why it is a law and not a hope: a word's id is `keccak256(domain, Type id, keccak256(bytes))`
(`EfsTopics.recordId`), so the same bytes under two word Types are two ids. Without the law, a second word rule
would give every old word a second id. What makes the law checkable: an earlier word rule is an immutable contract
(`TopicWordRule`), so the validator of a later generation can ask it whether it refuses the bytes, and must.
No code implements this today, because there is one word Type. Whoever builds the second builds this check into
its validator, and a test that a word the first rule admits is refused as a topic under the second.

What a new kind of emoji needs on a live Realm, as built:

| What | Who can do it | Why it is needed |
|---|---|---|
| Nothing, for a new emoji of a shape the rule knows | nobody | The word rule recognises emoji by shape, and the pinned table already marks the unassigned code points of the emoji blocks as pictographs (`docs/design/emoji-ids.md`). |
| A new word Type (a newer table, a new kind of sequence, a joiner in a script encoded after the pin) | anyone (`TypeRegistry.registerDescribed` has no caller check; rows E3 and E7) | A Type's rule is immutable. |
| A new path Type | anyone | `TopicRule` holds the first word Type's id and refuses a path whose word is of another Type (code 13). |
| A new validator with a new index generation | the controller, before the freeze (row E4) | `FilesFinalValidator._topic` accepts as a tag's topic only a record of the two Type ids it was built with. |

After the freeze, as built, the last row is not possible: `freeze` refuses a set that names a steward
(`E_FREEZE_PRECHECK(5)`, `LedgerControl`), and no generation can be activated on a frozen ledger (DESIGN §8.10).
The steward is a reserved seam, not a built role: freeze posture B of DESIGN §20 item 3 ("append-only steward for
replayed generations and codec/verifier additions") is an open decision. So on a frozen Realm, "accepts future
emoji" holds for every emoji of a shape the rule knows, and a new kind has two routes: posture B, if it is designed
and built before the freeze; or a successor Realm. A third route needs no generation but gives up the validator's
laws: a new word Type and a new purpose for statements at its words (the validator judges only the purposes it
names; the lists exist for every purpose; readers can be deployed after the freeze, row E6), with readers checking
what the validator would have. That third route is a reading of the design, not something a test shows today.

---
