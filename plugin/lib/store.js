/**
 * SillyNovel — project and chapter storage.
 *
 * Layout (docs/ARCHITECTURE.md §9):
 *
 *   <canonical user root>/sillynovel/projects/<uuid>/
 *   ├── project.json          schemaVersion, id, title, revision, chapters[]
 *   ├── profile.json          the Writing Profile (Phase 3), seven string fields
 *   ├── bible.json            the Story Bible (Phase 4): entries + attached lorebook names
 *   ├── chapters/<uuid>.md    pure prose, nothing else
 *   └── notes/<uuid>.md       per-chapter notes (Phase 3), keyed by the chapter id
 *
 * ⚠️ notes/ is invisible to listing and reconciliation — chapterIdsOnDisk
 * enumerates chapters/ only — so nothing here cleans it up. Phase 5's delete
 * must remove notes/<id>.md alongside chapters/<id>.md.
 *
 * ONE FILE PER CHAPTER. The revision IS a SHA-256 digest of the chapter's
 * bytes, computed on read — so prose and revision cannot disagree, because
 * there is no second file to disagree with.
 */

import { promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

import { atomicWrite } from './atomic.js';
import { withLock } from './locks.js';
import {
    BlockerError,
    RequestError,
    assertRealDirectory,
    assertRealFile,
    checkRealDirectory,
    containedPath,
    ensureRealDirectory,
    isUuid,
    probeRealDirectory,
} from './paths.js';

export const SCHEMA_VERSION = 1;

/** Generous for a single chapter (~170k words) and still bounded. */
export const MAX_CHAPTER_BYTES = 1024 * 1024;

/**
 * The Writing Profile: how the prose should read (PLAN.md Phase 3). Seven
 * string fields, a flat record — what a textarea per field needs, and nothing
 * that pre-commits a structure the prompt renderer does not use.
 */
export const PROFILE_FIELDS = ['voice', 'genre', 'pov', 'tense', 'styleInstructions', 'proseExamples', 'boundaries'];

/**
 * Per-field caps bind first; the whole-file cap is a backstop for unknown keys
 * a newer client may carry. 96 KiB > 6 × 8 KiB + 32 KiB, so an author who fills
 * every field to its limit still gets the field-level message, not the file one.
 */
export const MAX_PROFILE_FIELD_BYTES = 8 * 1024;
export const MAX_PROFILE_EXAMPLES_BYTES = 32 * 1024;
export const MAX_PROFILE_BYTES = 96 * 1024;

const DEFAULT_PROJECT_TITLE = 'Untitled project';
const DEFAULT_CHAPTER_TITLE = 'Untitled chapter';
const MAX_TITLE_LENGTH = 200;

/** SHA-256 hex of a UTF-8 string. This is the revision. */
export function hashContent(contents) {
    return createHash('sha256').update(contents, 'utf8').digest('hex');
}

/**
 * Parse an `If-Match` header, strictly.
 *
 * Rejects `*`, weak validators (`W/"..."`), multiple comma-separated values,
 * and anything that is not a single quoted 64-character hex digest. A lenient
 * parser here would turn a typo into a silent overwrite.
 *
 * @returns {string} the bare hex digest
 */
export function parseIfMatch(header) {
    if (typeof header !== 'string') {
        throw new RequestError(428, 'if-match required');
    }

    const value = header.trim();

    if (value.length === 0) {
        throw new RequestError(428, 'if-match required');
    }
    if (value === '*' || value.includes(',') || value.startsWith('W/')) {
        throw new RequestError(400, 'invalid if-match');
    }

    const match = /^"([0-9a-f]{64})"$/.exec(value);

    if (!match) {
        throw new RequestError(400, 'invalid if-match');
    }

    return match[1];
}

function sanitizeTitle(value, fallback) {
    if (typeof value !== 'string') {
        return fallback;
    }
    const trimmed = value.trim().slice(0, MAX_TITLE_LENGTH);
    return trimmed.length > 0 ? trimmed : fallback;
}

const projectsDir = (root) => containedPath(root, ['projects']);
const projectDir = (root, projectId) => containedPath(root, ['projects', projectId]);
const chaptersDir = (root, projectId) => containedPath(root, ['projects', projectId, 'chapters']);
// `name` is always a literal from a caller in this file — never request data.
const projectFilePath = (root, projectId, name) => containedPath(root, ['projects', projectId, name]);
const projectFile = (root, projectId) => projectFilePath(root, projectId, 'project.json');
const profileFile = (root, projectId) => projectFilePath(root, projectId, 'profile.json');
const bibleFile = (root, projectId) => projectFilePath(root, projectId, 'bible.json');
const chapterFile = (root, projectId, chapterId) =>
    containedPath(root, ['projects', projectId, 'chapters', `${chapterId}.md`]);
const notesDir = (root, projectId) => containedPath(root, ['projects', projectId, 'notes']);
const noteFile = (root, projectId, chapterId) =>
    containedPath(root, ['projects', projectId, 'notes', `${chapterId}.md`]);

function requireUuid(value) {
    if (!isUuid(value)) {
        throw new RequestError(400, 'invalid identifier');
    }
    return value;
}

async function readJson(target) {
    await assertRealFile(target);
    const raw = await fs.readFile(target, 'utf8');
    try {
        return JSON.parse(raw);
    } catch {
        throw new RequestError(500, 'corrupt metadata');
    }
}

/**
 * Chapter ids that actually have a prose file on disk.
 * The filesystem is authoritative for chapter *existence*.
 *
 * ⚠️ Verifies `chapters/` itself before enumerating it. `readdir` alone
 * follows a symlinked directory transparently — this backs reconciliation, so
 * a tampered `chapters/` is treated as "no chapters found" rather than as a
 * license to enumerate whatever the symlink points at. This is a read: it
 * must never throw, and it must never trust an unverified directory.
 */
async function chapterIdsOnDisk(root, projectId) {
    const directory = chaptersDir(root, projectId);
    const stats = await fs.lstat(directory).catch(() => null);

    if (!stats || stats.isSymbolicLink() || !stats.isDirectory()) {
        return [];
    }

    const entries = await fs.readdir(directory).catch(() => []);

    return entries
        .filter((name) => name.endsWith('.md'))
        .map((name) => name.slice(0, -'.md'.length))
        .filter(isUuid);
}

/**
 * Reconcile stored metadata against the filesystem.
 *
 * 🔒 IN MEMORY ONLY. This is called from GET handlers, and a GET must never
 * rewrite project.json — reads are not CSRF-protected, and a read with a write
 * side effect is both a surprise and a fresh race. Repairs are persisted only
 * during chapter creation, under the project lock.
 *
 * - entry with no file  -> omitted (prose is gone; the entry is noise)
 * - file with no entry  -> adopted, appended (prose is never invisible)
 */
function reconcileChapters(storedChapters, idsOnDisk) {
    const stored = Array.isArray(storedChapters) ? storedChapters : [];
    const onDisk = new Set(idsOnDisk);
    const seen = new Set();
    const chapters = [];

    for (const entry of stored) {
        const id = entry?.id;
        if (!isUuid(id) || !onDisk.has(id) || seen.has(id)) {
            continue;
        }
        seen.add(id);
        chapters.push({ id, title: sanitizeTitle(entry?.title, DEFAULT_CHAPTER_TITLE) });
    }

    for (const id of idsOnDisk) {
        if (!seen.has(id)) {
            chapters.push({ id, title: DEFAULT_CHAPTER_TITLE, adopted: true });
        }
    }

    return chapters;
}

/**
 * Load a project's metadata, reconciled. Returns null when unreadable.
 *
 * Verifies `projects/` itself before trusting the specific project directory
 * beneath it — `assertRealDirectory` on the project dir alone lstats only the
 * final component, so it would not by itself catch `projects/` having been
 * replaced with a symlink further up the chain.
 */
async function loadProject(root, projectId) {
    const projectsExist = await checkRealDirectory(projectsDir(root));
    if (!projectsExist) {
        return null;
    }

    const directory = projectDir(root, projectId);

    try {
        await assertRealDirectory(directory);
    } catch {
        return null;
    }

    const metadata = await readJson(projectFile(root, projectId))
        .catch(() => null);

    // A project directory without readable metadata is treated as an incomplete
    // create and is not listed. No prose exists at that point, so nothing is at
    // risk.
    if (!metadata) {
        return null;
    }

    const idsOnDisk = await chapterIdsOnDisk(root, projectId);

    return {
        raw: metadata,
        project: {
            id: projectId,
            title: sanitizeTitle(metadata.title, DEFAULT_PROJECT_TITLE),
            schemaVersion: metadata.schemaVersion ?? SCHEMA_VERSION,
            chapters: reconcileChapters(metadata.chapters, idsOnDisk),
        },
    };
}

/**
 * Verify the full ancestor chain for a chapter, in order: `projects/` -> the
 * project's own directory -> its `chapters/` directory.
 *
 * The storage root (`sillynovel/`) is already verified once per request by
 * `resolveStorageRoot()` before any handler runs — this covers everything
 * below that. `lstat` on `chaptersDir` alone only protects its own final path
 * component; path resolution follows a symlinked ANCESTOR transparently on
 * the way there, so checking `chaptersDir` in isolation does not catch
 * `projects/` or this project's own directory having been swapped. Call this
 * immediately before every chapter read, write, and creation — not once and
 * reused, since an ancestor can be swapped at any point during a request
 * sequence, and each operation needs its own guarantee that it is touching
 * what it thinks it is touching.
 *
 * Severity matches what the rest of this module already does: `projects/` is
 * foundational (shared by every project this user has), so a tampered
 * `projects/` is a BlockerError via `checkRealDirectory`, not a per-resource
 * 404 — but simply absent collapses to 404 here, same as any other missing
 * resource. The project directory and `chapters/` are per-resource: missing
 * and tampered deliberately collapse to the same 404 via `assertRealDirectory`,
 * so a client cannot use the distinction to probe what exists.
 */
async function assertChapterAncestryReal(root, projectId) {
    await assertProjectAncestryReal(root, projectId);
    await assertRealDirectory(chaptersDir(root, projectId));
}

/** The first two links of that chain, for files that live beside project.json. */
async function assertProjectAncestryReal(root, projectId) {
    const projectsExist = await checkRealDirectory(projectsDir(root));
    if (!projectsExist) {
        throw new RequestError(404, 'not found');
    }
    await assertRealDirectory(projectDir(root, projectId));
}

export async function listProjects(root) {
    const directory = projectsDir(root);
    const exists = await checkRealDirectory(directory);

    if (!exists) {
        return [];
    }

    const entries = (await fs.readdir(directory).catch(() => [])).filter(isUuid);
    const projects = [];

    for (const id of entries) {
        const loaded = await loadProject(root, id);
        if (loaded) {
            projects.push({
                id: loaded.project.id,
                title: loaded.project.title,
                chapterCount: loaded.project.chapters.length,
            });
        }
    }

    return projects;
}

export async function getProject(root, projectId) {
    requireUuid(projectId);
    const loaded = await loadProject(root, projectId);

    if (!loaded) {
        throw new RequestError(404, 'not found');
    }

    return loaded.project;
}

export async function createProject(root, title) {
    const id = randomUUID();

    // Level by level, never recursive: each mkdir/lstat below trusts only a
    // parent it (or an earlier call in this same chain) has already verified.
    const projectsExist = await checkRealDirectory(projectsDir(root));
    if (!projectsExist) {
        await fs.mkdir(projectsDir(root));
    }
    await ensureRealDirectory(projectDir(root, id));
    await ensureRealDirectory(chaptersDir(root, id));

    const metadata = {
        schemaVersion: SCHEMA_VERSION,
        id,
        title: sanitizeTitle(title, DEFAULT_PROJECT_TITLE),
        revision: 1,
        chapters: [],
        createdAt: new Date().toISOString(),
    };

    await atomicWrite(projectFile(root, id), JSON.stringify(metadata, null, 2));

    return { id, title: metadata.title, chapters: [] };
}

/**
 * Create a chapter.
 *
 * ⚠️ WRITE ORDER IS A SAFETY PROPERTY, NOT AN IMPLEMENTATION DETAIL.
 * The prose file is created FIRST, then project.json is updated. A crash in the
 * window then leaves an orphan prose file — which the reconciler adopts — rather
 * than a metadata entry whose prose was never written. Never reorder these.
 */
export async function createChapter(root, projectId, title) {
    requireUuid(projectId);

    return withLock(`project:${projectId}`, async () => {
        const loaded = await loadProject(root, projectId);

        if (!loaded) {
            throw new RequestError(404, 'not found');
        }

        // Re-verifies projects/ and this project's own directory a second time
        // — loadProject just checked both, under this same lock — but routing
        // every chapter-leaf operation through one shared check is worth a
        // couple of extra lstat calls: it means no call site can drift to
        // trusting a narrower subset of the chain than the others do.
        await assertChapterAncestryReal(root, projectId);

        const chapterId = randomUUID();

        // 1. Prose first.
        await atomicWrite(chapterFile(root, projectId, chapterId), '');

        // 2. Then metadata — including any reconciliation repairs, which this
        //    CSRF-protected mutation is the sanctioned place to persist.
        const chapters = [
            ...loaded.project.chapters.map(({ id, title: t }) => ({ id, title: t })),
            { id: chapterId, title: sanitizeTitle(title, DEFAULT_CHAPTER_TITLE) },
        ];

        const metadata = {
            ...loaded.raw,
            schemaVersion: SCHEMA_VERSION,
            id: projectId,
            chapters,
            revision: (Number(loaded.raw.revision) || 0) + 1,
            updatedAt: new Date().toISOString(),
        };

        await atomicWrite(projectFile(root, projectId), JSON.stringify(metadata, null, 2));

        return { id: chapterId, title: chapters.at(-1).title, content: '', etag: hashContent('') };
    });
}

export async function readChapter(root, projectId, chapterId) {
    requireUuid(projectId);
    requireUuid(chapterId);

    await assertChapterAncestryReal(root, projectId);

    const target = chapterFile(root, projectId, chapterId);
    await assertRealFile(target);

    const content = await fs.readFile(target, 'utf8');

    return { id: chapterId, content, etag: hashContent(content) };
}

/**
 * Replace a chapter's prose, as a compare-and-swap.
 *
 * The whole read -> compare -> write sequence runs under the chapter's lock.
 * Without it, two writers holding the same ETag both pass the comparison, both
 * write, and both are told they succeeded — silently losing one of them.
 */
export async function writeChapter(root, projectId, chapterId, content, expectedEtag) {
    requireUuid(projectId);
    requireUuid(chapterId);

    if (typeof content !== 'string') {
        throw new RequestError(400, 'content must be a string');
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_CHAPTER_BYTES) {
        throw new RequestError(413, 'chapter too large');
    }

    return withLock(`chapter:${projectId}:${chapterId}`, async () => {
        await assertChapterAncestryReal(root, projectId);

        const target = chapterFile(root, projectId, chapterId);
        await assertRealFile(target);

        const current = await fs.readFile(target, 'utf8');
        const currentEtag = hashContent(current);

        if (currentEtag !== expectedEtag) {
            throw new RequestError(412, 'revision mismatch');
        }

        await atomicWrite(target, content);

        // Identical bytes yield an identical digest. That is correct — nothing
        // changed — so callers must not expect a revision to always advance.
        return { id: chapterId, etag: hashContent(content) };
    });
}

/* --- the Writing Profile (Phase 3) ---------------------------------------- */

export function defaultProfile() {
    return Object.fromEntries([['schemaVersion', SCHEMA_VERSION], ...PROFILE_FIELDS.map((field) => [field, ''])]);
}

/**
 * The one serialization of a profile, so identical content always hashes the
 * same: schemaVersion first, the known fields in their fixed order, then any
 * unknown keys in the order they were found.
 */
export function serializeProfile(profile) {
    const ordered = { schemaVersion: SCHEMA_VERSION };
    for (const field of PROFILE_FIELDS) {
        ordered[field] = profile[field];
    }
    for (const [key, value] of Object.entries(profile)) {
        if (!(key in ordered)) {
            ordered[key] = value;
        }
    }
    return JSON.stringify(ordered, null, 2);
}

function parseProfile(raw) {
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not an object');
        }
        return parsed;
    } catch {
        throw new RequestError(500, 'corrupt profile');
    }
}

