/**
 * SillyNovel — which project and chapter are open, how that is decided on first
 * run, and how the author moves between chapters (Phase 2, checkpoints 4-5).
 *
 * This module owns the resolution algorithm, chapter navigation, and the small
 * amount of state that survives them. It renders nothing; view.js does that.
 *
 * RULES (see AGENTS.md):
 *  - extension_settings holds UI preferences ONLY (ARCHITECTURE.md §9). Which
 *    project and chapter were last open is such a preference. Prose never is.
 */

import * as api from './api.js';
import * as recovery from './recovery.js';
import { selectContext } from './retrieval.js';

const SETTINGS_KEY = 'sillynovel';

/**
 * The open workspace, or null. Cleared on panel close so that every open
 * re-resolves against the server rather than trusting a stale snapshot.
 *
 * `project` is kept WHOLE, exactly as getProject returned it, because it already
 * carries the `chapters` array the nav rail renders. Copying that list into a
 * second field here would give it two owners, and they would drift the moment
 * addChapter() refreshed one of them.
 *
 * `profile` is the Writing Profile as last read or saved, with its own etag: a
 * separate document with a separate compare-and-swap, held here rather than
 * in module state of its own so it has one owner and clears with the rest.
 *
 * `notes` is the open chapter's notes as last read or saved, with its own etag
 * — a second document per chapter with its own compare-and-swap, and NO local
 * recovery copy: the draft store is keyed by chapter alone, so a notes write
 * there would overwrite the chapter's record.
 *
 * @type {{project: {id: string, title: string, chapters: Array<{id: string, title: string}>}, chapter: {id: string, title: string}, content: string, etag: string, profile: {data: object, etag: string}, bible: {data: object|null, etag: string|null, readError?: string}, notes: {content: string, etag: string}}|null}
 */
let current = null;

/**
 * The in-flight resolution, or null.
 *
 * ⚠️ Single-flight is a CORRECTNESS property here, not an optimisation. Two
 * resolutions racing between the project listing and the create step would both
 * observe an empty list and both create a project. panel.js's own guard covers a
 * double *open*; this covers everything else that can call in.
 * @type {Promise<object>|null}
 */
let resolveInFlight = null;

/**
 * The in-flight chapter creation, or null.
 *
 * ⚠️ Single-flight is a CORRECTNESS property, not an optimisation: a double
 * click would be two POSTs and two server-minted chapters, and there is no
 * DELETE route until Phase 5 to remove the extra one.
 * @type {Promise<object|null>|null}
 */
let addInFlight = null;

/**
 * The id of a chapter that EXISTS ON THE SERVER but is not yet reflected in
 * `current.project.chapters`, or null.
 *
 * Creation is two requests — create, then re-read the project — and a failure
 * between them must not be replayed as a fresh start, or the retry mints a
 * second chapter. Same principle as resolve() refusing to read a failed listing
 * as "no projects".
 *
 * ⚠️ Its lifetime is exactly that invariant. It is cleared whenever the project
 * listing becomes fresh again — after a successful refresh, after resolve(), and
 * in resetWorkspace(). Letting it outlive the workspace would be its own bug: a
 * failed refresh followed by a panel close would leave the id set, and the next
 * "New chapter" click would skip the create and reopen that old chapter instead.
 * @type {string|null}
 */
let pendingChapterId = null;

/**
 * Monotonic navigation token. Taken when the AUTHOR ACTS — at the click — not
 * when a request starts, so "last click wins" means the most recent intent
 * rather than whichever response happens to land last.
 */
let openToken = 0;
let pendingNavigation = null;

/**
 * Bumped whenever `current` is replaced or discarded.
 *
 * ⚠️ A chapter id is identity, not a generation. After a close and reopen the
 * SAME chapter id is open again, so an id-only guard would let a save issued
 * before the close apply its etag and content to the reopened workspace. Saves
 * capture this counter and check both.
 */
let workspaceGeneration = 0;

/**
 * In-flight saves, keyed by chapter id.
 *
 * Per chapter, never global: a global guard would stall the newly opened
 * chapter's save behind the previous chapter's PUT after a fast switch.
 *
 * ⚠️ Deliberately NOT cleared by resetWorkspace(). A save for a reopened
 * chapter must coalesce behind a still-running PUT for that same chapter rather
 * than race it — the server's per-chapter lock would serialise the two and hand
 * one of them a 412, a phantom conflict caused entirely by our own stale
 * request.
 * @type {Map<string, Promise<object|null>>}
 */
const saveInFlight = new Map();

/**
 * Which chapter has stopped autosaving, and why, or null.
 *
 * `conflict` is terminal until the chapter is switched away from, the workspace
 * is reset, or the page reloads. `oversize` clears on the next edit, because
 * editing is the only thing that can make the payload fit and retrying would
 * otherwise re-send identical rejected bytes forever.
 * @type {{chapterId: string, reason: 'conflict'|'oversize'}|null}
 */
let halted = null;

