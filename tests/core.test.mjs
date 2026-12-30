import test from "node:test";
import assert from "node:assert/strict";
import { RandomFeed } from "../feed-core.mjs";
import { acceptPage, createCheckpoint, finishCheckpoint, pendingSources, resumeCheckpoint, matchesSavedPage, incrementalIds, normalizeCheckpoint } from "../sync-core.mjs";

const videos = Array.from({ length: 80 }, (_, index) => ({
  bvid: `BVTEST${index}`, uid: String(index % 4), title: `Video ${index}`
}));

test("continuous video feed consumes the full pool once per browse", () => {
  const feed = new RandomFeed(videos);
  const first = feed.nextBatch();
  const second = feed.nextBatch();
  const third = feed.nextBatch();
  const last = feed.nextBatch();
  assert.deepEqual([first.length, second.length, third.length, last.length], [24, 24, 24, 8]);
  const all = [...first, ...second, ...third, ...last];
  assert.equal(new Set(all.map(video => video.bvid)).size, 80);
  assert.equal(feed.canLoad(), false);
  assert.equal(feed.nextBatch().length, 0);
  feed.reset();
  assert.equal(feed.nextBatch().length, 24);
});

test("session deduplication accepts newly synchronized videos after exhausting the pool", () => {
  const feed = new RandomFeed(videos.slice(0, 3));
  assert.equal(feed.nextBatch().length, 3);
  assert.equal(feed.canLoad(), false);
  feed.addVideos([videos[2], videos[4]]);
  assert.equal(feed.canLoad(), true);
  assert.deepEqual(feed.nextBatch().map(video => video.bvid), [videos[4].bvid]);
  assert.equal(feed.canLoad(), false);
});

test("legacy watched and recommended marks no longer suppress videos", () => {
  const feed = new RandomFeed(videos.slice(0, 5), [
    { bvid: videos[1].bvid, watched: true },
    { bvid: videos[2].bvid, recommendedAt: 100 },
    { bvid: videos[3].bvid, excluded: true }
  ], { hideWatched: true, hideRecommended: true });
  const expected = [videos[0], videos[1], videos[2], videos[4]].map(video => video.bvid);
  assert.deepEqual(new Set(feed.nextBatch().map(video => video.bvid)), new Set(expected));
});

test("creator mode first selects an eligible creator and then a video", () => {
  const records = [{ bvid: "A1", uid: "A" }, { bvid: "A2", uid: "A" }, { bvid: "B1", uid: "B" }];
  const feed = new RandomFeed(records, [], { mode: "creator", random: () => 0.99 });
  assert.equal(feed.nextBatch(1)[0].uid, "B");
  assert.equal(feed.nextBatch(1)[0].uid, "A");
  assert.equal(feed.nextBatch(1)[0].uid, "A");
});

test("excluded video and paused creators never appear even with other filters disabled", () => {
  const records = [{ bvid: "A1", uid: "A" }, { bvid: "A2", uid: "A" }, { bvid: "B1", uid: "B" }, { bvid: "C1", uid: "C" }];
  for (const mode of ["video", "creator"]) {
    const feed = new RandomFeed(records, [{ bvid: "B1", excluded: true }], { mode, disabledCreators: ["A"] });
    assert.deepEqual(feed.nextBatch().map(video => video.bvid), ["C1"]);
    assert.equal(feed.canLoad(), false);
    feed.addVideos([{ bvid: "A3", uid: "A" }]);
    assert.equal(feed.canLoad(), false);
    feed.setCreatorEnabled("A", true);
    assert.deepEqual(new Set(feed.nextBatch().map(video => video.bvid)), new Set(["A1", "A2", "A3"]));
    feed.setVideoExcluded("A1", true);
    feed.setVideoExcluded("B1", false);
    feed.reset({ mode });
    assert.deepEqual(new Set(feed.nextBatch().map(video => video.bvid)), new Set(["A2", "A3", "B1", "C1"]));
  }
});

test("bulk creator recommendation change does not remove the local video library", () => {
  const feed = new RandomFeed(videos);
  feed.setCreatorsEnabled(["0", "1", "2", "3"], false);
  assert.equal(feed.canLoad(), false);
  assert.equal(feed.videos.size, 80);
  feed.setCreatorsEnabled(["0", "1", "2", "3"], true);
  assert.equal(feed.nextBatch().length, 24);
});

function page(number, pages, total, records) {
  return { page: number, pages, total, records, fingerprint: records.map(record => record.bvid).join("|") };
}

test("only completed per-UP synchronization checkpoints are skipped on resume", () => {
  const sources = Array.from({ length: 57 }, (_, index) => ({ kind: "uploads", uid: String(index + 1) }));
  const checkpoints = sources.slice(0, 28).map(source => finishCheckpoint(acceptPage(createCheckpoint(source), page(1, 1, 1, [{ bvid: `BV-${source.uid}` }]))));
  const interrupted = finishCheckpoint(acceptPage(createCheckpoint(sources[28]), page(1, 2, 2, [{ bvid: "partial" }])), "同步已停止");
  const pending = pendingSources(sources, [...checkpoints, interrupted]);
  assert.equal(pending.length, 29);
  assert.equal(pending[0].uid, "29");
  assert.equal(pendingSources(sources, checkpoints, true).length, 57);
});