/**
 * The bytes the profile's revision is computed from.
 *
 * ⚠️ This is the ONE place "absent" and "tampered" are told apart, and they
 * must be. An absent file is the ordinary first run and reads as the canonical
 * default — same bytes, same digest, on every project that has never saved a
 * profile, so the client's first PUT carries an If-Match the CAS below will
 * accept with no special case on either side. A symlink or non-file at the
 * leaf is a 404 like a tampered chapter: never read through, never written
 * over.
 */
async function readProfileBytes(root, projectId) {
    const target = profileFile(root, projectId);
    let stats;

    try {
        stats = await fs.lstat(target);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return { raw: serializeProfile(defaultProfile()), exists: false };
        }
        throw error;
    }

    if (!stats.isFile()) {
        throw new RequestError(404, 'not found');
    }

    return { raw: await fs.readFile(target, 'utf8'), exists: true };
}

/**
 * Read the profile. Absent → 200 with the default, never 404: on this route 404
 * means the project is missing or tampered, nothing else, so the client never
 * has to guess between "no profile yet" and "project gone".
 */
export async function readProfile(root, projectId) {
    requireUuid(projectId);

    if (!(await loadProject(root, projectId))) {
        throw new RequestError(404, 'not found');
    }
    await assertProjectAncestryReal(root, projectId);

    const { raw } = await readProfileBytes(root, projectId);

    return { profile: { ...defaultProfile(), ...parseProfile(raw) }, etag: hashContent(raw) };
}

function validateProfileBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new RequestError(400, 'profile must be an object');
    }
    if ('schemaVersion' in body && body.schemaVersion !== SCHEMA_VERSION) {
        // A newer client's document is refused, not silently downgraded.
        throw new RequestError(400, 'unsupported schema version');
    }
    for (const field of PROFILE_FIELDS) {
        if (!(field in body)) {
            continue;
        }
        if (typeof body[field] !== 'string') {
            throw new RequestError(400, 'invalid profile field');
        }
        const cap = field === 'proseExamples' ? MAX_PROFILE_EXAMPLES_BYTES : MAX_PROFILE_FIELD_BYTES;
        if (Buffer.byteLength(body[field], 'utf8') > cap) {
            throw new RequestError(413, 'profile field too large');
        }
    }
}

/**
 * Replace the profile, as a compare-and-swap against the bytes on disk.
 *
 * Semantics, precisely: every known field is replaced (absent = empty string);
 * unknown top-level keys already in the file are PRESERVED unless the body
 * carries them, in which case the body wins; schemaVersion is always stamped.
 * The server owns preservation — the CAS reads the existing bytes under the
 * lock anyway, so the merge is free, and it holds for every client, curl
 * included. (Spread creates own data properties, so a `"__proto__"` key from
 * JSON.parse lands as a plain key and cannot touch the prototype.)
 *
 * Locked on `project:<id>`, the key createChapter holds while rewriting
 * project.json — a different file, but the conservative choice costs a few
 * milliseconds once per chapter creation and gives Phase 5's rename and reorder
 * one key to reason about.
 */
