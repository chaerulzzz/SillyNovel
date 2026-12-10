/**
 * Phase 4 feature fixtures for retrieval.js
 * (ARCHITECTURE.md §4, §5.2, §6 — plan revision 4).
 *
 * See README.md for focused checkpoint runs. The full suite includes cases
 * for later checkpoints and exits 1 while that work is pending.
 * Phase 7 continuity cases stay skipped until Phase 7.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { selectContext, fitContext, isRegexLoreKey } from '../../extension/lib/retrieval.js';
import { ACTIONS } from '../../extension/lib/generate.js';
import {
    CH, E, F, bible, facts, lorebook, words, fakeCountTokens, filler, clone, makeEntry,
    syntheticInput, corpusInput,
} from './fixtures/load.js';

const allTiers = (result) => [
    ...result.tiers.pinned, ...result.tiers.cast, ...result.tiers.direct, ...result.tiers.related,
];
const matchedIds = (result) => result.matches.map((match) => match.id);
const reasonFor = (result, id) => result.excluded.find((item) => item.id === id)?.reason;
const loreUids = (result) => result.tiers.lore.map((item) => item.uid);
const wordCount = (key) => words(corpusInput({ chapter: key }).texts[CH[key]]).length;

// Fixed ids for synthetic entries, valid UUIDv4.
const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('A. name and alias matching', () => {
    test('A1 an exact name matches', () => {
        const result = selectContext(syntheticInput({ text: 'Tomas pushed off from the landing.', entries: bible.entries }));
        assert.ok(result.matches.some((m) => m.id === E.Tomas && m.alias === 'Tomas'));
    });

    test('A2 an alias matches, and a shared alias is flagged as shared', () => {
        const result = selectContext(syntheticInput({ text: 'At dawn the Captain was up early again.', entries: bible.entries }));
        const mara = result.matches.find((m) => m.id === E.Mara);
        const voss = result.matches.find((m) => m.id === E['Captain Voss']);
        assert.equal(mara?.alias, 'the Captain');
        assert.equal(mara?.shared, true);
        assert.equal(voss?.shared, true);
    });

    test("A3 a possessive matches with both apostrophes", () => {
        for (const text of ["Mara's coat was wet.", 'Mara’s coat was wet.']) {
            const result = selectContext(syntheticInput({ text, entries: bible.entries }));
            assert.ok(matchedIds(result).includes(E.Mara), text);
        }
    });

    test('A4 matching is case-sensitive as written: Rose is not "a rose"', () => {
        const flower = selectContext(syntheticInput({ text: 'She wore a rose in her hair.', entries: bible.entries }));
        assert.ok(!matchedIds(flower).includes(E.Rose));
        const person = selectContext(syntheticInput({ text: 'Rose laughed and left.', entries: bible.entries }));
        assert.ok(matchedIds(person).includes(E.Rose));
    });

    test('A5 similar names stay apart: Mara and Marah', () => {
        const marah = selectContext(syntheticInput({ text: 'Marah poured the ale.', entries: bible.entries }));
        assert.ok(matchedIds(marah).includes(E.Marah));
        assert.ok(!matchedIds(marah).includes(E.Mara));
        const mara = selectContext(syntheticInput({ text: 'Mara poured the ale.', entries: bible.entries }));
        assert.ok(matchedIds(mara).includes(E.Mara));
        assert.ok(!matchedIds(mara).includes(E.Marah));
    });

    test('A6 word boundaries: Tom does not match inside Tomas', () => {
        const result = selectContext(syntheticInput({ text: 'Tomas tied the ferry off.', entries: bible.entries }));
        assert.ok(!matchedIds(result).includes(E['Tom Alden']));
        assert.ok(matchedIds(result).includes(E.Tomas));
    });

    test('A7 accented names match across NFC and NFD', () => {
        const nfdText = selectContext(syntheticInput({ text: 'Élodie set the bone.', entries: bible.entries }));
        assert.ok(matchedIds(nfdText).includes(E['Élodie']));
        const nfdAlias = [makeEntry({ id: ID(70), name: 'Zoë', aliases: ['Renée'] })];
        const nfcText = selectContext(syntheticInput({ text: 'Renée smiled.', entries: nfdAlias }));
        assert.ok(matchedIds(nfcText).includes(ID(70)));
    });
});

describe('B. visibility (R1)', () => {
    test('B1 an author-only entry stays hidden even when named and pinned', () => {
        const input = corpusInput({ chapter: 'ch05', settings: { windowWords: wordCount('ch05') } });
        input.bible.entries.find((entry) => entry.id === E['Pale Hand']).pinned = true;
        const result = selectContext(input);
        assert.equal(reasonFor(result, E['Pale Hand']), 'author-only');
        assert.ok(!allTiers(result).includes(E['Pale Hand']));
        assert.ok(!matchedIds(result).includes(E['Pale Hand']));
        assert.ok(!JSON.stringify(result.views).includes('Pale Hand'));
        assert.ok(!JSON.stringify(result.views).includes(F.F03.text.slice(0, 20)));
    });

    test('B2 a reveal is hidden throughout its chapter and visible in the next (F02)', () => {
        const inReveal = selectContext(corpusInput({ chapter: 'ch08', settings: { windowWords: wordCount('ch08') } }));
        assert.equal(reasonFor(inReveal, F.F02.entryId), 'not-yet-revealed');
        assert.ok(!allTiers(inReveal).includes(F.F02.entryId));
        const after = selectContext(corpusInput({ chapter: 'ch09', settings: { windowWords: wordCount('ch09') } }));
        assert.ok(after.tiers.direct.includes(F.F02.entryId));
    });

    test('B3 a missing reveal chapter means hidden (F05)', () => {
        const result = selectContext(corpusInput({ chapter: 'ch10', settings: { windowWords: wordCount('ch10') } }));
        assert.equal(reasonFor(result, F.F05.entryId), 'reveal-chapter-missing');
        assert.ok(!allTiers(result).includes(F.F05.entryId));
    });

    test('B4 a relationship to a hidden entry is dropped whole', () => {
        const result = selectContext(corpusInput({ chapter: 'ch05', settings: { windowWords: wordCount('ch05') } }));
        assert.ok(result.droppedRelationships.some((d) =>
            d.from === E.Mara && d.targetId === E['Pale Hand'] && d.reason === 'hidden-target'));
        const maraView = result.views[E.Mara];
        assert.ok(maraView, 'Mara is selected in chapter 5');
        assert.ok(!maraView.relationships.some((r) => r.targetId === E['Pale Hand']));
        assert.ok(!JSON.stringify(result.views).includes('hunted by'));
    });

    test('B5 a hidden character never joins the cast', () => {
        const entries = [
            makeEntry({ id: ID(51), name: 'Silas', aiVisible: false }),
            makeEntry({ id: ID(52), name: 'Wren' }),
        ];
        const result = selectContext(syntheticInput({ text: 'Silas watched while Wren slept.', entries }));
        assert.deepEqual(result.tiers.cast, [ID(52)]);
        assert.equal(reasonFor(result, ID(51)), 'author-only');
    });

    test('B6 a revealed secret (a rule entry) takes no cast slot', () => {
        const result = selectContext(corpusInput({
            chapter: 'ch09', settings: { windowWords: wordCount('ch09'), castLimit: 2 },
        }));
        assert.deepEqual([...result.tiers.cast].sort(), [E.Mara, E.Tomas].sort());
        assert.ok(!result.tiers.cast.includes(F.F02.entryId));
        assert.ok(result.tiers.direct.includes(F.F02.entryId));
    });

    test('B7 a hidden entry does not make a visible alias shared', () => {
        const entries = [
            makeEntry({ id: ID(52), name: 'Wren', aliases: ['the Captain'] }),
            makeEntry({ id: ID(53), name: 'Silas', aliases: ['the Captain'], aiVisible: false }),
        ];
        const result = selectContext(syntheticInput({ text: 'The lantern flickered as the Captain watched.', entries }));
        assert.deepEqual(result.matches, [{ id: ID(52), alias: 'the Captain', distance: 1, shared: false }]);
        assert.deepEqual(result.excluded, [{ id: ID(53), reason: 'author-only' }]);
    });
});

describe('C. active cast (R2)', () => {
    test('C1 a pronoun-only passage keeps its cast', () => {
        const result = selectContext(corpusInput({ chapter: 'ch06', settings: { windowWords: wordCount('ch06') } }));
        for (const name of ['Mara', 'Tomas', 'Rose']) {
            assert.ok(result.tiers.cast.includes(E[name]), name);
        }
        assert.equal(result.sources.previousChapterId, null);
    });

    test('C2 at most castLimit members, nearest mention first', () => {
        const names = ['Anna', 'Bram', 'Cora', 'Dov', 'Edda', 'Finn', 'Gale', 'Hob'];
        const entries = names.map((name, i) => makeEntry({ id: ID(i + 1), name }));
        const text = names.map((name) => `${name} ${filler(2)}`).join(' ');
        const result = selectContext(syntheticInput({ text, entries, settings: { castLimit: 6 } }));
        assert.deepEqual(result.tiers.cast, [ID(8), ID(7), ID(6), ID(5), ID(4), ID(3)]);
    });

    test('C3 ties break by name, then by id', () => {
        const byName = selectContext(syntheticInput({ text: 'At dawn the Captain waited.', entries: bible.entries }));
        assert.deepEqual(byName.tiers.cast, [E['Captain Voss'], E.Mara]);
        const twins = [
            makeEntry({ id: ID(92), name: 'Twin' }),
            makeEntry({ id: ID(91), name: 'Twin' }),
        ];
        const byId = selectContext(syntheticInput({ text: 'Twin waved.', entries: twins }));
        assert.deepEqual(byId.tiers.cast, [ID(91), ID(92)]);
    });

    test('C4 a character outside the window drops out', () => {
        const text = `Rose left the room. ${filler(400)}`;
        const result = selectContext(syntheticInput({ text, entries: bible.entries, settings: { windowWords: 300 } }));
        assert.ok(!result.tiers.cast.includes(E.Rose));
        assert.ok(!matchedIds(result).includes(E.Rose));
    });

    test('C5 only character entries count toward the cast', () => {
        const entries = [
            makeEntry({ id: ID(31), type: 'location', name: 'Saltgate' }),
            makeEntry({ id: ID(32), type: 'object', name: 'Brass Compass' }),
            makeEntry({ id: ID(33), type: 'faction', name: 'Oarsmen' }),
            makeEntry({ id: ID(34), type: 'rule', name: 'Tide Law' }),
        ];
        const text = 'The Oarsmen met at Saltgate under the Tide Law with the Brass Compass.';
        const result = selectContext(syntheticInput({ text, entries }));
        assert.deepEqual(result.tiers.cast, []);
        assert.deepEqual([...result.tiers.direct].sort(), [ID(31), ID(32), ID(33), ID(34)]);
    });

    test('C6 the same input gives the same result, whatever the entry order', () => {
        const input = corpusInput({ chapter: 'ch03', settings: { windowWords: wordCount('ch03') } });
        const original = clone(input);
        const first = selectContext(input);
        assert.deepEqual(input, original);
        const again = selectContext(clone(input));
        const shuffled = clone(input);
        shuffled.bible.entries.reverse();
        assert.deepEqual(again, first);
        assert.deepEqual(selectContext(shuffled), first);
    });

    test('C7 a missing relationship target does not displace the named source from the cast', () => {
        const result = selectContext(syntheticInput({ text: 'Rose laughed.', entries: bible.entries }));
        assert.ok(result.tiers.cast.includes(E.Rose));
    });

    test('C8 a named pin takes one cast slot and appears only in pinned', () => {
        const entries = [
            makeEntry({ id: ID(71), name: 'Rose' }),
            makeEntry({ id: ID(72), name: 'Mara' }),
            makeEntry({ id: ID(73), name: 'Tomas', pinned: true }),
        ];
        const result = selectContext(syntheticInput({ text: 'Rose saw Mara and Tomas.', entries, settings: { castLimit: 2 } }));
        assert.deepEqual(result.tiers.pinned, [ID(73)]);
        assert.deepEqual(result.tiers.cast, [ID(72)]);
        assert.deepEqual(result.tiers.direct, [ID(71)]);
    });
});

describe('D. window and anchoring (R2)', () => {
    test("D1 an early selection retrieves its own characters, not the chapter's ending", () => {
        const opening = `Élodie mixed the tincture by the window. ${filler(40)}`;
        const passage = 'She stirred it twice and frowned.';
        const ending = ` ${filler(300)} Rose laughed at the door.`;
        const text = `${opening} ${passage}${ending}`;
        const start = text.indexOf(passage);
        const selection = { start, end: start + passage.length };
        const rewrite = selectContext(syntheticInput({
            text, entries: bible.entries, action: 'rewrite', selection, settings: { windowWords: 100 },
        }));
        assert.ok(rewrite.tiers.cast.includes(E['Élodie']));
        assert.ok(!rewrite.tiers.cast.includes(E.Rose));
        const cont = selectContext(syntheticInput({ text, entries: bible.entries, settings: { windowWords: 100 } }));
        assert.ok(cont.tiers.cast.includes(E.Rose));
        assert.ok(!cont.tiers.cast.includes(E['Élodie']));
    });

    test('D2 a short chapter reaches into the previous chapter', () => {
        const result = selectContext(corpusInput({ chapter: 'ch09', settings: { windowWords: 500 } }));
        assert.equal(result.sources.previousChapterId, CH.ch08);
        assert.deepEqual(result.window.chapterIds, [CH.ch09, CH.ch08]);
        assert.ok(result.tiers.cast.includes(E['Old Alden']), 'named only in the tail of chapter 8');
        assert.equal(result.needsText, null);
    });

    test('D3 the previous chapter is not used when the window fits in the chapter', () => {
        const result = selectContext(corpusInput({ chapter: 'ch06', settings: { windowWords: 300 } }));
        assert.equal(result.sources.previousChapterId, null);
        assert.deepEqual(result.window.chapterIds, [CH.ch06]);
    });

    test('D4 with an empty Bible and no lorebooks, the previous chapter is never used', () => {
        const result = selectContext(corpusInput({ chapter: 'ch09', entries: [], settings: { windowWords: 500 } }));
        assert.equal(result.empty, true);
        assert.equal(result.sources.previousChapterId, null);
        assert.equal(result.needsText, null);
    });

    test('D5 a Rewrite cutoff preserves raw offsets and real Unicode word boundaries', () => {
        const entries = [
            makeEntry({ id: ID(61), name: 'Élodie' }),
            makeEntry({ id: ID(62), name: 'A' }),
            makeEntry({ id: ID(63), name: 'Mara' }),
        ];
        const atCutoff = (text, end) => selectContext(syntheticInput({
            text, entries, action: 'rewrite', selection: { start: 0, end },
        }));

        const prefix = 'E\u0301lodie left. ';
        const decomposed = atCutoff(prefix + 'A walked in.', prefix.length);
        assert.equal(decomposed.anchor.offset, prefix.length);
        assert.deepEqual(matchedIds(decomposed), [ID(61)]);
        assert.deepEqual(matchedIds(atCutoff('Marah walked in.', 4)), []);
        assert.deepEqual(matchedIds(atCutoff('Mara\u{10400} walked in.', 5)), []);
        assert.deepEqual(matchedIds(atCutoff('Mara, watch!', 4)), [ID(63)]);
    });

    test('D6 previous text uses target visibility, bounded distance and its own word boundaries', () => {
        const entries = [
            makeEntry({ id: ID(71), name: 'Old Alden' }),
            makeEntry({ id: ID(72), name: 'Crown Oath', type: 'rule', aliases: ['Mara'], revealAfter: CH.ch08 }),
            makeEntry({ id: ID(73), name: 'Silver Gate' }),
            makeEntry({ id: ID(74), name: 'Wren' }),
        ];
        const input = corpusInput({ chapter: 'ch09', entries, settings: { windowWords: 6 } });
        input.texts[CH.ch08] = 'Old Alden watched Mara turn Silver';
        input.texts[CH.ch09] = 'Gate opened. Wren';
        const result = selectContext(input);
        assert.deepEqual(result.window, { words: 6, chapterIds: [CH.ch09, CH.ch08] });
        assert.deepEqual(result.tiers.cast, [ID(74)]);
        assert.deepEqual(result.tiers.direct, [ID(72)]);
        assert.equal(result.matches.find(({ id }) => id === ID(72)).distance, 5);
        assert.ok(!matchedIds(selectContext({ ...input, chapterId: CH.ch08 })).includes(ID(72)));
    });

    test('D7 missing text requests a read and loaded empty text contributes no source', () => {
        const input = corpusInput({ chapter: 'ch09', settings: { windowWords: 500 } });
        delete input.texts[CH.ch08];
        assert.equal(selectContext(input).needsText, CH.ch08);
        input.texts[CH.ch08] = '';
        const result = selectContext(input);
        assert.equal(result.needsText, null);
        assert.equal(result.sources.previousChapterId, null);
    });
});

describe('E. relationships', () => {
    test('E1 a one-hop relationship lands in the related tier', () => {
        const result = selectContext(syntheticInput({ text: 'Marah poured the ale.', entries: bible.entries }));
        assert.ok(result.tiers.related.includes(E['Drowned Lantern']));
        assert.ok(result.views[E.Marah].relationships.some((r) =>
            r.targetId === E['Drowned Lantern'] && r.label === 'keeps' && r.targetName === 'Drowned Lantern'));
    });

    test('E2 a relationship to a missing entry is skipped, not fatal (F12)', () => {
        const entries = clone(bible.entries);
        entries.find((entry) => entry.id === E.Rose).relationships.push({ targetId: E.Rose, label: 'self' });
        const result = selectContext(syntheticInput({ text: 'Rose laughed.', entries }));
        const { from, targetId } = facts.deliberate.danglingRelationship;
        assert.ok(result.droppedRelationships.some((d) =>
            d.from === from && d.targetId === targetId && d.reason === 'missing-target'));
        assert.ok(result.droppedRelationships.some((d) =>
            d.from === E.Rose && d.targetId === E.Rose && d.reason === 'self'));
        assert.ok(!result.tiers.related.includes(targetId));
        assert.ok(allTiers(result).includes(E.Rose));
        assert.ok(!result.views[E.Rose].relationships.some((r) => r.targetId === targetId || r.targetId === E.Rose));
    });

    test('E3 there is no second hop', () => {
        const result = selectContext(syntheticInput({ text: 'Marah poured the ale.', entries: bible.entries }));
        assert.ok(result.tiers.related.includes(E['Drowned Lantern']));
        assert.ok(!allTiers(result).includes(E['River Watch']));
    });

    test('E4 a pinned entry that is also named still expands; an unnamed pin does not', () => {
        const entries = clone(bible.entries);
        entries.find((entry) => entry.id === E.Mara).pinned = true;
        const named = selectContext(syntheticInput({ text: 'Mara watched the river rise.', entries }));
        assert.ok(named.tiers.pinned.includes(E.Mara));
        assert.ok(named.tiers.related.includes(E.Tomas), 'Mara → trusts → Tomas, although Mara sits in the pinned tier');
        const unnamed = selectContext(syntheticInput({ text: 'The river rose all night.', entries }));
        assert.ok(unnamed.tiers.pinned.includes(E.Mara));
        assert.ok(!allTiers(unnamed).includes(E.Tomas), 'pins add themselves, not their neighbours');
    });
});

describe('F. World Info scanning (read-only)', () => {
    const scan = (text) => selectContext(syntheticInput({ text, entries: [], lore: [lorebook] }));
    const NONE = 'The lighthouse stood dark on the point.';
    const ONE = 'The lighthouse stood dark in the storm.';
    const BOTH = 'The lighthouse stood dark in the storm and the fog.';

    test('F1 a primary key activates its entry', () => {
        assert.ok(loreUids(scan('The Saltmarket was crowded.')).includes(0));
        assert.ok(!loreUids(scan('The quay was crowded.')).includes(0));
    });

    test('F2 AND ANY (0): any secondary key is enough', () => {
        assert.ok(!loreUids(scan(NONE)).includes(1));
        assert.ok(loreUids(scan(ONE)).includes(1));
        assert.ok(loreUids(scan(BOTH)).includes(1));
    });

    test('F3 AND ALL (3): every secondary key is required', () => {
        assert.ok(!loreUids(scan(NONE)).includes(4));
        assert.ok(!loreUids(scan(ONE)).includes(4));
        assert.ok(loreUids(scan(BOTH)).includes(4));
    });

    test('F4 NOT ANY (2): no secondary key may appear', () => {
        assert.ok(loreUids(scan(NONE)).includes(3));
        assert.ok(!loreUids(scan(ONE)).includes(3));
        assert.ok(!loreUids(scan(BOTH)).includes(3));
    });

    test('F5 NOT ALL (1): active unless every secondary key appears', () => {
        assert.ok(loreUids(scan(NONE)).includes(2));
        assert.ok(loreUids(scan(ONE)).includes(2));
        assert.ok(!loreUids(scan(BOTH)).includes(2));
    });

    test('F6 a constant entry is always active, and first in the lore tier', () => {
        const result = scan('Nothing here names anything.');
        assert.deepEqual(loreUids(result), [5]);
        const withKey = scan('The Saltmarket was crowded.');
        assert.equal(withKey.tiers.lore[0].uid, 5);
        assert.equal(withKey.tiers.lore[0].constant, true);
    });

    test('F7 a disabled entry never activates, even with its key present', () => {
        const result = scan('The Saltmarket was crowded.');
        assert.ok(!loreUids(result).includes(6));
        assert.ok(!JSON.stringify(result.tiers.lore).includes('LORE-DISABLED'));
    });
});

describe('World Info scan boundaries and defaults', () => {
    const book = (name, entries) => ({ name, entries: Object.fromEntries(entries.map((entry) => [entry.uid, {
        key: [], keysecondary: [], comment: '', content: 'lore fact', ...entry,
    }])) });
    const oneBook = (text, entries) => selectContext(syntheticInput({ text, entries: [], lore: [book('Test', entries)] }));

    test('stock matching is case-insensitive substring, with per-entry and ST word-boundary overrides', () => {
        const result = oneBook('oversalt marketing, éMaraé.', [
            { uid: 0, key: ['SALT'] },
            { uid: 1, key: ['SALT'], caseSensitive: true },
            { uid: 2, key: ['Mara'], matchWholeWords: true },
            { uid: 3, key: ['market'], matchWholeWords: true },
            { uid: 4, key: ['salt market'], matchWholeWords: true },
            { uid: 5, key: ['salt'], caseSensitive: null, matchWholeWords: null },
        ]);
        assert.deepEqual(new Set(loreUids(result)), new Set([0, 2, 4, 5]));
    });

    test('empty keys, blank content and regex keys cannot activate lore', () => {
        const entries = [
            { uid: 0, key: ['lighthouse'], keysecondary: ['missing'], selective: false },
            { uid: 1, key: ['', '  '] },
            { uid: 2, key: ['unmatched', ''] },
            { uid: 3, key: ['lighthouse'], content: ' \n ' },
            { uid: 4, key: ['lighthouse'], unsupportedRegex: true },
        ];
        for (const selectiveLogic of [0, 1, 2, 3]) {
            entries.push(
                { uid: 10 + selectiveLogic, key: ['lighthouse', '/light.*/i'], selectiveLogic, constant: true },
                { uid: 20 + selectiveLogic, key: ['lighthouse'], keysecondary: ['/absent/'], selectiveLogic, selective: true },
            );
        }
        const result = oneBook('The lighthouse stood dark.', entries);
        assert.deepEqual(loreUids(result), [0]);
        assert.deepEqual(result.tiers.lore[0].matchedKeys, ['lighthouse']);
        assert.equal(reasonFor(result, 'Test#1'), 'no-match');
        assert.equal(reasonFor(result, 'Test#2'), 'no-match');
        assert.equal(reasonFor(result, 'Test#3'), 'empty-content');
        for (const uid of [4, 10, 11, 12, 13, 20, 21, 22, 23]) {
            assert.equal(reasonFor(result, 'Test#' + uid), 'unsupported-regex');
        }
    });

    test('lore ties use comment, book name and numeric uid independent of input order', () => {
        const books = [
            book('Zulu', [{ uid: 0, key: ['lamp'] }, { uid: 1, key: ['lamp'], comment: 'later' }]),
            book('Alpha', [10, 2, 0].map((uid) => ({ uid, key: ['lamp'] }))),
        ];
        const order = (lore) => selectContext(syntheticInput({ text: 'Lamp', entries: [], lore }))
            .tiers.lore.map(({ book, uid }) => book + '#' + uid);
        const expected = ['Alpha#0', 'Alpha#2', 'Alpha#10', 'Zulu#0', 'Zulu#1'];
        assert.deepEqual(order(books), expected);
        assert.deepEqual(order([...books].reverse()), expected);
    });

    test('secondary hits combine across chapters while a primary phrase stays within a chapter', () => {
        const lore = book('Test', [
            { uid: 0, key: ['tower'] },
            { uid: 1, key: ['lighthouse'], keysecondary: ['storm'], selective: true, selectiveLogic: 2 },
            { uid: 2, key: ['silver gate'] },
            { uid: 3, key: ['lighthouse'], keysecondary: ['storm', 'gate'], selective: true, selectiveLogic: 3 },
        ]);
        const input = corpusInput({ chapter: 'ch09', entries: [], settings: { windowWords: 6 } });
        input.lore = [lore];
        input.bible.lorebooks = [lore.name];
        input.texts[CH.ch08] = 'storm tower silver';
        input.texts[CH.ch09] = 'gate opens lighthouse';
        const result = selectContext(input);
        assert.equal(result.sources.previousChapterId, CH.ch08);
        assert.deepEqual(loreUids(result), [3, 0]);
        assert.deepEqual(result.tiers.lore[0].matchedKeys, ['lighthouse', 'storm', 'gate']);
        assert.equal(reasonFor(result, 'Test#1'), 'secondary-logic');
        assert.equal(reasonFor(result, 'Test#2'), 'no-match');
    });

    test('failed books and loaded books with only disabled entries skip the predecessor', () => {
        const input = corpusInput({ chapter: 'ch09', entries: [], settings: { windowWords: 1500 } });
        delete input.texts[CH.ch08];
        input.bible.lorebooks = ['Test'];
        const failed = selectContext(input);
        assert.deepEqual(failed.lore, { attached: 1, loaded: 0 });
        assert.equal(failed.needsText, null);
        assert.equal(failed.empty, false);

        input.lore = [book('Test', [{ uid: 0, disable: true, constant: true }])];
        const disabled = selectContext(input);
        assert.deepEqual(disabled.lore, { attached: 1, loaded: 1 });
        assert.equal(disabled.needsText, null);
        assert.deepEqual(loreUids(disabled), []);
        assert.equal(reasonFor(disabled, 'Test#0'), 'disabled');
    });

    test('only what SillyTavern parses as a regex is one; slash paths stay literal keys', () => {
        for (const key of ['/usr/bin', '/r/nosleep', '/usr/bin/', '//', '/a/bin', '/[/']) {
            assert.equal(isRegexLoreKey(key), false, key);
        }
        for (const key of ['/light.*/i', '/absent/', '/a\\/b/', ' /storm/gi ']) {
            assert.equal(isRegexLoreKey(key), true, key);
        }
        const result = oneBook('He typed /usr/bin into the terminal.', [{ uid: 0, key: ['/usr/bin'] }]);
        assert.deepEqual(loreUids(result), [0]);
        assert.deepEqual(result.tiers.lore[0].matchedKeys, ['/usr/bin']);
    });

    test('a whole-word key never matches at a Rewrite cutoff inside a longer word', () => {
        const entries = [{ uid: 0, key: ['Salt'], matchWholeWords: true }];
        const rewrite = (text, end) => selectContext(syntheticInput({
            text, entries: [], action: 'rewrite', selection: { start: 0, end }, lore: [book('Test', entries)],
        }));
        const midWord = rewrite('The Saltmarket was crowded.', 'The Salt'.length);
        assert.deepEqual(loreUids(midWord), []);
        assert.equal(reasonFor(midWord, 'Test#0'), 'no-match');
        assert.deepEqual(loreUids(rewrite('The Salt market was crowded.', 'The Salt'.length)), [0]);
        assert.deepEqual(loreUids(rewrite('The Salt', 'The Salt'.length)), [0]);
    });
});

