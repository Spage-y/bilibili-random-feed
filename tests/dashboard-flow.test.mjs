import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as sync from "../sync-core.mjs";
import * as backup from "../backup-core.mjs";
import { RandomFeed, FEED_BATCH_SIZE } from "../feed-core.mjs";
import { feedWindow } from "../feed-window.mjs";

const html = await readFile(new URL("../dashboard.html", import.meta.url), "utf8");
const code = (await readFile(new URL("../dashboard.js", import.meta.url), "utf8")).replace(/^import .+;\r?\n/gm, "");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

class Element {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.handlers = {};
    this.value = "";
    this.clientWidth = 1000;
    this.style = { setProperty() {} };
  }
  getBoundingClientRect() { return { top: 0 }; }
  setAttribute(name, value) { (this.attributes ||= {})[name] = value; }
  addEventListener(type, handler) { this.handlers[type] = handler; }
  querySelectorAll() { return []; }
  append(...items) { this.children.push(...items.flatMap(item => item.fragment ? item.children : [item])); }
  replaceChildren(...items) { this.children = []; this.append(...items); }
  closest() { return this; }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

function page(uid, number, pages, total, ids) {
  return { ready: true, page: number, pages, total,
    records: ids.map(bvid => ({ uid, bvid, title: bvid })), fingerprint: ids.join("|") };
}

