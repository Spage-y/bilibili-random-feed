(() => {
  const endpoints = {
    account: "/x/web-interface/nav",
    created: "/x/v3/fav/folder/created/list-all",
    collected: "/x/v3/fav/folder/collected/list",
    folder: "/x/v3/fav/resource/list",
    collection: "/x/space/fav/season/list"
  };

  function numericId(value) {
    if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("列表 ID 精度不足");
    if (!/^\d{1,20}$/.test(String(value))) throw new Error("无效的 B 站列表或账号 ID");
    return String(value);
  }

  function count(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  function catalog(data, created) {
    if (!Array.isArray(data.list) && !(data.count === 0 && data.list == null)) {
      throw new Error("无法读取收藏列表，请检查登录状态");
    }
    const lists = (data.list || []).map(item => {
      const collection = !created && (item.type === "collection" || Number(item.type) === 21 || item.season_id);
      const kind = collection ? "collection" : "folder";
      const id = numericId(collection ? item.season_id ?? item.id ?? item.media_id : item.id ?? item.media_id);
      if (typeof item.title !== "string") throw new Error("列表标题异常");
      const owner = item.upper?.mid ?? item.mid;
      return {
        kind, id, key: kind + ":" + id, created,
        title: item.title, count: count(item.media_count),
        owner: owner ? numericId(owner) : "",
        ownerName: typeof item.upper?.name === "string" ? item.upper.name : ""
      };
    });
    return { lists, total: count(data.count) };
  }

  function videos(data, request) {
    const items = data.medias ?? data.archives;
    const total = count(data.info?.media_count ?? data.page?.total ?? data.count);
    if (!Array.isArray(items) && !(items == null && total === 0)) throw new Error("列表内容无法读取");
    const records = [];
    for (const item of items || []) {
      if (!/^BV[0-9A-Za-z]{10}$/.test(item.bvid || "") || typeof item.title !== "string"
          || !item.title || /^(已失效视频|视频已失效|已删除视频)$/.test(item.title)) continue;
      const owner = item.upper ?? item.owner;
      const uid = owner?.mid ?? item.mid ?? (request.kind === "collection" ? request.owner : null);
      if (!uid) continue;
      const seconds = count(item.duration);
      const duration = seconds ? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : "";
      const stamp = count(item.pubtime ?? item.pubdate);
      records.push({
        bvid: item.bvid, uid: numericId(uid), title: item.title,
        author: typeof owner?.name === "string" ? owner.name : request.kind === "collection" ? request.ownerName || "" : "",
        cover: typeof item.cover === "string" && item.cover.trim() ? item.cover
          : typeof item.pic === "string" ? item.pic : "",
        duration, published: stamp && stamp < 8640000000000 ? new Date(stamp * 1000).toISOString().slice(0, 10) : "",
        url: "https://www.bilibili.com/video/" + item.bvid + "/"
      });
    }
    const size = items?.length || 0;
    const more = data.has_more ?? data.hasMore;
    return {
      records, total, size,
      more: more === true || more === 1 || (more == null && total !== null && size > 0 && request.offset + size < total),
      fingerprint: (items || []).map(item => item.bvid || item.id || "").join("|")
    };
  }

  async function read(request) {
    const { kind, page } = request;
    if (!Object.hasOwn(endpoints, kind) || !Number.isSafeInteger(page) || page < 1) throw new Error("无效的列表请求");
    const params = { platform: "web" };
    if (kind === "created" || kind === "collected") params.up_mid = numericId(request.account);
    if (kind === "folder") params.media_id = numericId(request.id);
    if (kind === "collection") params.season_id = numericId(request.id);
    if (kind !== "account" && kind !== "created") Object.assign(params, { pn: page, ps: 20 });
    const url = new URL(endpoints[kind], "https://api.bilibili.com");
    url.search = new URLSearchParams(params);
    const response = await fetch(url, { credentials: "include", redirect: "error", signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("B 站列表请求失败（HTTP " + response.status + "）");
    const result = await response.json();
    if (result.code !== 0 || !result.data) throw new Error("B 站列表读取失败（" + result.code + "）" + (result.message || ""));
    if (kind === "account") {
      if (!result.data.isLogin) throw new Error("请先登录 B 站");
      return { account: numericId(result.data.mid) };
    }
    if (kind === "created" || kind === "collected") return catalog(result.data, kind === "created");
    return videos(result.data, request);
  }

  globalThis.randomFeedLibrary = { read };
})();
