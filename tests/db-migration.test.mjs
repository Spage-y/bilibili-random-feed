import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { exportUids, validateBackup } from "../backup-core.mjs";
import { createCheckpoint, acceptPage, finishCheckpoint } from "../sync-core.mjs";

const dbCode = (await readFile(new URL("../db.js", import.meta.url), "utf8")).replace(/^export \{.*\};\s*$/m, "");
const themeCode = await readFile(new URL("../theme.js", import.meta.url), "utf8");

function mockedDatabase() {
  const creators = new Map([["100", { uid: "100", name: "Existing creator" }]]);
  const videos = new Map([["BV_EXISTING", { bvid: "BV_EXISTING", uid: "100", title: "Existing video" }]]);
  const meta = new Map([["lastSync", { complete: true }]]);
  const stores = new Map([["creators", creators], ["videos", videos], ["meta", meta]]);
  const database = {
    objectStoreNames: { contains: name => stores.has(name) },
    createObjectStore(name) {
      assert.equal(stores.has(name), false);
      stores.set(name, new Map());
      return { createIndex() {} };
    }
  };
  const request = { result: database };
  const context = vm.createContext({ indexedDB: { open(name, version) {
    assert.equal(name, "bilibili-random-feed");
    assert.equal(version, 3);
    return request;
  } } });
  vm.runInContext(dbCode, context);
  return { stores, creators, videos, meta, request, context };
}

test("v1 database upgrade creates new stores without replacing the three existing stores", () => {
  const mock = mockedDatabase();
  mock.request.onupgradeneeded();
  assert.equal(mock.stores.get("creators"), mock.creators);
  assert.equal(mock.stores.get("videos"), mock.videos);
  assert.equal(mock.stores.get("meta"), mock.meta);
  assert.equal(mock.creators.get("100").name, "Existing creator");
  assert.equal(mock.videos.get("BV_EXISTING").title, "Existing video");
  assert.equal(mock.stores.has("syncStates"), true);
  assert.equal(mock.stores.has("history"), true);
  assert.equal(mock.stores.has("recovery"), true);
});

