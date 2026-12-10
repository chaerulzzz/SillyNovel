/** Pure display projections for the Context Inspector. */
import { ACTIONS, PROMPT_BLOCKS } from './generate.js';
import { loreEntryId } from './retrieval.js';

const HIDDEN_REASONS = new Map([
    ['author-only', 'Author only'],
    ['not-yet-revealed', 'Reveal chapter has not passed'],
    ['reveal-chapter-missing', 'Reveal chapter is missing'],
]);
const LORE_REASONS = new Map([
    ['disabled', 'Disabled'],
    ['unsupported-regex', 'Unsupported regex keys'],
    ['empty-content', 'Empty content'],
    ['no-match', 'No primary match'],
    ['secondary-logic', 'Secondary condition did not pass'],
]);
const TIERS = new Map([
    ['pinned', 'Pinned'],
    ['cast', 'Active cast'],
    ['direct', 'Keyword match'],
    ['related', 'Relationship'],
]);

const counted = (value) => Number.isFinite(value) ? value : null;
const tokenText = (value) => counted(value) === null ? 'not measured' : value.toLocaleString() + ' tokens';

export function summaryNotice(summary) {
    return summary?.trimmed
        ? 'Summary of the last ' + summary.sentWords + ' of ' + summary.totalWords
            + ' words — the chapter was too long to send in full.'
        : '';
}

function describeBlocks(prompt, budget) {
    if (!prompt) {
        const measured = new Map([
            ['WRITING PROFILE', budget?.profileTokens],
            ['SELECTION', budget?.selectionTokens],
            ['CURRENT WRITING INSTRUCTION', budget?.instructionTokens],
            ['OUTPUT CONTRACT', budget?.contractTokens],
        ]);
        return PROMPT_BLOCKS.map((label) => {
            const tokens = counted(measured.get(label));
            return {
                label, included: false, tokens,
                reason: 'not assembled — the prompt was refused before assembly',
                tokenLabel: tokens === null ? '' : tokenText(tokens),
            };
        });
    }

    return prompt.blocks.map(({ label, included, reason, tokens: rawTokens }) => {
        const tokens = counted(rawTokens);
        return {
            label, included, reason, tokens,
            tokenLabel: included && tokens === null ? 'counted with the framing' : tokens === null ? '' : tokenText(tokens),
        };
    });
}

function describeEntries(fit, context, refusal, excluded, available) {
    const rows = [];
    if (refusal?.kind === 'protected') {
        for (const { name, tier, tokens } of refusal.entries) {
            rows.push({ name, tier, tokens: counted(tokens), reason: 'protected-budget', included: false });
        }
    } else {
        const addRows = (items, included) => {
            for (const { id, tier, tokens, reason } of items) {
                if (tier === 'lore') continue;
                const name = Object.hasOwn(context?.views ?? {}, id) ? context.views[id].name : null;
                if (typeof name === 'string') {
                    rows.push({ name, tier, reason: included ? 'included' : reason, tokens: counted(tokens), included });
                }
            }
        };
        addRows(fit?.included ?? [], true);
        addRows(excluded.filter(({ reason }) => reason === 'optional-cap'), false);
    }
    const unmatched = excluded.filter(({ reason, tier }) => tier !== 'lore' && reason === 'no-match').length;
    return { rows, unmatched, available };
}

