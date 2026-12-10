/**
 * Phase 4 checkpoint 3 — the Story Bible editor's form state, in pure Node.
 * Must pass: exit 0. The browser half is bible-editor.console.js.
 *
 *   node --test tests/phase-4/bible-model.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
    addEntry, bibleRetrievalSignature, buildPayload, createForm, formToText, hasBlankSavedName, isSaveable, parseAliases,
    pendingEntries, reconcile, relationshipTargets, removeEntry, serializeForm, serializeSaved, setLorebookAttached,
    sharedCharacterAliases, snapshotForRetrieval, takeSnapshot,
} from '../../extension/lib/bible-model.js';

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const stored = (overrides) => ({
    id: ID(1), type: 'character', name: 'Mara', aliases: [], description: '', pinned: false,
    relationships: [], aiVisible: true, revealAfter: null, knowledgeNote: '', ...overrides,
});
const emptyForm = () => createForm({ entries: [], lorebooks: [] });

/** Add a named new entry, as the editor does. */
function added(form, name) {
    const entry = addEntry(form);
    entry.name = name;
    return entry;
}

/** What the server would answer: entries in request order, new ones with fresh ids. */
function serverAnswers(payload, nextId) {
    return { lorebooks: payload.lorebooks, entries: payload.entries.map((e) => ({ id: e.id ?? nextId(), ...e })) };
}

describe('the live Bible used by retrieval', () => {
    test('projects named unsaved entries and drops unnamed entries and blank relationships', () => {
        const form = createForm({ entries: [stored()], lorebooks: ['Greywater Lore'] });
        const first = added(form, 'Tomas');
        const second = added(form, 'Rose');
        addEntry(form).pinned = true;
        first.relationships.push({ targetId: '', label: 'draft label' }, { targetId: ID(1), label: 'trusts' });
        first.aliases.push('Captain');
        const snapshot = snapshotForRetrieval(form);
        first.aliases.push('later edit');

        assert.deepEqual(snapshot.entries.map(({ id }) => id), [ID(1), first.key, second.key]);
        assert.deepEqual(snapshot.entries[1].aliases, ['Captain']);
        assert.deepEqual(snapshot.entries[1].relationships, [{ targetId: ID(1), label: 'trusts' }]);
        assert.deepEqual(snapshot.lorebooks, ['Greywater Lore']);
    });

    test('an unsaved edit changes the signature, but first-save id assignment does not', () => {
        const form = emptyForm();
        const entry = added(form, 'Mara');
        const sign = () => bibleRetrievalSignature(snapshotForRetrieval(form));
        const original = sign();
        entry.aiVisible = false;
        const hidden = sign();
        assert.notEqual(hidden, original);
        const request = takeSnapshot(form);
        reconcile(form, request, serverAnswers(request.payload, () => ID(3)));
        assert.equal(sign(), hidden);
    });

    test('preserves the meaning of a relationship target in the signature', () => {
        const form = createForm({
            entries: [
                stored({ relationships: [{ targetId: ID(2), label: 'trusts' }] }),
                stored({ id: ID(2), name: 'Tomas' }),
                stored({ id: ID(3), name: 'Rose', aiVisible: false }),
            ],
            lorebooks: [],
        });
        const sign = () => bibleRetrievalSignature(snapshotForRetrieval(form));
        const original = sign();
        [form.entries[1].id, form.entries[2].id] = [ID(3), ID(2)];
        assert.notEqual(sign(), original);
    });
});