/**
 * A recovery draft waiting for the author to choose, or null.
 *
 * While one stands, BOTH writers are suspended: the ~500 ms local write (or the
 * first keystroke overwrites the very record being offered) and checkpoint 6's
 * save machine (or the 2 s autosave silently PUTs the draft and overwrites the
 * saved version the banner is offering). The second is handled by getHalt()
 * reporting 'offer', so every existing trigger no-ops with no new bypass.
 *
 * @type {{chapterId: string, draft: string, kind: 'newer'|'conflict', serverContent: string, serverEtag: string}|null}
 */
let pendingOffer = null;

/**
 * The in-flight profile save, or null. Single-flight: the profile is one
 * document, so there is nothing to key by.
 *
 * ⚠️ Like saveInFlight, deliberately NOT cleared by resetWorkspace(), and
 * awaited before any re-read — a close-flush PUT that lands after a quick
 * reopen's GET would leave the next save comparing against a revision the
 * server has already moved past.
 * @type {Promise<object|null>|null}
 */
let profileSaveInFlight = null;

/**
 * Why the profile has stopped saving, or null. PROJECT-scoped, and separate
 * from `halted`: a chapter's conflict must not freeze the profile, nor the
 * reverse. 413 is not a halt here — there is no autosave loop to stop, so the
 * Save button stays live with a shorten message.
 * @type {{projectId: string, reason: 'conflict'}|null}
 */
let profileHalt = null;

/**
 * The in-flight Story Bible save, or null. One document per project, so
 * single-flight like the profile.
 *
 * @type {Promise<object|null>|null}
 */
let bibleSaveInFlight = null;

/**
 * Why the Bible has stopped saving, or null. Project-scoped and independent of
 * every other document: a Bible conflict must not stop the chapter saving.
 *
 * - `conflict` (412): stays through edits. Only a Reload clears it.
 * - `rejected` (400/413): the next edit clears it, since only an edit can fix it.
 * - `corrupt` (the stored file went bad after opening): stays through edits. Only
 *   a Reload that returns a usable document and etag clears it.
 *
 * @type {{projectId: string, reason: 'conflict'|'rejected'|'corrupt'}|null}
 */
let bibleHalt = null;

/**
 * The save sequence still running after a panel close, or null. A reopen waits
 * for it before reading, or it would capture a revision the sequence is about to
 * invalidate.
 *
 * @type {Promise<void>|null}
 */
let bibleCloseDrain = null;

/** Why the last close could not save everything, to report on the next open. */
let bibleCloseFailure = null;

/**
 * In-flight notes saves, keyed by chapter id — per chapter like saveInFlight,
 * and for the same reason deliberately NOT cleared by resetWorkspace().
 * @type {Map<string, Promise<object|null>>}
 */
const notesSaveInFlight = new Map();

/**
 * Why the open chapter's notes have stopped saving, or null. Chapter-scoped
 * and separate from `halted`: a chapter's conflict must not freeze its notes,
 * nor the reverse. Same reasons as the chapter's, minus 'offer' — notes have
 * no recovery store, so no offer can ever stand for them.
 * @type {{chapterId: string, reason: 'conflict'|'oversize'}|null}
 */
let notesHalt = null;

/**
 * The extension's settings bag.
 *
 * Lives here rather than in panel.js because this module owns the persisted
 * workspace state; panel.js imports it for its own panel-mode preference so the
 * bag is created in exactly one place.
 *
 * @returns {object} mutable settings object under extension_settings.sillynovel
 */
export function getSettings() {
    const all = SillyTavern.getContext().extensionSettings;

    if (!all[SETTINGS_KEY] || typeof all[SETTINGS_KEY] !== 'object') {
        all[SETTINGS_KEY] = {};
    }

    return all[SETTINGS_KEY];
}

/**
 * @param {{chapters?: Array<{id: string, title: string}>}} project
 * @param {object} settings
 * @returns {{id: string, title: string}|null} null when the project has none
 */
function pickChapter(project, settings) {
    const chapters = Array.isArray(project?.chapters) ? project.chapters : [];

    if (chapters.length === 0) {
        return null;
    }

    return chapters.find((chapter) => chapter.id === settings.lastChapterId) ?? chapters[0];
}

function remember(projectId, chapterId) {
    const context = SillyTavern.getContext();
    const settings = getSettings();

    settings.lastProjectId = projectId;
    settings.lastChapterId = chapterId;

    context.saveSettingsDebounced();
}

/**
 * Resolve which project and chapter to open, creating them on a true first run.
 *
 * @returns {Promise<object>} the open workspace
 */
