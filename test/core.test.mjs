import assert from "node:assert/strict";
import { test } from "node:test";
import { loadCore, mockSummary, tinyCatalog } from "./helpers.mjs";

const CLM = loadCore();
const index = CLM.buildIndex(tinyCatalog());
const ids = (cards) => cards.map((c) => c.id).sort();
const run = (patch, extra) => ids(CLM.filter(index, { ...CLM.emptyQuery(), ...patch }, extra));

test("index merges tag spellings and picks the most common label", () => {
  const female = index.tags.get("female");
  assert.equal(female.count, 4);
  assert.equal(female.label, "Female");
  assert.equal(index.byId.get("c").tagCount, 0);
  assert.equal(index.byId.get("f").tagKeys.has("female"), true);
});

test("empty query matches everything", () => {
  assert.deepEqual(run({}), ["a", "b", "c", "d", "e", "f"]);
});

test("mandatory tags are all-of", () => {
  assert.deepEqual(run({ mandatory: ["female"] }), ["a", "d", "e", "f"]);
  assert.deepEqual(run({ mandatory: ["female", "fantasy"] }), ["a", "f"]);
  assert.deepEqual(run({ mandatory: ["female", "missing"] }), []);
});

test("any-of tags need at least one", () => {
  assert.deepEqual(run({ anyOf: ["elf", "dark elf"] }), ["a", "d", "e"]);
});

test("excluded tags remove cards", () => {
  assert.deepEqual(run({ excluded: ["nsfw", "male"] }), ["a", "c", "e", "f"]);
});

test("mandatory, any-of and excluded combine", () => {
  assert.deepEqual(run({ mandatory: ["female"], anyOf: ["elf", "dark elf"], excluded: ["nsfw"] }), ["a", "e"]);
});

test("text scopes", () => {
  assert.deepEqual(run({ text: "alice" }), ["a", "e"]);
  assert.deepEqual(run({ text: "kestrel", scope: "name" }), []);
  assert.deepEqual(run({ text: "kestrel", scope: "creator" }), ["a", "d", "f"]);
  assert.deepEqual(run({ text: "elf", scope: "tags" }), ["a", "d", "e"]);
  // "any" covers name, creator and tags; every word must match somewhere.
  assert.deepEqual(run({ text: "kestrel elf" }), ["a", "d"]);
  assert.deepEqual(run({ text: "dark -dana" }), ["e"]);
  assert.deepEqual(run({ text: '"alice two"' }), ["e"]);
  // NFKC + case-insensitive, accents kept.
  assert.deepEqual(run({ text: "ÉLO" }), ["f"]);
});

test("tag syntax in the search box filters without chips", () => {
  assert.deepEqual(run({ text: "#female -#nsfw ~elf ~fantasy" }), ["a", "f"]);
  assert.deepEqual(run({ text: 'tag:"dark elf"' }), ["d", "e"]);
  assert.deepEqual(run({ text: 'creator:"kestrel works"' }), ["f"]);
  assert.deepEqual(run({ text: "-creator:kestrel" }), ["b", "c", "e"]);
});

test("lone syntax characters while typing do not filter", () => {
  assert.deepEqual(run({ text: "-" }), ["a", "b", "c", "d", "e", "f"]);
  assert.deepEqual(run({ text: "#" }), ["a", "b", "c", "d", "e", "f"]);
  assert.deepEqual(run({ text: 'tag:"' }), ["a", "b", "c", "d", "e", "f"]);
});

test("scope all uses server ids for words, local tags still apply", () => {
  const serverIds = new Set(["a", "b", "d"]);
  assert.deepEqual(run({ text: "zebra", scope: "all", mandatory: ["female"] }, { serverIds }), ["a", "d"]);
  // While the request is pending, words match locally.
  assert.deepEqual(run({ text: "alice", scope: "all" }, { serverIds: null }), ["a", "e"]);
  assert.deepEqual(CLM.serverTerms({ ...CLM.emptyQuery(), text: "zebra #elf light house", scope: "all" }), ["zebra", "light", "house"]);
  assert.deepEqual(CLM.serverTerms({ ...CLM.emptyQuery(), text: "zebra" }), []);
});

