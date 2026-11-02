/**
 * Phase 4 checkpoint 1 — the SANITY suite. Must pass now and stay passing.
 *
 * It proves the fixture corpus is what the feature suite assumes it is
 * (lengths, ids, references, visibility cases, the intended passages), and it
 * holds the stub's error contract, so retrieval.test.js never has to assert
 * "not implemented" and cannot turn green without real code.
 *
 *   node --test tests/phase-4/*.test.js
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
    project, bible, lorebook, facts, chapterOrder, CH, texts, E, UUID_V4, words,
} from './fixtures/load.js';

const NFC_ELODIE = 'Élodie';
const NFD_ELODIE = 'Élodie';
const byKey = (key) => texts[CH[key]];
const named = (text, name) => new RegExp(`(?<![\\p{L}\\p{N}])${name}(?![\\p{L}\\p{N}])`, 'u').test(text);

describe('corpus chapters', () => {
    test('ten chapters, each 300–800 words', () => {
        assert.equal(project.chapters.length, 10);
        for (const chapter of project.chapters) {
            const count = words(texts[chapter.id]).length;
            assert.ok(count >= 300 && count <= 800, `${chapter.key} has ${count} words`);
        }
    });

    test('chapter ids are unique UUIDv4 and the order is the file order', () => {
        assert.match(project.id, UUID_V4);
        assert.equal(new Set(chapterOrder).size, chapterOrder.length);
        project.chapters.forEach((chapter, index) => {
            assert.match(chapter.id, UUID_V4);
            assert.equal(chapter.key, `ch${String(index + 1).padStart(2, '0')}`);
        });
    });

    test('POV alternates between Mara and Tomas', () => {
        project.chapters.forEach((chapter, index) => {
            assert.equal(chapter.pov, index % 2 === 0 ? 'Mara' : 'Tomas', chapter.key);
        });
    });
});

describe('Story Bible fixture (R5 shape)', () => {
    test('schema, ids, types and field shapes', () => {
        const types = ['character', 'location', 'object', 'faction', 'rule'];
        assert.equal(bible.schemaVersion, 1);
        assert.deepEqual(bible.lorebooks, [lorebook.name]);
        const ids = bible.entries.map((entry) => entry.id);
        assert.equal(new Set(ids).size, ids.length, 'entry ids are unique');
        for (const entry of bible.entries) {
            assert.match(entry.id, UUID_V4, entry.name);
            assert.ok(types.includes(entry.type), `${entry.name}: ${entry.type}`);
            assert.equal(typeof entry.name, 'string');
            assert.ok(Array.isArray(entry.aliases));
            assert.equal(typeof entry.description, 'string');
            assert.equal(typeof entry.pinned, 'boolean');
            assert.equal(typeof entry.aiVisible, 'boolean');
            assert.ok(entry.revealAfter === null || UUID_V4.test(entry.revealAfter));
            assert.equal(typeof entry.knowledgeNote, 'string');
            for (const relationship of entry.relationships) {
                assert.match(relationship.targetId, UUID_V4);
                assert.equal(typeof relationship.label, 'string');
                assert.notEqual(relationship.targetId, entry.id, `${entry.name} relates to itself`);
            }
        }
    });

    test('R5 caps hold', () => {
        assert.ok(bible.entries.length <= 500);
        assert.ok(Buffer.byteLength(JSON.stringify(bible), 'utf8') <= 1024 * 1024);
        for (const entry of bible.entries) {
            assert.ok(Buffer.byteLength(entry.description, 'utf8') <= 4096, entry.name);
            assert.ok(entry.aliases.length <= 20, entry.name);
            for (const alias of entry.aliases) {
                assert.ok(Buffer.byteLength(alias, 'utf8') <= 100, alias);
            }
            assert.ok(entry.relationships.length <= 50, entry.name);
        }
    });

    test('every reference resolves except the two labelled deliberate ones', () => {
        const ids = new Set(bible.entries.map((entry) => entry.id));
        const dangling = [];
        const missingReveal = [];
        for (const entry of bible.entries) {
            for (const relationship of entry.relationships) {
                if (!ids.has(relationship.targetId)) {
                    dangling.push({ from: entry.id, targetId: relationship.targetId });
                }
            }
            if (entry.revealAfter !== null && !chapterOrder.includes(entry.revealAfter)) {
                missingReveal.push({ entryId: entry.id, chapterId: entry.revealAfter });
            }
        }
        const { danglingRelationship, missingRevealChapter } = facts.deliberate;
        assert.deepEqual(dangling, [{ from: danglingRelationship.from, targetId: danglingRelationship.targetId }]);
        assert.deepEqual(missingReveal, [{ entryId: missingRevealChapter.entryId, chapterId: missingRevealChapter.chapterId }]);
    });

    test('every visibility case exists', () => {
        const byId = Object.fromEntries(bible.entries.map((entry) => [entry.id, entry]));
        assert.equal(byId[E['Pale Hand']].aiVisible, false, 'an author-only entry');
        assert.equal(byId[E['Mara: true identity']].revealAfter, CH.ch08, 'a reveal after chapter 8');
        assert.equal(byId[E['Mara: true identity']].type, 'rule', 'the secret is a rule entry (R1)');
        assert.ok(byId[E['Mara: true identity']].aliases.includes('Mara'), 'found by the character alias');
        assert.ok(!chapterOrder.includes(byId[E['Flood Oath']].revealAfter), 'a missing reveal chapter');
        assert.equal(byId[E.Greywater].pinned, true, 'a pinned entry');
        assert.ok(byId[E.Mara].relationships.some((r) => r.targetId === E['Pale Hand']), 'a visible → hidden relationship');
        assert.ok(byId[E['Captain Voss']].aliases.includes('the Captain') && byId[E.Mara].aliases.includes('the Captain'),
            'two character entries share an alias');
    });
});

describe('intended passages are really in the text', () => {
    test('chapter 6: a pronoun-only stretch of at least 400 words after the last name', () => {
        const text = byKey('ch06').normalize('NFC');
        const names = bible.entries.flatMap((entry) => [entry.name, ...entry.aliases]);
        let last = -1;
        for (const name of names) {
            const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${name.normalize('NFC')}(?![\\p{L}\\p{N}])`, 'gu');
            for (const match of text.matchAll(pattern)) {
                last = Math.max(last, match.index + match[0].length);
            }
        }
        assert.ok(last > 0, 'chapter 6 names its cast first');
        assert.ok(words(text.slice(last)).length >= 400, `${words(text.slice(last)).length} words after the last name`);
        for (const name of ['Mara', 'Tomas', 'Rose']) {
            assert.ok(named(text, name), `${name} is named before the stretch`);
        }
    });

    test('chapter 9 is shorter than the 500-word window the cases use, and names only Mara and Tomas', () => {
        const text = byKey('ch09');
        assert.ok(words(text).length < 500, `${words(text).length} words`);
        const characters = bible.entries.filter((entry) => entry.type === 'character');
        const present = characters.filter((entry) => [entry.name, ...entry.aliases].some((name) => named(text, name)));
        assert.deepEqual(present.map((entry) => entry.name).sort(), ['Mara', 'Tomas']);
    });

    test("chapter 8's tail names Old Alden, so a window from chapter 9 must reach it", () => {
        const tail = words(byKey('ch08')).slice(-(500 - words(byKey('ch09')).length)).join(' ');
        assert.ok(named(tail, 'Alden'));
        assert.ok(!named(byKey('ch09'), 'Alden'));
    });

    test('possessives, case, similar names and word boundaries', () => {
        assert.ok(byKey('ch03').includes("Mara's"), "chapter 3 has Mara's");
        assert.ok(named(byKey('ch04'), 'rose'), 'chapter 4 has lowercase rose');
        assert.ok(!named(byKey('ch04'), 'Rose'), 'chapter 4 has no Rose');
        assert.ok(named(byKey('ch02'), 'Marah') && named(byKey('ch03'), 'Marah'), 'Marah appears');
        assert.ok(named(byKey('ch02'), 'Tomas'), 'chapter 2 has Tomas');
        assert.ok(!named(byKey('ch02'), 'Tom'), 'chapter 2 has no standalone Tom');
        assert.ok(named(byKey('ch03'), 'Tom Alden'), 'Tom Alden appears');
    });

    test('Élodie appears in both Unicode forms', () => {
        assert.ok(byKey('ch02').includes(NFC_ELODIE) && !byKey('ch02').includes(NFD_ELODIE), 'chapter 2 is NFC');
        assert.ok(byKey('ch05').includes(NFD_ELODIE) && !byKey('ch05').includes(NFC_ELODIE), 'chapter 5 is NFD');
        assert.ok(bible.entries.some((entry) => entry.name === NFC_ELODIE), 'the entry name is NFC');
    });

    test('the secret, the author-only faction, the early fact and the missing-reveal oath are in place', () => {
        assert.ok(named(byKey('ch08'), 'Mara') && byKey('ch08').includes('queen'), 'chapter 8 reveals it');
        assert.ok(named(byKey('ch09'), 'Mara'), 'chapter 9 names Mara after the reveal');
        assert.ok(named(byKey('ch05'), 'Pale Hand'), 'chapter 5 names the Pale Hand');
        assert.ok(named(byKey('ch01'), 'bell tower') && named(byKey('ch10'), 'bell tower'), 'the bell tower: chapter 1 and chapter 10');
        assert.ok(named(byKey('ch10'), 'Flood Oath'), 'chapter 10 names the Flood Oath');
        assert.ok(named(byKey('ch05'), 'Captain Voss'), 'Captain Voss appears');
    });
});

describe('lorebook fixture (SillyTavern entry format)', () => {
    test('covers primary-only, all four secondary modes, constant and disabled', () => {
        const entries = Object.values(lorebook.entries);
        const selective = entries.filter((entry) => entry.selective && entry.keysecondary.length > 0);
        assert.deepEqual(selective.map((entry) => entry.selectiveLogic).sort(), [0, 1, 2, 3]);
        assert.ok(entries.some((entry) => !entry.selective && entry.key.length > 0 && !entry.disable), 'primary only');
        assert.ok(entries.some((entry) => entry.constant && !entry.disable), 'constant');
        assert.ok(entries.some((entry) => entry.disable && entry.key.length > 0), 'disabled with a live key');
        for (const [uid, entry] of Object.entries(lorebook.entries)) {
            assert.equal(String(entry.uid), uid);
            assert.ok(Array.isArray(entry.key) && Array.isArray(entry.keysecondary));
        }
    });
});

describe('fact table', () => {
    test('ids unique, references resolve, phases 4 or 7', () => {
        const entryIds = new Set(bible.entries.map((entry) => entry.id));
        const factIds = facts.facts.map((fact) => fact.id);
        assert.equal(new Set(factIds).size, factIds.length);
        for (const fact of facts.facts) {
            assert.ok(entryIds.has(fact.entryId), fact.id);
            assert.ok(CH[fact.established], fact.id);
            assert.ok([4, 7].includes(fact.phase), fact.id);
        }
        assert.deepEqual(facts.facts.filter((fact) => fact.phase === 7).map((fact) => fact.id), ['F08', 'F09', 'F10', 'F11']);
    });
});

describe('the stub error contract (retrieval.js)', () => {
    test('imports with no SillyTavern globals', async () => {
        assert.equal(typeof globalThis.SillyTavern, 'undefined');
        assert.equal(typeof globalThis.document, 'undefined');
        const module = await import('../../extension/lib/retrieval.js');
        assert.equal(typeof module.selectContext, 'function');
        assert.equal(typeof module.fitContext, 'function');
    });

    test('NotImplementedError is typed', async () => {
        const { NotImplementedError } = await import('../../extension/lib/retrieval.js');
        const error = new NotImplementedError('x');
        assert.ok(error instanceof Error);
        assert.equal(error.name, 'NotImplementedError');
        assert.equal(error.code, 'SILLYNOVEL_NOT_IMPLEMENTED');
    });

    // ⚠️ RETIRE these two as each function lands, or the sanity suite will fail
    // the moment the real code works: selectContext at checkpoint 4, fitContext
    // at checkpoint 6. They belong to the stub period only; the class and
    // defaults tests above and below stay.
    test('selectContext throws it while a stub — retire at checkpoint 4', async () => {
        const { selectContext, NotImplementedError } = await import('../../extension/lib/retrieval.js');
        assert.throws(() => selectContext({}), NotImplementedError);
    });

    test('fitContext rejects with it while a stub — retire at checkpoint 6', async () => {
        const { fitContext, NotImplementedError } = await import('../../extension/lib/retrieval.js');
        await assert.rejects(fitContext({}), NotImplementedError);
    });

    test('tunable defaults live in one frozen place', async () => {
        const { RETRIEVAL_DEFAULTS, ENTRY_TYPES } = await import('../../extension/lib/retrieval.js');
        assert.ok(Object.isFrozen(RETRIEVAL_DEFAULTS));
        assert.deepEqual({ ...RETRIEVAL_DEFAULTS }, {
            windowWords: 1500, castLimit: 6, proseMinTokens: 500, proseTargetTokens: 2000, optionalShare: 0.4,
        });
        assert.deepEqual([...ENTRY_TYPES], ['character', 'location', 'object', 'faction', 'rule']);
    });

    test("generate.js's ACTIONS load in Node, for the counted-framing budget case", async () => {
        const { ACTIONS } = await import('../../extension/lib/generate.js');
        assert.equal(typeof ACTIONS.continue.instruction, 'string');
        assert.equal(typeof ACTIONS.continue.contract, 'string');
    });
});
