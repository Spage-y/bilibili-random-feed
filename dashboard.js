import { writeRecords, readAll, countRecords, writeMeta, readMeta, writeCheckpoint, commitPage, exportDatabase, restoreDatabase, exportRecoveryDatabase, removeRecords } from "./db.js";
import { RandomFeed, FEED_BATCH_SIZE } from "./feed-core.mjs";
import { feedWindow } from "./feed-window.mjs";
import { createCheckpoint, resumeCheckpoint, acceptPage, finishCheckpoint, pendingSources, normalizeUid, normalizeCheckpoint, matchesSavedPage, incrementalIds, isFinished, sourceKey } from "./sync-core.mjs";
import { creatorOrigins, exportUids, validateBackup } from "./backup-core.mjs";

const $ = id => document.getElementById(id);
const prefix = "random-feed:";
const managerDialog = $("manageDialog");
let controller = null;
let activeSourceKey = null;
let restoring = false;
let changingImports = false;
let currentPanel = "syncPanel";
let logs = [];
let feed;
let feedLoading = false;
let displayedRecords = [];
let visibleCards = new Map();
let previousWindow = "";
let manualAccount = false;
let ownsDashboard = false;
let preferences = { mode: "video", scope: "uploads", listKey: "" };
let library = { account: "", lists: [] };
let listStates = new Map();
let savingCatalog = false;
let toastTimer;
let managerGeneration = 0;
let sourceGeneration = 0;
const watchLaterPending = new Set();

const accountFromUrl = new URLSearchParams(location.search).get("account");
if (/^\d+$/.test(accountFromUrl || "")) $("account").value = accountFromUrl;

function updateThemeButton() {
  const dark = document.documentElement.dataset.theme === "dark";
  const button = $("theme");
  button.textContent = dark ? "☀" : "☾";
  button.title = dark ? "切换至浅色主题" : "切换至深色主题";
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(dark));
}

function showPanel(panel) {
  currentPanel = panel;
  for (const button of managerDialog.querySelectorAll("[data-panel]")) {
    const selected = button.dataset.panel === panel;
    button.setAttribute("aria-pressed", String(selected));
    $(button.dataset.panel).hidden = !selected;
  }
  managerDialog.scrollTop = 0;
  if (panel === "creatorPanel" || panel === "excludedPanel") {
    renderCreatorManager().catch(error => showToast(error.message));
  }
  if (panel === "libraryManagerPanel") renderLibraryManager();
  if (panel === "syncPanel") renderSourceStates().catch(error => showToast(error.message));
}

function openSync() {
  if (!managerDialog.open) managerDialog.showModal();
  showPanel("syncPanel");
}

function openManager() {
  if (!managerDialog.open) managerDialog.showModal();
  showPanel(currentPanel);
}

function showToast(message) {
  clearTimeout(toastTimer);
  const toast = $("toast");
  (managerDialog.open ? managerDialog : document.body).append(toast);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
}

function modalOpen() {
  return managerDialog.open;
}

function log(text) {
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  logs.push(`[${time}] ${text}`);
  logs = logs.slice(-100);
  $("log").textContent = logs.join("\n");
  $("log").scrollTop = $("log").scrollHeight;
}

function setStatus(text, done = 0, total = 1) {
  $("status").textContent = text;
  $("progress").max = Math.max(1, total);
  $("progress").value = Math.min(done, Math.max(1, total));
}

const syncButtons = ["following", "uploads", "all", "retryFailed", "retryWarnings", "verifyUpdated", "updateAll", "refreshAll", "detect", "readLibrary", "readManagerLibrary", "syncLibrary"];

function setRunning(running) {
  for (const id of syncButtons) $(id).disabled = running;
  $("syncLibrary").disabled = running || !library.lists.length;
  $("cancel").disabled = !running;
  $("cancel").hidden = !running;
  $("syncMore").open = false;
  $("syncMore").hidden = running;
  if (running) {
    $("all").textContent = "正在同步…";
    $("syncActionHint").textContent = "可以关闭管理中心继续浏览；如需中断，点击停止同步。";
  }
  $("syncIndicator").hidden = !running;
  $("restoreBackup").disabled = running;
  for (const button of managerDialog.querySelectorAll(".sync-creator, .change-import")) button.disabled = running;
}

function setReady(ready) {
  for (const id of [...syncButtons, "allSource", "uploadSource", "modeToggle", "librarySource", "videoMode", "creatorMode", "scrollFab", "brandHome", "loadMore", "manageOpen", "exportBackup", "exportUids", "restoreBackup", "exportRecovery", "emptySync", "enableAll", "disableAll"]) $(id).disabled = !ready;
  $("syncLibrary").disabled = !ready || !library.lists.length;
}

function checkCancelled(signal) {
  if (signal.aborted) throw new Error("同步已停止");
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("同步已停止"));
    const abort = () => {
      clearTimeout(timer);
      reject(new Error("同步已停止"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function askTab(tabId, type, options = {}) {
  let timer;
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(tabId, { type: prefix + type, ...options }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("B站页面未及时响应")), ["watchLater", "libraryRead"].includes(type) ? 15000 : 6000);
      })
    ]);
  } finally { clearTimeout(timer); }
}

async function openTemporary(kind, uid) {
  const response = await chrome.runtime.sendMessage({ type: prefix + "tempOpen", kind, uid });
  if (!response?.ok || response.id === undefined) throw Object.assign(new Error(response?.error || "无法打开临时标签页"), { global: true });
  return { id: response.id };
}

async function closeTemporary(tabId) {
  await chrome.runtime.sendMessage({ type: prefix + "tempClose", tabId }).catch(() => {});
}

async function claimDashboard() {
  if (!navigator.locks) throw new Error("当前浏览器不支持数据锁，请使用新版 Chrome 或 Edge");
  return new Promise((resolve, reject) => {
    navigator.locks.request("bilibili-random-feed-dashboard", { ifAvailable: true }, lock => {
      if (!lock) { resolve(false); return; }
      ownsDashboard = true;
      resolve(true);
      return new Promise(release => window.addEventListener("pagehide", () => {
        ownsDashboard = false;
        chrome.runtime.sendMessage({ type: prefix + "tempRelease" }).catch(() => {});
        release();
      }, { once: true }));
    }).catch(reject);
  });
}

async function refreshCounts() {
  const [creators, videos] = await Promise.all([readAll("creators"), countRecords("videos")]);
  $("creatorCount").textContent = String(creators.filter(creator => !creator.libraryOnly).length);
  $("videoCount").textContent = String(videos);
}

function enabledLists() {
  return library.lists.filter(list => list.recommendEnabled !== false);
}

function feedOptions() {
  return {
    ...preferences, mode: preferences.scope === "uploads" ? preferences.mode : "video",
    listKeys: new Set(enabledLists().map(list => list.key))
  };
}

function showSourceMenu(panel = "") {
  for (const [id, trigger] of [["modePanel", "modeToggle"], ["libraryPanel", "librarySource"]]) {
    $(id).hidden = id !== panel;
    $(trigger).setAttribute("aria-expanded", String(id === panel));
  }
}

function renderFeedOptions() {
  for (const [id, scope] of [["allSource", "all"], ["uploadSource", "uploads"], ["librarySource", "library"]]) {
    $(id).setAttribute("aria-pressed", String(preferences.scope === scope));
  }
  $("uploadSource").parentElement?.classList.toggle("active", preferences.scope === "uploads");
  $("videoMode").setAttribute("aria-pressed", String(preferences.mode === "video"));
  $("creatorMode").setAttribute("aria-pressed", String(preferences.mode === "creator"));
  $("modeToggle").title = preferences.mode === "creator" ? "UP 主随机" : "视频随机";
  renderLibrary();
}

function selectedLists() {
  return library.lists.filter(list => !preferences.listKey || list.key === preferences.listKey);
}

