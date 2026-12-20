import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const watchLaterCode = await readFile(new URL("../watch-later.js", import.meta.url), "utf8");
const launcherCode = await readFile(new URL("../launcher.js", import.meta.url), "utf8");

function watchLaterContext(cookie, fetch) {
  const context = vm.createContext({ document: { cookie }, fetch, URLSearchParams, AbortSignal });
  vm.runInContext(watchLaterCode, context);
  return context.randomFeedWatchLater;
}

test("watch-later requests use the fixed B站 endpoint and require a valid BV", async () => {
  let requests = 0;
  const api = watchLaterContext("other=secret; bili_jct=example-token", async (url, options) => {
    requests++;
    assert.equal(url, "https://api.bilibili.com/x/v2/history/toview/add");
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "include");
    assert.equal(options.body.get("bvid"), "BV1MUCxzmEQy");
    assert.equal(options.body.get("csrf"), "example-token");
    assert.equal(options.body.has("other"), false);
    return { ok: true, json: async () => ({ code: 0 }) };
  });
  assert.equal(api.ready(), true);
  assert.equal((await api.add("not-a-bvid")).ok, false);
  assert.equal(requests, 0);
  assert.equal((await api.add("BV1MUCxzmEQy")).ok, true);
  assert.equal(requests, 1);
});

test("watch-later does not claim success or automatically retry when the B站 request is not confirmed", async () => {
  let requests = 0;
  const api = watchLaterContext("bili_jct=token", async () => {
    requests++;
    throw new Error("network");
  });
  assert.equal((await api.add("BV1MUCxzmEQy")).ok, false);
  assert.equal(requests, 1);
  const anonymous = watchLaterContext("", async () => { throw new Error("must not send"); });
  assert.equal(anonymous.ready(), false);
  assert.equal((await anonymous.add("BV1MUCxzmEQy")).ok, false);
});

async function launcherContext(settings = {}) {
  const handlers = new Map();
  const changes = [];
  let timer;
  let storageChange;
  let opened = 0;
  const button = { addEventListener: (event, callback) => handlers.set(event, callback), setPointerCapture() {} };
  const host = {
    style: {}, dataset: {}, hidden: true,
    attachShadow(options) { assert.equal(options.mode, "closed"); return { querySelector: () => button }; },
    getBoundingClientRect() { return { left: 954, top: 543 }; }
  };
  const context = vm.createContext({
    document: { getElementById: () => null, createElement: () => host, body: { append() {} }, addEventListener() {}, fullscreenElement: null },
    chrome: { storage: { local: {
      get: async () => settings,
      set: async value => { changes.push(value); }
    }, onChanged: { addListener(callback) { storageChange = callback; } } } },
    innerWidth: 1000, innerHeight: 800,
    addEventListener() {},
    setTimeout(callback) { timer = callback; return 1; },
    clearTimeout() {},
  });
  vm.runInContext(launcherCode, context);
  context.randomFeedLauncher.mount(() => { opened++; });
  await Promise.resolve();
  await Promise.resolve();
  return { host, handlers, changes, fireTimer: () => timer(), storageChange: (...args) => storageChange(...args), getOpened: () => opened };
}

test("launcher defaults to a docked right edge and responds to the persisted visibility preference", async () => {
  const launcher = await launcherContext();
  assert.equal(launcher.host.hidden, false);
  assert.equal(launcher.host.dataset.edge, "right");
  assert.equal(launcher.host.style.right, "0px");
  launcher.storageChange({ launcherEnabled: { newValue: false } }, "local");
  assert.equal(launcher.host.hidden, true);
  launcher.storageChange({ launcherEnabled: { newValue: true } }, "local");
  assert.equal(launcher.host.hidden, false);
  launcher.handlers.get("click")({ isTrusted: true, preventDefault() {} });
  assert.equal(launcher.getOpened(), 1);
  const restored = await launcherContext({ launcherEnabled: false, launcherPosition: { edge: "top", offset: 0.25 } });
  assert.equal(restored.host.hidden, true);
  assert.equal(restored.host.dataset.edge, "top");
  assert.equal(restored.host.style.left, "239px");
});

test("long press and drag stores a four-edge dock position without opening the dashboard", async () => {
  const destinations = [["left", 1, 400], ["right", 999, 400], ["top", 500, 1], ["bottom", 500, 790]];
  for (const [edge, clientX, clientY] of destinations) {
    const launcher = await launcherContext();
    launcher.handlers.get("pointerdown")({ isTrusted: true, button: 0, pointerId: 1, clientX: 975, clientY: 561 });
    launcher.fireTimer();
    launcher.handlers.get("pointermove")({ isTrusted: true, pointerId: 1, clientX, clientY, preventDefault() {} });
    launcher.handlers.get("pointerup")({ isTrusted: true, pointerId: 1 });
    await Promise.resolve();
    assert.equal(launcher.host.dataset.edge, edge);
    assert.equal(launcher.host.style[edge], "0px");
    assert.equal(launcher.changes[0].launcherPosition.edge, edge);
    launcher.handlers.get("click")({ isTrusted: true, preventDefault() {} });
    assert.equal(launcher.getOpened(), 0);
  }
});


test("synthetic launcher click is ignored", async () => {
  const launcher = await launcherContext();
  launcher.handlers.get("click")({ isTrusted: false, preventDefault() {} });
  assert.equal(launcher.getOpened(), 0);
});
