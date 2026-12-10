import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectContext } from '../../extension/lib/retrieval.js';
import { listLorebooks, loadAttachedLore } from '../../extension/lib/worldinfo.js';
import { syntheticInput } from './fixtures/load.js';

function mockHost(t, names, fetchContents, substituteParams = (key) => key) {
    const old = globalThis.SillyTavern;
    const headers = { 'X-CSRF-Token': 'fixture-token', 'Content-Type': 'application/json' };
    const unexpected = () => { throw new Error('World Info mutation or cached read'); };
    globalThis.SillyTavern = { getContext: () => ({
        getWorldInfoNames: () => names,
        getRequestHeaders: () => headers,
        substituteParams,
        loadWorldInfo: unexpected,
        saveWorldInfo: unexpected,
        updateWorldInfoList: unexpected,
        getWorldInfoPrompt: unexpected,
    }) };
    t.after(() => {
        if (old === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = old;
    });
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        calls.push({ url, ...init });
        return fetchContents(url, init.body === undefined ? null : JSON.parse(init.body));
    });
    return { calls, headers };
}

test('fresh World Info loads use the context headers and no-store read routes', async (t) => {
    const { calls, headers } = mockHost(t, ['Harbour', 'Harbour'], () =>
        Response.json({ entries: { 4: { content: 'A fact.', constant: true } } }));
    assert.deepEqual(listLorebooks(), ['Harbour']);
    const result = await loadAttachedLore(['Harbour']);
    assert.equal(result.books[0].entries[4].uid, 4);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(calls, [{
        url: '/api/worldinfo/get', method: 'POST', headers, body: '{"name":"Harbour"}', cache: 'no-store',
    }]);
});

test('unlisted names never fetch the dummy, and HTTP and malformed reads fail individually', async (t) => {
    const { calls } = mockHost(t, ['Bad status', 'Bad shape', 'Bad JSON', 'Bad entry'], (_url, { name }) => {
        if (name === 'Bad status') return new Response(null, { status: 503 });
        if (name === 'Bad shape') return Response.json({ entries: [] });
        if (name === 'Bad JSON') return new Response('invalid JSON');
        if (name === 'Bad entry') return Response.json({ entries: { 0: { content: false } } });
        return Response.json({ entries: {} });
    });
    const result = await loadAttachedLore(['Unlisted', 'Bad status', 'Bad shape', 'Bad JSON', 'Bad entry']);
    assert.deepEqual(result.books, []);
    assert.deepEqual(result.failures, [
        { name: 'Unlisted', reason: 'missing' },
        { name: 'Bad status', reason: 'http' },
        { name: 'Bad shape', reason: 'malformed' },
        { name: 'Bad JSON', reason: 'malformed' },
        { name: 'Bad entry', reason: 'malformed' },
    ]);
    assert.ok(calls.every(({ body }) => !body.includes('Unlisted')));
});

test('one fresh inventory distinguishes an empty book from a book removed in another tab', async (t) => {
    const { calls } = mockHost(t, ['Deleted', 'Empty'], (url) => url.endsWith('/list')
        ? Response.json([{ file_id: 'Empty', name: 'An internal title' }])
        : Response.json({ entries: {} }));
    const result = await loadAttachedLore(['Deleted', 'Empty']);
    assert.deepEqual(result.failures, [{ name: 'Deleted', reason: 'missing' }]);
    assert.deepEqual(result.books.map(({ name, entries }) => ({ name, entries })), [{ name: 'Empty', entries: {} }]);
    assert.equal(calls.filter(({ url }) => url.endsWith('/list')).length, 1);
    assert.ok(calls.every(({ cache, method }) => cache === 'no-store' && method === 'POST'));
});

test('book hash ignores object key order and changes with content or substituted keys', async (t) => {
    let entry = { uid: 7, content: 'A fact.', key: ['{{char}}'], selective: true };
    let character = 'Mara';
    mockHost(t, ['Harbour'], () => Response.json({ entries: { 7: entry } }),
        (key) => key === '{{char}}' ? character : key);
    const load = async () => (await loadAttachedLore(['Harbour'])).books[0];
    const first = await load();
    assert.deepEqual(first.entries[7].key, ['Mara']);
    entry = { selective: true, key: ['{{char}}'], content: 'A fact.', uid: 7 };
    assert.equal((await load()).hash, first.hash);
    entry.content = 'An edited fact.';
    const edited = await load();
    assert.notEqual(edited.hash, first.hash);
    character = 'Tomas';
    assert.notEqual((await load()).hash, edited.hash);
});

test('empty macro results and trailing empty keys are dropped without activating unmatched entries', async (t) => {
    mockHost(t, ['Harbour'], () => Response.json({ entries: {
        0: { key: ['{{char}}'], content: 'empty macro' },
        1: { key: ['unmatched', ''], content: 'trailing empty' },
        2: { key: ['Mara'], keysecondary: [' ', '{{char}}'], selective: true, content: 'primary match' },
        3: { key: ['/{{char}}/i'], constant: true, content: 'regex' },
    } }), (key) => key === '{{char}}' || key === '/{{char}}/i' ? '' : key);
    const { books } = await loadAttachedLore(['Harbour']);
    assert.deepEqual(books[0].entries[0].key, []);
    assert.deepEqual(books[0].entries[1].key, ['unmatched']);
    assert.deepEqual(books[0].entries[2].keysecondary, []);

    const context = selectContext(syntheticInput({ text: 'Mara waited.', entries: [], lore: books }));
    assert.deepEqual(context.tiers.lore.map(({ uid }) => uid), [2]);
    assert.ok(context.excluded.some(({ id, reason }) => id === 'Harbour#3' && reason === 'unsupported-regex'));
});

test('no attachments leave the SillyTavern context and its read routes untouched', async (t) => {
    const { calls } = mockHost(t, [], () => { throw new Error('unexpected request'); });
    assert.deepEqual(await loadAttachedLore([]), { books: [], failures: [] });
    assert.deepEqual(calls, []);
});
