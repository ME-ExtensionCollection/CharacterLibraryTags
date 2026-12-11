// Character Manager: pure search, sort and tag logic. No DOM and no Marinara
// globals, so test/core.test.mjs can load this file on its own in a Node vm.
//
// Data comes from GET /api/characters/catalog?view=summary (every character,
// metadata only). Everything here works on an index built once per catalog
// generation, so each keystroke is one linear pass over precomputed fields.

const CLM = (() => {
  "use strict";

  /** Char Triage picture tags start with this; they never come from the card. */
  const IMAGE_PREFIX = "image:";
  const isImageTag = (key) => typeof key === "string" && key.startsWith(IMAGE_PREFIX);

  // Mirrors normalizeTextForMatch in packages/shared/src/utils/text-matching.ts.
  const normalizeTag = (value) =>
    typeof value === "string" ? value.normalize("NFKC").trim().toLocaleLowerCase().replace(/\s+/gu, " ") : "";

  const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

  const SCOPES = Object.freeze(["any", "name", "creator", "tags", "all"]);

  const SORTS = Object.freeze({
    "name-asc": "Name A-Z",
    "name-desc": "Name Z-A",
    "tags-desc": "Most tags",
    "tags-asc": "Least tags",
    "created-desc": "Newest",
    "created-asc": "Oldest",
    "updated-desc": "Recently updated",
    "updated-asc": "Least recently updated",
    "tokens-desc": "Most tokens",
    "tokens-asc": "Least tokens",
    "creator-asc": "Creator A-Z",
    favorites: "Favorites first",
    random: "Random",
    "dislike-desc": "Likely disliked first",
    "images-desc": "Most images",
    "images-asc": "Fewest images",
    "sprites-desc": "Most expressions",
  });

  /** Sorts that read gallery / sprite counts (CLMMedia). */
  const MEDIA_SORTS = Object.freeze(["images-desc", "images-asc", "sprites-desc"]);

  function emptyQuery() {
    return {
      text: "",
      scope: "any",
      mandatory: [], // tag keys, all required
      anyOf: [], // tag keys, at least one required
      excluded: [], // tag keys, none allowed
      favoritesOnly: false,
      untaggedOnly: false,
      kept: null, // Char Triage keeps: null = any, "only" = only kept cards, "hide" = hide kept cards
      scanned: null, // Char Triage scans: null = any, "current" = every question asked, "outdated" = some new, "never"
      tagCount: { min: null, max: null },
      tokens: { min: null, max: null },
      created: { from: null, to: null }, // ms timestamps
      images: { min: null, max: null }, // gallery image count (CLMMedia); uncounted cards never match a range
      sprites: null, // null = any, "yes" = has expressions or full-body sprites, "no" = none
      folder: null, // null = any, "none" = in no folder, "some" = in a folder, or a folder id
    };
  }

  const toMs = (value) => {
    const ms = Date.parse(value ?? "");
    return Number.isFinite(ms) ? ms : 0;
  };

  /**
   * Build the search index.
   * @param {Array<object>} items catalog summary entries
   * @param {{expand?: Map<string, string[]>}} [options]
   *   expand: raw tag key -> effective tag labels (Tag Merger "fold variants"):
   *   a card's effective tags are the union of its tags' expansions.
   * @param {Array<{id: string, name: string, parentId?: string|null, characterIds: string[]}>} [options.folders]
   *   Marinara's character folders (character groups); a character can be in several, and folders nest.
   */
  function buildIndex(items, options = {}) {
    const expand = options.expand ?? null;
    // Char Triage picture tags: id -> ["image:…"]. Matched like tags, never counted as the card's tags.
    const imageTags = options.imageTags ?? null;
    const imageUses = new Map(); // key -> cards
    const folders = Array.isArray(options.folders) ? options.folders : [];
    const folderOf = new Map(); // character id -> folder ids
    for (const folder of folders) {
      for (const id of folder.characterIds ?? []) {
        const list = folderOf.get(id);
        if (list) {
          if (!list.includes(folder.id)) list.push(folder.id);
        } else folderOf.set(id, [folder.id]);
      }
    }
    const folderById = new Map(folders.map((f) => [f.id, { ...f, nameKey: normalizeTag(f.name ?? "") }]));
    // Folders nest (Marinara's parentId). A missing parent puts a folder at the top; a loop is cut where it closes.
    const parentOf = (folder) => (folder.parentId && folderById.has(folder.parentId) ? folder.parentId : null);
    for (const folder of folderById.values()) {
      const ancestorIds = [];
      const seen = new Set([folder.id]);
      for (let id = parentOf(folder); id && !seen.has(id); id = parentOf(folderById.get(id))) {
        seen.add(id);
        ancestorIds.push(id);
      }
      folder.ancestorIds = ancestorIds;
      folder.depth = ancestorIds.length;
      folder.path = [...ancestorIds].reverse().map((id) => folderById.get(id).name).concat(folder.name).join(" / ");
    }
    // A card counts for its folders and the folders those sit inside, as in Marinara's sidebar.
    const folderTreeOf = (id) => {
      const tree = new Set();
      for (const folderId of folderOf.get(id) ?? []) {
        tree.add(folderId);
        for (const ancestor of folderById.get(folderId)?.ancestorIds ?? []) tree.add(ancestor);
      }
      return tree;
    };
    const labelUses = new Map(); // key -> Map(label -> uses)
    const cards = [];
    const byId = new Map();
    for (const item of items) {
      const keys = [];
      const seen = new Set();
      const rawTags = Array.isArray(item.tags) ? item.tags : [];
      for (const raw of rawTags) {
        if (typeof raw !== "string") continue;
        const rawKey = normalizeTag(raw);
        if (!rawKey) continue;
        const labels = expand?.get(rawKey) ?? [raw.trim()];
        for (const label of labels) {
          const key = normalizeTag(label);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          keys.push(key);
          const uses = labelUses.get(key) ?? new Map();
          uses.set(label.trim(), (uses.get(label.trim()) ?? 0) + 1);
          labelUses.set(key, uses);
        }
      }
      const imageList = [];
      for (const label of imageTags?.get(item.id) ?? []) {
        const key = normalizeTag(label);
        if (!key.startsWith(IMAGE_PREFIX) || seen.has(key)) continue;
        seen.add(key);
        imageList.push(key);
        imageUses.set(key, (imageUses.get(key) ?? 0) + 1);
      }
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : "Unknown";
      const creator = typeof item.creator === "string" ? item.creator.trim() : "";
      const folderTree = folderTreeOf(item.id);
      const card = {
        id: item.id,
        item,
        name,
        nameKey: normalizeTag(name),
        creator,
        creatorKey: normalizeTag(creator),
        tagKeys: seen, // card tags and picture tags, for matching
        tagList: keys, // card tags only
        imageList,
        tagText: keys.join("\n"),
        tagCount: keys.length,
        rawTagCount: rawTags.length,
        favorite: item.favorite === true,
        created: toMs(item.createdAt),
        updated: toMs(item.updatedAt),
        tokens: Number.isFinite(item.tokenEstimate) ? item.tokenEstimate : 0,
        folderIds: folderOf.get(item.id) ?? [], // folders it is filed in directly
        folderTree, // those and every folder above them
        folderText: [...folderTree].map((id) => folderById.get(id)?.nameKey ?? "").join("\n"),
      };
      cards.push(card);
      byId.set(card.id, card);
    }
    const tags = new Map();
    for (const [key, uses] of labelUses) {
      let label = key;
      let best = 0;
      let count = 0;
      for (const [candidate, n] of uses) {
        count += n;
        if (n > best || (n === best && candidate < label)) {
          best = n;
          label = candidate;
        }
      }
      tags.set(key, { key, label, count });
    }
    for (const [key, count] of imageUses) if (!tags.has(key)) tags.set(key, { key, label: key, count, image: true });
    // Member counts only for characters that exist (folders can hold deleted ids), subfolders included.
    const counts = new Map();
    for (const card of cards) for (const id of card.folderTree) counts.set(id, (counts.get(id) ?? 0) + 1);
    // Tree order: each folder followed by its subfolders, siblings by name.
    const children = new Map();
    for (const f of folderById.values()) {
      const parent = f.ancestorIds[0] ?? null;
      children.set(parent, [...(children.get(parent) ?? []), f]);
    }
    const folderList = [];
    const placed = new Set();
    const byName = (a, b) => collator.compare(a.name ?? "", b.name ?? "");
    const place = (f) => {
      if (placed.has(f.id)) return;
      placed.add(f.id);
      folderList.push({ ...f, count: counts.get(f.id) ?? 0 });
      for (const child of (children.get(f.id) ?? []).sort(byName)) place(child);
    };
    for (const f of (children.get(null) ?? []).sort(byName)) place(f);
    // Folders in a parent loop never reach the top: list them after the rest.
    for (const f of [...folderById.values()].sort(byName)) place(f);
    return { cards, byId, tags, folders: folderList, folderById: new Map(folderList.map((f) => [f.id, f])) };
  }

  // ── Search box syntax ──
  //
  //   word            substring of the scope field(s); all words must match
  //   "two words"     phrase, same as a word
  //   -word           the scope field(s) must not contain it
  //   #tag  tag:x     mandatory tag            #"two words"  tag:"two words"
  //   -#tag -tag:x    excluded tag
  //   ~tag  any:x     at least one of these tags
  //   creator:x       creator contains x       creator:"two words"
  //   folder:x        in or under a folder whose name contains x  -folder:x  not in or under one
  //   score:5         Char Triage dislike number 0-5   score:4-5  score:>3  score:<=2
  //   score:>0.8      the raw 0-1 score (a decimal point means raw)   score:none  unscored
  //   images:>5       gallery images  images:0  images:2-10  images:<=3
  //   sprites:yes     has expressions or full-body sprites   sprites:no   sprites:>10 (expressions)
  //   Cards whose images were not counted yet match no images: / sprites: term.
  //
  // Tag tokens become chips in the UI (takeTagTokens); the rest stays as text.

  const TOKEN = /(-|!)?(#|~|tag:|any:|creator:|folder:|score:|images:|sprites:)?(?:"([^"]*)"?|(\S+))/giu;

  /** @returns {Array<{kind: string, value: string, start: number, end: number, closed: boolean}>} */
  function tokenize(text) {
    const out = [];
    for (const m of String(text).matchAll(TOKEN)) {
      const [whole, neg, prefixRaw, quoted, bare] = m;
      const prefix = (prefixRaw ?? "").toLowerCase();
      const value = (quoted ?? bare ?? "").trim();
      const closed = quoted !== undefined ? /"$/u.test(whole) && whole.length > 1 + (neg ? 1 : 0) + prefix.length : true;
      let kind;
      if (prefix === "#" || prefix === "tag:") kind = neg ? "excluded" : "mandatory";
      else if (prefix === "~" || prefix === "any:") kind = neg ? "excluded" : "anyOf";
      else if (prefix === "creator:") kind = neg ? "notCreator" : "creator";
      else if (prefix === "folder:") kind = neg ? "notFolder" : "folder";
      else if (prefix === "score:") kind = neg ? "notScore" : "score";
      else if (prefix === "images:") kind = neg ? "notImages" : "images";
      else if (prefix === "sprites:") kind = neg ? "notSprites" : "sprites";
      else kind = neg ? "notText" : "text";
      // A lone "-", "#" or "~" is a token still being typed.
      if ((kind === "text" || kind === "notText") && /^[-!#~"]*$/u.test(value)) continue;
      // So is a bare prefix ("creator:", "score:") with nothing after it yet.
      if ((kind === "text" || kind === "notText") && /^(tag|any|creator|folder|score|images|sprites):$/iu.test(value)) continue;
      out.push({ kind, value, start: m.index, end: m.index + whole.length, closed });
    }
    return out;
  }

  /**
   * `score:` values. Whole numbers are Char Triage's 1-5 bands, anything with a
   * decimal point is the raw 0-1 score. Returns { unit, min, max, minOpen, maxOpen }
   * or { none: true }, or null when it can't be read (still being typed).
   */
  function parseScore(value) {
    const v = String(value).trim().toLowerCase();
    if (v === "none") return { none: true };
    const num = "(\\d+(?:\\.\\d*)?|\\.\\d+)";
    let m = v.match(new RegExp(`^${num}\\s*-\\s*${num}$`, "u"));
    if (m) {
      const unit = m[1].includes(".") || m[2].includes(".") ? "raw" : "band";
      return { unit, min: Math.min(+m[1], +m[2]), max: Math.max(+m[1], +m[2]), minOpen: false, maxOpen: false };
    }
    m = v.match(new RegExp(`^(>=|<=|>|<|=)?${num}$`, "u"));
    if (!m) return null;
    const n = +m[2];
    const unit = m[2].includes(".") ? "raw" : "band";
    switch (m[1]) {
      case ">":
        return { unit, min: n, max: Infinity, minOpen: true, maxOpen: false };
      case ">=":
        return { unit, min: n, max: Infinity, minOpen: false, maxOpen: false };
      case "<":
        return { unit, min: -Infinity, max: n, minOpen: false, maxOpen: true };
      case "<=":
        return { unit, min: -Infinity, max: n, minOpen: false, maxOpen: false };
      default:
        return { unit, min: n, max: n, minOpen: false, maxOpen: false };
    }
  }

  /** Char Triage's 0-5 number for a 0-1 score: the score x 5, rounded (as CTR.bucket). */
  const scoreBand = (score) => Math.max(0, Math.min(5, Math.round(score * 5)));

  function scoreMatches(range, score) {
    if (range.none) return score === undefined;
    if (score === undefined) return false;
    const x = range.unit === "band" ? scoreBand(score) : score;
    if (range.minOpen ? x <= range.min : x < range.min) return false;
    if (range.maxOpen ? x >= range.max : x > range.max) return false;
    return true;
  }

  /**
   * `images:` / `sprites:` values: a whole-number range like `score:` bands
   * (`5`, `>5`, `2-10`, `<=3`), or for sprites `yes` / `no`. Null while unreadable.
   */
  function parseCount(value, { yesNo = false } = {}) {
    const v = String(value).trim().toLowerCase();
    if (yesNo && (v === "yes" || v === "y" || v === "true")) return { has: true };
    if (yesNo && (v === "no" || v === "n" || v === "false" || v === "none")) return { has: false };
    if (/\./u.test(v)) return null;
    const range = parseScore(v);
    return range && !range.none ? range : null;
  }

  /** A gallery / sprite count against a parseCount() range. */
  function countMatches(range, n) {
    if (range.minOpen ? n <= range.min : n < range.min) return false;
    if (range.maxOpen ? n >= range.max : n > range.max) return false;
    return true;
  }

  /**
   * Split the search text into text terms and structured filters.
   * Tag tokens are kept here too, so a query typed by hand still filters before
   * the UI turns them into chips.
   */
  function parseSearch(text) {
    const parsed = { words: [], notWords: [], mandatory: [], anyOf: [], excluded: [], creators: [], notCreators: [], folders: [], notFolders: [], scores: [], images: [], sprites: [] };
    for (const token of tokenize(text)) {
      if (token.kind === "images" || token.kind === "notImages") {
        const range = parseCount(token.value);
        if (range) parsed.images.push({ ...range, negate: token.kind === "notImages" });
        continue;
      }
      if (token.kind === "sprites" || token.kind === "notSprites") {
        const range = parseCount(token.value, { yesNo: true });
        if (range) parsed.sprites.push({ ...range, negate: token.kind === "notSprites" });
        continue;
      }
      if (token.kind === "score" || token.kind === "notScore") {
        const range = parseScore(token.value);
        if (range) parsed.scores.push({ ...range, negate: token.kind === "notScore" });
        continue;
      }
      const key = normalizeTag(token.value);
      if (!key) continue;
      if (token.kind === "text") parsed.words.push(key);
      else if (token.kind === "notText") parsed.notWords.push(key);
      else if (token.kind === "creator") parsed.creators.push(key);
      else if (token.kind === "notCreator") parsed.notCreators.push(key);
      else if (token.kind === "folder") parsed.folders.push(key);
      else if (token.kind === "notFolder") parsed.notFolders.push(key);
      else parsed[token.kind].push(key);
    }
    return parsed;
  }

  /**
   * Pull finished tag tokens out of the search text so the UI can show them as chips.
   * A token is finished when whitespace follows it, or always when `final` (Enter).
   * @returns {{chips: Array<{kind: "mandatory"|"anyOf"|"excluded", label: string}>, rest: string}}
   */
  function takeTagTokens(text, final = false) {
    const chips = [];
    let rest = "";
    let last = 0;
    for (const token of tokenize(text)) {
      if (token.kind !== "mandatory" && token.kind !== "anyOf" && token.kind !== "excluded") continue;
      const finished = token.value && token.closed && (final || /\s/u.test(text[token.end] ?? ""));
      if (!finished) continue;
      chips.push({ kind: token.kind, label: token.value });
      rest += text.slice(last, token.start);
      last = token.end;
    }
    rest += text.slice(last);
    return { chips, rest: rest.replace(/\s{2,}/gu, " ").replace(/^\s+/u, "") };
  }

  /** Quote a label for the search syntax when needed. */
  const quoteToken = (prefix, label) => (/[\s"]/u.test(label) ? `${prefix}"${label.replace(/"/gu, "")}"` : `${prefix}${label}`);

  // ── Filtering ──

  const inRange = (value, range) =>
    (range?.min === null || range?.min === undefined || value >= range.min) &&
    (range?.max === null || range?.max === undefined || value <= range.max);

  function haystackFor(card, scope) {
    switch (scope) {
      case "name":
        return card.nameKey;
      case "creator":
        return card.creatorKey;
      case "tags":
        return card.tagText;
      default:
        return `${card.nameKey}\n${card.creatorKey}\n${card.tagText}`;
    }
  }

  /**
   * Compile a query into a predicate over index cards.
   * @param {object} query see emptyQuery()
   * @param {{serverIds?: Set<string>|null, scores?: Map<string, number>|null}} [extra]
   *   serverIds: ids matched by the server's full-text search, for scope "all".
   *   null while that request is pending: then the text matches locally ("any").
   *   scores: Char Triage's dislike scores, for score: terms. Without them a
   *   score: term matches nothing (better than silently matching everything).
   *   decisions: Char Triage's latest decision per card, for query.kept.
   *   scanStatus: Char Triage's scan status per card ("current" | "outdated" |
   *   "no-avatar"; missing = never scanned), for query.scanned.
   *   media: gallery / sprite counts per card ({ gallery, expressions, fullBody }),
   *   for query.images, query.sprites and images: / sprites: terms. A card
   *   without counts matches none of them.
   */
  function compile(query, extra = {}) {
    const parsed = parseSearch(query.text ?? "");
    const mandatory = [...new Set([...(query.mandatory ?? []), ...parsed.mandatory])];
    const anyOf = [...new Set([...(query.anyOf ?? []), ...parsed.anyOf])];
    const excluded = [...new Set([...(query.excluded ?? []), ...parsed.excluded])];
    const scope = SCOPES.includes(query.scope) ? query.scope : "any";
    const serverIds = scope === "all" ? (extra.serverIds ?? null) : null;
    const localScope = scope === "all" ? "any" : scope;
    const words = parsed.words;
    const notWords = parsed.notWords;
    const useServer = serverIds !== null && words.length > 0;
    const { creators, notCreators, folders, notFolders } = parsed;
    const scoreTerms = parsed.scores;
    const scores = extra.scores ?? null;
    const kept = query.kept === "only" || query.kept === "hide" ? query.kept : null;
    const decisions = extra.decisions ?? null;
    const scanned = ["current", "outdated", "never"].includes(query.scanned) ? query.scanned : null;
    const scanStatus = extra.scanStatus ?? null;
    const folder = query.folder ?? null;
    const created = query.created ?? {};
    const createdRange = { min: created.from ?? null, max: created.to ?? null };
    const imageRange = query.images ?? null;
    const imageRangeOn = imageRange && (imageRange.min !== null && imageRange.min !== undefined || imageRange.max !== null && imageRange.max !== undefined);
    const spritesWanted = query.sprites === "yes" || query.sprites === "no" ? query.sprites : null;
    const imageTerms = parsed.images;
    const spriteTerms = parsed.sprites;
    const usesMedia = imageRangeOn || spritesWanted || imageTerms.length || spriteTerms.length;
    const media = extra.media ?? null;

    return (card) => {
      if (query.favoritesOnly && !card.favorite) return false;
      if (query.untaggedOnly && card.tagCount > 0) return false;
      if (kept && (decisions?.get(card.id) === "keep") !== (kept === "only")) return false;
      if (scanned) {
        const status = scanStatus?.get(card.id);
        // Cards without an avatar can't be scanned: they count as never scanned.
        if (scanned === "never" ? status === "current" || status === "outdated" : status !== scanned) return false;
      }
      for (const key of mandatory) if (!card.tagKeys.has(key)) return false;
      for (const key of excluded) if (card.tagKeys.has(key)) return false;
      if (anyOf.length) {
        let hit = false;
        for (const key of anyOf)
          if (card.tagKeys.has(key)) {
            hit = true;
            break;
          }
        if (!hit) return false;
      }
      if (!inRange(card.tagCount, query.tagCount)) return false;
      if (!inRange(card.tokens, query.tokens)) return false;
      if (!inRange(card.created, createdRange)) return false;
      for (const c of creators) if (!card.creatorKey.includes(c)) return false;
      for (const c of notCreators) if (card.creatorKey.includes(c)) return false;
      if (folder === "none") {
        if (card.folderIds.length) return false;
      } else if (folder === "some") {
        if (!card.folderIds.length) return false;
      } else if (folder !== null && !card.folderTree.has(folder)) return false;
      for (const f of folders) if (!card.folderText.includes(f)) return false;
      for (const f of notFolders) if (card.folderText.includes(f)) return false;
      if (usesMedia) {
        const m = media?.get(card.id);
        if (!m) return false;
        if (imageRangeOn && !inRange(m.gallery, imageRange)) return false;
        const hasSprites = m.expressions + m.fullBody > 0;
        if (spritesWanted && hasSprites !== (spritesWanted === "yes")) return false;
        for (const range of imageTerms) if (countMatches(range, m.gallery) === range.negate) return false;
        for (const range of spriteTerms) {
          const hit = "has" in range ? hasSprites === range.has : countMatches(range, m.expressions);
          if (hit === range.negate) return false;
        }
      }
      if (scoreTerms.length) {
        if (!scores) return false;
        const score = scores.get(card.id);
        for (const range of scoreTerms) if (scoreMatches(range, score) === range.negate) return false;
      }
      if (useServer) {
        if (!serverIds.has(card.id)) return false;
      } else if (words.length) {
        const hay = haystackFor(card, localScope);
        for (const w of words) if (!hay.includes(w)) return false;
      }
      if (notWords.length) {
        const hay = haystackFor(card, localScope);
        for (const w of notWords) if (hay.includes(w)) return false;
      }
      return true;
    };
  }

  /** Words the server must match for scope "all" (each is one request; results intersect). */
  const serverTerms = (query) => (query.scope === "all" ? [...new Set(parseSearch(query.text ?? "").words)] : []);

  function filter(index, query, extra) {
    const predicate = compile(query, extra);
    const out = [];
    for (const card of index.cards) if (predicate(card)) out.push(card);
    return out;
  }

  // ── Sorting ──

  function hash(text, seed) {
    let h = (2166136261 ^ seed) >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h;
  }

  const byName = (a, b) => collator.compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  /**
   * `scores` (Char Triage, id -> 0..1) is only read by "dislike-desc"; unscored cards go last, newest first.
   * `media` (id -> { gallery, expressions, fullBody }) is read by the image sorts; uncounted cards go last.
   */
  function sortCards(cards, sort, seed = 1, { scores = null, media = null } = {}) {
    const list = [...cards];
    const counted = (field, dir) => (a, b) => {
      const x = media?.get(a.id);
      const y = media?.get(b.id);
      if (!x || !y) return !x - !y || byName(a, b);
      return dir * (x[field] - y[field]) || byName(a, b);
    };
    switch (sort) {
      case "images-desc":
        return list.sort(counted("gallery", -1));
      case "images-asc":
        return list.sort(counted("gallery", 1));
      case "sprites-desc":
        return list.sort(counted("expressions", -1));
      case "dislike-desc": {
        const at = (c) => scores?.get(c.id) ?? -1;
        return list.sort((a, b) => at(b) - at(a) || b.created - a.created || byName(a, b));
      }
      case "name-desc":
        return list.sort((a, b) => byName(b, a));
      case "tags-desc":
        return list.sort((a, b) => b.tagCount - a.tagCount || byName(a, b));
      case "tags-asc":
        return list.sort((a, b) => a.tagCount - b.tagCount || byName(a, b));
      case "created-desc":
        return list.sort((a, b) => b.created - a.created || byName(a, b));
      case "created-asc":
        return list.sort((a, b) => a.created - b.created || byName(a, b));
      case "updated-desc":
        return list.sort((a, b) => b.updated - a.updated || byName(a, b));
      case "updated-asc":
        return list.sort((a, b) => a.updated - b.updated || byName(a, b));
      case "tokens-desc":
        return list.sort((a, b) => b.tokens - a.tokens || byName(a, b));
      case "tokens-asc":
        return list.sort((a, b) => a.tokens - b.tokens || byName(a, b));
      case "creator-asc":
        // Cards without a creator go last.
        return list.sort(
          (a, b) => (!a.creator - !b.creator) || collator.compare(a.creator, b.creator) || byName(a, b),
        );
      case "favorites":
        return list.sort((a, b) => b.favorite - a.favorite || byName(a, b));
      case "random": {
        const keyed = list.map((card) => [hash(card.id, seed), card]);
        keyed.sort((a, b) => a[0] - b[0] || (a[1].id < b[1].id ? -1 : 1));
        return keyed.map(([, card]) => card);
      }
      default:
        return list.sort(byName);
    }
  }

  // ── Tags ──

  /** Tag key -> number of cards in `cards` that carry it. */
  function facetCounts(cards) {
    const counts = new Map();
    for (const card of cards) {
      for (const key of card.tagList) counts.set(key, (counts.get(key) ?? 0) + 1);
      for (const key of card.imageList ?? []) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  /**
   * Tag suggestions for an autocomplete field.
   * @param {Map} tags index.tags
   * @param {string} text typed text
   * @param {{facets?: Map, taken?: Set, visible?: (key) => boolean, limit?: number}} options
   */
  function suggestTags(tags, text, { facets = null, taken = new Set(), visible = null, limit = 10 } = {}) {
    const query = normalizeTag(String(text).replace(/^[-!~#]+/u, ""));
    const ranked = [];
    for (const info of tags.values()) {
      if (taken.has(info.key)) continue;
      if (visible && !visible(info.key)) continue;
      const at = query ? info.key.indexOf(query) : 0;
      if (at < 0) continue;
      const rank = query && info.key === query ? 0 : at === 0 ? 1 : 2;
      ranked.push({ ...info, rank, matching: facets ? (facets.get(info.key) ?? 0) : info.count });
    }
    ranked.sort(
      (a, b) =>
        a.rank - b.rank ||
        (b.matching > 0) - (a.matching > 0) ||
        b.matching - a.matching ||
        b.count - a.count ||
        collator.compare(a.label, b.label),
    );
    return ranked.slice(0, limit);
  }

  /** Top tags in the current results, for the tag cloud. */
  function topTags(tags, facets, { limit = 60, exclude = new Set(), visible = null } = {}) {
    const list = [];
    for (const [key, n] of facets) {
      if (exclude.has(key) || (visible && !visible(key))) continue;
      list.push({ key, label: tags.get(key)?.label ?? key, matching: n, count: tags.get(key)?.count ?? n });
    }
    list.sort((a, b) => b.matching - a.matching || collator.compare(a.label, b.label));
    return list.slice(0, limit);
  }

  /** Number of active filters, for badges. */
  function activeFilterCount(query) {
    const parsed = parseSearch(query.text ?? "");
    return (
      query.mandatory.length +
      query.anyOf.length +
      query.excluded.length +
      parsed.words.length +
      parsed.notWords.length +
      parsed.creators.length +
      parsed.notCreators.length +
      parsed.folders.length +
      parsed.notFolders.length +
      Number(query.folder !== null && query.folder !== undefined) +
      Number(!!query.favoritesOnly) +
      Number(!!query.untaggedOnly) +
      Number(query.kept === "only" || query.kept === "hide") +
      Number(["current", "outdated", "never"].includes(query.scanned)) +
      Number(query.tagCount.min !== null || query.tagCount.max !== null) +
      Number(query.tokens.min !== null || query.tokens.max !== null) +
      Number(query.created.from !== null || query.created.to !== null) +
      Number(!!query.images && (query.images.min !== null || query.images.max !== null)) +
      Number(query.sprites === "yes" || query.sprites === "no") +
      parsed.images.length +
      parsed.sprites.length
    );
  }

  // ── Where a card came from ──

  // Marinara's Bot Browser saves `extensions.botBrowserSource = "<site>:<id>"` (and
  // `extensions[site].id`); the page addresses match BotBrowserView.tsx. Cards
  // downloaded from Chub elsewhere carry `extensions.chub.full_path`, and V3 cards
  // may list addresses in `source`.
  const SOURCE_SITES = {
    chub: { label: "Chub", url: (id) => `https://chub.ai/characters/${encodeURI(id)}` },
    janny: {
      label: "JannyAI",
      url: (id, name) => `https://jannyai.com/characters/${encodeURIComponent(id)}_character-${String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    },
    pygmalion: { label: "Pygmalion", url: (id) => `https://pygmalion.chat/character/${encodeURIComponent(id)}` },
    wyvern: { label: "Wyvern", url: (id) => `https://app.wyvern.chat/characters/${encodeURIComponent(id)}` },
    datacat: { label: "DataCat", url: (id) => `https://datacat.run/characters/${encodeURIComponent(id)}` },
  };

  const webUrl = (value) => {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value.trim());
      return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
    } catch {
      return null;
    }
  };

  /** Friendly site name for a link's host. */
  const HOST_LABELS = [
    [/(^|\.)(chub\.ai|characterhub\.org)$/, "Chub"],
    [/(^|\.)botbooru\.com$/, "Botbooru"],
    [/(^|\.)(jannyai\.com|janitorai\.com)$/, "JannyAI"],
    [/(^|\.)pygmalion\.chat$/, "Pygmalion"],
    [/(^|\.)wyvern\.chat$/, "Wyvern"],
    [/(^|\.)datacat\.run$/, "DataCat"],
    [/(^|\.)realm\.risuai\.net$/, "RisuRealm"],
  ];
  const hostLabel = (url) => {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return HOST_LABELS.find(([re]) => re.test(host))?.[1] ?? host;
  };

  /** Botbooru download / post addresses point at the character page instead. */
  const tidyUrl = (url) => {
    const u = new URL(url);
    if (u.hostname.replace(/^www\./, "") === "botbooru.com") {
      const parts = u.pathname.split("/").filter(Boolean);
      const id = parts[0] === "post" ? parts[1] : parts[0] === "download" ? parts[2] : null;
      if (/^\d+$/.test(id ?? "")) return `https://botbooru.com/character/${id}`;
    }
    return u.href;
  };
  const sameUrl = (url) => url.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "");

  /**
   * Links to the page(s) a character was downloaded from, from its full card data
   * (the `data` object of GET /api/characters/:id). Returns [{ label, url }] with
   * only http(s) addresses, most specific first, without duplicates. Reads
   * Char Importer's `extensions.char_importer.source_url`, Botbooru's
   * `extensions.botbooru.post_id`, Marinara's Bot Browser marker, Chub's
   * `extensions.chub.full_path`, `extensions.source_url` and V3 `source`.
   */
  function sourceLinks(data) {
    const out = [];
    const add = (url, label = null) => {
      const safe = webUrl(url);
      if (!safe) return;
      const tidy = tidyUrl(safe);
      if (!out.some((l) => sameUrl(l.url) === sameUrl(tidy))) out.push({ label: label ?? hostLabel(tidy), url: tidy });
    };
    const ext = data && typeof data.extensions === "object" && data.extensions ? data.extensions : {};
    const fromSite = (site, id) => {
      const known = SOURCE_SITES[site];
      if (known && typeof id === "string" && id.trim()) add(known.url(id.trim(), data.name), known.label);
    };
    add(ext.char_importer?.source_url);
    const booru = String(ext.botbooru?.post_id ?? "");
    if (/^\d+$/.test(booru)) add(`https://botbooru.com/character/${booru}`);
    if (typeof ext.botBrowserSource === "string") {
      const at = ext.botBrowserSource.indexOf(":");
      if (at > 0) fromSite(ext.botBrowserSource.slice(0, at), ext.botBrowserSource.slice(at + 1));
    }
    const chubPath = ext.chub?.full_path ?? ext.chub?.fullPath;
    if (typeof chubPath === "string" && chubPath.includes("/")) fromSite("chub", chubPath);
    // A bare id is only a fallback: Chub cards carry both a path and a numeric id,
    // which give two different URLs for the same page.
    for (const site of Object.keys(SOURCE_SITES)) {
      const id = ext[site]?.id;
      if (out.some((l) => l.label === SOURCE_SITES[site].label)) continue;
      if (typeof id === "string" || typeof id === "number") fromSite(site, String(id));
    }
    add(ext.source_url);
    const sources = Array.isArray(data?.source) ? data.source : [data?.source];
    for (const value of sources) add(value);
    return out;
  }

  return Object.freeze({
    normalizeTag,
    sourceLinks,
    SCOPES,
    SORTS,
    MEDIA_SORTS,
    emptyQuery,
    buildIndex,
    tokenize,
    parseSearch,
    takeTagTokens,
    quoteToken,
    compile,
    serverTerms,
    filter,
    sortCards,
    isImageTag,
    IMAGE_PREFIX,
    parseScore,
    scoreBand,
    facetCounts,
    suggestTags,
    topTags,
    activeFilterCount,
  });
})();