function describeLore(fit, context, budget, excluded, available) {
    const measured = new Map();
    for (const entry of fit?.included ?? []) {
        if (entry.tier === 'lore') measured.set(entry.id, { included: true, tokens: entry.tokens, reason: 'included' });
    }
    for (const entry of fit ? excluded : []) {
        if (entry.tier === 'lore' && entry.reason === 'optional-cap') {
            measured.set(entry.id, { included: false, tokens: entry.tokens, reason: 'optional-cap' });
        }
    }

    const rows = [];
    for (const item of context?.tiers?.lore ?? []) {
        const measurement = measured.get(loreEntryId(item))
            ?? (budget ? { included: false, tokens: null, reason: 'refused' } : null);
        if (measurement) {
            const { book, comment, constant, matchedKeys } = item;
            rows.push({
                book, comment, constant, matchedKeys: [...matchedKeys],
                included: measurement.included, tokens: counted(measurement.tokens), reason: measurement.reason,
            });
        }
    }

    const counts = new Map();
    for (const { tier, reason } of excluded) {
        if (tier === 'lore' && LORE_REASONS.has(reason)) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
    return {
        rows, available,
        counts: [...LORE_REASONS.keys()].filter((reason) => counts.has(reason))
            .map((reason) => ({ reason, count: counts.get(reason) })),
    };
}

function describeTrimming(prompt, budget) {
    const span = prompt?.proseSpan;
    if (!span) return budget ? [{ label: 'Manuscript', value: 'Request refused before sending' }] : [];

    const rows = [{ label: 'Manuscript words', value: span.sentWords + ' of ' + span.totalWords }];
    if (span.wholeChapterSelected) {
        rows.push({ label: 'Selection', value: 'The whole chapter is already in the selection.' });
    } else if (ACTIONS[prompt.action]?.needsSelection) {
        rows.push(
            { label: 'Words before the selection', value: String(span.beforeWords) },
            { label: 'Words after the selection', value: String(span.afterWords) },
        );
    }

    const notice = summaryNotice(prompt.summary);
    if (notice) rows.push({ label: 'Summary scope', value: notice });
    else if (prompt.trimmed && !ACTIONS[prompt.action]?.needsSelection) {
        rows.push({ label: 'Scope', value: 'The prompt includes the chapter tail.' });
    }
    return rows;
}

export const NO_CONTEXT_NOTE = 'No Story Bible or lore in use.';

/** Build visible metadata from the measured prompt and the exact retrieval selection. */
export function describePrompt(prompt, context, budget = null) {
    const fit = prompt?.retrieval;
    // The retrieval context decides, never the fit path: an empty Bible takes
    // the phase4 path for every action but Continue. Without a context (a
    // refusal before retrieval ran) nothing is known, so nothing is claimed.
    const available = context ? !context.empty : null;
    const excluded = fit?.excluded ?? context?.excluded ?? [];
    const entries = describeEntries(fit, context, budget?.refusal, excluded, available);
    if (available === false) entries.note = NO_CONTEXT_NOTE;
    return {
        blocks: describeBlocks(prompt, budget),
        entries,
        lore: describeLore(fit, context, budget, excluded, available),
        trimming: describeTrimming(prompt, budget),
        framingHeaderTokens: counted(prompt?.proseHeaderTokens),
    };
}

const blockTokens = (prompt, label) => counted(prompt.blocks.find((block) => block.label === label)?.tokens);

/**
 * The figures the Inspector may show, as a deliberate ALLOWLIST of numbers
 * generate.js already chose (AGENTS.md rule 13): never a settings object.
 * Framing + profile + selection + story state + lore + manuscript = input.
 *
 * @param {object} prompt a buildPrompt() result
 * @param {number|null} framingHeaderTokens
 */
export function describeFigures(prompt, framingHeaderTokens = null) {
    return {
        action: prompt.action,
        refused: false,
        contextTokens: prompt.contextTokens,
        reserveTokens: prompt.reserveTokens,
        authorReserveTokens: prompt.authorReserveTokens ?? null,
        reserveSource: prompt.reserveSource,
        framingTokens: prompt.framingTokens,
        framingHeaderTokens: counted(framingHeaderTokens),
        profileTokens: prompt.profileTokens ?? null,
        selectionTokens: prompt.selectionTokens ?? null,
        storyTokens: blockTokens(prompt, 'ESTABLISHED STORY STATE'),
        loreTokens: blockTokens(prompt, 'LORE'),
        marginTokens: prompt.marginTokens,
        allowanceTokens: prompt.allowanceTokens,
        manuscriptTokens: blockTokens(prompt, 'MANUSCRIPT'),
        inputTokens: prompt.inputTokens,
    };
}

/**
 * The same shape, from what a BUDGET refusal knew when it was thrown. A null
 * is "not reached before the refusal".
 *
 * @param {object} budget GenerateError.budget
 */
export function describeBudgetFigures(budget) {
    return {
        action: budget.action ?? null,
        refused: true,
        contextTokens: budget.contextTokens,
        reserveTokens: budget.reserveTokens,
        authorReserveTokens: budget.authorReserveTokens ?? null,
        reserveSource: budget.reserveSource,
        framingTokens: budget.framingTokens,
        framingHeaderTokens: null,
        profileTokens: budget.profileTokens ?? null,
        selectionTokens: budget.selectionTokens ?? null,
        storyTokens: null,
        loreTokens: null,
        marginTokens: budget.marginTokens,
        allowanceTokens: budget.allowanceTokens,
        manuscriptTokens: null,
        inputTokens: null,
    };
}

const RESERVE_SOURCE_LABEL = {
    provider: 'from your API settings',
    fallback: "SillyNovel's fallback — this backend exposes none",
    'raised-by-sillynovel': 'raised by SillyNovel',
};

const NOT_REACHED = 'not reached — the refusal came first';

/** @param {number|null} value */
function tokenFigure(value) {
    return typeof value === 'number' ? `${value.toLocaleString()} tokens` : NOT_REACHED;
}

/** Where the reply reserve came from, and what SillyNovel raised it from. */
function reserveFigure(figures) {
    const base = tokenFigure(figures.reserveTokens);
    if (figures.reserveSource === 'raised-by-sillynovel' && typeof figures.authorReserveTokens === 'number') {
        return `${base} · raised by SillyNovel from ${figures.authorReserveTokens.toLocaleString()} in your API settings`;
    }
    return `${base} · ${RESERVE_SOURCE_LABEL[figures.reserveSource] ?? 'source unknown'}`;
}

/** A block that a built prompt left out was not sent; a refusal never reached it. */
function optionalFigure(value, refused) {
    return value === null && !refused ? 'none — not sent' : tokenFigure(value);
}

/**
 * The figures as `[label, value]` rows, ready to render.
 *
 * @param {object} figures describeFigures() or describeBudgetFigures()
 * @returns {Array<[string, string]>}
 */
export function figureRows(figures) {
    const { refused } = figures;
    return [
        ['Action', ACTIONS[figures.action]?.label ?? NOT_REACHED],
        ['Context size', tokenFigure(figures.contextTokens)],
        ['Reply reserve', reserveFigure(figures)],
        ['Framing (total)', tokenFigure(figures.framingTokens)],
        ...(figures.framingHeaderTokens == null ? []
            : [['Manuscript header (in framing)', tokenFigure(figures.framingHeaderTokens)]]),
        ['Writing Profile', figures.profileTokens === 0 ? 'empty — not sent' : tokenFigure(figures.profileTokens)],
        ['Selection', figures.selectionTokens === 0
            ? 'none — this action takes no selection'
            : tokenFigure(figures.selectionTokens)],
        ['Story state', optionalFigure(figures.storyTokens, refused)],
        ['Lore', optionalFigure(figures.loreTokens, refused)],
        ['Safety margin', tokenFigure(figures.marginTokens)],
        ['Room left for context and manuscript', tokenFigure(figures.allowanceTokens)],
        ['Manuscript sent', !refused && figures.manuscriptTokens === null ? 'not sent' : tokenFigure(figures.manuscriptTokens)],
        ['Total input', tokenFigure(figures.inputTokens)],
    ];
}

/** Author-only names and reasons, resolved from the same snapshot used by retrieval. */
export function describeHidden(context, bible) {
    const entries = new Map((bible?.entries ?? []).map((entry) => [entry.id ?? entry.key, entry.name]));
    const rows = (context?.excluded ?? [])
        .filter(({ id, reason, tier }) => tier !== 'lore' && entries.has(id) && HIDDEN_REASONS.has(reason))
        .map(({ id, reason }) => ({ label: entries.get(id), value: HIDDEN_REASONS.get(reason) }));

    const relationships = new Map();
    for (const { from, targetId, reason } of context?.droppedRelationships ?? []) {
        const key = JSON.stringify([from, targetId]);
        const previous = relationships.get(key);
        if (previous) {
            previous.count += 1;
            continue;
        }

        let target;
        let value;
        if (reason === 'hidden-target') {
            target = entries.get(targetId) ?? 'a hidden entry';
            value = 'Hidden relationship target';
        } else if (reason === 'missing-target') {
            target = 'a deleted entry';
            value = 'Deleted relationship target';
        } else if (reason === 'self') {
            target = 'itself';
            value = 'Self relationship';
        } else {
            continue;
        }
        relationships.set(key, { label: (entries.get(from) ?? 'Entry') + ' → ' + target, value, count: 1 });
    }

    for (const { label, value, count } of relationships.values()) {
        rows.push({ label, value: count > 1 ? value + ' · ' + count + ' relationships' : value, count });
    }
    return rows;
}

function identifier(value) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    return Number.isFinite(value) ? String(value) : 'not reported';
}

