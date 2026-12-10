/**
 * Zero-cost browser harness. Run in an authenticated tab with the workspace
 * closed. Uses a fake project and stubs every SillyNovel request in this tab.
 */
(async () => {
    const base = '/scripts/extensions/third-party/sillynovel-writing/lib/';
    const { openPanel, closePanel, isPanelOpen } = await import(base + 'panel.js');
    const { getWorkspace } = await import(base + 'session.js');
    const { autoSaveBible } = await import(base + 'bible-view.js');
    if (isPanelOpen()) throw new Error('Close the workspace before running this harness.');

    const projectId = crypto.randomUUID();
    const activeId = crypto.randomUUID();
    const previousId = crypto.randomUUID();
    const entryId = crypto.randomUUID();
    const projectPath = '/projects/' + projectId;
    const previousPath = projectPath + '/chapters/' + previousId;
    const activePath = projectPath + '/chapters/' + activeId;
    const etag = 'a'.repeat(64);
    const secondRevision = 'b'.repeat(64);
    const sentinel = 'checkpoint-six-story-fact';
    const defaultInspectorNote = 'This is the prompt SillyNovel assembles, with macros expanded the way '
        + 'SillyTavern expands them on the way out. Time and chance macros re-roll every time, so this '
        + 'is a faithful sample rather than a byte-for-byte copy, and SillyTavern applies provider '
        + 'formatting after this point. Building it costs no model request. Block order is a tunable; '
        + 'the labels are not.';
    const chapters = [{ id: previousId, title: 'Previous' }, { id: activeId, title: 'Current' }];
    const fakeSettings = { lastProjectId: projectId, lastChapterId: activeId };
    const manuscript = 'Mara waited below the balcony. '.repeat(295);
    let storedBible = { schemaVersion: 1, lorebooks: [], entries: [{
        id: entryId, type: 'character', name: 'Mara', aliases: [], description: sentinel, pinned: true,
        relationships: [], knowledgeNote: '', aiVisible: true, revealAfter: null,
    }] };
    let revision = etag;
    let contextSize = 14000;
    let notes = '';
    let releaseHeld;
    let corrupt = false;
    let previousReads = 0;
    let predecessorOverride;
    const generated = [];
    const results = [];
    const realFetch = window.fetch;
    const realGetContext = SillyTavern.getContext;

    const query = (panel, name) => panel.querySelector('.sillynovel-' + name);
    const run = (panel, action) => panel.querySelector('.sillynovel-action[data-action="' + action + '"]');
    const actionNote = (panel) => query(panel, 'action-note');
    const check = (name, condition) => {
        results.push({ case: name, result: condition ? 'PASS' : 'FAIL' });
        if (!condition) throw new Error(name);
    };
    async function until(predicate, description) {
        const deadline = Date.now() + 5000;
        while (!predicate()) {
            if (Date.now() > deadline) throw new Error('Timed out waiting for ' + description);
            await new Promise((resolve) => setTimeout(resolve, 15));
        }
    }
    async function mount() {
        const panel = await openPanel();
        await until(() => panel && !query(panel, 'workspace-ready').hidden, 'workspace');
        return panel;
    }
    async function preflight(panel) {
        run(panel, 'continue').click();
        await until(() => !query(panel, 'preflight').hidden, 'cost preflight');
    }
    async function confirm(panel) {
        query(panel, 'preflight-confirm').click();
        await until(() => !run(panel, 'continue').disabled, 'released action controls');
    }

    SillyTavern.getContext = () => {
        const original = realGetContext.call(SillyTavern);
        return {
            ...original,
            extensionSettings: { ...original.extensionSettings, sillynovel: fakeSettings },
            saveSettingsDebounced() {},
            mainApi: 'textgenerationwebui',
            maxContext: contextSize,
            getTokenizerModel: () => projectId,
            getTokenCountAsync: async (text) => text.length,
            generateRaw: async ({ prompt }) => {
                generated.push(prompt);
                return 'Stubbed text.';
            },
        };
    };

    window.fetch = (input, init) => {
        const prefix = '/api/plugins/sillynovel';
        if (typeof input !== 'string' || !input.startsWith(prefix + '/')) {
            return realFetch.call(window, input, init);
        }
        const path = input.slice(prefix.length);
        const method = init?.method ?? 'GET';
        if (method === 'PUT' && path === projectPath + '/bible') {
            storedBible = JSON.parse(init.body).bible;
            return Promise.resolve(Response.json({ bible: storedBible, etag }));
        }
        if (method === 'PUT' && path === activePath + '/notes') {
            notes = JSON.parse(init.body).content;
            return Promise.resolve(Response.json({ content: notes, etag }));
        }
        if (method !== 'GET') throw new Error('Unexpected fake workspace write: ' + method + ' ' + path);
        if (path === previousPath) {
            previousReads += 1;
            const response = predecessorOverride?.() ?? Response.json({ id: previousId, content: 'Mara waited.', etag: revision });
            return Promise.resolve(response);
        }
        if (path === projectPath + '/bible' && corrupt) {
            return Promise.resolve(Response.json({ error: 'corrupt bible' }, { status: 500 }));
        }
        const routes = {
            '/health': { ok: true },
            '/projects': { projects: [{ id: projectId, title: 'Prompt harness' }] },
            [projectPath]: { id: projectId, chapters },
            [projectPath + '/profile']: { profile: {}, etag },
            [projectPath + '/bible']: { bible: storedBible, etag },
            [activePath]: { id: activeId, content: manuscript, etag },
            [activePath + '/notes']: { content: notes, etag },
        };
        if (!Object.hasOwn(routes, path)) throw new Error('Missing fake workspace route: ' + path);
        return Promise.resolve(Response.json(routes[path]));
    };

    try {
        let panel = await mount();
        query(panel, 'inspector-toggle').click();
        await until(() => query(panel, 'inspector-wire').textContent.includes(sentinel), 'rendered Story Bible fact');

        query(panel, 'bible-toggle').click();
        query(panel, 'bible-entry').click();
        await preflight(panel);
        const hidden = query(panel, 'bible-hidden');
        hidden.checked = true;
        hidden.dispatchEvent(new Event('change', { bubbles: true }));
        check('visibility edit invalidates Inspector and clears Copy prompt',
            !query(panel, 'inspector-stale').hidden && query(panel, 'inspector-copy').disabled
            && !query(panel, 'inspector-wire').textContent.includes(sentinel));
        check('Bible edit resets expanded Inspector note to default',
            query(panel, 'inspector-note').textContent === defaultInspectorNote);
        const reads = previousReads;
        await confirm(panel);
        check('a visibility edit while preflight is open refuses before the revision read',
            generated.length === 0 && previousReads === reads && /Story Bible/.test(actionNote(panel).textContent));

        hidden.checked = false;
        hidden.dispatchEvent(new Event('change', { bubbles: true }));
        await preflight(panel);
        getWorkspace().project.chapters.reverse();
        await confirm(panel);
        check('chapter order changes invalidate confirmation',
            generated.length === 0 && /chapter order/.test(actionNote(panel).textContent));
        getWorkspace().project.chapters.reverse();

        await preflight(panel);
        const holdForEdit = Promise.withResolvers();
        releaseHeld = holdForEdit.resolve;
        const readsBeforeEdit = previousReads;
        predecessorOverride = () => holdForEdit.promise;
        query(panel, 'preflight-confirm').click();
        await until(() => previousReads > readsBeforeEdit, 'held read before Bible edit');
        const description = query(panel, 'bible-description');
        description.value = 'An unsaved edit.';
        description.dispatchEvent(new Event('input', { bubbles: true }));
        holdForEdit.resolve(Response.json({ id: previousId, content: 'Mara waited.', etag: revision }));
        await until(() => !run(panel, 'continue').disabled, 'Bible edit release');
        predecessorOverride = undefined;
        check('an unsaved Bible edit during the revision read refuses the send',
            generated.length === 0 && /Story Bible/.test(actionNote(panel).textContent));
        description.value = sentinel;
        description.dispatchEvent(new Event('input', { bubbles: true }));

        await preflight(panel);
        const held = Promise.withResolvers();
        const started = previousReads;
        releaseHeld = held.resolve;
        predecessorOverride = () => held.promise;
        query(panel, 'preflight-confirm').click();
        await until(() => previousReads > started, 'confirm-time revision read');
        check('generation and Refresh stay busy during the revision read',
            run(panel, 'continue').disabled && query(panel, 'inspector-refresh').disabled && generated.length === 0);
        // A separate writer commits while this tab waits for the server's response.
        revision = secondRevision;
        held.resolve(Response.json({ id: previousId, content: 'Mara left.', etag: revision }));
        await until(() => !run(panel, 'continue').disabled, 'revision mismatch release');
        predecessorOverride = undefined;
        check('a newer saved revision refuses the send and invalidates the existing capture',
            generated.length === 0 && /previous chapter/.test(actionNote(panel).textContent)
            && query(panel, 'inspector-copy').disabled);

        await preflight(panel);
        predecessorOverride = () => Response.json({ error: 'temporary test failure' }, { status: 503 });
        await confirm(panel);
        predecessorOverride = undefined;
        check('a failed revision read unlocks the action and offers Retry',
            generated.length === 0 && Boolean(actionNote(panel).querySelector('.sillynovel-inline-retry')));

        await preflight(panel);
        const navButton = () => panel.querySelector('.sillynovel-chapter-entry[data-chapter-id="' + previousId + '"]');
        const navigationReads = previousReads;
        predecessorOverride = () => Response.json({ error: 'navigation failed' }, { status: 503 });
        navButton().click();
        await until(() => previousReads > navigationReads && navButton()?.disabled === false, 'aborted navigation settle');
        predecessorOverride = undefined;
        const readsAfterAbort = previousReads;
        query(panel, 'preflight-confirm').click();
        check('aborted navigation dismisses preflight and re-enables actions',
            query(panel, 'preflight').hidden && !run(panel, 'continue').disabled
            && previousReads === readsAfterAbort && generated.length === 0);

        await preflight(panel);
        await confirm(panel);
        check('a current confirmation dispatches once', generated.length === 1
            && generated[0].some(({ role, content }) => role === 'system' && content.includes(sentinel)));

        contextSize = 6000;
        run(panel, 'summarize').click();
        await until(() => !query(panel, 'suggestion-notice').hidden, 'trimmed summary notice');
        const summaryNotice = query(panel, 'suggestion-notice').textContent;
        check('summary notice persists in suggestion history',
            /Summary of the last \d+ of \d+ words/.test(summaryNotice));
        query(panel, 'history-previous').click();
        check('the previous suggestion has no summary notice', query(panel, 'suggestion-notice').hidden);
        query(panel, 'history-next').click();
        check('returning to the summary restores its notice', query(panel, 'suggestion-notice').textContent === summaryNotice);
        query(panel, 'notes-toggle').click();
        panel.querySelector('[data-act="add-to-notes"]').click();
        check('Add to notes includes the summary notice', query(panel, 'notes-editor').value.includes(summaryNotice));

        closePanel();
        corrupt = true;
        panel = await mount();
        run(panel, 'continue').click();
        query(panel, 'inspector-toggle').click();
        check('a corrupt Bible blocks actions and Inspector Refresh',
            generated.length === 2 && /Reload or fix the Story Bible/.test(actionNote(panel).textContent)
            && /Reload or fix the Story Bible/.test(query(panel, 'inspector-status').textContent));
    } finally {
        releaseHeld?.(Response.json({ id: previousId, content: '', etag }));
        const live = document.getElementById('sillynovel-panel');
        try {
            if (live && await autoSaveBible(live) === 'dirty') await autoSaveBible(live);
        } finally {
            closePanel();
            window.fetch = realFetch;
            SillyTavern.getContext = realGetContext;
            console.table(results);
        }
    }
    return results;
})();