async function harness(fixtures, initialStates = [], { account = "100", duplicate = false, libraryRead, meta = new Map(), videos = [] } = {}) {
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map(match => match[1]);
  const elements = new Map(ids.map(id => [id, new Element()]));
  elements.get("creatorSort").value = "name";
  const panels = [...html.matchAll(/data-panel="([^"]+)"/g)].map(match => {
    const button = new Element();
    button.dataset.panel = match[1];
    return button;
  });
  elements.get("manageDialog").querySelectorAll = selector => selector === "[data-panel]" ? panels : [];
  const tabs = new Map();
  const commits = [];
  const opened = [];
  let nextTab = 0;
  let simulatedTime = Date.now();
  const win = {
    scrollY: 0,
    calls: [],
    handlers: {},
    scrollTo(options) { this.calls.push(options); },
    addEventListener(type, handler) { this.handlers[type] = handler; }
  };
  class TestDate extends Date { static now() { return simulatedTime += 1000; } }
  const db = {
    creators: new Map(Object.keys(fixtures).map(uid => [uid, { uid }])),
    videos: new Map(videos.map(row => [row.bvid, row])), history: new Map(),
    syncStates: new Map(initialStates.map(state => [state.key, state]))
  };
  for (const state of initialStates) {
    for (const bvid of state.ids) db.videos.set(bvid, { bvid, uid: state.uid, title: bvid });
    for (const record of state.history || []) db.history.set(record.bvid, record);
  }
  async function writeRecords(name, records) {
    for (const record of records) {
      const key = record.uid ?? record.bvid ?? record.key;
      db[name].set(key, { ...db[name].get(key), ...structuredClone(record) });
    }
  }
  async function writeCheckpoint(state) {
    db.syncStates.set(state.key, structuredClone(state));
  }
  const env = {
    Image: Element,
    ...sync, ...backup, RandomFeed, FEED_BATCH_SIZE, feedWindow,
    writeRecords, writeCheckpoint,
    readAll: async name => structuredClone([...db[name].values()]),
    countRecords: async name => db[name].size,
    removeRecords: async ({ uid, bvid }) => {
      const deleted = new Set();
      if (uid) {
        db.creators.delete(uid);
        db.syncStates.delete("uploads:" + uid);
        for (const video of db.videos.values()) if (video.uid === uid) deleted.add(video.bvid);
      } else deleted.add(bvid);
      for (const id of deleted) {
        db.videos.delete(id);
        db.history.delete(id);
      }
      return { deleted, retained: [] };
    },
    writeMeta: async (key, value) => meta.set(key, structuredClone(value)),
    readMeta: async key => structuredClone(meta.get(key)),
    commitPage: async (state, records) => {
      commits.push([state.uid, state.scannedPages]);
      for (const row of records) db.videos.set(row.bvid, structuredClone(row));
      await writeCheckpoint(state);
      return [];
    },
    exportDatabase: async () => ({}), restoreDatabase: async () => {}, exportRecoveryDatabase: async () => null,
    document: {
      documentElement: { dataset: { theme: "dark" } }, body: new Element(),
      createElement: () => new Element(),
      createDocumentFragment() { const fragment = new Element(); fragment.fragment = true; return fragment; },
      getElementById(id) { assert.ok(elements.has(id), `Unknown HTML id: ${id}`); return elements.get(id); },
      addEventListener() {}
    },
    chrome: {
      storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } },
      runtime: {
        sendMessage: async message => {
          if (message.type.endsWith("tempOpen")) {
            const uid = message.kind === "home" ? "" : message.uid;
            const id = ++nextTab;
            opened.push(uid || "home");
            tabs.set(id, { uid, page: 1 });
            return { ok: true, id };
          }
          if (message.type.endsWith("tempClose")) tabs.delete(message.tabId);
          return { ok: true };
        }
      },
      tabs: {
        get: async id => {
          const tab = tabs.get(id);
          if (!tab) throw new Error("No tab");
          const fixture = fixtures[tab.uid];
          if (fixture?.[tab.page - 1]?.redirected) return { status: "complete" };
          return { status: "complete", url: `https://space.bilibili.com/${tab.uid}/upload/video` };
        },
        create: async ({ url, active }) => {
          assert.equal(active, false);
          const uid = new URL(url).pathname.split("/")[1];
          opened.push(uid);
          const id = ++nextTab;
          tabs.set(id, { uid, page: 1 });
          return { id };
        },
        remove: async id => { tabs.delete(id); },
        sendMessage: async (id, message) => {
          const tab = tabs.get(id);
          if (message.type.endsWith("libraryRead")) return { data: libraryRead(message.request) };
          if (message.type.endsWith("detect")) return { uid: account };
          const fixture = fixtures[tab.uid] || [];
          if (message.type.endsWith("advance")) {
            tab.page++;
            return { ok: true };
          }
          return fixture[tab.page - 1] || { ready: false, detail: "模拟网页无法加载" };
        }
      }
    },
    location: { search: "" }, navigator: { onLine: true, locks: { request: async (name, _opts, task) => task(name.endsWith("-dashboard") && duplicate ? null : {}) } },
    Date: TestDate, setTimeout: (callback, delay) => {
      if (delay !== 8000) queueMicrotask(callback);
      return 1;
    },
    clearTimeout() {}, requestAnimationFrame() {},
    IntersectionObserver: class { observe() {} },
    window: win, innerWidth: 1200, innerHeight: 800
  };
  const fn = new AsyncFunction(...Object.keys(env),
    code + "\nreturn { syncPages, syncUploads, syncImported, runJob, parseUids, showPanel, renderCreatorManager, openManager, updateScrollFab, detectAccount, renderVideoWindow, loadMore, makeVideoCard };");
  const app = await fn(...Object.values(env));
  assert.equal(elements.get("manageOpen").disabled, duplicate, "dashboard initialization must respect exclusive ownership");
  return { app, db, opened, commits, elements, win };
}

test("cached Bilibili covers use HTTPS and reject untrusted sources", async () => {
  const { app } = await harness({});
  const video = { bvid: "BV1234567890", title: "示例", uid: "20" };
  const path = "i2.hdslb.com/bfs/archive/demo.jpg";
  for (const prefix of ["http://", "https://", "//"]) {
    const card = app.makeVideoCard({ ...video, cover: prefix + path });
    const [placeholder, image] = card.children[0].children;
    assert.equal(image.src, "https://" + path);
    image.onload();
    assert.equal(placeholder.hidden, true);
  }
  for (const cover of ["", "https://hdslb.com.example.com/a.jpg", "http://hdslb.com@evil.org/a.jpg",
    "//evil.org/a.jpg", "javascript:alert(1)", "data:image/png;base64,AAAA"]) {
    const card = app.makeVideoCard({ ...video, cover });
    assert.equal(card.children[0].children.length, 1);
  }
});

