import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    getChapterNavigationToken, getWorkspace, getWorkspaceGeneration, isChapterNavigationPending,
    loadRetrievalContext, openChapter, PreviousChapterReadError, resetWorkspace, resolveWorkspace,
    revalidatePreviousChapter, saveChapter, withChapterNavigation,
} from '../../extension/lib/session.js';
import { CH, E, bible, makeEntry } from './fixtures/load.js';

const projectId = '00000000-0000-4000-8000-000000000020';
const previous = CH.ch01;
const active = CH.ch02;
const earlierRevision = 'a'.repeat(64);
const savedRevision = 'b'.repeat(64);
const chapterPath = (id) => '/projects/' + projectId + '/chapters/' + id;

function deferred() {
    const { promise, resolve } = Promise.withResolvers();
    return { promise, resolve };
}

async function mount(t, open = active) {
    resetWorkspace();
    t.after(resetWorkspace);
    const settings = { lastChapterId: open };
    const context = {
        extensionSettings: { sillynovel: settings },
        getRequestHeaders: () => ({}),
        saveSettingsDebounced() {},
    };
    t.mock.method(globalThis, 'fetch', async (url, { method, cache }) => {
        const path = url.replace('/api/plugins/sillynovel', '');
        calls.push({ path, method, ...(cache ? { cache } : {}) });
        const overridden = intercept?.(path, method);
        if (overridden !== undefined) return overridden;

        switch (path) {
            case '/health': return Response.json({ ok: true });
            case '/projects': return Response.json({ projects: [{ id: projectId }] });
            case '/projects/' + projectId:
                return Response.json({
                    id: projectId,
                    chapters: [{ id: previous, title: 'Previous' }, { id: active, title: 'Active' }],
                });
            case '/projects/' + projectId + '/profile':
                return Response.json({ profile: {}, etag: earlierRevision });
            case '/projects/' + projectId + '/bible':
                return Response.json({ bible, etag: earlierRevision });
            case chapterPath(previous) + '/notes':
            case chapterPath(active) + '/notes':
                return Response.json({ content: '', etag: earlierRevision });
            case chapterPath(previous):
                assert.equal(method, 'GET');
                return Response.json({ id: previous, content: 'Mara waited.', etag: earlierRevision });
            case chapterPath(active):
                assert.equal(method, 'GET');
                return Response.json({ id: active, content: 'She slept.', etag: earlierRevision });
            default:
                throw new Error('Unrecognized stub route ' + path);
        }
    });
    const calls = [];
    let intercept;
    globalThis.SillyTavern = { getContext: () => context };
    globalThis.indexedDB = {
        open() {
            const request = { result: null };
            queueMicrotask(() => request.onsuccess());
            return request;
        },
    };
    t.after(() => {
        delete globalThis.SillyTavern;
        delete globalThis.indexedDB;
    });
    await resolveWorkspace();
    calls.length = 0;
    return { calls, settings, intercept(handler) { intercept = handler; } };
}

function input({ text = 'She slept.', entries = bible.entries, windowWords = 10 } = {}) {
    return {
        action: 'continue', chapterId: active, chapterOrder: [previous, active],
        texts: { [active]: text }, bible: { entries, lorebooks: [] }, settings: { windowWords },
    };
}

test('retrieval reads the predecessor once only when it can contribute', async (t) => {
    const { calls } = await mount(t);
    assert.equal((await loadRetrievalContext(input({ windowWords: 2 }))).previousChapterEtag, null);
    const hidden = makeEntry({ id: E.Mara, name: 'Mara', pinned: true, aiVisible: false });
    const allHidden = await loadRetrievalContext(input({ entries: [hidden] }));
    assert.equal(allHidden.selection.empty, false);
    assert.deepEqual(allHidden.selection.excluded, [{ id: E.Mara, reason: 'author-only' }]);
    assert.deepEqual(calls, []);

    const result = await loadRetrievalContext(input());
    assert.ok(result.selection.tiers.cast.includes(E.Mara));
    assert.equal(result.previousChapterEtag, earlierRevision);
    assert.deepEqual(calls, [{ path: chapterPath(previous), method: 'GET', cache: 'no-store' }]);
    assert.equal(getWorkspace().chapter.id, active);
});