export async function writeProfile(root, projectId, body, expectedEtag) {
    requireUuid(projectId);
    validateProfileBody(body);

    return withLock(`project:${projectId}`, async () => {
        if (!(await loadProject(root, projectId))) {
            throw new RequestError(404, 'not found');
        }
        await assertProjectAncestryReal(root, projectId);

        const { raw } = await readProfileBytes(root, projectId);

        if (hashContent(raw) !== expectedEtag) {
            throw new RequestError(412, 'revision mismatch');
        }

        const existing = parseProfile(raw);
        const known = Object.fromEntries(
            PROFILE_FIELDS.map((field) => [field, typeof body[field] === 'string' ? body[field] : '']),
        );
        const merged = { ...existing, ...body, ...known, schemaVersion: SCHEMA_VERSION };
        const serialized = serializeProfile(merged);

        if (Buffer.byteLength(serialized, 'utf8') > MAX_PROFILE_BYTES) {
            throw new RequestError(413, 'profile too large');
        }

        await atomicWrite(profileFile(root, projectId), serialized);

        return { profile: { ...defaultProfile(), ...merged }, etag: hashContent(serialized) };
    });
}

/* --- per-chapter notes (Phase 3 checkpoint 3) ------------------------------ */

/**
 * The bytes a note's revision is computed from.
 *
 * ⚠️ The ONE place absent and tampered are told apart for notes. An absent
 * notes/ directory or an absent file is the ordinary state of a chapter that
 * has never had a note, and reads as '' — the digest createChapter mints for
 * an empty chapter, so "empty" has one etag everywhere. A symlink or non-file
 * at either level is 404, never read through and never written over. A GET
 * never creates notes/.
 */