function renderLibraryManager() {
  const rows = $("libraryRows");
  const scrollTop = $("libraryTable").scrollTop;
  rows.replaceChildren();
  const total = library.lists.length;
  $("librarySearch").hidden = !total;
  $("readManagerLibrary").hidden = Boolean(total);
  if (!total) {
    $("libraryTable").hidden = true;
    $("librarySummary").textContent = "登录 B 站后，读取你创建和订阅的收藏夹与合集。";
    return;
  }
  const query = $("librarySearch").value.trim().toLowerCase();
  const visible = library.lists.filter(list => list.title.toLowerCase().includes(query));
  const summary = "参与推荐 " + enabledLists().length + "/" + total + " 个列表";
  $("librarySummary").textContent = visible.length
    ? summary + " · 取消勾选后仍会同步。视频有其他启用的来源时，仍可推荐。"
    : "没有匹配的收藏夹或合集";
  $("libraryTable").hidden = !visible.length;
  for (const list of visible) {
    const row = document.createElement("tr");
    const type = list.created ? "自建收藏夹" : list.kind === "collection" ? "订阅合集" : "订阅收藏夹";
    const state = listStates.get(list.key);
    const status = state?.status === "complete" ? "已同步" : stateLabel(state);
    const cell = document.createElement("td");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = list.recommendEnabled !== false;
    checkbox.disabled = savingCatalog;
    checkbox.setAttribute("aria-label", list.title + " · " + type + " · 参与推荐");
    row.className = checkbox.checked ? "" : "paused";
    checkbox.addEventListener("change", async () => {
      try {
        await changeListRecommendation(list.key, checkbox.checked);
      } catch (error) {
        checkbox.checked = list.recommendEnabled !== false;
        showToast(error.message);
      }
    });
    cell.append(checkbox);
    row.append(textCell(list.title), textCell(type), textCell(list.count ?? "—"), textCell(status), cell);
    rows.append(row);
  }
  $("libraryTable").scrollTop = scrollTop;
}

async function changeListRecommendation(key, enabled) {
  const list = library.lists.find(item => item.key === key);
  if (!list || (list.recommendEnabled !== false) === enabled) return;
  const lists = library.lists.map(item => item.key === key ? { ...item, recommendEnabled: enabled } : item);
  await saveCatalog({ ...library, lists }, !enabled);
  if (!enabled) showToast("已暂停推荐《" + list.title + "》，可在合集管理中恢复");
}

async function saveCatalog(next, preserveFeed = false) {
  if (restoring || savingCatalog) throw new Error("正在保存数据，请稍后重试");
  savingCatalog = true;
  try {
    await writeMeta("libraryCatalog", next);
    library = next;
    const listKey = enabledLists().some(list => list.key === preferences.listKey) ? preferences.listKey : "";
    if (preferences.listKey !== listKey) await changePreferences({ listKey });
    else if (preferences.scope === "uploads") renderLibrary();
    else if (preserveFeed) {
      feed.setListKeys(feedOptions().listKeys);
      renderLibrary();
      reconcileSuppressedCards();
    } else await resetFeed();
  } finally {
    savingCatalog = false;
    if (currentPanel === "libraryManagerPanel") renderLibraryManager();
  }
}

function renderLibrary() {
  const root = $("libraryLists");
  root.replaceChildren();
  $("syncLibrary").disabled = Boolean(controller) || !library.lists.length;
  $("syncLibrary").textContent = preferences.listKey ? "同步所选" : "同步全部列表";
  $("readLibrary").textContent = library.lists.length ? "刷新列表" : "读取我的列表";
  const selected = selectedLists();
  const active = preferences.listKey ? selected[0]?.title : "全部收藏与合集";
  $("librarySource").title = active || "收藏与合集";
  $("libraryHint").textContent = library.lists.length
    ? (active || "全部收藏与合集") + " · 选择列表后同步"
    : "登录 B 站后，读取你创建和订阅的列表。";
  if (!library.lists.length) return;
  function option(key, title, count, status, paused = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = title;
    button.disabled = paused;
    button.setAttribute("aria-pressed", String(preferences.listKey === key));
    const name = document.createElement("span");
    name.textContent = title;
    const info = document.createElement("span");
    info.textContent = [count, status].filter(value => value != null && value !== "").join(" · ");
    button.append(name, info);
    button.addEventListener("click", () => {
      const chosen = key ? [key] : library.lists.map(list => list.key);
      if (chosen.every(id => isFinished(listStates.get(id)))) showSourceMenu();
      changePreferences({ scope: "library", listKey: key }).catch(error => showToast(error.message));
    });
    root.append(button);
  }
  option("", "全部收藏与合集", enabledLists().length + " 个参与推荐", "");
  for (const created of [true, false]) {
    const group = library.lists.filter(list => list.created === created);
    if (!group.length) continue;
    const heading = document.createElement("h3");
    heading.textContent = created ? "我创建的收藏夹" : "我追的合集 / 收藏夹";
    root.append(heading);
    for (const list of group) {
      const state = listStates.get(list.key);
      const status = state?.status === "complete" ? "已同步" : stateLabel(state);
      const type = created ? "" : list.kind === "collection" ? "合集" : "收藏夹";
      const paused = list.recommendEnabled === false;
      option(list.key, list.title, list.count, [type, paused ? "暂停推荐" : status].filter(Boolean).join(" · "), paused);
    }
  }
}