test("dashboard bulk sync persists a warning, continues after a failed UP and completes the next UP", async () => {
  const fixture = {
    "11": [page("11", 1, 1, 175, ["BV111"])],
    "12": [],
    "13": [page("13", 1, 1, 1, ["BV131"])]
  };
  const { app, db, opened, elements } = await harness(fixture);
  await app.runJob(signal => app.syncUploads(["11", "12", "13"], signal));
  assert.deepEqual(opened, ["11", "12", "13"], elements.get("status").textContent);
  assert.equal(db.syncStates.get("uploads:11").status, "warning");
  assert.equal(db.syncStates.get("uploads:12").status, "error");
  assert.equal(db.syncStates.get("uploads:13").status, "complete");
  assert.match(elements.get("status").textContent, /完整核对 1 位，增量更新 0 位，数量差异 1 位，失败 1 位/);
  assert.deepEqual(app.parseUids("11\n12,13"), ["11", "12", "13"]);
});

test("dashboard resume navigates saved pages without recommitting them", async () => {
  const first = page("21", 1, 3, 3, ["BV211"]);
  const second = page("21", 2, 3, 3, ["BV212"]);
  const saved = sync.finishCheckpoint(sync.acceptPage(sync.acceptPage(sync.createCheckpoint({ kind: "uploads", uid: "21" }), first), second), "同步已停止");
  const { app, commits, db, elements } = await harness({
    "21": [first, second, page("21", 3, 3, 3, ["BV213"])]
  }, [saved]);
  await app.runJob(signal => app.syncUploads(["21"], signal));
  assert.deepEqual(commits, [["21", 3]], elements.get("status").textContent);
  assert.equal(db.syncStates.get("uploads:21").status, "complete");
  assert.equal(db.videos.size, 3);
});

test("a site-wide verification response pauses the queue before opening further creators", async () => {
  const fixture = {
    "31": [{ ready: false, blocked: true, detail: "安全验证" }],
    "32": [page("32", 1, 1, 1, ["BV321"])]
  };
  const { app, db, opened, elements } = await harness(fixture);
  await app.runJob(signal => app.syncUploads(["31", "32"], signal));
  assert.deepEqual(opened, ["31"], elements.get("status").textContent);
  assert.equal(db.syncStates.get("uploads:31").status, "paused");
  assert.match(elements.get("status").textContent, /任务已暂停/);
});

test("dashboard incrementally reuses confirmed history without opening the remaining pages", async () => {
  const source = { kind: "uploads", uid: "41" };
  const old = page("41", 1, 1, 4, ["BV411", "BV412", "BV413", "BV414"]);
  const baseline = sync.finishCheckpoint(sync.acceptPage(sync.createCheckpoint(source), old));
  const { app, db, commits } = await harness({
    "41": [
      page("41", 1, 3, 5, ["BV410", "BV411"]),
      page("41", 2, 3, 5, ["BV412", "BV413"]),
      page("41", 3, 3, 5, ["BV414"])
    ]
  }, [baseline]);
  await app.runJob(signal => app.syncUploads(["41"], signal, "incremental"));
  const state = db.syncStates.get("uploads:41");
  assert.equal(state.status, "updated");
  assert.equal(state.scannedPages, 2);
  assert.equal(state.pages, 3);
  assert.equal(state.ids.length, 5);
  assert.deepEqual(commits, [["41", 1], ["41", 2]]);
  assert.equal(db.videos.size, 5);
});

test("dashboard restarts a changed profile instead of mixing old and new page fingerprints", async () => {
  const uid = "51";
  const before = page(uid, 1, 2, 2, ["BV511"]);
  const saved = sync.finishCheckpoint(sync.acceptPage(sync.createCheckpoint({ kind: "uploads", uid }), before), "同步已停止");
  const { app, commits, db } = await harness({
    [uid]: [page(uid, 1, 2, 2, ["BV512"]), page(uid, 2, 2, 2, ["BV511"])]
  }, [saved]);
  await app.runJob(signal => app.syncUploads([uid], signal));
  assert.deepEqual(commits, [[uid, 1], [uid, 2]]);
  assert.deepEqual(db.syncStates.get("uploads:" + uid).ids, ["BV512", "BV511"]);
});


