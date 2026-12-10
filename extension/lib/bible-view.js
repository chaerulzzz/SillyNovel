/**
 * SillyNovel — the Story Bible editor (Phase 4 checkpoint 3).
 *
 * A collapsed region: an entry list beside one entry's form, autosaved through
 * the same per-document saver as the chapter and the notes. Plain on purpose;
 * Phase 5's UI pass redesigns it with the rest of the workspace.
 *
 * It paints bible-model.js, which holds the form and prompt projection rules.
 *
 * The Bible is PROJECT-scoped. A chapter switch never repaints this form and
 * never waits on it, so it is not one of view.js's chapter-navigation SAVERS.
 *
 * All author text is painted with `textContent` / `value`, never as HTML.
 */

import {
    clearBibleRejection,
    getBible,
    getBibleHalt,
    getWorkspace,
    noteBibleCloseFailure,
    putBibleAfterClose,
    reloadBible,
    saveBible,
    takeBibleCloseFailure,
    trackBibleCloseDrain,
} from './session.js';
import {
    ENTRY_TYPES,
    MAX_LOREBOOKS,
    addEntry,
    canAttachLorebook,
    createForm,
    formToText,
    hasBlankSavedName,
    parseAliases,
    pendingEntries,
    reconcile,
    relationshipTargets,
    removeEntry,
    serializeForm,
    serializeSaved,
    setLorebookAttached,
    sharedCharacterAliases,
    takeSnapshot,
} from './bible-model.js';
import { listLorebooks } from './worldinfo.js';

const CONFLICT_MESSAGE = 'The Story Bible was changed somewhere else since you opened it, so your edits were not '
    + 'saved. Copy anything you want to keep, then press Reload Story Bible — reloading replaces what is here.';

const UNNAMED_MESSAGE = 'A saved entry needs a name. Give it one and saving will resume.';
const REJECTED_MESSAGE = 'The server refused this save. Change the entry and saving will resume.';
const CORRUPT_MESSAGE = 'The stored Story Bible is damaged, so nothing can be saved. Copy your edits, then press '
    + 'Reload Story Bible. Saving resumes once the file can be read again.';
const RELOAD_LABEL = 'Reload Story Bible';
const RELOAD_CONFIRM_LABEL = 'Confirm reload — discards your unsaved edits';
const DELETE_LABEL = 'Delete entry';
const DELETE_CONFIRM_LABEL = 'Confirm delete';

const STATUS = {
    idle: '',
    dirty: 'Unsaved changes',
    saving: 'Saving…',
    saved: 'Saved',
    conflict: CONFLICT_MESSAGE,
    error: 'Could not save',
};

/** @type {import('./bible-model.js').BibleForm|null} */
let form = null;

/** The local key of the entry the form is showing, or null. */
let selectedKey = null;

/** The saver for this mount. */
let saver = null;

/** The save this module has sent, or null. Reconciled once, here, against its own snapshot. */
let inFlight = null;

/** Is the delete button waiting for its second click? */
let deleteArmed = false;

/** Is the reload button waiting for its second click? */
let reloadArmed = false;

/** Handed in by view.js with the saver factory. */
let copyText = null;

/** Notifies the workspace when live retrieval inputs or Bible availability change. */
let onBibleChange = null;

export function getBibleForm() {
    return form;
}

/** The latest Reload started. A newer one, or a new mount, makes an older one obsolete. */
let reloadRequest = 0;

/** The form a running Reload is about to replace, or null. */
let reloadingForm = null;

const select = (panel, part) => panel.querySelector(`.sillynovel-bible-${part}`);
const selectedEntry = () => form?.entries.find((entry) => entry.key === selectedKey) ?? null;

/** @param {HTMLElement} panel @param {string} state @param {string} [text] */
function setStatus(panel, state, text) {
    const status = select(panel, 'status');

    if (status) {
        status.dataset.state = state;
        status.textContent = text ?? STATUS[state] ?? '';
    }

    renderRecovery(panel);
    if (panel.isConnected && getBibleHalt() === 'corrupt') {
        onBibleChange?.(panel);
    }
}