function coverUrl(value) {
  if (typeof value !== "string") return "";
  const url = value.trim().replace(/^(?:http:)?\/\//i, "https://");
  return /^https:\/\/([a-z0-9-]+\.)*hdslb\.com\//i.test(url) ? url : "";
}

function makeVideoCard(video) {
  const card = document.createElement("article");
  card.className = "video-card";
  card.dataset.bvid = video.bvid;
  card.dataset.uid = String(video.uid || "");
  const link = `https://www.bilibili.com/video/${encodeURIComponent(video.bvid)}/`;
  const cover = document.createElement("a");
  cover.className = "cover-link";
  cover.href = link;
  cover.target = "_blank";
  cover.rel = "noopener noreferrer";
  cover.setAttribute("aria-label", video.title);
  const placeholder = document.createElement("span");
  placeholder.className = "cover-placeholder";
  placeholder.textContent = "暂无封面";
  cover.append(placeholder);
  const src = coverUrl(video.cover);
  if (src) {
    const image = new Image();
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    image.onload = () => { placeholder.hidden = true; };
    image.onerror = () => { image.remove(); };
    image.src = src;
    cover.append(image);
  }
  if (video.duration) {
    const duration = document.createElement("span");
    duration.className = "duration";
    duration.textContent = video.duration;
    cover.append(duration);
  }
  const title = document.createElement("a");
  title.className = "video-title";
  title.href = link;
  title.target = "_blank";
  title.rel = "noopener noreferrer";
  title.textContent = video.title;
  title.title = video.title;

  const meta = document.createElement("div");
  meta.className = "video-meta";
  const description = document.createElement("span");
  description.textContent = [video.author, video.published].filter(value => typeof value === "string" && value).join(" · ");
  description.title = description.textContent;
  const actions = document.createElement("div");
  actions.className = "card-actions";
  actions.append(makeCardMenu(video));
  meta.append(description, actions);
  card.append(cover, title, meta);
  return card;
}

function makeCardMenu(video) {
  const details = document.createElement("details");
  details.className = "card-menu";
  const summary = document.createElement("summary");
  summary.textContent = "⋯";
  summary.title = "更多视频操作";
  summary.setAttribute("aria-label", "更多视频操作");
  const list = document.createElement("div");
  list.className = "card-menu-list";
  function menuItem(label, action, danger = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (danger) button.className = "danger";
    button.addEventListener("click", () => {
      details.open = false;
      return Promise.resolve().then(action).catch(error => showToast(error.message || String(error)));
    });
    return button;
  }
  list.append(
    menuItem("加入 B站稍后再看", () => addToWatchLater(video.bvid)),
    menuItem("不再推送此视频", () => changeVideoRecommendation(video.bvid, false), true),
    menuItem("不再推送该 UP 主", () => changeCreatorRecommendation(video.uid, false), true)
  );
  const sources = document.createElement("div");
  sources.className = "card-list-options";
  list.append(sources);
  details.append(summary, list);
  details.addEventListener("toggle", () => {
    if (!details.open) return;
    sources.replaceChildren();
    const keys = feed.videos.get(video.bvid)?.sources || [];
    const matches = library.lists.filter(item => keys.includes(item.key) && feed.includesList(item.key));
    sources.hidden = !matches.length;
    for (const item of matches) {
      const label = item.kind === "collection" ? "暂停推荐此合集" : "暂停推荐此收藏夹";
      const button = menuItem(label, () => changeListRecommendation(item.key, false), true);
      button.title = item.title;
      button.setAttribute("aria-label", label + " · " + item.title);
      if (matches.length > 1) {
        const name = document.createElement("span");
        name.textContent = item.title;
        button.append(name);
      }
      sources.append(button);
    }
    for (const other of $("videos").querySelectorAll(".card-menu[open]")) if (other !== details) other.open = false;
  });
  return details;
}

function renderVideoWindow(force = false) {
  const grid = $("videos");
  const wrapper = $("videoWindow");
  const width = grid.clientWidth || wrapper.clientWidth;
  if (!width) return;
  const mobile = innerWidth <= 560;
  const wide = innerWidth >= 1600;
  const columnGap = mobile ? 12 : wide ? 22 : 19;
  const rowGap = mobile ? 22 : wide ? 34 : 30;
  const minWidth = wide ? 250 : 220;
  const columns = mobile ? 2 : Math.max(1, Math.floor((width + columnGap) / (minWidth + columnGap)));
  const cardWidth = (width - (columns - 1) * columnGap) / columns;
  const cardHeight = Math.ceil(cardWidth * 9 / 16 + (mobile ? 39 : 45) + 25 + 16);
  const range = feedWindow(displayedRecords.length, columns, cardHeight, rowGap,
    -wrapper.getBoundingClientRect().top, innerHeight);
  const records = displayedRecords.slice(range.start, range.end);
  const signature = `${width}:${range.before}:${range.after}:${records.map(video => video.bvid).join("|")}`;
  if (!force && signature === previousWindow) return;
  grid.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
  grid.style.setProperty("--feed-card-height", `${cardHeight}px`);
  $("beforeVideos").style.height = `${range.before}px`;
  $("afterVideos").style.height = `${range.after}px`;
  const fragment = document.createDocumentFragment();
  const nextCards = new Map();
  for (const video of records) {
    const card = visibleCards.get(video.bvid) || makeVideoCard(video);
    nextCards.set(video.bvid, card);
    fragment.append(card);
  }
  grid.replaceChildren(fragment);
  visibleCards = nextCards;
  previousWindow = signature;
}

function updateFeedTail() {
  const empty = displayedRecords.length === 0;
  $("empty").hidden = !empty;
  $("emptyText").textContent = feed.videos.size ? "当前已没有可推荐的视频，可重新随机或恢复屏蔽设置。" : "同步首批 UP 主投稿后，视频会出现在这里。";
  $("emptySync").hidden = feed.videos.size > 0;
  if (empty && preferences.scope === "uploads" && !feed.countByUid.size) {
    $("emptyText").textContent = "导入关注列表或指定 UP 主后，同步投稿即可开始浏览。";
    $("emptySync").hidden = false;
  }
  if (empty && preferences.scope === "library") {
    const synced = selectedLists().some(list => list.recommendEnabled !== false && isFinished(listStates.get(list.key)));
    $("emptyText").textContent = synced ? "当前列表暂无可推荐的视频，可切换列表或检查屏蔽设置。"
      : library.lists.length ? "点击顶部「收藏与合集」，选择列表并同步。" : "点击顶部「收藏与合集」，读取我的列表。";
    $("emptySync").hidden = true;
  }
  if (empty && preferences.scope !== "uploads" && library.lists.length && !enabledLists().length
      && (preferences.scope === "library" || !feed.countByUid.size)) {
    $("emptyText").textContent = "所有收藏夹和合集都已暂停推荐，可在「管理中心 → 合集管理」重新勾选。";
    $("emptySync").hidden = true;
  }
  $("feedTail").hidden = empty;
  const canLoad = feed.canLoad();
  $("loadMore").hidden = !canLoad;
  $("feedStatus").textContent = canLoad ? `已展示 ${displayedRecords.length} 条 · 下滑继续浏览`
    : `已展示 ${displayedRecords.length} 条 · 当前可推荐视频已展示完毕，点击重新随机开始新一轮`;
}

function scheduleNearEnd() {
  requestAnimationFrame(() => {
    if (!modalOpen() && !feedLoading && feed?.canLoad() && $("sentinel").getBoundingClientRect().top < innerHeight + 600) {
      loadMore().catch(error => log(error.message));
    }
  });
}

async function loadMore() {
  if (!feed || feedLoading || !feed.canLoad()) return;
  feedLoading = true;
  try {
    const records = feed.nextBatch(FEED_BATCH_SIZE);
    displayedRecords.push(...records);
    renderVideoWindow();
  } finally {
    feedLoading = false;
    updateFeedTail();
    scheduleNearEnd();
  }
}

async function resetFeed() {
  displayedRecords = [];
  visibleCards.clear();
  previousWindow = "";
  feed.reset(feedOptions());
  renderFeedOptions();
  window.scrollTo({ top: 0, behavior: "instant" });
  renderVideoWindow(true);
  updateFeedTail();
  await loadMore();
}

async function changePreferences(changes) {
  if (restoring) throw new Error("正在恢复备份，请稍后操作");
  preferences = { ...preferences, ...changes };
  await Promise.all([writeMeta("feedPreferences", preferences), resetFeed()]);
}

const SCROLL_FAB_TOP_THRESHOLD = 40;
let fabScrolled = null;
let fabFramePending = false;

function updateScrollFab() {
  const scrolled = (window.scrollY || 0) > SCROLL_FAB_TOP_THRESHOLD;
  if (scrolled === fabScrolled) return;
  fabScrolled = scrolled;
  const fab = $("scrollFab");
  fab.textContent = scrolled ? "↑" : "↻";
  const label = scrolled ? "回到顶部" : "重新随机";
  fab.title = label;
  fab.setAttribute("aria-label", label);
}

window.addEventListener("scroll", () => {
  if (fabFramePending) return;
  fabFramePending = true;
  requestAnimationFrame(() => {
    fabFramePending = false;
    updateScrollFab();
    if (feed) renderVideoWindow();
  });
}, { passive: true });
window.addEventListener("resize", () => { if (feed) renderVideoWindow(true); });

function reconcileSuppressedCards() {
  displayedRecords = displayedRecords.filter(video => feed.eligible(video.bvid));
  renderVideoWindow();
  updateFeedTail();
  if (!displayedRecords.length && !modalOpen()) loadMore().catch(error => showToast(error.message));
  scheduleNearEnd();
}

async function changeCreatorRecommendation(uid, enabled) {
  if (restoring || changingImports) throw new Error("正在修改本地数据，请稍后操作");
  uid = normalizeUid(uid);
  const author = [...feed.videos.values()].find(video => video.uid === uid);
  await writeRecords("creators", [{ uid, recommendEnabled: enabled, libraryOnly: true, name: author?.author }]);
  feed.setCreatorEnabled(uid, enabled);
  reconcileSuppressedCards();
  if (managerDialog.open) await renderCreatorManager();
  showToast(enabled ? "该 UP 主已恢复推荐" : "已暂停该 UP 主的推荐，可在 UP 主管理中恢复");
}

async function changeAllCreatorRecommendations(enabled) {
  if (restoring || changingImports) throw new Error("正在修改本地数据，请稍后操作");
  const creators = (await readAll("creators")).filter(creator => !creator.libraryOnly);
  await writeRecords("creators", creators.map(creator => ({ uid: creator.uid, recommendEnabled: enabled })));
  feed.setCreatorsEnabled(creators.map(creator => creator.uid), enabled);
  reconcileSuppressedCards();
  await renderCreatorManager();
  showToast(enabled ? "所有 UP 主已参与推荐" : "所有 UP 主已暂停推荐");
}

async function changeVideoRecommendation(bvid, enabled) {
  if (restoring || changingImports) throw new Error("正在修改本地数据，请稍后操作");
  const excluded = !enabled;
  await writeRecords("history", [{ bvid, excluded, excludedAt: excluded ? Date.now() : null }]);
  feed.setVideoExcluded(bvid, excluded);
  reconcileSuppressedCards();
  if (managerDialog.open) await renderCreatorManager();
  showToast(enabled ? "已恢复此视频的推荐" : "已设为不再推送，可在屏蔽管理中恢复");
}

function makeRemoveButton(label, confirmLabel, onConfirm) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "row-button danger change-import";
  button.textContent = label;
  button.disabled = Boolean(controller);
  let timer;
  const reset = () => {
    clearTimeout(timer);
    timer = undefined;
    button.textContent = label;
  };
  button.addEventListener("blur", reset);
  button.addEventListener("click", async () => {
    if (!timer) {
      button.textContent = confirmLabel;
      timer = setTimeout(reset, 8000);
      return;
    }
    reset();
    button.disabled = true;
    try { await onConfirm(); }
    catch (error) { showToast(error.message); }
    finally { button.disabled = Boolean(controller); }
  });
  return button;
}