async function resolve() {
    // Confirm the plugin is actually mounted BEFORE anything below can create
    // data. A missing plugin then reports itself as such instead of surfacing
    // as a confusing failure partway through a create sequence.
    await api.health();

    const projects = await api.listProjects();
    const settings = getSettings();

    // ⚠️ Reaching this line means the listing SUCCEEDED. A failed read throws
    // above and never arrives here — which is the point. Treating an error as
    // "no projects" would mint a duplicate project on every network blip, and
    // with no DELETE route until Phase 5 there is no way to clean that up.
    let project;

    if (projects.length > 0) {
        const remembered = projects.find((entry) => entry.id === settings.lastProjectId);
        project = await api.getProject((remembered ?? projects[0]).id);
    } else {
        // createProject returns {id, title, chapters: []}, so a fresh project
        // falls straight into the chapterless branch below and gets its first
        // chapter from the same code path that repairs an existing one.
        project = await api.createProject();
    }

    let chapter = pickChapter(project, settings);

    if (!chapter) {
        // Two requests, deliberately not one transaction: a failure between
        // creating a project and creating its first chapter leaves a chapterless
        // project, and this branch is what recovers from that on the next open.
        // Same principle as store.js:createChapter writing prose before
        // metadata — choose the crash window whose residue is recoverable.
        const created = await api.createChapter(project.id);
        chapter = { id: created.id, title: created.title };

        // The listing we fetched predates this create, and the nav rail renders
        // from project.chapters — leaving it stale shows an empty chapter list
        // for the chapter that is actually open. Patch it locally rather than
        // spending another round trip in the first-run path: the server just
        // told us the id and title it minted.
        project.chapters = [...(Array.isArray(project.chapters) ? project.chapters : []), chapter];
    }

    await settlePendingNotesSave(chapter.id);

    // The notes are a second document per chapter and read beside it; a failed
    // notes read aborts the open like any other read — without an etag no save
    // is possible.
    const [loaded, loadedNotes] = await Promise.all([
        readChapterAfterSaves(project.id, chapter.id),
        api.getNotes(project.id, chapter.id),
    ]);

    // ⚠️ A failed profile read aborts the resolve like every other read here.
    // Opening without it would let Continue silently send without a
    // never-dropped block (ARCHITECTURE.md:164), and without an etag no save
    // is possible anyway. A plugin that has not been restarted answers this
    // route with SillyTavern's HTML, which api.js reports as PLUGIN_ABSENT —
    // whose message already says to restart.
    await settlePendingProfileSave();
    const loadedProfile = await api.getProfile(project.id);
    await settlePendingBibleSave();
    const bible = await readBibleForOpen(project.id);

    current = {
        project,
        chapter: { id: chapter.id, title: chapter.title },
        content: loaded.content,
        etag: loaded.etag,
        profile: { data: loadedProfile.profile, etag: loadedProfile.etag },
        bible,
        notes: { content: loadedNotes.content, etag: loadedNotes.etag },
    };

    // A new workspace object: anything captured against the previous one is stale.
    workspaceGeneration += 1;
    halted = null;
    notesHalt = null;
    pendingOffer = null;

    void recovery.pruneOldRecords();
    pendingOffer = await evaluateOffer(project.id, chapter.id, loaded.content, loaded.etag);

    // The listing is now the server's own, so nothing can still be missing from it.
    pendingChapterId = null;

    remember(project.id, chapter.id);

    return current;
}

/**
 * Resolve the workspace, reusing an in-flight call rather than starting a second.
 * @returns {Promise<object>}
 */
export function resolveWorkspace() {
    if (resolveInFlight) {
        return resolveInFlight;
    }

    resolveInFlight = resolve().finally(() => {
        resolveInFlight = null;
    });

    return resolveInFlight;
}

/**
 * Open a chapter of the currently open project.
 *
 * Concurrency is LAST-CLICK-WINS, not single-flight: a nav rail implies that the
 * most recent click is the one the author meant, and a plain single-flight guard
 * would silently drop a click on a *different* chapter. The token is compared
 * after the await, so a superseded response is discarded rather than written
 * into `current` — and a superseded REJECTION is swallowed too, so a slow
 * failure cannot raise an error about a chapter the author already left.
 *
 * @param {string} chapterId
 * @param {number} [token] reserved by the caller at click time; defaults to a
 *   fresh one, which is what a direct nav click wants
 * @returns {Promise<object|null>} the workspace, or null if superseded
 */
export async function openChapter(chapterId, token) {
    if (token === undefined) {
        return withChapterNavigation((reservedToken) => openChapter(chapterId, reservedToken));
    }
    if (!current || token !== openToken) {
        return null;
    }

    const projectId = current.project.id;
    let loaded;
    let loadedNotes;

    await settlePendingNotesSave(chapterId);
    if (token !== openToken) return null;

    try {
        [loaded, loadedNotes] = await Promise.all([
            readChapterAfterSaves(projectId, chapterId, () => token === openToken),
            api.getNotes(projectId, chapterId),
        ]);
    } catch (error) {
        if (token !== openToken) {
            return null;
        }
        throw error;
    }

    // Superseded by a later click, or the workspace went away underneath us.
    if (token !== openToken || !current || current.project.id !== projectId) {
        return null;
    }

    // IndexedDB can also yield to a newer navigation. Commit the chapter and
    // its recovery offer together once both are ready.
    const offer = await evaluateOffer(projectId, chapterId, loaded.content, loaded.etag);
    if (token !== openToken || !current || current.project.id !== projectId) return null;

    // getChapter returns {id, content, etag} and no title, so the title comes
    // from the project's own listing.
    const entry = (current.project.chapters ?? []).find((chapter) => chapter.id === chapterId);

    current.chapter = { id: chapterId, title: entry?.title ?? 'Untitled chapter' };
    current.content = loaded.content;
    current.etag = loaded.etag;
    current.notes = { content: loadedNotes.content, etag: loadedNotes.etag };

    // These reads carry fresh revisions, so whatever halted saving on the way
    // out no longer applies — for either document.
    halted = null;
    notesHalt = null;

    pendingOffer = offer;

    remember(projectId, chapterId);

    return current;
}