/** The ways out of a halt: Reload for all three, and Copy where there is work to keep. @param {HTMLElement} panel */
function renderRecovery(panel) {
    const halt = getBibleHalt();
    const reload = select(panel, 'reload');
    const copy = select(panel, 'copy');
    const copyArea = select(panel, 'copy-text');

    if (reload) {
        reload.hidden = halt !== 'conflict' && halt !== 'corrupt' && halt !== 'unreadable';

        if (reload.hidden) {
            reloadArmed = false;
        }
        reload.textContent = reloadArmed ? RELOAD_CONFIRM_LABEL : RELOAD_LABEL;
    }
    if (copy) {
        copy.hidden = halt !== 'conflict' && halt !== 'corrupt';

        if (copy.hidden) {
            copy.textContent = 'Copy my edits';
        }
    }
    if (copyArea && copy?.hidden) {
        copyArea.hidden = true;
        copyArea.value = '';
    }
}

/** How many new entries are waiting for a name. @param {HTMLElement} panel */
function renderPending(panel) {
    const pending = select(panel, 'pending');

    if (!pending || !form) {
        return;
    }

    const count = pendingEntries(form).length;

    pending.hidden = count === 0;
    pending.textContent = count === 1
        ? '1 new entry is waiting for a name and is not saved yet.'
        : `${count} new entries are waiting for a name and are not saved yet.`;
}

/**
 * Send one save and reconcile its answer.
 *
 * ⚠️ One save at a time, here rather than in session.js alone: the snapshot has
 * to belong to the request that is really on the wire. A second caller gets the
 * running promise, and the saver re-checks dirtiness when it settles.
 */
function sendSave() {
    if (inFlight) {
        return inFlight;
    }

    const sentForm = form;
    const snapshot = takeSnapshot(sentForm);
    const running = saveBible(snapshot.payload)
        .then((result) => {
            // A Reload may have replaced the form while this ran.
            if (result && form === sentForm) {
                reconcile(sentForm, snapshot, result.data);

                const live = document.getElementById('sillynovel-panel');

                if (live) {
                    renderList(live);
                    renderRelationships(live, { unlessFocused: true });
                }
            }

            return result;
        })
        .finally(() => {
            if (inFlight === running) {
                inFlight = null;
            }
        });

    inFlight = running;

    return running;
}

/** @param {HTMLElement} panel */
function renderList(panel) {
    const list = select(panel, 'list');

    if (!list || !form) {
        return;
    }

    list.replaceChildren(...form.entries.map((entry) => {
        const item = document.createElement('li');
        const button = document.createElement('button');

        button.type = 'button';
        button.className = 'sillynovel-bible-entry';
        button.dataset.key = entry.key;
        button.textContent = entry.name.trim() === '' ? '(unnamed — not saved yet)' : entry.name;

        if (entry.key === selectedKey) {
            button.setAttribute('aria-current', 'true');
        }

        button.addEventListener('click', () => {
            selectedKey = entry.key;
            renderList(panel);
            renderEntryForm(panel);
        });

        item.append(button);
        return item;
    }));
}

/**
 * The reveal choices: the chapters in manuscript order, plus the stored chapter
 * if it no longer exists, so a dangling reveal stays visible as what it is.
 *
 * @param {HTMLElement} panel
 */
function renderRevealOptions(panel) {
    const reveal = select(panel, 'reveal');
    const entry = selectedEntry();

    if (!reveal) {
        return;
    }

    const chapters = getWorkspace()?.project.chapters ?? [];
    const options = [new Option('Visible from the start', '')];

    for (const chapter of chapters) {
        options.push(new Option(`Hidden through “${chapter.title}”`, chapter.id));
    }

    // ⚠️ Without this option the select could not hold the stored id, would show
    // "Visible from the start", and an entry retrieval keeps hidden would look
    // unrestricted. The model keeps the id regardless: only a change to THIS
    // control ever writes `revealAfter`.
    if (entry?.revealAfter && !chapters.some((chapter) => chapter.id === entry.revealAfter)) {
        options.push(new Option('Unavailable chapter — remains hidden', entry.revealAfter));
    }

    reveal.replaceChildren(...options);
    reveal.value = entry?.revealAfter ?? '';
}