/** The input contains only explicit scalars from the budget snapshot. */
export function describeModel({ api, model, tokenizerModel, recipeVersion } = {}) {
    return [
        { label: 'API', value: identifier(api) },
        { label: 'Model', value: identifier(model) },
        { label: 'Tokenizer model hint', value: identifier(tokenizerModel) },
        { label: 'Prompt recipe', value: identifier(recipeVersion) },
    ];
}

export function describeEntryRow({ name, tier, tokens, reason, included }) {
    const state = included ? 'Included'
        : reason === 'optional-cap' ? 'Optional cap' : 'Protected context unavailable within the budget';
    return { label: name, value: [TIERS.get(tier), state, tokenText(tokens)].filter(Boolean).join(' · ') };
}

export function describeLoreRow({ book, comment, constant, matchedKeys, tokens, reason, included }) {
    const state = included ? 'Included' : reason === 'optional-cap' ? 'Optional cap' : 'Request refused';
    const matched = constant ? 'Constant' : 'Matched ' + matchedKeys.join(', ');
    return { label: comment ? book + ' · ' + comment : book, value: [matched, state, tokenText(tokens)].join(' · ') };
}

export function describeLoreReason(reason) {
    return LORE_REASONS.get(reason) ?? reason;
}

/** Copy the sample and included measurements. Author-only rows have no input here. */
export function inspectionTranscript({
    messages = [], excluded = [], entries = [], lore = [], model = [], recipeVersion, actionLabel, origin,
}) {
    if (!messages.length) return '';
    const modelName = model.find(({ label }) => label === 'Model')?.value;
    const lines = [
        origin === 'sent'
            ? 'SillyNovel — the prompt assembled and sent for the last ' + actionLabel
            : 'SillyNovel — prompt built from the editor; nothing was sent',
        'Prompt recipe · ' + identifier(recipeVersion),
        'Model · ' + identifier(modelName),
        '',
    ];

    for (const { position, role, text } of messages) {
        lines.push('--- ' + position + ' · ' + role + ' ---', text, '');
    }

    const includedEntries = entries.filter(({ included }) => included);
    if (includedEntries.length) {
        lines.push('--- included Story Bible entries ---');
        for (const entry of includedEntries) {
            const { label, value } = describeEntryRow(entry);
            lines.push(label + ' — ' + value);
        }
        lines.push('');
    }

    // Book names, comments and matched keys are Inspector metadata.
    const includedLore = lore.filter(({ included }) => included);
    if (includedLore.length) {
        const tokens = includedLore.reduce((total, item) => total + (item.tokens ?? 0), 0);
        lines.push('Lore entries included · ' + includedLore.length + ' · ' + tokenText(tokens), '');
    }

    if (excluded.length) {
        lines.push('--- not sent ---');
        for (const { label, reason } of excluded) lines.push('[' + label + '] — ' + reason);
    }
    return lines.join('\n');
}
