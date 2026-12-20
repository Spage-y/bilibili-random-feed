import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const code = await readFile(new URL("../background.js", import.meta.url), "utf8");
const DASHBOARD = "chrome-extension://example/dashboard.html";
const owner = { id: "example", url: DASHBOARD, tab: { id: 1 }, frameId: 0 };

function harness({ initialDashboard = true } = {}) {
  const events = {};
  const register = name => ({ addListener(fn) { events[name] = fn; } });
  const tabs = new Map(initialDashboard ? [[1, { id: 1, url: DASHBOARD, windowId: 1 }]] : []);
  const session = {};
  const created = [];
  const removed = [];
  let nextId = 10;
  const context = vm.createContext({
    URL, console,
    chrome: {
      runtime: { id: "example", getURL: () => DASHBOARD, onMessage: register("message") },
      action: { onClicked: register("action") },
      storage: { session: {
        get: async key => ({ [key]: session[key] }),
        set: async value => { Object.assign(session, value); }
      } },
      tabs: {
        query: async () => [...tabs.values()].filter(tab => tab.url === DASHBOARD),
        get: async id => { if (!tabs.has(id)) throw new Error("No tab"); return tabs.get(id); },
        create: async options => {
          const tab = { id: nextId++, windowId: 1, ...options };
          tabs.set(tab.id, tab);
          created.push(tab);
          return tab;
        },
        update: async () => {},
        remove: async id => { tabs.delete(id); removed.push(id); },
        onRemoved: register("removed"), onUpdated: register("updated"), onActivated: register("activated")
      },
      windows: { update: async () => {} }
    }
  });
  vm.runInContext(code, context);
  function message(request, sender = owner) {
    return new Promise(resolve => {
      if (events.message(request, sender, resolve) === false) resolve(null);
    });
  }
  const drain = () => context.serialize(async () => {});
  return { events, tabs, created, removed, message, drain };
}

test("overlapping extension opens create a single dashboard", async () => {
  const h = harness({ initialDashboard: false });
  h.events.action();
  h.events.action();
  await h.drain();
  assert.equal(h.created.length, 1);
});

test("background accepts only its own dashboard and restricts temporary URLs", async () => {
  const h = harness();
  assert.equal(await h.message({ type: "random-feed:tempOpen", kind: "home" },
    { ...owner, url: "https://www.bilibili.com/" }), null);
  assert.equal((await h.message({ type: "random-feed:tempOpen", kind: "https://example.com" })).ok, false);
  const opened = await h.message({ type: "random-feed:tempOpen", kind: "videos", uid: "123" });
  assert.equal(opened.ok, true);
  const tab = h.tabs.get(opened.id);
  assert.equal(tab.url, "https://space.bilibili.com/123/upload/video");
  assert.equal(tab.active, false);
});

test("closing or reloading the dashboard cleans up inactive temporary tabs", async () => {
  const h = harness();
  const first = await h.message({ type: "random-feed:tempOpen", kind: "videos", uid: "123" });
  h.events.updated(1, { status: "loading" });
  await h.drain();
  assert.deepEqual(h.removed, [first.id]);
  const second = await h.message({ type: "random-feed:tempOpen", kind: "home" });
  h.tabs.delete(1);
  delete h.tabs.get(second.id).openerTabId;
  h.events.removed(1);
  await h.drain();
  assert.deepEqual(h.removed, [first.id, second.id]);
});

test("temporary tabs taken over or navigated by the user are never closed by cleanup", async () => {
  const h = harness();
  const first = await h.message({ type: "random-feed:tempOpen", kind: "home" });
  h.events.activated({ tabId: first.id });
  const second = await h.message({ type: "random-feed:tempOpen", kind: "videos", uid: "123" });
  h.tabs.get(second.id).url = "https://www.bilibili.com/video/BV1234567890/";
  h.tabs.delete(1);
  h.events.removed(1);
  await h.drain();
  assert.deepEqual(h.removed, []);
});
