/**
 * Read project-attached World Info through SillyTavern's authenticated routes.
 * The context loader caches across reads, so it cannot revalidate a prompt.
 */
import { isRegexLoreKey } from './retrieval.js';

const WORLD_INFO = '/api/worldinfo/';
const utf8 = new TextEncoder();
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function listLorebooks(context = SillyTavern.getContext()) {
    const names = context.getWorldInfoNames?.();
    return Array.isArray(names) ? [...new Set(names.filter((name) => typeof name === 'string'))] : [];
}

async function readJson(context, route, payload) {
    let response;
    try {
        response = await fetch(WORLD_INFO + route, {
            method: 'POST',
            headers: context.getRequestHeaders(),
            body: payload === undefined ? undefined : JSON.stringify(payload),
            cache: 'no-store',
        });
    } catch {
        return { reason: 'http' };
    }

    if (!response.ok) return { reason: 'http' };

    try {
        return { data: await response.json() };
    } catch {
        return { reason: 'malformed' };
    }
}

function normalizeKeys(value, substitute) {
    const keys = value ?? [];
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) throw new TypeError('Invalid lore keys');
    return keys.map((key) => substitute(key).trim()).filter(Boolean);
}

function normalizeEntries(raw, substitute) {
    const entries = new Map();
    for (const [position, entry] of Object.entries(raw)) {
        if (!isRecord(entry) || typeof entry.content !== 'string') throw new TypeError('Invalid lore entry');

        const rawUid = entry.uid ?? position;
        const uid = typeof rawUid === 'string' && /^\d+$/.test(rawUid) ? Number(rawUid) : rawUid;
        if (!Number.isSafeInteger(uid) || uid < 0 || entries.has(uid)) throw new TypeError('Invalid lore entry id');

        const key = normalizeKeys(entry.key, substitute);
        const keysecondary = normalizeKeys(entry.keysecondary, substitute);
        const unsupportedRegex = [...(entry.key ?? []), ...(entry.keysecondary ?? [])].some(isRegexLoreKey);

        entries.set(uid, {
            uid, key, keysecondary, unsupportedRegex,
            content: entry.content,
            comment: typeof entry.comment === 'string' ? entry.comment : '',
            disable: Boolean(entry.disable),
            constant: Boolean(entry.constant),
            selective: Boolean(entry.selective),
            selectiveLogic: entry.selectiveLogic ?? 0,
            caseSensitive: entry.caseSensitive === true,
            matchWholeWords: entry.matchWholeWords === true,
        });
    }
    return Object.fromEntries([...entries].sort(([left], [right]) => left - right));
}

function canonicalJson(value) {
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
    if (isRecord(value)) {
        const pairs = Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key]));
        return '{' + pairs.join(',') + '}';
    }
    return JSON.stringify(value);
}

function hashEntries(entries) {
    let hash = 0xcbf29ce484222325n;
    for (const byte of utf8.encode(canonicalJson(entries))) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    }
    return hash.toString(16).padStart(16, '0');
}

async function readServerNames(context) {
    const { data, reason } = await readJson(context, 'list');
    if (reason) return { reason };
    if (!Array.isArray(data) || data.some((row) => typeof row?.file_id !== 'string')) {
        return { reason: 'malformed' };
    }
    return { names: new Set(data.map(({ file_id }) => file_id)) };
}

/** Read fresh books with substituted keys. An empty GET can be ST's missing-file stub. */
export async function loadAttachedLore(names) {
    if (!names.length) return { books: [], failures: [] };

    const context = SillyTavern.getContext();
    const known = new Set(listLorebooks(context));
    let serverNames;

    const results = await Promise.all(names.map(async (name) => {
        if (!known.has(name)) return { name, reason: 'missing' };

        const { data, reason } = await readJson(context, 'get', { name });
        if (reason) return { name, reason };
        if (!isRecord(data?.entries)) return { name, reason: 'malformed' };

        try {
            const entries = normalizeEntries(data.entries, (key) => context.substituteParams(key));
            if (Object.keys(entries).length === 0) {
                // A cached name can outlive a deletion in another tab. Resolve all
                // ambiguous empty reads using one fresh, read-only inventory.
                serverNames ??= readServerNames(context);
                const inventory = await serverNames;
                if (inventory.reason) return { name, reason: inventory.reason };
                if (!inventory.names.has(name)) return { name, reason: 'missing' };
            }
            return { name, entries, hash: hashEntries(entries) };
        } catch {
            return { name, reason: 'malformed' };
        }
    }));

    return {
        books: results.filter((result) => !result.reason),
        failures: results.filter((result) => result.reason),
    };
}
