# One identity when an account retires its key

**Status: accepted direction, not built (issue #33).** For joint review. "Today" is `f897627`. This version answers both
of Codex's reviews of December 17 (pull request 41); the answers are listed [near the end](#answers-to-codexs-reviews).
Nothing here is permanent until James signs it off.

## In plain words

Ethereum plans to let a person switch off their account's old private key and move to one that quantum computers cannot
break. The address stays the same. EFS would not see it that way: after the switch, our ledger would take the person for a
smart contract and give them a second identity, with none of their files, names or history.

**The proposal has three parts.**

1. **Who you are.** The first EFS identity an account uses on a Realm is its only one there. It keeps that identity
   whatever code the account holds later.
2. **You say who you are.** Every direct write names the identity it is for. The ledger checks the name and never picks
   one. Where an account is new to a Realm and could be either a person or a contract, its own first write decides. Nobody
   else can decide it.
3. **Who may act for you.** Each chain decides that for itself, at the moment of the write. Where an account has retired
   its key, that key can no longer write through EFS.

An ordinary write by a person costs about 490 gas more, and one by a contract about 430 more.

## What goes wrong today

`Keys.principalFor` gives an account its **key identity** (the address itself, the same on every Realm) when it has no
code or exactly the 23-byte `0xef0100` marker. Any other code gets a **contract identity**, which is different on every
Realm. A retired account holds `0xef0101` or ordinary code, so it falls on the wrong side: nonce 0, no bindings, and its
old names cannot be updated. Codex reproduced this on #33.

The signed lane has the opposite fault. It only checks the signature, so a retired key would still be obeyed there. That
lane is not switched on anywhere today.

## The rule

### Naming the identity

An address has two possible identities on a Realm: its key identity and its contract identity. A direct write names one.
The ledger accepts the name if the caller is entitled to it, and otherwise refuses before it looks at the nonce.

The check is the same for both, in this order:

1. The named identity is already **settled** here: accepted.
2. The address's *other* identity is settled here: refused. One author per address.
3. Neither is settled. The **key identity** is accepted if the account has no code or exactly `0xef0100`, or if its public
   key has been shown here. The **contract identity** is accepted if the account has other code.

Any other name, or an empty one, is refused.

**Settled** is a fact the ledger stores once, at the first use that was both **authorized by the account and admitted** on
that Realm:

- a direct write by the account;
- a write signed by the account's own key;
- a grant of posting rights accepted from the account, even before any post (#29, not built).

A refused attempt, a shown key or an imported post settles nothing. With the fact, the ledger stores how it was settled
and the publication that did it. **It is not read from a nonce.** If a person's phone posts first, the person is settled
while their wallet's own number is still 0. A person's phone key and voting key are not extra authors; they act for the
same one.

**What the one-author rule removes.** An earlier version let an account that had settled as a contract open its key
identity as well, after going back to plain code. Now nothing can open a second identity, so there is no choice between
two histories for a writer, an app or a reader to make in normal use. The first identity always stays usable, so nobody
needs a second to keep working. The signed lane follows the same rule. If a real need for a second one appears, it should
be a separate, explained opt-in.

**If both already exist,** for example from another ledger version, each stays reachable by its exact id. They are never
merged: bindings, grants, nonces, managed mode, trust and votes stay separate. A write to either needs its exact id and
that identity's own current authority. Once a person is on managed keys, being the calling address is not enough.

### Showing a public key

This is only for an account with other code that has no settled identity on this Realm and wants its key identity there.
Everyone else never needs it.

**Anyone may carry the evidence. Only the account can use it.** `showKey(x, y)` records that an address has a public key.
It settles nothing, gives nobody any power, and the account may still name its contract identity afterwards. The account's
own first write, naming its key identity, is what settles it. Someone importing Alice's post to another Realm settles
nothing for her there either: that is a claim about a post, kept apart from this row.

**What is checked.** The 64 bytes are two numbers, x and y. Both must be below the field prime, and y² = x³ + 7 must hold.
On Ethereum's curve that is the whole test of a valid public key, and it allows one spelling per key. It costs 194 gas and
97 bytes of code. The address is then the hash of those bytes.

**What it proves, and what it does not.** It proves that this address is the address of that key. It does not prove that
anyone holds the key, who controls the account, or what the account did elsewhere. Control comes only from being the
direct caller.

It is also not a proof that no contract could ever share the address. That rests on the strength of the hash: hitting an
existing person or contract takes about 2^160 work. Making a key and a contract of one's own that share an address takes
about 2^80. Whoever did that would still get only one of the two on a Realm: the first one they use.

**Showing a key reveals nothing new for a retired account.** As drafted, every way to reach `0xef0101` starts from a
signature by the old key (an EIP-7702 delegation, or EIP-8141's built-in account code), and any signature reveals the
public key.

### A Realm with no earlier evidence

Nothing carries over from another Realm by itself, so "the same identity on every Realm" was too strong. The correct
claim:

> An account keeps its identity on every Realm where that identity is settled. On any other Realm, its first write says
> which identity it is using.

| A first write on a fresh Realm, by | Result |
|---|---|
| A plain or `0xef0100` account | Its key identity, as today |
| A retired account naming its key identity, key shown | Its key identity |
| A retired account naming its key identity, key not shown | Refused: "show your key first". Nothing is stored |
| Any account with other code naming its contract identity | This Realm's contract identity, by its own choice |

### Authority

The same answer on every lane, for this chain, now:

- *Direct call:* the chain has already decided who the caller is.
- *Signature by the old key:* counts only while the account has no code or exactly `0xef0100` here. Otherwise it is
  refused, including for something signed before the retirement and not yet sent.
- *A contract-checked signature (ERC-1271, not built):* must use the same identity check.
- *A person switched to managed keys (P10 of the posting-key design, not built):* the bare key is refused everywhere, even
  if the account goes back to plain code. The code check above is necessary there and never enough.

### Callers that are refused outright

**A contract that is still being created.** The ledger turns away a caller with no code that is not `tx.origin`
(`E_NATIVE_AMBIGUOUS`). This must never be loosened: without it a contract could settle a key identity from its
constructor. Two tests pin it: `test_constructor_time_caller_is_E_NATIVE_AMBIGUOUS` (`test/unit/kernel/Bounds.t.sol`) and
`testConstructorWriteIsAmbiguous` (`test/consumer/Attribution.t.sol`). It also holds in the EIP-8141 draft, where
`tx.origin` is the caller of the current frame at every depth:

| Frame | `tx.origin` | Can a contract pass as a key from its constructor? |
|---|---|---|
| `DEFAULT`, the deploy frame included | `0xaa`, the shared entry address | No. The new account is the caller, and it is not `0xaa` |
| `SENDER` | The sending account | No. A contract made in this frame has another address. A sender with no code had to prove its own key first |
| `VERIFY` | `0xaa` | No. It cannot write at all |
| `PROOF` | – | No. It cannot call the ledger |

**Shared protocol callers.** Anyone can call as `0xaa`, and there it equals `tx.origin`, so the check above lets it
through. It would become one identity used by everybody. The ledger refuses it first, before anything is recorded.

For the pilot, the ledger refuses **every address up to and including `0xffff` as an author**, with or without code. This
is a cautious policy for now, not a definition of which callers are shared. It covers the number changing to another small
one before the fork is final, and no person loses out: a key with such an address takes about 2^144 work to find.

- It is only about the would-be author. Such an address may still carry someone else's signed write, be named as data, or
  have a home that others place files in.
- Before anything is permanent, list for each supported network the shared callers outside this range and the real system
  writers inside it.

### History

Past publications are never judged again. They stay under the identity that wrote them. **The ledger's acceptance is the
record that the writer was allowed at that moment.** It cannot be rebuilt later from the account's code: in the EIP-7851
draft a retirement takes effect when a top-level frame ends, so the code at the end of a block does not show what governed
a write earlier in it.

## Cases

"Other code" below is the branch that `0xef0101` takes. Foundry refuses to place `0xef0101` itself, so the tests used 23
bytes starting `0x600000`, and a longer ordinary runtime.

| Case | Result |
|---|---|
| Plain, then `0xef0100`, then other code, then plain again * | One key identity and one nonce sequence throughout. Old bindings continue |
| The same account tries to open a contract identity on that Realm | Refused |
| Retired, new to B, key not shown, names its key identity | Refused, nothing stored |
| Retired, new to B, **a stranger showed the key** | The account still chooses: either name works, and then the other is refused |
| Wrote as a contract on B, then someone shows its key | Its key identity is refused. Its contract identity continues |
| That account later goes back to `0xef0100` or no code * | Still refused, on the direct and signed lanes. Its contract identity continues |
| Both identities already exist in storage * | Each continues under its own name and its own nonce |
| Settled by a phone's post while the wallet's own nonce is 0, then retired | Key identity continues. **With only a nonce as evidence, this case fails** |
| First write was a signed one sent by someone else, then retired | Key identity continues |
| Old key signs after retirement | Refused; accepted again after `0xef0100` * |
| A write planned before retirement, sent again after it | Recognised as already admitted |
| The name is wrong or empty, and the nonce is wrong too | Refused for the name |
| `0xaa` or `0xffff` writes as itself, with and without code | Refused. `0xaa` may still carry a signed write |
| `0x10000` writes as itself, with and without code | Accepted |
| A constructor names either identity | Refused |
| A real contract at the same address on A and B | One contract identity per Realm. It cannot use the other Realm's |
| A contract written for the old call shape | Refused: the old entry point no longer exists |

All were run on the prototype, on the Prague and Amsterdam schedules. **Cases marked * are synthetic:** nothing in the
EIP-7851 draft gives a retired key its power back. They check that a later fork would not break the rule.

## What it costs

Gas for one small publication (one CREATE) as a whole transaction, calldata included.

| Write | Prague today | Change | Amsterdam today | Change |
|---|---:|---:|---:|---:|
| Person, plain | 363,940 | +486 | 1,180,820 | +286 |
| Person, `0xef0100` | 364,280 | +122 | 1,181,360 | −278 |
| Person, after retirement | – | +462 over a plain account today | – | +262 |
| Contract | 364,484 | +427 | 1,181,364 | +227 |
| Person, first write on a Realm | 381,028 | +3,706 | 1,278,728 | +3,606 |
| Contract, first write on a Realm | 381,572 | +3,135 | 1,279,272 | +2,935 |
| Signed lane (not switched on) | 496,847 | +3,253 | 1,753,165 | +3,703 |

The first version of this note cost a contract about 2,700 more on every write. Now an author pays that only once, on the
first write, when the ledger looks for the address's other identity. The one-author rule is what makes a person's first
write pay it too, about 2,700 of the 3,706.

**Where a person's 486 comes from (Prague)**

| Part | Change |
|---|---:|
| Naming the full 32-byte identity, with today's rule otherwise unchanged | +290 (a contract: +422) |
| The new rule in place of today's, with only a nonce as evidence | −43 |
| The stored "settled" fact with its basis, in the same storage word as the nonce | +239 |

The fact adds about 600 to 900 on an author's first write. In a slot of its own it would instead cost about 22,100 on
Prague and 110,000 on Amsterdam once per author (counted, not measured), so it belongs in the existing word.

**The first use by a retired account on a Realm where it never wrote**, through its wallet's code:

| How | Prague | Amsterdam |
|---|---:|---:|
| First version: anyone shows the key, and that settles it. Two transactions | 425,128 | 1,324,828 |
| **Now:** someone else shows the key, then the account writes. Two transactions | 423,193 | 1,322,793 |
| of which the account pays | 372,535 | 1,189,715 |
| **Now:** the account shows the key and writes in one transaction | 393,417 | 1,291,417 |
| For comparison: it writes as a contract and shows nothing | 389,361 | 1,287,261 |

So binding the choice to the account costs nothing extra. Done in one transaction, the evidence adds about 4,100 gas,
once.

Contract size on Prague: `LedgerCore` 15,029 → 15,888 bytes. `LedgerIngress` 19,114 → 19,310, which leaves 350 under our
own 19,660 budget. A real build would differ a little.

## Naming the identity on every direct write

**The name must come from the writer's own intent.** A tool that reads the account's code, works out an identity and sends
that back has checked nothing. So:

- **A person's app** stores the identity it was set up with, for each account, and sends that. It may not fill the field
  from a chain read. If the ledger refuses it, the app asks the person; it does not switch by itself.
- **A contract** fixes it in its source. Its author knows whether the code runs as a contract or as the wallet code of a
  person's account. The helper library offers one function for each and no automatic one.
- **Left empty, it is refused.** The other expectations in that struct treat 0 as "not checked". This one does not.

**Full identity or a short "person / contract" tag?** The full identity. A tag would save at most 228 gas for a person and
372 for a contract (worked out from calldata prices), and it means the same thing only if the account and the Realm are
fixed some other way. The full identity also catches a write sent from the wrong account.

**It does not catch the wrong Realm for a person,** because a key identity is the same on every Realm. The deployment has
to be pinned separately, in three places:

- *Setup:* the app or contract is configured with one deployment (chain, ledger, Realm), from its own configuration.
- *Intent:* the write's expected execution set covers the chain and the ledger address. It must come from that
  configuration. Filled from a fresh read of the ledger, or left 0, it pins nothing.
- *Retry:* the saved plan is found by chain, Realm, ledger and account, and by the genesis block on a resettable test
  chain. The SDK's journal does this today.

The ledger mixing its own Realm into the digest is not a check on what the caller meant.

**Every place this touches**

| Where | Today | Change |
|---|---|---|
| **Ledger** | | |
| `Native` (`src/interfaces/Actions.sol`) | Nonce, deadline, two expectations | Add `expectedPrincipal`. This changes the selector of `execute`, so the old entry point is gone, not left beside the new one |
| `LedgerCore.execute` | Works the identity out from code | Check the name, before the retry comparison and the nonce |
| `LedgerIngress.prepareNative` | Works it out a second time (`_nativePrincipal`) | Use the name the kernel just checked, from the same calldata. The second copy goes |
| `LedgerIngress._verifyWitness` (signed lane) | Checks the signature only | Also check the account's code now. The signed message already names the identity |
| `nativeIntentDigest` | Already covers the identity | Formula unchanged, so a retry is still recognised |
| `RealmController._nativeCanary` | Names its own contract identity to read its nonce | Pass it. This needs a new controller |
| **Solidity helpers** (and the SDK's copy of them) | | |
| `EfsNative.principalOf`, `myPrincipal`, `nextNonce` | Work it out from code | Two explicit functions, "as a contract" and "as a key account". `nextNonce` takes the identity |
| `EfsNative.context`, `currentContext`, `execute`, `tryExecute`, `batch` and the single-action writes | Do not mention it | Take it as an argument |
| `examples/` (four contracts), the SDK's `FileBox` | Through `EfsNative` | Say "as a contract" |
| **Readers** | | |
| `EfsWeb3Gateway` home links and `lens=` addresses | Code only | Read the settled facts. See below |
| `LedgerReads.principalsOf` | One id per address, from code only | Replaced by a new, versioned call with four answers. See below |
| **Our tools** | | |
| `efs-fixture.mjs`, `efs-upgrade.mjs`, `efs-deploy.mjs` (reads its own seed writes back) | Key identity of the sender | Name it, from the plan |
| **SDK** | | |
| `createWriter` (`actions/writer.ts`), planner (`actions/plan.ts`) | `keyPrincipal(account)`, always | Take the identity from the caller and carry it through |
| `checkPlan`, the saved journal, recovery (`actions/reconcile.ts`), `actions/mark-guard.ts` | A plan is refused unless its identity is the account's key identity | Compare with the stored name. The journal keeps it |
| `principalOf` (`client.ts`), `toPrincipal` | Address to key identity | Fine as a formula. Not an answer to "who does this account write as" |
| `files/authorship.ts`, `files/publisher.ts` | Re-check a stored row against its recorded author, not against code | None expected |
| Home probe (`principalProbe`, `decodePrincipal` in `files/folders.ts`), also used by `files/backlinks.ts` and `tags/config.ts` | Code only | Read both settled facts and the code **at one block** |
| **Client** | | |
| Writer setup (`shell/writer-state.ts`) | Passes the account | Also pass the stored identity |

**"Who writes as this address here?" has four answers:** none, key, contract, or both. They are kept apart from "the
lookup failed" and "this Realm is not supported", and from a different question, "could this account write for the first
time, and as what?". The old call returned one id per address, so it cannot carry these answers, and an unknown must never
appear as a zero id. It is replaced by a new versioned call, not stretched.

**"None" is about authorship, not about the home.** Anyone may place files at any address, whether or not its owner uses
EFS (ruling T-5). So before Alice has ever written here:

| Request | Answer |
|---|---|
| Alice's home with Bob named as the author to show | Bob's files, as today |
| Alice's home with nobody named | The home exists and Alice has written nothing here yet. Not an error, and not a guess |
| An exact identity or object id | Exactly that, as today |
| Alice's address, where both identities exist | Refused: name one. Never chosen from her code |

Three more copies ask a different question:

| Copy | What it is for | Change |
|---|---|---|
| `CodePins`, `CodeScan` | Is this fixed, ordinary code? | Done: both refuse anything starting `0xef` on `main` since December 17 (`f897627`, issue 42) |
| `TypeRegistry` signature check | Did this key sign this old declaration? | Not changed here. See [below](#what-it-does-for-28) |
| `EfsNative` copies inside other people's contracts | – | Any deployed before this change stops working with the new ledger, because it uses the old entry point |

## Storage, and what it means for a Realm that already exists

The person's row has 96 of 256 bits in use. The proposal adds 64: how the identity was settled (8), the publication that
settled it (48) and "key shown" (8). That leaves 96 free. The "managed" mode and an epoch that the posting-key design
wants there would take about 56.

**This is a new storage layout, so for now it means a fresh local genesis.**

- The upgrade command refuses a layout change (`tools/efs-upgrade.mjs`, `LAYOUT_CHANGED`).
- A replacement index must report the new layout, and its decoder refuses every publication written under the old one
  (`src/index/IndexReplayDecoder.sol`). So it could not rebuild from the start of an existing Realm.
- **We do not promise that an index can be rebuilt across two layouts** until a second decoder (stage S4 of the design,
  today only a plan) is shown doing it. My earlier line, "a ledger upgrade and a new index generation", was not enough.
- If a Realm is ever upgraded this way, old rows must not be marked settled just because their nonce is above 0. The
  ledger that wrote them may not have had the constructor check, and the signed lane does not look at code today.

## The alternatives

| | A. Recognise known markers | B. The account declares it before retiring | C. Store the first identity seen | **Proposed** |
|---|---|---|---|---|
| How | Add `0xef0101` beside `0xef0100` | A call on each Realm while the key still works | A new address → identity record on first write | The write names it; the ledger keeps a settled fact in the existing row |
| Ordinary code adopted in place | **Missed** | Covered | Covered | Covered |
| Retired before ever writing on B | Covered for `0xef0101` | **Missed for good** | **Missed for good** | Covered: show the key and name it |
| A phone posts first | Covered for `0xef0101` | Covered if declared | Depends on what counts as seen | Covered |
| What becomes permanent | A list of byte prefixes | The declaration | One more record per author | The settled fact, and the named field in every direct write |

- **A is the smallest, and I think it is wrong.** It trusts a byte pattern to mean "this address had a key". An open
  change to EIP-7851 would let a factory create a contract account with that same marker and no key ever. It also does not
  cover ordinary code.
- **B and C** fail anyone who retires before using a given Realm, and nobody can know every future Realm. C also adds a
  storage slot for every author.
- **Refusing only the suspicious marker, with no named identity,** does not work either. It would lock out a contract
  account made with `0xef0101` and no key, and it gives the account no way to say which identity it means.

## Stopping the old key, with and without EIP-8151

EIP-8151 would make Ethereum's own signature check return nothing for a retired account.

- **Without it:** our check does the work. It is most of the signed lane's extra cost above.
- **With it:** the signature check fails first, with the same result. The second look at the account is then cheap,
  because the first already loaded it.
- **EIP-8151's exception:** an account may vouch for one old-key signature. EFS would still refuse it. The account can
  simply call the ledger itself.

## Two Realms: the limit people must know

**Retiring on A does not itself revoke otherwise-valid authority on B.** Until the person retires the key on B too, it can
still write for them there, unless B has them on managed keys. Device grants on B follow their own cancellation rules. If
the old key is ever broken, an attacker can write on B under the same identity, and an app that merges A and B by identity
would show both. Apps should show which Realm accepted a write, and when.

Could B ever act on what happened on A? Only under an explicit, named policy that says how B checks A's state, how final
that state must be and how fresh. A proof of an old state on A cannot show that nothing was revoked since. We build no
such bridge and require none. Copying a post to B (#29) carries who wrote it, never control over that person's identity on
B.

## What we cannot support yet

- **Changing or merging identities.** An account that settled as a contract on a Realm stays that author there.
- **Control on one Realm proved by a write on another.** See above.
- **A fork that gives a keyless account `0xef0100`, or lets one act while it has no code.** "No code or `0xef0100` means a
  key" is today's assumption and stays one. EIP-7819, which would break it, is declined for Hegotá. The open change that
  lets an account go back to no code (12831) does not break it as drafted: the code goes at the end of the transaction,
  and from then on only a key can act for the account.
- **Chains that derive addresses differently from Ethereum.** Each needs its own look before a Realm is put there.

## What it does for #29

**It gives #29** a steady identity to hang posting keys on, and one answer to "is the bare key still in force?".

**It does not choose between one shared number and a separate number per posting key.** The identity check never reads a
nonce. With a shared number, the field in the row stays the person's. With separate numbers, it becomes the wallet's own,
and the others and the retry lookup get keys of their own. The settled fact stays where it is in both. With separate
numbers, accepting the first grant would settle the row before any post, at the price of one new slot (about 22,100 or
110,000 gas, once) if nothing else in the row is written.

**Two kinds of old-key grant must not be confused:**

- *Not yet accepted when the key retires:* refused.
- *Already stored:* good while it is in scope, unexpired, not cancelled and in the current epoch. Retiring the key does
  not by itself raise the epoch. A person who wants every device cut off must do that as well, and the app should offer
  it.

**It leaves open** the form of key ids and grants, the numbering above, who may switch a person to managed and what proves
it, evidence for copied authorship, and how to re-check an old signature on chain once Ethereum refuses to.

**Tests #29 will need:** a phone posts first; the phone's vote is refused; revoke; rotate; a late post is refused and the
early one still verifies; Bob copies the post without any of Alice's bindings; going back to plain code does not get round
managed mode, for writing, granting, rotating or recovering.

## What it does for #28

With EIP-8151 active, a chain where a Type's declaring key has been retired behaves like this:

| Action there | Result |
|---|---|
| Read a Type that is already installed | Works |
| Install the Type for the first time, without an applicable vouch | Fails: the old signature no longer verifies |
| Register the same Type again, without an applicable vouch | **Also fails.** `TypeRegistry.registerDescribed` checks the signature before it looks for the existing row |

Under EIP-8151 the retired account may itself vouch for one exact old signature, in the same transaction. Then both work.
That exception is about Type declarations; a signed *write* by a retired key stays refused.

Read from the source, not run. Our release uses a public test key, so anyone could cause this. It is one more reason to
choose the lasting key with care. Whether a repeat registration should look for the existing row first belongs to #28.

## Where the fork stands

Read from the sources on December 17, 2026, from 11:13 AM Central. **The call settled the route: 7851 and 8151 are in
Hegotá, and 8298 is out.** The source is the call's published
[decisions](https://github.com/ethereum/forkcast/blob/6ca06853d9/public/artifacts/acde/2026-12-17_251/key_decisions.json),
checked against its
[transcript](https://github.com/ethereum/forkcast/blob/6ca06853d9/public/artifacts/acde/2026-12-17_251/transcript_corrected.vtt)
(All Core Devs, ACDE #251, December 17, 8:00 AM Central). The fork's own list,
[EIP-8081](https://github.com/ethereum/EIPs/blob/c4f09a4fa8/EIPS/eip-8081.md), was last changed on December 11 and does
not show it yet.

| Proposal | Status for Hegotá | What it does |
|---|---|---|
| [EIP-8141](https://github.com/ethereum/EIPs/blob/17e50434e1/EIPS/eip-8141.md) | Scheduled, as before | Frame transactions. Requires 7851 |
| [EIP-7851](https://github.com/ethereum/EIPs/blob/7620737a0a/EIPS/eip-7851.md) | **Scheduled** (was declined) | Retires the key and writes `0xef0101` |
| [EIP-8151](https://github.com/ethereum/EIPs/blob/328e598145/EIPS/eip-8151.md) | **Scheduled** (was considered) | Ethereum's signature check refuses retired accounts |
| [EIP-8298](https://github.com/ethereum/EIPs/blob/43032fdb1a/EIPS/eip-8298.md) | **Declined** (was considered) | An account adopts ordinary code in place |

All four texts are still drafts. The next test network is planned for December 21, and the developers hope to freeze the
specification at their next call, on December 29. A declined proposal can come back in a later fork.

**What this means here**

- **The rule does not depend on the outcome.**
- **Ordinary code adopted in place has no route in Hegotá.** We still cover it, for later forks. It is now a weaker reason
  to prefer this rule over alternative A.
- **Contract accounts that start as `0xef0101` with no key look likely.** The change that allows them
  ([12947](https://github.com/ethereum/EIPs/pull/12947)) is still open, but the developers' [decision
  log](https://hackmd.io/@matt/eisblume-decision-log) lists it. It is now the main reason against alternative A. Such an
  account is a contract to EFS, with one identity per Realm.
- **With 8151 scheduled, registering a Type will fail on any Hegotá chain where its declaring key has been retired, unless
  that account vouches for the signature** (#28).

**Still open, and worth watching**

| Change | Why it matters here |
|---|---|
| The account with no code may accept other kinds of key | The log wants a "codeless" default account that takes any supported signature and writes its scheme to state. The one open draft we found ([12803](https://github.com/ethereum/EIPs/pull/12803)) writes `0xef0101` when the key changes, so our check would refuse the old key. **If a final text changed the key and left the code empty, the old key would still pass our signed lane.** Recheck at the freeze |
| [12938](https://github.com/ethereum/EIPs/pull/12938): set or clear a plain delegation | None as drafted. It needs the old key's signature and stops for `0xef0101` |
| [12949](https://github.com/ethereum/EIPs/pull/12949): another way to vouch for an old-key signature | None. EFS refuses a retired key either way |
| [12831](https://github.com/ethereum/EIPs/pull/12831): go back to no code | It changes 8298, so it has no route in Hegotá |

The `tx.origin` table above was checked again: the EIP-8141 text has not changed since December 17, 2026, 05:11 UTC, and
12947 does not alter it. An account has no code while it is being created, so the ledger still refuses it.

## Decisions

**For James, through the PM.** Both have a recommended answer, and neither is permanent yet.

1. **One author per address on a Realm, by default.** The first identity an account uses there is its only one, and it
   stays through any later code. *Recommend yes.* Otherwise people lose their files when they do the safe thing.
2. **Protection is per chain, and the app says so clearly.** Retiring on A does not itself revoke otherwise-valid
   authority on B. *Recommend yes.* No Realm can see another chain without trusting someone.

**Settled between the PMs as working choices.** Every direct write names its identity. Anyone may show a public key, and
that alone decides nothing. Neither is a permanent sign-off.

## Answers to Codex's reviews

**First review** (of `7eddc3f9`)

| Point | Answer |
|---|---|
| A stranger must not choose the identity | **Agreed; my earlier rule was wrong.** Showing a key is now evidence only. The account's own first write decides. It costs no more |
| "On every Realm" is too strong | **Agreed.** The claim is now about Realms where the identity is settled, and a fresh Realm has its own table |
| Count authority given before a first post | **Agreed.** Accepting a grant settles the identity |
| No forced disclosure for a known author | **Agreed.** Only an unsettled account with other code ever needs to show a key |
| 64 bytes are not a checked key; "a different length" is not a proof | **Agreed.** The check and its price are stated. The prototype had the check from the start, but the note did not say so. The length argument is gone |
| A nonce is not proof of an author | **Agreed, and reproduced.** With only a nonce, the phone-first case fails. The fact is stored apart, with its basis, for 239 gas a write |
| Do not trust an older ledger's numbers | **Agreed.** Old rows are never marked settled from a nonce |
| Refuse `0xaa` before recording anything | **Agreed, and wider** for the pilot: every address up to `0xffff` |
| Per chain; what B would need to act on A | **Agreed,** and stated |
| A named identity on every direct write, from the caller's own intent | **Agreed.** Every place is listed. The full identity was measured first, and I recommend it over a tag |
| Leave #29 open | **Agreed.** The check reads no nonce, so either numbering fits |
| A new generation is not a migration | **Agreed.** Fresh local genesis, and no promise across layouts |
| Registering a Type again after its key retires | **Confirmed from the source.** Passed to #28 |

**Second review** (of `00f633d5`)

| Point | Answer |
|---|---|
| Keeping two histories is not the same as opening a second | **Agreed.** Opening a second is now refused on both lanes. Two that already exist stay apart |
| Define "settled" | The first use that was authorized by the account and admitted |
| "Not settled" is about authorship, not the home | **Agreed.** Four answers, a new versioned call, and the home stays readable |
| The low range is a pilot policy | **Agreed,** and only for the would-be author. `0xaa`, `0xffff` and `0x10000` were run |
| A key identity cannot catch the wrong Realm | **Agreed; I had that wrong.** The deployment is pinned in setup, intent and retry |
| "Registration fails" needs the vouch | **Corrected** |
| Wording of the per-chain decision | **Taken as written** |

## How it was checked

A throwaway prototype on `f897627`, not pushed: 19 case tests, all passing on Prague and on Amsterdam. A control that uses
only the nonce as evidence fails the phone-first case, as expected. Costs are whole transactions measured one at a time,
before and after, on both schedules; the signed lane's figure moves by up to about 40 gas between runs.

Account code was placed with a test tool, the phone-first row and the two existing histories were written into storage
directly, and the second Realm was a second ledger in the same test chain. So this tests how writes are attributed, **not
a real retirement**: no chain or local node with EIP-7851 was used. Grants, the gateway, the readers, the helper library,
our tools and the SDK were not prototyped.
