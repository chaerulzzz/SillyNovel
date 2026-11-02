/**
 * SillyNovel — deterministic Story Bible retrieval and context budgeting.
 *
 * Phase 4 checkpoint 1: the CONTRACT only. Both entry points throw
 * NotImplementedError until checkpoints 4–6 fill them in, and nothing in the
 * extension imports this module yet. The behaviour each must have is pinned
 * down by tests/phase-4/retrieval.test.js; the rules are docs/ARCHITECTURE.md
 * §4, §5.2 and §6 (Phase 4 plan, revision 4).
 *
 * ⚠️ PURE. No SillyTavern globals, no DOM, no network, no clock. Everything it
 * reads arrives as an argument, so Node can test it and a reopened chapter
 * reproduces the same selection. Token counting is injected.
 */

/**
 * Tunable defaults — starting points to measure, not established figures.
 * Defined here once; every caller may override them through `settings`.
 */
export const RETRIEVAL_DEFAULTS = Object.freeze({
    /** Words in the retrieval window, ending at the action's anchor. */
    windowWords: 1500,
    /** Most `character` entries the active cast may hold. */
    castLimit: 6,
    /** Prose that protected context may not push below, in tokens. */
    proseMinTokens: 500,
    /** Prose the build grows toward before optional context, in tokens. */
    proseTargetTokens: 2000,
    /** Share of the space left after preferred prose that optional tiers may use. */
    optionalShare: 0.4,
});

/** The fixed entry types. Only `character` counts toward the active cast. */
export const ENTRY_TYPES = Object.freeze(['character', 'location', 'object', 'faction', 'rule']);

/** Thrown by an entry point that has not been built yet. */
export class NotImplementedError extends Error {
    /** @param {string} what */
    constructor(what) {
        super(`${what} is not implemented yet (Phase 4).`);
        this.name = 'NotImplementedError';
        this.code = 'SILLYNOVEL_NOT_IMPLEMENTED';
    }
}

/**
 * @typedef {{targetId: string, label: string}} Relationship
 * @typedef {{id: string, type: string, name: string, aliases: string[],
 *   description: string, pinned: boolean, relationships: Relationship[],
 *   aiVisible: boolean, revealAfter: string|null, knowledgeNote: string}} BibleEntry
 * @typedef {{schemaVersion: number, entries: BibleEntry[], lorebooks: string[]}} Bible
 *
 * @typedef {{uid: number, key: string[], keysecondary: string[],
 *   selectiveLogic: 0|1|2|3, constant: boolean, disable: boolean,
 *   comment: string, content: string}} LoreEntry
 *   selectiveLogic follows SillyTavern: 0 AND ANY, 1 NOT ALL, 2 NOT ANY, 3 AND ALL.
 * @typedef {{name: string, entries: Object<string, LoreEntry>}} LoreBook
 *
 * @typedef {{id: string, type: string, name: string, aliases: string[],
 *   description: string, knowledgeNote: string,
 *   relationships: Array<{targetId: string, label: string, targetName: string}>}} EntryView
 *   What MAY enter a prompt. A view never carries a held-back entry, nor a
 *   relationship to one.
 */

