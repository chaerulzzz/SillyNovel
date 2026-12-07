/**
 * SillyNovel — deterministic Story Bible retrieval and context budgeting.
 *
 * The behavior is pinned down by tests/phase-4/retrieval.test.js and
 * docs/ARCHITECTURE.md §4, §5.2 and §6 (Phase 4 plan, revision 4).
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
 * @typedef {{uid: number, key: string[], keysecondary: string[], selective?: boolean,
 *   selectiveLogic: 0|1|2|3, constant: boolean, disable: boolean, unsupportedRegex?: boolean,
 *   caseSensitive?: boolean|null, matchWholeWords?: boolean|null,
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

const WORD_CHARACTER = /[\p{L}\p{N}\p{M}\p{Pc}]/u;
const SPACE = /\s/u;

function compareText(left, right) {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

function exclusionReason(entry, chapterPositions, chapterIndex) {
    if (entry.aiVisible !== true) return 'author-only';
    if (entry.revealAfter === null) return null;

    const revealIndex = chapterPositions.get(entry.revealAfter);
    if (revealIndex === undefined) return 'reveal-chapter-missing';
    if (revealIndex >= chapterIndex) return 'not-yet-revealed';
    return null;
}

/** Index literal NFC spellings once, sharing prefixes and identical aliases. */
function indexAliases(entries) {
    const root = new Map();
    for (const entry of entries) {
        for (const spelling of [entry.name, ...entry.aliases]) {
            let children = root;
            let node;
            for (const character of spelling.normalize('NFC')) {
                node = children.get(character);
                if (!node) {
                    node = { children: new Map(), spellings: null };
                    children.set(character, node);
                }
                children = node.children;
            }
            if (!node) continue;
            node.spellings ??= new Map();
            // The first spelling wins if this entry repeats the same NFC form.
            if (!node.spellings.has(entry.id)) node.spellings.set(entry.id, spelling);
        }
    }
    return root;
}

/** Count whitespace-delimited words starting at or after the mention ends. */
function wordsAfter(wordStarts, end) {
    let left = 0;
    let right = wordStarts.length;
    while (left < right) {
        const middle = Math.floor((left + right) / 2);
        if (wordStarts[middle] < end) left = middle + 1;
        else right = middle;
    }
    return wordStarts.length - left;
}

function windowBefore(text, offset, limit) {
    // Editor offsets refer to the original UTF-16 text. Keep a clipped
    // surrogate pair out of the scan.
    const splitSurrogate = offset > 0 && text.codePointAt(offset - 1) > 0xffff;
    const end = splitSurrogate ? offset - 1 : offset;
    let start = end;
    let words = 0;
    while (start > 0 && words < limit) {
        while (start > 0 && SPACE.test(text[start - 1])) start -= 1;
        if (start === 0) break;
        while (start > 0 && !SPACE.test(text[start - 1])) start -= 1;
        words += 1;
    }
    return { start, end, words };
}

function scanChapter(text, { start: windowStart, end, words }, aliases) {
    if (!words || !aliases.size) return [];
    const nextCodePoint = text.codePointAt(end);
    const afterAnchor = nextCodePoint === undefined ? '' : String.fromCodePoint(nextCodePoint);
    const characters = Array.from(text.slice(windowStart, end).normalize('NFC'));
    const wordStarts = [];
    const lastMentions = new Map();
    let inWord = false;

    for (let start = 0; start < characters.length; start += 1) {
        const character = characters[start];
        if (SPACE.test(character)) {
            inWord = false;
        } else if (!inWord) {
            wordStarts.push(start);
            inWord = true;
        }

        let node = aliases.get(character);
        if (!node || WORD_CHARACTER.test(characters[start - 1] ?? '')) continue;

        for (let after = start + 1; node; after += 1) {
            const following = characters[after] ?? afterAnchor;
            if (node.spellings && !WORD_CHARACTER.test(following)) {
                // Count the possessive as part of the mention when it fits.
                const possessive = (following === "'" || following === '’')
                    && characters[after + 1] === 's'
                    && !WORD_CHARACTER.test(characters[after + 2] ?? afterAnchor);
                const mentionEnd = possessive ? after + 2 : after;
                const previous = lastMentions.get(node);
                if (!previous) {
                    lastMentions.set(node, { end: mentionEnd, length: after - start });
                } else if (mentionEnd > previous.end) {
                    previous.end = mentionEnd;
                }
            }
            node = node.children.get(characters[after]);
        }
    }

    // Expand a shared spelling to its entries once, even if it occurs many times.
    const nearest = new Map();
    for (const [{ spellings }, { end, length }] of lastMentions) {
        for (const [id, alias] of spellings) {
            const previous = nearest.get(id);
            if (!previous || end > previous.end || (end === previous.end && length > previous.length)) {
                nearest.set(id, { id, alias, end, length, shared: spellings.size > 1 });
            }
        }
    }
    return [...nearest.values()].map(({ id, alias, end, shared }) => ({
        id, alias, distance: wordsAfter(wordStarts, end), shared,
    }));
}