/**
 * Create the next chapter, refresh the listing, and open it.
 *
 * @param {number} token reserved at click time
 * @returns {Promise<object|null>}
 */
async function add(token) {
    if (!current || token !== openToken) {
        return null;
    }

    const workspace = current;
    const projectId = current.project.id;
    let chapterId = pendingChapterId;

    if (!chapterId) {
        const nextNumber = (current.project.chapters?.length ?? 0) + 1;
        const created = await api.createChapter(projectId, `Chapter ${nextNumber}`);

        // If the workspace went away mid-create, do NOT record the id: it would
        // outlive the state it describes. The chapter exists and the next
        // resolve() will list it, which is all the id was for.
        if (current !== workspace) {
            return null;
        }

        chapterId = created.id;
        pendingChapterId = chapterId;
    }

    const project = await api.getProject(projectId);

    if (current !== workspace) {
        return null;
    }

    current.project = project;

    // ⚠️ pendingChapterId is NOT cleared here, even though the listing is now
    // fresh. The action is not finished until the chapter is open, and if this
    // final read fails the retry must resume at the open rather than create a
    // second chapter. Clearing on a successful refresh alone reintroduces
    // exactly the duplicate this id exists to prevent.
    const opened = await openChapter(chapterId, token);

    // Reached only when the open succeeded or was superseded; both mean the
    // chapter is on the server and in the listing, so the gap is closed.
    if (current === workspace && pendingChapterId === chapterId) pendingChapterId = null;

    return opened;
}

/**
 * Add a chapter to the open project.
 *
 * Single-flight, because a duplicate here cannot be undone before Phase 5 adds
 * deletion. The view reserves the token before flushing, so that if the author
 * navigates elsewhere while this is in flight the nav click is the later intent
 * and wins: the chapter is still created and listed, it just does not yank the
 * author off the chapter they chose.
 *
 * @returns {Promise<object|null>}
 */
export function addChapter(token) {
    if (addInFlight) {
        return addInFlight;
    }

    if (token === undefined) {
        return withChapterNavigation((reservedToken) => addChapter(reservedToken));
    }

    addInFlight = add(token).finally(() => {
        addInFlight = null;
    });

    return addInFlight;
}

/** Reserve intent before the view starts flushing its per-document savers. */
export async function withChapterNavigation(navigate) {
    const token = ++openToken;
    pendingNavigation = token;
    try {
        const result = await navigate(token, () => token === openToken);
        return token === openToken ? result : null;
    } catch (error) {
        if (token !== openToken) return null;
        throw error;
    } finally {
        if (pendingNavigation === token) pendingNavigation = null;
    }
}

export function isChapterNavigationPending() {
    return pendingNavigation !== null;
}

export function getChapterNavigationToken() {
    return openToken;
}

/**
 * Wait for any in-flight save of this chapter before reading it.
 *
 * ⚠️ Reading a chapter whose PUT has not landed yet captures the PRE-WRITE
 * revision. The write then lands, the server moves on, and the next save
 * compares against a revision that is already stale — a 412 the author did
 * nothing to deserve and cannot resolve, since nobody else actually edited
 * anything. The close flush is fire-and-forget, so a close followed by a quick
 * reopen hits this every time.
 *
 * The save's own outcome is irrelevant here: whether it succeeded or failed,
 * the read that follows is what establishes the revision we go on to use.
 *
 * @param {string} projectId
 * @param {string} chapterId
 * @param {() => boolean} isCurrent
 */
async function readChapterAfterSaves(projectId, chapterId, isCurrent = () => true, options) {
    while (isCurrent() && saveInFlight.has(chapterId)) {
        try {
            await saveInFlight.get(chapterId);
        } catch {
            // The read establishes the server revision even if a PUT failed.
        }
    }
    return isCurrent() ? api.getChapter(projectId, chapterId, options) : null;
}

export class PreviousChapterReadError extends Error {
    constructor(chapterId, cause) {
        super('Could not read the previous chapter. ' + cause.message, { cause });
        this.name = 'PreviousChapterReadError';
        this.chapterId = chapterId;
    }
}

async function readPreviousChapter(projectId, previousId, isCurrent) {
    try {
        const loaded = await readChapterAfterSaves(projectId, previousId, isCurrent, { cache: 'no-store' });
        if (!isCurrent()) return null;
        if (loaded.id !== previousId || typeof loaded.content !== 'string') {
            throw new Error('The server did not return the requested chapter text.');
        }
        return loaded;
    } catch (error) {
        if (!isCurrent()) return null;
        throw new PreviousChapterReadError(previousId, error);
    }
}

/** Re-read a participating chapter. Null means the action was superseded. */
export async function revalidatePreviousChapter({
    generation, chapterId, navigationToken, previousChapterId, previousChapterEtag,
}) {
    const isCurrent = () => navigationToken === openToken && !isChapterNavigationPending()
        && isCurrentTarget(generation, chapterId);
    if (!isCurrent()) return null;
    if (!previousChapterId) return { etag: null, changed: false };

    const previous = await readPreviousChapter(current.project.id, previousChapterId, isCurrent);
    if (!previous || !isCurrent()) return null;
    return { etag: previous.etag, changed: previous.etag !== previousChapterEtag };
}