test("a fully traversed checkpoint with a difference produces a nonblocking warning", () => {
  const source = { kind: "uploads", uid: "1" };
  const first = acceptPage(createCheckpoint(source), page(1, 2, 2, [{ bvid: "BV1" }]));
  const duplicate = acceptPage(first, page(2, 2, 2, [{ bvid: "BV1" }]));
  assert.equal(finishCheckpoint(duplicate).status, "warning");
  assert.throws(() => acceptPage(first, page(2, 2, 3, [{ bvid: "BV2" }])));
  const complete = acceptPage(first, page(2, 2, 2, [{ bvid: "BV2" }]));
  assert.equal(finishCheckpoint(complete).status, "complete");
});

test("legacy fully scanned discrepancy is a warning and is only selected for explicit recheck", () => {
  const source = { kind: "uploads", uid: "10001" };
  const saved = { ...acceptPage(createCheckpoint(source), page(1, 1, 175, [{ bvid: "BV1" }])),
    status: "partial", reason: "页面总量或去重结果未能完整核验" };
  assert.equal(normalizeCheckpoint(saved).status, "warning");
  assert.equal(normalizeCheckpoint(saved).updatedAt, saved.updatedAt);
  assert.equal(pendingSources([source], [saved], "resume").length, 0);
  assert.equal(pendingSources([source], [saved], "warning").length, 1);
  assert.equal(pendingSources([source], [saved], "failed").length, 0);
});

test("resume preserves committed pages and detects a changed saved page", () => {
  const source = { kind: "uploads", uid: "10" };
  const firstPage = page(1, 3, 3, [{ bvid: "BV1" }]);
  const secondPage = page(2, 3, 3, [{ bvid: "BV2" }]);
  const partial = finishCheckpoint(acceptPage(acceptPage(createCheckpoint(source), firstPage), secondPage), "同步已停止");
  assert.equal(partial.status, "paused");
  const resumed = resumeCheckpoint(source, partial);
  assert.equal(resumed.scannedPages, 2);
  assert.deepEqual(resumed.ids, ["BV1", "BV2"]);
  assert.equal(matchesSavedPage(resumed, firstPage), true);
  assert.equal(matchesSavedPage(resumed, secondPage), true);
  assert.equal(matchesSavedPage(resumed, page(2, 3, 3, [{ bvid: "BV3" }])), false);
  assert.equal(matchesSavedPage(resumed, page(1, 3, 4, [{ bvid: "BV1" }])), false);
  const finished = finishCheckpoint(acceptPage(resumed, page(3, 3, 3, [{ bvid: "BV3" }])));
  assert.equal(finished.status, "complete");
  assert.equal(finished.ids.length, 3);
});

test("incremental update safely reuses the old suffix after an aligned full page", () => {
  const source = { kind: "uploads", uid: "11" };
  const records = ["BV1", "BV2", "BV3", "BV4"].map(bvid => ({ bvid }));
  const baseline = finishCheckpoint(acceptPage(createCheckpoint(source), page(1, 1, 4, records)));
  let state = createCheckpoint(source, baseline, "incremental");
  const newPage = [{ bvid: "BVnew" }, records[0]];
  state = acceptPage(state, page(1, 3, 5, newPage));
  assert.equal(incrementalIds(state, newPage), null);
  const overlap = records.slice(1, 3);
  state = acceptPage(state, page(2, 3, 5, overlap));
  const combined = incrementalIds(state, overlap);
  assert.deepEqual(combined, ["BVnew", "BV1", "BV2", "BV3", "BV4"]);
  assert.equal(incrementalIds({ ...state, total: 6 }, overlap), null);
  assert.equal(incrementalIds(state, [records[1], records[3]]), null);
  const result = finishCheckpoint(state, "", combined);
  assert.equal(result.status, "updated");
  assert.equal(result.scannedPages, 2);
  assert.equal(result.lastFullAt, baseline.lastFullAt);
});

test("incremental update falls back to full verification for warnings or an old baseline", () => {
  const source = { kind: "uploads", uid: "12" };
  const baseline = finishCheckpoint(acceptPage(createCheckpoint(source), page(1, 1, 1, [{ bvid: "BV1" }])));
  assert.equal(createCheckpoint(source, { ...baseline, status: "warning" }, "incremental").mode, "full");
  assert.equal(createCheckpoint(source, { ...baseline, lastFullAt: Date.now() - 8 * 86400000 }, "incremental").mode, "full");
});