test("numeric and date ranges, favorites, untagged", () => {
  assert.deepEqual(run({ favoritesOnly: true }), ["a", "e"]);
  assert.deepEqual(run({ untaggedOnly: true }), ["c"]);
  assert.deepEqual(run({ tagCount: { min: 3, max: null } }), ["a", "d", "e", "f"]);
  assert.deepEqual(run({ tagCount: { min: null, max: 2 } }), ["b", "c"]);
  assert.deepEqual(run({ tokens: { min: 1000, max: 2500 } }), ["b", "e", "f"]);
  assert.deepEqual(run({ created: { from: Date.parse("2026-01-03"), to: Date.parse("2026-01-05") } }), ["c", "d", "e"]);
});

test("takeTagTokens turns finished tag tokens into chips", () => {
  assert.deepEqual(CLM.takeTagTokens("alice #elf ", false), { chips: [{ kind: "mandatory", label: "elf" }], rest: "alice " });
  // Unfinished token stays in the box until Enter.
  assert.deepEqual(CLM.takeTagTokens("alice #el", false), { chips: [], rest: "alice #el" });
  assert.deepEqual(CLM.takeTagTokens("alice #el", true), { chips: [{ kind: "mandatory", label: "el" }], rest: "alice " });
  assert.deepEqual(CLM.takeTagTokens('-tag:"dark elf" ~"sci-fi" bob', true), {
    chips: [
      { kind: "excluded", label: "dark elf" },
      { kind: "anyOf", label: "sci-fi" },
    ],
    rest: "bob",
  });
  // An unclosed quote is still being typed, even on Enter.
  assert.deepEqual(CLM.takeTagTokens('#"dark el', true), { chips: [], rest: '#"dark el' });
  assert.equal(CLM.quoteToken("#", "Dark Elf"), '#"Dark Elf"');
  assert.equal(CLM.quoteToken("#", "Elf"), "#Elf");
});

test("sorts are stable and complete", () => {
  const order = (sort, seed) => CLM.sortCards(index.cards, sort, seed).map((c) => c.id);
  assert.deepEqual(order("name-asc"), ["a", "e", "b", "c", "d", "f"]);
  assert.deepEqual(order("name-desc"), ["f", "d", "c", "b", "e", "a"]);
  assert.deepEqual(order("tags-asc"), ["c", "b", "a", "e", "d", "f"]);
  assert.deepEqual(order("tags-desc").slice(-2), ["b", "c"]);
  assert.deepEqual(order("created-desc"), ["f", "e", "d", "c", "b", "a"]);
  assert.deepEqual(order("updated-desc")[0], "a");
  assert.deepEqual(order("tokens-desc"), ["d", "b", "f", "e", "a", "c"]);
  assert.deepEqual(order("creator-asc"), ["e", "a", "d", "f", "b", "c"]);
  assert.deepEqual(order("favorites").slice(0, 2), ["a", "e"]);
  assert.deepEqual(order("random", 7), order("random", 7));
  assert.notDeepEqual(order("random", 7), order("random", 8));
  for (const sort of Object.keys(CLM.SORTS)) assert.equal(order(sort).length, 6, sort);
});

test("facets and suggestions follow the current results", () => {
  const results = CLM.filter(index, { ...CLM.emptyQuery(), mandatory: ["female"] });
  const facets = CLM.facetCounts(results);
  assert.equal(facets.get("female"), 4);
  assert.equal(facets.get("male"), undefined);
  const suggestions = CLM.suggestTags(index.tags, "a", { facets, taken: new Set(["female"]) });
  // Tags present in the results come first, then by matching count.
  assert.deepEqual(
    suggestions.map((s) => s.label),
    ["Dark Elf", "Fantasy", "Romance", "Male"],
  );
  assert.equal(suggestions.find((s) => s.label === "Male").matching, 0);
  assert.deepEqual(
    CLM.suggestTags(index.tags, "#el").map((s) => s.label),
    ["Elf", "Dark Elf"],
  );
  assert.deepEqual(
    CLM.suggestTags(index.tags, "", { visible: (k) => k === "nsfw" }).map((s) => s.label),
    ["NSFW"],
  );
  const top = CLM.topTags(index.tags, facets, { exclude: new Set(["female"]), limit: 2 });
  assert.deepEqual(top.map((t) => [t.label, t.matching]), [["Dark Elf", 2], ["Fantasy", 2]]);
});