/**
 * Finish selection from the open editor's text and the caller's loaded lore.
 * This read path resolves predecessor text and its ETag together. A null result belongs to a
 * superseded action. A read error belongs to a current, retryable action.
 */
export async function loadRetrievalContext(input) {
    const workspace = current;
    const token = openToken;
    const chapterId = input.chapterId;
    const isCurrent = () => current === workspace && current?.chapter.id === chapterId
        && token === openToken && !isChapterNavigationPending();
    if (!isCurrent()) return null;

    const currentInput = { ...input, texts: { [chapterId]: input.texts[chapterId] } };
    let selection = selectContext(currentInput);
    const previousId = selection.needsText;
    if (!previousId) return { selection, previousChapterEtag: null };

    // Preserve the action inputs across asynchronous reads. A caller can
    // validate live edits separately before using this snapshot in a prompt.
    const snapshot = structuredClone(currentInput);

    const loaded = await readPreviousChapter(workspace.project.id, previousId, isCurrent);
    if (!loaded || !isCurrent()) return null;

    snapshot.texts[previousId] = loaded.content;
    selection = selectContext(snapshot);
    return {
        selection,
        previousChapterEtag: selection.sources.previousChapterId ? loaded.etag : null,
    };
}

/**
 * The counter a long-running action captures when it starts.
 *
 * ⚠️ isCurrentTarget() alone is not enough for callers outside this module: it
 * CHECKS a captured generation but cannot SUPPLY one, and `workspaceGeneration`
 * is private. generate.js takes this at click time alongside the chapter id.
 *
 * @returns {number}
 */
export function getWorkspaceGeneration() {
    return workspaceGeneration;
}

/**
 * Is a captured save still speaking for the workspace that is open now?
 *
 * Exported as of checkpoint 8: a generation started before a close-and-reopen
 * must not render into the reopened workspace, and that is the same question
 * saves already ask. One predicate, not two copies that drift.
 *
 * @param {number} generation
 * @param {string} chapterId
 */
export function isCurrentTarget(generation, chapterId) {
    return current !== null
        && generation === workspaceGeneration
        && current.chapter.id === chapterId;
}

/**
 * Why autosave has stopped for the open chapter, or null.
 * @returns {'conflict'|'oversize'|null}
 */
export function getHalt() {
    // An unresolved recovery offer stops saving as firmly as a conflict does,
    // and reusing this predicate means idle/blur/visibilitychange/Ctrl-S are all
    // covered without a second switch to keep in sync.
    if (pendingOffer && current && pendingOffer.chapterId === current.chapter.id) {
        return 'offer';
    }

    if (!halted || !current || halted.chapterId !== current.chapter.id) {
        return null;
    }

    return halted.reason;
}

/** @returns {object|null} the draft awaiting a decision on the open chapter */
export function getPendingOffer() {
    if (!pendingOffer || !current || pendingOffer.chapterId !== current.chapter.id) {
        return null;
    }

    return pendingOffer;
}

/**
 * Is there a draft worth offering for this chapter?
 *
 * @param {string} projectId
 * @param {string} chapterId
 * @param {string} serverContent
 * @param {string} serverEtag
 */
async function evaluateOffer(projectId, chapterId, serverContent, serverEtag) {
    if (!recovery.isTrusted()) {
        return null;
    }

    const record = await recovery.readRecord(projectId, chapterId);

    if (!record || typeof record.content !== 'string') {
        return null;
    }

    if (record.content === serverContent) {
        // Already saved; the record is simply stale.
        void recovery.deleteRecord(projectId, chapterId);
        return null;
    }

    return {
        chapterId,
        draft: record.content,
        // baseEtag says which revision the draft was typed on top of. Unchanged
        // means the draft is strictly newer; changed means somebody else saved
        // too, and both sides hold text the other lacks.
        kind: record.baseEtag === serverEtag ? 'newer' : 'conflict',
        serverContent,
        serverEtag,
    };
}

/**
 * Keep the local draft in step with the editor. No-ops while an offer stands.
 * @param {string} text
 */
export function recordDraft(text) {
    if (!current || pendingOffer) {
        return;
    }

    void recovery.writeRecord(current.project.id, current.chapter.id, text, current.etag);
}

/**
 * Take the draft. Syncs the record to what is actually on screen BEFORE the
 * writers resume — the suspension is the one thing that can leave the record
 * behind the editor, and settleAfterSave() reads a differing record as ahead.
 *
 * @param {string} editorText what the editor holds right now
 * @returns {Promise<boolean>} whether the record invariant is intact
 */
export async function acceptOffer(editorText) {
    const offer = getPendingOffer();

    if (!offer) {
        return true;
    }

    const ok = await recovery.syncRecord(
        current.project.id,
        offer.chapterId,
        editorText,
        offer.serverEtag,
    );

    pendingOffer = null;

    return ok;
}

