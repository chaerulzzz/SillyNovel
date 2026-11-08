/**
 * Phase 4 checkpoint 3 browser-console harness: the Story Bible editor against
 * the real routes. Zero model cost: nothing here generates.
 *
 * ⚠️ It refuses to run except in a FRESH disposable project whose title starts
 * "Bible-Check" and whose Bible is empty. It closes and reopens the panel several
 * times, so open the panel on that project first. Whatever happens, `finally`
 * releases held requests, removes stubs, waits for pending saves and empties the
 * Bible. Restoring the author's last-opened project is the runner's job, because
 * this script cannot survive a page reload (see README.md).
 */
(async () => {
    const panelOf = () => document.getElementById('sillynovel-panel');
    const q = (part) => panelOf()?.querySelector(`.sillynovel-bible-${part}`);

    if (!q('toggle')) {
        throw new Error('Open the SillyNovel panel on a Bible-Check project first.');
    }

    const results = [];
    const check = (name, ok, detail) => results.push({ case: name, result: ok ? 'PASS' : 'FAIL', detail });
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    async function waitFor(predicate, label, timeoutMs = 10000) {
        const started = performance.now();

        while (performance.now() - started < timeoutMs) {
            if (predicate()) return;
            await sleep(25);
        }

        throw new Error(`Timed out waiting for ${label}.`);
    }

    const { getWorkspace } = await import('/scripts/extensions/third-party/sillynovel-writing/lib/session.js');
    const api = await import('/scripts/extensions/third-party/sillynovel-writing/lib/api.js');
    const { project, chapter } = getWorkspace();
    const projectId = project.id;
    const chapterId = chapter.id;

    if (!project.title.startsWith('Bible-Check')) {
        throw new Error(`Refusing to run in "${project.title}": use a fresh Bible-Check project.`);
    }
    if ((await api.getBible(projectId)).bible.entries.length > 0) {
        throw new Error('This project already has Bible entries: use a fresh one.');
    }

    const otherEtags = async () => {
        const [c, n, p] = await Promise.all([
            api.getChapter(projectId, chapterId), api.getNotes(projectId, chapterId), api.getProfile(projectId),
        ]);
        return `${c.etag}/${n.etag}/${p.etag}`;
    };
    const othersBefore = await otherEtags();

    // Counts Bible requests, can hold a PUT open to widen a race on purpose, and
    // can answer as a corrupt stored file would.
    const realFetch = window.fetch;
    let puts = [];
    let gets = [];
    let hold = null;
    let holdGet = null;
    let corrupt = { put: false, get: false };
    const corruptAnswer = () => new Response(JSON.stringify({ error: 'corrupt bible' }), {
        status: 500, headers: { 'Content-Type': 'application/json' },
    });

    window.fetch = async (input, init = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        const method = String(init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();

        if (url.endsWith('/bible') && method === 'GET') {
            gets.push(performance.now());
            if (holdGet) {
                // Only the one read: a reopen's own read must get through.
                const { gate } = holdGet;
                holdGet = null;
                await gate;
            }
            if (corrupt.get) {
                return corruptAnswer();
            }
        }
        if (url.endsWith('/bible') && method === 'PUT') {
            const record = { body: JSON.parse(init.body), status: null, answer: null };
            puts.push(record);

            if (corrupt.put) {
                record.status = 500;
                return corruptAnswer();
            }
            if (hold) {
                await hold.gate;
            }

            const response = await realFetch.call(window, input, init);
            record.status = response.status;
            record.answer = await response.clone().json().catch(() => null);
            return response;
        }

        return realFetch.call(window, input, init);
    };

    const type = (element, value) => {
        element.value = value;
        element.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const change = (element) => element.dispatchEvent(new Event('change', { bubbles: true }));
    const status = () => q('status').textContent;
    const entryButtons = () => [...panelOf().querySelectorAll('.sillynovel-bible-entry')];
    const listLabels = () => entryButtons().map((b) => b.textContent);
    const pick = (label) => entryButtons().find((b) => b.textContent === label).click();
    const saved = () => waitFor(() => status() === 'Saved', 'the Bible save', 8000);
    const serverEntries = async () => (await api.getBible(projectId)).bible.entries;
    const removeSelected = () => { q('delete').click(); q('delete').click(); };

    async function closePanel() {
        panelOf().querySelector('.sillynovel-panel-close').click();
        await waitFor(() => !panelOf(), 'the panel to close');
    }

    /** Reopen without waiting for the workspace. */
    const reopenClick = () => document.getElementById('sillynovel_wand_button').click();
    const mounted = () => waitFor(() => Boolean(q('toggle')?.onclick), 'the region to mount', 15000);

    async function reopen() {
        reopenClick();
        await mounted();
        q('toggle').click();
    }

    let release = null;

    try {
        // --- the region -----------------------------------------------------
        check('the region starts collapsed', q('body').hidden === true && q('toggle').getAttribute('aria-expanded') === 'false');
        q('toggle').click();
        check('the toggle opens it', q('body').hidden === false);

        // --- a new entry stays local until it is named ---------------------
        q('add').click();
        await sleep(2500);
        check('an unnamed entry is listed but never sent',
            puts.length === 0 && listLabels().join() === '(unnamed — not saved yet)', listLabels());
        check('it is visibly pending', q('pending').hidden === false && q('unsaved').hidden === false, q('pending').textContent);

        const started = performance.now();
        type(q('name'), 'Mara');
        check('naming marks it unsaved and clears the pending note',
            status() === 'Unsaved changes' && q('unsaved').hidden === true && q('pending').hidden === true, status());
        await saved();
        check('naming saves it once, on the debounce',
            puts.length === 1 && puts[0].status === 200 && performance.now() - started >= 1900,
            { puts: puts.length, ms: Math.round(performance.now() - started) });
        check('it was sent without an id', puts[0].body.bible.entries[0].id === undefined);
        const maraId = (await serverEntries())[0].id;
        check('the server assigned an id', /^[0-9a-f-]{36}$/.test(maraId), maraId);

        // --- every field round-trips ----------------------------------------
        puts = [];
        type(q('aliases'), 'the Captain, the Captain ,  Cap');
        type(q('description'), 'Captain of the River Watch. café 🌒');
        type(q('note'), 'Alden knew.');
        q('pinned').checked = true; change(q('pinned'));
        q('hidden').checked = true; change(q('hidden'));
        q('type').value = 'rule'; change(q('type'));
        q('reveal').value = chapterId; change(q('reveal'));
        await saved();
        const fields = (await serverEntries())[0];
        check('every field reached the server', fields.aliases.join('|') === 'the Captain|Cap'
            && fields.description === 'Captain of the River Watch. café 🌒' && fields.knowledgeNote === 'Alden knew.'
            && fields.pinned === true && fields.aiVisible === false && fields.type === 'rule'
            && fields.revealAfter === chapterId, fields);
        check('edits inside the debounce coalesce to one save', puts.length === 1, puts.length);
        check('the UI says when a reveal starts', q('form').textContent.includes('Available starting in the following chapter'));

        q('type').value = 'character'; change(q('type'));
        q('hidden').checked = false; change(q('hidden'));
        q('pinned').checked = false; change(q('pinned'));
        q('reveal').value = ''; change(q('reveal'));
        await saved();

        // --- a pending entry does not block valid edits, or cause PUTs -----
        puts = [];
        q('add').click();
        pick('Mara');
        type(q('description'), 'Edited while another entry waits for a name.');
        await saved();
        check('a valid edit still saves while an entry is pending',
            puts.length === 1 && puts[0].status === 200 && puts[0].body.bible.entries.length === 1, puts.length);
        check('the entry stays pending', q('pending').hidden === false && listLabels().includes('(unnamed — not saved yet)'));
        await sleep(2500);
        check('no identical PUTs repeat while it waits', puts.length === 1, puts.length);
        pick('(unnamed — not saved yet)');
        removeSelected();
        await sleep(2500);
        check('deleting a pending entry sends nothing', puts.length === 1 && q('pending').hidden === true, puts.length);

        // --- a cleared name on a saved entry stops saving ------------------
        pick('Mara');
        puts = [];
        type(q('name'), '   ');
        await sleep(2500);
        check('a saved entry with a cleared name stops saving, and is not omitted',
            puts.length === 0 && status().includes('needs a name'), status());
        type(q('name'), 'Mara');
        await sleep(2500);
        check('restoring the original name makes it clean again: no halt, and no PUT',
            puts.length === 0 && q('status').dataset.state === 'idle' && status() === '', status());
        type(q('name'), '   ');
        type(q('name'), 'Mara Vale');
        await saved();
        check('a different valid name resumes saving, with the entry intact',
            puts.length === 1 && puts[0].status === 200 && puts[0].body.bible.entries[0].id === maraId
                && puts[0].body.bible.entries[0].name === 'Mara Vale');
        type(q('name'), 'Mara');
        await saved();

        // --- relationships: saved entries only ----------------------------
        q('add').click();
        type(q('name'), 'Tomas');
        pick('Mara');
        check('a just-named entry has no id yet, so nothing can relate to it', q('relationship-add').disabled === true);
        await saved();
        check('once saved it can be chosen', q('relationship-add').disabled === false);
        q('relationship-add').click();
        const row = () => panelOf().querySelector('.sillynovel-bible-relationship');
        const options = [...row().querySelector('select').options].map((o) => o.textContent);
        check('the entry itself is not offered', !options.includes('Mara') && options.includes('Tomas'), options);
        puts = [];
        type(row().querySelector('input'), 'trusts');
        await sleep(2500);
        check('a row with no target chosen sends no relationship',
            puts.every((p) => p.body.bible.entries.every((e) => e.relationships.length === 0)), puts.length);
        const tomasId = (await serverEntries()).find((e) => e.name === 'Tomas').id;
        row().querySelector('select').value = tomasId; change(row().querySelector('select'));
        await saved();
        check('a chosen relationship is saved',
            (await serverEntries()).find((e) => e.id === maraId).relationships[0]?.targetId === tomasId);

        // --- two characters sharing a nickname ----------------------------
        pick('Tomas');
        type(q('aliases'), 'the Captain');
        check('two characters sharing a nickname are warned about', q('warnings').hidden === false, q('warnings').textContent);
        await saved();

        // --- delete: two clicks, reset by selection, relationships removed --
        puts = [];
        q('delete').click();
        check('the second click says Confirm delete', q('delete').textContent === 'Confirm delete' && listLabels().includes('Tomas'));
        pick('Mara');
        check('changing selection resets it', q('delete').textContent === 'Delete entry');
        pick('Tomas');
        q('delete').click();
        check('and the first click only arms it again', q('delete').textContent === 'Confirm delete' && listLabels().includes('Tomas'));
        q('delete').click();
        await saved();
        const afterDelete = await serverEntries();
        check('the entry and the relationship to it are gone, in one 200',
            puts.length === 1 && puts[0].status === 200 && afterDelete.length === 1 && afterDelete[0].relationships.length === 0,
            puts.map((p) => p.status));

        // --- DELETE DURING SAVE --------------------------------------------
        pick('Mara');
        removeSelected();
        await saved();
        puts = [];
        q('add').click(); type(q('name'), 'A');
        q('add').click(); type(q('name'), 'B');
        hold = { gate: new Promise((resolve) => { release = resolve; }) };
        await waitFor(() => puts.length === 1, 'the held save', 8000);
        pick('A');
        removeSelected();
        check('A is gone from the form while its save is on the wire', listLabels().join() === 'B', listLabels());
        hold = null;
        release();
        await waitFor(() => puts.length === 2 && puts[1].status === 200, 'the follow-up save', 8000);
        await saved();
        const raced = await serverEntries();
        check('the follow-up save removed A, and only B remains', raced.length === 1 && raced[0].name === 'B', raced.map((e) => e.name));
        // The first answer assigned A and B in request order. Matching by the
        // form's current position would have handed B the id at position 0: A's.
        const [assignedA, assignedB] = puts[0].answer.bible.entries;
        check('B kept the id assigned to B, not A\'s',
            assignedA.name === 'A' && assignedB.name === 'B' && raced[0].id === assignedB.id && raced[0].id !== assignedA.id,
            { assignedA: assignedA.id, assignedB: assignedB.id, kept: raced[0].id });

        // --- CLOSE DURING AN IN-FLIGHT SAVE keeps newer edits --------------
        puts = [];
        gets = [];
        q('add').click(); type(q('name'), 'Held');
        hold = { gate: new Promise((resolve) => { release = resolve; }) };
        await waitFor(() => puts.length === 1, 'the held save', 8000);
        pick('B');
        type(q('description'), 'edited after that save started');
        await closePanel();
        reopenClick();
        await sleep(800);
        check('a quick reopen waits: no Bible read while the save is still on the wire', gets.length === 0, gets.length);
        hold = null;
        release();
        await mounted();
        q('toggle').click();
        await waitFor(() => puts.length === 2 && puts[1].status === 200, 'the save after close', 8000);
        const heldId = puts[0].answer.bible.entries.find((e) => e.name === 'Held').id;
        const sentHeld = puts[1].body.bible.entries.find((e) => e.name === 'Held');
        check('the save after close carried the returned id, not a duplicate new entry', sentHeld?.id === heldId, sentHeld?.id);
        const closed = await serverEntries();
        check('the newer edit reached the server, with exactly one Held',
            closed.filter((e) => e.name === 'Held').length === 1
                && closed.find((e) => e.name === 'B').description === 'edited after that save started',
            closed.map((e) => e.name));
        pick('B');
        check('the reopened editor shows the newer edit', q('description').value === 'edited after that save started', q('description').value);

        // A plain close with an edit still in its debounce.
        puts = [];
        type(q('description'), 'edited just before closing');
        await closePanel();
        await waitFor(() => puts.length === 1 && puts[0].status === 200, 'the close save', 8000);
        await reopen();
        pick('B');
        check('an edit made just before closing is saved once', puts.length === 1 && q('description').value === 'edited just before closing');

        // --- a reveal chapter that no longer exists stays hidden ------------
        const MISSING = '843cac4a-4506-4dbc-9832-b99fb5c6f32d';
        const before = await api.getBible(projectId);
        await api.putBible(projectId, {
            lorebooks: [],
            entries: before.bible.entries.map((e) => (e.name === 'B' ? { ...e, revealAfter: MISSING } : e)),
        }, before.etag);
        await closePanel();
        await reopen();
        pick('B');
        check('the dropdown shows an unavailable chapter, not "visible"',
            q('reveal').value === MISSING && q('reveal').selectedOptions[0].textContent === 'Unavailable chapter — remains hidden',
            q('reveal').selectedOptions[0]?.textContent);
        type(q('description'), 'edited with a dangling reveal');
        await saved();
        const dangling = (await serverEntries()).find((e) => e.name === 'B');
        check('saving another field keeps the reveal id',
            dangling.revealAfter === MISSING && dangling.description === 'edited with a dangling reveal', dangling.revealAfter);
        pick('Held');
        pick('B');
        check('re-selecting the entry still shows it', q('reveal').value === MISSING);

        // --- 400/413: pause until an edit ----------------------------------
        puts = [];
        type(q('description'), 'a'.repeat(4097));
        await waitFor(() => puts.length === 1 && puts[0].status === 413, 'the refused save', 8000);
        await sleep(5000);
        check('a 413 is not retried', puts.length === 1 && q('status').dataset.state === 'error', puts.length);
        type(q('description'), 'short again');
        await saved();
        check('the next edit resumes saving', puts.length === 2 && puts[1].status === 200, puts.map((p) => p.status));

        // --- 412: stays halted through edits, Reload warns and offers Copy ---
        const server = await api.getBible(projectId);
        await api.putBible(projectId, {
            lorebooks: [], entries: server.bible.entries.map((e) => (e.name === 'B' ? { ...e, description: 'second tab' } : e)),
        }, server.etag);
        puts = [];
        type(q('description'), 'first tab');
        await waitFor(() => q('status').dataset.state === 'conflict', 'the conflict', 8000);
        await sleep(5000);
        check('exactly one 412, and no retry', puts.length === 1 && puts[0].status === 412, puts.map((p) => p.status));
        type(q('description'), 'typing into a conflict');
        await sleep(2500);
        check('typing does not resume saving, and the conflict stays on screen',
            puts.length === 1 && q('status').dataset.state === 'conflict', puts.length);
        check('Copy my edits and Reload are both offered', q('copy').hidden === false && q('reload').hidden === false);
        q('reload').click();
        check('the first Reload click warns and discards nothing',
            q('reload').textContent.includes('discards your unsaved edits') && q('description').value === 'typing into a conflict',
            q('reload').textContent);
        q('reload').click();
        await waitFor(() => q('reload').hidden === true, 'the reload', 8000);
        check('the second click shows the server copy', q('description').value === 'second tab', q('description').value);
        puts = [];
        type(q('description'), 'after the reload');
        await saved();
        check('saving works again after a Reload', puts.length === 1 && puts[0].status === 200);

        // --- a Reload is locked while it runs, and obsolete once it is left --
        const makeConflict = async () => {
            const current = await api.getBible(projectId);
            await api.putBible(projectId, {
                lorebooks: [],
                entries: current.bible.entries.map((e) => (e.name === 'B' ? { ...e, knowledgeNote: 'another writer' } : e)),
            }, current.etag);
            type(q('description'), 'conflicting edit');
            await waitFor(() => q('status').dataset.state === 'conflict', 'a conflict', 8000);
        };

        await makeConflict();
        holdGet = { gate: new Promise((resolve) => { release = resolve; }) };
        q('reload').click();
        q('reload').click();
        await waitFor(() => holdGet === null, 'the held reload', 8000);
        check('editing is locked while a Reload runs',
            q('columns').inert === true && q('add').disabled === true && q('reload').disabled === true && status() === 'Reloading…', status());

        // Leave while it is still running: this Reload is now obsolete.
        await closePanel();
        await reopen();
        pick('B');
        check('the reopened panel is not locked', q('columns').inert === false && q('add').disabled === false);
        type(q('description'), 'edit in the reopened panel');
        release();
        await sleep(300);
        check('the obsolete Reload leaves the reopened edit alone', q('description').value === 'edit in the reopened panel', q('description').value);
        await saved();
        check('and that edit saves', (await serverEntries()).find((e) => e.name === 'B').description === 'edit in the reopened panel');

        // --- a file gone corrupt after opening: halted until a good Reload --
        corrupt.put = true;
        puts = [];
        type(q('description'), 'against a corrupt file');
        await waitFor(() => puts.length === 1, 'the corrupt answer', 8000);
        await sleep(300);
        type(q('description'), 'editing does not clear this');
        await sleep(2500);
        check('a corrupt file stops saving, and editing does not resume it', puts.length === 1, puts.length);
        check('Reload is offered', q('reload').hidden === false, status());
        corrupt.get = true;
        q('reload').click();
        q('reload').click();
        await sleep(800);
        check('a failed Reload keeps saving disabled, with the edits still there',
            q('reload').hidden === false && q('description').value === 'editing does not clear this', status());
        check('and unlocks the region again', q('columns').inert === false && q('reload').disabled === false);
        corrupt = { put: false, get: false };
        // The form still holds unsaved work, so this takes the two clicks again.
        q('reload').click();
        q('reload').click();
        await waitFor(() => q('reload').hidden === true, 'the good reload', 8000);
        puts = [];
        type(q('description'), 'after the good reload');
        await saved();
        check('a successful Reload re-enables saving', puts.length === 1 && puts[0].status === 200);

        // --- a corrupt file at open: the manuscript still opens --------------
        corrupt.get = true;
        await closePanel();
        puts = [];
        await reopen();
        check('the workspace opens, and the Bible is unavailable, not empty',
            q('columns').hidden === true && q('add').disabled === true && status().includes('could not be read'), status());
        check('the chapter is still there to write in', Boolean(panelOf().querySelector('.sillynovel-editor')));
        await sleep(2500);
        check('nothing is written over the file', puts.length === 0, puts.length);
        corrupt = { put: false, get: false };
        q('reload').click();
        await waitFor(() => q('columns').hidden === false, 'the recovered region', 8000);
        check('a successful Reload brings it back', listLabels().includes('B') && q('add').disabled === false, listLabels());

        // --- nothing else moved ---------------------------------------------
        check('the chapter, notes and profile are untouched', (await otherEtags()) === othersBefore);
    } finally {
        hold = null;
        holdGet = null;
        release?.();
        corrupt = { put: false, get: false };

        // Wait for anything still saving before cleaning up behind it.
        await waitFor(() => !panelOf() || (status() !== 'Saving…' && status() !== 'Unsaved changes'), 'pending saves', 8000).catch(() => {});

        if (panelOf()) {
            await closePanel();
        }

        // A close may have started a save sequence, which finishes on its own.
        await sleep(2000);
        window.fetch = realFetch;

        try {
            const left = await api.getBible(projectId);

            if (left.bible.entries.length > 0) {
                await api.putBible(projectId, { lorebooks: [], entries: [] }, left.etag);
            }
            check('the Bible is empty again', (await serverEntries()).length === 0);
        } catch (error) {
            check('the Bible is empty again', false, error?.message);
        }
    }

    console.table(results);
    return results;
})();
