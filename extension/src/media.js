// Character Manager: gallery image and sprite counts per character.
//
// Marinara has no bulk endpoint for these, so each character costs two requests:
//   GET /api/characters/:id/gallery   character_images rows; Marinara's gallery shows one
//                                     image per version stack (variantGroupId || id)
//   GET /api/sprites/:id              [{ expression, filename, url, … }]; an expression
//                                     starting "full_" is a full-body sprite (an empty
//                                     list when the character has no sprite folder)
// Both share Marinara's 600 requests/minute limit with everything else, so
// requests are paced (about 4 a second) and wait while a delete run is going
// or the tab is hidden. Counts are kept in this browser's IndexedDB
// (marinara.storage holds only 1 MB), keyed by character id.
//
// Gallery and sprite changes don't change catalogGeneration, so freshness is
// guessed: a card on screen is counted again when it was edited since it was
// counted, or after a week; the card in the details pane after a minute.
//
// Order of work: the details pane card, then cards on screen (the latest
// first), then a background pass over the list the manager hands in.

const CLMMedia = (() => {
  "use strict";

  const DB_NAME = "clm-media";
  const DB_VERSION = 1;
  const STORE = "counts";
  const REQUESTS_PER_SECOND = 4;
  const PARALLEL = 2;
  const STALE_MS = 7 * 24 * 3600 * 1000;
  const DETAIL_STALE_MS = 60 * 1000;
  const VISIBLE_QUEUE = 200;
  const EMIT_DELAY = 300;
  const WRITE_DELAY = 2000;

  const counts = new Map(); // id -> { id, gallery, expressions, fullBody, at, cardUpdated }
  const failed = new Set(); // ids that failed this session: the background pass skips them
  const urgent = []; // details pane ids, first in first out
  const visible = []; // on-screen ids, last in first out
  const inFlight = new Set();
  const listeners = new Set();
  const pendingWrites = new Map(); // id -> entry, or null to delete
  const sleep = (ms) => new Promise((resolve) => marinara.setTimeout(resolve, ms));

  let loading = null;
  let running = false;
  let workers = 0;
  let nextStartAt = 0;
  let pausedUntil = 0;
  let order = null; // ids for the background pass, or null when it is off
  let cursor = 0;
  let updatedOf = () => 0; // id -> card's updated time (ms), set by the manager
  let exists = () => true; // id -> still in the library (deleted cards are skipped), set by the manager
  let emitTimer = 0;
  let changed = new Set(); // ids whose counts changed since the last emit; null = maybe all
  let writeTimer = 0;
  let dbBroken = false; // IndexedDB refused once: keep counts in memory only

  // ── IndexedDB ──

  let opening = null;
  function openDb() {
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" });
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          opening = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        opening = null;
        reject(req.error);
      };
    });
    return opening;
  }

  async function withStore(mode, fn) {
    const db = await openDb();
    const tx = db.transaction(STORE, mode);
    const result = fn(tx.objectStore(STORE));
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return result;
  }

  function flushWrites() {
    marinara.clearTimeout(writeTimer);
    writeTimer = 0;
    if (!pendingWrites.size || dbBroken) return pendingWrites.clear();
    const batch = [...pendingWrites.entries()];
    pendingWrites.clear();
    withStore("readwrite", (store) => {
      for (const [id, entry] of batch) entry ? store.put(entry) : store.delete(id);
    }).catch((error) => {
      dbBroken = true;
      marinara.log.warn("Could not save image counts; they will be counted again next time", error);
    });
  }

  function queueWrite(id, entry) {
    pendingWrites.set(id, entry);
    if (!writeTimer) writeTimer = marinara.setTimeout(flushWrites, WRITE_DELAY);
  }

  /** Read the saved counts once (later calls share it). Works without IndexedDB, just forgets. */
  function load() {
    loading ??= withStore("readonly", (store) => {
      const req = store.getAll();
      return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    })
      .then(async (rowsPromise) => {
        for (const row of (await rowsPromise) ?? []) {
          if (row && typeof row.id === "string" && !counts.has(row.id)) counts.set(row.id, row);
        }
        changed = null;
        emit();
      })
      .catch((error) => marinara.log.warn("Could not read saved image counts", error));
    return loading;
  }

  // ── Listeners ──

  function emit() {
    marinara.clearTimeout(emitTimer);
    emitTimer = 0;
    const ids = changed;
    changed = new Set();
    for (const listener of listeners) {
      try {
        listener(ids);
      } catch (error) {
        marinara.log.error("Image count listener failed", error);
      }
    }
  }

  const scheduleEmit = (id) => {
    if (changed && id !== undefined) changed.add(id);
    else changed = null;
    if (!emitTimer) emitTimer = marinara.setTimeout(emit, EMIT_DELAY);
  };

  // ── Fetching ──

  const rowsOf = (body, key) => (Array.isArray(body) ? body : Array.isArray(body?.[key]) ? body[key] : []);

  async function fetchOne(id) {
    const path = encodeURIComponent(id);
    let gallery;
    let sprites;
    try {
      [gallery, sprites] = await Promise.all([
        CLMData.request(`/api/characters/${path}/gallery`),
        CLMData.request(`/api/sprites/${path}`),
      ]);
    } catch (error) {
      if (error.status === 404) {
        // The character is gone.
        if (counts.delete(id)) queueWrite(id, null);
        scheduleEmit(id);
        return;
      }
      throw error;
    }
    const stacks = new Set(rowsOf(gallery, "images").map((row) => row?.variantGroupId || row?.id));
    stacks.delete(undefined);
    const spriteRows = rowsOf(sprites, "sprites");
    const fullBody = spriteRows.filter((s) => String(s?.expression ?? "").startsWith("full_")).length;
    const entry = {
      id,
      gallery: stacks.size,
      expressions: spriteRows.length - fullBody,
      fullBody,
      at: Date.now(),
      cardUpdated: updatedOf(id) || 0,
    };
    const old = counts.get(id);
    counts.set(id, entry);
    queueWrite(id, entry);
    failed.delete(id);
    if (!old || old.gallery !== entry.gallery || old.expressions !== entry.expressions || old.fullBody !== entry.fullBody) scheduleEmit(id);
  }

  /** Wait for a request slot: paced, after any 429 pause, not while deleting or hidden. */
  async function waitTurn() {
    for (;;) {
      if (!running) return false;
      if (CLMData.deleting || document.hidden) {
        await sleep(1000);
        continue;
      }
      const now = Date.now();
      const wait = Math.max(nextStartAt, pausedUntil) - now;
      if (wait <= 0) {
        // Two requests per card.
        nextStartAt = now + (2 * 1000) / REQUESTS_PER_SECOND;
        return true;
      }
      await sleep(Math.min(wait, 1000));
    }
  }

  function nextId() {
    while (urgent.length) {
      const id = urgent.shift();
      if (!inFlight.has(id) && exists(id)) return id;
    }
    while (visible.length) {
      const id = visible.pop();
      if (!inFlight.has(id) && exists(id)) return id;
    }
    while (order && cursor < order.length) {
      const id = order[cursor++];
      if (!counts.has(id) && !failed.has(id) && !inFlight.has(id) && exists(id)) return id;
    }
    return null;
  }

  const hasWork = () => urgent.length > 0 || visible.length > 0 || (order !== null && cursor < order.length);

  async function worker() {
    workers += 1;
    try {
      // Saved counts first, so nothing is asked for again.
      await load();
      while (running && hasWork()) {
        if (!(await waitTurn())) break;
        const id = nextId();
        if (!id) break;
        inFlight.add(id);
        try {
          await fetchOne(id);
        } catch (error) {
          if (error.status === 429) {
            const seconds = Math.min(Math.max(error.retryAfter ?? 5, 1), 90);
            pausedUntil = Math.max(pausedUntil, Date.now() + seconds * 1000);
            visible.push(id); // try it again after the pause
          } else {
            failed.add(id);
            marinara.log.debug(`Could not count images for ${id}`, error);
          }
        } finally {
          inFlight.delete(id);
        }
      }
    } finally {
      workers -= 1;
    }
  }

  function pump() {
    while (running && workers < PARALLEL && hasWork()) void worker();
  }

  // ── API ──

  /**
   * Ask for a character's counts. "visible": when missing, or stale (the card was
   * edited since, or a week old). "detail": also when over a minute old, first in line.
   */
  function want(id, priority = "visible") {
    const entry = counts.get(id);
    if (inFlight.has(id)) return;
    if (priority === "detail") {
      if (entry && Date.now() - entry.at < DETAIL_STALE_MS) return;
      if (!urgent.includes(id)) urgent.push(id);
    } else {
      if (entry && Date.now() - entry.at < STALE_MS && !(updatedOf(id) > (entry.cardUpdated ?? 0))) return;
      if (!entry && failed.has(id)) return;
      const at = visible.indexOf(id);
      if (at === visible.length - 1 && at >= 0) return;
      if (at >= 0) visible.splice(at, 1);
      visible.push(id);
      if (visible.length > VISIBLE_QUEUE) visible.shift();
    }
    pump();
  }

  /** Background pass over these ids, in this order (only ones never counted); null stops it. */
  function setOrder(ids) {
    order = ids ? [...ids] : null;
    cursor = 0;
    pump();
  }

  function start({ updated, has } = {}) {
    if (typeof updated === "function") updatedOf = updated;
    if (typeof has === "function") exists = has;
    running = true;
    pump();
  }

  /** Stop starting requests (ones in flight finish) and save what is pending. */
  function stop() {
    running = false;
    urgent.length = 0;
    visible.length = 0;
    flushWrites();
  }

  /** Forget every count and count again. */
  async function clear() {
    counts.clear();
    failed.clear();
    pendingWrites.clear();
    cursor = 0;
    try {
      await withStore("readwrite", (store) => store.clear());
    } catch (error) {
      marinara.log.warn("Could not clear saved image counts", error);
    }
    changed = null;
    emit();
    pump();
  }

  /** Drop counts for characters no longer in the library. */
  function prune(liveIds) {
    let dropped = 0;
    for (const id of counts.keys()) {
      if (!liveIds.has(id)) {
        counts.delete(id);
        queueWrite(id, null);
        changed?.add(id);
        dropped += 1;
      }
    }
    if (dropped && !emitTimer) emitTimer = marinara.setTimeout(emit, EMIT_DELAY);
  }

  return Object.freeze({
    load,
    want,
    setOrder,
    start,
    stop,
    clear,
    prune,
    /** id -> { gallery, expressions, fullBody, at }. Live map: read, don't change. */
    counts: () => counts,
    get busy() {
      return running && (workers > 0 || hasWork());
    },
    /** Has the background pass reached the end of its list? */
    get done() {
      return !order || cursor >= order.length;
    },
    /** listener(changedIds: Set | null), null meaning any count may have changed. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
})();