/**
 * @param {HTMLElement} panel
 * @param {{unlessFocused?: boolean}} [options] a returning save must not move
 *   the caret out of a relationship the author is typing in
 */
function renderRelationships(panel, { unlessFocused = false } = {}) {
    const container = select(panel, 'relationships');
    const entry = selectedEntry();

    if (!container || !entry) {
        return;
    }
    if (unlessFocused && container.contains(document.activeElement)) {
        return;
    }

    const targets = relationshipTargets(form, entry.key);
    const add = select(panel, 'relationship-add');

    if (add) {
        add.disabled = targets.length === 0;
        add.title = targets.length === 0 ? 'Only saved entries can be related.' : '';
    }

    container.replaceChildren(...entry.relationships.map((relationship, index) => {
        const row = document.createElement('div');
        const target = document.createElement('select');
        const label = document.createElement('input');
        const remove = document.createElement('button');

        row.className = 'sillynovel-bible-relationship';

        target.className = 'sillynovel-bible-relationship-target';
        target.setAttribute('aria-label', 'Related entry');
        target.append(new Option('Choose an entry…', ''), ...targets.map((other) => new Option(other.name, other.id)));
        target.value = relationship.targetId;
        target.addEventListener('change', () => {
            entry.relationships[index].targetId = target.value;
            handleChange(panel);
        });

        label.type = 'text';
        label.className = 'sillynovel-bible-relationship-label';
        label.placeholder = 'how they relate, e.g. trusts';
        label.setAttribute('aria-label', 'Relationship');
        label.value = relationship.label;
        label.addEventListener('input', () => {
            entry.relationships[index].label = label.value;
            handleChange(panel);
        });

        remove.type = 'button';
        remove.className = 'sillynovel-bible-relationship-remove';
        remove.textContent = 'Remove';
        remove.addEventListener('click', () => {
            entry.relationships.splice(index, 1);
            renderRelationships(panel);
            handleChange(panel);
        });

        row.append(target, label, remove);
        return row;
    }));
}

/** @param {HTMLElement} panel */
function renderWarnings(panel) {
    const warnings = select(panel, 'warnings');

    if (!warnings || !form) {
        return;
    }

    const shared = sharedCharacterAliases(form);

    warnings.hidden = shared.length === 0;
    warnings.textContent = shared
        .map(({ alias, names }) => `“${alias}” is shared by ${names.join(' and ')}, so both match it.`)
        .join(' ');
}

/** Paint the fields from the selected entry. Only on selection, never while typing. @param {HTMLElement} panel */
function renderEntryForm(panel) {
    const fields = select(panel, 'form');
    const entry = selectedEntry();

    if (!fields) {
        return;
    }

    fields.hidden = entry === null;
    renderWarnings(panel);

    if (!entry) {
        return;
    }

    select(panel, 'name').value = entry.name;
    select(panel, 'type').value = entry.type;
    select(panel, 'aliases').value = entry.aliases.join(', ');
    select(panel, 'description').value = entry.description;
    select(panel, 'pinned').checked = entry.pinned;
    select(panel, 'hidden').checked = !entry.aiVisible;
    select(panel, 'note').value = entry.knowledgeNote;

    deleteArmed = false;
    select(panel, 'delete').textContent = DELETE_LABEL;

    renderRevealOptions(panel);
    renderRelationships(panel);
    renderUnsavedHint(panel);
}

/** @param {HTMLElement} panel */
function renderUnsavedHint(panel) {
    const hint = select(panel, 'unsaved');
    const entry = selectedEntry();

    if (hint) {
        hint.hidden = !entry || entry.id !== null || entry.name.trim() !== '';
    }
}

