# Keys and accounts: a starting paper

**Status: draft for the joint design, December 17, 2026. Nothing here is built or decided.** It starts from the July
[key design](https://github.com/efs-project/planning/blob/5969f0b/Designs/efsv2/kel.md) ("July" below), the
[posting-key note](https://github.com/efs-project/planning/blob/5969f0b/Designs/efsv2/posting-keys-and-copied-authorship.md)
("Posting", issue 29) and the
[note on retired keys](https://github.com/efs-project/contracts-v2/blob/eed5a662/docs/design/identity-after-key-retirement.md)
("PR 41", issue 33).

## The short version

**Your address is your name. Keys act for it, and keys can change.** A lost or stolen key can be replaced only if you
named a **backup** before it happened. That one step decides almost every case below.

| James's questions | Proposed answer |
|---|---|
| Can a retired key be un-retired? | Only by the backup. Never by the key itself |
| Is it "stolen" or "I moved my wallet"? | Both happen, and EFS must tell them apart. After a move, the address is still yours. After a theft, the thief may be the one calling from it |
| What if it is a mistake, or a malicious script? | The backup undoes it. A phone key or an app's key can never retire the wallet key. A script that gets your wallet to sign can |
| Can a thief un-retire it? | Not without the backup |

## How it would work

Three kinds of key: the **wallet key** you start with, **phone keys** that may post for you within limits, and the
**backup**, kept elsewhere and almost never used. Besides adding a phone, four signed statements change who may act. They
are ordinary EFS data that anyone can copy to any chain.

| Statement | Who can sign it |
|---|---|
| "This is my backup" | The wallet key, once. After that, only the backup can change it |
| "Stop this key", because I **moved** or because it was **stolen** | The key itself, or the backup |
| "This key now acts for me" | The backup |
| "Cancel this phone" | The wallet key, the backup, or the phone itself |

1. **The backup outranks the wallet key.**
2. **A key that says "stop trusting me" is believed.** Either the owner said it, or somebody else has the key. Both are
   reasons to stop.
3. **Each chain acts on what has reached it, from that moment on.** It refuses new writes. It never rewrites old ones.
4. **Each statement names the one before it,** so a chain can check their order without asking another chain.
5. **A phone gets its permission chain by chain. A stop can travel everywhere.**

**One person, two histories.** On one chain an address is one account, so the app shows everything it wrote as one person,
even where two histories exist underneath. Each write still goes to exactly one of them. Across chains this holds for
ordinary wallets only. A contract account's address can belong to somebody else on another chain, so the app must not join
those by itself.

## The cases

| Case | Who may do it | Who may undo it | What a reader sees | What each chain can enforce by itself | Existing answer |
|---|---|---|---|---|---|
| **New wallet key** | The backup | The backup, with a newer statement | The same name and history | Accepts the new key and refuses the old one, once told | July §6, with a different signer. A new key writing under the old address is **new** |
| **Phone key added** | The wallet key, once per chain | The wallet key, the backup or the phone. It also expires | Posts by the person, "from a phone key" | The limits, the expiry and who granted it | Posting P2 to P6 |
| **Phone lost** | The wallet key or the backup cancels it | Nobody. Add the phone again as a new key | Earlier posts stay the person's | Refuses the phone from then on | Posting P5. A cancellation that travels is **new** |
| **Key stolen, backup named** | Either key stops it. The backup names a new key | The backup | One name. Posts since the theft can be marked "disputed" | Refuses the old key and calls from the address. Accepts the new key | July §10 and §17 |
| **Key stolen, no backup** | The owner or the thief can stop it, for good | Nobody | The history, then "this key was stopped" | Once stopped, refuses everyone, the thief included | None possible |
| **Retired by mistake** | – | The backup. Without one, nobody | "Stopped", then normal again | Refuses until the undo arrives there | **New.** July never lets a removed key return |
| **Retired by a thief** | – | The backup names a new key. Without one, nobody | As above | The same, and the thief has lost the key too. If they used Ethereum's own switch, the backup must say "stolen", so that calls from the address stop as well | July §10 |
| **Ethereum retires the key** | The account's owner, in their wallet, on each chain | Nobody, as the proposal is drafted | No change: the same name and history | On that chain, old signatures stop and calls from the address still count. Other chains do not notice | PR 41 |
| **A retirement copied to another chain** | Anyone can carry it | Anyone can carry the backup's undo | There: "stopped on this date". Elsewhere: a warning | Refuses new writes from its arrival. Cannot judge earlier ones | **New.** July has a similar advisory mark |
| **A copied post by a retired key** | Anyone | Not needed: it gives no power | "Signed by this key, which is now retired." If the app can check the first chain: "accepted there before the retirement" | That the signature is real. Not when it was made | Posting P7 and P8 |

**Marking later uploads invalid.** Once a retirement reaches a chain, that chain refuses later uploads, so there are none
to mark. On a chain it has *not* reached, the app can say: "This key was retired on chain A on December 17. This chain has
not been told." That is a warning, not proof: two chains share no exact order of events. The app should offer a button to tell
the chains that are missing it.

**Two traps**

- *A stop can lock you out.* Once anyone carries it to a chain, you cannot write there until your new key arrives too. So
  a planned move should name the new key in the same step, and it must be a kind of key that chain can check.
- *Tell EFS first, then switch.* Once Ethereum has retired a key on a chain, that chain's signature check is due to refuse
  it, even for "this is my backup". The statement must arrive first, or we need another way to check it.

## What nobody can solve

- **A thief who acts first with your only key.** They can name their own backup, and no chain can tell the two of you
  apart. A waiting period only helps you notice.
- **A chain that has not been told.** The old key works there until someone carries the stop. If a thief names a backup
  there first, that chain keeps it. An app that sees both statements can only show a dispute.
- **When something was signed.** A signature has no trustworthy date. Only a chain's acceptance does.
- **A lost key with no backup,** or a thief who has your backup.
- **The money.** EFS can give you back your name, not what was in the wallet.

## Choices for James

1. **Should the app ask everyone to name a backup at first use?** *Recommend yes, once, and it can be skipped.* Skipping
   says plainly: "If you lose this key, or someone takes it, nobody can give you this name back." You ruled in July that a
   synced passkey is the usual way back; the design adds one separate offline key, so that no single company holds it.
2. **With no backup, is "stop this key" final?** *Recommend yes, with a clear warning first.* Letting the same key undo
   it for a week would rescue an honest mistake, but a thief could undo your stop too, and it is your only defense left.
3. **After a theft, can your name live on without your old wallet?** *Recommend yes.* Alice keeps her name in EFS through
   her backup, while the thief may still hold the wallet and its money at that same address. The app must then warn:
   "This wallet was reported stolen. Do not send money to it."

## What must exist before any lasting deployment

People's names and signatures will depend on these, so they are very costly to change later:

- the exact form of the four statements, what each signature covers, and which key outranks which;
- **one** check of "may this key act for this name, here, now?" on every way of writing, calls from the address included;
- every write naming the person it is for (designed in PR 41), in a form that also lets a new key name an old address;
- every publication recording which key acted, and under what permission;
- numbering that lets a phone and a wallet post at the same time;
- a way to name a backup. Anyone who starts before it exists is unprotected until they do.

**Can come later,** if the forms above leave room: several people as a backup, passkeys on chains that cannot check them
cheaply, keys safe from quantum computers, marking disputed posts, and proofs between chains. None of this paper is needed
for today's test deployments or the video work.

## For Codex

Three deliberate differences from July. Please attack them first.

1. **No home chain.** July's one chain per person settles conflicts. James reopened it on August 12 and accepted
   protection chain by chain on December 17. The price: conflicts between chains are shown, not settled.
2. **One named backup, not July's full set of committed next keys.** Smaller, but one stolen backup key takes the name.
   Can it safely grow into the full form, or must we start there?
3. **A backup may bring back the same key after a mistake.**

Also open: is the backup public, or hidden until used? Does a new wallet key cancel all phones (I would)? How does a
contract account, with no key to sign with, name a backup that other chains can check?