test("management window switches among five panels and renders imported creators", async () => {
  const { app, elements } = await harness({ "61": [], "62": [] });
  app.openManager();
  assert.equal(elements.get("manageDialog").open, true);
  assert.equal(elements.get("syncPanel").hidden, false);
  app.showPanel("creatorPanel");
  await app.renderCreatorManager();
  assert.equal(elements.get("syncPanel").hidden, true);
  assert.equal(elements.get("creatorPanel").hidden, false);
  assert.equal(elements.get("creatorRows").children.length, 2);
  app.showPanel("libraryManagerPanel");
  assert.equal(elements.get("creatorPanel").hidden, true);
  assert.equal(elements.get("libraryManagerPanel").hidden, false);
  assert.equal(elements.get("readManagerLibrary").hidden, false);
  app.showPanel("excludedPanel");
  assert.equal(elements.get("libraryManagerPanel").hidden, true);
  assert.equal(elements.get("excludedPanel").hidden, false);
  app.showPanel("settingsPanel");
  assert.equal(elements.get("excludedPanel").hidden, true);
  assert.equal(elements.get("settingsPanel").hidden, false);
});

test("scroll fab switches between re-random at top and back-to-top after scrolling", async () => {
  const { app, elements, win } = await harness(
    { "71": [page("71", 1, 1, 2, ["BV711", "BV712"])] },
    [{ key: "uploads:71", uid: "71", ids: ["BV711", "BV712"] }]
  );
  const fab = elements.get("scrollFab");

  assert.equal(fab.textContent, "↻");
  assert.equal(fab.attributes["aria-label"], "重新随机");
  await fab.handlers.click();
  assert.equal(elements.get("videos").children.length, 2);
  assert.deepEqual(win.calls.at(-1), { top: 0, behavior: "instant" });

  win.scrollY = 200;
  app.updateScrollFab();
  assert.equal(fab.textContent, "↑");
  assert.equal(fab.attributes["aria-label"], "回到顶部");
  await fab.handlers.click();
  assert.deepEqual(win.calls.at(-1), { top: 0, behavior: "smooth" });

  win.scrollY = 0;
  app.updateScrollFab();
  assert.equal(fab.textContent, "↻");

  elements.get("brandHome").handlers.click();
  assert.equal(elements.get("videos").children.length, 2);
  assert.deepEqual(win.calls.at(-1), { top: 0, behavior: "instant" });
});


test("the main sync button resumes pending creators and subsequently updates the full library", async () => {
  const state = sync.finishCheckpoint(sync.acceptPage(sync.createCheckpoint({ kind: "uploads", uid: "81" }),
    page("81", 1, 1, 1, ["BV811"])));
  const { app, opened, elements } = await harness({
    "81": [page("81", 1, 1, 1, ["BV811"])],
    "82": [page("82", 1, 1, 1, ["BV821"])]
  }, [state]);
  assert.match(elements.get("all").textContent, /继续同步（1 位）/);
  await elements.get("all").handlers.click();
  assert.deepEqual(opened, ["82"]);
  assert.equal(elements.get("all").textContent, "更新全部投稿");
  assert.equal(elements.get("cancel").hidden, true);
  assert.equal(elements.get("syncMore").hidden, false);
  await elements.get("all").handlers.click();
  assert.deepEqual(opened, ["82", "81", "82"]);
});

test("the queue pauses after three consecutive unresolved pages", async () => {
  const { app, opened, elements } = await harness({ "91": [], "92": [], "93": [], "94": [] });
  await app.runJob(signal => app.syncImported(signal));
  assert.deepEqual(opened, ["91", "92", "93"]);
  assert.match(elements.get("status").textContent, /连续 3 位/);
});

test("account detection reads a freshly opened homepage", async () => {
  const { app, opened } = await harness({}, [], { account: "222" });
  assert.equal(await app.detectAccount(new AbortController().signal), "222");
  assert.deepEqual(opened, ["home"]);
});

test("a second dashboard cannot run another database job", async () => {
  const { app, opened, elements } = await harness({ "101": [] }, [], { duplicate: true });
  assert.match(elements.get("emptyText").textContent, /另一个推荐页/);
  await app.runJob(signal => app.syncImported(signal));
  assert.deepEqual(opened, []);
});