describe('project lorebook attachments', () => {
    test('attach and detach change the saved payload and retrieval signature', () => {
        const form = emptyForm();
        const signature = bibleRetrievalSignature(snapshotForRetrieval(form));
        assert.equal(setLorebookAttached(form, 'Harbour', true), true);
        assert.equal(setLorebookAttached(form, 'Harbour', true), false);
        assert.deepEqual(buildPayload(form).lorebooks, ['Harbour']);
        assert.notEqual(bibleRetrievalSignature(snapshotForRetrieval(form)), signature);
        assert.match(formToText(form), /Lorebooks:\nHarbour/);
        assert.equal(setLorebookAttached(form, 'Harbour', false), true);
        assert.equal(bibleRetrievalSignature(snapshotForRetrieval(form)), signature);
    });

    test('a stored name missing in SillyTavern can still be detached', () => {
        const form = createForm({ entries: [], lorebooks: ['Gone'] });
        assert.equal(setLorebookAttached(form, 'Gone', false), true);
        assert.deepEqual(form.lorebooks, []);
    });

    test('matches the server UTF-8 byte and count caps', () => {
        const form = emptyForm();
        assert.equal(setLorebookAttached(form, ' ', true), false);
        assert.equal(setLorebookAttached(form, 'é'.repeat(101), true), false);
        assert.equal(setLorebookAttached(form, 'é'.repeat(100), true), true);
        for (let index = 1; index < 50; index += 1) {
            assert.equal(setLorebookAttached(form, 'Book ' + index, true), true);
        }
        assert.equal(setLorebookAttached(form, 'Book 50', true), false);
        assert.equal(setLorebookAttached(form, 'Book 1', false), true);
        assert.equal(setLorebookAttached(form, 'Book 50', true), true);
    });
});

describe('a form round-trips a saved document', () => {
    test('nothing reads as dirty after loading, even with unknown fields stored', () => {
        const saved = {
            schemaVersion: 1,
            lorebooks: ['Greywater Lore'],
            futureTop: 1,
            entries: [
                stored({ aliases: ['the Captain'], futureField: 'x', relationships: [{ targetId: ID(2), label: 'trusts' }] }),
                stored({ id: ID(2), name: 'Tomas', revealAfter: ID(9), aiVisible: false, pinned: true, knowledgeNote: 'n' }),
            ],
        };
        assert.equal(serializeForm(createForm(saved)), serializeSaved(saved));
    });

    test('a stored alias holding a comma is left alone until the field is edited', () => {
        const form = createForm({ entries: [stored({ aliases: ['Smith, John'] })], lorebooks: [] });
        assert.deepEqual(buildPayload(form).entries[0].aliases, ['Smith, John']);
    });

    test('local keys are never sent', () => {
        const form = emptyForm();
        added(form, 'Mara');
        assert.ok(!JSON.stringify(buildPayload(form)).includes('entry-'));
    });
});

describe('a new entry stays local until it has a name', () => {
    test('an unnamed or whitespace-named new entry is not in the payload', () => {
        const form = emptyForm();
        const entry = addEntry(form);
        assert.equal(isSaveable(entry), false);
        assert.deepEqual(buildPayload(form).entries, []);
        entry.name = '   ';
        assert.deepEqual(buildPayload(form).entries, []);
        assert.equal(serializeForm(form), serializeSaved({ entries: [], lorebooks: [] }), 'so it reads as nothing to save');
    });

    test('once named it is sent, without an id', () => {
        const form = emptyForm();
        added(form, 'Mara');
        const [sent] = buildPayload(form).entries;
        assert.equal(sent.name, 'Mara');
        assert.equal('id' in sent, false);
    });

    test('a saved entry with a cleared name stops saving instead of being dropped', () => {
        const form = createForm({ entries: [stored()], lorebooks: [] });
        assert.equal(hasBlankSavedName(form), false);
        form.entries[0].name = ' ';
        assert.equal(hasBlankSavedName(form), true);
        assert.equal(buildPayload(form).entries.length, 1, 'never omitted: omitting would delete it');
    });
});

describe('a pending entry neither blocks nor repeats', () => {
    test('it is counted as pending, and other edits still read as unsaved and are sent', () => {
        const saved = { entries: [stored()], lorebooks: [] };
        const form = createForm(saved);
        const blank = addEntry(form);
        assert.deepEqual(pendingEntries(form), [blank]);
        assert.equal(serializeForm(form), serializeSaved(saved), 'alone it reads as nothing to save, so no PUT');
        form.entries[0].description = 'a valid edit';
        assert.notEqual(serializeForm(form), serializeSaved(saved));
        assert.deepEqual(buildPayload(form).entries.map((e) => e.name), ['Mara']);
    });

    test('after that edit saves, it reads as clean again, so no identical PUT follows', () => {
        const form = createForm({ entries: [stored()], lorebooks: [] });
        addEntry(form);
        form.entries[0].description = 'a valid edit';
        const snapshot = takeSnapshot(form);
        const saved = { lorebooks: [], entries: snapshot.payload.entries };
        reconcile(form, snapshot, saved);
        assert.equal(serializeForm(form), serializeSaved(saved));
        assert.equal(pendingEntries(form).length, 1);
    });
});