test("Tag Merger expansion folds variants and adds implications", () => {
  const expand = new Map([
    ["dark elf", ["Dark Elf", "Elf"]],
    ["female", ["Female"]],
  ]);
  const folded = CLM.buildIndex(tinyCatalog(), { expand });
  const q = { ...CLM.emptyQuery(), mandatory: ["elf"] };
  assert.deepEqual(ids(CLM.filter(folded, q)), ["a", "d", "e"]);
  assert.equal(folded.tags.get("female").label, "Female");
});

test("active filter count", () => {
  assert.equal(CLM.activeFilterCount(CLM.emptyQuery()), 0);
  assert.equal(
    CLM.activeFilterCount({ ...CLM.emptyQuery(), text: "a #b", mandatory: ["x"], favoritesOnly: true, tokens: { min: 1, max: null } }),
    4,
  );
});

test("filters 20,000 mock cards quickly", () => {
  const big = CLM.buildIndex(mockSummary(20000));
  assert.equal(big.cards.length, 20005);
  const query = { ...CLM.emptyQuery(), text: "a", mandatory: ["female"], anyOf: ["fantasy", "romance", "nsfw"], excluded: ["male"] };
  CLM.filter(big, query); // warm up
  const start = performance.now();
  const rounds = 10;
  let results;
  for (let i = 0; i < rounds; i++) results = CLM.filter(big, query);
  const each = (performance.now() - start) / rounds;
  assert.ok(results.length > 0);
  assert.ok(each < 30, `filter took ${each.toFixed(1)} ms`);
  const sortStart = performance.now();
  CLM.sortCards(results, "name-asc");
  CLM.facetCounts(results);
  assert.ok(performance.now() - sortStart < 100);
});

test("folders: filter, folder: syntax and counts", () => {
  const folders = [
    { id: "f1", name: "Fantasy Crew", characterIds: ["a", "f", "ghost"] },
    { id: "f2", name: "Sci-Fi", characterIds: ["b", "a"] },
  ];
  const withFolders = CLM.buildIndex(tinyCatalog(), { folders });
  const q = (patch) => ids(CLM.filter(withFolders, { ...CLM.emptyQuery(), ...patch }));
  assert.deepEqual(withFolders.byId.get("a").folderIds, ["f1", "f2"]);
  assert.deepEqual(q({ folder: "f1" }), ["a", "f"]);
  assert.deepEqual(q({ folder: "some" }), ["a", "b", "f"]);
  assert.deepEqual(q({ folder: "none" }), ["c", "d", "e"]);
  assert.deepEqual(q({ text: "folder:crew" }), ["a", "f"]);
  assert.deepEqual(q({ text: 'folder:"sci-fi" -folder:crew' }), ["b"]);
  // Deleted characters in a folder do not count.
  assert.equal(withFolders.folderById.get("f1").count, 2);
  assert.deepEqual(withFolders.folders.map((f) => f.name), ["Fantasy Crew", "Sci-Fi"]);
  assert.equal(CLM.activeFilterCount({ ...CLM.emptyQuery(), folder: "none" }), 1);
});

test("folders: nested folders hold their subfolders' characters", () => {
  const folders = [
    { id: "f1", name: "Fantasy", characterIds: ["a"] },
    { id: "f2", name: "Dragons", parentId: "f1", characterIds: ["b"] },
    { id: "f3", name: "Red", parentId: "f2", characterIds: ["c", "a"] },
    { id: "f4", name: "Lost", parentId: "gone", characterIds: ["d"] },
    { id: "x1", name: "Loop A", parentId: "x2", characterIds: [] },
    { id: "x2", name: "Loop B", parentId: "x1", characterIds: ["e"] },
  ];
  const index = CLM.buildIndex(tinyCatalog(), { folders });
  const q = (patch) => ids(CLM.filter(index, { ...CLM.emptyQuery(), ...patch }));
  assert.deepEqual(q({ folder: "f1" }), ["a", "b", "c"]);
  assert.deepEqual(q({ folder: "f2" }), ["a", "b", "c"]);
  assert.deepEqual(q({ folder: "f3" }), ["a", "c"]);
  assert.deepEqual(q({ text: "folder:dragons" }), ["a", "b", "c"]);
  assert.deepEqual(q({ text: "folder:fantasy -folder:red" }), ["b"]);
  // Direct filing stays as it is: chips and "remove from folder" act on it.
  assert.deepEqual(index.byId.get("c").folderIds, ["f3"]);
  assert.equal(index.folderById.get("f1").count, 3);
  assert.equal(index.folderById.get("f3").path, "Fantasy / Dragons / Red");
  assert.equal(index.folderById.get("f4").depth, 0);
  // Tree order, siblings by name; folders in a parent loop come last instead of vanishing.
  assert.deepEqual(index.folders.map((f) => `${f.depth}:${f.name}`), ["0:Fantasy", "1:Dragons", "2:Red", "0:Lost", "1:Loop A", "1:Loop B"]);
});

