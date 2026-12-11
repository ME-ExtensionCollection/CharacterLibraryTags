// Character Manager: data layer. Loads the catalog summary, answers full-text
// searches through Marinara's own catalog search, reads single characters and
// writes tag / favorite changes. Shared by the tag filter panel and the manager.
//
// Routes (packages/server/src/routes/characters.routes.ts):
//   GET  /api/characters/catalog?view=summary          every character, metadata only
//   GET  /api/characters/catalog?view=summary&search=x  same, matched on all card text
//   GET  /api/characters/catalog?limit=1                cheap catalogGeneration check
//   GET  /api/characters/:id                            full row, `data` is a JSON string
//   POST /api/characters/bulk-tags                      { ids, add, remove, rename }
//   PATCH /api/characters/:id                           { data: { extensions: { fav } } }
//                                                       (extensions are merged server side)
//   GET  /api/characters/groups/list                    folders; characterIds is a JSON string
//   GET  /api/characters/groups/:id                     one folder (read before changing it)
//   POST /api/characters/groups                         { name, characterIds }
//   PATCH /api/characters/groups/:id                    { characterIds } replaces the member list
//   DELETE /api/characters/:id                          permanent: no trash, no undo (204)
//   (gallery and sprite counts: see media.js)

const CLMData = (() => {
  "use strict";

  const WRITE_HEADERS = { "Content-Type": "application/json", "x-marinara-csrf": "1" };
  const FULL_TEXT_CACHE = 30;
  const BULK_CHUNK = 5000;

  let items = [];
  let folders = []; // [{ id, name, description, avatarPath, parentId, characterIds: string[] }]
  let generation = null;
  let loaded = false;
  let loading = null;
  const listeners = new Set();
  const writeHooks = new Set(); // run after the manager changed characters
  const fullText = new Map(); // `${generation}\n${term}` -> Promise<Set<id>>
  const deletedIds = new Set(); // deleted through the manager this session
  let deleteRuns = 0; // delete runs in progress (CLMMedia holds its requests back meanwhile)

  async function request(path, init) {
    const response = await marinara.fetch(path, init);
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) {
      const message = body && typeof body.error === "string" ? body.error : `HTTP ${response.status}`;
      const error = new Error(`${init?.method ?? "GET"} ${path.split("?")[0]} failed: ${message}`);
      error.status = response.status;
      const retryAfter = Number(body?.retryAfter ?? response.headers?.get?.("Retry-After"));
      if (Number.isFinite(retryAfter) && retryAfter >= 0) error.retryAfter = retryAfter;
      throw error;
    }
    return body;
  }

  function afterWrite() {
    for (const hook of writeHooks) {
      try {
        hook();
      } catch (error) {
        marinara.log.debug("Character write hook failed", error);
      }
    }
  }

  function emit() {
    for (const listener of listeners) {
      try {
        listener({ items, generation });
      } catch (error) {
        marinara.log.error("Character catalog listener failed", error);
      }
    }
  }

  /** Load (or reload) every character's summary. Concurrent calls share one request. */
  function load({ force = false } = {}) {
    if (loading) return loading;
    if (loaded && !force) return Promise.resolve({ items, generation });
    loading = (async () => {
      try {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const page = await request("/api/characters/catalog?view=summary");
          if (!Array.isArray(page?.items)) throw new Error("Unexpected catalog response");
          let all = page.items;
          let changed = false;
          if (page.hasMore) {
            // An Engine without view=summary pages; read the rest the slow way.
            all = [...page.items];
            let more = true;
            while (more) {
              const next = await request(`/api/characters/catalog?limit=100&offset=${all.length}`);
              if (next.catalogGeneration !== page.catalogGeneration) {
                changed = true;
                break;
              }
              all.push(...next.items);
              more = next.hasMore && next.items.length > 0;
            }
          }
          if (changed) continue;
          items = all;
          generation = page.catalogGeneration;
          loaded = true;
          emit();
          return { items, generation };
        }
        throw new Error("Character catalog changed repeatedly while loading.");
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  /** Reload when the library changed since the last load. Returns true when it reloaded. */
  async function revalidate() {
    if (!loaded) {
      await load();
      return true;
    }
    const page = await request("/api/characters/catalog?limit=1");
    if (page?.catalogGeneration === generation) return false;
    await load({ force: true });
    return true;
  }

  /** Ids of characters whose text (description, first message, notes, …) contains `term`. */
  function searchFullText(term) {
    const key = `${generation}\n${term}`;
    let hit = fullText.get(key);
    if (!hit) {
      hit = request(`/api/characters/catalog?view=summary&search=${encodeURIComponent(term)}`).then(
        (page) => new Set(page.items.map((item) => item.id)),
      );
      hit.catch(() => fullText.delete(key));
      fullText.set(key, hit);
      while (fullText.size > FULL_TEXT_CACHE) fullText.delete(fullText.keys().next().value);
    }
    return hit;
  }

  /** Intersect full-text matches for each term (the server matches one phrase per request). */
  async function searchAllTerms(terms) {
    let result = null;
    for (const set of await Promise.all(terms.map(searchFullText))) {
      if (!result) result = new Set(set);
      else for (const id of result) if (!set.has(id)) result.delete(id);
    }
    return result ?? new Set();
  }

  /** Full character: { id, data (parsed object), avatarPath, createdAt, updatedAt, … }. */
  async function getCharacter(id) {
    const row = await request(`/api/characters/${encodeURIComponent(id)}`);
    let data = row?.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        data = {};
      }
    }
    return { ...row, data: data && typeof data === "object" ? data : {} };
  }

  function patchLocal(id, patch) {
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return;
    items = items.slice();
    items[index] = { ...items[index], ...patch };
  }

  /**
   * Add / remove tags on many characters through Marinara's bulk tag endpoint.
   * Updates the local copy so the UI does not need a full reload.
   */
  async function editTags(ids, { add = [], remove = [] }) {
    const result = { updatedIds: [], unchangedIds: [], failedIds: [] };
    for (let i = 0; i < ids.length; i += BULK_CHUNK) {
      const chunk = ids.slice(i, i + BULK_CHUNK);
      const part = await request("/api/characters/bulk-tags", {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify({ ids: chunk, add, remove, rename: [] }),
      });
      result.updatedIds.push(...(part.updatedIds ?? []));
      result.unchangedIds.push(...(part.unchangedIds ?? []));
      result.failedIds.push(...(part.failedIds ?? []));
    }
    // Mirror the server's edit locally (case-insensitive, trimmed, like foldTag).
    const fold = (tag) => tag.trim().toLowerCase();
    const removeSet = new Set(remove.map(fold));
    const updated = new Set(result.updatedIds);
    items = items.map((item) => {
      if (!updated.has(item.id)) return item;
      const tags = (item.tags ?? []).filter((tag) => !removeSet.has(fold(tag)));
      for (const tag of add) if (!tags.some((t) => fold(t) === fold(tag))) tags.push(tag.trim());
      return { ...item, tags, updatedAt: new Date().toISOString() };
    });
    if (updated.size) {
      await syncGeneration();
      afterWrite();
    }
    emit();
    return result;
  }

  // ── Folders (Marinara's character groups) ──

  function parseFolder(row) {
    let ids = row?.characterIds;
    if (typeof ids === "string") {
      try {
        ids = JSON.parse(ids);
      } catch {
        ids = [];
      }
    }
    return {
      id: row.id,
      name: typeof row.name === "string" && row.name.trim() ? row.name : "Untitled folder",
      description: typeof row.description === "string" ? row.description : "",
      avatarPath: row.avatarPath ?? null,
      parentId: typeof row.parentId === "string" && row.parentId ? row.parentId : null,
      characterIds: Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === "string"))] : [],
    };
  }

  /** Folder writes do not change catalogGeneration, so folders reload on every open. */
  async function loadFolders() {
    const rows = await request("/api/characters/groups/list");
    folders = Array.isArray(rows) ? rows.filter((row) => row && typeof row.id === "string").map(parseFolder) : [];
    emit();
    return folders;
  }

  /**
   * Add or remove characters in one folder. Reads the folder first, because
   * PATCH replaces the whole member list.
   */
  async function editFolder(folderId, { add = [], remove = [] }) {
    const current = parseFolder(await request(`/api/characters/groups/${encodeURIComponent(folderId)}`));
    const removeSet = new Set(remove);
    const next = current.characterIds.filter((id) => !removeSet.has(id));
    for (const id of add) if (!next.includes(id)) next.push(id);
    const changed = next.length !== current.characterIds.length || next.some((id, i) => id !== current.characterIds[i]);
    if (changed) {
      const row = await request(`/api/characters/groups/${encodeURIComponent(folderId)}`, {
        method: "PATCH",
        headers: WRITE_HEADERS,
        body: JSON.stringify({ characterIds: next }),
      });
      replaceFolder(row ? parseFolder(row) : { ...current, characterIds: next });
      afterWrite();
      emit();
    }
    return { before: current.characterIds, after: next, changed };
  }

  async function createFolder(name, characterIds = []) {
    const row = await request("/api/characters/groups", {
      method: "POST",
      headers: WRITE_HEADERS,
      body: JSON.stringify({ name, description: "", characterIds: [...new Set(characterIds)] }),
    });
    const folder = parseFolder(row);
    folders = [...folders.filter((f) => f.id !== folder.id), folder];
    afterWrite();
    emit();
    return folder;
  }

  function replaceFolder(folder) {
    folders = folders.some((f) => f.id === folder.id) ? folders.map((f) => (f.id === folder.id ? folder : f)) : [...folders, folder];
  }

  async function setFavorite(id, favorite) {
    await request(`/api/characters/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: WRITE_HEADERS,
      body: JSON.stringify({ data: { extensions: { fav: favorite } }, skipVersionSnapshot: true }),
    });
    patchLocal(id, { favorite });
    await syncGeneration();
    afterWrite();
    emit();
  }

  /**
   * Set the favorite flag on many characters. Marinara has no bulk endpoint,
   * so this is one PATCH per character, one at a time and paced (like deletes)
   * so Marinara's shared request limit has room for everything else. A "too
   * many requests" answer waits the time the server asks, then retries.
   * `onProgress(done, total)` runs after each one. Returns `{ updatedIds, failed }`.
   */
  async function setFavorites(ids, favorite, { onProgress = () => {} } = {}) {
    const result = { updatedIds: [], failed: [] };
    const gap = 1000 / FAVORITE_PER_SECOND;
    let emitTimer = 0;
    let nextStartAt = 0;
    for (const id of ids) {
      try {
        for (let attempt = 0; ; attempt += 1) {
          const wait = nextStartAt - Date.now();
          if (wait > 0) await sleep(wait);
          nextStartAt = Date.now() + gap;
          try {
            await request(`/api/characters/${encodeURIComponent(id)}`, {
              method: "PATCH",
              headers: WRITE_HEADERS,
              body: JSON.stringify({ data: { extensions: { fav: favorite } }, skipVersionSnapshot: true }),
            });
            break;
          } catch (error) {
            if (error.status !== 429 || attempt >= 5) throw error;
            nextStartAt = Date.now() + Math.min(Math.max(error.retryAfter ?? 5, 1), 90) * 1000;
          }
        }
        result.updatedIds.push(id);
        patchLocal(id, { favorite });
        if (!emitTimer) emitTimer = marinara.setTimeout(() => ((emitTimer = 0), emit()), 1000);
      } catch (error) {
        result.failed.push({ id, error });
      }
      onProgress(result.updatedIds.length + result.failed.length, ids.length);
    }
    if (emitTimer) marinara.clearTimeout(emitTimer);
    if (result.updatedIds.length) {
      await syncGeneration();
      afterWrite();
    }
    emit();
    return result;
  }

  /** Marinara refuses to delete its built-in guide character. */
  const PROTECTED_IDS = new Set(["__professor_mari__"]);

  // Deletes run two at a time. Marinara does the database part of each one
  // under a global lock (it scans every chat, folder and lorebook link), so
  // more in flight only overlaps the round trips and file cleanup, and extra
  // requests just wait in line on a busy server (where a long wait can end in
  // a dropped connection). The pace cap keeps well under Marinara's shared
  // limit of 600 API requests a minute, so its own UI and other extensions
  // keep working during a big delete.
  const DELETE_PARALLEL = 2;
  const TRANSIENT_RETRIES = [1000, 3000, 8000];
  const DELETE_PER_SECOND = 5;
  const FAVORITE_PER_SECOND = 5;
  const sleep = (ms) => new Promise((resolve) => marinara.setTimeout(resolve, ms));

  /**
   * Permanently delete characters. Returns `{ add, done }`: `add(ids)` queues
   * more while the run is going (false once it has finished, so start a new
   * one), and `done` resolves with `{ deletedIds, failed, skippedIds }`.
   * `onProgress(done, total)` runs after each one; `shouldStop()` returning
   * true stops starting new ones. A "too many requests" answer pauses every
   * worker for the time the server asks, then retries. A dropped connection or
   * a server error (5xx) is retried a few times; if the first try did delete
   * the card, the retry's 404 counts as done. Deleted cards leave the cached
   * library as they go (listeners hear about it about once a second).
   */
  function startDelete(ids, { onProgress = () => {}, shouldStop = () => false, onWait = () => {}, onRetry = () => {} } = {}) {
    const result = { deletedIds: [], failed: [], skippedIds: [] };
    const todo = [];
    const queued = new Set();
    let next = 0;
    let nextStartAt = 0; // pacing: earliest time the next request may start
    let pausedUntil = 0; // set by a 429
    let workers = 0;
    let finished = false;
    let finish;
    const done = new Promise((resolve) => (finish = resolve));
    const gap = 1000 / DELETE_PER_SECOND;
    deleteRuns += 1;

    // Deleted cards leave the cache at once (so nothing asks the server for
    // them again); listeners hear about it at most once a second.
    let emitTimer = 0;
    const dropLocal = (id) => {
      deletedIds.add(id);
      items = items.filter((item) => item.id !== id);
      folders = folders.map((f) => (f.characterIds.includes(id) ? { ...f, characterIds: f.characterIds.filter((x) => x !== id) } : f));
      if (!emitTimer) emitTimer = marinara.setTimeout(() => ((emitTimer = 0), emit()), 1000);
    };

    const deleteOne = async (id) => {
      let transient = 0;
      for (let attempt = 0; ; attempt += 1) {
        const now = Date.now();
        const wait = Math.max(nextStartAt, pausedUntil) - now;
        nextStartAt = Math.max(now, nextStartAt, pausedUntil) + gap;
        if (wait > 0) await sleep(wait);
        try {
          await request(`/api/characters/${encodeURIComponent(id)}`, { method: "DELETE", headers: { "x-marinara-csrf": "1" } });
          return;
        } catch (error) {
          // Already gone (deleted elsewhere): nothing left to do.
          if (error.status === 404) return;
          const isTransient = error.status === undefined || error.status >= 500;
          if (isTransient && transient < TRANSIENT_RETRIES.length && !shouldStop()) {
            onRetry(id, error);
            await sleep(TRANSIENT_RETRIES[transient++]);
            continue;
          }
          if (error.status !== 429 || attempt >= 5) throw error;
          const seconds = Math.min(Math.max(error.retryAfter ?? 5, 1), 90);
          pausedUntil = Math.max(pausedUntil, Date.now() + seconds * 1000);
          onWait(seconds);
        }
      }
    };
    const worker = async () => {
      workers += 1;
      try {
        while (next < todo.length && !shouldStop()) {
          const id = todo[next++];
          try {
            await deleteOne(id);
            result.deletedIds.push(id);
            dropLocal(id);
          } catch (error) {
            result.failed.push({ id, error });
          }
          onProgress(result.deletedIds.length + result.failed.length, todo.length);
        }
      } finally {
        workers -= 1;
      }
      if (workers === 0 && !finished) await wrapUp();
    };
    const wrapUp = async () => {
      finished = true;
      deleteRuns -= 1;
      if (emitTimer) marinara.clearTimeout(emitTimer);
      emitTimer = 0;
      if (result.deletedIds.length) {
        await syncGeneration();
        afterWrite();
        emit();
      }
      finish(result);
    };
    const add = (more) => {
      if (finished) return false;
      for (const id of more) {
        if (queued.has(id)) continue;
        queued.add(id);
        if (PROTECTED_IDS.has(id)) result.skippedIds.push(id);
        else todo.push(id);
      }
      // A new worker claims its first id synchronously, so `next` moves before the loop re-checks.
      while (workers < DELETE_PARALLEL && next < todo.length && !shouldStop()) void worker();
      return true;
    };
    add(ids);
    if (workers === 0) void wrapUp();
    return { add, done, get total() { return todo.length; } };
  }

  const deleteCharacters = (ids, options) => startDelete(ids, options).done;

  /** After our own write, adopt the new generation so revalidate() does not reload everything. */
  async function syncGeneration() {
    try {
      const page = await request("/api/characters/catalog?limit=1");
      generation = page.catalogGeneration;
    } catch {
      generation = null;
    }
  }

  // ── Char Triage (optional, window.marinaraCharTriage) ──

  /** The Char Triage API when it is running and has what the manager uses, else null. */
  function charTriage() {
    const api = window.marinaraCharTriage;
    if (!api || typeof api.scores !== "function" || typeof api.beforeDelete !== "function" || typeof api.recordKeep !== "function") return null;
    return api;
  }

  // ── Tag Merger (optional, read-only API on window.marinaraTagMerger) ──

  function tagMerger() {
    const api = window.marinaraTagMerger;
    if (!api || typeof api.mapTags !== "function") return { available: false, reason: "Tag Merger is not running." };
    if (typeof api.canonicalTags !== "function") {
      return { available: false, reason: "Update Tag Merger to use its canonical tags here." };
    }
    return { available: true, api };
  }

  /**
   * For "fold variants": raw tag key -> effective labels (canonical + implications,
   * or the tag itself when Tag Merger does not know it).
   */
  async function tagExpansion(normalizeTag) {
    const { available, api } = tagMerger();
    if (!available) return null;
    const labels = new Map();
    for (const item of items) for (const tag of item.tags ?? []) {
      const key = normalizeTag(tag);
      if (key && !labels.has(key)) labels.set(key, tag);
    }
    const keys = [...labels.keys()];
    const inputs = keys.map((key) => [labels.get(key)]);
    const mapped =
      typeof api.mapTagsBatch === "function"
        ? await api.mapTagsBatch(inputs)
        : await Promise.all(inputs.map((tags) => api.mapTags(tags)));
    const expand = new Map();
    keys.forEach((key, i) => {
      // Keep the library's own spelling for tags no canonical claims
      // (mapTags would also tidy those, e.g. drop emoji).
      const { canonical = [] } = mapped[i] ?? {};
      expand.set(key, canonical.length ? canonical : [labels.get(key)]);
    });
    return expand;
  }

  async function canonicalKeys(normalizeTag) {
    const { available, api } = tagMerger();
    if (!available) return null;
    return new Set((await api.canonicalTags()).map(normalizeTag).filter(Boolean));
  }

  return Object.freeze({
    request,
    load,
    revalidate,
    searchAllTerms,
    getCharacter,
    loadFolders,
    editFolder,
    createFolder,
    editTags,
    setFavorite,
    setFavorites,
    deleteCharacters,
    startDelete,
    charTriage,
    isProtected: (id) => PROTECTED_IDS.has(id),
    wasDeleted: (id) => deletedIds.has(id),
    tagMerger,
    tagExpansion,
    canonicalKeys,
    onWrite(hook) {
      writeHooks.add(hook);
      return () => writeHooks.delete(hook);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get items() {
      return items;
    },
    get folders() {
      return folders;
    },
    get loaded() {
      return loaded;
    },
    get generation() {
      return generation;
    },
    /** True while a delete run is going (it has the request budget). */
    get deleting() {
      return deleteRuns > 0;
    },
  });
})();
