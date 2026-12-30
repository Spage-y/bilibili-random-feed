const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("bilibili-random-feed", 3);
  request.onupgradeneeded = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains("creators")) db.createObjectStore("creators", { keyPath: "uid" });
    if (!db.objectStoreNames.contains("videos")) {
      const videos = db.createObjectStore("videos", { keyPath: "bvid" });
      videos.createIndex("uid", "uid");
    }
    if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
    if (!db.objectStoreNames.contains("syncStates")) db.createObjectStore("syncStates", { keyPath: "key" });
    if (!db.objectStoreNames.contains("history")) db.createObjectStore("history", { keyPath: "bvid" });
    if (!db.objectStoreNames.contains("recovery")) db.createObjectStore("recovery", { keyPath: ["store", "key"] });
  };
  request.onsuccess = () => {
    const db = request.result;
    db.onversionchange = () => db.close();
    resolve(db);
  };
  request.onerror = () => reject(request.error);
  request.onblocked = () => reject(new Error("数据库升级被旧版页面阻塞。请等待旧版同步完成并关闭旧版推荐页面。"));
});

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error("数据库事务已取消"));
    transaction.onerror = () => reject(transaction.error || new Error("数据库事务失败"));
  });
}

function upsertRecords(store, name, records) {
  for (const record of records) {
    if (name === "creators") {
      const request = store.get(record.uid);
      request.onsuccess = () => {
        const old = request.result || {};
        store.put({
          ...old, ...record,
          name: record.libraryOnly && old.name ? old.name : record.name || old.name || record.uid,
          libraryOnly: record.manual || record.followingAccounts?.length ? false
            : old.uid ? old.libraryOnly === true : record.libraryOnly === true,
          followingAccounts: [...new Set([...(Array.isArray(old.followingAccounts) ? old.followingAccounts : []), ...(record.followingAccounts || [])])]
        });
      };
    } else if (name === "videos" || name === "history") {
      const request = store.get(record.bvid);
      request.onsuccess = () => {
        const old = request.result || {};
        const merged = { ...old, ...record };
        if (name === "videos") {
          // A video can occur in several collections and ordinary submissions.
          const previous = Array.isArray(old.sources) && old.sources.length ? old.sources
            : old.uid && !old.unavailable ? ["uploads:" + old.uid] : [];
          merged.sources = [...new Set([...previous, ...(record.sources || [])])];
          for (const field of ["author", "cover", "published", "duration"]) {
            if (!record[field] && old[field]) merged[field] = old[field];
          }
        }
        store.put(merged);
      };
    } else {
      store.put(record);
    }
  }
}

async function writeRecords(name, records) {
  const db = await database;
  const transaction = db.transaction(name, "readwrite");
  const done = transactionDone(transaction);
  upsertRecords(transaction.objectStore(name), name, records);
  await done;
}

async function writeCheckpoint(checkpoint) {
  await writeRecords("syncStates", [checkpoint]);
}

async function commitPage(checkpoint, records, removedSources = [], previousIds = []) {
  const db = await database;
  const storeName = checkpoint.kind === "following" ? "creators" : "videos";
  const names = [...new Set([storeName, "creators", "syncStates"])];
  const transaction = db.transaction(names, "readwrite");
  const done = transactionDone(transaction);
  const data = storeName === "videos"
    ? records.map(record => ({ ...record, sources: [checkpoint.key], unavailable: false, unavailableAt: null }))
    : records.map(record => ({ ...record, followingAccounts: [checkpoint.uid] }));
  upsertRecords(transaction.objectStore(storeName), storeName, data);
  if (checkpoint.kind === "uploads" && records.length) {
    upsertRecords(transaction.objectStore("creators"), "creators", [{ uid: checkpoint.uid, name: records[0].author }]);
  }
  // A full scan can remove one membership without hiding a video in another list.
  const unavailable = [];
  if (storeName === "videos" && checkpoint.status === "complete" && checkpoint.scannedPages === checkpoint.pages) {
    const seen = new Set(checkpoint.ids);
    const store = transaction.objectStore("videos");
    function removeMissing(video) {
      if (!video || seen.has(video.bvid) || video.unavailable) return;
      const sources = video.sources?.length ? video.sources : ["uploads:" + video.uid];
      if (!sources.includes(checkpoint.key)) return;
      const remaining = sources.filter(key => key !== checkpoint.key);
      const updated = { ...video, sources: remaining, unavailable: !remaining.length,
        unavailableAt: remaining.length ? null : checkpoint.updatedAt };
      store.put(updated);
      if (updated.unavailable) unavailable.push(video.bvid);
      removedSources.push(updated);
    }
    if (checkpoint.kind === "uploads") {
      const request = store.index("uid").openCursor(checkpoint.uid);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        removeMissing(cursor.value);
        cursor.continue();
      };
    } else {
      for (const id of previousIds) {
        if (seen.has(id)) continue;
        const request = store.get(id);
        request.onsuccess = () => removeMissing(request.result);
      }
    }
  }
  transaction.objectStore("syncStates").put(checkpoint);
  await done;
  return unavailable;
}

