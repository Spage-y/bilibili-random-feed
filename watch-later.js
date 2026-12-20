// This script runs only inside Bilibili pages in the extension's isolated world.
globalThis.randomFeedWatchLater = (() => {
  function getCsrf(cookie = document.cookie) {
    const pair = cookie.split(";").map(value => value.trim()).find(value => value.startsWith("bili_jct="));
    if (!pair) return "";
    try {
      return decodeURIComponent(pair.slice("bili_jct=".length));
    } catch {
      return "";
    }
  }

  function ready() {
    return Boolean(getCsrf());
  }

  async function add(bvid) {
    if (typeof bvid !== "string" || !/^BV[0-9A-Za-z]{10}$/.test(bvid)) {
      return { ok: false, error: "无效的视频 BV 号" };
    }
    const csrf = getCsrf();
    if (!csrf) return { ok: false, error: "请先登录 B站" };
    try {
      const response = await fetch("https://api.bilibili.com/x/v2/history/toview/add", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ bvid, csrf }),
        signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) return { ok: false, error: `B站请求失败（HTTP ${response.status}）` };
      const result = await response.json();
      if (result.code === 0) return { ok: true };
      return { ok: false, error: typeof result.message === "string" && result.message !== "0" ? result.message : `B站返回错误 ${result.code}` };
    } catch {
      return { ok: false, error: "加入稍后再看的结果未确认，请在 B站稍后再看列表中检查" };
    }
  }

  return { ready, add };
})();
