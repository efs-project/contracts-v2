# A Markdown comment (design note, nothing built)

Status: a note for a design to be done later, on the founder's direction (2026-12-10): "Short text only comments
sound good for a demo. Easy to manage. Full, markdown comments can come later when we have time to design it
well." Nothing here is built and nothing here is decided. It sets out the two ways the chain can carry a Markdown
comment, what each costs, and the three questions that are the founder's.

## 1. The conclusion

- A comment today is a `text/1` record tagged at a thread: one line, at most 255 bytes, kept as written. That
  stays, as the short form.
- A full comment is Markdown: several lines, headings, lists, links, code. The chain can carry it in two ways:
  **(A) a new text Type** for Markdown, or **(B) a small file** whose media type says `text/markdown`.
- **Recommendation: (B), the file.** It needs no new permanent rule on chain, a comment keeps its identity when it
  is edited, and it has no length limit. It costs about 0.77 million gas more per comment than (A) on today's
  fee schedule.
- Both can be added to a Realm that is already deployed. Neither needs a change to the kernel, the index or the
  validator. So nothing about this has to be settled before a freeze.

## 2. The two ways

**(A) A Markdown text Type** (working name `text-markdown/1`). A record whose body is the Markdown bytes, tagged
at the thread exactly as a `text/1` is. A rule contract checks the bytes: well-formed UTF-8, and every code point
an RFC 9839 Unicode Assignable, with the line breaks admitted. The chain cannot check that the bytes are good
Markdown; the Type's name is what tells a reader how to draw them.

**(B) A Markdown file.** A file like any other: its bytes in `files-bytes/1`, a content descriptor whose media
type is `text/markdown; charset=utf-8; variant=CommonMark` (RFC 7763 defines the type and the `variant`
parameter), a first revision, and the author's head on it. The tag at the thread points at the file. Nothing new
is deployed: every part exists today, and a tag may already point at a file.

| | (A) a text Type | (B) a file |
|---|---|---|
| New on chain | one rule contract and one Type, permanent once a lasting Realm registers it | nothing |
| What the chain checks | UTF-8 and the character rule | nothing about the bytes (a file's bytes are opaque) |
| Longest comment | the body limit of one record, 8,192 bytes today | none: chunks, or the bytes kept on Swarm, IPFS or Arweave with only the descriptor on chain |
| An edit | a new record and a new tag; the old tag is released. The comment's id changes, so a reply or a reaction that pointed at it points at the old text | a new revision of the same file. The id stays, replies and reactions stay attached, and the history is kept |
| Two people post the same text | one record, two tags | two files |
| A contract reads it | one header read, then the bytes | the file's head, its revision, the content descriptor, then the bytes: several more reads |
| The web gateway | not served | served as a document with its media type, at a link |
| What tells a reader "this is Markdown" | the Type | the media type |

## 3. What it costs

Sums of the gas model's planning constants (`gas/model.json`, `efs-gas-model/4`), for one comment by an author who
is not the first at the thread, in one transaction. They are not measurements of a built recipe: no Markdown
comment has been built. A whole first transaction costs somewhat more than the sum (a cold account, a first use).

| Bytes | (A) prague | (B) prague | (A) amsterdam | (B) amsterdam |
|---|---|---|---|---|
| 100 | 0.84 M | 1.61 M | 2.9 M | 5.5 M |
| 500 | 1.12 M | 1.89 M | 4.2 M | 6.9 M |
| 2,000 | 2.20 M | 2.98 M | 9.4 M | 12.1 M |
| 8,000 | 6.53 M | 7.30 M | 30.2 M | 32.8 M |

- The file costs a fixed amount more whatever the length: about 774,000 gas on the prague schedule, 801,000 on
  shanghai and 2.6 million on amsterdam. That is the price of the file's own identity: creating it, its content
  descriptor, its first revision and the head.
- The text costs the same on both: about 710 gas a byte on prague, one fresh storage slot for every 32 bytes.
  On the amsterdam schedule a slot costs about five times as much, so a long comment is dear either way, and an
  8,000-byte comment does not fit one transaction on either route.
- An edit of a file comment costs about what the comment did, less the tag (about 1.37 M at 500 bytes on prague).
- A long comment kept on Swarm, IPFS or Arweave costs the fixed part only, about 1.6 M on prague at any length.
  Whether the text is still there in ten years then depends on that network, not on the chain.
- A `text/1` comment of 100 bytes, measured: 641,029 gas for the record, and about 313,000 for the tag.

## 4. What the chain cannot do for Markdown, on either route

These are the reader's, and they are the part that needs design time:

- **Raw HTML.** Markdown allows HTML inside it. A reader that draws it as written runs whatever a stranger
  wrote. A reader of comments draws Markdown with HTML off, or cleans it.
- **Pictures and links that leave EFS.** A picture fetched from someone's server each time a comment is shown
  tells that server who read it. A link can read "official site" and go elsewhere. The reader decides: for
  example pictures only from EFS links, and every link shown with its real address.
- **Which Markdown.** The dialects differ (tables, strike-through, task lists). The comment must say which one it
  is written in, or two readers draw it differently.
- **Direction and hidden characters**, as for any stored text: the reader isolates each comment and balances its
  direction controls for display (`docs/LIMITS.md` B2).

None of these is a reason to refuse bytes on chain: they are about drawing. The chain's part is to store the
comment as written and say truthfully what kind of thing it is.

## 5. The questions

1. **A Type or a file?** *Recommend the file (B).* An edited comment that keeps its replies, no length limit and
   nothing permanent added now are worth about 0.77 M gas a comment. The Type (A) is the choice if comments are
   to be as cheap as they can be and an edit may be a new comment.
2. **Which Markdown?** *Recommend CommonMark,* named in the media type (`variant=CommonMark`). It has a written
   specification with a version, which the other dialects build on. A reader may draw more (tables) where the
   text asks for it.
3. **If a Type is chosen: which characters?** *Recommend RFC 9839 Unicode Assignables whole:* tab and the line
   breaks admitted, nothing else refused. It is the rule of `text/1` without the "one line" ruling, and a
   standard to point to. The chain would not require a normal form: a comment is shown, never looked up by.

## 6. What this note does not decide

- **Where a thread lives.** Today a tag's place must be a topic or a home (`FilesFinalValidator` code 9), so the
  thread of a file is a path such as `talk/<the file's id as a hex word>`: one word record and one path record,
  once per thread, about 0.45M gas on prague from the model's constants, paid by the first poster. This stays
  (the integration owner, 2026-12-11). If cheaper threads come to matter, the route on record is a path Type
  whose last element is the thing's id in place of a word: it saves the word record (about 0.24M), keeps
  namespaces (`talk/` beside `reviews/`), and needs a new Type and a validator generation (about 6 agent hours
  before a freeze). Letting the validator admit any created thing as a tag's place would save the whole 0.45M and
  lose the namespace (one bag per file); it is not the recommended route. On the list for the founder's
  walkthrough.
- Replies and thread structure beyond "something tagged at a thread".
- Moderation, and what a reader hides.
- How a thread's reader lists short comments and Markdown comments together (it can: a tag's target says what it
  points at).
- Any limit on a comment's length in the app.

## 7. Size, when it is wanted

- (B): no chain code. A library builder "post a Markdown comment" and a bounded read "the text of a file
  comment" so that a contract can do both, their tests, and measured gas rows: about 5 agent hours on contracts.
  Then the SDK's recipe and the client's editor and renderer, which is where most of the work is.
- (A): the rule, the Type, the plan, the fixtures, the library, tests, vectors and gas: about 9 agent hours on
  contracts, then the same SDK and client work.