test("a repeated page fingerprint never becomes a completed warning", async () => {
  const { app, db, commits } = await harness({
    "111": [page("111", 1, 2, 2, ["BV1111"]), page("111", 2, 2, 2, ["BV1111"])]
  });
  await app.runJob(signal => app.syncImported(signal));
  assert.deepEqual(commits, [["111", 1]]);
  assert.equal(db.syncStates.get("uploads:111").status, "error");
});


test("a completed temporary page redirected outside granted hosts pauses the queue", async () => {
  const { app, opened, elements } = await harness({
    "121": [{ ready: false, redirected: true }], "122": []
  });
  await app.runJob(signal => app.syncImported(signal));
  assert.deepEqual(opened, ["121"]);
  assert.match(elements.get("status").textContent, /未授权域名/);
});


test("source buttons open only their own menu, switch modes and isolate a selected list", async () => {
  const list = { kind: "folder", key: "folder:5", id: "5", title: "建模", created: true, count: 2, owner: "100", ownerName: "" };
  const other = { ...list, kind: "collection", key: "collection:6", id: "6", title: "教程", created: false };
  const requests = [];
  const libraryRead = request => {
    requests.push(request.kind);
    if (request.kind === "account") return { account: "100" };
    if (request.kind === "created") return { lists: [list], total: 1 };
    if (request.kind === "collected") return { lists: [other], total: 1 };
    const bvid = request.page === 1 ? "BV001" : "BV002";
    return { records: [{ bvid, uid: "20", title: bvid }], total: 2, size: 1, fingerprint: bvid, more: request.page === 1 };
  };
  const { app, elements, db } = await harness({ "10": [] }, [{ key: "uploads:10", uid: "10", ids: ["BV003"] }], { libraryRead });
  const click = id => elements.get(id).handlers.click();
  const shown = () => elements.get("videos").children.map(card => card.dataset.bvid).sort();
  click("modeToggle");
  assert.equal(elements.get("modePanel").hidden, false);
  await click("creatorMode");
  assert.equal(elements.get("modePanel").hidden, true);
  assert.equal(elements.get("creatorMode").attributes["aria-pressed"], "true");
  click("librarySource");
  assert.equal(elements.get("libraryPanel").hidden, false);
  await click("readLibrary");
  assert.equal(elements.get("syncLibrary").disabled, false);
  const listButton = elements.get("libraryLists").children.find(node => node.title === "建模");
  await listButton.handlers.click();
  await click("syncLibrary");
  elements.get("manageDialog").close();
  await app.loadMore();
  assert.deepEqual(requests, ["account", "created", "collected", "account", "folder", "folder"]);
  assert.equal(db.syncStates.get("folder:5").status, "complete");
  assert.deepEqual(shown(), ["BV001", "BV002"]);
  assert.equal(db.creators.has("20"), false);
  await click("allSource");
  assert.deepEqual(shown(), ["BV001", "BV002", "BV003"]);
  await click("uploadSource");
  assert.deepEqual(shown(), ["BV003"]);
  assert.equal(elements.get("creatorMode").attributes["aria-pressed"], "true");
});