function renderLorebooks(panel) {
    const options = select(panel, 'lorebook-options');
    const status = select(panel, 'lorebook-status');
    if (!options || !status) return;

    const available = new Set(listLorebooks());
    const names = [...new Set([...available, ...form.lorebooks])].sort((a, b) => a.localeCompare(b));
    const focused = options.contains(document.activeElement) ? document.activeElement.value : null;
    let restoreFocus;

    options.replaceChildren(...names.map((name) => {
        const label = document.createElement('label');
        label.className = 'sillynovel-bible-check';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = name;
        checkbox.checked = form.lorebooks.includes(name);
        checkbox.disabled = !checkbox.checked && !canAttachLorebook(form, name);
        checkbox.onchange = () => {
            if (setLorebookAttached(form, name, checkbox.checked)) handleChange(panel);
            // Updated in place, not rebuilt: removing the focused checkbox fires
            // the region's focusout, which saves at once instead of debouncing.
            syncLorebooks(panel);
        };
        label.append(checkbox, available.has(name) ? name : name + ' (missing)');
        if (name === focused) restoreFocus = checkbox;
        return label;
    }));

    if (restoreFocus) restoreFocus.focus({ preventScroll: true });
    else if (focused !== null) select(panel, 'lorebooks')?.querySelector('summary')?.focus({ preventScroll: true });

    syncLorebooks(panel);
}

/**
 * Bring the listed checkboxes and the status line in line with the form,
 * without replacing any element. A detached missing book keeps its row until
 * the list is next rendered.
 *
 * @param {HTMLElement} panel
 */
function syncLorebooks(panel) {
    const options = select(panel, 'lorebook-options');
    const status = select(panel, 'lorebook-status');
    if (!options || !status) return;

    const checkboxes = options.querySelectorAll('input[type="checkbox"]');
    for (const checkbox of checkboxes) {
        checkbox.checked = form.lorebooks.includes(checkbox.value);
        checkbox.disabled = !checkbox.checked && !canAttachLorebook(form, checkbox.value);
    }

    status.textContent = checkboxes.length === 0 ? 'No lorebooks are available.' : '';
    if (form.lorebooks.length >= MAX_LOREBOOKS) status.textContent = 'This project has the maximum of 50 lorebooks.';
}

/**
 * The consequences of any edit.
 *
 * @param {HTMLElement} panel
 */
function handleChange(panel) {
    // Changing the entry is the only thing that can fix a refused save.
    clearBibleRejection();

    renderList(panel);
    renderWarnings(panel);
    renderUnsavedHint(panel);
    renderPending(panel);

    // saver.handleChange stays silent while halted, so a halt that an edit just
    // started (a saved entry's name cleared) has to be painted here.
    if (!saver.renderHalt(panel)) {
        saver.handleChange(panel);
    }

    onBibleChange?.(panel);
}

/** @param {HTMLElement} panel */
function renderAll(panel) {
    const unreadable = getBibleHalt() === 'unreadable';
    const columns = select(panel, 'columns');
    const lorebooks = select(panel, 'lorebooks');
    const add = select(panel, 'add');

    if (columns) {
        columns.hidden = unreadable;
    }
    if (lorebooks) {
        lorebooks.hidden = unreadable;
        if (!unreadable && lorebooks.open) renderLorebooks(panel);
    }
    if (add) {
        add.disabled = unreadable;
    }

    renderList(panel);
    renderEntryForm(panel);
    renderPending(panel);

    if (unreadable) {
        setStatus(panel, 'error', `The Story Bible could not be read: ${getBible()?.readError ?? 'unknown error'}`);
    } else if (!saver.renderHalt(panel)) {
        setStatus(panel, 'idle');
    }
}