async function readNotesBytes(root, projectId, chapterId) {
    if (!(await probeRealDirectory(notesDir(root, projectId)))) {
        return '';
    }

    const target = noteFile(root, projectId, chapterId);
    let stats;

    try {
        stats = await fs.lstat(target);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return '';
        }
        throw error;
    }

    if (!stats.isFile()) {
        throw new RequestError(404, 'not found');
    }

    return fs.readFile(target, 'utf8');
}

/**
 * Read a chapter's notes. "Absent = empty" is scoped to the NOTE: the chapter
 * itself must exist, or this is 404 like any other missing resource — the
 * ancestry chain plus the chapter leaf collapse every missing or tampered case
 * to 404 without a project load.
 */
export async function readNotes(root, projectId, chapterId) {
    requireUuid(projectId);
    requireUuid(chapterId);

    await assertChapterAncestryReal(root, projectId);
    await assertRealFile(chapterFile(root, projectId, chapterId));

    const content = await readNotesBytes(root, projectId, chapterId);

    return { id: chapterId, content, etag: hashContent(content) };
}

/**
 * Replace a chapter's notes, as a compare-and-swap against the bytes on disk
 * (absent counting as ''). Same discipline as writeChapter: validation outside
 * the lock; ancestry, leaf, read, compare and write inside it.
 *
 * ⚠️ notes/ is created AFTER the compare, immediately before the write: a
 * 412 or a rejected body must leave no directory behind, and atomicWrite puts
 * its temp file in the target's own directory, so that directory has to exist
 * right there and nowhere earlier.
 */
export async function writeNotes(root, projectId, chapterId, content, expectedEtag) {
    requireUuid(projectId);
    requireUuid(chapterId);

    if (typeof content !== 'string') {
        throw new RequestError(400, 'content must be a string');
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_CHAPTER_BYTES) {
        throw new RequestError(413, 'notes too large');
    }

    return withLock(`notes:${projectId}:${chapterId}`, async () => {
        await assertChapterAncestryReal(root, projectId);
        await assertRealFile(chapterFile(root, projectId, chapterId));

        const current = await readNotesBytes(root, projectId, chapterId);

        if (hashContent(current) !== expectedEtag) {
            throw new RequestError(412, 'revision mismatch');
        }

        // The project directory was verified real by the ancestry call above,
        // so this creates exactly one level under an already-trusted parent.
        await ensureRealDirectory(notesDir(root, projectId));
        await atomicWrite(noteFile(root, projectId, chapterId), content);

        return { id: chapterId, etag: hashContent(content) };
    });
}

/* --- the Story Bible (Phase 4 checkpoint 2) -------------------------------- */

/**
 * The write contract is ARCHITECTURE.md §9, "The Story Bible document", Phase 4
 * plan revision 4. One document per project, so whole-document conflicts are
 * the accepted trade for simpler storage.
 */
export const BIBLE_ENTRY_TYPES = ['character', 'location', 'object', 'faction', 'rule'];

