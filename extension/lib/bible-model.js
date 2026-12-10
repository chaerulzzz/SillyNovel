/**
 * SillyNovel — the Story Bible editor's form state.
 *
 * ⚠️ PURE. No DOM, no SillyTavern, no network, so Node can test it
 * (tests/phase-4/bible-model.test.js). bible-view.js paints this; session.js
 * saves what it produces. The write contract is ARCHITECTURE.md §9.
 *
 * A form entry carries a stable browser-local `key` that is never sent and
 * never stored, separate from the server's `id`. An entry has no id until its
 * first successful save, and the key is how a returned id finds its entry.
 */

/** The fixed entry types, in the order the editor offers them. */
export const ENTRY_TYPES = Object.freeze(['character', 'location', 'object', 'faction', 'rule']);

export const MAX_LOREBOOKS = 50;
const MAX_LOREBOOK_NAME_BYTES = 200;
const lorebookEncoder = new TextEncoder();

/** The same attachment limits as the Story Bible save endpoint. */
export function canAttachLorebook(form, name) {
    return typeof name === 'string' && !form.lorebooks.includes(name) && form.lorebooks.length < MAX_LOREBOOKS
        && name.trim() !== '' && lorebookEncoder.encode(name).length <= MAX_LOREBOOK_NAME_BYTES;
}

/** Change only the project's attachment names. Existing missing names can be removed. */
export function setLorebookAttached(form, name, attached) {
    if (attached) {
        if (!canAttachLorebook(form, name)) return false;
        form.lorebooks.push(name);
        return true;
    }

    const index = form.lorebooks.indexOf(name);
    if (index < 0) return false;
    form.lorebooks.splice(index, 1);
    return true;
}

let lastKey = 0;
const nextKey = () => {
    lastKey += 1;
    return `entry-${lastKey}`;
};

/**
 * @typedef {{key: string, id: string|null, type: string, name: string,
 *   aliases: string[], description: string, pinned: boolean,
 *   relationships: Array<{targetId: string, label: string}>,
 *   aiVisible: boolean, revealAfter: string|null, knowledgeNote: string}} FormEntry
 * @typedef {{entries: FormEntry[], lorebooks: string[]}} BibleForm
 */

function toFormEntry(entry) {
    return {
        key: nextKey(),
        id: entry.id,
        type: entry.type,
        name: entry.name,
        aliases: [...entry.aliases],
        description: entry.description,
        pinned: entry.pinned,
        relationships: entry.relationships.map(({ targetId, label }) => ({ targetId, label })),
        aiVisible: entry.aiVisible,
        revealAfter: entry.revealAfter,
        knowledgeNote: entry.knowledgeNote,
    };
}

/**
 * Build a form from a saved document.
 *
 * Unknown fields are deliberately not carried: the server preserves them per
 * entry by id, whether or not a client sends them (ARCHITECTURE.md §9).
 *
 * @param {{entries: object[], lorebooks: string[]}} saved
 * @returns {BibleForm}
 */
export function createForm(saved) {
    return {
        entries: saved.entries.map(toFormEntry),
        lorebooks: [...saved.lorebooks],
    };
}

/**
 * A new, unnamed entry. Visible and unpinned, the same as a blank form looks.
 *
 * @param {BibleForm} form
 * @returns {FormEntry}
 */
export function addEntry(form) {
    const entry = {
        key: nextKey(),
        id: null,
        type: 'character',
        name: '',
        aliases: [],
        description: '',
        pinned: false,
        relationships: [],
        aiVisible: true,
        revealAfter: null,
        knowledgeNote: '',
    };

    form.entries.push(entry);

    return entry;
}

/**
 * Delete an entry, and every relationship pointing at it, in the same edit. The
 * server refuses a relationship to an entry missing from the resulting document.
 *
 * @param {BibleForm} form
 * @param {string} key
 */
export function removeEntry(form, key) {
    const target = form.entries.find((entry) => entry.key === key);

    if (!target) {
        return;
    }

    form.entries = form.entries.filter((entry) => entry.key !== key);

    if (target.id !== null) {
        for (const entry of form.entries) {
            entry.relationships = entry.relationships.filter((r) => r.targetId !== target.id);
        }
    }
}