test("large creator-mode queue selects each eligible record only once and tracks per-creator counts", () => {
  const library = Array.from({ length: 100000 }, (_, i) => ({ bvid: `BV${i}`, uid: String(i % 1000) }));
  const feed = new RandomFeed(library, [], { mode: "creator" });
  const seen = new Set();
  while (feed.canLoad()) {
    for (const record of feed.nextBatch()) {
      assert.equal(seen.has(record.bvid), false);
      seen.add(record.bvid);
    }
  }
  assert.equal(seen.size, library.length);
  assert.equal(feed.countByUid.get("500"), 100);
});


test("unchanged head and total trigger a real historical verification, not an assumed suffix", () => {
  const source = { kind: "uploads", uid: "9" };
  const old = finishCheckpoint(acceptPage(createCheckpoint(source), page(1, 1, 3,
    [{ bvid: "BV1" }, { bvid: "BV2" }, { bvid: "BV3" }])));
  const current = createCheckpoint(source, old, "incremental");
  const first = [{ bvid: "BV1" }, { bvid: "BV2" }];
  const read = acceptPage(current, page(1, 2, 3, first));
  assert.equal(incrementalIds(read, first), null);
  const full = finishCheckpoint(acceptPage(read, page(2, 2, 3, [{ bvid: "BVnew" }])));
  assert.equal(full.status, "complete");
  assert.deepEqual(full.ids, ["BV1", "BV2", "BVnew"]);
});

test("unavailable videos are never recommended but reappearing records can return", () => {
  const feed = new RandomFeed([{ bvid: "BV1", uid: "1" }, { bvid: "BV2", uid: "1", unavailable: true }]);
  assert.equal(feed.nextBatch()[0].bvid, "BV1");
  assert.equal(feed.canLoad(), false);
  feed.addVideos([{ bvid: "BV2", uid: "1", unavailable: false }]);
  assert.equal(feed.nextBatch()[0].bvid, "BV2");
  feed.markUnavailable(["BV1"]);
  feed.reset();
  assert.deepEqual(feed.nextBatch().map(video => video.bvid), ["BV2"]);
});


test("all sources use a single BV pool and the collection selector respects global suppression", () => {
  const feed = new RandomFeed([
    { bvid: "BV1", uid: "1", sources: ["uploads:1", "folder:5"] },
    { bvid: "BV2", uid: "2", sources: ["collection:6"] },
    { bvid: "BV3", uid: "3", sources: ["folder:5"] }
  ], [], { listKeys: new Set(["folder:5", "collection:6"]) });
  const shown = () => feed.nextBatch().map(item => item.bvid).sort();
  assert.deepEqual(shown(), ["BV1", "BV2", "BV3"]);
  feed.reset({ scope: "uploads" });
  assert.deepEqual(shown(), ["BV1"]);
  feed.reset({ scope: "library", listKey: "folder:5" });
  assert.deepEqual(shown(), ["BV1", "BV3"]);
  feed.setCreatorEnabled("1", false);
  feed.reset({ scope: "all" });
  assert.deepEqual(shown(), ["BV2", "BV3"]);
});

test("removal drops upload-only videos and keeps the shared list membership", () => {
  const feed = new RandomFeed([
    { bvid: "A1", uid: "A" }, { bvid: "A2", uid: "A", sources: ["uploads:A", "folder:1"] },
    { bvid: "B1", uid: "B" }, { bvid: "B2", uid: "B" },
  ], [{ bvid: "B1", excluded: true, excludedAt: 1 }]);
  feed.setCreatorEnabled("A", false);
  assert.equal(feed.countByUid.get("A"), 2);
  assert.equal(feed.disabledCreators.has("A"), true);

  feed.applyRemoval({ deleted: new Set(["A1"]), retained: [{ bvid: "A2", uid: "A", sources: ["folder:1"] }] }, "A");
  assert.equal(feed.videos.has("A1"), false);
  assert.deepEqual(feed.videos.get("A2").sources, ["folder:1"]);
  assert.equal(feed.countByUid.get("A") || 0, 0);
  assert.equal(feed.disabledCreators.has("A"), false);
  assert.deepEqual([...feed.videos.keys()], ["A2", "B1", "B2"]);
  assert.equal(feed.history.has("B1"), true, "other UP's marks survive");
  assert.equal([...feed.history.keys()].some(id => id === "A1"), false);

  // Re-importing the same UID later starts from a clean slate.
  feed.addVideos([{ bvid: "A1", uid: "A" }]);
  assert.equal(feed.countByUid.get("A"), 1);
  feed.reset();
  assert.equal(feed.nextBatch().some(video => video.bvid === "B1"), false, "still respects remaining exclusions");
});

test("removeVideo drops a single video and its mark", () => {
  const feed = new RandomFeed(
    [{ bvid: "A1", uid: "A" }, { bvid: "A2", uid: "A" }],
    [{ bvid: "A2", excluded: true, excludedAt: 1 }],
  );
  feed.applyRemoval({ deleted: new Set(["A2"]), retained: [] });
  assert.equal(feed.videos.has("A2"), false);
  assert.equal(feed.history.has("A2"), false);
  assert.equal(feed.countByUid.get("A"), 1);
  assert.equal(feed.canLoad(), true);
});