/** The known entry fields, in the one order they are serialized. */
const BIBLE_ENTRY_FIELDS = [
    'id', 'type', 'name', 'aliases', 'description', 'pinned', 'relationships',
    'aiVisible', 'revealAfter', 'knowledgeNote',
];

/** R5 caps, all on UTF-8 bytes. */
export const MAX_BIBLE_ENTRIES = 500;
export const MAX_BIBLE_DESCRIPTION_BYTES = 4 * 1024;
export const MAX_BIBLE_ALIASES = 20;
export const MAX_BIBLE_ALIAS_BYTES = 100;
export const MAX_BIBLE_RELATIONSHIPS = 50;
export const MAX_BIBLE_BYTES = 1024 * 1024;

/**
 * Caps R5 did not name, added so that every string has a byte bound. Proposed
 * with checkpoint 2.
 */
export const MAX_BIBLE_NAME_BYTES = 200;
export const MAX_BIBLE_NOTE_BYTES = 4 * 1024;
export const MAX_BIBLE_LABEL_BYTES = 100;
export const MAX_BIBLE_LOREBOOKS = 50;
export const MAX_BIBLE_LOREBOOK_NAME_BYTES = 200;

const bytes = (value) => Buffer.byteLength(value, 'utf8');
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function defaultBible() {
    return { schemaVersion: SCHEMA_VERSION, lorebooks: [], entries: [] };
}

/** One entry, known fields first in their fixed order, then unknown keys as found. */
function orderEntry(entry) {
    const ordered = {};
    for (const field of BIBLE_ENTRY_FIELDS) {
        ordered[field] = entry[field];
    }
    for (const [key, value] of Object.entries(entry)) {
        if (!(key in ordered)) {
            ordered[key] = value;
        }
    }
    return ordered;
}

/**
 * The one serialization: schemaVersion, lorebooks, entries (known fields in a
 * fixed order), then unknown top-level keys as found. The guarantee is
 * "identical serialized bytes produce the same ETag". The fixed order makes
 * ordinary saves byte-stable, but it does not canonicalize arbitrary nested
 * unknown JSON, whose key order is preserved as received.
 */
export function serializeBible(bible) {
    const ordered = {
        schemaVersion: SCHEMA_VERSION,
        lorebooks: bible.lorebooks,
        entries: bible.entries.map(orderEntry),
    };
    for (const [key, value] of Object.entries(bible)) {
        if (!(key in ordered)) {
            ordered[key] = value;
        }
    }
    return JSON.stringify(ordered, null, 2);
}

/**
 * Parse STORED bytes, and refuse anything that is not a well-formed v1 Bible.
 *
 * ⚠️ Only an ABSENT file reads as the default (readBibleBytes). Malformed JSON,
 * a different schemaVersion, or a stored entry with a malformed visibility
 * field is an explicit error, on read AND on write. It is never coerced into an
 * empty or default-visible Bible: a corrupted `aiVisible` read as "visible"
 * would leak the very secret it protected. The write path parses before
 * writing, so a corrupt file is never overwritten either.
 *
 * Stored relationship TARGETS are not checked here. A dangling target in a
 * hand-edited file is something retrieval skips by design (ARCHITECTURE.md §4),
 * not corruption.
 */
function parseBible(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new RequestError(500, 'corrupt bible');
    }
    if (!isPlainObject(parsed)) {
        throw new RequestError(500, 'corrupt bible');
    }
    if (parsed.schemaVersion !== SCHEMA_VERSION) {
        throw new RequestError(500, 'unsupported bible schema');
    }
    if (!Array.isArray(parsed.lorebooks) || !parsed.lorebooks.every((name) => typeof name === 'string')) {
        throw new RequestError(500, 'corrupt bible');
    }
    if (!Array.isArray(parsed.entries)) {
        throw new RequestError(500, 'corrupt bible');
    }

    const ids = new Set();
    for (const entry of parsed.entries) {
        const valid = isPlainObject(entry)
            && isUuid(entry.id) && !ids.has(entry.id)
            && BIBLE_ENTRY_TYPES.includes(entry.type)
            && typeof entry.name === 'string'
            && Array.isArray(entry.aliases) && entry.aliases.every((alias) => typeof alias === 'string')
            && typeof entry.description === 'string'
            && typeof entry.pinned === 'boolean'
            && Array.isArray(entry.relationships)
            && entry.relationships.every((r) => isPlainObject(r) && isUuid(r.targetId) && typeof r.label === 'string')
            && typeof entry.aiVisible === 'boolean'
            && (entry.revealAfter === null || isUuid(entry.revealAfter))
            && typeof entry.knowledgeNote === 'string';
        if (!valid) {
            throw new RequestError(500, 'corrupt bible');
        }
        ids.add(entry.id);
    }

    return parsed;
}