describe('a reveal chapter that no longer exists stays hidden', () => {
    test('editing another field keeps the id, and the form still reads as clean first', () => {
        const missing = '843cac4a-4506-4dbc-9832-b99fb5c6f32d';
        const saved = { entries: [stored({ revealAfter: missing })], lorebooks: [] };
        const form = createForm(saved);
        assert.equal(serializeForm(form), serializeSaved(saved));
        form.entries[0].description = 'another field';
        assert.equal(buildPayload(form).entries[0].revealAfter, missing, 'never falls back to unrestricted');
    });
});

describe('copying work before a Reload', () => {
    test('the text holds what the author would otherwise lose, pending entries included', () => {
        const form = createForm({
            lorebooks: [],
            entries: [
                stored({ aliases: ['the Captain'], description: 'Captain.', knowledgeNote: 'Alden knew.', relationships: [{ targetId: ID(2), label: 'trusts' }], aiVisible: false }),
                stored({ id: ID(2), name: 'Tomas' }),
            ],
        });
        addEntry(form).description = 'a pending thought';
        const text = formToText(form);
        for (const part of ['Mara [character]', 'Nicknames: the Captain', 'Captain.', 'Who knows this: Alden knew.', 'trusts: Tomas', 'Hidden from the AI', '(unnamed)', 'a pending thought']) {
            assert.ok(text.includes(part), part);
        }
    });
});

describe('copying a reveal restriction', () => {
    const missing = '843cac4a-4506-4dbc-9832-b99fb5c6f32d';
    const chapter = 'c7e4db9b-b895-45fe-8256-a84487e29bd9';

    test('it names the chapter and its id when the chapter is known', () => {
        const form = createForm({ entries: [stored({ revealAfter: chapter })], lorebooks: [] });
        assert.ok(formToText(form, { [chapter]: 'The Bell Tower' }).includes(`Hidden through “The Bell Tower” (${chapter})`));
    });

    test('it keeps the id when the chapter is unavailable', () => {
        const form = createForm({ entries: [stored({ revealAfter: missing })], lorebooks: [] });
        assert.ok(formToText(form).includes(`Hidden through an unavailable chapter (${missing})`));
    });

    test('an unrestricted entry says nothing about a reveal', () => {
        const form = createForm({ entries: [stored()], lorebooks: [] });
        assert.ok(!formToText(form).includes('Hidden through'));
    });
});