/**
 * Lock or unlock one panel's region while its Reload runs. Editing a form that
 * is about to be replaced would silently lose the edit, so it is prevented.
 *
 * @param {HTMLElement} panel
 * @param {boolean} locked
 */
function setReloadLocked(panel, locked) {
    const columns = select(panel, 'columns');

    if (columns) {
        columns.inert = locked;
    }
    const lorebooks = select(panel, 'lorebooks');
    if (lorebooks) lorebooks.inert = locked;

    for (const part of ['add', 'reload']) {
        const control = select(panel, part);

        if (control) {
            control.disabled = locked || (part === 'add' && getBibleHalt() === 'unreadable');
        }
    }
}

/**
 * Replace the form from what the server holds. Selection survives by id.
 *
 * ⚠️ The answer may belong to a panel that is gone. If the author closed and
 * reopened while this ran, the reopened panel has its own form and perhaps new
 * edits, and session.js answers null. So the result applies only if this is still
 * the latest request, for the same form, in the same connected panel. Anything
 * else is dropped, the failure message included.
 *
 * @param {HTMLElement} panel
 */
async function reloadNow(panel) {
    const startedForm = form;
    const keptId = selectedEntry()?.id ?? null;

    reloadRequest += 1;

    const request = reloadRequest;
    const stillCurrent = () => request === reloadRequest && form === startedForm && panel.isConnected;

    saver.cancel();
    reloadingForm = startedForm;
    setReloadLocked(panel, true);
    setStatus(panel, 'saving', 'Reloading…');

    try {
        const loaded = await reloadBible();

        if (!stillCurrent()) {
            return;
        }

        setReloadLocked(panel, false);

        if (loaded === null) {
            renderAll(panel);
            return;
        }

        form = createForm(loaded.data);
        selectedKey = form.entries.find((entry) => entry.id === keptId)?.key ?? null;
        renderAll(panel);
        onBibleChange?.(panel);
    } catch (error) {
        if (stillCurrent()) {
            setReloadLocked(panel, false);
            setStatus(panel, 'error', error?.message ?? 'The Story Bible could not be reloaded.');
        }
    } finally {
        if (reloadingForm === startedForm) {
            reloadingForm = null;
        }
    }
}

/** Does the form hold anything a Reload would throw away? */
function hasUnsavedWork() {
    const saved = getBible();

    return Boolean(form) && (pendingEntries(form).length > 0
        || (saved?.data ? serializeForm(form) !== serializeSaved(saved.data) : false));
}

/** @param {HTMLElement} panel */
async function copyEdits(panel) {
    const chapters = getWorkspace()?.project.chapters ?? [];
    const titles = Object.fromEntries(chapters.map((chapter) => [chapter.id, chapter.title]));
    const text = formToText(form, titles);
    const copied = await copyText(text);
    const copy = select(panel, 'copy');
    const area = select(panel, 'copy-text');

    if (copy) {
        copy.textContent = copied ? 'Copied' : 'Could not copy — select the text below';
    }
    if (area && !copied) {
        area.value = text;
        area.hidden = false;
        area.select();
    }
}

/** Read every field through one listener. @param {HTMLElement} panel */
function wireFields(panel) {
    const edit = (part, apply) => {
        select(panel, part)?.addEventListener(part === 'pinned' || part === 'hidden' || part === 'type' || part === 'reveal'
            ? 'change'
            : 'input', (event) => {
            const entry = selectedEntry();

            if (entry) {
                apply(entry, event.target);
                handleChange(panel);
            }
        });
    };

    edit('name', (entry, field) => { entry.name = field.value; });
    edit('type', (entry, field) => { entry.type = field.value; });
    edit('aliases', (entry, field) => { entry.aliases = parseAliases(field.value); });
    edit('description', (entry, field) => { entry.description = field.value; });
    edit('pinned', (entry, field) => { entry.pinned = field.checked; });
    edit('hidden', (entry, field) => { entry.aiVisible = !field.checked; });
    edit('reveal', (entry, field) => { entry.revealAfter = field.value === '' ? null : field.value; });
    edit('note', (entry, field) => { entry.knowledgeNote = field.value; });
}