function requestTarget(previousChapterId, previousChapterEtag) {
    return {
        generation: getWorkspaceGeneration(),
        navigationToken: getChapterNavigationToken(),
        chapterId: active,
        previousChapterId,
        previousChapterEtag,
    };
}

test('empty Bible does not fetch a previous chapter at build or confirm', async (t) => {
    const { calls } = await mount(t);
    const { selection, previousChapterEtag } = await loadRetrievalContext(input({ entries: [] }));
    assert.equal(selection.empty, true);
    const current = await revalidatePreviousChapter(requestTarget(selection.sources.previousChapterId, previousChapterEtag));
    assert.deepEqual(current, { etag: null, changed: false });
    assert.deepEqual(calls, []);
});

test('confirmation detects a newly saved predecessor revision on a fresh GET', async (t) => {
    const server = await mount(t);
    const { selection, previousChapterEtag } = await loadRetrievalContext(input());
    const fresh = requestTarget(selection.sources.previousChapterId, previousChapterEtag);
    assert.deepEqual(await revalidatePreviousChapter(fresh), { etag: earlierRevision, changed: false });
    server.intercept((path) => path === chapterPath(previous)
        ? Response.json({ id: previous, content: 'Changed in a separate session.', etag: savedRevision }) : undefined);
    assert.deepEqual(await revalidatePreviousChapter(fresh), { etag: savedRevision, changed: true });
    assert.deepEqual(server.calls.map(({ cache }) => cache), ['no-store', 'no-store', 'no-store']);
});

test('a failed confirmation read is retryable, and navigation supersedes an in-flight confirmation', async (t) => {
    const server = await mount(t);
    const target = requestTarget(previous, earlierRevision);
    server.intercept((path) => path === chapterPath(previous)
        ? Response.json({ error: 'try again' }, { status: 503 }) : undefined);
    await assert.rejects(revalidatePreviousChapter(target), (error) =>
        error instanceof PreviousChapterReadError && error.chapterId === previous && /try again/.test(error.message));
    const read = deferred();
    server.intercept((path) => path === chapterPath(previous) ? read.promise : undefined);
    const confirming = revalidatePreviousChapter(target);
    server.intercept(undefined);
    await openChapter(previous);
    await openChapter(active);
    read.resolve(Response.json({ id: previous, content: 'Mara waited.', etag: earlierRevision }));
    assert.equal(await confirming, null);
    assert.equal(await revalidatePreviousChapter({ ...target, previousChapterId: null }), null);
});

test('a loaded empty predecessor ends the read with no contributing revision', async (t) => {
    const server = await mount(t);
    server.intercept((path) => path === chapterPath(previous)
        ? Response.json({ id: previous, content: '', etag: earlierRevision }) : undefined);
    const result = await loadRetrievalContext(input());
    assert.equal(result.selection.sources.previousChapterId, null);
    assert.equal(result.selection.needsText, null);
    assert.equal(result.previousChapterEtag, null);
    assert.deepEqual(server.calls, [{ path: chapterPath(previous), method: 'GET', cache: 'no-store' }]);
});

test('a failed required read is retryable and successful retry reads again', async (t) => {
    const server = await mount(t);
    server.intercept((path) => path === chapterPath(previous)
        ? Response.json({ error: 'temporary failure' }, { status: 503 }) : undefined);
    await assert.rejects(loadRetrievalContext(input()), (error) =>
        error instanceof PreviousChapterReadError && error.chapterId === previous && /temporary failure/.test(error.message));
    server.intercept(undefined);
    assert.equal((await loadRetrievalContext(input())).previousChapterEtag, earlierRevision);
    assert.equal(server.calls.length, 2);
});

