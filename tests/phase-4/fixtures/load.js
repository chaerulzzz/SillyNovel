/**
 * Loads the Greywater fixture corpus for the Phase 4 suites. Pure Node, no
 * SillyTavern: the same data the browser will hand to retrieval.js.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const readJson = (name) => JSON.parse(readFileSync(join(here, name), 'utf8'));

export const project = readJson('project.json');
export const bible = readJson('bible.json');
export const lorebook = readJson('lorebook.json');
export const facts = readJson('facts.json');

/** Chapter ids in manuscript order. */
export const chapterOrder = project.chapters.map((chapter) => chapter.id);

/** Chapter key ('ch01') → id. */
export const CH = Object.fromEntries(project.chapters.map((chapter) => [chapter.key, chapter.id]));

/** Chapter id → text, exactly as stored (no normalization). */
export const texts = Object.fromEntries(project.chapters.map((chapter) => [
    chapter.id,
    readFileSync(join(here, 'chapters', `${chapter.key}.md`), 'utf8'),
]));

/** Entry name → id. */
export const E = Object.fromEntries(bible.entries.map((entry) => [entry.name, entry.id]));

/** Fact id ('F02') → fact. */
export const F = Object.fromEntries(facts.facts.map((fact) => [fact.id, fact]));

/** The UUIDv4 shape every stored id must have. */
export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Whitespace-separated words. */
export function words(text) {
    const trimmed = text.trim();
    return trimmed ? trimmed.split(/\s+/) : [];
}

/** The fake tokenizer: exactly one token per word, so budgets are exact. */
export async function fakeCountTokens(text) {
    return words(text).length;
}

/** `n` filler words that match no entry, alias or lore key. */
export function filler(n, word = 'murmur') {
    return Array.from({ length: n }, () => word).join(' ');
}

/** A fresh deep copy, so no test can mutate the shared fixtures. */
export function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

/** A complete entry in the R5 shape. */
export function makeEntry(overrides) {
    return {
        id: overrides.id,
        type: 'character',
        name: '',
        aliases: [],
        description: '',
        pinned: false,
        relationships: [],
        aiVisible: true,
        revealAfter: null,
        knowledgeNote: '',
        ...overrides,
    };
}

/** A single-chapter input for synthetic cases. */
export const SYNTHETIC_CHAPTER = '00000000-0000-4000-8000-000000000001';

export function syntheticInput({ text, entries, action = 'continue', selection = null, lore = [], settings = {} }) {
    return {
        action,
        chapterId: SYNTHETIC_CHAPTER,
        chapterOrder: [SYNTHETIC_CHAPTER],
        texts: { [SYNTHETIC_CHAPTER]: text },
        selection,
        bible: { schemaVersion: 1, lorebooks: lore.map((book) => book.name), entries: clone(entries) },
        lore: clone(lore),
        settings,
    };
}

/** An input anchored in a corpus chapter, with the whole corpus readable. */
export function corpusInput({ chapter, action = 'continue', selection = null, settings = {}, withLore = false, entries = bible.entries }) {
    return {
        action,
        chapterId: CH[chapter],
        chapterOrder: [...chapterOrder],
        texts: { ...texts },
        selection,
        bible: { schemaVersion: 1, lorebooks: withLore ? [lorebook.name] : [], entries: clone(entries) },
        lore: withLore ? [clone(lorebook)] : [],
        settings,
    };
}
