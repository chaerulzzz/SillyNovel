import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addEntry, createForm, snapshotForRetrieval } from '../../extension/lib/bible-model.js';
import { buildPrompt, PROMPT_RECIPE_VERSION } from '../../extension/lib/generate.js';
import {
    describeBudgetFigures, describeFigures, describeHidden, describeModel, describePrompt, figureRows,
    inspectionTranscript, NO_CONTEXT_NOTE,
} from '../../extension/lib/inspection.js';
import { selectContext } from '../../extension/lib/retrieval.js';
import { CH, makeEntry } from './fixtures/load.js';

function stubContext(t, context = {}) {
    const old = globalThis.SillyTavern;
    let reads = 0;
    globalThis.SillyTavern = { getContext: () => {
        reads += 1;
        return {
            mainApi: 'openai',
            chatCompletionSettings: { openai_max_context: 32000, openai_max_tokens: 512 },
            getChatCompletionModel: () => 'fixture-model',
            getTokenizerModel: () => 'fixture-tokenizer',
            getTokenCountAsync: async (text) => (text.match(/\S+/g) ?? []).length,
            ...context,
        };
    } };
    t.after(() => {
        if (old === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = old;
    });
    return () => reads;
}

function fixture() {
    const form = createForm({ entries: [
        makeEntry({ id: 'visible', name: 'Visible guide' }),
        makeEntry({ id: 'capped', name: 'Capped guide' }),
        makeEntry({ id: 'later', name: 'Later reveal', revealAfter: 'later-chapter' }),
    ], lorebooks: ['Fixture'] });
    const pending = addEntry(form);
    Object.assign(pending, {
        name: 'Hidden name', aliases: ['Hidden alias'], aiVisible: false,
        description: 'Hidden description', knowledgeNote: 'Hidden knowledge',
    });
    form.entries[0].relationships = [{ targetId: pending.key, label: 'Hidden relationship label' }];
    const bible = snapshotForRetrieval(form);
    const excluded = [
        { id: pending.key, reason: 'author-only' },
        { id: 'later', reason: 'not-yet-revealed' },
        { id: 'unmatched', reason: 'no-match', tier: null },
        { id: 'capped', reason: 'optional-cap', tier: 'direct', tokens: 18 },
        { id: 'Fixture#3', reason: 'optional-cap', tier: 'lore', tokens: 20 },
        ...['disabled', 'unsupported-regex', 'empty-content', 'no-match', 'secondary-logic']
            .map((reason, index) => ({ id: 'Fixture#' + (index + 10), tier: 'lore', reason })),
        { id: 'Fixture#15', tier: 'lore', reason: 'disabled' },
    ];
    const context = {
        empty: false,
        views: { visible: { name: 'Visible guide' }, capped: { name: 'Capped guide' } },
        tiers: { lore: [
            { book: 'Fixture', uid: 1, comment: 'Constant metadata', constant: true, matchedKeys: [] },
            { book: 'Fixture', uid: 2, comment: 'Key metadata', constant: false, matchedKeys: ['Matching key'] },
            { book: 'Fixture', uid: 3, comment: 'Capped lore comment', constant: false, matchedKeys: ['Capped key'] },
        ] },
        excluded,
        droppedRelationships: [
            ...Array.from({ length: 2 }, () => ({ from: 'visible', targetId: pending.key, reason: 'hidden-target' })),
            { from: 'visible', targetId: 'missing', reason: 'missing-target' },
            { from: 'visible', targetId: 'visible', reason: 'self' },
        ],
    };
    const prompt = {
        action: 'rewrite',
        blocks: [],
        retrieval: {
            included: [
                { id: 'visible', tier: 'cast', tokens: 7 },
                { id: 'Fixture#1', tier: 'lore', tokens: 5 },
                { id: 'Fixture#2', tier: 'lore', tokens: 6 },
            ],
            excluded,
        },
        proseSpan: { sentWords: 14, totalWords: 20, beforeWords: 8, afterWords: 3, wholeChapterSelected: false },
        proseHeaderTokens: 1,
    };
    return { bible, context, prompt, pending };
}

test('per-block measurements preserve the Phase 3 framing line and expose Phase 4 counts', async (t) => {
    stubContext(t);
    const phase3 = await buildPrompt('continue', { manuscript: 'She carried a lantern.' });
    const phase4 = await buildPrompt('rewrite', { manuscript: 'She carried a lantern.', selection: 'carried' });
    const legacy = describePrompt(phase3, { empty: true });
    const measured = describePrompt(phase4);

    for (const label of ['CURRENT WRITING INSTRUCTION', 'OUTPUT CONTRACT']) {
        assert.equal(legacy.blocks.find((block) => block.label === label).tokenLabel, 'counted with the framing');
        assert.ok(measured.blocks.find((block) => block.label === label).tokens > 0);
    }
    assert.equal(legacy.entries.available, false);
    assert.equal(legacy.lore.available, false);
    assert.equal(legacy.framingHeaderTokens, null);
    assert.equal(measured.framingHeaderTokens, 1);
    assert.equal(measured.blocks.find((block) => block.label === 'LORE').tokens, null);
});

test('visible rows show included and capped measurements and summarize unmatched entries and lore reasons', () => {
    const { context, prompt } = fixture();
    const rows = describePrompt(prompt, context);
    assert.deepEqual(rows.entries, {
        available: true, unmatched: 1, rows: [
            { name: 'Visible guide', tier: 'cast', reason: 'included', tokens: 7, included: true },
            { name: 'Capped guide', tier: 'direct', reason: 'optional-cap', tokens: 18, included: false },
        ],
    });
    assert.deepEqual(rows.lore.rows.map(({ included, constant, matchedKeys, tokens }) => ({
        included, constant, matchedKeys, tokens,
    })), [
        { included: true, constant: true, matchedKeys: [], tokens: 5 },
        { included: true, constant: false, matchedKeys: ['Matching key'], tokens: 6 },
        { included: false, constant: false, matchedKeys: ['Capped key'], tokens: 20 },
    ]);
    assert.deepEqual(rows.lore.counts, [
        { reason: 'disabled', count: 2 }, { reason: 'unsupported-regex', count: 1 },
        { reason: 'empty-content', count: 1 }, { reason: 'no-match', count: 1 },
        { reason: 'secondary-logic', count: 1 },
    ]);
    assert.ok(rows.trimming.some(({ label, value }) => /before/.test(label) && value === '8'));
    assert.ok(rows.trimming.some(({ label, value }) => /after/.test(label) && value === '3'));
});

test('hidden facts use the captured local key, omit entry text and group repeated relationship pairs', () => {
    const { bible, context, pending } = fixture();
    pending.name = 'New live name';
    const rows = describeHidden(context, bible);
    assert.deepEqual(rows, [
        { label: 'Hidden name', value: 'Author only' },
        { label: 'Later reveal', value: 'Reveal chapter has not passed' },
        { label: 'Visible guide → Hidden name', value: 'Hidden relationship target · 2 relationships', count: 2 },
        { label: 'Visible guide → a deleted entry', value: 'Deleted relationship target', count: 1 },
        { label: 'Visible guide → itself', value: 'Self relationship', count: 1 },
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /New live name|Hidden alias|Hidden description|Hidden knowledge|Hidden relationship label/);
});

test('Copy uses included data and excludes hidden names, lore metadata and capped entries', () => {
    const { bible, prompt, context } = fixture();
    const details = describePrompt(prompt, context);
    const transcript = inspectionTranscript({
        messages: [{ position: 1, role: 'user', text: '[MANUSCRIPT]\nWet roads.' }],
        entries: details.entries.rows, lore: details.lore.rows,
        model: describeModel({ model: 'fixture-model' }), recipeVersion: PROMPT_RECIPE_VERSION,
        hidden: describeHidden(context, bible),
        excluded: [{ label: 'WRITING PROFILE', reason: 'profile is empty' }],
        origin: 'sent', actionLabel: 'Rewrite',
    });
    assert.match(transcript, /Wet roads\./);
    assert.match(transcript, /Visible guide/);
    assert.ok(transcript.includes('Prompt recipe · ' + PROMPT_RECIPE_VERSION));
    assert.match(transcript, /Model · fixture-model/);
    assert.match(transcript, /Lore entries included · 2 · 11 tokens/);
    assert.doesNotMatch(transcript, /Hidden name|Later reveal|Hidden alias|Hidden description|Hidden knowledge|Hidden relationship label|Capped guide|Fixture|Capped key|Matching key|Key metadata/);
    assert.equal(inspectionTranscript({ messages: [] }), '');
});

test('refused snapshots show measured protected entries, hidden facts and unassembled blocks', () => {
    const { bible, context } = fixture();
    const budget = { instructionTokens: 19, contractTokens: 23, refusal: { kind: 'protected', entries: [
        { id: 'visible', name: 'Visible guide', tier: 'pinned', tokens: 40 },
        { id: 'capped', name: 'Capped guide', tier: 'cast', tokens: null },
    ] } };
    const details = describePrompt(null, context, budget);
    assert.deepEqual(details.entries.rows.map(({ name, tier, tokens, included }) => [name, tier, tokens, included]), [
        ['Visible guide', 'pinned', 40, false], ['Capped guide', 'cast', null, false],
    ]);
    assert.equal(details.blocks.find(({ label }) => label === 'OUTPUT CONTRACT').tokens, 23);
    assert.ok(details.blocks.every(({ included }) => !included));
    assert.ok(details.lore.rows.every(({ included, tokens }) => !included && tokens === null));
    assert.equal(describeHidden(context, bible)[0].label, 'Hidden name');
});

test('budget settings never escape the single context snapshot, including on refusal', async (t) => {
    const fakeKey = 'sk-fixture-metering-key';
    const settings = new Proxy({
        openai_max_context: 32000, openai_max_tokens: 512,
        api_key_openai: fakeKey, proxy_password: 'private-password',
    }, { ownKeys() { throw new Error('Provider settings were enumerated'); } });
    const reads = stubContext(t, { chatCompletionSettings: settings });
    const prompt = await buildPrompt('continue', { manuscript: 'A lantern burned.' });
    assert.equal(reads(), 1);
    const model = describeModel(prompt);
    const transcript = inspectionTranscript({
        messages: [{ position: 1, role: 'user', text: 'A lantern burned.' }],
        model, recipeVersion: prompt.recipeVersion,
    });
    const secrets = /sk-fixture|api_key_|private-password|proxy_password/;
    assert.doesNotMatch(JSON.stringify(prompt), secrets);
    assert.doesNotMatch(JSON.stringify(model) + transcript, secrets);
    assert.equal(model.find(({ label }) => label === 'Model').value, 'fixture-model');
    assert.equal(model.find(({ label }) => label === 'Tokenizer model hint').value, 'fixture-tokenizer');

    settings.openai_max_context = 512;
    await assert.rejects(buildPrompt('continue', { manuscript: 'A lantern burned.' }), (error) => {
        assert.equal(reads(), 2);
        assert.equal(error.budget.model, 'fixture-model');
        assert.equal(error.budget.recipeVersion, PROMPT_RECIPE_VERSION);
        assert.doesNotMatch(JSON.stringify(error.budget), secrets);
        return true;
    });
});

test('missing or unusual model accessor results are not reported', async (t) => {
    let selected;
    let mainApi = 'openai';
    const host = {
        get mainApi() { return mainApi; },
        getChatCompletionModel() {
            if (selected instanceof Error) throw selected;
            return selected;
        },
    };
    const previous = globalThis.SillyTavern;
    globalThis.SillyTavern = { getContext: () => Object.assign(host, {
        maxContext: 32000,
        chatCompletionSettings: { openai_max_context: 32000, openai_max_tokens: 512 },
        getTokenCountAsync: async () => 1,
    }) };
    t.after(() => {
        if (previous === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = previous;
    });
    for (selected of [undefined, '', null, { model: 'private' }, new Error('private')]) {
        const prompt = await buildPrompt('continue', { manuscript: 'A lantern burned.' });
        assert.equal(describeModel(prompt).find(({ label }) => label === 'Model').value, 'not reported');
    }
    selected = 'unused-chat-model';
    mainApi = 'textgenerationwebui';
    const prompt = await buildPrompt('continue', { manuscript: 'A lantern burned.' });
    assert.equal(prompt.model, null);
});

// --- Review fixes -----------------------------------------------------------

function retrievalContext(manuscript, { entries = [], books = [] } = {}) {
    return selectContext({
        action: 'continue', chapterId: CH.ch01, chapterOrder: [CH.ch01], texts: { [CH.ch01]: manuscript },
        bible: { entries, lorebooks: books.map(({ name }) => name) }, lore: books,
    });
}

const figure = (rows, label) => rows.find(([name]) => name === label)?.[1];
const SUMMED = ['framingTokens', 'profileTokens', 'selectionTokens', 'storyTokens', 'loreTokens', 'manuscriptTokens'];

test('figure rows add Story state and Lore, and every counted row sums to Total input', async (t) => {
    stubContext(t);
    const manuscript = 'The beacon is lit above the harbour.';
    const context = retrievalContext(manuscript, {
        entries: [makeEntry({ id: 'keeper', name: 'Keeper', pinned: true, description: 'Tends the beacon.' })],
        books: [{ name: 'Harbour', entries: { 0: { uid: 0, key: ['beacon'], content: 'The beacon burns whale oil.' } } }],
    });
    const prompt = await buildPrompt('continue', { manuscript, context });
    const figures = describeFigures(prompt, 1);
    assert.ok(figures.storyTokens > 0 && figures.loreTokens > 0);
    assert.equal(SUMMED.reduce((sum, key) => sum + (figures[key] ?? 0), 0), prompt.inputTokens);

    const rows = figureRows(figures);
    assert.equal(figure(rows, 'Story state'), figures.storyTokens.toLocaleString() + ' tokens');
    assert.equal(figure(rows, 'Lore'), figures.loreTokens.toLocaleString() + ' tokens');
    assert.equal(figure(rows, 'Room left for context and manuscript'), prompt.allowanceTokens.toLocaleString() + ' tokens');
    assert.equal(figure(rows, 'Room left for the manuscript'), undefined);
});

test('an empty Bible reads none — not sent, and a refusal reads not reached', async (t) => {
    stubContext(t);
    const prompt = await buildPrompt('continue', { manuscript: 'A lantern burned.' });
    const figures = describeFigures(prompt);
    assert.equal(SUMMED.reduce((sum, key) => sum + (figures[key] ?? 0), 0), prompt.inputTokens);
    const rows = figureRows(figures);
    assert.equal(figure(rows, 'Story state'), 'none — not sent');
    assert.equal(figure(rows, 'Lore'), 'none — not sent');

    const refused = figureRows(describeBudgetFigures({
        action: 'continue', contextTokens: 4096, reserveTokens: 4096, reserveSource: 'provider',
        framingTokens: null, marginTokens: 256, allowanceTokens: null,
    }));
    for (const label of ['Story state', 'Lore', 'Manuscript sent', 'Total input']) {
        assert.equal(figure(refused, label), 'not reached — the refusal came first', label);
    }
});

test('the no-context note follows the retrieval context, not the fit path', async (t) => {
    stubContext(t);
    const empty = retrievalContext('A lantern burned.');
    assert.equal(empty.empty, true);
    const rewrite = await buildPrompt('rewrite', { manuscript: 'A lantern burned.', selection: 'lantern', context: empty });
    assert.ok(rewrite.retrieval, 'an empty Bible still takes the phase4 path for Rewrite');
    for (const prompt of [rewrite, await buildPrompt('continue', { manuscript: 'A lantern burned.', context: empty })]) {
        const { entries } = describePrompt(prompt, empty);
        assert.equal(entries.available, false, prompt.action);
        assert.equal(entries.note, NO_CONTEXT_NOTE, prompt.action);
    }

    const beforeRetrieval = describePrompt(null, undefined, { action: 'continue' });
    assert.equal(beforeRetrieval.entries.available, null);
    assert.equal(beforeRetrieval.entries.note, undefined);

    const { context, prompt } = fixture();
    assert.equal(describePrompt(prompt, context).entries.note, undefined);
});

test('a missing reveal chapter is listed as a hidden fact', () => {
    const bible = { entries: [{ id: 'orphan', name: 'Orphan reveal' }] };
    const rows = describeHidden({ excluded: [{ id: 'orphan', reason: 'reveal-chapter-missing' }], droppedRelationships: [] }, bible);
    assert.deepEqual(rows, [{ label: 'Orphan reveal', value: 'Reveal chapter is missing' }]);
});

test('trimming rows cover a whole-chapter selection and a trimmed Summarize', () => {
    const { context, prompt } = fixture();
    const whole = describePrompt({
        ...prompt, proseSpan: { sentWords: 0, totalWords: 20, beforeWords: 0, afterWords: 0, wholeChapterSelected: true },
    }, context);
    assert.ok(whole.trimming.some(({ value }) => value === 'The whole chapter is already in the selection.'));
    assert.ok(!whole.trimming.some(({ label }) => /before|after/.test(label)));

    const summary = describePrompt({
        ...prompt, action: 'summarize', trimmed: true,
        proseSpan: { sentWords: 50, totalWords: 100, beforeWords: 0, afterWords: 0, wholeChapterSelected: false },
        summary: { sentWords: 50, totalWords: 100, trimmed: true },
    }, context);
    assert.ok(summary.trimming.some(({ label, value }) => label === 'Summary scope'
        && value === 'Summary of the last 50 of 100 words — the chapter was too long to send in full.'));
});