/**
 * The bytes the Bible's revision is computed from. Same discipline as
 * readProfileBytes: an absent file is the ordinary first run and reads as the
 * canonical default (one digest for every Bible-less project); a symlink or
 * non-file at the leaf is 404, never read through and never written over.
 */
async function readBibleBytes(root, projectId) {
    const target = bibleFile(root, projectId);
    let stats;

    try {
        stats = await fs.lstat(target);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return serializeBible(defaultBible());
        }
        throw error;
    }

    if (!stats.isFile()) {
        throw new RequestError(404, 'not found');
    }

    return fs.readFile(target, 'utf8');
}

/** Read the Story Bible. Absent → 200 with the default; 404 means the project is missing or tampered. */
export async function readBible(root, projectId) {
    requireUuid(projectId);

    if (!(await loadProject(root, projectId))) {
        throw new RequestError(404, 'not found');
    }
    await assertProjectAncestryReal(root, projectId);

    const raw = await readBibleBytes(root, projectId);

    return { bible: parseBible(raw), etag: hashContent(raw) };
}

function requireString(value, cap, field) {
    if (typeof value !== 'string') {
        throw new RequestError(400, `invalid ${field}`);
    }
    if (bytes(value) > cap) {
        throw new RequestError(413, `${field} too large`);
    }
    return value;
}

/**
 * Validate one entry's known fields and return them normalized.
 *
 * ⚠️ Every known field is REQUIRED — nothing defaults. A visibility field that
 * silently defaulted to "visible" would turn a client bug into a leaked
 * secret, so a missing `aiVisible` or `revealAfter` is a 400, not a reveal.
 * The id alone may be absent: that is how a new entry is sent.
 */
function normalizeEntry(entry) {
    if (!isPlainObject(entry)) {
        throw new RequestError(400, 'invalid entry');
    }
    if ('id' in entry && !isUuid(entry.id)) {
        throw new RequestError(400, 'invalid entry id');
    }
    if (!BIBLE_ENTRY_TYPES.includes(entry.type)) {
        throw new RequestError(400, 'invalid entry type');
    }

    const name = requireString(entry.name, MAX_BIBLE_NAME_BYTES, 'entry name');
    if (name.trim() === '') {
        // An unnamed entry can never be matched; the editor keeps one local
        // until it has a name, so the server never stores it.
        throw new RequestError(400, 'invalid entry name');
    }
    const description = requireString(entry.description, MAX_BIBLE_DESCRIPTION_BYTES, 'description');
    const knowledgeNote = requireString(entry.knowledgeNote, MAX_BIBLE_NOTE_BYTES, 'knowledge note');

    if (typeof entry.pinned !== 'boolean') {
        throw new RequestError(400, 'invalid pinned');
    }
    if (typeof entry.aiVisible !== 'boolean') {
        throw new RequestError(400, 'invalid aiVisible');
    }
    if (entry.revealAfter !== null && !isUuid(entry.revealAfter)) {
        // Format only. A well-formed id naming no chapter is accepted: retrieval
        // fails closed on it (hidden), and Phase 5's chapter delete creates
        // exactly that state anyway.
        throw new RequestError(400, 'invalid revealAfter');
    }

    if (!Array.isArray(entry.aliases)) {
        throw new RequestError(400, 'invalid aliases');
    }
    if (entry.aliases.length > MAX_BIBLE_ALIASES) {
        throw new RequestError(413, 'too many aliases');
    }
    const aliases = [];
    for (const alias of entry.aliases) {
        requireString(alias, MAX_BIBLE_ALIAS_BYTES, 'alias');
        if (alias.trim() === '') {
            throw new RequestError(400, 'invalid alias');
        }
        // De-duplicated within the entry, exact match, first occurrence kept.
        // Shared ACROSS entries is allowed (ARCHITECTURE.md §6 relies on it).
        if (!aliases.includes(alias)) {
            aliases.push(alias);
        }
    }

    if (!Array.isArray(entry.relationships)) {
        throw new RequestError(400, 'invalid relationships');
    }
    if (entry.relationships.length > MAX_BIBLE_RELATIONSHIPS) {
        throw new RequestError(413, 'too many relationships');
    }
    const relationships = entry.relationships.map((relationship) => {
        if (!isPlainObject(relationship) || !isUuid(relationship.targetId)) {
            throw new RequestError(400, 'invalid relationship');
        }
        return {
            targetId: relationship.targetId,
            label: requireString(relationship.label, MAX_BIBLE_LABEL_BYTES, 'relationship label'),
        };
    });

    return {
        type: entry.type, name, aliases, description, pinned: entry.pinned, relationships,
        aiVisible: entry.aiVisible, revealAfter: entry.revealAfter, knowledgeNote,
    };
}