async function readAll(name) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db.transaction(name, "readonly").objectStore(name).getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function countRecords(name) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db.transaction(name, "readonly").objectStore(name).count();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Keep the raw following checkpoint intact for pagination and count validation.
async function removeRecords({ uid, bvid }) {
  const db = await database;
  const transaction = db.transaction(["creators", "videos", "history", "syncStates"], "readwrite");
  const done = transactionDone(transaction);
  const creators = transaction.objectStore("creators");
  const videos = transaction.objectStore("videos");
  const history = transaction.objectStore("history");
  const states = transaction.objectStore("syncStates");
  const deleted = new Set();
  const retained = [];
  try {
    const [records, checkpoints] = await Promise.all([
      uid ? requestResult(videos.index("uid").getAll(uid)) : [],
      requestResult(states.getAll())
    ]);
    if (uid) {
      creators.delete(uid);
      states.delete("uploads:" + uid);
      for (const video of records) {
        const sources = (video.sources || []).filter(key => key !== "uploads:" + uid);
        if (sources.length) {
          const shared = { ...video, sources };
          videos.put(shared);
          retained.push(shared);
        } else deleted.add(video.bvid);
      }
    } else deleted.add(bvid);

    for (const id of deleted) {
      videos.delete(id);
      history.delete(id);
    }
    // A deleted BV must not leave a dangling reference in a restorable backup.
    for (const state of checkpoints) {
      if (state.kind === "following") continue;
      if ([state.ids, state.baselineIds, state.lastCompleteIds].some(ids => ids?.some(id => deleted.has(id)))) {
        states.delete(state.key);
      }
    }
  } catch (error) {
    try { transaction.abort(); } catch { /* Already aborted. */ }
    await done.catch(() => {});
    throw error;
  }
  await done;
  return { deleted, retained };
}

async function writeMeta(key, value) {
  const db = await database;
  const transaction = db.transaction("meta", "readwrite");
  const done = transactionDone(transaction);
  transaction.objectStore("meta").put(value, key);
  await done;
}

async function readMeta(key) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db.transaction("meta").objectStore("meta").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const backupStores = ["creators", "videos", "syncStates", "history", "meta"];

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function exportDatabase() {
  const db = await database;
  const transaction = db.transaction(backupStores, "readonly");
  const done = transactionDone(transaction);
  const reads = backupStores.map(async name => {
    const store = transaction.objectStore(name);
    if (name === "meta") {
      const [keys, values] = await Promise.all([requestResult(store.getAllKeys()), requestResult(store.getAll())]);
      return [name, keys.map((key, index) => [key, values[index]])];
    }
    return [name, await requestResult(store.getAll())];
  });
  const [entries] = await Promise.all([Promise.all(reads), done]);
  return Object.fromEntries(entries);
}

async function restoreDatabase(data, settings = {}) {
  const db = await database;
  const transaction = db.transaction([...backupStores, "recovery"], "readwrite");
  const done = transactionDone(transaction);
  const recovery = transaction.objectStore("recovery");
  const failureHandled = done.catch(() => {});
  try {
    recovery.clear();
    recovery.put({ store: "settings", key: "snapshot", value: { settings, exportedAt: new Date().toISOString() } });
    // Each stored row is copied to the recovery store before its original store
    // is cleared. The entire operation is atomic, including the recovery copy.
    const copies = Promise.all(backupStores.map(name => new Promise((resolve, reject) => {
      const store = transaction.objectStore(name);
      const request = store.openCursor();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        try {
          const cursor = request.result;
          if (cursor) {
            recovery.put({ store: name, key: cursor.primaryKey, value: cursor.value });
            cursor.continue();
            return;
          }
          store.clear();
          for (const record of data[name]) {
            if (name === "meta") store.put(record[1], record[0]);
            else store.put(record);
          }
          resolve();
        } catch (error) {
          reject(error);
          transaction.abort();
        }
      };
    })));
    await Promise.race([copies, done]);
  } catch (error) {
    try { transaction.abort(); } catch { /* Already aborted. */ }
    await failureHandled;
    throw error;
  }
  await done;
}

async function exportRecoveryDatabase() {
  const rows = await readAll("recovery");
  const metadata = rows.find(row => row.store === "settings" && row.key === "snapshot");
  if (!metadata) return null;
  const data = Object.fromEntries(backupStores.map(name => [name, []]));
  for (const row of rows) {
    if (row.store === "settings") continue;
    if (row.store === "meta") data.meta.push([row.key, row.value]);
    else data[row.store]?.push(row.value);
  }
  return { data, ...metadata.value };
}

export { writeRecords, readAll, countRecords, writeMeta, readMeta, writeCheckpoint, commitPage, exportDatabase, restoreDatabase, exportRecoveryDatabase, removeRecords };
