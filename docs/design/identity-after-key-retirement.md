# One identity when an account retires its key

**Status: PROPOSED, nothing built (issue #33).** For joint review. The parts marked permanent are James's to decide. "Today"
is `64704ce`. Codex reviewed this note on December 17 (pull request 41) and asks for changes to the identity claim and the nonce
rule. **This version does not answer that review yet.**

## In plain words

Ethereum plans to let a person switch off their account's old private key and move to one that quantum computers cannot
break. The address stays the same. EFS would not see it that way: after the switch, our ledger would take the person for
a smart contract and give them a second identity, with none of their files, names or history.

**The proposal has two halves.**

1. **Who you are.** An address that has ever had a key keeps its one EFS identity for good, on every Realm, whatever code
   the account holds later.
2. **Who may act for you.** Each chain decides that for itself, at the moment of the write. Where an account has retired
   its key, that key can no longer write through EFS.

The ledger does not look for Ethereum's new marker. It looks for evidence that the address had a key, so the rule holds
whichever way the fork is settled.

A person's ordinary write costs about 120 gas more. A write by a contract costs about 2,700 more. Nothing becomes
permanent until James decides the four questions at the end.

## What goes wrong today

`Keys.principalFor` gives an account its **key identity** (the address itself, the same on every Realm) when it has no
code or exactly the 23-byte `0xef0100` marker. Any other code gets a **contract identity**, which is different on every
Realm. A retired account holds `0xef0101` or ordinary code, so it falls on the wrong side: nonce 0, no bindings, and its
old names cannot be updated. Codex reproduced this on #33.

The signed lane has the opposite fault. It only checks the signature, so a retired key would still be obeyed there. That
lane is not switched on anywhere today.

## The rule

**Identity.** An account writes under its key identity if any of these is true. Otherwise it has this Realm's contract
identity.

| Evidence that the address had a key | New? |
|---|---|
| It has no code and is the direct caller, or holds exactly `0xef0100` | As today |
| Its key identity has already written on this Realm (nonce above 0) | Uses a number already stored |
| Someone has shown the ledger its public key | One new call, once per Realm, only for an account with no earlier writes there |

The second line works because only an account in the first line can ever have advanced that nonce. That makes one existing
refusal load-bearing: the ledger turns away a caller with no code that is not `tx.origin` (`LedgerCore.execute`,
`E_NATIVE_AMBIGUOUS`). Without it a contract could write from its constructor, advance the key nonce and hold a key
identity for good. Two tests pin it: `test_constructor_time_caller_is_E_NATIVE_AMBIGUOUS` (`test/unit/kernel/Bounds.t.sol`)
and `testConstructorWriteIsAmbiguous` (`test/consumer/Attribution.t.sol`). The refusal must never be loosened after this is
built.

It also holds in the EIP-8141 draft, where `tx.origin` is the caller of the current frame at every depth:

| Frame | `tx.origin` | Can a contract pass as a key from its constructor? |
|---|---|---|
| `DEFAULT`, the deploy frame included | `0xaa`, the shared entry address | No. The new account is the caller, and it is not `0xaa` |
| `SENDER` | The sending account | No. A contract made in this frame has another address. A sender with no code had to prove its own key first |
| `VERIFY` | `0xaa` | No. It cannot write at all |
| `PROOF` | – | No. It cannot call the ledger |

The third line works because an ordinary address is the hash of a public key. The ledger hashes the 64 bytes it is shown
and compares. A contract's address is the hash of something of a different length, so a contract has no public key to
show. This needs no signature, still works after the old key is broken, and gives nobody any power over the account.
Anyone may do it. It is refused once the account has written on that Realm as a contract, so a stranger cannot move an
account that is already in use. Showing a public key puts it on that chain for good, which matters for an account that has
never signed anything in public: a key nobody has seen is harder to attack, above all where it is not yet retired.

Someone could search, at about 2^80 work, for one address that has both a key and a contract; both would be their own, and
no existing person or contract could be hit, but people who trust that contract for its published code could be fooled,
because the key can write under the same identity before the contract exists or on a Realm where it does not.

**Authority.** The same answer on every lane, for this chain, now:

- *Direct call:* the chain has already decided who the caller is.
- *Signature by the old key:* counts only while the account has no code or exactly `0xef0100` here. Otherwise it is
  refused, including for something signed before the retirement and not yet sent.
- *A contract-checked signature (ERC-1271, not built):* must use the same identity function.

**History.** Past publications are never judged again. They stay under the identity that wrote them.

## Cases

"Other code" below is the branch that `0xef0101` takes. Foundry refuses to place `0xef0101` itself, so the tests used 23
bytes starting `0x600000`, and a longer ordinary runtime.

| Case | Identity | Old bindings and nonce | Old key on the signed lane |
|---|---|---|---|
| Plain account | Key | – | Works |
| `0xef0100` | Key | Continue | Works |
| `0xef0101` (retired) | Key | Continue | Refused |
| Ordinary code adopted in place | Key | Continue | Refused |
| Back to no code or `0xef0100`, if a fork allows it | Key | Continue | Works again, because the chain says so |
| Retired, never wrote on B, key shown on B | Key | Start at 0, same identity as on A | Refused |
| Retired, never wrote on B, key not shown | **Contract identity on B** (see decision 4) | Start at 0 | Refused |
| Moves made in opposite orders on A and B | Key on both | Each continues | Judged separately on each |
| A real contract at the same address on A and B | One contract identity per Realm | Separate | Never applied |

The identity column was run for every row on the prototype, on the Prague and Amsterdam schedules. The signed lane was run
on one Realm: accepted for the first two rows, refused for other code of both lengths, accepted again after `0xef0100`.
The rest of that column follows from the same check.

## What it costs

Gas for one small publication (one CREATE), every slot cold, 21,000 base cost included. The differences are what matter.

| Write | Prague today | Change | Amsterdam today | Change |
|---|---:|---:|---:|---:|
| Person, plain or `0xef0100` | 370,713 | +123 | 1,187,993 | +123 |
| Person, after retirement | – | +1,076 over a plain account | – | +1,076 |
| Contract | 371,266 | +2,695 | 1,188,546 | +2,695 |
| Signed lane (not switched on) | 503,911 | +2,754 | 1,760,565 | +3,306 |
| Showing a public key, whole transaction, once | – | 55,301 | – | 137,721 |

Contract size on Prague: `LedgerCore` 15,029 → 15,484 bytes; `LedgerIngress` 19,114 → 19,406, which leaves 254 under our
own 19,660 budget. A real build would differ a little.

"Shown" is one flag in free space of the stored identity row. That changes the storage layout id, so a live Realm would
need a ledger upgrade **and** a new index generation. The other two lines need no new storage.

## The alternatives

| | A. Recognise known markers | B. The account declares it before retiring | C. Store the first identity seen | **Proposed** |
|---|---|---|---|---|
| How | Add `0xef0101` beside `0xef0100` | A call on each Realm while the key still works | A new address → identity record on first write | Existing nonce, plus the public key |
| A person's ordinary write | 0; `0xef0100` +44 | +123 | +2,305; a first write +22,638 (Amsterdam +110,558) | +123 |
| `LedgerCore` / `LedgerIngress` bytes | +25 / +25 | +408 / +292 | +117 / +256 | +455 / +292 |
| Ordinary code adopted in place | **Missed** | Covered | Covered | Covered |
| Retired before ever writing on B | Covered for `0xef0101` | **Missed for good** | **Missed for good** | Covered by showing the key |
| What becomes permanent | A list of byte prefixes | The declaration | One record per author | "Had a key" is for good |

- **A is the smallest, and I think it is wrong.** It trusts a byte pattern to mean "this address had a key". An open
  change to EIP-7851 would let a factory create a contract account with that same marker and no key ever. It also does
  not cover ordinary code.
- **B and C** fail anyone who retires before using a given Realm, and nobody can know every future Realm. C also charges
  every author for storage the ledger already has in another form.

**On Codex's proposed rule:** I agree with it, and this is one way to build it. One refinement: a matching address alone
still proves nothing, but a public key that hashes to the address does prove it is the same key's address everywhere.
That settles *identity* across Realms. It does not settle *control*, which stays per Realm.

## Stopping the old key, with and without EIP-8151

EIP-8151 would make Ethereum's own signature check return nothing for a retired account.

- **Without it:** our check does the work. It is the +2,754 above.
- **With it:** the signature check fails first, with the same result. The second look at the account is then cheap,
  because the first already loaded it.
- **EIP-8151's exception:** an account may vouch for one old-key signature. EFS would still refuse it. The account can
  simply call the ledger itself.

## Two Realms: the limit people must know

Retiring a key on chain A does nothing on chain B. Until the person retires it on B too, **the old key still controls
their identity on B**. If that key is ever broken, an attacker can write on B under the same identity, and an app that
merges A and B by identity would show both. EFS cannot fix this from inside B, because B cannot see A. Apps should show
which Realm a write came from.

## What we cannot support yet

- **An account that already wrote as a contract on a Realm, and later proves to be a person's.** It has two identities
  there. We never merge them. If the account goes back to plain code and writes, it gets its key identity from then on.
- **Control on one Realm proved by a write on another.** That is #29.
- **A fork that gives a keyless account `0xef0100`, or lets one act while it has no code.** "No code or `0xef0100` means a
  key" is today's assumption and stays one. EIP-7819, which would break it, is declined for Hegotá. The open change that
  lets an account go back to no code (12831) does not break it as drafted: the code goes at the end of the transaction,
  and from then on only a key can act for the account.
- **Frame transactions' shared entry address, `0xaa`.** Under the EIP-8141 draft anyone can call as that address, and it
  has no code, so the ledger would treat it as one person. It harms no real account. We should refuse it when the number
  is final.
- **Chains that derive addresses differently from Ethereum.** Each needs its own look before a Realm is put there.

## The other copies of the rule

Each asks a different question, so this is not one global replacement.

| Copy | What it is for | Change |
|---|---|---|
| `EfsNative.principalOf`, `LedgerReads.principalsOf` | Who does this account write as here? | Ask the ledger, not only the code |
| Gateway (home folders, `_principal`) | The same question, for links | The same. Today a retired person's home would read a contract identity, and a link naming them by address is refused |
| SDK `principalProbe` / `decodePrincipal` (folders, backlinks, tag settings) | The same question | Read code and ledger row at one block. Offer to show the key when needed |
| `CodePins`, `CodeScan` | Is this fixed, ordinary code? | **The opposite direction:** refuse anything starting `0xef`. A retired account is not fixed code |
| `TypeRegistry` signature check | Did this key sign this old declaration? | **No change.** It checks history, not a new write (#28) |

Two findings from this:

- `CodeScan` accepts some `0xef0101` markers as ordinary code today: 2 of 2,000 random ones, and an attacker could search
  for one. `CodePins.requireRealCode` has no test for the marker at all. Both refuse anything starting `0xef` on `main` since
  December 17 (`f897627`, issue 42).
- With EIP-8151 active, registering a Type fails on a chain where its declaring key has been retired. Our release uses a
  public test key, so anyone could cause that. One more reason to choose the lasting key with care (#28).

`EfsNative` is copied into other people's contracts. Any deployed before this change keep the old rule for good.

## What it does for #29

**It gives #29** a steady identity to hang posting keys on, and one answer to "is the bare key still in force?". A grant
signed by the old key and not yet stored when the key retires must be refused. A grant already stored lasts until it
expires or the account cancels it.

**It leaves open** the form of key ids and grants, evidence for copied authorship, proof of what another Realm holds, and how
to re-check an old signature on chain once Ethereum refuses to.

## Where the fork stands

Read from the sources on December 17, 2026, from 11:13 AM Central. **The call settled the route: 7851 and 8151 are in Hegotá,
and 8298 is out.** The source is the call's published [decisions](https://github.com/ethereum/forkcast/blob/6ca06853d9/public/artifacts/acde/2026-12-17_251/key_decisions.json), checked
against its [transcript](https://github.com/ethereum/forkcast/blob/6ca06853d9/public/artifacts/acde/2026-12-17_251/transcript_corrected.vtt) (All Core Devs, ACDE #251, December 17,
8:00 AM Central). The fork's own list, [EIP-8081](https://github.com/ethereum/EIPs/blob/c4f09a4fa8/EIPS/eip-8081.md), was last changed on
December 11 and does not show it yet.

| Proposal | Status for Hegotá | What it does |
|---|---|---|
| [EIP-8141](https://github.com/ethereum/EIPs/blob/17e50434e1/EIPS/eip-8141.md) | Scheduled, as before | Frame transactions. Requires 7851 |
| [EIP-7851](https://github.com/ethereum/EIPs/blob/7620737a0a/EIPS/eip-7851.md) | **Scheduled** (was declined) | Retires the key and writes `0xef0101` |
| [EIP-8151](https://github.com/ethereum/EIPs/blob/328e598145/EIPS/eip-8151.md) | **Scheduled** (was considered) | Ethereum's signature check refuses retired accounts |
| [EIP-8298](https://github.com/ethereum/EIPs/blob/43032fdb1a/EIPS/eip-8298.md) | **Declined** (was considered) | An account adopts ordinary code in place |

All four texts are still drafts. The next test network is planned for December 21, and the developers hope to freeze the
specification at their next call, on December 29. A declined proposal can come back in a later fork.

**What this means here**

- **The rule does not depend on the outcome, and no recommendation changes.**
- **Ordinary code adopted in place has no route in Hegotá.** We still cover it, for later forks. It is now a weaker reason to
  prefer this rule over alternative A.
- **Contract accounts that start as `0xef0101` with no key look likely.** The change that allows them
  ([12947](https://github.com/ethereum/EIPs/pull/12947)) is still open, but the developers' [decision
  log](https://hackmd.io/@matt/eisblume-decision-log) lists it. It is now the main reason against alternative A. Such an account
  is a contract to EFS, with one identity per Realm.
- **With 8151 scheduled, registering a Type will fail on any Hegotá chain where its declaring key has been retired** (#28).

**Still open, and worth watching**

| Change | Why it matters here |
|---|---|
| The account with no code may accept other kinds of key | The log wants a "codeless" default account that takes any supported signature and writes its scheme to state. The one open draft we found ([12803](https://github.com/ethereum/EIPs/pull/12803)) writes `0xef0101` when the key changes, so our check would refuse the old key. **If a final text changed the key and left the code empty, the old key would still pass our signed lane.** Recheck at the freeze |
| [12938](https://github.com/ethereum/EIPs/pull/12938): set or clear a plain delegation | None as drafted. It needs the old key's signature and stops for `0xef0101` |
| [12949](https://github.com/ethereum/EIPs/pull/12949): another way to vouch for an old-key signature | None. EFS refuses a retired key either way |
| [12831](https://github.com/ethereum/EIPs/pull/12831): go back to no code | It changes 8298, so it has no route in Hegotá |

The `tx.origin` table above was checked again: the EIP-8141 text has not changed since December 17, 2026, 05:11 UTC, and 12947
does not alter it. An account has no code while it is being created, so the ledger still refuses it.

## Decisions for James

Each is permanent once real data exists.

1. **An address that ever had a key keeps its EFS identity for good, through any later code.** *Recommend yes.* Otherwise
   people lose their files when they do the safe thing.
2. **Anyone may show an account's public key to the ledger, until that account has written there as a contract.**
   *Recommend yes.* The other choice is that only the account itself may, which is simpler to explain and means one more
   step for the person.
3. **Retirement counts per chain. The old key keeps control on any Realm where the person has not retired it.**
   *Recommend yes, and say so in the app.* No Realm can see another chain without trusting someone.
4. **Every direct write names the identity it expects, and the ledger refuses if it disagrees.** *Recommend yes.* It turns
   the one silent split in the table into a clear refusal: "show your key first". It changes the call every writer makes
   and adds 32 bytes to it, at most 512 gas at the usual calldata price (worked out, not measured). Without it, only our
   own tools can warn.

**A cheaper version of decision 4.** Refuse a write only when the account's code starts `0xef`, is not exactly `0xef0100`,
and the ledger has no evidence of a key. No call changes, and ordinary writers pay nothing more. Two things count against it:

| Account with no key evidence on this Realm | Cheaper version | Decision 4 |
|---|---|---|
| A person, retired to `0xef0101` | Refused: show the key | Refused, when their tool names the key identity |
| A person who adopted ordinary code in place | **Still split silently** | Refused, when their tool names the key identity |
| A contract account made with `0xef0101` and no key (12947) | **Locked out for good.** It has no key to show | Writes as this Realm's contract |

The second row was the route EIP-8298 offered, and it is declined for Hegotá. So the third row now carries the argument: it
is how 12947 expects new wallets to start, and the cheaper version could shut out ordinary users. Decision 4 does rely on
the tool naming the right identity. The tool may use the marker as a hint to ask the person, which is safe because a wrong
hint is only a question. I still recommend decision 4.

## How it was checked

A throwaway prototype on `64704ce`, not pushed: 8 case tests, all passing on Prague and on Amsterdam, plus one
measured call per test on both schedules before and after. Account code was placed with a test tool, and the second Realm was
a second ledger in the same test chain. So this tests how writes are attributed, **not a real retirement**: no chain or local
node with EIP-7851 was used. Decision 4 and the changes to the gateway, readers and SDK were not prototyped.
