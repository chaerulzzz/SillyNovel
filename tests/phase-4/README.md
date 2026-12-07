# Phase 4 tests

Pure Node, zero model cost — no browser, no container, no SillyTavern. Uses
Node's built-in runner (`.nvmrc` pins Node 24); nothing to install.

```bash
node --test tests/phase-4/*.test.js
```

Passing the directory itself (`node --test tests/phase-4/`) fails with
`MODULE_NOT_FOUND` on Node 24 — use the glob.

A `MODULE_TYPELESS_PACKAGE_JSON` warning on stderr is harmless: it comes from a
`package.json` with no `"type"` above the repository (in the home directory),
and Node re-parses the extension's ES modules correctly.

## Checkpoint 8 verification

Run the Node suite on Node 24 at zero model cost.

```bash
node --test tests/phase-4/*.test.js
```

The Inspector tests cover per-block counts, capped entries, grouped lore
reasons, hidden relationships, protected refusals, model fallbacks, and
manuscript spans for anchored actions. Four Phase 7 cases remain skipped.

Reload the extension in an authenticated SillyTavern tab. With the workspace
closed, paste `inspector.console.js` into DevTools. The harness drives Refresh,
Continue, and Rewrite through the workspace. It compares the Inspector's
message sample with the messages received by the stubbed `generateRaw`,
then checks a protected refusal, native disclosure state, visibility
invalidation while collapsed, and the clipboard and DOM privacy boundaries.
It also checks that Insert keeps the sent prompt with a stale banner naming
the chapter, and that typing then undoing clears the banner.
The fixture uses stubbed storage and generation at zero model cost.

Re-run `worldinfo.console.js`, `prompt-integration.console.js`, and the
unchanged Phase 3 harnesses. A browser reload picks up this extension update.
`worldinfo.console.js` runs as committed; no line needs patching by hand.

## Checkpoint 7 verification

On Node 24, run `node --test tests/phase-4/*.test.js`. The World Info
fixtures F1–F7 now cover activation. Four Phase 7 cases remain skipped.
The new tests also exercise empty keys, regex exclusion, cross-chapter
secondary logic, hashing, attachment limits, and lore framing.

In an authenticated SillyTavern tab, reload the extension, keep the
workspace closed, and paste `worldinfo.console.js` into DevTools. It
stubs tokenization, generation and SillyNovel storage. The default
sequence simulates an independent author edit and read failures. It
checks measured prompt invalidation, re-asking for consent, warning
persistence, and the native World Info selection control.

For the actual two-tab check, prepare a disposable World Info book named
`SillyNovel-Checkpoint-7` in SillyTavern's editor. Give an enabled entry
the plain key `campanileseven` and the content `SN-C7-LIVE-ORIGINAL`.
Reload the first tab so the native name list contains the book. Open the
entry for editing in a second authenticated tab. Run the harness in the
first tab. At its explicit prompt, change and save the entry in the
second tab, then use the first tab's test button. Expect a changed-source
note and zero additional generation requests. The harness leaves the
disposable lorebook for the author to restore or remove.

Re-run `prompt-integration.console.js` and the unchanged Phase 3 harnesses
under their usual zero-cost setup. Reload the browser to pick up this
extension-only checkpoint.

## Checkpoint 6 verification

Run the checkpoint suites on Node 24 at zero model cost.

```bash
node --test --test-name-pattern='(^| )([A-EG][0-9]+) |Phase 4 framing' tests/phase-4/retrieval.test.js
node --test tests/phase-4/{bible-model,bible-store,fixtures,prompt,retrieval-read}.test.js
```

At checkpoint 6, the full suite still had six pending World Info failures
(F1–F6) and four intentional Phase 7 skips.

In an authenticated SillyTavern tab, reload the extension and leave the
workspace closed. Paste `prompt-integration.console.js` into DevTools.
It uses a fake project with stubbed storage, tokenization and model calls.
It covers unsaved visibility changes, Inspector text, note reset and Copy
invalidation, order changes, a held previous-chapter read, a changed saved
revision, its failure and retry, an aborted chapter navigation dismissing an
open preflight, an unchanged send, corrupt data, and the summary notice.
`prompt.test.js` also checks whole-chapter Rewrite/Expand selection versus
budget trimming, byte-identical empty-Bible Continue, and tokenizer-call
caching in Node.

