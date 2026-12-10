# When a Realm's revision moves: the rule for the SDK and the client

**Status (2026-12-10).** A draft for the integration owner to hand to the SDK and client developers (item U4 of
the upgrade track). It states what the chain does and what a consumer must do about it. Nothing in it needs a
contract change. The steps that move a Realm are in [upgrade-map.md](upgrade-map.md).

## What moves, and what never does

| Moves at an activation | Never moves |
|---|---|
| `revision`: up by exactly one | `realmId`, `realmOrigin`, the ledger's address, the registry's address |
| `executionSet`: a hash of the live components; new whenever any of them is replaced | Every id: records, subjects, positions, bindings, principals, Type ids |
| The index: its address, `indexGeneration`, its stores, the laws it pins, its work model | Everything admitted: no record, statement or head is removed or rewritten |
| Limits and gas floors | `layoutId` and `hotAbiId`, except in an upgrade that says so; a client built for other values must stop |

Readers and the gateway change without an activation: a new one is deployed and listed in the `ReaderDirectory`.
The old one keeps answering.

## How a consumer learns of it

- **Every read says.** Each reader result carries the basis it was observed under (`Qualified.observed`: the
  execution set, the revision, the index generation). `LedgerReads.basis(ledger)` and `describe(ledger)` return it
  in one call.
- **A read that names an expected basis** answers `BASIS_STALE` as data, never a revert and never an empty page.
- **A cursor from before the move** is refused the same way: a continuation is bound to its basis.
- **A write prepared for the old set** is refused with `E_EXECUTION_SET(expected, live)`. A publication commits to
  the execution set, so an old signature can never be admitted later: there is nothing to cancel.

## The rule

1. **Identify a Realm by `realmId` and the ledger's address, never by its revision.** The deployment record is a
   cache of what the chain said on the day it was written.
2. **Check on open, and again on any of:** `BASIS_STALE`, `E_EXECUTION_SET`, `E_INTENT`, `E_ACCEPTANCE_PROFILE`,
   `UNSUPPORTED` from a reader. One `describe` call; compare `executionSet`, `revision`, `indexGeneration`,
   `layoutId` and `hotAbiId` with the pinned record.
3. **Nothing moved:** carry on. The error was about the one request.
4. **Moved, and the consumer has a record for the live execution set** (shipped with it, or fetched from a place
   the user already trusts): switch to it. Then:
   - drop every cursor and every cached page;
   - drop every cached "this listing is complete": coverage belongs to an index generation;
   - prepare pending writes again from the user's intent. Never resend a prepared publication, and never retry a
     refusal in a loop;
   - take limits, floors and the gas model from the new record.
5. **Moved, and the consumer has no record for the live execution set:** it is older than the Realm.
   - `layoutId` or `hotAbiId` differ from what it was built for: stop, and say the app must be updated. Nothing it
     decodes can be trusted.
   - Both equal: reads may continue, only through readers the `ReaderDirectory` lists for a kind the consumer knows.
     No writes: the laws, the limits and the gas model may all have changed. Say so in plain words.
6. **A law may now refuse what it admitted before.** Show the law's code and what it means. Do not retry.
7. **What older laws admitted is still there.** A reader's own check of each row stays for good (for marks:
   [folder-marks.md](folder-marks.md) section 5). A new law judges from its activation on and un-admits nothing.
8. **A list may be younger than the Realm.** A list added by a later generation reports its own coverage until its
   build from history is done. Show "not complete yet", never an empty result.
9. **A different `realmId` is a different Realm**, even on the same chain: a reset. Nothing carries over except
   content ids, which are the same wherever the same Types are registered. Only an author can state their own
   statements again.

## What each activation publishes

- A new `efs-deployment` record for the Realm, with the new `activation` block, the index block and the readers.
- The release it came from (`release/release.json` and its digest), so a consumer can match the live execution set
  to a release it knows.

Where consumers fetch these from, and who they trust to publish them, is not decided here.
