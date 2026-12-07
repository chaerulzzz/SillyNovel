/** Zero-cost Context Inspector checks with fake project storage and generation. */
(async () => {
    const base = '/scripts/extensions/third-party/sillynovel-writing/lib/';
    const { openPanel, closePanel, isPanelOpen } = await import(base + 'panel.js');
    const { autoSaveBible } = await import(base + 'bible-view.js');
    const { PROMPT_RECIPE_VERSION } = await import(base + 'generate.js');
    if (isPanelOpen()) throw new Error('Close the workspace before running this harness.');

    const projectId = crypto.randomUUID();
    const chapterId = crypto.randomUUID();
    const projectPath = '/projects/' + projectId;
    const chapterPath = projectPath + '/chapters/' + chapterId;
    const etag = 'a'.repeat(64);
    const passage = 'Neris examined the lantern.';
    const manuscript = passage + ' ' + 'Quiet steps crossed the quay. '.repeat(40) + passage + ' Then the tide rose.';
    const hiddenName = 'Author-only archivist';
    const privateText = 'CP8-HIDDEN-DESCRIPTION';
    const key = 'sk-cp8-fixture-secret';
    const modelName = 'cp8-fixture-model';
    const loreName = 'Fixture lore';
    const storedBible = {
        schemaVersion: 1,
        lorebooks: [loreName],
        entries: [
            {
                id: crypto.randomUUID(), type: 'character', name: 'A Guide', aliases: [],
                description: 'The guide waits by the lantern.', relationships: [],
                aiVisible: true, pinned: true, revealAfter: null, knowledgeNote: '',
            },
            {
                id: crypto.randomUUID(), type: 'rule', name: 'B Costly fact', aliases: [],
                description: 'A long protected fact. '.repeat(40), relationships: [],
                aiVisible: true, pinned: true, revealAfter: null, knowledgeNote: '',
            },
            {
                id: crypto.randomUUID(), type: 'rule', name: 'C Unmeasured fact', aliases: [],
                description: 'A later fact.', relationships: [], aiVisible: true, pinned: true,
                revealAfter: null, knowledgeNote: '',
            },
            {
                id: crypto.randomUUID(), type: 'character', name: hiddenName, aliases: ['CP8-HIDDEN-ALIAS'],
                description: privateText, relationships: [], aiVisible: false, pinned: true,
                revealAfter: null, knowledgeNote: 'CP8-HIDDEN-KNOWLEDGE',
            },
        ],
    };
    storedBible.entries[0].relationships.push({
        targetId: storedBible.entries[3].id, label: 'CP8-HIDDEN-RELATIONSHIP',
    });

    const settings = { lastProjectId: projectId, lastChapterId: chapterId };
    const sent = [];
    const copied = [];
    const results = [];
    let contextSize = 32000;
    let tokenizer = 'inspector-' + projectId;
    let delayedContinue;
    let reachedDelay = false;
    const originalGetContext = SillyTavern.getContext;
    const originalFetch = window.fetch;
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const part = (panel, name) => panel.querySelector('.sillynovel-' + name);
    const action = (panel, name) => panel.querySelector('.sillynovel-action[data-action="' + name + '"]');
    const inspector = (panel, name) => part(panel, 'inspector-' + name);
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

    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { copied.push(text); } },
    });
    SillyTavern.getContext = () => ({
        ...originalGetContext.call(SillyTavern),
        extensionSettings: { sillynovel: settings },
        saveSettingsDebounced() {},
        mainApi: 'openai',
        chatCompletionSettings: {
            openai_max_context: contextSize, openai_max_tokens: 512,
            api_key_openai: key, proxy_password: 'CP8-SECRET-PASSWORD',
        },
        getChatCompletionModel: () => modelName,
        getTokenizerModel: () => tokenizer,
        getWorldInfoNames: () => [loreName],
        substituteParams: (text) => text,
        getTokenCountAsync: async (text) => {
            if (delayedContinue && text.includes('Continue this chapter from exactly')) {
                reachedDelay = true;
                await delayedContinue.promise;
            }
            return text.length;
        },
        generateRaw: async ({ prompt }) => {
            sent.push(prompt);
            return 'Stub prose.';
        },
    });

    window.fetch = (input, init) => {
        if (input === '/api/worldinfo/get') {
            return Promise.resolve(Response.json({ entries: {
                0: { uid: 0, key: ['lantern'], comment: 'Fixture-only lore comment', content: 'The lantern is red.' },
                1: { uid: 1, key: ['lantern'], content: 'cp8 disabled entry', disable: true },
            } }));
        }
        const prefix = '/api/plugins/sillynovel';
        if (typeof input !== 'string' || !input.startsWith(prefix + '/')) return originalFetch.call(window, input, init);
        const path = input.slice(prefix.length);
        if (init.method === 'PUT' && path === projectPath + '/bible') {
            const { bible } = JSON.parse(init.body);
            storedBible.entries = bible.entries;
            storedBible.lorebooks = bible.lorebooks;
            return Promise.resolve(Response.json({ bible: storedBible, etag }));
        }
        if (init.method === 'PUT' && path === chapterPath) {
            // Insert and undo autosave the chapter; the fixture only acknowledges.
            const { content } = JSON.parse(init.body);
            return Promise.resolve(Response.json({ id: chapterId, content, etag }));
        }
        if (init.method !== 'GET') throw new Error('Unexpected fixture write to ' + path);
        const routes = {
            '/health': { ok: true },
            '/projects': { projects: [{ id: projectId }] },
            [projectPath]: { id: projectId, chapters: [{ id: chapterId, title: 'Fixture' }] },
            [projectPath + '/profile']: { profile: {}, etag },
            [projectPath + '/bible']: { bible: storedBible, etag },
            [chapterPath]: { id: chapterId, content: manuscript, etag },
            [chapterPath + '/notes']: { content: '', etag },
        };
        if (!Object.hasOwn(routes, path)) throw new Error('Missing fixture route ' + path);
        return Promise.resolve(Response.json(routes[path]));
    };

    const privateContent = /CP8-HIDDEN-(DESCRIPTION|ALIAS|KNOWLEDGE|RELATIONSHIP)|sk-cp8|api_key_|CP8-SECRET-PASSWORD|proxy_password/;
    try {
        const panel = await openPanel();
        await until(() => panel && !part(panel, 'workspace-ready').hidden, 'workspace');
        inspector(panel, 'toggle').click();
        await until(() => inspector(panel, 'entries').textContent.includes('A Guide'), 'entry rows');
        check('Refresh renders Bible, lore, hidden, scope and model detail',
            inspector(panel, 'lore').textContent.includes('Matched lantern')
            && inspector(panel, 'lore').textContent.includes('Disabled')
            && inspector(panel, 'hidden').textContent.includes(hiddenName)
            && inspector(panel, 'trimming').textContent.includes('Manuscript words')
            && inspector(panel, 'model').textContent.includes(modelName)
            && inspector(panel, 'model').textContent.includes(PROMPT_RECIPE_VERSION));
        check('details start with the requested disclosure state', inspector(panel, 'entries').open
            && inspector(panel, 'lore').open && !inspector(panel, 'hidden').open && !inspector(panel, 'model').open);
        inspector(panel, 'entries').open = false;
        inspector(panel, 'model').open = true;
        inspector(panel, 'refresh').click();
        await until(() => !inspector(panel, 'refresh').disabled, 'Inspector Refresh');
        check('details preserve the author’s choices after Refresh',
            !inspector(panel, 'entries').open && inspector(panel, 'model').open);

        action(panel, 'continue').click();
        await until(() => sent.length === 1 && !action(panel, 'continue').disabled, 'stubbed Continue');
        const displayed = [...inspector(panel, 'wire').querySelectorAll('.sillynovel-inspector-message-text')]
            .map(({ textContent }) => textContent);
        check('sent Continue sample matches the stubbed request', JSON.stringify(displayed)
            === JSON.stringify(sent[0].map(({ content }) => content)));

        const editor = part(panel, 'editor');
        const messageCount = inspector(panel, 'wire').children.length;
        panel.querySelector('.sillynovel-suggestion-action[data-act="insert"]').click();
        await until(() => editor.value !== manuscript, 'inserted suggestion');
        check('Insert keeps the sent prompt and flags the chapter as changed',
            inspector(panel, 'wire').children.length === messageCount
            && !inspector(panel, 'copy').disabled
            && !inspector(panel, 'stale').hidden
            && inspector(panel, 'stale').textContent.includes('the chapter'));
        editor.focus();
        document.execCommand('undo');
        await until(() => editor.value === manuscript, 'undone insert');
        check('undoing the edit clears the stale banner without a rebuild',
            inspector(panel, 'stale').hidden && inspector(panel, 'wire').children.length === messageCount);

        const start = manuscript.lastIndexOf(passage);
        editor.focus();
        editor.setSelectionRange(start, start + passage.length);
        tokenizer += '-race';
        delayedContinue = Promise.withResolvers();
        inspector(panel, 'refresh').click();
        await until(() => reachedDelay, 'held Continue Refresh');
        action(panel, 'rewrite').click();
        await until(() => sent.length === 2, 'sent Rewrite');
        delayedContinue.resolve();
        await until(() => !inspector(panel, 'refresh').disabled, 'older Refresh release');
        check('sent Rewrite keeps its anchored scope after the older Refresh finishes',
            inspector(panel, 'note').textContent.includes('sent for the last Rewrite')
            && inspector(panel, 'trimming').textContent.includes('Words before the selection')
            && inspector(panel, 'trimming').textContent.includes('Words after the selection'));
        check('the whole Inspector excludes planted credentials and hidden fact text',
            !privateContent.test(part(panel, 'inspector').textContent));

        inspector(panel, 'copy').click();
        await until(() => copied.length === 1, 'copied transcript');
        check('Copy keeps model and recipe and excludes hidden names, text and lore metadata',
            copied[0].includes(modelName) && copied[0].includes(PROMPT_RECIPE_VERSION)
            && !copied[0].includes(hiddenName) && !copied[0].includes('Fixture-only lore comment')
            && !privateContent.test(copied[0]));

        inspector(panel, 'toggle').click();
        part(panel, 'bible-toggle').click();
        panel.querySelector('.sillynovel-bible-entry').click();
        const hidden = part(panel, 'bible-hidden');
        hidden.checked = true;
        hidden.dispatchEvent(new Event('change', { bubbles: true }));
        check('visibility edit clears every copied or detailed row while Inspector is collapsed',
            ['entries', 'lore', 'hidden', 'model', 'trimming'].every((name) => inspector(panel, name).querySelector('ul').children.length === 0)
            && inspector(panel, 'wire').children.length === 0 && inspector(panel, 'copy').disabled);

        hidden.checked = false;
        hidden.dispatchEvent(new Event('change', { bubbles: true }));
        contextSize = 2400;
        inspector(panel, 'toggle').click();
        inspector(panel, 'refresh').click();
        await until(() => !inspector(panel, 'refusal').hidden, 'protected refusal');
        check('refusal shows measured protected rows and unmeasured later entries',
            /A Guide.*tokens.*B Costly fact.*tokens.*C Unmeasured fact.*not measured/s.test(inspector(panel, 'entries').textContent)
            && inspector(panel, 'hidden').textContent.includes(hiddenName)
            && inspector(panel, 'model').textContent.includes(modelName)
            && inspector(panel, 'copy').disabled && sent.length === 2
            && !privateContent.test(part(panel, 'inspector').textContent));
    } finally {
        delayedContinue?.resolve();
        const panel = document.getElementById('sillynovel-panel');
        try {
            if (panel && await autoSaveBible(panel) === 'dirty') await autoSaveBible(panel);
        } finally {
            closePanel();
            window.fetch = originalFetch;
            SillyTavern.getContext = originalGetContext;
            if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
            else delete navigator.clipboard;
            console.table(results);
        }
    }

    return results;
})();