const LORE_WORD_CHARACTER = /\w/;

/**
 * Whether SillyTavern would read this key as a regex. Mirrors its
 * `parseRegexFromString` (world-info.js:2821 in 1.18.0): `/pattern/flags` with
 * only valid flags, no unescaped `/` inside the pattern, and a pattern that
 * compiles. Anything else, such as `/usr/bin`, is a literal key there and here.
 */
export function isRegexLoreKey(key) {
    const match = key.trim().match(/^\/([\w\W]+?)\/([gimsuy]*)$/);
    if (!match || /(^|[^\\])\//.test(match[1])) return false;
    try {
        new RegExp(match[1].replace('\\/', '/'), match[2]);
        return true;
    } catch {
        return false;
    }
}

export function loreEntryId({ book, uid }) {
    return book + '#' + uid;
}

function loreSegment(text, { start, end }, followingWords) {
    const source = text.slice(start, end);
    const lower = source.toLowerCase();
    const index = (value) => ({ text: value, wordStarts: Array.from(value.matchAll(/\S+/g), (word) => word.index) });
    const sensitive = index(source);
    // A Rewrite or Expand window can end mid-word. The character past the
    // cutoff decides the whole-word boundary, as `afterAnchor` does for aliases.
    const after = text[end] ?? '';
    return { sensitive, insensitive: source === lower ? sensitive : index(lower), followingWords, after };
}

function loreKeyDistance(segments, key, { caseSensitive, matchWholeWords }) {
    const query = caseSensitive ? key : key.toLowerCase();
    const wholeWord = matchWholeWords && !/\s/.test(query);
    let distance = Infinity;
    for (const { sensitive, insensitive, followingWords, after } of segments) {
        const { text, wordStarts } = caseSensitive ? sensitive : insensitive;
        let start = text.lastIndexOf(query);
        while (start >= 0) {
            const end = start + query.length;
            // SillyTavern uses ASCII \W boundaries, including for non-ASCII keys.
            if (!wholeWord || (!LORE_WORD_CHARACTER.test(text[start - 1] ?? '')
                && !LORE_WORD_CHARACTER.test(text[end] ?? after))) {
                distance = Math.min(distance, wordsAfter(wordStarts, end) + followingWords);
                break;
            }
            if (start === 0) break;
            start = text.lastIndexOf(query, start - 1);
        }
    }
    return distance;
}

function passesLoreSecondary(logic, hits) {
    switch (logic ?? 0) {
        case 0: return hits.some(Boolean);
        case 1: return !hits.every(Boolean);
        case 2: return !hits.some(Boolean);
        case 3: return hits.every(Boolean);
        default: return false;
    }
}

function selectLore(books, segments, excluded) {
    const active = [];
    for (const { name: book, entries } of books) {
        for (const entry of Object.values(entries)) {
            const { uid, comment = '', content, constant = false } = entry;
            const id = loreEntryId({ book, uid });
            const reject = (reason) => excluded.push({ id, tier: 'lore', reason });
            if (entry.disable) {
                reject('disabled');
                continue;
            }

            const primary = (entry.key ?? []).map((key) => key.trim()).filter(Boolean);
            const secondary = (entry.keysecondary ?? []).map((key) => key.trim()).filter(Boolean);
            if (entry.unsupportedRegex || [...primary, ...secondary].some(isRegexLoreKey)) {
                reject('unsupported-regex');
                continue;
            }
            if (!content.trim()) {
                reject('empty-content');
                continue;
            }

            let distance = Infinity;
            const matchedKeys = [];
            for (const key of primary) {
                const match = loreKeyDistance(segments, key, entry);
                if (Number.isFinite(match)) {
                    distance = Math.min(distance, match);
                    matchedKeys.push(key);
                }
            }
            if (!constant && !matchedKeys.length) {
                reject('no-match');
                continue;
            }

            if (!constant && entry.selective && secondary.length) {
                const hits = secondary.map((key) => Number.isFinite(loreKeyDistance(segments, key, entry)));
                if (!passesLoreSecondary(entry.selectiveLogic, hits)) {
                    reject('secondary-logic');
                    continue;
                }
                matchedKeys.push(...secondary.filter((key, index) => hits[index]));
            }
            active.push({ book, uid, comment, constant, content, matchedKeys: [...new Set(matchedKeys)], distance });
        }
    }

    active.sort((a, b) => Number(b.constant) - Number(a.constant) || a.distance - b.distance
        || compareText(a.comment, b.comment) || compareText(a.book, b.book) || a.uid - b.uid);
    return active.map(({ distance, ...entry }) => entry);
}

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
 *   chapter in `chapterOrder` when the target chapter has eligible Bible
 *   entries or loaded lore with an enabled entry. Scan each chapter separately. If the previous
 *   text is missing, `needsText` tells the caller to read it and rerun selection.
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
 *      `castLimit`, nearest first, ties broken by name and then id. A pin among
 *      those characters counts toward the limit and stays in the pinned tier;
 *   3. **direct** — every other visible entry named in the window, same order;
 *   4. **lore** — activated World Info: constant entries first, then the same
 *      order by primary-key distance, comment, book name and numeric uid;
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
 *   `[{book, uid, comment, constant, content, matchedKeys}]`.
 * - `lore`: `{attached, loaded}` book counts.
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
export function selectContext({ action, chapterId, chapterOrder, texts, selection, bible, lore = [], settings = {} }) {
    const text = texts[chapterId] ?? '';
    const selectedEnd = action === 'rewrite' || action === 'expand' ? selection?.end : undefined;
    const offset = Math.min(text.length, Math.max(0, selectedEnd ?? text.length));
    const chapterPositions = new Map(chapterOrder.map((id, index) => [id, index]));
    const chapterIndex = chapterPositions.get(chapterId) ?? -1;
    const eligible = new Map();
    const hidden = new Map();

    for (const entry of bible.entries) {
        const reason = exclusionReason(entry, chapterPositions, chapterIndex);
        if (reason) {
            hidden.set(entry.id, reason);
        } else {
            eligible.set(entry.id, entry);
        }
    }
    const excluded = [...hidden].map(([id, reason]) => ({ id, reason }));

    const windowWords = settings.windowWords ?? RETRIEVAL_DEFAULTS.windowWords;
    const currentWindow = windowBefore(text, offset, windowWords);
    const remainingWords = windowWords - currentWindow.words;
    const hasEnabledLore = lore.some(({ entries }) => Object.values(entries).some(({ disable }) => !disable));
    const previousId = remainingWords > 0 && (eligible.size || hasEnabledLore)
        ? chapterOrder[chapterIndex - 1] ?? null : null;
    const needsText = previousId && !Object.hasOwn(texts, previousId) ? previousId : null;

    const matchesById = new Map();
    let previousChapterId = null;
    let words = currentWindow.words;
    const loreSegments = [];
    if (!needsText) {
        const aliases = indexAliases(eligible.values());
        if (hasEnabledLore && currentWindow.words) loreSegments.push(loreSegment(text, currentWindow, 0));
        if (previousId) {
            const previousText = texts[previousId];
            const previousWindow = windowBefore(previousText, previousText.length, remainingWords);
            if (previousWindow.words > 0) {
                if (hasEnabledLore) loreSegments.push(loreSegment(previousText, previousWindow, currentWindow.words));
                previousChapterId = previousId;
                words += previousWindow.words;
                for (const match of scanChapter(previousText, previousWindow, aliases)) {
                    matchesById.set(match.id, { ...match, distance: match.distance + currentWindow.words });
                }
            }
        }
        for (const match of scanChapter(text, currentWindow, aliases)) {
            // A mention in the current chapter is nearer than one in its predecessor.
            matchesById.set(match.id, match);
        }
    }
    const matches = [...matchesById.values()];
    const compareEntries = (left, right) => compareText(eligible.get(left).name, eligible.get(right).name)
        || compareText(left, right);
    const compareMatches = (left, right) => left.distance - right.distance || compareEntries(left.id, right.id);
    matches.sort(compareMatches);

    const pinned = [...eligible.values()].filter((entry) => entry.pinned).map((entry) => entry.id);
    pinned.sort(compareEntries);
    const pinnedIds = new Set(pinned);
    const castLimit = settings.castLimit ?? RETRIEVAL_DEFAULTS.castLimit;
    const cast = matches.filter(({ id }) => eligible.get(id).type === 'character')
        .slice(0, castLimit).map(({ id }) => id).filter((id) => !pinnedIds.has(id));
    const primary = new Set([...pinned, ...cast]);
    const direct = matches.filter(({ id }) => !primary.has(id)).map(({ id }) => id);
    for (const id of direct) primary.add(id);
    const relatedMatches = new Map();

    for (const { id, distance } of matches) {
        for (const { targetId } of eligible.get(id).relationships) {
            if (eligible.has(targetId) && !primary.has(targetId) && !relatedMatches.has(targetId)) {
                // Matches are in nearest-first order, so the first source wins.
                relatedMatches.set(targetId, { id: targetId, distance });
            }
        }
    }
    const related = [...relatedMatches.values()].sort(compareMatches).map(({ id }) => id);

    const droppedRelationships = [];
    const views = {};
    for (const id of [...primary, ...related]) {
        const { type, name, aliases, description, knowledgeNote, relationships } = eligible.get(id);
        const visibleRelationships = [];
        for (const { targetId, label } of relationships) {
            const target = eligible.get(targetId);
            if (targetId === id) {
                droppedRelationships.push({ from: id, targetId, reason: 'self' });
            } else if (!target) {
                const reason = hidden.has(targetId) ? 'hidden-target' : 'missing-target';
                droppedRelationships.push({ from: id, targetId, reason });
            } else {
                visibleRelationships.push({ targetId, label, targetName: target.name });
            }
        }
        views[id] = { id, type, name, aliases: [...aliases], description, knowledgeNote, relationships: visibleRelationships };
    }
    if (!needsText) {
        for (const id of eligible.keys()) {
            if (!Object.hasOwn(views, id)) excluded.push({ id, reason: 'no-match' });
        }
    }
    const activatedLore = needsText ? [] : selectLore(lore, loreSegments, excluded);
    excluded.sort((left, right) => compareText(left.id, right.id));
    droppedRelationships.sort((left, right) => compareText(left.from, right.from)
        || compareText(left.targetId, right.targetId));

    return {
        empty: bible.entries.length === 0 && bible.lorebooks.length === 0,
        anchor: { chapterId, offset },
        window: { words, chapterIds: previousChapterId ? [chapterId, previousChapterId] : [chapterId] },
        sources: { previousChapterId },
        needsText,
        tiers: { pinned, cast, direct, lore: activatedLore, related },
        lore: { attached: bible.lorebooks.length, loaded: lore.length },
        matches,
        views,
        excluded,
        droppedRelationships,
    };
}

/** Render only the fields of a visibility-filtered EntryView. */
export function renderEntry({ type, name, aliases, description, knowledgeNote, relationships }) {
    const lines = [name + ' (' + type + ')'];
    if (aliases.length) lines.push('Aliases: ' + aliases.join(', '));
    if (description) lines.push(description);
    if (knowledgeNote) lines.push('Knowledge note: ' + knowledgeNote);
    for (const { label, targetName } of relationships) {
        lines.push('Relationship to ' + targetName + ': ' + label);
    }
    return lines.join('\n');
}

/** Editor offsets are UTF-16 offsets. Keep a clipped surrogate pair whole. */
function codePointBoundary(text, offset, direction) {
    return offset > 0 && text.codePointAt(offset - 1) > 0xffff ? offset + direction : offset;
}

function proseRanges({ text, anchor, action }) {
    if (action === 'summarize') {
        // Summary notices describe a suffix made of complete words.
        const starts = Array.from(text.matchAll(/\S+/g), (word) => word.index);
        return {
            size: starts.length,
            anchorSize: 0,
            emptyAt: text.length,
            range: (size) => ({
                start: size === starts.length ? 0 : starts[starts.length - size],
                end: text.length,
            }),
        };
    }

    const around = action === 'rewrite' || action === 'expand';
    const { start, end } = around ? anchor : { start: text.length, end: text.length };
    const after = text.length - end;
    return {
        size: start + after,
        anchorSize: end - start,
        emptyAt: start,
        range(size) {
            const before = Math.min(start, Math.max(Math.floor(size * 0.75), size - after));
            return {
                start: codePointBoundary(text, start - before, 1),
                end: codePointBoundary(text, end + size - before, -1),
            };
        },
    };
}

// Every accepted span has been measured. A tokenizer can vary near a cut,
// so retain a measured fit even when the bounded search skips neighbours.
async function fitProse(text, ranges, allowance, countTokens, fullTokens, anchorTokens) {
    const empty = { start: ranges.emptyAt, end: ranges.emptyAt, tokens: 0 };
    if (allowance <= anchorTokens || !ranges.size) return empty;
    if (fullTokens <= allowance) return { start: 0, end: text.length, tokens: fullTokens };

    let best = empty;
    let lower = 1;
    let upper = ranges.size - 1;
    while (lower <= upper) {
        const size = Math.floor((lower + upper) / 2);
        const span = ranges.range(size);
        const candidate = text.slice(span.start, span.end);
        const tokens = await countTokens(candidate);
        if (tokens <= allowance) {
            if (span.end - span.start > ranges.anchorSize && candidate.trim()) best = { ...span, tokens };
            lower = size + 1;
        } else {
            upper = size - 1;
        }
    }
    return best;
}

/**
 * Fit the selected context into the request's token budget (ARCHITECTURE.md §5.2).
 *
 * Input:
 * - `contextTokens`, `reserveTokens`, `marginTokens`.
 * - `fixed`: `[{label, text, tokens?}]` — the never-dropped blocks.
 * - `proseOverhead`: the counted manuscript header, charged only when prose is included.
 * - `prose`: `{text, anchor: {start, end}, action}`.
 * - `selection`: the output of selectContext.
 * - `renderEntry`: `(view, firstStory) => string` — the entry and its framing.
 * - `renderLore`: `(item, firstLore) => string` — optional lore framing callback.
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
 * - `refusal`: `{kind, entryIds, names, entries}` or null. Entries report measured tokens
 *   through the first protected overflow and null for later unmeasured entries;
 * - `prose`: `{start, end, tokens}`;
 * - `included`: `[{id, tier, tokens}]`;
 * - `excluded`: `[{id, tier, reason}]`, with measured tokens on optional-cap exclusions;
 * - `optionalTokens`, `optionalCapTokens`.
 *
 * @param {object} input
 * @returns {Promise<object>}
 */
export async function fitContext({
    contextTokens, reserveTokens, marginTokens, fixed, prose, selection,
    renderEntry, renderLore = (item) => item.content, countTokens, proseOverhead = 0, settings = {},
}) {
    if (selection.empty && prose.action === 'continue') return { ok: true, path: 'phase3' };

    let remaining = contextTokens - reserveTokens - marginTokens;
    for (const block of fixed) remaining -= block.tokens ?? await countTokens(block.text);
    const refusal = (kind, entries = []) => ({
        ok: false, path: 'phase4',
        refusal: {
            kind, entries,
            entryIds: entries.map(({ id }) => id),
            names: entries.map(({ name }) => name),
        },
    });
    if (remaining < 0) return refusal('fixed');

    const ranges = proseRanges(prose);
    const fullTokens = ranges.size && prose.text ? await countTokens(prose.text) : 0;
    const anchorTokens = ranges.size && ranges.anchorSize
        ? await countTokens(prose.text.slice(prose.anchor.start, prose.anchor.end)) : 0;
    const spanCanFit = ranges.size > 0 && remaining > anchorTokens + proseOverhead;
    const proseMinTokens = settings.proseMinTokens ?? RETRIEVAL_DEFAULTS.proseMinTokens;
    const minimum = spanCanFit && fullTokens > 0
        ? Math.min(proseMinTokens + proseOverhead, remaining, fullTokens + proseOverhead) : 0;
    const included = [];
    const excluded = selection.excluded.map(({ id, reason, tier = null }) => ({ id, tier, reason }));
    let hasStory = false;
    let hasLore = false;

    async function countEntry(tier, id, lore) {
        const entryText = tier === 'lore' ? renderLore(lore, !hasLore) : renderEntry(selection.views[id], !hasStory);
        return { id, tier, reason: tier, tokens: await countTokens(entryText) };
    }

    function include(entry) {
        included.push(entry);
        if (entry.tier === 'lore') hasLore = true;
        else hasStory = true;
    }

    const protectedTiers = ['pinned', 'cast'];
    for (const tier of protectedTiers) {
        for (const id of selection.tiers[tier]) {
            const entry = await countEntry(tier, id);
            remaining -= entry.tokens;
            if (remaining < minimum) {
                const measured = new Map([...included, entry].map(({ id, tokens }) => [id, tokens]));
                const entries = protectedTiers.flatMap((entryTier) => selection.tiers[entryTier].map((entryId) => ({
                    id: entryId,
                    name: selection.views[entryId].name,
                    tier: entryTier,
                    tokens: measured.get(entryId) ?? null,
                })));
                return refusal('protected', entries);
            }
            include(entry);
        }
    }

    const target = Math.max(anchorTokens + 1, settings.proseTargetTokens ?? RETRIEVAL_DEFAULTS.proseTargetTokens);
    const preferred = await fitProse(prose.text, ranges, Math.min(target, remaining - proseOverhead),
        countTokens, fullTokens, anchorTokens);
    const preferredCost = preferred.start < preferred.end ? preferred.tokens + proseOverhead : 0;
    const share = settings.optionalShare ?? RETRIEVAL_DEFAULTS.optionalShare;
    const optionalCapTokens = Math.floor((remaining - preferredCost) * share);
    let optionalTokens = 0;

    for (const tier of ['direct', 'lore', 'related']) {
        for (const item of selection.tiers[tier]) {
            const id = tier === 'lore' ? loreEntryId(item) : item;
            const entry = await countEntry(tier, id, item);
            if (optionalTokens + entry.tokens <= optionalCapTokens) {
                include(entry);
                optionalTokens += entry.tokens;
            } else {
                excluded.push({ id, tier, reason: 'optional-cap', tokens: entry.tokens });
            }
        }
    }

    return {
        ok: true, path: 'phase4', refusal: null,
        prose: await fitProse(prose.text, ranges, remaining - optionalTokens - proseOverhead,
            countTokens, fullTokens, anchorTokens),
        included, excluded, optionalTokens, optionalCapTokens,
    };
}