/** Keep the saved version. Deleting the record restores the invariant too. */
export async function declineOffer() {
    const offer = getPendingOffer();

    if (!offer) {
        return;
    }

    const projectId = current.project.id;
    pendingOffer = null;

    await recovery.deleteRecord(projectId, offer.chapterId);
}

/**
 * Clear an `oversize` halt. Called on edit: shortening the text is the only
 * thing that can fix a 413, so the next keystroke is exactly when saving should
 * resume. A `conflict` halt is NOT cleared here — it is terminal until the
 * chapter is switched, reset, or reloaded.
 */
export function clearOversizeHalt() {
    if (halted?.reason === 'oversize') {
        halted = null;
    }
}

/**
 * @param {string} projectId
 * @param {string} chapterId
 * @param {number} generation
 * @param {string} text
 * @param {string} etag bare digest captured with the rest
 */
async function performSave(projectId, chapterId, generation, text, etag) {
    let result;

    try {
        result = await api.putChapter(projectId, chapterId, text, etag);
    } catch (error) {
        // Stale: the workspace moved on while this was in flight. Swallow it —
        // reporting a failure about a chapter the author already left is noise,
        // and the next read of that chapter gets the server's truth anyway.
        if (!isCurrentTarget(generation, chapterId)) {
            return null;
        }

        if (error?.kind === api.ApiErrorKind.CONFLICT) {
            halted = { chapterId, reason: 'conflict' };
        } else if (error?.status === 413) {
            halted = { chapterId, reason: 'oversize' };
        }

        throw error;
    }

    // Resolve the local copy before the guard below: the record belongs to the
    // chapter that was saved, whether or not the workspace has moved on.
    void recovery.settleAfterSave(projectId, chapterId, text, result.etag);

    if (!isCurrentTarget(generation, chapterId)) {
        return null;
    }

    // The bytes the server now holds, and the revision to compare against next
    // time. Storing the returned etag is not optional: without it the next save
    // compares against a revision the server has already moved past, and 412s
    // against our own write.
    current.content = text;
    current.etag = result.etag;

    return current;
}

/**
 * Save the open chapter, as a compare-and-swap.
 *
 * Single-flight per chapter: a call arriving while a PUT is running returns
 * THAT promise rather than starting a second one. It therefore does not save the
 * newer text — the caller's settle step is what re-arms for that, which is why
 * view.js re-checks dirtiness every time a save resolves.
 *
 * @param {string} text
 * @returns {Promise<object|null>} the workspace, or null if the result was stale
 */
export function saveChapter(text) {
    if (!current || getHalt() !== null) {
        return Promise.resolve(null);
    }

    const chapterId = current.chapter.id;
    const running = saveInFlight.get(chapterId);

    if (running) {
        return running;
    }

    const promise = performSave(
        current.project.id,
        chapterId,
        workspaceGeneration,
        text,
        current.etag,
    ).finally(() => {
        // Only retire our own entry: a later save for this chapter may already
        // have replaced it.
        if (saveInFlight.get(chapterId) === promise) {
            saveInFlight.delete(chapterId);
        }
    });

    saveInFlight.set(chapterId, promise);

    return promise;
}

/** @returns {object|null} the open workspace, without touching the network */
export function getWorkspace() {
    return current;
}

/**
 * Forget what is open. Called when the panel closes.
 *
 * pendingChapterId goes with it: it describes a gap in `current.project`, and
 * without `current` there is no gap to describe. Any chapter it referred to
 * still exists on the server and will simply be listed by the next resolve().
 *
 * ⚠️ Closing is an author action, so it takes a token like any other and wins
 * over anything already in flight. Without this, an add() still running at
 * close time would finish against the REOPENED workspace and yank the author
 * onto a chapter they never asked for. The old action's project refresh stays
 * harmless — it is the server's own listing — but its final open cannot land.
 */
export function resetWorkspace() {
    current = null;
    pendingChapterId = null;
    openToken += 1;
    pendingNavigation = null;

    // Anything already in flight belongs to the workspace being torn down.
    // saveInFlight is deliberately left alone — see its declaration.
    workspaceGeneration += 1;
    halted = null;
    pendingOffer = null;
    profileHalt = null;
    bibleHalt = null;
    notesHalt = null;
}

/* --- the Writing Profile (Phase 3 checkpoint 2) --------------------------- */

/** @returns {{data: object, etag: string}|null} */
export function getProfile() {
    return current?.profile ?? null;
}

/**
 * Why the profile has stopped saving for the open project, or null.
 * @returns {'conflict'|null}
 */
export function getProfileHalt() {
    if (!current || !profileHalt || profileHalt.projectId !== current.project.id) {
        return null;
    }
    return profileHalt.reason;
}

/**
 * Is a captured profile action still speaking for the project open now?
 *
 * A project-scoped twin of isCurrentTarget(), not a widened one: the profile
 * survives chapter switches, so a save started in chapter A must land after
 * the author has moved to chapter B of the same project.
 *
 * @param {number} generation
 * @param {string} projectId
 */
export function isCurrentProject(generation, projectId) {
    return current !== null
        && generation === workspaceGeneration
        && current.project.id === projectId;
}

async function settlePendingProfileSave() {
    if (!profileSaveInFlight) {
        return;
    }
    try {
        await profileSaveInFlight;
    } catch {
        // Deliberately ignored — the read that follows establishes the revision.
    }
}