test("source links from Bot Browser, Chub and V3 source fields", () => {
  assert.deepEqual(CLM.sourceLinks({ name: "Alice", extensions: { botBrowserSource: "chub:kestrel/alice-12", chub: { id: "kestrel/alice-12" } } }), [
    { label: "Chub", url: "https://chub.ai/characters/kestrel/alice-12" },
  ]);
  assert.deepEqual(CLM.sourceLinks({ name: "Dark Elf Dana", extensions: { botBrowserSource: "janny:abc-1" } }), [
    { label: "JannyAI", url: "https://jannyai.com/characters/abc-1_character-dark-elf-dana" },
  ]);
  assert.deepEqual(CLM.sourceLinks({ extensions: { chub: { full_path: "someone/bot" } } }), [{ label: "Chub", url: "https://chub.ai/characters/someone/bot" }]);
  assert.deepEqual(CLM.sourceLinks({ extensions: { wyvern: { id: "w1" } } }), [{ label: "Wyvern", url: "https://app.wyvern.chat/characters/w1" }]);
  assert.deepEqual(CLM.sourceLinks({ source: ["https://www.example.com/c/1", "javascript:alert(1)", "not a url"], extensions: {} }), [
    { label: "example.com", url: "https://www.example.com/c/1" },
  ]);
  // Char Importer and Botbooru markers.
  assert.deepEqual(
    CLM.sourceLinks({ extensions: { char_importer: { source_url: "https://botbooru.com/download/png/42" }, botbooru: { post_id: 42, full_path: "uploader/42" } } }),
    [{ label: "Botbooru", url: "https://botbooru.com/character/42" }],
  );
  assert.deepEqual(CLM.sourceLinks({ extensions: { botbooru: { post_id: "7" } } }), [{ label: "Botbooru", url: "https://botbooru.com/character/7" }]);
  assert.deepEqual(
    CLM.sourceLinks({ extensions: { char_importer: { source_url: "https://www.chub.ai/characters/someone/bot/" }, chub: { full_path: "someone/bot" } } }),
    [{ label: "Chub", url: "https://www.chub.ai/characters/someone/bot/" }],
  );
  // Unknown sites and empty cards give nothing.
  assert.deepEqual(CLM.sourceLinks({ extensions: { botBrowserSource: "plotlight:x" } }), []);
  assert.deepEqual(CLM.sourceLinks({}), []);
});

test("score: terms filter by Char Triage bands or raw scores", () => {
  // a=0.95 (5), b=0.7 (4: 3.5 rounds up), c=0.1 (1: 0.5 rounds up), d=0.5 (3), e, f unscored
  const scores = new Map([["a", 0.95], ["b", 0.7], ["c", 0.1], ["d", 0.5]]);
  const q = (text) => run({ text }, { scores });
  assert.deepEqual(q("score:5"), ["a"]);
  assert.deepEqual(q("score:4-5"), ["a", "b"]);
  assert.deepEqual(q("score:>3"), ["a", "b"]);
  assert.deepEqual(q("score:<=3"), ["c", "d"]);
  assert.deepEqual(q("score:>0.6"), ["a", "b"]);
  assert.deepEqual(q("score:0.4-0.8"), ["b", "d"]);
  assert.deepEqual(q("score:none"), ["e", "f"]);
  assert.deepEqual(q("-score:5"), ["b", "c", "d", "e", "f"]); // unscored cards are "not 5" too
  assert.deepEqual(q("score:>3 -score:5"), ["b"]);
  assert.deepEqual(q("alice score:5"), ["a"]);
  // Still being typed: ignored.
  assert.equal(q("score:").length, 6);
  assert.equal(q("score:>").length, 6);
  // No Char Triage: a score term matches nothing rather than everything.
  assert.deepEqual(run({ text: "score:5" }), []);
  assert.equal(CLM.scoreBand(0), 0);
  assert.equal(CLM.scoreBand(0.5), 3);
  assert.equal(CLM.scoreBand(1), 5);
  assert.deepEqual(q("score:0"), []); // a=5 b=4 c=1 d=3
  assert.deepEqual(run({ text: "score:0" }, { scores: new Map([["a", 0.04]]) }), ["a"]);
});