async function changeImports(task) {
  if (controller) throw new Error("同步进行中，请先停止同步");
  if (restoring || changingImports) throw new Error("正在修改本地数据，请稍后操作");
  changingImports = true;
  try {
    await withWriteLock(task);
    reconcileSuppressedCards();
    await refreshCounts();
    await renderSourceStates();
  } finally {
    changingImports = false;
  }
}

async function removeCreator(uid) {
  uid = normalizeUid(uid);
  await changeImports(async () => {
    const changes = await removeRecords({ uid });
    feed.applyRemoval(changes, uid);
  });
  showToast(`已移除 UP 主 ${uid}，可再次导入。`);
}

async function removeVideoRecord(bvid) {
  await changeImports(async () => feed.applyRemoval(await removeRecords({ bvid })));
  showToast("已移除该视频记录");
}

function stateLabel(state) {
  if (!state) return "待同步";
  return {
    complete: "已完成", updated: "已增量更新 · 待完整核对",
    warning: "完成 · 数量差异",
    running: activeSourceKey === state.key ? "同步中" : "未完成",
    partial: "未完成", paused: "已暂停", error: "失败"
  }[state.status] || "待同步";
}

function formatTime(value) {
  return value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";
}

function textCell(text) {
  const cell = document.createElement("td");
  cell.textContent = text;
  return cell;
}

