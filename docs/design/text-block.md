# A longer text for comments: `text-block/1` (proposal, not built)

Status: proposal for the release after the one being regenerated on 2026-12-11. Nothing here is built. The name
`text-block/1` is a working name. Four of its rules are product questions for James (section 4; questions 60 to 63
of `docs/QUESTIONS-FOR-JAMES.md`).

## 1. The conclusion

- A comment today is a `text/1` record tagged at a thread. `text/1` is a label: one line, at most 255 bytes. That
  is right for a label and too small for a comment.
- The proposal is a second text Type for longer text: any length the Realm's body limit allows (8,192 bytes
  today), more than one line, otherwise the same refusals as `text/1`. It is tagged at a thread exactly as a
  `text/1` is today.
- It is **purely additive**. Nothing in the kernel, the index or the validator knows a Type's name, and anyone can
  register a Type on a live Realm. So it can be added to a Realm that is already deployed, with no upgrade.
- Its grammar is permanent once the first lasting Realm registers it. Because a text is a leaf (nothing's id is
  built from it, unlike a word), a mistake is repaired by adding `text-block/2` beside it; the records written
  under the first rule stay as they are.

## 2. What the rule would be

A `text-block/1` record's body is the text's bytes, with no references. The rule (a contract of its own, like
`TextRule`) admits the body when all of these hold:

1. It is not empty. There is no length limit in the rule. The kernel's body limit is the only bound, and it is
   the Realm's (8,192 bytes at today's limits). A rule that held a number of its own would be a second limit with
   no reason behind it.
2. It is well-formed UTF-8 (the strict decoder `text/1` uses).
3. It holds no control character, **except the line breaks section 4.1 admits**.
4. It holds none of the invisible and format characters `text/1` refuses (`TopicTables.REFUSED_TEXT`: the soft
   hyphen, zero-width space, word joiner, byte-order mark, the line and paragraph separators U+2028 and U+2029,
   noncharacters, U+FFFC and U+FFFD), **with the change section 4.2 decides for the direction characters**.
5. Joiners and variation selectors stay admitted, as in `text/1`: an emoji sequence is text.

What the rule does not check, on purpose: leading or trailing spaces, runs of blank lines, the text's language,
whether it is NFC (section 4.3), any markup (section 4.4). Each is a matter of display, and a reader can tidy
display without a rule on chain.

Facts that follow from how records work, and are the same for `text/1` comments today:

- A record is its bytes. Two people who post the same text share one record; what makes it *their* comment is
  their own tag at the thread. The comment's author and time are the tag's, not the record's.
- A comment cannot be edited. Its author can release their tag (the comment leaves the thread in their name) and
  tag a new text. The old record stays on chain.
- A contract can read the text: one call for the header, then the bytes (about 2,100 gas for each 32 bytes on a
  first read). The library gets a read with a byte bound, as `EfsProperties` has for `text/1`.

## 3. What it costs

Measured on prague on 2026-12-11: one publication of one record, as a whole transaction from a cold Realm, by an
author who has published before. The tag at the thread is extra and the same in every row (about 393,000 gas for
the first tag at a thread, 313,000 for a later author).

| Bytes | `text/1` today | `text-block/1`, ASCII | `text-block/1`, Cyrillic |
|---|---|---|---|
| 100 | 641,029 (Cyrillic 686,939) | about 641,000 | about 687,000 |
| 252 | 759,301 (Cyrillic 874,582) | about 759,000 | about 875,000 |
| 500 | cannot | about 952,000 | about 1,181,000 |
| 2,000 | cannot | about 2,119,000 | about 3,031,000 |
| 8,000 | cannot | about 6,800,000 | about 10,400,000 |

- The `text-block/1` columns above 252 bytes are `text/1`'s measured line carried on (778 gas a byte for ASCII,
  1,234 for two-byte letters). They are not a measurement of a built Type. A `files-bytes/1` record, which stores
  bytes the same way, measured 922,364 at 500 bytes, 2,012,701 at 2,000 and 6,604,540 at 8,000.
- About 710 of each byte's gas is storage: one fresh slot for every 32 bytes. The rest is calldata and the rule's
  scan. A letter outside ASCII costs about 900 gas more, for one look-up in the refused table.
- On the amsterdam schedule storage costs about five times as much (the gas model's per-word constant is 110,649
  against 22,729; no long text was measured there). 2,000 bytes is then about 8 million gas, and one transaction
  holds about 4,000 bytes of ASCII, less than the body limit. The SDK refuses a text that would not fit one
  transaction, as it does for a file chunk.

## 4. The four questions

Each has a recommendation. All four are permanent for this Type name once a lasting Realm registers it.

### 4.1 Which line breaks

`text/1` refuses every control character, so it has no line break. A longer text needs one.

- **Recommend: admit the line feed (U+000A) and the tab (U+0009); refuse the carriage return (U+000D) and every
  other control.**
- Why the line feed: it is the line break of every system but one.
- Why not the carriage return: Windows ends a line with two characters (carriage return, line feed). If both forms
  were admitted, the same comment typed on two computers would be two different records. The app turns the pair
  into a line feed before sending; the chain refuses the leftover. A lone carriage return is also a known trick:
  on a terminal or in a log it moves the cursor back to the start of the line, so the text after it overwrites
  the text before it.
