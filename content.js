(() => {
  const PREFIX = "random-feed:";

  function getUid(href) {
    try {
      const url = new URL(href, location.href);
      return url.hostname === "space.bilibili.com" ? url.pathname.match(/^\/(\d+)\/?$/)?.[1] || "" : "";
    } catch {
      return "";
    }
  }

  function getAccountUid() {
    const bewly = document.querySelector("#bewly")?.shadowRoot;
    const avatar = bewly?.querySelector("a.avatar-img[href]");
    const bewlyUid = avatar && getUid(avatar.href);
    if (bewlyUid) return bewlyUid;

    const header = document.querySelector(".bili-header, .bili-header__bar");
    if (!header) return "";
    const links = header.querySelectorAll('a[href*="space.bilibili.com"]');
    for (const link of links) {
      if (!/avatar/i.test(link.className) && !link.closest('[class*="avatar"]')) continue;
      const uid = getUid(link.href);
      if (uid) return uid;
    }
    return "";
  }

  function safeCover(image) {
    const raw = image?.getAttribute("src") || image?.getAttribute("data-src");
    if (!raw) return "";
    try {
      const url = new URL(raw, location.href);
      return url.protocol === "https:" && /(^|\.)hdslb\.com$/.test(url.hostname) ? url.href : "";
    } catch {
      return "";
    }
  }

  function readFollowing() {
    const records = new Map();
    for (const card of document.querySelectorAll(".relation-card")) {
      const anchor = card.querySelector("a.relation-card-avatar[href], a.relation-card-info__uname[href]");
      const uid = anchor && getUid(anchor.href);
      if (!uid) continue;
      const name = card.querySelector(".relation-card-info__uname");
      records.set(uid, { uid, name: name?.getAttribute("title") || name?.textContent.trim() || uid });
    }
    return [...records.values()];
  }

  function readVideos(uid) {
    const records = new Map();
    for (const card of document.querySelectorAll(".upload-video-card__main, .bili-video-card")) {
      const anchor = card.querySelector('a[href*="/video/BV"]');
      let bvid;
      try {
        const url = new URL(anchor?.href || "", location.href);
        if (url.origin !== "https://www.bilibili.com") continue;
        bvid = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]+)\/?$/)?.[1];
      } catch { continue; }
      if (!bvid || records.has(bvid)) continue;
      const titleElement = card.querySelector(".bili-video-card__title");
      const title = titleElement?.getAttribute("title") || titleElement?.textContent.trim();
      if (!title) continue;
      const stats = [...card.querySelectorAll(".bili-cover-card__stat")];
      const duration = stats.at(-1)?.textContent.trim() || "";
      records.set(bvid, {
        uid, bvid, title,
        author: document.title.split("投稿视频")[0],
        url: `https://www.bilibili.com/video/${bvid}/`,
        cover: safeCover(card.querySelector(".bili-cover-card img")),
        published: card.querySelector(".bili-video-card__subtitle")?.textContent.trim() || "",
        duration: /^\d+:\d{2}(?::\d{2})?$/.test(duration) ? duration : ""
      });
    }
    return [...records.values()];
  }

  function readPagination(kind, visibleCount, explicitEmpty) {
    const current = document.querySelector('button[aria-label*="当前页"]');
    const next = document.querySelector('button[aria-label="下一页"]');
    const previous = document.querySelector('button[aria-label="上一页"]');
    const aria = current?.getAttribute("aria-label") || "";
    const currentPage = aria.match(/第\s*(\d+)\s*页/);
    const page = currentPage ? Number(currentPage[1]) : null;
    const text = current?.parentElement?.parentElement?.innerText || "";
    const summary = text.match(/共\s*(\d+)\s*页\s*[/／]\s*(\d+)\s*个/);
    if (summary && page !== null) {
      const pages = Number(summary[1]);
      if (page < 1 || page > pages || (page < pages && (!next || next.disabled))
          || (page === pages && next && !next.disabled)) {
        return { detail: "分页控件与页数统计不一致" };
      }
      return { page, pages, total: Number(summary[2]) };
    }
    // An unrecognized paginator must not be mistaken for a one-page list.
    if (next || previous || current) {
      if (page !== 1 || !next?.disabled || previous && !previous.disabled) {
        return { detail: "未能确认完整分页信息" };
      }
    }
    const visible = document.querySelector("#app")?.innerText || "";
    const count = kind === "videos" ? visible.match(/(?:^|\n)视频\s*(\d+)\s*(?:\n|$)/) : visible.match(/关注数\s*(\d+)\s*(?:\n|$)/);
    const total = count ? Number(count[1]) : null;
    // Missing pagination with a larger advertised count provides no evidence that
    // all pages were read. An explicit empty list or disabled next control is evidence.
    if (!next && !explicitEmpty && (total === null || visibleCount < total)) {
      return { detail: "缺少分页或足够的总量信息，无法确认已读取全部页面" };
    }
    return { page: 1, pages: 1, total };
  }

  function verificationMessage(visible, pathMatches, records) {
    const strong = /访问(?:过于|太过)频繁|请求(?:过于|太过)频繁|访问受限|请求被拦截|请完成(?:安全|人机)验证/;
    const broad = /安全验证|人机验证|访问验证|验证码|captcha|风控/i;
    const overlay = [...document.querySelectorAll('[role="dialog"], [class*="captcha"], [class*="geetest"], [class*="verify-dialog"]')]
      .filter(node => !node.getClientRects || node.getClientRects().length > 0)
      .map(node => node.innerText || "").join("\n");
    return strong.exec(overlay)?.[0] || broad.exec(overlay)?.[0]
      || (!pathMatches || !records.length ? (strong.exec(visible) || broad.exec(visible))?.[0] : undefined)
      || /(?:^|\n)\s*(安全验证|人机验证|访问受限|访问过于频繁|请求过于频繁)\s*(?:\n|$)/.exec(visible)?.[1];
  }

  function scan(kind, uid) {
    if (!["following", "videos"].includes(kind) || !/^\d+$/.test(uid)) {
      return { ready: false, detail: "无效的同步请求" };
    }
    const expected = kind === "following" ? `/${uid}/relation/follow` : `/${uid}/upload/video`;
    const matches = location.hostname === "space.bilibili.com" && location.pathname.replace(/\/$/, "") === expected;
    const records = matches ? (kind === "following" ? readFollowing() : readVideos(uid)) : [];
    const visible = document.querySelector("#app")?.innerText || document.body?.innerText || "";
    const blocked = verificationMessage(visible, matches, records);
    if (blocked) return { ready: false, blocked: true, detail: blocked };
    if (!matches) return { ready: false, detail: "目标空间页面尚未加载或已跳转" };
    const explicitEmpty = !records.length && (kind === "videos"
      ? /(?:^|\n)\s*(暂无投稿|暂无视频|还没有投稿|没有相关视频)\s*(?:\n|$)/.test(visible)
      : /(?:^|\n)\s*(暂无关注|还没有关注)\s*(?:\n|$)/.test(visible));
    const pagination = readPagination(kind, records.length, explicitEmpty);
    if (pagination.detail) return { ready: false, detail: pagination.detail };
    if (!records.length && !(pagination.pages === 1 && (pagination.total === 0 || explicitEmpty))) {
      return { ready: false, detail: "尚未读到可见数据，可能处于加载、登录或页面异常状态" };
    }
    const fingerprint = records.map(record => record.bvid || record.uid).join("|");
    return { ready: true, ...pagination, fingerprint, records };
  }

  function advance(kind, uid, page, fingerprint) {
    const current = scan(kind, uid);
    if (!current.ready || current.page !== page || current.fingerprint !== fingerprint) {
      return { ok: false, error: "当前页面数据已变化，停止翻页" };
    }
    const next = document.querySelector('button[aria-label="下一页"]');
    if (!next || next.disabled || current.page >= current.pages) {
      return { ok: false, error: "下一页控件不可用" };
    }
    next.click();
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.url?.split(/[?#]/, 1)[0] !== chrome.runtime.getURL("dashboard.html")) return false;
    if (message?.type === PREFIX + "libraryRead" && location.hostname === "www.bilibili.com") {
      randomFeedLibrary.read(message.request).then(data => sendResponse({ data }), error => sendResponse({ error: error.message }));
      return true;
    }
    if (message?.type === PREFIX + "detect") {
      sendResponse({ uid: getAccountUid() });
    } else if (message?.type === PREFIX + "watchLaterReady") {
      sendResponse({ ready: randomFeedWatchLater.ready() });
    } else if (message?.type === PREFIX + "watchLater") {
      randomFeedWatchLater.add(message.bvid).then(sendResponse);
      return true;
    } else if (message?.type === PREFIX + "scan") {
      sendResponse(scan(message.kind, message.uid));
    } else if (message?.type === PREFIX + "advance") {
      sendResponse(advance(message.kind, message.uid, message.page, message.fingerprint));
    }
  });

  randomFeedLauncher.mount(() => {
    chrome.runtime.sendMessage({ type: PREFIX + "open", accountUid: getAccountUid() }).catch(console.error);
  });
})();