// --- G. budgeting (R3 / ARCHITECTURE.md §5.2) ----------------------------

/** A hand-built selectContext result, so budget cases are exact. */
function selection({ pinned = [], cast = [], direct = [], lore = [], related = [], empty = false }) {
    const views = {};
    for (const view of [...pinned, ...cast, ...direct, ...related]) {
        views[view.id] = { aliases: [], knowledgeNote: '', relationships: [], type: 'character', ...view };
    }
    return {
        empty,
        tiers: {
            pinned: pinned.map((v) => v.id),
            cast: cast.map((v) => v.id),
            direct: direct.map((v) => v.id),
            lore,
            related: related.map((v) => v.id),
        },
        views,
        matches: [],
        excluded: [],
        droppedRelationships: [],
        sources: { previousChapterId: null },
        needsText: null,
    };
}

const view = (n, size, name = `Entry ${n}`) => ({ id: ID(n), name, description: filler(size, 'fact') });
const prose = (n) => ({ text: filler(n, 'word'), anchor: { start: 0, end: 0 }, action: 'continue' });
const renderEntry = (v) => v.description;
const block = (label, text) => ({ label, text: `[${label}]\n${text}` });
const ids = (result) => result.included.map((item) => item.id);

describe('G. budgeting (§5.2)', () => {
    const framing = [
        block('CURRENT WRITING INSTRUCTION', ACTIONS.continue.instruction),
        block('OUTPUT CONTRACT', ACTIONS.continue.contract),
        block('WRITING PROFILE', 'Point of view: Third person.\n\nTense: Past tense.'),
    ];

    test('G1 the documented small context (4,096 / 1,920 reserve / 256 margin, framing counted) keeps the 500-token minimum', async () => {
        const result = await fitContext({
            contextTokens: 4096, reserveTokens: 1920, marginTokens: 256,
            fixed: framing, prose: prose(3000),
            selection: selection({ pinned: [view(1, 100)], cast: [view(2, 100)] }),
            renderEntry, countTokens: fakeCountTokens,
        });
        let fixedTokens = 0;
        for (const item of framing) {
            fixedTokens += await fakeCountTokens(item.text);
        }
        assert.equal(result.ok, true);
        assert.equal(result.path, 'phase4');
        assert.ok(result.prose.tokens >= 500, `${result.prose.tokens} prose tokens`);
        assert.deepEqual(ids(result).slice(0, 2), [ID(1), ID(2)]);
        const used = fixedTokens + result.included.reduce((sum, item) => sum + item.tokens, 0) + result.prose.tokens;
        assert.ok(used <= 4096 - 1920 - 256, `${used} tokens used`);
    });

    test('G2 protected context that cannot fit beside the minimum is refused, naming every protected entry', async () => {
        const result = await fitContext({
            contextTokens: 4096, reserveTokens: 1920, marginTokens: 256,
            fixed: framing, prose: prose(3000),
            selection: selection({
                pinned: [view(1, 600, 'Greywater'), view(2, 600, 'The Crown')],
                cast: [view(3, 600, 'Mara')],
            }),
            renderEntry, countTokens: fakeCountTokens,
        });
        assert.equal(result.ok, false);
        assert.equal(result.refusal.kind, 'protected');
        assert.deepEqual(result.refusal.entryIds, [ID(1), ID(2), ID(3)]);
        assert.deepEqual(result.refusal.names, ['Greywater', 'The Crown', 'Mara']);
    });

    test('G3 optional tiers are capped at optionalShare of what remains after preferred prose', async () => {
        const result = await fitContext({
            contextTokens: 10000, reserveTokens: 0, marginTokens: 0,
            fixed: [], prose: prose(2000),
            selection: selection({ direct: [1, 2, 3, 4, 5].map((n) => view(n, 1000)) }),
            renderEntry, countTokens: fakeCountTokens,
        });
        assert.equal(result.optionalCapTokens, 3200);
        assert.equal(result.optionalTokens, 3000);
        assert.deepEqual(ids(result), [ID(1), ID(2), ID(3)]);
        assert.deepEqual(result.excluded.map((item) => [item.id, item.reason]),
            [[ID(4), 'optional-cap'], [ID(5), 'optional-cap']]);
        assert.equal(result.prose.tokens, 2000);
    });

    test('G4 entries go in whole or not at all (first fit in tier order)', async () => {
        const result = await fitContext({
            contextTokens: 10000, reserveTokens: 0, marginTokens: 0,
            fixed: [], prose: prose(2000),
            selection: selection({ direct: [view(1, 2000), view(2, 1500), view(3, 1000)] }),
            renderEntry, countTokens: fakeCountTokens,
        });
        assert.deepEqual(result.included.map((item) => [item.id, item.tokens]), [[ID(1), 2000], [ID(3), 1000]]);
        assert.deepEqual(result.excluded.map((item) => [item.id, item.reason]), [[ID(2), 'optional-cap']]);
    });

    test('G5 tier order: pinned, cast, direct, lore (constant first), related', async () => {
        const lore = [
            { book: 'Greywater Lore', uid: 5, constant: true, content: filler(10, 'river') },
            { book: 'Greywater Lore', uid: 0, constant: false, content: filler(10, 'salt') },
        ];
        const result = await fitContext({
            contextTokens: 100000, reserveTokens: 0, marginTokens: 0,
            fixed: [], prose: prose(2000),
            selection: selection({
                pinned: [view(1, 10)], cast: [view(2, 10)], direct: [view(3, 10), view(4, 10)],
                lore, related: [view(5, 10)],
            }),
            renderEntry, countTokens: fakeCountTokens,
        });
        assert.deepEqual(result.included.map((item) => [item.id, item.tier]), [
            [ID(1), 'pinned'], [ID(2), 'cast'], [ID(3), 'direct'], [ID(4), 'direct'],
            ['Greywater Lore#5', 'lore'], ['Greywater Lore#0', 'lore'], [ID(5), 'related'],
        ]);
    });

    test('G6 an empty Bible takes the Phase 3 path — for Continue', async () => {
        const result = await fitContext({
            contextTokens: 4096, reserveTokens: 1920, marginTokens: 256,
            fixed: framing, prose: prose(3000),
            selection: selection({ empty: true }),
            renderEntry, countTokens: fakeCountTokens,
        });
        assert.equal(result.ok, true);
        assert.equal(result.path, 'phase3');
        assert.equal(result.refusal ?? null, null);
    });

    test('G7 an empty Bible keeps Rewrite on the Phase 4 path, with prose around the selection', async () => {
        const passage = 'SELECTED PASSAGE TO REWRITE HERE';
        const text = `${filler(1000, 'word')} ${passage} ${filler(2000, 'word')}`;
        const start = text.indexOf(passage);
        const end = start + passage.length;
        const result = await fitContext({
            contextTokens: 4096, reserveTokens: 1920, marginTokens: 256,
            fixed: [
                block('SELECTION', passage),
                block('CURRENT WRITING INSTRUCTION', ACTIONS.rewrite.instruction),
                block('OUTPUT CONTRACT', ACTIONS.rewrite.contract),
            ],
            prose: { text, anchor: { start, end }, action: 'rewrite' },
            selection: selection({ empty: true }),
            renderEntry, countTokens: fakeCountTokens,
        });
        assert.equal(result.ok, true);
        assert.equal(result.path, 'phase4', 'the Phase 3 fallback is Continue only');
        assert.deepEqual(result.included, []);
        assert.ok(result.prose.start <= start && result.prose.end >= end, 'the span contains the selection');
        assert.ok(result.prose.end > end, 'the span extends past the selection');
        assert.ok(result.prose.end < text.length, 'and is not the chapter tail');
    });
});