async function performProfileSave(projectId, generation, data, etag) {
    let result;

    try {
        result = await api.putProfile(projectId, data, etag);
    } catch (error) {
        if (!isCurrentProject(generation, projectId)) {
            return null;
        }
        if (error?.kind === api.ApiErrorKind.CONFLICT) {
            profileHalt = { projectId, reason: 'conflict' };
        }
        throw error;
    }

    if (!isCurrentProject(generation, projectId)) {
        return null;
    }

    // The server's own copy — unknown keys it preserved included — and the
    // revision to compare against next time.
    current.profile = { data: result.profile, etag: result.etag };

    return current.profile;
}

/**
 * Save the profile, as a compare-and-swap. Single-flight: a second call while
 * one runs gets the RUNNING promise, which does not carry the newer data —
 * the view re-checks dirtiness when it resolves, as it does for chapters.
 *
 * @param {object} data the whole profile object, unknown keys included
 * @returns {Promise<{data: object, etag: string}|null>} null when halted or stale
 */
export function saveProfile(data) {
    if (!current || getProfileHalt() !== null) {
        return Promise.resolve(null);
    }

    if (profileSaveInFlight) {
        return profileSaveInFlight;
    }

    const promise = performProfileSave(current.project.id, workspaceGeneration, data, current.profile.etag)
        .finally(() => {
            if (profileSaveInFlight === promise) {
                profileSaveInFlight = null;
            }
        });

    profileSaveInFlight = promise;

    return promise;
}

/**
 * Re-read the profile from the server and clear a conflict halt. The only way
 * out of a conflict, and it REPLACES what is in memory — the view is expected
 * to have told the author so before calling this.
 *
 * @returns {Promise<{data: object, etag: string}|null>}
 */
export async function reloadProfile() {
    if (!current) {
        return null;
    }

    const projectId = current.project.id;
    const generation = workspaceGeneration;

    await settlePendingProfileSave();
    const loaded = await api.getProfile(projectId);

    if (!isCurrentProject(generation, projectId)) {
        return null;
    }

    current.profile = { data: loaded.profile, etag: loaded.etag };
    profileHalt = null;

    return current.profile;
}

/* --- per-chapter notes (Phase 3 checkpoint 3) ------------------------------ */

/** @returns {{content: string, etag: string}|null} */
export function getNotes() {
    return current?.notes ?? null;
}

/**
 * Why the open chapter's notes have stopped saving, or null.
 * @returns {'conflict'|'oversize'|null}
 */
export function getNotesHalt() {
    if (!notesHalt || !current || notesHalt.chapterId !== current.chapter.id) {
        return null;
    }
    return notesHalt.reason;
}

export function clearNotesOversizeHalt() {
    if (notesHalt?.reason === 'oversize') {
        notesHalt = null;
    }
}

async function settlePendingNotesSave(chapterId) {
    const running = notesSaveInFlight.get(chapterId);

    if (!running) {
        return;
    }

    try {
        await running;
    } catch {
        // Deliberately ignored — the read that follows establishes the revision.
    }
}

/**
 * performSave, minus the recovery settle: there is no local copy of notes to
 * reconcile, and calling recovery here would overwrite the CHAPTER's record.
 */
async function performNotesSave(projectId, chapterId, generation, text, etag) {
    let result;

    try {
        result = await api.putNotes(projectId, chapterId, text, etag);
    } catch (error) {
        if (!isCurrentTarget(generation, chapterId)) {
            return null;
        }

        if (error?.kind === api.ApiErrorKind.CONFLICT) {
            notesHalt = { chapterId, reason: 'conflict' };
        } else if (error?.status === 413) {
            notesHalt = { chapterId, reason: 'oversize' };
        }

        throw error;
    }

    if (!isCurrentTarget(generation, chapterId)) {
        return null;
    }

    current.notes = { content: text, etag: result.etag };

    return current.notes;
}

/**
 * Save the open chapter's notes, as a compare-and-swap. Single-flight per
 * chapter, coalescing like saveChapter: a caller during a running PUT gets
 * that promise, which does not carry the newer text — the view re-checks
 * dirtiness when it resolves.
 *
 * @param {string} text
 * @returns {Promise<{content: string, etag: string}|null>}
 */
export function saveNotes(text) {
    if (!current || getNotesHalt() !== null) {
        return Promise.resolve(null);
    }

    const chapterId = current.chapter.id;
    const running = notesSaveInFlight.get(chapterId);

    if (running) {
        return running;
    }

    const promise = performNotesSave(current.project.id, chapterId, workspaceGeneration, text, current.notes.etag)
        .finally(() => {
            if (notesSaveInFlight.get(chapterId) === promise) {
                notesSaveInFlight.delete(chapterId);
            }
        });

    notesSaveInFlight.set(chapterId, promise);

    return promise;
}

/* --- the Story Bible (Phase 4 checkpoint 3) -------------------------------- */

/**
 * Read the Bible for an opening workspace.
 *
 * ⚠️ Unlike the profile, a failed read does NOT abort the open. A corrupt
 * bible.json must not lock an author out of their manuscript. The region reports
 * it, saving is refused, and nothing treats it as an empty Bible: `data` stays
 * null, so there is no form to save over the file.
 *
 * @param {string} projectId
 * @returns {Promise<{data: object|null, etag: string|null, readError?: string}>}
 */