async function renderCreatorManager(knownCreators, knownStates) {
  const generation = ++managerGeneration;
  const [creators, states] = knownCreators && knownStates ? [knownCreators, knownStates] : await Promise.all([readAll("creators"), readAll("syncStates")]);
  if (generation !== managerGeneration || !managerDialog.open || !["creatorPanel", "excludedPanel"].includes(currentPanel)) return;
  const countByUid = feed.countByUid;
  const stateByUid = new Map(states.filter(state => state.kind === "uploads").map(state => [String(state.uid), normalizeCheckpoint(state)]));
  const origins = creatorOrigins(creators, states);
  const imported = creators.filter(creator => !creator.libraryOnly);
  const search = $("creatorSearch").value.trim().toLowerCase();
  const creatorName = creator => typeof creator.name === "string" && creator.name ? creator.name : String(creator.uid);
  const visible = imported.filter(creator => !search || `${creatorName(creator)} ${creator.uid}`.toLowerCase().includes(search));
  const statusOrder = { error: 0, paused: 1, partial: 1, running: 1, warning: 3, updated: 3, complete: 4 };
  const nameOrder = (a, b) => creatorName(a).localeCompare(creatorName(b), "zh-CN");
  const sorters = {
    name: nameOrder,
    count: (a, b) => (countByUid.get(String(b.uid)) || 0) - (countByUid.get(String(a.uid)) || 0),
    status: (a, b) => (statusOrder[stateByUid.get(String(a.uid))?.status] ?? 2) - (statusOrder[stateByUid.get(String(b.uid))?.status] ?? 2),
    updated: (a, b) => (stateByUid.get(String(b.uid))?.lastCompleteAt ?? stateByUid.get(String(b.uid))?.updatedAt ?? 0)
      - (stateByUid.get(String(a.uid))?.lastCompleteAt ?? stateByUid.get(String(a.uid))?.updatedAt ?? 0)
  };
  visible.sort((a, b) => sorters[$("creatorSort").value](a, b) || nameOrder(a, b));
  $("managerSummary").textContent = `参与推荐 ${imported.filter(creator => !feed.disabledCreators.has(String(creator.uid))).length}/${imported.length} 位 UP 主 · 已收录 ${feed.videos.size} 个视频`;
  const rows = $("creatorRows");
  const scrollBox = rows.closest(".manager-table-wrap");
  const scrollTop = scrollBox.scrollTop;
  rows.replaceChildren();
  for (const creator of visible) {
    const uid = String(creator.uid);
    const row = document.createElement("tr");
    const nameCell = document.createElement("td");
    const link = document.createElement("a");
    link.href = `https://space.bilibili.com/${encodeURIComponent(uid)}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = creatorName(creator);
    nameCell.append(link);
    const state = stateByUid.get(uid);
    const statusCell = textCell(stateLabel(state));
    if (state) statusCell.className = state.status;
    const enabledCell = document.createElement("td");
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = !feed.disabledCreators.has(uid);
    enabled.setAttribute("aria-label", `${creatorName(creator)} 参与推荐`);
    enabled.addEventListener("change", async () => {
      enabled.disabled = true;
      try { await changeCreatorRecommendation(uid, enabled.checked); }
      catch (error) {
        enabled.checked = !enabled.checked;
        showToast(error.message);
      } finally { enabled.disabled = false; }
    });
    enabledCell.append(enabled);
    const actionCell = document.createElement("td");
    const sync = document.createElement("button");
    sync.type = "button";
    sync.className = "row-button sync-creator";
    sync.textContent = "同步投稿";
    sync.disabled = Boolean(controller);
    sync.addEventListener("click", () => {
      if (controller) return;
      openSync();
      runJob(signal => syncUploads([uid], signal, "full"));
    });
    actionCell.append(sync);
    actionCell.append(makeRemoveButton("移除", "确认移除？", () => removeCreator(uid)));
    const origin = origins.get(uid);
    const tags = [origin?.accounts.size ? "关注" : "", origin?.manual ? "手动" : ""].filter(Boolean);
    const sourceCell = textCell(tags.join(" + ") || "旧版导入");
    if (origin?.accounts.size) sourceCell.title = `关注账号 UID：${[...origin.accounts].join("、")}`;
    const lastUpdate = state?.lastCompleteAt ?? (state?.scannedPages > 0 ? state.updatedAt : null);
    if (state?.reason) statusCell.title = state.reason;
    row.append(nameCell, textCell(uid), sourceCell, textCell(String(countByUid.get(uid) || 0)), statusCell, textCell(formatTime(lastUpdate)), enabledCell, actionCell);
    rows.append(row);
  }
  if (!visible.length) {
    const row = document.createElement("tr");
    const cell = textCell(imported.length ? "没有匹配的 UP 主" : "请先导入关注列表或同步指定 UP 主");
    cell.colSpan = 8;
    row.append(cell);
    rows.append(row);
  }
  scrollBox.scrollTop = scrollTop;
  const disabled = creators.filter(creator => feed.disabledCreators.has(String(creator.uid)));
  $("disabledCount").textContent = String(disabled.length);
  const disabledRows = $("disabledRows");
  disabledRows.replaceChildren();
  for (const creator of disabled) {
    const row = document.createElement("tr");
    const action = document.createElement("td");
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "row-button";
    restore.textContent = "恢复推荐";
    restore.addEventListener("click", () => changeCreatorRecommendation(creator.uid, true).catch(error => showToast(error.message)));
    action.append(restore);
    action.append(makeRemoveButton("移除", "确认移除？", () => removeCreator(creator.uid)));
    row.append(textCell(creatorName(creator)), textCell(creator.uid), action);
    disabledRows.append(row);
  }
  if (!disabled.length) {
    const row = document.createElement("tr");
    const cell = textCell("暂无暂停推荐的 UP 主");
    cell.colSpan = 3;
    row.append(cell);
    disabledRows.append(row);
  }
  const excluded = [...feed.history.values()].filter(record => record.excluded).sort((a, b) => (b.excludedAt || 0) - (a.excludedAt || 0));
  $("excludedCount").textContent = String(excluded.length);
  const excludedRows = $("excludedRows");
  excludedRows.replaceChildren();
  for (const record of excluded) {
    const video = feed.videos.get(record.bvid);
    const row = document.createElement("tr");
    const action = document.createElement("td");
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "row-button";
    restore.textContent = "恢复推荐";
    restore.addEventListener("click", () => changeVideoRecommendation(record.bvid, true).catch(error => showToast(error.message)));
    action.append(restore);
    action.append(makeRemoveButton("移除", "确认移除？", () => removeVideoRecord(record.bvid)));
    row.append(textCell(video?.title || record.bvid), textCell(video?.author || video?.uid || ""), action);
    excludedRows.append(row);
  }
  if (!excluded.length) {
    const row = document.createElement("tr");
    const cell = textCell("暂无屏蔽的视频");
    cell.colSpan = 3;
    row.append(cell);
    excludedRows.append(row);
  }
}

async function findWatchLaterTab() {
  const tabs = await chrome.tabs.query({ url: ["https://www.bilibili.com/*", "https://space.bilibili.com/*"] });
  tabs.sort((a, b) => Number(Boolean(b.url?.startsWith("https://www.bilibili.com/"))) - Number(Boolean(a.url?.startsWith("https://www.bilibili.com/"))));
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    try {
      const response = await askTab(tab.id, "watchLaterReady");
      if (response?.ready) return { id: tab.id, temporary: false };
    } catch {
      // Tab predates extension loading or is still loading.
    }
  }
  const tab = await openTemporary("home");
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const response = await askTab(tab.id, "watchLaterReady");
      if (response?.ready) return { id: tab.id, temporary: true };
    } catch {
      // Wait for the page's content script.
    }
    await new Promise(resolve => setTimeout(resolve, 800));
  }
  await closeTemporary(tab.id);
  throw new Error("未找到已登录的 B站页面，请先登录 B站");
}

async function addToWatchLater(bvid) {
  if (watchLaterPending.has(bvid)) return showToast("该视频正在加入稍后再看");
  watchLaterPending.add(bvid);
  showToast("正在加入 B站稍后再看…");
  let tab;
  try {
    tab = await findWatchLaterTab();
    const result = await askTab(tab.id, "watchLater", { bvid });
    if (!result?.ok) throw new Error(result?.error || "B站未返回确认，请检查稍后再看列表");
    showToast("已加入 B站稍后再看");
  } finally {
    watchLaterPending.delete(bvid);
    if (tab?.temporary) await closeTemporary(tab.id);
  }
}

async function ingestFeed(records, unavailable = [], key, removedSources = []) {
  feed.addVideos(records.map(video => ({ ...video, sources: [key], unavailable: false })));
  feed.replaceSources(removedSources);
  if (unavailable.length || removedSources.length) {
    feed.markUnavailable(unavailable);
    reconcileSuppressedCards();
  }
  if (!displayedRecords.length && feed.canLoad()) await loadMore();
  updateFeedTail();
  scheduleNearEnd();
}

async function detectAccount(signal) {
  // A freshly opened homepage reflects the current login even if older B站
  // tabs still display a previous account's cached header.
  let temporaryTab;
  try {
    temporaryTab = await openTemporary("home");
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      checkCancelled(signal);
      try {
        const response = await askTab(temporaryTab.id, "detect");
        if (/^\d{1,20}$/.test(response?.uid || "")) return response.uid;
      } catch {
        // Wait for the fresh page and its logged-in header.
      }
      await sleep(750, signal);
    }
  } finally {
    if (temporaryTab?.id !== undefined) await closeTemporary(temporaryTab.id);
  }
  throw new Error("未能识别当前登录账号 UID，请确认已登录 B站，或手动填写需要导入的 UID。");
}

function globalFailure(error) {
  return error?.global === true || navigator.onLine === false
    || /访问.*频繁|请求.*频繁|安全验证|人机验证|访问受限|请求被拦截|风控|captcha/i.test(error?.message || String(error));
}

async function checkPageRedirect(tabId, kind, uid) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) throw Object.assign(new Error("临时标签页已关闭"), { terminal: true });
  if (tab.status !== "complete") return;
  const address = tab.url || tab.pendingUrl;
  // Host-limited tab queries intentionally do not expose unrelated website URLs.
  // A completed temporary page that no longer exposes a URL may have redirected to login/verification.
  if (!address) throw Object.assign(new Error("临时页面已跳转到未授权域名，暂停同步以检查登录或安全验证状态"), { global: true });
  const expected = kind === "following" ? `/${uid}/relation/follow` : `/${uid}/upload/video`;
  const url = new URL(address);
  if (url.origin !== "https://space.bilibili.com" || /verify|captcha|passport|login/.test(url.pathname)) {
    throw Object.assign(new Error("临时页面已跳转，暂停同步以检查登录或安全验证状态"), { global: true });
  }
  if (url.pathname.replace(/\/$/, "") !== expected) throw Object.assign(new Error("空间页面已改变地址"), { terminal: true });
}

function validScan(result, kind, uid) {
  if (!Array.isArray(result.records) || !Number.isSafeInteger(result.page) || !Number.isSafeInteger(result.pages)
      || result.page < 1 || result.pages < result.page
      || !(result.total === null || Number.isSafeInteger(result.total) && result.total >= 0)) return false;
  const ids = [];
  for (const record of result.records) {
    if (kind === "following") {
      if (!/^\d+$/.test(record?.uid || "") || typeof record.name !== "string") return false;
      ids.push(record.uid);
    } else {
      if (record?.uid !== uid || !/^BV[0-9A-Za-z]+$/.test(record.bvid || "") || typeof record.title !== "string"
          || ["author", "cover", "published", "duration"].some(key => record[key] !== undefined && typeof record[key] !== "string")) return false;
      ids.push(record.bvid);
    }
  }
  return result.fingerprint === ids.join("|");
}

async function waitForPage(tabId, kind, uid, page, previousFingerprint, signal) {
  const deadline = Date.now() + 35000;
  let stableSignature = null;
  let stableSince = 0;
  let detail = "页面仍在加载";
  while (Date.now() < deadline) {
    checkCancelled(signal);
    try {
      const result = await askTab(tabId, "scan", { kind, uid });
      detail = result?.detail || detail;
      if (result?.blocked) throw Object.assign(new Error(detail), { global: true });
      if (result?.ready && result.page === page) {
        if (!validScan(result, kind, uid)) throw new Error("网页返回的投稿数据或分页格式无效");
        if (previousFingerprint !== null && result.fingerprint === previousFingerprint && result.records.length) {
          detail = "新页与上一页卡片完全相同，无法确认翻页成功";
          stableSignature = null;
          await sleep(700, signal);
          continue;
        }
        const signature = JSON.stringify([result.pages, result.total, result.fingerprint]);
        if (signature !== stableSignature) {
          stableSignature = signature;
          stableSince = Date.now();
        } else {
          const possiblyLoading = result.pages === 1 && result.total != null && result.records.length < result.total;
          if (Date.now() - stableSince >= (possiblyLoading ? 3500 : 1400)) return result;
        }
      } else {
        stableSignature = null;
        await checkPageRedirect(tabId, kind, uid);
      }
    } catch (error) {
      detail = error.message || detail;
      if (globalFailure(error) || error.terminal) throw error;
      stableSignature = null;
      await checkPageRedirect(tabId, kind, uid);
    }
    await sleep(700, signal);
  }
  throw new Error(`第 ${page} 页读取超时：${detail}`);
}

async function renderSourceStates() {
  const generation = ++sourceGeneration;
  const [rawStates, allCreators] = await Promise.all([readAll("syncStates"), readAll("creators")]);
  const creators = allCreators.filter(creator => !creator.libraryOnly);
  if (generation !== sourceGeneration) return;
  const states = rawStates.map(normalizeCheckpoint);
  listStates = new Map(states.filter(state => state.kind === "folder" || state.kind === "collection").map(state => [state.key, state]));
  renderLibrary();
  if (currentPanel === "libraryManagerPanel") renderLibraryManager();
  const byUid = new Map(creators.map(creator => [String(creator.uid), typeof creator.name === "string" ? creator.name : creator.uid]));
  const uploads = states.filter(state => state.kind === "uploads");
  const completed = uploads.filter(state => state.status === "complete").length;
  const updated = uploads.filter(state => state.status === "updated").length;
  const warnings = uploads.filter(state => state.status === "warning").length;
  const failed = uploads.filter(state => state.status === "error").length;
  $("sourceSummary").textContent = `已完整核对 ${completed} 位，增量更新待核对 ${updated} 位，数量差异 ${warnings} 位，失败 ${failed} 位 / 共 ${creators.length} 位。`;
  if (!controller) {
    const pendingCount = pendingSources(creators.map(creator => ({ kind: "uploads", uid: creator.uid })), states).length;
    $("all").textContent = !creators.length ? "同步全部投稿" : pendingCount ? `继续同步（${pendingCount} 位）` : "更新全部投稿";
    $("syncActionHint").textContent = !creators.length ? "先导入关注列表或指定 UP 主。"
      : pendingCount ? "自动处理尚未完成的 UP 主，已同步的投稿可以继续浏览。"
      : "所有 UP 主均已处理，点击更新获取新增投稿。需要重新核对时打开更多操作。";
  }
  const rows = $("sourceRows");
  rows.replaceChildren();
  for (const state of states.sort((a, b) => b.updatedAt - a.updatedAt)) {
    const row = document.createElement("tr");
    const label = listStates.has(state.key) ? (library.lists.find(list => list.key === state.key)?.title || "收藏与合集")
      : state.kind === "following" ? `关注列表 · ${state.uid}` : byUid.get(String(state.uid)) || `UID ${state.uid}`;
    const pages = listStates.has(state.key) && !isFinished(state) ? state.scannedPages + "/?"
      : `${state.scannedPages}/${state.pages ?? "?"}`;
    const cells = [label, pages, `${state.ids.length}/${state.total ?? "?"}`, stateLabel(state), state.reason];
    for (const [index, value] of cells.entries()) {
      const td = textCell(value);
      if (index === 3) td.className = state.status;
      row.append(td);
    }
    rows.append(row);
  }
  if (managerDialog.open) await renderCreatorManager(allCreators, states);
}

async function advancePage(tabId, kind, uid, data, signal) {
  await sleep(1800, signal);
  const response = await askTab(tabId, "advance", { kind, uid, page: data.page, fingerprint: data.fingerprint });
  if (!response?.ok) throw new Error(response?.error || "翻页失败");
}

async function syncPages(source, signal, label, previous, mode = "resume") {
  const { uid } = source;
  const kind = source.kind === "following" ? "following" : "videos";
  let checkpoint = resumeCheckpoint(source, previous, mode);
  activeSourceKey = checkpoint.key;
  let tab;
  let failure;
  try {
    await writeCheckpoint(checkpoint).catch(error => { throw Object.assign(error, { global: true }); });
    if (managerDialog.open) await renderSourceStates();
    tab = await openTemporary(kind, uid);
    // Revisit saved pages only to validate their fingerprints and navigate to the next page.
    // No previously committed rows are imported again while the saved list still matches.
    if (checkpoint.scannedPages > 0) {
      let lastFingerprint = null;
      for (let page = 1; page <= checkpoint.scannedPages; page++) {
        setStatus(`${label} · 正在定位已保存进度 ${page}/${checkpoint.scannedPages}`, page, checkpoint.pages);
        const data = await waitForPage(tab.id, kind, uid, page, lastFingerprint, signal);
        if (!matchesSavedPage(checkpoint, data)) {
          log(`${label} · 保存后列表发生变化，重新核对该 UP 主`);
          checkpoint = createCheckpoint(source, previous, "full");
          await writeCheckpoint(checkpoint);
          if (page !== 1) {
            await closeTemporary(tab.id);
            tab = await openTemporary(kind, uid);
          }
          break;
        }
        lastFingerprint = data.fingerprint;
        await advancePage(tab.id, kind, uid, data, signal);
      }
      if (checkpoint.scannedPages) log(`${label} · 恢复第 ${checkpoint.scannedPages + 1} 页，已提交页面无需重复导入`);
    }
    for (let page = checkpoint.scannedPages + 1; checkpoint.pages === null || page <= checkpoint.pages; page++) {
      checkCancelled(signal);
      const data = await waitForPage(tab.id, kind, uid, page, checkpoint.lastFingerprint ?? null, signal);
      const next = acceptPage(checkpoint, data);
      const reused = incrementalIds(next, data.records);
      const finished = reused !== null || next.scannedPages === next.pages;
      const saved = finished ? finishCheckpoint(next, "", reused) : next;
      const removedSources = [];
      const unavailable = await commitPage(saved, data.records, removedSources).catch(error => { throw Object.assign(error, { global: true }); });
      checkpoint = saved;
      if (kind === "videos") {
        try { await ingestFeed(data.records, unavailable, saved.key, removedSources); }
        catch (error) { log(`推荐预览更新失败：${error.message}`); }
      }
      const message = `${label} · ${page}/${checkpoint.pages} 页 · ${reused ? "含历史共" : "本轮"} ${checkpoint.ids.length}/${checkpoint.total ?? "?"} 条`;
      setStatus(message, page, checkpoint.pages);
      log(message);
      await refreshCounts();
      if (finished) break;
      if (managerDialog.open && page % 5 === 0) await renderSourceStates();
      await advancePage(tab.id, kind, uid, data, signal);
    }
  } catch (error) {
    failure = error;
  } finally {
    if (tab?.id !== undefined) await closeTemporary(tab.id);
    if (!isFinished(checkpoint)) {
      checkpoint = finishCheckpoint(checkpoint, signal.aborted ? "同步已停止" : failure?.message, null, Boolean(failure && globalFailure(failure)));
      await writeCheckpoint(checkpoint).catch(error => { throw Object.assign(error, { global: true }); });
    }
    activeSourceKey = null;
  }
  log(`${label} · ${stateLabel(checkpoint)} · ${checkpoint.reason} · ${checkpoint.ids.length} 条`);
  await refreshCounts();
  await renderSourceStates();
  if (failure && globalFailure(failure)) throw failure;
  return checkpoint;
}

function parseUids(text) {
  const values = text.trim().split(/[\s,，;；]+/).filter(Boolean);
  if (!values.length) throw new Error("请输入有效的数字 UID，多个 UID 可用空格分隔。");
  if (values.some(value => !/^\d{1,20}$/.test(value))) throw new Error("UID 必须是 1–20 位数字");
  return [...new Set(values.map(normalizeUid))];
}

async function withWriteLock(task) {
  if (!navigator.locks) return task();
  return navigator.locks.request("bilibili-random-feed-data", { ifAvailable: true }, lock => {
    if (!lock) throw new Error("另一个推荐页面正在执行数据任务");
    return task();
  });
}

async function runJob(task) {
  if (!ownsDashboard || controller || restoring || changingImports) return;
  const job = new AbortController();
  controller = job;
  setRunning(true);
  setStatus("正在准备同步…");
  try {
    const result = await withWriteLock(() => task(job.signal));
    setStatus(result || "同步完成", 1, 1);
    log(result || "同步完成");
    if (!managerDialog.open && task === readCatalog) showToast(result);
  } catch (error) {
    setStatus(`同步结束：${error.message || error}`);
    if (!managerDialog.open && task === readCatalog) showToast(error.message || String(error));
    log(`同步结束：${error.message || error}`);
  } finally {
    controller = null;
    activeSourceKey = null;
    setRunning(false);
    await refreshCounts();
    await renderSourceStates();
    updateFeedTail();
  }
}

async function syncUploads(uids, signal, mode = "resume", manual = false) {
  const sources = uids.map(uid => ({ kind: "uploads", uid }));
  if (manual) await writeRecords("creators", sources.map(source => ({ uid: source.uid, manual: true })));
  const states = (await readAll("syncStates")).map(normalizeCheckpoint);
  const byKey = new Map(states.map(state => [state.key, state]));
  const pending = pendingSources(sources, states, mode);
  const skipped = sources.length - pending.length;
  let completed = 0, updated = 0, warnings = 0, failed = 0, consecutiveFailures = 0;
  const summary = () => `完整核对 ${completed} 位，增量更新 ${updated} 位，数量差异 ${warnings} 位，失败 ${failed} 位，跳过 ${skipped} 位`;
  if (!pending.length) return "没有符合此次同步条件的 UP 主。";
  if (skipped) log(`已跳过 ${skipped} 位不符合本次操作条件的 UP 主`);
  for (const [index, source] of pending.entries()) {
    checkCancelled(signal);
    const previous = byKey.get(sourceKey(source));
    const strategy = mode === "warning" || mode === "verifyUpdated" || mode === "full" ? "full"
      : mode === "incremental" && isFinished(previous) ? "incremental" : "resume";
    try {
      await writeRecords("creators", [{ uid: source.uid }]);
      const result = await syncPages(source, signal, `投稿 ${index + 1}/${pending.length} · UID ${source.uid}`, previous, strategy);
      if (isFinished(result)) {
        consecutiveFailures = 0;
        if (result.status === "complete") completed++;
        else if (result.status === "updated") updated++;
        else warnings++;
      } else if (result.status === "paused") throw new Error("同步已停止");
      else {
        failed++;
        consecutiveFailures++;
        if (consecutiveFailures >= 3) throw new Error("连续 3 位 UP 主读取失败，可能存在站点访问异常，请检查后继续");
        log(`UID ${source.uid} 读取失败，继续下一位`);
      }
    } catch (error) {
      // An unexpected storage/extension exception is not a per-UP page failure.
      throw new Error(`${summary()}。任务已暂停：${error.message || error}`);
    }
    if (signal.aborted) throw new Error(`${summary()}。同步已停止`);
  }
  return `${summary()}。`;
}

async function readLibraryPage(tabId, request, signal) {
  const deadline = Date.now() + 25000;
  while (true) {
    checkCancelled(signal);
    let response;
    try {
      response = await askTab(tabId, "libraryRead", { request });
    } catch (error) {
      if (Date.now() >= deadline || !/receiving end|connection|message port/i.test(error.message)) throw error;
      await sleep(700, signal);
      continue;
    }
    checkCancelled(signal);
    if (!response?.data) throw new Error(response?.error || "无法读取 B 站列表，请刷新 B 站页面后重试");
    return response.data;
  }
}

async function withLibraryPage(signal, task) {
  const tab = await openTemporary("home");
  try {
    const read = request => readLibraryPage(tab.id, request, signal);
    const { account } = await read({ kind: "account", page: 1 });
    return await task(read, account);
  } finally {
    await closeTemporary(tab.id);
  }
}

async function readCatalog(signal) {
  return withLibraryPage(signal, async (read, account) => {
    const lists = new Map();
    const created = await read({ kind: "created", account, page: 1 });
    if (created.total !== null && created.lists.length < created.total) throw new Error("自建收藏夹列表未读取完整");
    for (const item of created.lists) lists.set(item.key, item);
    const seen = new Set();
    for (let page = 1; ; page++) {
      const data = await read({ kind: "collected", account, page });
      for (const item of data.lists) {
        if (seen.has(item.key)) throw new Error("订阅列表分页重复，请稍后重试");
        seen.add(item.key);
        if (!lists.has(item.key)) lists.set(item.key, item);
      }
      if (data.total !== null && seen.size >= data.total) break;
      if (!data.lists.length) {
        if (data.total !== null && seen.size < data.total) throw new Error("订阅列表未读取完整");
        break;
      }
      if (data.total === null && data.lists.length < 20) break;
      await sleep(900, signal);
    }
    const paused = new Set(library.lists.filter(list => list.recommendEnabled === false).map(list => list.key));
    for (const list of lists.values()) {
      if (paused.has(list.key)) list.recommendEnabled = false;
    }
    await saveCatalog({ account, lists: [...lists.values()] });
    return "已读取 " + lists.size + " 个收藏夹和合集";
  });
}

async function syncList(list, read, signal) {
  const previous = listStates.get(list.key);
  let state = createCheckpoint({ kind: list.kind, id: list.id }, previous);
  const previousIds = state.lastCompleteIds || [];
  activeSourceKey = list.key;
  let offset = 0;
  const fingerprints = new Set();
  try {
    await writeCheckpoint(state).catch(error => { throw Object.assign(error, { global: true }); });
    for (let page = 1; ; page++) {
      const data = await read({ ...list, page, offset });
      if (fingerprints.has(data.fingerprint) || (data.more && !data.size)) {
        throw new Error("列表分页重复或缺少数据，请稍后重试");
      }
      fingerprints.add(data.fingerprint);
      offset += data.size;
      const next = acceptPage(state, { ...data, page, pages: data.more ? page + 1 : page });
      const saved = data.more ? next : finishCheckpoint(next);
      const removedSources = [];
      const unavailable = await commitPage(saved, data.records, removedSources, previousIds)
        .catch(error => { throw Object.assign(error, { global: true }); });
      state = saved;
      await ingestFeed(data.records, unavailable, state.key, removedSources);
      setStatus(list.title + " · 已收录 " + state.ids.length + "/" + (state.total ?? "?") + " 条", offset, state.total ?? offset);
      await refreshCounts();
      if (!data.more) break;
      await sleep(1200, signal);
    }
  } catch (error) {
    const pause = globalFailure(error) || /-101|-352|-412|HTTP 429|HTTP 403|登录/.test(error.message);
    if (!isFinished(state)) {
      state = finishCheckpoint(state, signal.aborted ? "同步已停止" : error.message, null, pause);
      await writeCheckpoint(state);
    }
    if (signal.aborted || pause || isFinished(state)) throw error;
  } finally {
    activeSourceKey = null;
    listStates.set(list.key, state);
    log(list.title + " · " + stateLabel(state) + " · " + state.reason);
  }
  return state;
}

async function syncLibrary(signal) {
  const selected = selectedLists();
  if (!selected.length) throw new Error("请先读取我的列表");
  return withLibraryPage(signal, async (read, account) => {
    if (account !== library.account) throw new Error("登录账号已变化，请先刷新收藏与合集列表");
    let completed = 0, warnings = 0, failed = 0, consecutive = 0;
    for (const list of selected) {
      checkCancelled(signal);
      const state = await syncList(list, read, signal);
      if (state.status === "complete") completed++;
      else if (state.status === "warning") warnings++;
      else failed++;
      consecutive = isFinished(state) ? 0 : consecutive + 1;
      if (consecutive >= 3) throw new Error("连续三个列表读取失败，已暂停同步");
      if (list !== selected.at(-1)) await sleep(1200, signal);
    }
    return "收藏与合集 · 已完成 " + completed + " 个，数量差异 " + warnings + " 个，失败 " + failed + " 个";
  });
}

async function syncImported(signal, mode = "smart") {
  const creators = (await readAll("creators")).filter(creator => !creator.libraryOnly);
  if (!creators.length) throw new Error("请先导入关注列表或输入 UP 主 UID。");
  const uids = creators.map(creator => creator.uid);
  if (mode === "smart") {
    const states = await readAll("syncStates");
    mode = pendingSources(uids.map(uid => ({ kind: "uploads", uid })), states).length ? "resume" : "incremental";
  }
  return syncUploads(uids, signal, mode);
}

function downloadFile(name, content, mime) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function backupDate() {
  return new Date().toISOString().slice(0, 10);
}

async function downloadUidList() {
  if (restoring || changingImports) throw new Error("正在修改本地数据，请稍后导出");
  const [creators, states] = await Promise.all([readAll("creators"), readAll("syncStates")]);
  const scope = $("uidScope").value;
  const text = exportUids(scope, creators, states, $("account").value.trim());
  if (!text) throw new Error("当前导出范围没有 UID");
  downloadFile(`bilibili-uids-${scope}-${backupDate()}.txt`, text, "text/plain;charset=utf-8");
  showToast(`已导出 ${text.split(/\r?\n/).length} 个 UID`);
}

async function downloadBackup() {
  if (restoring || changingImports) throw new Error("正在修改本地数据，请稍后导出");
  const [data, launcher] = await Promise.all([exportDatabase(), chrome.storage.local.get(["launcherEnabled", "launcherPosition"])]);
  const backup = {
    format: "bilibili-random-feed-backup", version: 1, exportedAt: new Date().toISOString(),
    data, settings: { ...launcher, theme: localStorage.getItem("theme") }
  };
  downloadFile(`bilibili-random-feed-${backupDate()}.json`, JSON.stringify(backup), "application/json");
  showToast("已导出完整数据库备份");
}

async function restoreBackup() {
  if (!ownsDashboard || controller || restoring || changingImports) return;
  const file = $("backupFile").files[0];
  if (!file) throw new Error("请先选择 JSON 备份文件");
  restoring = true;
  $("restoreBackup").disabled = true;
  try {
    const backup = validateBackup(JSON.parse(await file.text()));
    const count = backup.data;
    if (!confirm(`恢复此备份将替换当前数据库。备份包含 ${count.creators.length} 位 UP 主和 ${count.videos.length} 条视频。确认恢复？`)) return;
    await withWriteLock(async () => {
      const currentSettings = await chrome.storage.local.get(["launcherEnabled", "launcherPosition"]);
      await restoreDatabase(backup.data, { ...currentSettings, theme: localStorage.getItem("theme") });
      try {
        const settings = backup.settings || {};
        if (["light", "dark"].includes(settings.theme)) localStorage.setItem("theme", settings.theme);
        else localStorage.removeItem("theme");
        const launcherSettings = { launcherEnabled: settings.launcherEnabled !== false };
        const position = settings.launcherPosition;
        if (position && ["top", "bottom", "left", "right"].includes(position.edge) && Number.isFinite(position.offset)) {
          launcherSettings.launcherPosition = position;
        } else {
          await chrome.storage.local.remove("launcherPosition");
        }
        await chrome.storage.local.set(launcherSettings);
      } catch (error) {
        alert(`数据库已恢复，但外观设置恢复失败：${error.message}`);
      }
      location.reload();
    });
  } finally {
    restoring = false;
    $("restoreBackup").disabled = Boolean(controller);
  }
}

async function downloadRecovery() {
  if (restoring) throw new Error("正在恢复备份，请稍后导出");
  const snapshot = await exportRecoveryDatabase();
  if (!snapshot) throw new Error("当前没有恢复前的自动备份");
  const backup = { format: "bilibili-random-feed-backup", version: 1, ...snapshot };
  downloadFile(`bilibili-random-feed-recovery-${backupDate()}.json`, JSON.stringify(backup), "application/json");
  showToast("已导出恢复前的自动备份");
}

$("theme").addEventListener("click", () => {
  if (restoring) return showToast("正在恢复备份，请稍后操作");
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("theme", theme);
  updateThemeButton();
});
$("emptySync").addEventListener("click", openSync);
$("manageOpen").addEventListener("click", openManager);
$("manageClose").addEventListener("click", () => managerDialog.close());
for (const button of managerDialog.querySelectorAll("[data-panel]")) button.addEventListener("click", () => showPanel(button.dataset.panel));
$("creatorSort").addEventListener("change", () => renderCreatorManager().catch(error => showToast(error.message)));
$("creatorSearch").addEventListener("input", () => renderCreatorManager().catch(error => showToast(error.message)));
$("enableAll").addEventListener("click", () => changeAllCreatorRecommendations(true).catch(error => showToast(error.message)));
$("disableAll").addEventListener("click", () => changeAllCreatorRecommendations(false).catch(error => showToast(error.message)));
$("launcherEnabled").addEventListener("change", async event => {
  const enabled = event.target.checked;
  if (restoring) { event.target.checked = !enabled; return showToast("正在恢复备份，请稍后操作"); }
  event.target.disabled = true;
  try {
    await chrome.storage.local.set({ launcherEnabled: enabled });
    showToast(enabled ? "已显示 B站悬浮球" : "已关闭悬浮球，可通过扩展工具栏打开推荐页");
  } catch (error) {
    event.target.checked = !enabled;
    showToast(error.message);
  } finally { event.target.disabled = false; }
});
chrome.storage.local.get("launcherEnabled").then(settings => {
  $("launcherEnabled").checked = settings.launcherEnabled !== false;
}).catch(error => showToast(error.message));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.launcherEnabled) $("launcherEnabled").checked = changes.launcherEnabled.newValue !== false;
});
document.addEventListener("click", event => {
  if (!event.target.closest(".source-switch")) showSourceMenu();
  if (!event.target.closest("#syncMore")) $("syncMore").open = false;
  if (!event.target.closest(".card-menu")) {
    for (const menu of $("videos").querySelectorAll(".card-menu[open]")) menu.open = false;
  }
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    if (!$("modePanel").hidden) $("modeToggle").focus();
    if (!$("libraryPanel").hidden) $("librarySource").focus();
    showSourceMenu();
    $("syncMore").open = false;
    for (const menu of $("videos").querySelectorAll(".card-menu[open]")) menu.open = false;
  }
});
function selectSource(scope, mode = preferences.mode) {
  showSourceMenu();
  return changePreferences({ scope, mode }).catch(error => showToast(error.message));
}

$("allSource").addEventListener("click", () => selectSource("all"));
$("uploadSource").addEventListener("click", () => selectSource("uploads"));
$("modeToggle").addEventListener("click", () => showSourceMenu($("modePanel").hidden ? "modePanel" : ""));
$("videoMode").addEventListener("click", () => selectSource("uploads", "video"));
$("creatorMode").addEventListener("click", () => selectSource("uploads", "creator"));
$("librarySource").addEventListener("click", () => {
  const opening = $("libraryPanel").hidden;
  showSourceMenu(opening ? "libraryPanel" : "");
  if (opening && preferences.scope !== "library") changePreferences({ scope: "library" }).catch(error => showToast(error.message));
});
$("librarySearch").addEventListener("input", renderLibraryManager);
$("readManagerLibrary").addEventListener("click", () => runJob(readCatalog));
$("readLibrary").addEventListener("click", () => runJob(readCatalog));
$("syncLibrary").addEventListener("click", () => {
  showSourceMenu();
  openSync();
  return runJob(syncLibrary);
});
$("scrollFab").addEventListener("click", () => {
  if (fabScrolled) {
    window.scrollTo({ top: 0, behavior: "smooth" });
  } else {
    resetFeed().catch(error => showToast(error.message));
  }
});
$("brandHome").addEventListener("click", () => resetFeed().catch(error => showToast(error.message)));
updateScrollFab();

$("account").addEventListener("input", () => { manualAccount = Boolean($("account").value.trim()); });
$("detect").addEventListener("click", () => runJob(async signal => {
  const uid = await detectAccount(signal);
  manualAccount = false;
  $("account").value = uid;
  return "已识别登录账号 UID。";
}));
$("following").addEventListener("click", () => runJob(async signal => {
  const uid = normalizeUid(manualAccount ? $("account").value.trim() : await detectAccount(signal));
  if (!/^\d{1,20}$/.test(uid)) throw new Error("UID 必须是 1–20 位数字");
  $("account").value = uid;
  const source = { kind: "following", uid };
  const previous = (await readAll("syncStates")).find(state => state.key === sourceKey(source));
  const result = await syncPages(source, signal, "关注列表", previous);
  return `关注列表 ${result.scannedPages}/${result.pages ?? "?"} 页，${result.ids.length} 条。${stateLabel(result)}：${result.reason}`;
}));
$("uploads").addEventListener("click", () => runJob(signal => syncUploads(parseUids($("uids").value), signal, "incremental", true)));
$("all").addEventListener("click", () => runJob(signal => syncImported(signal)));
$("retryFailed").addEventListener("click", () => runJob(signal => syncImported(signal, "failed")));
$("retryWarnings").addEventListener("click", () => runJob(signal => syncImported(signal, "warning")));
$("verifyUpdated").addEventListener("click", () => runJob(signal => syncImported(signal, "verifyUpdated")));
$("updateAll").addEventListener("click", () => runJob(signal => syncImported(signal, "incremental")));
$("refreshAll").addEventListener("click", () => runJob(signal => syncImported(signal, "full")));
$("exportUids").addEventListener("click", () => downloadUidList().catch(error => showToast(error.message)));
$("exportBackup").addEventListener("click", () => downloadBackup().catch(error => showToast(error.message)));
$("restoreBackup").addEventListener("click", () => restoreBackup().catch(error => showToast(error.message)));
$("exportRecovery").addEventListener("click", () => downloadRecovery().catch(error => showToast(error.message)));
$("cancel").addEventListener("click", () => controller?.abort());

updateThemeButton();
showSourceMenu();
setReady(false);
try {
  if (!await claimDashboard()) {
    $("empty").hidden = false;
    $("emptyText").textContent = "另一个推荐页正在运行。请切换到原推荐页，或关闭原页面后刷新本页。";
    $("emptySync").hidden = true;
  } else {
    const [videos, history, creators, savedPreferences, savedLibrary] = await Promise.all([readAll("videos"), readAll("history"), readAll("creators"), readMeta("feedPreferences"), readMeta("libraryCatalog")]);
    if (savedLibrary?.lists) library = savedLibrary;
    preferences = {
      mode: savedPreferences?.mode === "creator" ? "creator" : "video",
      scope: ["all", "library"].includes(savedPreferences?.scope) ? savedPreferences.scope : "uploads",
      listKey: enabledLists().some(list => list.key === savedPreferences?.listKey) ? savedPreferences.listKey : ""
    };
    feed = new RandomFeed(videos, history, { ...feedOptions(), disabledCreators: creators.filter(creator => creator.recommendEnabled === false).map(creator => creator.uid) });
    renderFeedOptions();
    await refreshCounts();
    await renderSourceStates();
    setReady(true);
    await loadMore();
    updateFeedTail();
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && !modalOpen()) loadMore().catch(error => log(error.message));
    }, { rootMargin: "600px 0px" });
    observer.observe($("sentinel"));
    managerDialog.addEventListener("close", () => {
      $("toast").hidden = true;
      scheduleNearEnd();
    });
  }
} catch (error) {
  setStatus(error.message || String(error));
  log(error.message || String(error));
  $("empty").hidden = false;
  $("emptyText").textContent = error.message || String(error);
  $("emptySync").hidden = true;
  setReady(false);
}
window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
