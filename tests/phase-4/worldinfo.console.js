/**
 * Zero-cost test with a fake SillyNovel project. On authenticated SillyTavern,
 * an optional disposable World Info book enables the manual second-tab case.
 * See tests/phase-4/README.md. This harness never writes World Info.
 */
(async () => {
    const scope = '/scripts/extensions/third-party/sillynovel-writing/lib/';
    const { openPanel, closePanel, isPanelOpen } = await import(scope + 'panel.js');
    const { autoSaveBible } = await import(scope + 'bible-view.js');
    if (isPanelOpen()) throw new Error('Close the workspace before running this harness.');

    const liveBook = 'SillyNovel-Checkpoint-7';
    const mainBook = 'Fixture Harbour';
    const secondBook = 'Fixture Tower';
    const missingBook = 'Fixture Missing';
    const keyword = 'campanileseven';
    const initialFact = 'C7 original fact about the bell';
    const editedFact = 'C7 edited fact about the bell';
    const projectId = crypto.randomUUID();
    const previousId = crypto.randomUUID();
    const chapterId = crypto.randomUUID();
    const projectPath = '/projects/' + projectId;
    const chapterPath = projectPath + '/chapters/' + chapterId;
    const previousPath = projectPath + '/chapters/' + previousId;
    const etag = 'a'.repeat(64);
    const manuscript = (keyword + ' turned toward the distant harbor. ').repeat(190);
    const fakeSettings = { lastProjectId: projectId, lastChapterId: chapterId };
    const stored = { schemaVersion: 1, lorebooks: [missingBook], entries: [] };
    const contents = new Map([[mainBook, initialFact], [secondBook, 'C7 second fact']]);
    const failures = new Set();
    const results = [];
    const sent = [];
    const requests = [];
    let contextSize = 14000;
    let useLiveBook = false;
    let manualButton;
    let previousReads = 0;
    let forbiddenCalls = 0;

    const originalGetContext = SillyTavern.getContext;
    const originalFetch = window.fetch;
    const nativeNames = () => originalGetContext.call(SillyTavern).getWorldInfoNames?.() ?? [];
    const globalSelection = () => Array.from(document.querySelector('#world_info')?.selectedOptions ?? [],
        (option) => option.value);
    const beforeSelection = globalSelection();
    const part = (panel, name) => panel.querySelector('.sillynovel-' + name);
    const action = (panel) => panel.querySelector('.sillynovel-action[data-action="continue"]');
    const note = (panel) => part(panel, 'action-note').textContent;
    const lore = (messages) => messages.find(({ content }) => content.startsWith('[LORE]\n'));
    const check = (label, condition) => {
        results.push({ case: label, result: condition ? 'PASS' : 'FAIL' });
        if (!condition) throw new Error(label);
    };

    async function waitFor(predicate, label, timeout = 5000) {
        const deadline = Date.now() + timeout;
        while (!predicate()) {
            if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label);
            await new Promise((resolve) => setTimeout(resolve, 15));
        }
    }

    async function preflight(panel) {
        action(panel).click();
        await waitFor(() => !part(panel, 'preflight').hidden, 'cost preflight');
    }

    async function confirm(panel, condition) {
        part(panel, 'preflight-confirm').click();
        await waitFor(condition, 'confirm result');
    }

    function attached(panel, name) {
        return [...part(panel, 'bible-lorebook-options').querySelectorAll('input')].find((input) => input.value === name);
    }

    const forbidden = () => {
        forbiddenCalls += 1;
        throw new Error('Unexpected native World Info operation');
    };
    SillyTavern.getContext = () => ({
        ...originalGetContext.call(SillyTavern),
        extensionSettings: { sillynovel: fakeSettings },
        saveSettingsDebounced() {},
        getWorldInfoNames: () => useLiveBook ? nativeNames() : [mainBook, secondBook],
        getWorldInfoPrompt: forbidden,
        loadWorldInfo: forbidden,
        saveWorldInfo: forbidden,
        updateWorldInfoList: forbidden,
        mainApi: 'textgenerationwebui',
        maxContext: contextSize,
        getTokenizerModel: () => projectId,
        getTokenCountAsync: async (text) => text.length,
        generateRaw: async ({ prompt }) => {
            sent.push(prompt);
            return 'Stub result.';
        },
    });

    window.fetch = (input, init) => {
        if (input === '/api/worldinfo/get') {
            const { name } = JSON.parse(init.body);
            requests.push({ name, cache: init.cache });
            if (useLiveBook) return originalFetch.call(window, input, init);
            if (failures.has(name)) return Promise.resolve(new Response(null, { status: 503 }));
            return Promise.resolve(Response.json({ entries: {
                0: { uid: 0, key: [keyword], keysecondary: [], content: contents.get(name) },
            } }));
        }

        const prefix = '/api/plugins/sillynovel';
        if (typeof input !== 'string' || !input.startsWith(prefix + '/')) return originalFetch.call(window, input, init);
        const path = input.slice(prefix.length);
        if (init.method === 'PUT' && path === projectPath + '/bible') {
            stored.lorebooks = JSON.parse(init.body).bible.lorebooks;
            return Promise.resolve(Response.json({ bible: stored, etag }));
        }
        if (init.method !== 'GET') throw new Error('Unexpected fixture write to ' + path);
        if (path === previousPath) previousReads += 1;
        const routes = {
            '/health': { ok: true },
            '/projects': { projects: [{ id: projectId }] },
            [projectPath]: { id: projectId, chapters: [
                { id: previousId, title: 'Previous' }, { id: chapterId, title: 'Current' },
            ] },
            [projectPath + '/profile']: { profile: {}, etag },
            [projectPath + '/bible']: { bible: stored, etag },
            [previousPath]: { id: previousId, content: 'A bell rang.', etag },
            [chapterPath]: { id: chapterId, content: manuscript, etag },
            [chapterPath + '/notes']: { content: '', etag },
        };
        if (!Object.hasOwn(routes, path)) throw new Error('Missing fixture route ' + path);
        return Promise.resolve(Response.json(routes[path]));
    };

    try {
        const panel = await openPanel();
        await waitFor(() => panel && !part(panel, 'workspace-ready').hidden, 'workspace');
        part(panel, 'bible-toggle').click();
        part(panel, 'bible-lorebooks').open = true;
        await waitFor(() => attached(panel, missingBook), 'lorebook checkboxes');
        check('a missing attachment is listed and detachable',
            attached(panel, missingBook).checked && attached(panel, missingBook).parentElement.textContent.includes('(missing)'));
        attached(panel, missingBook).click();
        attached(panel, mainBook).click();
        check('the project form attaches the book', attached(panel, mainBook).checked && !attached(panel, missingBook).checked);

        part(panel, 'inspector-toggle').click();
        await waitFor(() => part(panel, 'inspector-wire').textContent.includes(initialFact), 'lore in the Inspector');
        await preflight(panel);
        await confirm(panel, () => !action(panel).disabled);
        check('keyword injects a content-only LORE system message',
            sent.length === 1 && lore(sent[0])?.role === 'system' && lore(sent[0]).content === '[LORE]\n' + initialFact);

        await preflight(panel);
        contents.set(mainBook, editedFact);
        await confirm(panel, () => !action(panel).disabled);
        check('a fresh read invalidates consent after an independent edit',
            sent.length === 1 && note(panel).includes(mainBook) && /Run the action again/.test(note(panel))
            && part(panel, 'inspector-copy').disabled && !part(panel, 'inspector-wire').textContent.includes(initialFact));

        await preflight(panel);
        failures.add(mainBook);
        const reads = previousReads;
        await confirm(panel, () => !part(panel, 'preflight').hidden);
        check('a failed reload rebuilds and names the exclusion before new consent',
            sent.length === 1 && note(panel).includes(mainBook) && previousReads === reads + 1
            && !part(panel, 'inspector-wire').textContent.includes(editedFact));
        await confirm(panel, () => !action(panel).disabled);
        check('continued failure sends once without lore and keeps the warning afterward',
            sent.length === 2 && !lore(sent[1]) && part(panel, 'preflight').hidden
            && note(panel).includes(mainBook) && part(panel, 'inspector-note').textContent.includes(mainBook));

        await preflight(panel);
        failures.delete(mainBook);
        await confirm(panel, () => !action(panel).disabled);
        check('a recovered book requires a fresh action', sent.length === 2 && /Run the action again/.test(note(panel)));

        attached(panel, secondBook).click();
        await preflight(panel);
        failures.add(mainBook);
        contents.set(secondBook, 'C7 edited second fact');
        await confirm(panel, () => !action(panel).disabled);
        check('another changed hash wins over the failure-only fallback',
            sent.length === 2 && note(panel).includes(mainBook) && note(panel).includes(secondBook));

        contextSize = 6500;
        action(panel).click();
        await waitFor(() => sent.length === 3 && !action(panel).disabled, 'ordinary action with failed book');
        check('an ordinary send keeps the load warning and includes the surviving book',
            note(panel).includes(mainBook) && lore(sent[2])?.content.includes('C7 edited second fact'));
        attached(panel, secondBook).click();
        failures.delete(mainBook);
        contents.set(mainBook, 'Long fixture lore. '.repeat(90));
        contextSize = 14000;
        const editor = part(panel, 'editor');
        editor.value = (keyword + ' turned toward the distant harbor. ').repeat(150);
        await preflight(panel);
        failures.add(mainBook);
        await confirm(panel, () => !action(panel).disabled);
        check('a rebuilt prompt below the threshold sends without reopening preflight',
            sent.length === 4 && !lore(sent[3]) && part(panel, 'preflight').hidden && note(panel).includes(mainBook));
        editor.value = manuscript;

        check('all World Info requests use fresh reads and native selection is untouched',
            requests.length > 0 && requests.every(({ cache }) => cache === 'no-store') && forbiddenCalls === 0
            && JSON.stringify(globalSelection()) === JSON.stringify(beforeSelection));

        if (nativeNames().includes(liveBook)) {
            useLiveBook = true;
            contextSize = 14000;
            const details = part(panel, 'bible-lorebooks');
            const closed = new Promise((resolve) => details.addEventListener('toggle', resolve, { once: true }));
            details.open = false;
            await closed;
            details.open = true;
            await waitFor(() => attached(panel, liveBook), 'real lorebook listed');
            attached(panel, mainBook).click();
            attached(panel, liveBook).click();
            await preflight(panel);
            check('the actual lorebook contributes before the second-tab edit',
                part(panel, 'inspector-wire').textContent.includes('SN-C7-LIVE-ORIGINAL'));
            const realReads = requests.length;
            manualButton = document.createElement('button');
            manualButton.textContent = 'Continue the test after saving the lorebook edit in tab two';
            panel.prepend(manualButton);
            let edited = false;
            manualButton.onclick = () => { edited = true; };
            await waitFor(() => edited, 'second-tab edit and save', 45000);
            await confirm(panel, () => !action(panel).disabled);
            check('actual second-tab save invalidates consent through a fresh read',
                sent.length === 4 && requests.length > realReads && note(panel).includes(liveBook)
                && /Run the action again/.test(note(panel)));
            check('actual World Info selection stays the same',
                JSON.stringify(globalSelection()) === JSON.stringify(beforeSelection));
        }
    } finally {
        manualButton?.remove();
        const live = document.getElementById('sillynovel-panel');
        try {
            if (live && await autoSaveBible(live) === 'dirty') await autoSaveBible(live);
        } finally {
            closePanel();
            window.fetch = originalFetch;
            SillyTavern.getContext = originalGetContext;
            console.table(results);
        }
    }
    return results;
})();
