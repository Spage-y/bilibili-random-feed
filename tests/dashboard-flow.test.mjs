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

async function harness(fixtures, initialStates = [], { account = "100", duplicate = false } = {}) {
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
    videos: new Map(), history: new Map(),
    syncStates: new Map(initialStates.map(state => [state.key, state]))
  };
  for (const state of initialStates) {
    for (const bvid of state.ids) db.videos.set(bvid, { bvid, uid: state.uid, title: bvid });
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
    ...sync, ...backup, RandomFeed, FEED_BATCH_SIZE, feedWindow,
    writeRecords, writeCheckpoint,
    readAll: async name => structuredClone([...db[name].values()]),
    countRecords: async name => db[name].size,
    writeMeta: async () => {}, readMeta: async () => ({}),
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
    Date: TestDate, setTimeout: callback => { queueMicrotask(callback); return 1; },
    clearTimeout() {}, requestAnimationFrame() {},
    IntersectionObserver: class { observe() {} },
    window: win, innerWidth: 1200, innerHeight: 800
  };
  const fn = new AsyncFunction(...Object.keys(env),
    code + "\nreturn { syncPages, syncUploads, syncImported, runJob, parseUids, showPanel, renderCreatorManager, openManager, updateScrollFab, detectAccount, renderVideoWindow, loadMore };");
  const app = await fn(...Object.values(env));
  assert.equal(elements.get("manageOpen").disabled, duplicate, "dashboard initialization must respect exclusive ownership");
  return { app, db, opened, commits, elements, win };
}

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


test("management window switches among four panels and renders imported creators", async () => {
  const { app, elements } = await harness({ "61": [], "62": [] });
  app.openManager();
  assert.equal(elements.get("manageDialog").open, true);
  assert.equal(elements.get("syncPanel").hidden, false);
  app.showPanel("creatorPanel");
  await app.renderCreatorManager();
  assert.equal(elements.get("syncPanel").hidden, true);
  assert.equal(elements.get("creatorPanel").hidden, false);
  assert.equal(elements.get("creatorRows").children.length, 2);
  app.showPanel("excludedPanel");
  assert.equal(elements.get("creatorPanel").hidden, true);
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