/**
 * Mount the region. Called once per panel mount, after the workspace resolved.
 *
 * `createSaver` and `copyToClipboard` are handed in rather than imported, because
 * view.js owns them and importing back from view.js would be a cycle. There is
 * one saver machine, not a second copy. Its contract is strings: `read` and
 * `saved` return the two sides of a stable serialization (bible-model.js), so
 * its dirty comparison works unchanged on structured data. `save` ignores the
 * string it is passed and takes a snapshot of the form in the same tick, because
 * reconciling needs the local keys the string leaves out.
 *
 * The one thing it does not do for this document is the close: see
 * flushBibleOnClose.
 *
 * @param {HTMLElement} panel
 * @param {{createSaver: Function, copyToClipboard: Function, debounceMs: number, onChange?: Function}} options
 */
export function mountBible(panel, { createSaver, copyToClipboard, debounceMs, onChange }) {
    const saved = getBible();

    form = saved?.data ? createForm(saved.data) : createForm({ entries: [], lorebooks: [] });
    selectedKey = null;
    reloadArmed = false;
    reloadRequest += 1;
    reloadingForm = null;
    copyText = copyToClipboard;
    onBibleChange = onChange;

    saver = createSaver({
        name: 'story bible',
        debounceMs,
        read: () => (form ? serializeForm(form) : null),
        saved: () => {
            const current = getBible();
            return current?.data ? serializeSaved(current.data) : null;
        },
        halt: () => (form && hasBlankSavedName(form) ? 'unnamed' : getBibleHalt()),
        save: () => sendSave(),
        status: setStatus,
        haltStatus: {
            conflict: ['conflict', undefined],
            unnamed: ['error', UNNAMED_MESSAGE],
            rejected: ['error', REJECTED_MESSAGE],
            corrupt: ['error', CORRUPT_MESSAGE],
            unreadable: ['error', 'The Story Bible could not be read, so nothing here can be saved.'],
        },
    });

    const toggle = select(panel, 'toggle');
    const body = select(panel, 'body');

    if (toggle && body) {
        // Explicit, as for the profile, so "collapsed by default" is our guarantee.
        body.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
        toggle.onclick = () => {
            const open = toggle.getAttribute('aria-expanded') === 'true';
            toggle.setAttribute('aria-expanded', String(!open));
            body.hidden = open;
        };

        // Leaving the region saves, the way leaving the editor does. Moving
        // between its own fields does not.
        body.addEventListener('focusout', (event) => {
            if (!(event.relatedTarget instanceof Node) || !body.contains(event.relatedTarget)) {
                void saver.autoSave(panel);
            }
        });
    }

    const lorebooks = select(panel, 'lorebooks');
    lorebooks?.addEventListener('toggle', () => {
        if (lorebooks.open && !lorebooks.hidden) renderLorebooks(panel);
    });

    const type = select(panel, 'type');

    if (type) {
        type.replaceChildren(...ENTRY_TYPES.map((value) => new Option(value, value)));
    }

    wireFields(panel);

    const add = select(panel, 'add');

    if (add) {
        add.onclick = () => {
            const entry = addEntry(form);
            selectedKey = entry.key;
            renderList(panel);
            renderEntryForm(panel);
            renderPending(panel);
            select(panel, 'name')?.focus();
        };
    }

    const addRelationship = select(panel, 'relationship-add');

    if (addRelationship) {
        addRelationship.onclick = () => {
            const entry = selectedEntry();

            if (entry) {
                entry.relationships.push({ targetId: '', label: '' });
                renderRelationships(panel);
            }
        };
    }

    // Two clicks rather than a popup: there is no undo once the save lands.
    const remove = select(panel, 'delete');

    if (remove) {
        remove.onclick = () => {
            const entry = selectedEntry();

            if (!entry) {
                return;
            }
            if (!deleteArmed) {
                deleteArmed = true;
                remove.textContent = DELETE_CONFIRM_LABEL;
                return;
            }

            removeEntry(form, entry.key);
            selectedKey = null;
            renderEntryForm(panel);
            handleChange(panel);
        };
    }

    const reload = select(panel, 'reload');

    if (reload) {
        // Reloading throws away what the form holds, so with unsaved work it
        // takes a second click that says so.
        reload.onclick = () => {
            if (hasUnsavedWork() && !reloadArmed) {
                reloadArmed = true;
                renderRecovery(panel);
                return;
            }

            reloadArmed = false;
            void reloadNow(panel);
        };
    }

    const copy = select(panel, 'copy');

    if (copy) {
        copy.onclick = () => { void copyEdits(panel); };
    }

    renderAll(panel);

    const closeFailure = takeBibleCloseFailure();

    if (closeFailure) {
        setStatus(panel, 'error', `Your last edits could not be saved when the panel closed: ${closeFailure}`);
    }
}