For the real cross-tab storage check, open the same disposable project in
two authenticated tabs. Use a chapter with fewer than 1,500 words and an
eligible Bible entry. In the first tab, use a tokenizer stub to trigger
preflight and a generation stub to count requests. While preflight is open,
save a change to the immediately previous chapter in the second tab. Return
to the first tab and confirm. Expect a previous-chapter change message and
zero requests. Run the unchanged [Phase 3 harnesses](../phase-3/README.md) in
disposable workspace data as described there.

## Checkpoint 5 verification

```bash
node --test --test-name-pattern='(^| )([A-E][0-9]+) ' tests/phase-4/retrieval.test.js
node --test tests/phase-4/fixtures.test.js tests/phase-4/bible-model.test.js tests/phase-4/bible-store.test.js tests/phase-4/retrieval-read.test.js
```

The focused retrieval run has 33 cases. The second command runs 57 existing
regressions and eight read-path tests with stubbed requests. The full suite
also runs the budgeting and lore cases and exits 1 while those are pending.

## Checkpoint 1 baseline

| Suite | What it proves | At checkpoint 1 |
|---|---|---|
| `fixtures.test.js` — sanity | The corpus is what the feature suite assumes it is (below). It also holds the **stub's error contract**: `retrieval.js` imports with no SillyTavern globals, exports a typed `NotImplementedError`, both entry points throw it (one test each — see "Retiring the stub tests" below), and the tunable defaults live in one frozen object. | **21 pass, exit 0** |
| `retrieval.test.js` — features | 41 tests asserting the **eventual behaviour** of `selectContext` and `fitContext` (`ARCHITECTURE.md` §4, §5.2, §6 — plan revision 4). No test asserts "not implemented", so none can turn green without real code. | **41 fail, 4 skipped, exit 1 — on purpose** |

The sanity suite checks:
- chapter lengths of 300–800 words;
- UUIDv4 ids;
- that every reference resolves, except the two deliberate ones labelled in
  `facts.json`;
- entry types and the R5 caps;
- that every visibility case exists;
- that the intended passages are really in the text: chapter 6's pronoun-only
  stretch, chapter 9 shorter than the window, `Mara's`, lowercase `rose`,
  Mara/Marah, Tom/Tomas, and Élodie in both NFC and NFD.

## `bible-store.test.js` — the Bible store on a throwaway filesystem

Checkpoint 2. It calls `plugin/lib/store.js` directly on a fresh temporary
directory per test, with no container and no deployed data. It covers:
- a symlink at `bible.json`;
- a symlinked project directory, and a symlinked `projects/` (a blocker);
- seven corrupt stored files — each an explicit error on read and on write,
  with the file never overwritten;
- the 1 MiB cap on the final document, including preserved unknown fields.

It proves the code's rejection behaviour. It does not replace testing the
container mount's documented attribute caching, which stays a manual,
destructive procedure. Must pass: **exit 0**.

## The Story Bible editor — checkpoint 3

- **`bible-model.test.js`** tests the editor's form state in pure Node. It
  covers the local-until-named rule, a cleared name stopping saves, id
  reconciliation through the submitted snapshot (delete during save above all),
  relationships and nicknames. Must pass: **exit 0**.
- **`bible-editor.console.js`** is a browser-console harness against the real
  routes, at zero model cost. It holds real saves open to create the
  delete-during-save and close-during-save races, forces a second writer for the
  exactly-one-412 case, and stubs a corrupt file. It waits for pending saves and
  empties the Bible in `finally`, even after a failure.

  **It refuses to run except in a fresh project titled `Bible-Check…` with an
  empty Bible.** Run it like this:
  1. Note the last-opened project in `extension_settings.sillynovel`.
  2. Create a `Bible-Check <date>` project with one chapter, make it the
     last-opened project, and reload the page.
  3. Open the panel and paste the harness.
  4. **Whatever happens**, restore the noted project and reload. The project
     stays behind until Phase 5 adds a delete route.

## Auditing the expected failures

```bash
node --test --test-reporter=./tests/phase-4/reporters/stub-audit.mjs tests/phase-4/retrieval.test.js
```

`reporters/stub-audit.mjs` sorts every failing test into **expected** (the
typed `NotImplementedError`) and **unexpected** (anything else: an import error,
a malformed fixture, an ordinary assertion failure). An error that merely calls
itself `NotImplementedError` without the stub's message or code is unexpected.

