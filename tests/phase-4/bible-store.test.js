/**
 * Phase 4 checkpoint 2 — the Story Bible store against a THROWAWAY filesystem.
 *
 * Calls plugin/lib/store.js directly on a fresh temporary directory per test:
 * no container, no SillyTavern, no deployed data. It proves the code's own
 * rejection behaviour — symlinks at the leaf and at every ancestor, corrupt
 * stored files, the 1 MiB cap on the FINAL document. It does NOT replace
 * testing the container mount's documented attribute-caching limitation
 * (plugin/lib/paths.js), which stays a manual, destructive procedure.
 *
 *   node --test tests/phase-4/bible-store.test.js
 */
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
    existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    createProject, defaultBible, hashContent, readBible, serializeBible, writeBible,
} from '../../plugin/lib/store.js';
import { BlockerError } from '../../plugin/lib/paths.js';

const entry = (overrides = {}) => ({
    type: 'character', name: 'Mara', aliases: [], description: '', pinned: false, relationships: [],
    aiVisible: true, revealAfter: null, knowledgeNote: '', ...overrides,
});

let base;   // the temporary directory, removed after each test
let root;   // the canonical storage root inside it
let project;

const bibleOf = (id = project.id, at = root) => join(at, 'projects', id, 'bible.json');
const etagOf = (raw) => hashContent(raw);
const DEFAULT_ETAG = hashContent(serializeBible(defaultBible()));

/** Run an operation and return the RequestError's status and code, or 'ok'. */
async function outcome(operation) {
    try {
        await operation();
        return 'ok';
    } catch (error) {
        if (error instanceof BlockerError) {
            return 'blocker';
        }
        return `${error.status} ${error.code}`;
    }
}

beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'sillynovel-bible-')));
    root = join(base, 'sillynovel');
    mkdirSync(root);
    project = await createProject(root, 'Throwaway');
});

afterEach(() => {
    rmSync(base, { recursive: true, force: true });
});

describe('absent versus present', () => {
    test('an absent file reads as the default, and a read never creates it', async () => {
        const result = await readBible(root, project.id);
        assert.deepEqual(result.bible, defaultBible());
        assert.equal(result.etag, DEFAULT_ETAG);
        assert.equal(existsSync(bibleOf()), false);
    });

    test('a whitespace-only entry name is a 400 and writes nothing', async () => {
        assert.equal(await outcome(() => writeBible(root, project.id,
            { lorebooks: [], entries: [entry({ name: '   ' })] }, DEFAULT_ETAG)), '400 invalid entry name');
        assert.equal(existsSync(bibleOf()), false);
    });
});

describe('symlinks are rejected on read and write, and the target is untouched', () => {
    test('a symlink at bible.json', async () => {
        const decoy = join(base, 'decoy.json');
        const decoyBytes = serializeBible({ ...defaultBible(), lorebooks: ['DECOY'] });
        writeFileSync(decoy, decoyBytes);
        symlinkSync(decoy, bibleOf());

        assert.equal(await outcome(() => readBible(root, project.id)), '404 not found');
        assert.equal(await outcome(() => writeBible(root, project.id,
            { lorebooks: ['WRITTEN'], entries: [] }, etagOf(decoyBytes))), '404 not found');
        assert.equal(readFileSync(decoy, 'utf8'), decoyBytes, 'decoy unchanged');
        assert.ok(lstatSync(bibleOf()).isSymbolicLink(), 'the symlink was not replaced');
    });

    test('a symlinked project directory (an ancestor)', async () => {
        const real = join(root, 'projects', project.id);
        const elsewhere = join(base, 'elsewhere');
        renameSync(real, elsewhere);
        symlinkSync(elsewhere, real);
        const bytes = serializeBible({ ...defaultBible(), lorebooks: ['ELSEWHERE'] });
        writeFileSync(join(elsewhere, 'bible.json'), bytes);

        assert.equal(await outcome(() => readBible(root, project.id)), '404 not found');
        assert.equal(await outcome(() => writeBible(root, project.id,
            { lorebooks: ['WRITTEN'], entries: [] }, etagOf(bytes))), '404 not found');
        assert.equal(readFileSync(join(elsewhere, 'bible.json'), 'utf8'), bytes, 'target unchanged');
    });

    test('a symlinked projects/ (a foundational ancestor) is a blocker', async () => {
        const projects = join(root, 'projects');
        const moved = join(base, 'projects-real');
        renameSync(projects, moved);
        symlinkSync(moved, projects);
        const bytes = serializeBible({ ...defaultBible(), lorebooks: ['MOVED'] });
        writeFileSync(join(moved, project.id, 'bible.json'), bytes);

        assert.equal(await outcome(() => readBible(root, project.id)), 'blocker');
        assert.equal(await outcome(() => writeBible(root, project.id,
            { lorebooks: ['WRITTEN'], entries: [] }, etagOf(bytes))), 'blocker');
        assert.equal(readFileSync(join(moved, project.id, 'bible.json'), 'utf8'), bytes, 'target unchanged');
    });
});

describe('a corrupt stored file is an explicit error on read and write, never overwritten', () => {
    const valid = () => JSON.parse(serializeBible({
        ...defaultBible(),
        entries: [{ id: 'cf79e108-f3c3-4e9a-a142-ccc49ab1ed55', ...entry() }],
    }));
    const cases = [
        ['malformed JSON', () => '{"schemaVersion": 1, "lorebooks": [', '500 corrupt bible'],
        ['a newer schemaVersion', () => JSON.stringify({ ...valid(), schemaVersion: 2 }), '500 unsupported bible schema'],
        ['aiVisible stored as the string "false"', () => {
            const doc = valid(); doc.entries[0].aiVisible = 'false'; return JSON.stringify(doc);
        }, '500 corrupt bible'],
        ['aiVisible missing', () => {
            const doc = valid(); delete doc.entries[0].aiVisible; return JSON.stringify(doc);
        }, '500 corrupt bible'],
        ['revealAfter stored as "chapter 8"', () => {
            const doc = valid(); doc.entries[0].revealAfter = 'chapter 8'; return JSON.stringify(doc);
        }, '500 corrupt bible'],
        ['a duplicate stored id', () => {
            const doc = valid(); doc.entries.push({ ...doc.entries[0] }); return JSON.stringify(doc);
        }, '500 corrupt bible'],
        ['entries not an array', () => JSON.stringify({ ...valid(), entries: {} }), '500 corrupt bible'],
    ];

    for (const [label, make, expected] of cases) {
        test(label, async () => {
            const bytes = make();
            writeFileSync(bibleOf(), bytes);
            assert.equal(await outcome(() => readBible(root, project.id)), expected);
            assert.equal(await outcome(() => writeBible(root, project.id,
                { lorebooks: [], entries: [] }, etagOf(bytes))), expected);
            assert.equal(readFileSync(bibleOf(), 'utf8'), bytes, 'file not overwritten');
        });
    }
});

describe('the 1 MiB cap applies to the FINAL document', () => {
    test('a save that is small by itself but over the cap with preserved unknown fields is a 413', async () => {
        const first = await writeBible(root, project.id,
            { lorebooks: [], entries: [], futureTop: 'z'.repeat(900 * 1024) }, DEFAULT_ETAG);
        const before = readFileSync(bibleOf(), 'utf8');
        assert.equal(await outcome(() => writeBible(root, project.id,
            { lorebooks: [], entries: [], futureNext: 'y'.repeat(200 * 1024) }, first.etag)),
        '413 bible too large');
        assert.equal(readFileSync(bibleOf(), 'utf8'), before, 'file unchanged');
    });
});