/**
 * Select the Story Bible and World Info context for one action.
 *
 * Input:
 * - `action`: 'continue' | 'rewrite' | 'expand' | 'summarize' | 'brainstorm'.
 * - `chapterId`: the chapter being written.
 * - `chapterOrder`: chapter ids in manuscript order.
 * - `texts`: chapterId → text. The current chapter's entry is the editor's text.
 *   A chapter absent from `texts` has not been read.
 * - `selection`: `{start, end}` offsets in the current chapter (Rewrite and
 *   Expand only).
 * - `bible`: the `bible.json` document.
 * - `lore`: the loaded attached lorebooks.
 * - `settings`: overrides of RETRIEVAL_DEFAULTS.
 *
 * Rules:
 * - **Anchor.** The end of the selection for Rewrite and Expand; otherwise the
 *   end of the chapter.
 * - **Window.** `windowWords` words ending at the anchor. If the chapter holds
 *   fewer words before the anchor, the window extends into the previous
 *   chapter in `chapterOrder` — only when the Bible has entries or lore is
 *   attached. If that chapter's text is missing, `needsText` names it, and the
 *   caller reads it and calls again.
 * - **Distance.** The number of words between the end of a mention and the
 *   anchor. Nearest means smallest.
 * - **Matching.** NFC-normalized, case-sensitive as written in the alias, with
 *   Unicode word boundaries. A possessive `'s` or `’s` is accepted.
 * - **Visibility, which wins over everything.**
 *   - `aiVisible: false` → 'author-only'.
 *   - `revealAfter` naming a chapter at or after the current one in
 *     `chapterOrder` → 'not-yet-revealed'.
 *   - `revealAfter` naming a chapter not in `chapterOrder` →
 *     'reveal-chapter-missing'.
 *   - A relationship to a held-back entry, a missing entry, or itself is
 *     dropped whole and recorded.
 * - **Tiers.** Each entry appears once, in its highest tier:
 *   1. **pinned;**
 *   2. **cast** — visible `character` entries named in the window: at most
 *      `castLimit`, nearest first, ties broken by name and then id;
 *   3. **direct** — every other visible entry named in the window, same order;
 *   4. **lore** — activated World Info: constant entries first, then the same
 *      order, with the comment and then the uid as tie-breakers;
 *   5. **related** — one hop from EVERY visible entry named in the window,
 *      whatever tier it landed in. A pinned entry that is also named still
 *      expands, because a tier is where an entry is placed, not whether it
 *      matched. A pin that is not named pulls in nothing: pins add themselves,
 *      not their neighbours. There is no second hop.
 *
 * Output:
 * - `empty`: no Bible entries and no lore attached.
 * - `anchor`: `{chapterId, offset}`.
 * - `window`: `{words, chapterIds}`.
 * - `sources`: `{previousChapterId}` — null unless that chapter's text took
 *   part.
 * - `needsText`: a chapter id the caller must read and supply, or null.
 * - `tiers`: `{pinned, cast, direct, related}` as entry ids, plus `lore` as
 *   `[{book, uid, constant, content}]`.
 * - `matches`: `[{id, alias, distance, shared}]`, where `shared` means another
 *   entry matched the same alias.
 * - `views`: `{[id]: EntryView}` for every entry in a tier.
 * - `excluded`: `[{id, reason}]`.
 * - `droppedRelationships`: `[{from, targetId, reason}]`, with reason
 *   'hidden-target', 'missing-target' or 'self'.
 *
 * Every output array is in a deterministic order that does not depend on the
 * order of `bible.entries`. `excluded` is sorted by id, and
 * `droppedRelationships` by `from`, then `targetId`. The same input in any
 * entry order yields a deep-equal result.
 *
 * @param {object} input
 * @returns {object}
 */
export function selectContext(input) {
    throw new NotImplementedError('selectContext');
}

/**
 * Fit the selected context into the request's token budget (ARCHITECTURE.md §5.2).
 *
 * Input:
 * - `contextTokens`, `reserveTokens`, `marginTokens`.
 * - `fixed`: `[{label, text}]` — the never-dropped blocks.
 * - `prose`: `{text, anchor: {start, end}, action}`.
 * - `selection`: the output of selectContext.
 * - `renderEntry`: `(view) => string` — the text an entry contributes.
 * - `countTokens`: `async (text) => number`.
 * - `settings`: overrides of RETRIEVAL_DEFAULTS.
 *
 * Algorithm:
 * 1. Allowance = context − reserve − margin. If the fixed blocks exceed it,
 *    refuse with kind 'fixed'.
 * 2. The prose minimum is `min(proseMinTokens, what remains, the prose
 *    available)`.
 * 3. Protected = pinned, then cast. If they leave less than the minimum,
 *    refuse with kind 'protected', naming EVERY protected entry in tier order.
 * 4. The prose grows toward `proseTargetTokens`.
 * 5. Optional tiers (direct, lore, related) fill up to `optionalShare` of what
 *    is left, first fit in tier order. Entries go in whole or not at all; a
 *    skipped entry is recorded as 'optional-cap'.
 * 6. Whatever remains extends the prose.
 *
 * With `selection.empty` AND `prose.action === 'continue'`, the result is
 * `{ok: true, path: 'phase3'}`, and the caller keeps Phase 3's manuscript
 * fitting unchanged. That is the whole compatibility promise. Every other action
 * with an empty Bible takes the 'phase4' path with no story context, so its
 * prose still follows the action: around the selection for Rewrite and Expand,
 * the whole chapter for Summarize, the tail for Brainstorm.
 *
 * Output:
 * - `ok`, `path` ('phase3' or 'phase4');
 * - `refusal`: `{kind, entryIds, names}` or null;
 * - `prose`: `{start, end, tokens}`;
 * - `included`: `[{id, tier, tokens}]`;
 * - `excluded`: `[{id, tier, reason}]`;
 * - `optionalTokens`, `optionalCapTokens`.
 *
 * @param {object} input
 * @returns {Promise<object>}
 */
export async function fitContext(input) {
    throw new NotImplementedError('fitContext');
}