describe('reconciling returned ids', () => {
    test('new entries get their ids, and the form then reads as saved', () => {
        const form = emptyForm();
        added(form, 'Mara');
        added(form, 'Tomas');
        const snapshot = takeSnapshot(form);
        let n = 10;
        const saved = serverAnswers(snapshot.payload, () => ID(n += 1));
        reconcile(form, snapshot, saved);
        assert.deepEqual(form.entries.map((e) => [e.name, e.id]), [['Mara', ID(11)], ['Tomas', ID(12)]]);
        assert.equal(serializeForm(form), serializeSaved(saved));
    });

    test('DELETE DURING SAVE: A is deleted mid-flight, B still gets B\'s id, and the next save removes A', () => {
        const form = emptyForm();
        const a = added(form, 'A');
        const b = added(form, 'B');
        const snapshot = takeSnapshot(form);

        removeEntry(form, a.key);                    // B moves to position 0 before the answer lands
        assert.equal(form.entries[0].key, b.key);

        const saved = { lorebooks: [], entries: [
            { id: ID(21), ...snapshot.payload.entries[0] },
            { id: ID(22), ...snapshot.payload.entries[1] },
        ] };
        reconcile(form, snapshot, saved);

        assert.equal(b.id, ID(22), 'B has B\'s id, not the id at its current position');
        assert.deepEqual(form.entries.map((e) => e.id), [ID(22)]);
        assert.notEqual(serializeForm(form), serializeSaved(saved), 'still dirty, so a save follows');
        assert.deepEqual(buildPayload(form).entries.map((e) => e.id), [ID(22)], 'and that save omits A');
    });

    test('an entry added during a save stays new, and is not given an id', () => {
        const form = emptyForm();
        added(form, 'A');
        const snapshot = takeSnapshot(form);
        const late = added(form, 'Late');
        reconcile(form, snapshot, serverAnswers(snapshot.payload, () => ID(31)));
        assert.equal(late.id, null);
        assert.equal('id' in buildPayload(form).entries[1], false);
    });

    test('edits made during a save survive and read as unsaved', () => {
        const form = emptyForm();
        const a = added(form, 'A');
        const snapshot = takeSnapshot(form);
        a.description = 'typed while the request ran';
        const saved = serverAnswers(snapshot.payload, () => ID(41));
        reconcile(form, snapshot, saved);
        assert.equal(a.description, 'typed while the request ran');
        assert.equal(a.id, ID(41));
        assert.notEqual(serializeForm(form), serializeSaved(saved));
    });

    test('an unnamed local entry does not shift the positions', () => {
        const form = emptyForm();
        const blank = addEntry(form);
        const named = added(form, 'Named');
        const snapshot = takeSnapshot(form);
        reconcile(form, snapshot, serverAnswers(snapshot.payload, () => ID(51)));
        assert.equal(blank.id, null);
        assert.equal(named.id, ID(51));
    });

    test('a response of the wrong length is refused, not guessed at', () => {
        const form = emptyForm();
        added(form, 'A');
        assert.throws(() => reconcile(form, takeSnapshot(form), { entries: [] }));
    });
});

describe('deleting and relating', () => {
    test('deleting an entry removes relationships pointing at it, in the same edit', () => {
        const form = createForm({
            lorebooks: [],
            entries: [stored({ relationships: [{ targetId: ID(2), label: 'trusts' }] }), stored({ id: ID(2), name: 'Tomas' })],
        });
        removeEntry(form, form.entries[1].key);
        assert.deepEqual(buildPayload(form).entries[0].relationships, []);
    });

    test('only saved entries, and never the entry itself, can be targets', () => {
        const form = createForm({ entries: [stored(), stored({ id: ID(2), name: 'Tomas' })], lorebooks: [] });
        const fresh = added(form, 'New');
        assert.deepEqual(relationshipTargets(form, form.entries[0].key).map((e) => e.name), ['Tomas']);
        assert.deepEqual(relationshipTargets(form, fresh.key).map((e) => e.name), ['Mara', 'Tomas']);
    });

    test('a relationship row with no target chosen is not sent', () => {
        const form = createForm({ entries: [stored()], lorebooks: [] });
        form.entries[0].relationships.push({ targetId: '', label: 'half typed' });
        assert.deepEqual(buildPayload(form).entries[0].relationships, []);
    });
});

describe('nicknames', () => {
    test('parsed: trimmed, blanks dropped, duplicates merged', () => {
        assert.deepEqual(parseAliases(' the Captain, ,Mara,the Captain,  '), ['the Captain', 'Mara']);
        assert.deepEqual(parseAliases(''), []);
    });

    test('a warning for two character entries sharing a nickname, never for the rule-entry pattern', () => {
        const form = createForm({
            lorebooks: [],
            entries: [
                stored({ aliases: ['the Captain'] }),
                stored({ id: ID(2), name: 'Voss', aliases: ['the Captain'] }),
                stored({ id: ID(3), name: 'Mara: true identity', type: 'rule', aliases: ['Mara'] }),
            ],
        });
        assert.deepEqual(sharedCharacterAliases(form), [{ alias: 'the Captain', names: ['Mara', 'Voss'] }]);
    });
});