describe('Phase 4 framing at budget boundaries', () => {
    test('lore charges one header and later separators inside the optional cap', async () => {
        const lore = ['long entry cannot fit', 'a', 'b', 'c'].map((content, uid) => ({ book: 'Test', uid, content }));
        const result = await fitContext({
            contextTokens: 33, reserveTokens: 0, marginTokens: 0, fixed: [],
            prose: { text: 'abc', action: 'continue' }, selection: selection({ lore }), renderEntry,
            renderLore: ({ content }, first) => (first ? '[LORE]\n' : '\n\n') + content,
            countTokens: async (text) => text.length,
        });
        assert.equal(result.optionalCapTokens, 12);
        assert.equal(result.optionalTokens, 11);
        assert.deepEqual(result.included.map(({ id, tokens }) => [id, tokens]), [['Test#1', 8], ['Test#2', 3]]);
        assert.deepEqual(result.excluded.map(({ id, reason }) => [id, reason]), [
            ['Test#0', 'optional-cap'], ['Test#3', 'optional-cap'],
        ]);
    });

    test('a prose allowance equal to the anchor cost omits the manuscript', async () => {
        const result = await fitContext({
            contextTokens: 2, reserveTokens: 0, marginTokens: 0, fixed: [], proseOverhead: 1,
            prose: { text: 'left SELECTION right', anchor: { start: 5, end: 14 }, action: 'rewrite' },
            selection: selection({ empty: true }), renderEntry, countTokens: fakeCountTokens,
        });
        assert.equal(result.ok, true);
        assert.deepEqual(result.prose, { start: 5, end: 5, tokens: 0 });
    });

    test('a rejected story entry leaves the header for the first entry that fits', async () => {
        const result = await fitContext({
            contextTokens: 29, reserveTokens: 0, marginTokens: 0, fixed: [],
            prose: prose(4), selection: selection({ direct: [view(1, 10), view(2, 7), view(3, 1)] }),
            renderEntry: (entry, first) => (first ? 'story header ' : 'separator ') + entry.description,
            countTokens: fakeCountTokens,
        });
        assert.equal(result.optionalCapTokens, 10);
        assert.deepEqual(result.included.map(({ id, tokens }) => [id, tokens]), [[ID(2), 9]]);
    });
});

describe('Phase 7 continuity — kept in the corpus, not asserted until Phase 7', () => {
    const reason = 'phase 7: temporal continuity — a flat Bible plus a one-way reveal gate cannot decide which facts are superseded';

    test('F08 the Alden key is held by Tomas after chapter 4', { skip: reason }, () => {});
    test("F09 Mara's broken arm is healed from chapter 7", { skip: reason }, () => {});
    test('F10 Old Alden is dead from chapter 8', { skip: reason }, () => {});
    test('F11 the inn is the Lantern and Oar from chapter 7 (retcon)', { skip: reason }, () => {});
});