test('a predecessor read waits for its save and uses the captured inputs', async (t) => {
    const server = await mount(t, previous);
    const write = deferred();
    server.intercept((path, method) => {
        if (path !== chapterPath(previous)) return undefined;
        if (method === 'PUT') return write.promise;
        return Response.json({ id: previous, content: 'Tomas waited.', etag: savedRevision });
    });

    const saving = saveChapter('Tomas waited.');
    await openChapter(active);
    server.calls.length = 0;

    const snapshot = input();
    const selecting = loadRetrievalContext(snapshot);
    assert.deepEqual(server.calls, []);
    snapshot.chapterOrder.reverse();
    snapshot.texts[active] = 'Rose slept.';
    write.resolve(Response.json({ id: previous, etag: savedRevision }));
    await saving;

    const result = await selecting;
    assert.equal(result.previousChapterEtag, savedRevision);
    assert.ok(result.selection.tiers.cast.includes(E.Tomas));
    assert.ok(!result.selection.tiers.cast.includes(E.Rose));
    assert.deepEqual(server.calls, [{ path: chapterPath(previous), method: 'GET', cache: 'no-store' }]);
});

test('the chapter read barrier waits for a successor PUT registered while waiting', async (t) => {
    const server = await mount(t, previous);
    const first = deferred();
    const second = deferred();
    const secondStarted = deferred();
    let puts = 0;
    server.intercept((path, method) => {
        if (path !== chapterPath(previous)) return undefined;
        if (method === 'GET') return Response.json({ id: previous, content: 'second', etag: savedRevision });
        puts += 1;
        if (puts === 1) return first.promise;
        secondStarted.resolve();
        return second.promise;
    });
    const firstSave = saveChapter('first');
    const secondSave = firstSave.then(() => saveChapter('second'));
    const reopening = openChapter(previous);
    first.resolve(Response.json({ id: previous, etag: 'c'.repeat(64) }));
    await secondStarted.promise;

    assert.deepEqual(server.calls.filter(({ path }) => path === chapterPath(previous)).map(({ method }) => method), ['PUT', 'PUT']);
    second.resolve(Response.json({ id: previous, etag: savedRevision }));
    await secondSave;
    assert.equal((await reopening).content, 'second');
    assert.deepEqual(server.calls.filter(({ path }) => path === chapterPath(previous)).map(({ method }) => method), ['PUT', 'PUT', 'GET']);
});

test('a held navigation flush supersedes an old read and blocks new reads', async (t) => {
    const server = await mount(t);
    const read = deferred();
    const flush = deferred();
    server.intercept((path) => path === chapterPath(previous) ? read.promise : undefined);
    const selecting = loadRetrievalContext(input());
    const navigating = withChapterNavigation(async () => {
        await flush.promise;
        throw new Error('save refused');
    });
    read.resolve(Response.json({ error: 'stale error' }, { status: 503 }));
    assert.equal(await selecting, null);
    assert.equal(await loadRetrievalContext(input()), null);
    assert.ok(isChapterNavigationPending());
    assert.equal(server.calls.length, 1);

    flush.resolve();
    await assert.rejects(navigating, /save refused/);
    assert.equal(isChapterNavigationPending(), false);
    server.intercept(undefined);
    assert.ok(await loadRetrievalContext(input()));
    assert.equal(server.calls.length, 2);
});

test('the latest click owns the transition even if an older flush finishes first', async (t) => {
    const server = await mount(t);
    const firstFlush = deferred();
    const secondFlush = deferred();
    const first = withChapterNavigation(async (token) => {
        await firstFlush.promise;
        return openChapter(previous, token);
    });
    const second = withChapterNavigation(async (token) => {
        await secondFlush.promise;
        return openChapter(active, token);
    });

    firstFlush.resolve();
    assert.equal(await first, null);
    assert.ok(isChapterNavigationPending());
    assert.deepEqual(server.calls, []);
    secondFlush.resolve();
    assert.equal((await second).chapter.id, active);
    assert.equal(isChapterNavigationPending(), false);
    assert.ok(!server.calls.some(({ path }) => path === chapterPath(previous)));
});

test('a read started before switching away and back cannot render into the returned chapter', async (t) => {
    const server = await mount(t);
    const read = deferred();
    server.intercept((path) => path === chapterPath(previous) ? read.promise : undefined);
    const selecting = loadRetrievalContext(input());
    server.intercept(undefined);
    await openChapter(previous);
    await openChapter(active);
    read.resolve(Response.json({ id: previous, content: 'Mara waited.', etag: earlierRevision }));
    assert.equal(await selecting, null);
    assert.equal(getWorkspace().chapter.id, active);
});
