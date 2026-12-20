const DASHBOARD_URL = chrome.runtime.getURL("dashboard.html");
const TEMP_KEY = "randomFeedTemporaryTabs";
let queue = Promise.resolve();
let dashboardTabId;
let temporaryCache;

function serialize(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

function isDashboard(url) {
  return typeof url === "string" && url.split(/[?#]/, 1)[0] === DASHBOARD_URL;
}

function isBilibiliPage(url) {
  try {
    return ["https://www.bilibili.com", "https://space.bilibili.com"].includes(new URL(url).origin);
  } catch {
    return false;
  }
}

function fromDashboard(sender) {
  return sender.id === chrome.runtime.id && sender.tab?.id !== undefined && sender.frameId === 0 && isDashboard(sender.url);
}

function fromBilibili(sender) {
  return sender.id === chrome.runtime.id && sender.tab?.id !== undefined
    && sender.frameId === 0 && isBilibiliPage(sender.url);
}

async function openDashboard(accountUid = "") {
  const tracked = dashboardTabId === undefined ? null : await chrome.tabs.get(dashboardTabId).catch(() => null);
  const existing = tracked && (isDashboard(tracked.pendingUrl) || isDashboard(tracked.url))
    ? tracked : (await chrome.tabs.query({ url: `${DASHBOARD_URL}*` }))[0];
  if (existing?.id !== undefined) {
    dashboardTabId = existing.id;
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.windowId !== undefined) await chrome.windows.update(existing.windowId, { focused: true });
    return;
  }
  const target = accountUid ? `${DASHBOARD_URL}?account=${encodeURIComponent(accountUid)}` : DASHBOARD_URL;
  const created = await chrome.tabs.create({ url: target });
  dashboardTabId = created.id;
}

async function readTemporaryTabs() {
  if (temporaryCache === undefined) {
    const value = (await chrome.storage.session.get(TEMP_KEY))[TEMP_KEY];
    temporaryCache = Array.isArray(value) ? value : [];
  }
  return temporaryCache;
}

async function saveTemporaryTabs(tabs) {
  await chrome.storage.session.set({ [TEMP_KEY]: tabs });
  temporaryCache = tabs;
}

function temporaryUrl(kind, uid) {
  if (kind === "home") return "https://www.bilibili.com/";
  if (!/^\d{1,20}$/.test(uid || "")) throw new Error("无效的同步 UID");
  if (kind === "following") return `https://space.bilibili.com/${uid}/relation/follow`;
  if (kind === "videos") return `https://space.bilibili.com/${uid}/upload/video`;
  throw new Error("未知的临时页面类型");
}

function sameTarget(actual, target) {
  try {
    const a = new URL(actual), b = new URL(target);
    return a.origin === b.origin && a.pathname.replace(/\/$/, "") === b.pathname.replace(/\/$/, "");
  } catch {
    return false;
  }
}

async function createTemporary(owner, kind, uid) {
  const url = temporaryUrl(kind, uid);
  const dashboard = await chrome.tabs.get(owner);
  const tab = await chrome.tabs.create({ url, active: false, openerTabId: owner, windowId: dashboard.windowId });
  try {
    const tabs = await readTemporaryTabs();
    await saveTemporaryTabs([...tabs, { id: tab.id, owner, url }]);
  } catch (error) {
    // The new tab is still ours; close it if we cannot persist ownership.
    await closeOwnedTab({ id: tab.id, owner, url });
    throw error;
  }
  // The dashboard can close while its creation request is still running.
  const ownerTab = await chrome.tabs.get(owner).catch(() => null);
  if (!ownerTab || ((ownerTab.url || ownerTab.pendingUrl) && !isDashboard(ownerTab.url || ownerTab.pendingUrl))) {
    await releaseTemporary(owner, tab.id);
    throw new Error("推荐页面已关闭");
  }
  return { id: tab.id };
}

async function closeOwnedTab(entry) {
  const tab = await chrome.tabs.get(entry.id).catch(() => null);
  if (!tab || tab.active) return;
  // Chrome may remove the opener association when the opener is closed.
  // Stored tab IDs belong to the current browser session and are still checked against their URL.
  if (tab.openerTabId !== undefined && tab.openerTabId !== entry.owner) return;
  if (!sameTarget(tab.pendingUrl || tab.url, entry.url)) return;
  await chrome.tabs.remove(entry.id).catch(() => {});
}

async function releaseTemporary(owner, id) {
  const tabs = await readTemporaryTabs();
  const released = tabs.filter(entry => entry.owner === owner && (id === undefined || entry.id === id));
  if (!released.length) return;
  // Drop ownership first. onRemoved can run while awaiting the browser operation.
  await saveTemporaryTabs(tabs.filter(entry => !released.includes(entry)));
  for (const entry of released) await closeOwnedTab(entry);
}

async function forgetTemporary(id) {
  const tabs = await readTemporaryTabs();
  if (tabs.some(entry => entry.id === id)) await saveTemporaryTabs(tabs.filter(entry => entry.id !== id));
}

chrome.action.onClicked.addListener(() => {
  serialize(() => openDashboard()).catch(console.error);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  let task;
  if (message?.type === "random-feed:open" && fromBilibili(sender)) {
    const uid = /^\d{1,20}$/.test(message.accountUid || "") ? message.accountUid : "";
    task = () => openDashboard(uid);
  } else if (fromDashboard(sender)) {
    const owner = sender.tab.id;
    if (message?.type === "random-feed:tempOpen") task = () => createTemporary(owner, message.kind, message.uid);
    else if (message?.type === "random-feed:tempClose" && Number.isInteger(message.tabId)) {
      task = () => releaseTemporary(owner, message.tabId);
    } else if (message?.type === "random-feed:tempRelease") task = () => releaseTemporary(owner);
  }
  if (!task) return false;
  serialize(task).then(result => sendResponse({ ok: true, ...result }), error => {
    sendResponse({ ok: false, error: String(error.message || error) });
  });
  return true;
});

chrome.tabs.onRemoved.addListener(id => {
  serialize(async () => {
    if (id === dashboardTabId) dashboardTabId = undefined;
    await forgetTemporary(id);
    await releaseTemporary(id);
  }).catch(console.error);
});

chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.status === "loading" || (change.url && !isDashboard(change.url))) {
    serialize(() => releaseTemporary(id)).catch(console.error);
  }
});

// A temporary tab becomes user-owned when the user activates it.
chrome.tabs.onActivated.addListener(({ tabId }) => {
  serialize(() => forgetTemporary(tabId)).catch(console.error);
});