async function readBibleForOpen(projectId) {
    try {
        const loaded = await api.getBible(projectId);
        return { data: loaded.bible, etag: loaded.etag };
    } catch (error) {
        return { data: null, etag: null, readError: error?.message ?? 'unknown error' };
    }
}

/** @returns {{data: object|null, etag: string|null, readError?: string}|null} */
export function getBible() {
    return current?.bible ?? null;
}

/**
 * Why the Bible has stopped saving for the open project, or null.
 * @returns {'conflict'|'rejected'|'corrupt'|'unreadable'|null}
 */
export function getBibleHalt() {
    if (!current) {
        return null;
    }
    if (current.bible?.data === null) {
        return 'unreadable';
    }
    return bibleHalt && bibleHalt.projectId === current.project.id ? bibleHalt.reason : null;
}

/** An edit is the only thing that can fix a refused save, so it clears that halt. */
export function clearBibleRejection() {
    if (bibleHalt?.reason === 'rejected') {
        bibleHalt = null;
    }
}

async function settlePendingBibleSave() {
    for (const running of [bibleSaveInFlight, bibleCloseDrain]) {
        try {
            await running;
        } catch {
            // Deliberately ignored — the read that follows establishes the revision.
        }
    }
}

async function performBibleSave(projectId, generation, bible, etag) {
    let result;

    try {
        result = await api.putBible(projectId, bible, etag);
    } catch (error) {
        if (isCurrentProject(generation, projectId)) {
            if (error?.kind === api.ApiErrorKind.CONFLICT) {
                bibleHalt = { projectId, reason: 'conflict' };
            } else if (error?.code === 'corrupt bible' || error?.code === 'unsupported bible schema') {
                bibleHalt = { projectId, reason: 'corrupt' };
            } else if (error?.status === 400 || error?.status === 413) {
                // Retrying the same bytes cannot help, and the saver would retry
                // every debounce.
                bibleHalt = { projectId, reason: 'rejected' };
            }
        }
        throw error;
    }

    // ⚠️ The answer is returned even if the panel closed while this ran. A close
    // must still learn the ids and the new revision, or its follow-up save would
    // re-create new entries as duplicates and answer its own write with a 412.
    if (isCurrentProject(generation, projectId)) {
        current.bible = { data: result.bible, etag: result.etag };
    }

    return { data: result.bible, etag: result.etag };
}

/**
 * Save the Bible, as a compare-and-swap. Single-flight: a second call while one
 * runs gets the RUNNING promise. bible-view.js takes its snapshot only for the
 * request it really sends.
 *
 * @param {object} bible the document to send
 * @returns {Promise<{data: object, etag: string}|null>} null when halted or stale
 */
export function saveBible(bible) {
    if (!current || getBibleHalt() !== null) {
        return Promise.resolve(null);
    }

    if (bibleSaveInFlight) {
        return bibleSaveInFlight;
    }

    const promise = performBibleSave(current.project.id, workspaceGeneration, bible, current.bible.etag)
        .finally(() => {
            if (bibleSaveInFlight === promise) {
                bibleSaveInFlight = null;
            }
        });

    bibleSaveInFlight = promise;

    return promise;
}

/**
 * Re-read the Bible and clear a conflict, a refusal, or a corrupt or unreadable
 * state. Only a successful read does: a failure throws and leaves the halt in
 * force. It REPLACES what is in memory; the region has told the author so.
 *
 * @returns {Promise<{data: object, etag: string}|null>}
 */
export async function reloadBible() {
    if (!current) {
        return null;
    }

    const projectId = current.project.id;
    const generation = workspaceGeneration;

    await settlePendingBibleSave();
    const loaded = await api.getBible(projectId);

    if (!isCurrentProject(generation, projectId)) {
        return null;
    }

    current.bible = { data: loaded.bible, etag: loaded.etag };
    bibleHalt = null;

    return current.bible;
}

/**
 * Send one save on behalf of a panel that has already closed. `current` may be
 * gone by the time this runs, so it neither reads nor writes it: the caller holds
 * the revision.
 *
 * @param {string} projectId
 * @param {object} bible
 * @param {string} etag
 * @returns {Promise<{bible: object, etag: string}>}
 */
export function putBibleAfterClose(projectId, bible, etag) {
    return api.putBible(projectId, bible, etag);
}

/**
 * Register a close's save sequence, so a reopen waits for it.
 *
 * @param {Promise<void>} sequence
 */
export function trackBibleCloseDrain(sequence) {
    const tracked = sequence.finally(() => {
        if (bibleCloseDrain === tracked) {
            bibleCloseDrain = null;
        }
    });

    bibleCloseDrain = tracked;
}

/** @param {string} message why the last close could not save everything */
export function noteBibleCloseFailure(message) {
    bibleCloseFailure = message;
}

/** @returns {string|null} the failure to report on this open, once */
export function takeBibleCloseFailure() {
    const message = bibleCloseFailure;
    bibleCloseFailure = null;
    return message;
}