test("likely-disliked sort: highest score first, unscored last by newest", () => {
  const scores = new Map([["c", 0.9], ["a", 0.2], ["d", 0.9]]);
  const sorted = CLM.sortCards(index.cards, "dislike-desc", 1, { scores }).map((c) => c.id);
  assert.deepEqual(sorted, ["d", "c", "a", "f", "e", "b"]);
});

test("picture tags: matched like tags, not counted as the card's tags", () => {
  const imageTags = new Map([["a", ["image:inflation", "image:inflation:1", "image:inflation:2", "image:long_hair"]], ["b", ["image:inflation", "image:inflation:1"]], ["c", ["not-a-picture-tag"]]]);
  const pic = CLM.buildIndex(tinyCatalog(), { imageTags });
  const plain = CLM.buildIndex(tinyCatalog());
  const a = pic.byId.get("a");
  assert.equal(a.tagCount, plain.byId.get("a").tagCount);
  assert.deepEqual(a.tagList, plain.byId.get("a").tagList);
  assert.ok(a.tagKeys.has("image:inflation:2"));
  assert.equal(pic.byId.get("c").imageList.length, 0, "only image: labels");
  assert.equal(pic.tags.get("image:inflation").count, 2);
  assert.equal(pic.tags.get("image:inflation").image, true);
  const q = (patch) => CLM.filter(pic, { ...CLM.emptyQuery(), ...patch }).map((c) => c.id).sort();
  assert.deepEqual(q({ mandatory: ["image:inflation"] }), ["a", "b"]);
  assert.deepEqual(q({ mandatory: ["image:inflation:2"] }), ["a"]);
  assert.deepEqual(q({ text: "#image:inflation:2" }), ["a"]);
  assert.equal(q({ excluded: ["image:inflation"] }).length, 4);
  // Text search over tags does not see picture tags.
  assert.deepEqual(q({ text: "long_hair", scope: "tags" }), []);
  const facets = CLM.facetCounts(pic.cards);
  assert.equal(facets.get("image:inflation"), 2);
  // Suggestions can hide them (the manager shows them only after "image:").
  const hidden = CLM.suggestTags(pic.tags, "infl", { visible: (k) => !CLM.isImageTag(k) });
  assert.equal(hidden.length, 0);
  assert.equal(CLM.suggestTags(pic.tags, "image:infl")[0].key, "image:inflation");
});

test("source links: a Chub card with a path and a numeric id gives one link", () => {
  const data = {
    name: "Charlie",
    extensions: {
      chub: { id: 7279735, full_path: "perky_leadership_8177/charlie-sutterland-6dbefe9e3e95" },
      botBrowserSource: "chub:perky_leadership_8177/charlie-sutterland-6dbefe9e3e95",
    },
  };
  assert.deepEqual(CLM.sourceLinks(data), [{ label: "Chub", url: "https://chub.ai/characters/perky_leadership_8177/charlie-sutterland-6dbefe9e3e95" }]);
  // Only a numeric id: still used.
  assert.equal(CLM.sourceLinks({ extensions: { chub: { id: 42 } } }).length, 1);
});

test("kept filter: only kept, hide kept (explicit keeps only)", () => {
  const decisions = new Map([["a", "keep"], ["b", "implied-keep"], ["c", "delete"], ["d", "keep"]]);
  const q = (kept, extra = { decisions }) => run({ kept }, extra);
  assert.deepEqual(q("only"), ["a", "d"]);
  assert.deepEqual(q("hide"), ["b", "c", "e", "f"]);
  assert.equal(q(null).length, 6);
  // Without Char Triage: nothing is kept.
  assert.deepEqual(q("only", {}), []);
  assert.equal(q("hide", {}).length, 6);
  assert.equal(CLM.activeFilterCount({ ...CLM.emptyQuery(), kept: "hide" }), 1);
});