/**
 * Comma-separated nicknames from the editor's text field: trimmed, blanks
 * dropped, exact duplicates merged, first occurrence kept. Called only when the
 * author edits the field, so a stored alias holding a comma survives untouched
 * until then.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parseAliases(text) {
    const aliases = [];

    for (const part of text.split(',')) {
        const alias = part.trim();
        if (alias !== '' && !aliases.includes(alias)) {
            aliases.push(alias);
        }
    }

    return aliases;
}

/**
 * A new entry stays in the browser until it has a name: the server refuses a
 * blank name, and an unnamed entry can never be matched anyway. An already
 * saved entry whose name was cleared IS included — see hasBlankSavedName.
 *
 * @param {FormEntry} entry
 */
export function isSaveable(entry) {
    return entry.id !== null || entry.name.trim() !== '';
}

/**
 * Has a SAVED entry had its name cleared? Saving stops until it is fixed:
 * sending it would be refused, and leaving it out would delete the entry.
 *
 * @param {BibleForm} form
 */
export function hasBlankSavedName(form) {
    return form.entries.some((entry) => entry.id !== null && entry.name.trim() === '');
}

/**
 * New entries still waiting for a name. They are never sent, so they never read
 * as an unsaved change and never cause a PUT, and every other entry goes on
 * saving normally while they wait.
 *
 * @param {BibleForm} form
 * @returns {FormEntry[]}
 */
export function pendingEntries(form) {
    return form.entries.filter((entry) => !isSaveable(entry));
}

function knownFields(entry) {
    return {
        type: entry.type,
        name: entry.name,
        aliases: entry.aliases,
        description: entry.description,
        pinned: entry.pinned,
        relationships: entry.relationships.map(({ targetId, label }) => ({ targetId, label })),
        aiVisible: entry.aiVisible,
        revealAfter: entry.revealAfter,
        knowledgeNote: entry.knowledgeNote,
    };
}

function fieldsWithChosenRelationships(entry) {
    const fields = knownFields(entry);
    fields.relationships = fields.relationships.filter(({ targetId }) => targetId !== '');
    return fields;
}

/** Copy the named entries from the live form, including entries awaiting an id. */
export function snapshotForRetrieval(form) {
    return {
        entries: (form?.entries ?? []).filter((entry) => entry.name.trim() !== '').map((entry) => ({
            id: entry.id ?? entry.key,
            ...fieldsWithChosenRelationships(entry),
            aliases: [...entry.aliases],
        })),
        lorebooks: [...(form?.lorebooks ?? [])],
    };
}

/** First-save ID reconciliation is invisible to an already measured prompt. */
export function bibleRetrievalSignature({ entries, lorebooks }) {
    const positions = new Map(entries.map(({ id }, index) => [id, index]));
    return JSON.stringify({
        lorebooks,
        entries: entries.map(({ id, relationships, ...fields }) => ({
            ...fields,
            // The target position also detects a saved UUID being attached to a different entry.
            relationships: relationships.map((relationship) => ({
                ...relationship,
                targetPosition: positions.get(relationship.targetId) ?? null,
            })),
        })),
    });
}

/**
 * What a save would send: saveable entries only, with no local keys, and a
 * relationship row counted only once its target has been chosen.
 *
 * @param {BibleForm} form
 * @returns {{lorebooks: string[], entries: object[]}}
 */
export function buildPayload(form) {
    return {
        lorebooks: [...form.lorebooks],
        entries: form.entries.filter(isSaveable).map((entry) => {
            const known = fieldsWithChosenRelationships(entry);
            return entry.id === null ? known : { id: entry.id, ...known };
        }),
    };
}

/**
 * The form as text, for the saver's dirty comparison.
 *
 * @param {BibleForm} form
 * @returns {string}
 */
export function serializeForm(form) {
    return JSON.stringify(buildPayload(form));
}

/**
 * A saved document as the same text: known fields only, so a preserved unknown
 * field never reads as an unsaved change.
 *
 * @param {{entries: object[], lorebooks: string[]}} saved
 * @returns {string}
 */
export function serializeSaved(saved) {
    return JSON.stringify({
        lorebooks: saved.lorebooks,
        entries: saved.entries.map((entry) => ({ id: entry.id, ...knownFields(entry) })),
    });
}

/**
 * Freeze what one save submits: the payload, and the local key at each
 * position. Taken once, when the request is sent.
 *
 * @param {BibleForm} form
 * @returns {{keys: string[], payload: object}}
 */
