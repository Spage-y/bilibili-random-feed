import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const code = await readFile(new URL("../library.js", import.meta.url), "utf8");

function fixture(data, codeValue = 0) {
  const calls = [];
  const context = vm.createContext({
    URL, URLSearchParams, AbortSignal,
    fetch: async (url, options) => {
      assert.equal(options.credentials, "include");
      assert.equal(url.origin, "https://api.bilibili.com");
      calls.push(url);
      return { ok: true, json: async () => ({ code: codeValue, data }) };
    }
  });
  vm.runInContext(code, context);
  return { read: context.randomFeedLibrary.read, calls };
}

test("created and subscribed catalogs retain distinct IDs, types and pagination", async () => {
  const { read, calls } = fixture({ count: 2, list: [
    { id: 55, type: "folder", title: "建模", media_count: 54 },
    { id: 55, type: "collection", title: "教程", upper: { mid: 88, name: "作者" }, media_count: 69 }
  ] });
  const result = await read({ kind: "collected", account: "100", page: 2 });
  assert.equal(result.lists[0].key, "folder:55");
  assert.equal(result.lists[1].key, "collection:55");
  assert.equal(result.lists[1].owner, "88");
  assert.equal(calls[0].searchParams.get("pn"), "2");
  assert.equal(calls[0].searchParams.get("platform"), "web");
  const own = await read({ kind: "created", account: "100", page: 1 });
  assert.equal(own.lists[0].created, true);
  assert.equal(calls[1].searchParams.get("up_mid"), "100");
});

test("folder records preserve the actual authors and skip unavailable videos", async () => {
  const { read, calls } = fixture({ info: { media_count: 3 }, has_more: false, medias: [
    { bvid: "BV1234567890", title: "教程", cover: "", pic: "//i2.hdslb.com/a.jpg", upper: { mid: 200, name: "创作者" }, duration: 80 },
    { bvid: "BV1234567891", title: "已失效视频" },
    { bvid: "BV1234567892", title: "示例", upper: { mid: 201, name: "其他创作者" } }
  ] });
  const result = await read({ kind: "folder", id: "55", page: 1, offset: 0, owner: "100" });
  assert.equal(result.size, 3);
  assert.equal(result.records.length, 2);
  assert.equal(result.records[0].uid, "200");
  assert.equal(result.records[1].uid, "201");
  assert.equal(result.records[0].duration, "1:20");
  assert.equal(result.records[0].cover, "//i2.hdslb.com/a.jpg");
  assert.equal(result.more, false);
  assert.equal(calls[0].searchParams.get("media_id"), "55");
});

test("collection pages use the season ID and recognize incomplete results", async () => {
  const { read, calls } = fixture({ info: { media_count: 2 }, medias: [
    { bvid: "BV1234567890", title: "第一集" }
  ] });
  const result = await read({ kind: "collection", id: "60", page: 1, offset: 0, owner: "100" });
  assert.equal(result.more, true);
  assert.equal(result.records[0].uid, "100");
  assert.equal(calls[0].searchParams.get("season_id"), "60");
  assert.equal(calls[0].pathname, "/x/space/fav/season/list");
});

test("a logged-out browser or unknown API operation cannot import data", async () => {
  const { read, calls } = fixture({ isLogin: false });
  await assert.rejects(read({ kind: "account", page: 1 }), /登录/);
  await assert.rejects(read({ kind: "https://example.com", page: 1 }), /无效/);
  assert.equal(calls.length, 1);
});