/** A save trigger for view.js: Ctrl-S inside the region, and the tab being hidden. @param {HTMLElement} panel */
export function autoSaveBible(panel) {
    return saver?.autoSave(panel);
}

/**
 * Finish saving after the panel has gone: wait for the request on the wire, take
 * its ids and revision, then send whatever the form still holds beyond it.
 *
 * Nothing can edit `closing` any more, so one follow-up reaches the latest state.
 * It stays alive past `form` being replaced, and the reopen that would replace it
 * waits for this first (session.js settlePendingBibleSave).
 */
async function drainAfterClose({ closing, running, projectId, etag, savedText }) {
    let revision = etag;
    let text = savedText;

    try {
        if (running) {
            // sendSave's own handler has already reconciled `closing` by the time
            // this resumes, so the snapshot below carries the returned ids.
            const answer = await running;

            if (answer) {
                revision = answer.etag;
                text = serializeSaved(answer.data);
            }
        }

        if (serializeForm(closing) !== text) {
            const snapshot = takeSnapshot(closing);
            const answer = await putBibleAfterClose(projectId, snapshot.payload, revision);

            reconcile(closing, snapshot, answer.bible);
        }
    } catch (error) {
        console.error('[SillyNovel] story bible save after close failed', error);
        noteBibleCloseFailure(error?.message ?? 'unknown error');
    }
}

/**
 * Save as the panel closes.
 *
 * ⚠️ NOT the saver's single best-effort flushOnClose. With a save already running,
 * that would coalesce onto the older request and lose any edit made since. And
 * the workspace is reset straight after this returns, so the running save's answer
 * would be the only record of the ids it assigned.
 *
 * A new entry that was never named stays local by design, so it goes with the
 * panel. Closing the tab itself cannot wait for any of this.
 *
 * @param {HTMLElement} panel
 */
export function flushBibleOnClose(panel) {
    saver?.cancel();

    const saved = getBible();
    const projectId = getWorkspace()?.project.id;

    if (!form || !saved?.data || !projectId) {
        return;
    }

    // The author chose to discard this form, and the Reload is still replacing it.
    if (reloadingForm === form) {
        return;
    }

    const savedText = serializeSaved(saved.data);

    // Nothing is sent over a halt or a cleared name, and the next open says so.
    if (serializeForm(form) !== savedText && (getBibleHalt() !== null || hasBlankSavedName(form))) {
        noteBibleCloseFailure(hasBlankSavedName(form)
            ? 'a saved entry had no name.'
            : 'saving had stopped because of a problem shown in the region.');
        return;
    }

    if (!inFlight && serializeForm(form) === savedText) {
        return;
    }

    trackBibleCloseDrain(drainAfterClose({
        closing: form, running: inFlight, projectId, etag: saved.etag, savedText,
    }));
}

/** The chapter list changed or moved: keep the reveal choices honest. @param {HTMLElement} panel */
export function refreshBibleChapters(panel) {
    renderRevealOptions(panel);
}