export function takeSnapshot(form) {
    return {
        keys: form.entries.filter(isSaveable).map((entry) => entry.key),
        payload: buildPayload(form),
    };
}

/**
 * Hand a save's returned ids to the form.
 *
 * ⚠️ Through the SUBMITTED snapshot, never the form's current positions. The
 * server answers in request order, so response position i belongs to the entry
 * at position i of the snapshot, and its local key finds that entry wherever it
 * is now. If the author deleted an entry while the request ran, the others have
 * shifted, and matching by current position would hand them the wrong ids. An
 * entry deleted mid-save is simply absent: its id goes unused, and the next save
 * omits it, which deletes it on the server.
 *
 * Only ids move. Every other field stays as the form holds it, so edits made
 * during the request survive, and show as unsaved because they differ from what
 * came back.
 *
 * @param {BibleForm} form
 * @param {{keys: string[]}} snapshot
 * @param {{entries: Array<{id: string}>}} saved
 */
export function reconcile(form, snapshot, saved) {
    if (saved.entries.length !== snapshot.keys.length) {
        throw new Error('The server returned a different number of entries than were submitted.');
    }

    snapshot.keys.forEach((key, position) => {
        const entry = form.entries.find((candidate) => candidate.key === key);

        if (entry && entry.id === null) {
            entry.id = saved.entries[position].id;
        }
    });
}

/**
 * Who an entry may have a relationship with. v1 restriction: only saved entries
 * have ids, so a brand-new entry is not offered until its first save lands.
 *
 * @param {BibleForm} form
 * @param {string} key the entry being edited
 * @returns {FormEntry[]}
 */
export function relationshipTargets(form, key) {
    return form.entries.filter((entry) => entry.key !== key && entry.id !== null);
}

/**
 * The form as readable text, so an author facing a conflict can keep their work
 * before a Reload replaces it.
 *
 * A reveal restriction is part of that work: it names the chapter, with its id so
 * it can be restored exactly, and says so plainly when the chapter is gone.
 *
 * @param {BibleForm} form
 * @param {Record<string, string>} [chapterTitles] chapter id → title
 * @returns {string}
 */
export function formToText(form, chapterTitles = {}) {
    const nameOf = (id) => form.entries.find((entry) => entry.id === id)?.name ?? id;

    const entries = form.entries.map((entry) => {
        const lines = [`${entry.name.trim() === '' ? '(unnamed)' : entry.name} [${entry.type}]`];

        if (entry.aliases.length > 0) {
            lines.push(`Nicknames: ${entry.aliases.join(', ')}`);
        }
        if (entry.description !== '') {
            lines.push(entry.description);
        }
        if (entry.knowledgeNote !== '') {
            lines.push(`Who knows this: ${entry.knowledgeNote}`);
        }
        for (const relationship of entry.relationships) {
            lines.push(`${relationship.label || 'Related to'}: ${nameOf(relationship.targetId)}`);
        }
        if (entry.pinned) {
            lines.push('Pinned');
        }
        if (!entry.aiVisible) {
            lines.push('Hidden from the AI');
        }
        if (entry.revealAfter !== null) {
            const title = chapterTitles[entry.revealAfter];

            lines.push(title === undefined
                ? `Hidden through an unavailable chapter (${entry.revealAfter})`
                : `Hidden through “${title}” (${entry.revealAfter})`);
        }

        return lines.join('\n');
    }).join('\n\n');

    const attachments = form.lorebooks.length ? 'Lorebooks:\n' + form.lorebooks.join('\n') : '';
    return [attachments, entries].filter(Boolean).join('\n\n');
}

/**
 * Nicknames shared by two `character` entries. Allowed, and only warned about:
 * a `rule` entry sharing a character's nickname is the deliberate pattern for
 * revealing more later (ARCHITECTURE.md §6), so it never warns.
 *
 * @param {BibleForm} form
 * @returns {Array<{alias: string, names: string[]}>}
 */
export function sharedCharacterAliases(form) {
    const owners = new Map();

    for (const entry of form.entries) {
        if (entry.type !== 'character') {
            continue;
        }
        for (const alias of new Set([entry.name, ...entry.aliases])) {
            if (alias.trim() === '') {
                continue;
            }
            owners.set(alias, [...(owners.get(alias) ?? []), entry.name]);
        }
    }

    return [...owners]
        .filter(([, names]) => names.length > 1)
        .map(([alias, names]) => ({ alias, names }));
}