/** Shape and caps that need no stored state, so they are checked outside the lock. */
function validateBibleBody(body) {
    if (!isPlainObject(body)) {
        throw new RequestError(400, 'bible must be an object');
    }
    if ('schemaVersion' in body && body.schemaVersion !== SCHEMA_VERSION) {
        throw new RequestError(400, 'unsupported schema version');
    }
    // Both arrays are REQUIRED. An omitted `entries` must never read as "delete
    // every entry".
    if (!Array.isArray(body.entries)) {
        throw new RequestError(400, 'invalid entries');
    }
    if (!Array.isArray(body.lorebooks)) {
        throw new RequestError(400, 'invalid lorebooks');
    }
    if (body.entries.length > MAX_BIBLE_ENTRIES) {
        throw new RequestError(413, 'too many entries');
    }
    if (body.lorebooks.length > MAX_BIBLE_LOREBOOKS) {
        throw new RequestError(413, 'too many lorebooks');
    }

    const lorebooks = [];
    for (const name of body.lorebooks) {
        requireString(name, MAX_BIBLE_LOREBOOK_NAME_BYTES, 'lorebook name');
        if (name.trim() === '') {
            throw new RequestError(400, 'invalid lorebook name');
        }
        if (!lorebooks.includes(name)) {
            lorebooks.push(name);
        }
    }

    const seen = new Set();
    const entries = body.entries.map((entry) => {
        const known = normalizeEntry(entry);
        if ('id' in entry) {
            if (seen.has(entry.id)) {
                throw new RequestError(400, 'duplicate entry id');
            }
            seen.add(entry.id);
        }
        return { raw: entry, known };
    });

    return { lorebooks, entries };
}

/**
 * Replace the Story Bible, as a compare-and-swap against the bytes on disk.
 *
 * ⚠️ Everything that depends on STORED state runs inside the
 * `project:<id>` lock, in this order:
 * 1. read the bytes;
 * 2. compare the If-Match;
 * 3. parse and validate the stored document;
 * 4. check ids against it;
 * 5. merge unknown fields;
 * 6. check relationship targets against the resulting set;
 * 7. serialize;
 * 8. enforce the 1 MiB cap on the FINAL bytes — preserved unknown fields and
 *    newly assigned ids included;
 * 9. write.
 *
 * Only shape, type and per-field byte checks run before the lock.
 *
 * - **Ids are server-generated.** A new entry is sent without `id` and is
 *   assigned a UUIDv4 here. An `id` that is not already stored is a 400, so a
 *   client cannot mint one.
 * - **The response lists entries in REQUEST order**, which is what the client's
 *   snapshot reconciliation relies on.
 * - **Deletion** is omission: an entry left out is gone, unknown fields and all.
 * - **Relationships** must target an id in the RESULTING document, and never
 *   the entry itself. So a client removes relationships to an entry it deletes,
 *   in the same save. A brand-new entry has no id yet and cannot be a target —
 *   the v1 restriction.
 * - **Unknown fields** are preserved per entry, by id (stored, then body, then
 *   the normalized known fields), and at the top level. The profile's
 *   top-level merge alone would drop unknown keys inside a replaced array.
 */
export async function writeBible(root, projectId, body, expectedEtag) {
    requireUuid(projectId);
    const validated = validateBibleBody(body);

    return withLock(`project:${projectId}`, async () => {
        if (!(await loadProject(root, projectId))) {
            throw new RequestError(404, 'not found');
        }
        await assertProjectAncestryReal(root, projectId);

        const raw = await readBibleBytes(root, projectId);

        if (hashContent(raw) !== expectedEtag) {
            throw new RequestError(412, 'revision mismatch');
        }

        const existing = parseBible(raw);
        const stored = new Map(existing.entries
            .filter((entry) => isPlainObject(entry) && isUuid(entry.id))
            .map((entry) => [entry.id, entry]));

        const entries = validated.entries.map(({ raw: sent, known }) => {
            if ('id' in sent) {
                if (!stored.has(sent.id)) {
                    throw new RequestError(400, 'unknown entry id');
                }
                return { ...stored.get(sent.id), ...sent, ...known, id: sent.id };
            }
            let id = randomUUID();
            while (stored.has(id)) {
                id = randomUUID();
            }
            return { ...sent, ...known, id };
        });

        const resulting = new Set(entries.map((entry) => entry.id));
        for (const entry of entries) {
            for (const relationship of entry.relationships) {
                if (relationship.targetId === entry.id) {
                    throw new RequestError(400, 'self relationship');
                }
                if (!resulting.has(relationship.targetId)) {
                    throw new RequestError(400, 'invalid relationship target');
                }
            }
        }

        const merged = {
            ...existing, ...body, schemaVersion: SCHEMA_VERSION, lorebooks: validated.lorebooks, entries,
        };
        const serialized = serializeBible(merged);

        if (bytes(serialized) > MAX_BIBLE_BYTES) {
            throw new RequestError(413, 'bible too large');
        }

        await atomicWrite(bibleFile(root, projectId), serialized);

        return { bible: parseBible(serialized), etag: hashContent(serialized) };
    });
}