- Why the tab: nobody has named a harm, and a comment that quotes code or a table may hold one. A reader chooses
  how wide to draw it.
- An example to picture: someone pastes three lines from a Windows editor. The app sends them with line feeds.
  A script that sends the raw paste is refused with a named code, and its author fixes one line of code.

### 4.2 The direction characters

Arabic and Hebrew are written right to left. Unicode has invisible characters that steer direction, in three
groups:

- three **marks** (U+200E, U+200F, U+061C): each behaves like one invisible letter of a known direction, and
  nudges the punctuation beside it to the correct side;
- the **embeddings and overrides** (U+202A to U+202E): they can force letters to display in the reverse of the
  order they are stored in;
- the **isolates** (U+2066 to U+2069): they wrap a stretch of text so that it is laid out on its own.

`text/1` refuses all three groups: in a one-line label none is needed, and the overrides are the classic way to
make a name read as something else.

- **Recommend: admit the three marks; keep refusing the embeddings, the overrides and the isolates.**
- Why the marks: Hebrew and Arabic keyboard layouts have keys for them, and they are what a writer uses to fix a line that mixes
  two directions. A mark cannot hide text or reverse letters.
- Why not the overrides: with one, the stored text `evil.exe` can be drawn as `exe.live`. What a person approves
  on screen is then not what the chain holds.
- Why not the isolates, for now: they are the modern, safer tool, but they come in pairs, so admitting them means
  the rule must check that every one is closed on its own line. That is a rule with moving parts, and a reader
  gets most of the benefit without them by setting each paragraph's direction from its first letter (browsers do
  this). They can be admitted later by a `text-block/2` if real comments need them.
- An example to picture: the comment "I agree with أحمد (the author)." A reader that picks direction from the
  first letter shows it correctly. In the reverse case, an Arabic sentence that ends with an English product name
  and a full stop, the full stop can land on the wrong side unless the writer adds one mark.
- What I do not know: I have not tested real Arabic or Hebrew comments in the client. Someone who writes one of
  them daily should try the result before this is frozen.

### 4.3 NFC or not

The same visible letter can be stored in more than one way: `é` as one character, or as `e` followed by an accent.
NFC is Unicode's rule for choosing one. Words must be NFC (a word is a key: `/café` must be one place). `text/1`
does not require it.

- **Recommend: do not require NFC on chain. The SDK converts text to NFC before sending.**
- Why: a text is not a key. Nobody finds a comment by its exact bytes, and a search folds both forms anyway.
- The cost of requiring it: the check is cheap for most text and very dear for a text built to be dear. The word
  rule's check is bounded at about 10,000 gas a byte in the gas model; over 2,000 bytes that is 20 million gas,
  more than one transaction can hold. A length limit would be needed only to make the check affordable.
- An example to picture: a note pasted from a Mac file name holds `e` plus an accent. Through the app it is
  stored as `é`. Sent raw by a script it is stored as typed, and both look the same on screen.

### 4.4 Plain text or marked up

The chain cannot check markup in any useful way. The question is what the Type *means*: are these bytes plain
text, or a format such as Markdown that a reader must interpret?

- **Recommend: plain text. A marked-up format, if wanted, gets its own Type name later.**
- Why: with one meaning per Type, a reader never has to guess. In plain text `2*3*4 = 24` shows as typed; read as
  Markdown the asterisks vanish and the 3 turns italic.
- Markup also carries links and images. A link whose words say one address and whose target is another, or an
  image fetched from someone's server each time a comment is shown, are safety matters a client would need rules
  for. Plain text has neither: a reader may turn a web address it sees into a link and show it in full.
- An example to picture: a comment with a web address shows the address itself, clickable. Nobody can post a
  link that reads "official site" and goes elsewhere.

## 5. What would change, and where

| Part | Change |
|---|---|
| Rule | One new contract. `TopicProfile.textRefusal` gets the second grammar as a sibling function; `TextRule` and `text/1` do not change, so no existing Type id moves. |
| Type | One new descriptor (name, description, no references, body logged). The Realm's Types go from 13 to 14 in the deployment file and the release. |
| A live Realm | The rule is deployed through the public factory and the Type registered with `registerDescribed`, which anyone may call. No activation, no new index generation, no change to the validator: a tag may already point at a record of any Type. |
| Library | `EfsTopics.Types` gets a fourth member, a builder for "publish a text block and tag it", and a bounded read. A contract can post and read a comment. |
| Gas model | One new publish row, a per-byte term and a per-letter-outside-ASCII term for the scan, and a check on the amsterdam schedule of the largest text one transaction holds. |
| SDK, client | The Type in the vendored list, the planner's row, the same validation off chain, an input of more than one line. |

Size: about 9 agent hours on contracts (rule, Type, plan, schemas, fixtures, library, tests and vectors 5; gas 2;
docs and review 2), then the integration owner's read, the SDK and the client.

## 6. What this note does not decide

- The Type's name.
- Replies to a comment, and any thread structure beyond "a text tagged at a thread".
- Moderation, and what a reader hides.
- Whether labels and comments should ever share a Type. They should not: a label must stay one line.