The reporter identifies failures caused by typed stubs. After checkpoint 4
implements part of `selectContext()`, cases for later checkpoints can also
reach ordinary assertions. Use the focused checkpoint command above to
verify checkpoint 5. The reporter does not change Node's exit status.

## Retiring the stub tests

Checkpoint 4 retired the `selectContext` stub sanity test. Checkpoint 6
retired the remaining `fitContext` stub sanity test.

The import without globals, typed class and frozen defaults tests stay.

## The fixture corpus — `fixtures/`

*Greywater*: ten chapters of an original story, with point of view alternating
between Mara and Tomas, plus `project.json`, `bible.json` (R5 shape: 16 entries,
every type, pins, relationships and the secrecy fields), `lorebook.json` (in
SillyTavern's World Info entry format) and `facts.json` (the hand-labelled fact
table). `fixtures/load.js` loads them and supplies the fake tokenizer: one token
per whitespace word, so budget cases are exact.

| Case | Where |
|---|---|
| Alias, possessive (`Mara's`), shared alias (`the Captain`: Mara and Captain Voss) | ch01, ch03, ch05 |
| Similar names (Mara / Marah), a name inside a word (Tom / Tomas) | ch02, ch03 |
| Case (the character Rose versus "a rose") | ch03, ch04 |
| Accents (Élodie, NFC in ch02, ch07; NFD in ch05) | ch02, ch05, ch07 |
| Pronoun-only stretch — 505 words after the last name | ch06 |
| Short chapter (306 words) whose window reaches into ch08 | ch09 |
| The secret: "Mara: true identity", a `rule` entry revealed after ch08 (F02) | ch08, ch09 |
| Author-only faction (Pale Hand, F03) | ch05, ch10 |
| A fact established early that matters late (the bell tower, F04) | ch01, ch10 |
| A missing reveal chapter (Flood Oath, F05) | ch10 |
| A one-hop relationship and an unfollowed second hop (F06) | Bible |
| A dangling relationship (F12) | Bible |
| **Phase 7 only**: a key changing hands, injury and recovery, a death, a retcon (F08–F11) | ch04–ch10 |

The Phase 7 cases stay in the corpus. Their tests are skipped with a reason and
not counted: a flat Bible plus a one-way reveal gate cannot decide which facts
have been superseded.

## The feature tests — 47

| Group | Tests | Covers |
|---|---|---|
| A. Matching | 7 | exact name, alias + shared flag, both apostrophes, case, Mara/Marah, Tom/Tomas, NFC↔NFD |
| B. Visibility | 7 | author-only even when pinned, reveal chapter, missing reveal chapter, hidden relationship dropped whole, cast visibility, revealed `rule` outside cast, hidden aliases excluded from shared counts |
| C. Active cast | 8 | pronoun-only passage, limit and nearest first, ties by name then id, outside the window, characters only, deterministic and order-independent, dangling relationship, pinned cast slot |
| D. Window | 7 | selection anchor, short chapter reach-back, full window and empty Bible, Unicode cutoffs, target visibility and distance across chapters, missing versus loaded empty |
| E. Relationships | 4 | one hop into `related`, dangling and self targets skipped, no second hop, a pinned-and-named entry still expands while an unnamed pin does not |
| F. World Info | 7 | primary key, AND ANY, AND ALL, NOT ANY, NOT ALL, constant (first), disabled |
| G. Budgeting | 7 | the documented small context (4,096 / 1,920 / 256, framing counted from `ACTIONS`), protected refusal naming every entry, the optional cap, whole-or-nothing, tier order, empty Bible → Phase 3 path for Continue only, empty-Bible Rewrite stays Phase 4 with prose around the selection |

The tests set their own window, cast limit and budget figures, so the rules are
tested independently of the tunable defaults.

## Checked by later checkpoints, not here

These need storage, the browser or SillyTavern itself:

| Check | Checkpoint |
|---|---|
| `bible.json` routes: compare-and-swap, server-generated ids, 400s, caps, unknown fields per entry, isolation | 2 — `tests/phase-2/storage.sh` section 10 |
| Local keys and snapshot reconciliation, including a delete during a save | 3 — `bible-model.test.js`, `bible-editor.console.js` |
| The context signature and confirm-time invalidation (author-only flipped while confirming) | 6 — browser harness |
| The 1.5 s at 200 entries latency benchmark against the real tokenizer | 6 — browser benchmark |
| Live two-tab lorebook reload and confirmation invalidation | 7 — authenticated browser harness |
| Inspector output, credential absence, the copied prompt | 8 |