test("list management pauses only the selected source and preserves settings across refresh and reload", async () => {
  const folder = { key: "folder:5", kind: "folder", id: "5", title: "建模", created: true, count: 2, owner: "100", ownerName: "" };
  const subscription = { ...folder, key: "folder:6", id: "6", title: "英语", created: false };
  const collection = { ...folder, key: "collection:5", kind: "collection", title: "教程", created: false };
  const meta = new Map([
    ["libraryCatalog", { account: "100", lists: [folder, subscription, collection] }],
    ["feedPreferences", { scope: "library", listKey: folder.key, mode: "video" }]
  ]);
  const videos = [
    { bvid: "BV1", sources: [folder.key] },
    { bvid: "BV2", sources: [folder.key, collection.key] },
    { bvid: "BV3", sources: [subscription.key] },
    { bvid: "BV4", sources: [folder.key, "uploads:10"] }
  ].map(video => ({ ...video, uid: "10", title: video.bvid }));
  const libraryRead = request => {
    if (request.kind === "account") return { account: "100" };
    if (request.kind === "created") return { lists: [{ ...folder, title: "建模练习" }], total: 1 };
    return { lists: [subscription, collection], total: 2 };
  };
  const { app, elements, db } = await harness({}, [], { meta, videos, libraryRead });
  const rows = () => elements.get("libraryRows").children;
  const shown = () => elements.get("videos").children.map(card => card.dataset.bvid).sort();
  const toggle = async (index, checked) => {
    const box = rows()[index].children[4].children[0];
    box.checked = checked;
    await box.handlers.change();
  };
  app.openManager();
  app.showPanel("libraryManagerPanel");
  assert.deepEqual(rows().map(row => row.children[1].textContent), ["自建收藏夹", "订阅收藏夹", "订阅合集"]);
  assert.ok(rows().every(row => row.children[4].children[0].checked));
  assert.deepEqual(shown(), ["BV1", "BV2", "BV4"]);
  const search = elements.get("librarySearch");
  search.value = "建模";
  search.handlers.input();
  assert.equal(rows().length, 1);
  await toggle(0, false);
  assert.equal(meta.get("feedPreferences").listKey, "");
  assert.deepEqual(shown(), ["BV2", "BV3"]);
  assert.equal(db.videos.size, 4);
  assert.equal(elements.get("libraryLists").children.find(node => node.title === "建模").disabled, true);
  search.value = "";
  search.handlers.input();
  await toggle(1, false);
  await elements.get("readLibrary").handlers.click();
  assert.deepEqual(shown(), ["BV2"]);
  assert.equal(meta.get("libraryCatalog").lists[0].title, "建模练习");
  assert.equal(meta.get("libraryCatalog").lists[0].recommendEnabled, false);
  await elements.get("allSource").handlers.click();
  assert.deepEqual(shown(), ["BV2", "BV4"]);
  const reopened = await harness({}, [], { meta, videos });
  assert.deepEqual(reopened.elements.get("videos").children.map(card => card.dataset.bvid).sort(), ["BV2", "BV4"]);
  await toggle(2, false);
  assert.deepEqual(shown(), ["BV4"]);
  await elements.get("librarySource").handlers.click();
  assert.deepEqual(shown(), []);
  assert.match(elements.get("emptyText").textContent, /合集管理/);
  await toggle(0, true);
  assert.deepEqual(shown(), ["BV1", "BV2", "BV4"]);

  const originalSet = meta.set;
  meta.set = () => { throw new Error("模拟写入失败"); };
  await toggle(0, false);
  meta.set = originalSet;
  assert.equal(rows()[0].children[4].children[0].checked, true);
  assert.equal(elements.get("toast").textContent, "模拟写入失败");
  assert.deepEqual(shown(), ["BV1", "BV2", "BV4"]);
});

