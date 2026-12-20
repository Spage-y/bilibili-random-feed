import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const code = await readFile(new URL("../content.js", import.meta.url), "utf8");
const DASHBOARD = "chrome-extension://example/dashboard.html";
const validSender = { id: "example", url: DASHBOARD };

function videoCard(bvid = "BV1234567890", host = "www.bilibili.com") {
  return {
    querySelector(selector) {
      if (selector.includes("href")) return { href: `https://${host}/video/${bvid}/` };
      if (selector === ".bili-video-card__title") return { getAttribute: () => "标题", textContent: "标题" };
      return null;
    },
    querySelectorAll: () => []
  };
}

function harness({ path = "/1/upload/video", body = "", cards = [], current, next, previous, overlays = [] } = {}) {
  let listener;
  const doc = {
    title: "示例投稿视频",
    querySelectorAll(selector) { return selector.includes("role=") ? overlays : cards; },
    body: { innerText: body },
    querySelector(selector) {
      if (selector === "#app") return { innerText: body };
      if (selector.includes("当前页")) return current;
      if (selector.includes("下一页")) return next;
      if (selector.includes("上一页")) return previous;
      return null;
    }
  };
  vm.runInNewContext(code, {
    URL, document: doc,
    location: { hostname: "space.bilibili.com", pathname: path, href: "https://space.bilibili.com" + path },
    chrome: { runtime: { id: "example", getURL: name => "chrome-extension://example/" + name,
      onMessage: { addListener(fn) { listener = fn; } } } },
    randomFeedLauncher: { mount() {} }, randomFeedWatchLater: {}
  });
  return {
    scan(sender = validSender) {
      let result;
      listener({ type: "random-feed:scan", kind: "videos", uid: "1" }, sender, value => { result = value; });
      return result;
    }
  };
}

function currentPage(number, summary) {
  return {
    getAttribute: () => `第 ${number} 页，当前页`,
    parentElement: { parentElement: { innerText: summary } }
  };
}

test("a missing current-page selector with a next-page control is never treated as one page", () => {
  const result = harness({ body: "视频\n85\n", cards: [videoCard()], next: { disabled: false } }).scan();
  assert.equal(result.ready, false);
  assert.match(result.detail, /分页/);
});

test("known multi-page count discrepancies remain scannable; missing pagination with higher total does not", () => {
  const result = harness({ cards: [videoCard()], current: currentPage(1, "共 2 页 / 85 个"), next: { disabled: false } }).scan();
  assert.equal(result.ready, true);
  assert.equal(result.pages, 2);
  assert.equal(result.total, 85);
  const uncertain = harness({ body: "视频\n85\n", cards: [videoCard()] }).scan();
  assert.equal(uncertain.ready, false);
  const small = harness({ body: "视频\n1\n", cards: [videoCard()] }).scan();
  assert.equal(small.ready, true);
  assert.equal(small.pages, 1);
});

test("risk redirects and visible verification dialogs are detected before returning any cards", () => {
  const redirected = harness({ path: "/verify", body: "安全验证" }).scan();
  assert.equal(redirected.blocked, true);
  const overlay = harness({ body: "视频\n1\n", cards: [videoCard()], overlays: [{ innerText: "请完成安全验证" }] }).scan();
  assert.equal(overlay.blocked, true);
  const hidden = harness({ body: "视频\n1\n", cards: [videoCard()],
    overlays: [{ innerText: "安全验证", getClientRects: () => [] }] }).scan();
  assert.equal(hidden.ready, true);
});

test("messages from other pages cannot trigger content script actions and foreign video links are not imported", () => {
  const fixture = harness({ body: "视频\n1\n", cards: [videoCard()] });
  assert.equal(fixture.scan({ id: "example", url: "https://www.bilibili.com/" }), undefined);
  assert.equal(fixture.scan({ id: "other", url: DASHBOARD }), undefined);
  const result = harness({ body: "视频\n1\n", cards: [videoCard("BV1", "example.com")] }).scan();
  assert.equal(result.ready, false);
});
