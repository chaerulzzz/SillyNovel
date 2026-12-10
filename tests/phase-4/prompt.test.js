import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACTIONS, buildPrompt, expandForDisplay, PROMPT_RECIPE_VERSION } from '../../extension/lib/generate.js';
import { selectContext } from '../../extension/lib/retrieval.js';
import { CH, filler, makeEntry, words } from './fixtures/load.js';

function stubHost(t, { size = 32000, model = 'checkpoint-6', count = (text) => words(text).length } = {}) {
    const calls = [];
    const original = globalThis.SillyTavern;
    const host = {
        mainApi: 'textgenerationwebui',
        get maxContext() { return size; },
        getTokenizerModel: () => model,
        getTokenCountAsync: async (text) => {
            calls.push({ text, model });
            return count(text);
        },
        substituteParams: (text) => text.replaceAll('{{user}}', 'Author'),
    };
    globalThis.SillyTavern = { getContext: () => host };
    t.after(() => {
        if (original === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = original;
    });
    return {
        calls,
        setSize(value) { size = value; },
        setModel(value) { model = value; },
    };
}

function selectedContext(action, manuscript, entries, chapterId = CH.ch03, selection) {
    return selectContext({
        action, chapterId, chapterOrder: [CH.ch01, CH.ch02, CH.ch03],
        texts: { [CH.ch01]: '', [CH.ch02]: '', [CH.ch03]: '', [chapterId]: manuscript },
        selection, bible: { entries, lorebooks: [] },
    });
}

const story = (prompt) => prompt.messages.find(({ content }) => content.startsWith('[ESTABLISHED STORY STATE]\n'));
const prose = (prompt) => prompt.blocks.find(({ label }) => label === 'MANUSCRIPT');

test('the allowlisted story block respects visibility for every action and Copy prompt', async (t) => {
    stubHost(t, { model: 'leak-matrix' });
    const manuscript = 'Mara waits.';
    const range = { start: 0, end: 4 };
    const entries = [
        makeEntry({
            id: 'mara', name: 'Mara', aliases: ['SharedAlias'], description: 'Visible fact for {{user}}.',
            relationships: [{ targetId: 'hidden', label: 'private-relationship-label' }],
        }),
        makeEntry({
            id: 'hidden', name: 'PrivateName', aliases: ['SharedAlias', 'PrivateAlias'],
            description: 'PrivateDescription', knowledgeNote: 'PrivateKnowledge', aiVisible: false, pinned: true,
        }),
        makeEntry({
            id: 'gated', type: 'rule', name: 'RevealName', aliases: ['Mara'], description: 'RevealFact',
            knowledgeNote: 'RevealKnowledge', revealAfter: CH.ch02, pinned: true,
        }),
    ];

    for (const chapterId of [CH.ch01, CH.ch02, CH.ch03]) {
        for (const action of Object.keys(ACTIONS)) {
            const context = selectedContext(action, manuscript, entries, chapterId, range);
            const prompt = await buildPrompt(action, {
                manuscript, selection: 'Mara', selectionRange: range, profile: { voice: 'Clear' }, context,
            });
            const display = expandForDisplay(prompt.messages);
            const both = JSON.stringify([prompt.messages, display, prompt.retrieval]);
            assert.doesNotMatch(both, /PrivateName|PrivateAlias|PrivateDescription|PrivateKnowledge|private-relationship-label/, action);
            assert.equal(both.includes('RevealFact'), chapterId === CH.ch03, action);
            assert.equal(both.includes('RevealName'), chapterId === CH.ch03, action);
            assert.equal(both.includes('RevealKnowledge'), chapterId === CH.ch03, action);
            assert.equal(story(prompt)?.role, 'system', action);
            assert.equal(prompt.messages[1], story(prompt), action);
            assert.match(display[1].content, /Visible fact for Author/);
            assert.match(story(prompt).content, /SharedAlias/);
        }
    }
});

test('protected refusals expose measured counts and only hidden identifiers for every action', async (t) => {
    stubHost(t, { size: 1500, model: 'protected' });
    const manuscript = `Mara ${filler(800)}`;
    const range = { start: 0, end: 4 };
    const entries = [
        makeEntry({ id: 'first', name: 'AVisible', description: 'Short fact.', pinned: true,
            relationships: [{ targetId: 'hidden', label: 'PrivateRelationship' }] }),
        makeEntry({ id: 'overflow', name: 'BOverflow', description: filler(600), pinned: true }),
        makeEntry({ id: 'later', name: 'CLater', description: 'A later entry.', pinned: true }),
        makeEntry({ id: 'cast', name: 'Mara' }),
        makeEntry({ id: 'hidden', name: 'PrivatePin', aiVisible: false, pinned: true,
            aliases: ['PrivateAlias'], description: 'PrivateDescription', knowledgeNote: 'PrivateKnowledge' }),
    ];
    for (const action of Object.keys(ACTIONS)) {
        const context = selectedContext(action, manuscript, entries, CH.ch03, range);
        await assert.rejects(buildPrompt(action, { manuscript, selection: 'Mara', selectionRange: range, context }), (error) => {
            assert.equal(error.kind, 'budget');
            assert.match(error.message, /AVisible, BOverflow, CLater, Mara/);
            assert.doesNotMatch(error.message, /PrivatePin/);
            assert.equal(error.budget.recipeVersion, PROMPT_RECIPE_VERSION);
            assert.deepEqual(error.budget.refusal, { kind: 'protected', entries: [
                { id: 'first', name: 'AVisible', tier: 'pinned', tokens: 7 },
                { id: 'overflow', name: 'BOverflow', tier: 'pinned', tokens: 602 },
                { id: 'later', name: 'CLater', tier: 'pinned', tokens: null },
                { id: 'cast', name: 'Mara', tier: 'cast', tokens: null },
            ] });
            assert.deepEqual(error.budget.hidden, [{ id: 'hidden', reason: 'author-only' }]);
            assert.deepEqual(error.budget.droppedRelationships, [{ from: 'first', targetId: 'hidden', reason: 'hidden-target' }]);
            assert.doesNotMatch(JSON.stringify(error.budget), /PrivatePin|PrivateAlias|PrivateDescription|PrivateKnowledge|PrivateRelationship/);
            return true;
        });
    }
});

test('empty-Bible Continue keeps the Phase 3 prompt, framing, and refusal behavior', async (t) => {
    const host = stubHost(t, { model: 'legacy-continue' });
    const manuscript = 'Mara closed the gate.';
    const context = selectedContext('continue', manuscript, []);
    const prompt = await buildPrompt('continue', { manuscript, context });
    assert.deepEqual(prompt.messages, [
        { role: 'user', content: '[MANUSCRIPT]\nMara closed the gate.' },
        { role: 'system', content: '[CURRENT WRITING INSTRUCTION]\nContinue this chapter from exactly where it stops, in the same voice, tense and point of view. Write the next passage only.' },
        { role: 'system', content: '[OUTPUT CONTRACT]\nReply with the continuation prose only. No preamble, no commentary, no headings, no quotation marks around the whole reply, and no restatement of what came before. Begin exactly where the manuscript stops.' },
    ]);
    assert.equal(prompt.framingTokens, 60);
    for (const label of ['CURRENT WRITING INSTRUCTION', 'OUTPUT CONTRACT']) {
        assert.equal(prompt.blocks.find((block) => block.label === label).tokens, undefined);
    }
    assert.equal(prompt.inputTokens, 64);
    assert.equal(host.calls.length, 2);
    assert.equal(context.needsText, null);

    await assert.rejects(buildPrompt('continue', { context }), {
        kind: 'empty', message: 'There is no manuscript yet. Write a line or two first.',
    });
    host.setSize(768);
    await assert.rejects(buildPrompt('continue', { manuscript, context }), {
        kind: 'budget',
        message: 'There is no room to send this chapter: the reply reserve (512 tokens) leaves nothing inside the context size (768 tokens). Lower the response length or raise the context size in your API settings.',
    });
    host.setSize(825);
    await assert.rejects(buildPrompt('continue', { manuscript, context }), {
        kind: 'budget',
        message: 'There is no room left for the chapter: the reply reserve (512 tokens) and the instructions leave nothing inside the context size (825 tokens). Try to lower the response length, or raise the context size in your API settings.',
    });
});

test('empty-Bible Continue still refuses when the shortest measured tail cannot fit', async (t) => {
    const host = stubHost(t, {
        size: 829, model: 'legacy-unfittable',
        count: (text) => text.includes('[OUTPUT CONTRACT]') ? 60 : 1000,
    });
    await assert.rejects(buildPrompt('continue', { manuscript: filler(40) }), {
        kind: 'budget',
        message: 'This chapter will not fit: even its last 1 tokens of room cannot be filled safely. Lower the response length or raise the context size in your API settings.',
    });
    assert.equal(host.calls.length, 5);
});

test('empty Phase 4 actions omit the story block and keep token arithmetic', async (t) => {
    stubHost(t, { model: 'no-story' });
    for (const action of ['rewrite', 'expand', 'summarize', 'brainstorm']) {
        const prompt = await buildPrompt(action, { manuscript: 'First. Second. Third.', selection: 'Second.' });
        assert.equal(story(prompt), undefined);
        for (const label of ['CURRENT WRITING INSTRUCTION', 'OUTPUT CONTRACT']) {
            const message = prompt.messages.find(({ content }) => content.startsWith(`[${label}]\n`));
            assert.equal(prompt.blocks.find((block) => block.label === label).tokens, words(message.content).length);
        }
        assert.ok(prompt.blocks.filter(({ included }) => !included).every(({ tokens }) => tokens === null));
        const measured = prompt.messages.reduce((sum, { content }) => sum + words(content).length, 0);
        assert.equal(prompt.inputTokens, measured, action);
    }
});

test('Rewrite and Expand preserve original selection offsets and spill at the chapter edge', async (t) => {
    stubHost(t, { model: 'around-selection', size: 1050 });
    const selection = 'Revise these words.';
    const manuscript = `${selection} ${filler(400, 'far')} ${filler(100, 'before')} ${selection} ${filler(140, 'after')}`;
    const start = manuscript.lastIndexOf(selection);
    for (const action of ['rewrite', 'expand']) {
        const explicit = await buildPrompt(action, { manuscript, selection, selectionRange: { start, end: start + selection.length } });
        assert.match(prose(explicit).content, /before.*Revise these words.*after/);
        assert.equal(explicit.proseSpan.beforeWords, words(manuscript.slice(explicit.retrieval.prose.start, start)).length);
        assert.equal(explicit.proseSpan.afterWords, words(manuscript.slice(start + selection.length, explicit.retrieval.prose.end)).length);
        assert.ok(explicit.proseSpan.beforeWords > 0 && explicit.proseSpan.afterWords > 0, action);
        const implicit = await buildPrompt(action, { manuscript, selection });
        assert.match(prose(implicit).content, /^Revise these words\. far/);
        assert.doesNotMatch(prose(implicit).content, /after/);
    }
});

test('a selection can leave no manuscript context without refusing the action', async (t) => {
    stubHost(t, { model: 'selection-only', size: 1150 });
    const selection = filler(200, 'selected');
    const manuscript = `${filler(100, 'before')} ${selection} ${filler(100, 'after')}`;
    for (const action of ['rewrite', 'expand']) {
        const prompt = await buildPrompt(action, { manuscript, selection });
        assert.equal(prose(prompt).included, false);
        assert.equal(prose(prompt).reason, 'no room beside the selection');
        assert.equal(prompt.trimmed, true);
        assert.ok(!prompt.messages.some(({ content }) => content.startsWith('[MANUSCRIPT]\n')));
        assert.equal(prompt.inputTokens, prompt.messages.reduce((n, { content }) => n + words(content).length, 0));
    }
});

test('selecting the whole chapter omits manuscript without marking it trimmed, while leaving a trailing newline keeps it', async (t) => {
    stubHost(t, { model: 'whole-selection', size: 32000 });
    const full = 'First sentence. Second sentence.';
    const withNewline = `${full}\n`;
    for (const action of ['rewrite', 'expand']) {
        const whole = await buildPrompt(action, {
            manuscript: full, selection: full, selectionRange: { start: 0, end: full.length },
        });
        assert.equal(prose(whole).included, false, action);
        assert.equal(prose(whole).reason, 'the whole chapter is already in [SELECTION]', action);
        assert.equal(whole.trimmed, false, action);
        assert.deepEqual(whole.proseSpan, {
            sentWords: 0, totalWords: words(full).length, beforeWords: 0, afterWords: 0, wholeChapterSelected: true,
        });
        assert.ok(!whole.messages.some(({ content }) => content.startsWith('[MANUSCRIPT]\n')), action);
        assert.equal(whole.inputTokens, whole.messages.reduce((n, { content }) => n + words(content).length, 0), action);

        const trailing = await buildPrompt(action, {
            manuscript: withNewline, selection: full, selectionRange: { start: 0, end: full.length },
        });
        assert.equal(prose(trailing).included, true, action);
        assert.equal(prose(trailing).content, withNewline, action);
        assert.equal(trailing.trimmed, false, action);
        assert.ok(trailing.messages.some(({ content }) => content === `[MANUSCRIPT]\n${withNewline}`), action);
    }
});

test('Summarize records whole-chapter or whole-word tail metadata', async (t) => {
    const host = stubHost(t, { model: 'summary' });
    const manuscript = `${filler(600, 'first')} ${filler(100, 'last')}`;
    const whole = await buildPrompt('summarize', { manuscript });
    assert.deepEqual(whole.summary, { sentWords: 700, totalWords: 700, trimmed: false });
    host.setSize(1050);
    const tail = await buildPrompt('summarize', { manuscript });
    assert.deepEqual(tail.summary, { sentWords: words(prose(tail).content).length, totalWords: 700, trimmed: true });
    assert.ok(manuscript.endsWith(prose(tail).content));
    assert.ok(['first', 'last'].includes(words(prose(tail).content)[0]));
});

test('story token counts are reused on a warm build and refreshed for another tokenizer', async (t) => {
    const host = stubHost(t, { model: 'cache-A' });
    const manuscript = 'Rain fell.';
    const context = selectedContext('continue', manuscript, [
        makeEntry({ id: 'cache', name: 'CacheFixture', pinned: true, description: 'A fact to count.' }),
    ]);
    const countStory = () => host.calls.filter(({ text }) => text.includes('CacheFixture')).length;
    await buildPrompt('continue', { manuscript, context });
    assert.equal(countStory(), 1);
    await buildPrompt('continue', { manuscript, context });
    assert.equal(countStory(), 1);
    host.setModel('cache-B');
    await buildPrompt('continue', { manuscript, context });
    assert.equal(countStory(), 2);
});

const loreBlock = (prompt) => prompt.blocks.find(({ label }) => label === 'LORE');
const loreMessage = (prompt) => prompt.messages.find(({ content }) => content.startsWith('[LORE]\n'));

function loreContext(manuscript, { entries = [], books = [], attached = books.map(({ name }) => name) } = {}) {
    return selectContext({
        action: 'continue', chapterId: CH.ch01, chapterOrder: [CH.ch01], texts: { [CH.ch01]: manuscript },
        bible: { entries, lorebooks: attached }, lore: books,
    });
}

function loreBook(entries) {
    return { name: 'Fixture Lore', entries: Object.fromEntries(entries.map((entry, uid) => [uid, { uid, ...entry }])) };
}

test('LORE is a content-only system message after story state, with counted separators', async (t) => {
    stubHost(t, { model: 'lore-characters', count: (text) => text.length });
    const manuscript = 'The beacon is lit.';
    const context = loreContext(manuscript, {
        entries: [
            makeEntry({ id: 'pinned-story', name: 'Pinned Story', pinned: true }),
            makeEntry({ id: 'hidden-story', name: 'Private Alias', aiVisible: false, pinned: true, description: 'A matched lore fact.' }),
        ],
        books: [loreBook([
            { constant: true, comment: 'Excluded metadata', content: 'A constant lore fact.' },
            { key: ['beacon'], comment: 'Another hidden comment', content: 'A matched lore fact.' },
        ])],
    });
    const prompt = await buildPrompt('continue', { manuscript, context });
    assert.equal(prompt.messages.indexOf(loreMessage(prompt)), prompt.messages.indexOf(story(prompt)) + 1);
    assert.doesNotMatch(story(prompt).content, /Private Alias|A matched lore fact/);
    assert.deepEqual(loreMessage(prompt), { role: 'system', content: '[LORE]\nA constant lore fact.\n\nA matched lore fact.' });
    assert.equal(loreBlock(prompt).tokens, loreMessage(prompt).content.length);
    assert.equal(prompt.inputTokens, prompt.messages.reduce((sum, { content }) => sum + content.length, 0));
});

test('direct story matches take the optional cap before lore', async (t) => {
    stubHost(t, { model: 'lore-cap', size: 1024 });
    const manuscript = 'The beacon is lit.';
    const context = loreContext(manuscript, {
        entries: [makeEntry({ id: 'direct-beacon', name: 'beacon', type: 'object', description: filler(40) })],
        books: [loreBook([{ constant: true, content: filler(45, 'lore') }])],
    });
    const prompt = await buildPrompt('continue', { manuscript, context });
    assert.ok(story(prompt));
    assert.equal(loreMessage(prompt), undefined);
    assert.deepEqual(prompt.retrieval.included.map(({ id, tier }) => [id, tier]), [['direct-beacon', 'direct']]);
    assert.deepEqual(prompt.retrieval.excluded, [{ id: 'Fixture Lore#0', tier: 'lore', reason: 'optional-cap', tokens: 46 }]);
    assert.ok(prompt.retrieval.optionalTokens <= prompt.retrieval.optionalCapTokens);
    assert.equal(loreBlock(prompt).reason, 'all activated lore exceeded the optional cap');
});

test('the LORE block distinguishes absent, failed and inactive attachments', async (t) => {
    stubHost(t, { model: 'lore-reasons' });
    const manuscript = 'Dark sea.';
    const cases = [
        [{}, 'no lorebooks attached'],
        [{ attached: ['Missing'] }, 'every attached lorebook failed to load'],
        [{ books: [loreBook([{ key: ['lighthouse'], content: 'A fact.' }])] }, 'no lore activated'],
    ];
    for (const [options, reason] of cases) {
        const context = loreContext(manuscript, options);
        const prompt = await buildPrompt('continue', { manuscript, context });
        assert.equal(loreMessage(prompt), undefined, reason);
        assert.equal(loreBlock(prompt).reason, reason);
        assert.equal(loreBlock(prompt).tokens, null, reason);
        assert.equal(prompt.retrieval?.path, reason === 'no lorebooks attached' ? undefined : 'phase4', reason);
    }
});
