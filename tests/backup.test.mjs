import test from "node:test";
import assert from "node:assert/strict";
import { creatorOrigins, exportUids, validateBackup } from "../backup-core.mjs";
import { createCheckpoint, acceptPage, finishCheckpoint } from "../sync-core.mjs";

const creators = [{ uid: "1", manual: true }, { uid: "2" }, { uid: "3", followingAccounts: ["100"] }];
const follow = finishCheckpoint(acceptPage(createCheckpoint({ kind: "following", uid: "100" }), {
  page: 1, pages: 1, total: 2, records: [{ uid: "1" }, { uid: "2" }], fingerprint: "1|2"
}));
const interruptedFollow = finishCheckpoint(createCheckpoint({ kind: "following", uid: "100" }, follow), "同步已停止");
const uploads = finishCheckpoint(acceptPage(createCheckpoint({ kind: "uploads", uid: "1" }), {
  page: 1, pages: 1, total: 2, records: [{ bvid: "BV1" }], fingerprint: "BV1"
}));

test("TXT exports distinct imported, unfinished and last completed following lists", () => {
  const states = [interruptedFollow, uploads];
  assert.equal(exportUids("all", creators, states), "1\r\n2\r\n3");
  assert.equal(exportUids("pending", creators, states), "2\r\n3");
  assert.equal(exportUids("following", creators, states, "100"), "1\r\n2");
  assert.throws(() => exportUids("following", creators, states, "99"));
  const origins = creatorOrigins(creators, states);
  assert.equal(origins.get("1").manual, true);
  assert.equal(origins.get("1").accounts.has("100"), true);
  assert.equal(origins.get("2").accounts.has("100"), true);
});

test("backup validation accepts complete data and rejects invalid or duplicate records before restoration", () => {
  const backup = {
    format: "bilibili-random-feed-backup", version: 1,
    data: { creators, videos: [{ bvid: "BV1", uid: "1", title: "test" }], history: [{ bvid: "BV1", excluded: true }],
      syncStates: [interruptedFollow, uploads], meta: [["feedPreferences", { mode: "creator" }]] }
  };
  assert.deepEqual(validateBackup(JSON.parse(JSON.stringify(backup))).data, JSON.parse(JSON.stringify(backup)).data);
  assert.throws(() => validateBackup({ ...backup, version: 99 }));
  assert.throws(() => validateBackup({ ...backup, data: { ...backup.data, creators: [...creators, creators[0]] } }));
  assert.throws(() => validateBackup({ ...backup, data: { ...backup.data, syncStates: [{ ...uploads, key: "upload:1" }] } }));
});


test("restore rejects malformed fields and inconsistent checkpoint references before replacing data", () => {
  const base = {
    format: "bilibili-random-feed-backup", version: 1,
    data: { creators, videos: [{ uid: "1", bvid: "BV1", title: "test" }], syncStates: [uploads], history: [], meta: [] }
  };
  for (const fields of [{ sources: {} }, { author: { toString: null } }, { unavailable: "false" }]) {
    assert.throws(() => validateBackup({ ...base, data: { ...base.data, videos: [{ ...base.data.videos[0], ...fields }] } }));
  }
  assert.throws(() => validateBackup({ ...base, data: { ...base.data, syncStates: [{ ...uploads, ids: ["BVforgotten"] }] } }));
  assert.throws(() => validateBackup({ ...base, data: { ...base.data, syncStates: [{ ...uploads, pageFingerprints: {} }] } }));
  assert.throws(() => validateBackup({ ...base, settings: { launcherPosition: { edge: "left", offset: 10 } } }));
});


test("the selected list and its checkpoint survive backup validation without becoming a creator", () => {
  const list = { kind: "collection", id: "5", key: "collection:5", title: "教程", owner: "1", ownerName: "作者", count: 1, created: false };
  const state = finishCheckpoint(acceptPage(createCheckpoint({ kind: list.kind, id: list.id }), {
    page: 1, pages: 1, total: 1, records: [{ bvid: "BV1" }], fingerprint: "BV1"
  }));
  const data = { creators: [], videos: [{ uid: "1", bvid: "BV1", title: "test", sources: [list.key] }],
    syncStates: [state], history: [], meta: [["libraryCatalog", { account: "100", lists: [list] }],
      ["feedPreferences", { scope: "library", listKey: list.key, mode: "video" }]] };
  const backup = { format: "bilibili-random-feed-backup", version: 1, data };
  assert.doesNotThrow(() => validateBackup(JSON.parse(JSON.stringify(backup))));
  list.recommendEnabled = false;
  assert.doesNotThrow(() => validateBackup(JSON.parse(JSON.stringify(backup))));
  list.recommendEnabled = "false";
  assert.throws(() => validateBackup(backup), /收藏列表/);
  assert.equal(exportUids("all", [{ uid: "1", libraryOnly: true }], [state]), "");
});