test("card actions follow the current source and pause only the chosen list", async () => {
  const folder = { key: "folder:5", id: "5", kind: "folder", title: "练习", created: true };
  const collection = { key: "collection:5", id: "5", kind: "collection", title: "教程", created: false };
  const paused = { ...folder, key: "folder:6", id: "6", title: "已暂停", recommendEnabled: false };
  const meta = new Map([
    ["libraryCatalog", { account: "100", lists: [folder, collection, paused] }],
    ["feedPreferences", { scope: "all", mode: "video", listKey: "" }]
  ]);
  const videos = [
    { bvid: "BV1", sources: ["uploads:10"] },
    { bvid: "BV2", sources: [folder.key, collection.key, paused.key, "uploads:10"] },
    { bvid: "BV3", sources: [folder.key] },
    { bvid: "BV4", sources: [collection.key] }
  ].map(video => ({ ...video, uid: "10", title: video.bvid }));
  const { elements, app, win, db } = await harness({}, [], { meta, videos });
  const cards = () => elements.get("videos").children;
  const menu = bvid => {
    const card = cards().find(item => item.dataset.bvid === bvid);
    const details = card.children[2].children[1].children[0];
    details.open = true;
    details.handlers.toggle();
    return details.children[1].children;
  };
  const actions = bvid => menu(bvid)[3].children;
  const select = title => elements.get("libraryLists").children.find(node => node.title === title).handlers.click();
  assert.deepEqual(menu("BV1").slice(0, 3).map(item => item.textContent),
    ["加入 B站稍后再看", "不再推送此视频", "不再推送该 UP 主"]);
  assert.equal(actions("BV1").length, 0);
  assert.deepEqual(actions("BV2").map(button => button.children[0].textContent), ["练习", "教程"]);
  assert.equal(actions("BV3")[0].textContent, "暂停推荐此收藏夹");
  assert.equal(actions("BV4")[0].textContent, "暂停推荐此合集");
  await elements.get("uploadSource").handlers.click();
  assert.equal(actions("BV2").length, 0);
  await select("教程");
  assert.deepEqual(actions("BV2").map(button => button.textContent), ["暂停推荐此合集"]);
  await select("练习");
  assert.deepEqual(actions("BV2").map(button => button.textContent), ["暂停推荐此收藏夹"]);
  await elements.get("allSource").handlers.click();
  const scrollCalls = win.calls.length;
  await actions("BV2")[1].handlers.click();
  assert.equal(win.calls.length, scrollCalls);
  assert.deepEqual(cards().map(card => card.dataset.bvid).sort(), ["BV1", "BV2", "BV3"]);
  assert.deepEqual(actions("BV2").map(button => button.textContent), ["暂停推荐此收藏夹"]);
  assert.equal(meta.get("libraryCatalog").lists[1].recommendEnabled, false);
  assert.equal(db.videos.size, 4);
  app.openManager();
  app.showPanel("libraryManagerPanel");
  const rows = elements.get("libraryRows").children;
  assert.deepEqual(rows.map(row => row.children[4].children[0].checked), [true, false, false]);
  elements.get("manageDialog").close();
  await select("练习");
  await actions("BV3")[0].handlers.click();
  assert.equal(meta.get("feedPreferences").listKey, "");
  assert.equal(elements.get("empty").hidden, false);
});

test("UP 管理里的移除按钮两步确认后清空该 UP 主的全部记录", async () => {
  const { app, db, elements } = await harness({ "11": [page("11", 1, 1, 2, ["BV111", "BV112"])] });
  await app.runJob(signal => app.syncUploads(["11"], signal));
  assert.equal(db.videos.size, 2);
  app.openManager();
  app.showPanel("creatorPanel");
  await app.renderCreatorManager();

  const row = elements.get("creatorRows").children[0];
  const remove = row.children.at(-1).children.at(-1);
  assert.equal(remove.textContent, "移除");
  remove.handlers.click();
  assert.equal(remove.textContent, "确认移除？", "first click only arms");
  remove.handlers.blur();
  assert.equal(remove.textContent, "移除");
  await app.runJob(async () => {
    await remove.handlers.click();
    await remove.handlers.click();
    assert.equal(db.videos.size, 2);
    assert.match(elements.get("toast").textContent, /同步进行中/);
  });
  const current = elements.get("creatorRows").children[0].children.at(-1).children.at(-1);
  await current.handlers.click();
  await current.handlers.click();

  assert.equal(db.creators.size, 0);
  assert.equal(db.videos.size, 0);
  assert.equal(db.syncStates.size, 0);
  assert.match(elements.get("toast").textContent, /已移除 UP 主 11/);
  await app.runJob(signal => app.syncUploads(app.parseUids("11,11"), signal, "incremental", true));
  assert.equal(db.creators.size, 1);
  assert.equal(db.videos.size, 2);
  assert.equal(elements.get("creatorCount").textContent, "1");
});

test("屏蔽管理里的移除按钮清掉单条视频及其屏蔽标记", async () => {
  const { app, db, elements } = await harness({}, [
    { key: "uploads:11", uid: "11", ids: ["BV111", "BV112"], history: [{ bvid: "BV112", excluded: true, excludedAt: 1 }] }
  ]);
  app.openManager();
  app.showPanel("excludedPanel");
  await app.renderCreatorManager();

  const row = elements.get("excludedRows").children[0];
  const remove = row.children.at(-1).children.at(-1);
  remove.handlers.click();
  remove.handlers.click();
  for (let i = 0; i < 80; i++) await Promise.resolve();

  assert.equal(db.videos.size, 1);
  assert.equal(db.history.size, 0);
  assert.match(elements.get("toast").textContent, /已移除该视频记录/);
});