test("updating a suppression flag preserves legacy history fields", async () => {
  const { context } = mockedDatabase();
  const records = new Map([["BV1", { bvid: "BV1", watched: true, watchedAt: 123, excluded: true }]]);
  const store = {
    get(key) {
      const request = { result: records.get(key) };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
    put(record) { records.set(record.bvid, record); }
  };
  context.upsertRecords(store, "history", [{ bvid: "BV1", excludedAt: 456 }]);
  await Promise.resolve();
  assert.equal(records.get("BV1").watched, true);
  assert.equal(records.get("BV1").watchedAt, 123);
  assert.equal(records.get("BV1").excludedAt, 456);
  assert.equal(records.get("BV1").excluded, true);
});

test("re-importing a creator preserves their recommendation switch", async () => {
  const { context } = mockedDatabase();
  const records = new Map([["100", { uid: "100", name: "Old name", recommendEnabled: false, manual: true, followingAccounts: ["1"] }]]);
  const store = {
    get(key) {
      const request = { result: records.get(key) };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
    put(record) { records.set(record.uid, record); }
  };
  context.upsertRecords(store, "creators", [{ uid: "100", name: "New name", followingAccounts: ["2"] }]);
  await Promise.resolve();
  assert.equal(records.get("100").recommendEnabled, false);
  assert.equal(records.get("100").name, "New name");
  assert.equal(records.get("100").manual, true);
  assert.equal(JSON.stringify(records.get("100").followingAccounts), JSON.stringify(["1", "2"]));
});

test("theme initialization uses a saved theme before the system preference", () => {
  for (const [saved, systemDark, expected] of [["light", true, "light"], ["dark", false, "dark"], [null, true, "dark"], [null, false, "light"]]) {
    const document = { documentElement: { dataset: {} } };
    vm.runInNewContext(themeCode, { document, localStorage: { getItem: () => saved }, matchMedia: () => ({ matches: systemDark }) });
    assert.equal(document.documentElement.dataset.theme, expected);
  }
});

function installTransactions(mock) {
  mock.request.result.transaction = (names, mode) => {
    names = Array.isArray(names) ? names : [names];
    const staged = new Map(names.map(name => [name, new Map(mock.stores.get(name))]));
    let aborted = false;
    const request = value => {
      const req = { result: value };
      queueMicrotask(() => { if (!aborted) req.onsuccess?.(); });
      return req;
    };
    function cursorRequest(store, entries) {
      const req = {};
      let position = 0;
      function step() {
        if (aborted) return;
        const entry = entries[position++];
        req.result = entry ? {
          primaryKey: entry[0], value: entry[1],
          continue: () => queueMicrotask(step),
          update: record => { store.set(entry[0], record); }
        } : null;
        req.onsuccess?.();
      }
      queueMicrotask(step);
      return req;
    }
    const transaction = {
      objectStore(name) {
        const store = staged.get(name);
        return {
          get: key => request(store.get(key)),
          getAll: () => request([...store.values()]),
          getAllKeys: () => request([...store.keys()]),
          openCursor: () => cursorRequest(store, [...store.entries()]),
          index: () => ({
            openCursor: uid => cursorRequest(store, [...store.entries()].filter(([, row]) => row.uid === uid)),
            getAll: uid => request([...store.values()].filter(row => row.uid === uid))
          }),
          delete: key => store.delete(key),
          clear: () => store.clear(),
          put(record, key) {
            if (record?.bvid === "BV_FAIL") throw new Error("Simulated data write error");
            const primary = name === "recovery" ? JSON.stringify([record.store, record.key])
              : key ?? (name === "videos" || name === "history" ? record.bvid : name === "syncStates" ? record.key : record.uid);
            store.set(primary, record);
          }
        };
      },
      abort() {
        aborted = true;
        queueMicrotask(() => transaction.onabort?.());
      }
    };
    setImmediate(() => {
      if (aborted) return;
      if (mode === "readwrite") {
        for (const [name, store] of staged) mock.stores.set(name, store);
      }
      transaction.oncomplete?.();
    });
    return transaction;
  };
}

test("full backup reads all stores and restoration atomically keeps a downloadable recovery snapshot", async () => {
  const mock = mockedDatabase();
  mock.request.onupgradeneeded();
  mock.stores.get("history").set("BV_EXISTING", { bvid: "BV_EXISTING", excluded: true });
  installTransactions(mock);
  mock.request.onsuccess();
  const backup = await mock.context.exportDatabase();
  assert.equal(backup.creators.length, 1);
  assert.equal(backup.videos[0].bvid, "BV_EXISTING");
  assert.equal(backup.history[0].excluded, true);
  assert.equal(backup.meta[0][0], "lastSync");
  const replacement = { ...backup, creators: [{ uid: "200" }], videos: [], history: [], syncStates: [], meta: [] };
  await mock.context.restoreDatabase(replacement, { theme: "dark" });
  assert.deepEqual([...mock.stores.get("creators").keys()], ["200"]);
  assert.equal(mock.stores.get("videos").size, 0);
  assert.equal(mock.stores.get("meta").size, 0);
  const recovery = await mock.context.exportRecoveryDatabase();
  assert.equal(recovery.data.creators[0].uid, "100");
  assert.equal(recovery.data.videos[0].bvid, "BV_EXISTING");
  assert.equal(recovery.data.history[0].excluded, true);
  assert.equal(recovery.settings.theme, "dark");
  await assert.rejects(mock.context.restoreDatabase({ ...replacement, creators: [{ uid: "300" }], videos: [{ bvid: "BV_FAIL" }] }));
  assert.deepEqual([...mock.stores.get("creators").keys()], ["200"]);
  assert.equal(mock.stores.get("videos").size, 0);
  assert.equal((await mock.context.exportRecoveryDatabase()).data.creators[0].uid, "100");
});

test("only a complete full upload scan marks missing ordinary videos unavailable and reappearing videos become available", async () => {
  const mock = mockedDatabase();
  mock.request.onupgradeneeded();
  const videos = mock.stores.get("videos");
  videos.set("BV_MISSING", { bvid: "BV_MISSING", uid: "100", sources: ["uploads:100"] });
  videos.set("BV_COLLECTION", { bvid: "BV_COLLECTION", uid: "100", sources: ["collection:100"] });
  videos.set("BV_OTHER", { bvid: "BV_OTHER", uid: "200" });
  installTransactions(mock);
  mock.request.onsuccess();
  const state = { key: "uploads:100", kind: "uploads", uid: "100", status: "complete", scannedPages: 1, pages: 1, ids: ["BV_EXISTING"], updatedAt: 123 };
  await mock.context.commitPage({ ...state, status: "warning" }, [{ uid: "100", bvid: "BV_EXISTING", title: "test" }]);
  assert.equal(mock.stores.get("videos").get("BV_MISSING").unavailable, undefined);
  const removed = await mock.context.commitPage(state, [{ uid: "100", bvid: "BV_EXISTING", title: "test" }]);
  assert.equal(JSON.stringify(removed), JSON.stringify(["BV_MISSING"]));
  assert.equal(mock.stores.get("videos").get("BV_MISSING").unavailable, true);
  assert.equal(mock.stores.get("videos").get("BV_COLLECTION").unavailable, undefined);
  assert.equal(mock.stores.get("videos").get("BV_OTHER").unavailable, undefined);
  await mock.context.commitPage({ ...state, ids: ["BV_MISSING", "BV_EXISTING"] }, [{ uid: "100", bvid: "BV_MISSING", title: "restored" }]);
  assert.equal(mock.stores.get("videos").get("BV_MISSING").unavailable, false);
});


test("list synchronization keeps overlapping memberships and removes only vanished list entries", async () => {
  const mock = mockedDatabase();
  mock.request.onupgradeneeded();
  installTransactions(mock);
  mock.request.onsuccess();
  const list = { kind: "folder", id: "5", key: "folder:5", status: "complete", pages: 1, scannedPages: 1, updatedAt: 123 };
  const shared = { bvid: "BV_EXISTING", uid: "100", title: "shared" };
  const unique = { bvid: "BV_UNIQUE", uid: "200", title: "unique" };
  await mock.context.commitPage({ ...list, ids: [shared.bvid, unique.bvid] }, [shared, unique]);
  assert.equal(mock.stores.get("creators").has("200"), false);
  assert.deepEqual([...mock.stores.get("videos").get(shared.bvid).sources], ["uploads:100", "folder:5"]);
  await mock.context.commitPage({ ...list, ids: [] }, [], [], [shared.bvid, unique.bvid]);
  assert.deepEqual([...mock.stores.get("videos").get(shared.bvid).sources], ["uploads:100"]);
  assert.equal(mock.stores.get("videos").get(unique.bvid).unavailable, true);
});

test("removal preserves account snapshots and shared videos without restoring the creator from backup", async () => {
  const mock = mockedDatabase();
  mock.request.onupgradeneeded();
  installTransactions(mock);
  mock.request.onsuccess();
  const db = mock.context;
  const page = (source, records) => finishCheckpoint(acceptPage(createCheckpoint(source), {
    page: 1, pages: 1, total: records.length, records, fingerprint: "page"
  }));
  const following = [{ uid: "100", name: "Old" }, { uid: "200", name: "Other" }];
  const follow = page({ kind: "following", uid: "90" }, following);
  await db.commitPage(follow, following);
  const shared = { uid: "100", bvid: "BV_SHARED", title: "Shared" };
  const upload = { uid: "100", bvid: "BV_EXISTING", title: "Upload" };
  await db.commitPage(page({ kind: "uploads", uid: "100" }, [upload, shared]), [upload, shared]);
  await db.commitPage(page({ kind: "folder", id: "5" }, [shared]), [shared]);
  await db.commitPage(page({ kind: "collection", id: "6" }, [shared]), [shared]);
  await db.writeRecords("history", [{ bvid: upload.bvid, excluded: true }, { bvid: shared.bvid, excluded: true }]);
  const changes = await db.removeRecords({ uid: "100" });
  assert.deepEqual([...changes.deleted], [upload.bvid]);
  assert.deepEqual([...changes.retained[0].sources], ["folder:5", "collection:6"]);
  const data = await db.exportDatabase();
  assert.equal(data.creators.some(row => row.uid === "100"), false);
  assert.equal(data.videos.length, 1);
  assert.equal(data.history.length, 1);
  assert.equal(data.history[0].bvid, shared.bvid);
  assert.equal(data.syncStates.some(state => state.key === "uploads:100"), false);
  for (const scope of ["all", "pending"]) {
    assert.equal(exportUids(scope, data.creators, data.syncStates, "90"), "200");
  }
  assert.equal(exportUids("following", data.creators, data.syncStates, "90"), "100\r\n200");
  const backup = validateBackup(JSON.parse(JSON.stringify({ format: "bilibili-random-feed-backup", version: 1, data })));
  await db.restoreDatabase(backup.data);
  assert.equal(mock.stores.get("creators").has("100"), false);
  await db.commitPage(follow, following);
  await db.commitPage(follow, following);
  assert.equal(mock.stores.get("creators").size, 2);
  assert.equal(mock.stores.get("creators").get("100").libraryOnly, false);
  await db.commitPage(page({ kind: "uploads", uid: "100" }, [shared]), [shared]);
  assert.equal(mock.stores.get("videos").size, 1);
  assert.deepEqual([...mock.stores.get("videos").get(shared.bvid).sources], ["folder:5", "collection:6", "uploads:100"]);
  await db.removeRecords({ bvid: shared.bvid });
  const after = await db.exportDatabase();
  assert.deepEqual([...after.syncStates].map(state => state.key), ["following:90"]);
  validateBackup({ format: "bilibili-random-feed-backup", version: 1, data: after });
});

test("a failed shared video update rolls back creator removal and its upload checkpoint", async () => {
  const mock = mockedDatabase();
  mock.request.onupgradeneeded();
  mock.stores.get("videos").set("BV_FAIL", { bvid: "BV_FAIL", uid: "100", sources: ["uploads:100", "folder:3"] });
  mock.stores.get("syncStates").set("uploads:100", { key: "uploads:100", kind: "uploads", ids: ["BV_EXISTING"] });
  installTransactions(mock);
  mock.request.onsuccess();
  await assert.rejects(mock.context.removeRecords({ uid: "100" }), /Simulated data write error/);
  assert.equal(mock.stores.get("creators").has("100"), true);
  assert.equal(mock.stores.get("videos").size, 2);
  assert.equal(mock.stores.get("syncStates").has("uploads:100"), true);
});