test("scanned filter: current, outdated, never (no avatar counts as never)", () => {
  const scanStatus = new Map([["a", "current"], ["b", "outdated"], ["c", "no-avatar"], ["d", "current"]]);
  const q = (scanned, extra = { scanStatus }) => run({ scanned }, extra);
  assert.deepEqual(q("current"), ["a", "d"]);
  assert.deepEqual(q("outdated"), ["b"]);
  assert.deepEqual(q("never"), ["c", "e", "f"]);
  assert.equal(q(null).length, 6);
  assert.deepEqual(q("current", {}), []);
  assert.equal(q("never", {}).length, 6);
  assert.equal(CLM.activeFilterCount({ ...CLM.emptyQuery(), scanned: "never", kept: "hide" }), 2);
});

// ── Image counts (CLMMedia) ──

const media = new Map([
  ["a", { gallery: 12, expressions: 28, fullBody: 2 }],
  ["b", { gallery: 0, expressions: 0, fullBody: 0 }],
  ["c", { gallery: 3, expressions: 0, fullBody: 1 }],
  ["d", { gallery: 40, expressions: 0, fullBody: 0 }],
  // e and f not counted yet
]);

test("images: and sprites: terms read the counts; uncounted cards never match", () => {
  assert.deepEqual(run({ text: "images:>5" }, { media }), ["a", "d"]);
  assert.deepEqual(run({ text: "images:0" }, { media }), ["b"]);
  assert.deepEqual(run({ text: "images:2-12" }, { media }), ["a", "c"]);
  assert.deepEqual(run({ text: "-images:0" }, { media }), ["a", "c", "d"]);
  assert.deepEqual(run({ text: "sprites:yes" }, { media }), ["a", "c"]);
  assert.deepEqual(run({ text: "sprites:no" }, { media }), ["b", "d"]);
  assert.deepEqual(run({ text: "-sprites:yes" }, { media }), ["b", "d"]);
  assert.deepEqual(run({ text: "sprites:>10" }, { media }), ["a"]);
  assert.deepEqual(run({ text: "images:>5" }), []);
  // Still being typed: ignored rather than matching nothing.
  assert.deepEqual(run({ text: "images:" }, { media }), ["a", "b", "c", "d", "e", "f"]);
  assert.deepEqual(run({ text: "images:>" }, { media }), ["a", "b", "c", "d", "e", "f"]);
});

test("images range and sprites toggle filters", () => {
  assert.deepEqual(run({ images: { min: 3, max: null } }, { media }), ["a", "c", "d"]);
  assert.deepEqual(run({ images: { min: null, max: 3 } }, { media }), ["b", "c"]);
  assert.deepEqual(run({ sprites: "yes" }, { media }), ["a", "c"]);
  assert.deepEqual(run({ sprites: "no" }, { media }), ["b", "d"]);
  // A saved search from before these fields existed.
  const old = CLM.emptyQuery();
  delete old.images;
  delete old.sprites;
  assert.deepEqual(ids(CLM.filter(index, old, { media })), ["a", "b", "c", "d", "e", "f"]);
  assert.equal(CLM.activeFilterCount(old), 0);
  assert.equal(CLM.activeFilterCount({ ...CLM.emptyQuery(), sprites: "yes", images: { min: 1, max: null }, text: "images:>2" }), 3);
});

test("image sorts put uncounted cards last", () => {
  const order = (sort) => CLM.sortCards(index.cards, sort, 1, { media }).map((c) => c.id);
  assert.deepEqual(order("images-desc"), ["d", "a", "c", "b", "e", "f"]);
  assert.deepEqual(order("images-asc"), ["b", "c", "a", "d", "e", "f"]);
  assert.deepEqual(order("sprites-desc"), ["a", "b", "c", "d", "e", "f"]);
  // No counts at all: plain name order.
  assert.deepEqual(CLM.sortCards(index.cards, "images-desc", 1).map((c) => c.id), CLM.sortCards(index.cards, "name-asc", 1).map((c) => c.id));
});
