import { isFinished, normalizeCheckpoint } from "./sync-core.mjs";

export function creatorOrigins(creators, states) {
  const origins = new Map(creators.map(creator => [String(creator.uid), {
    manual: creator.manual === true, accounts: new Set(creator.followingAccounts || [])
  }]));
  // Infer known provenance for databases written before source tags existed.
  for (const state of states) {
    if (state.kind !== "following") continue;
    for (const uid of [...(state.lastCompleteIds || []), ...state.ids]) {
      origins.get(String(uid))?.accounts.add(String(state.uid));
    }
  }
  return origins;
}

export function exportUids(scope, creators, states, account = "") {
  creators = creators.filter(creator => !creator.libraryOnly);
  const normalized = states.map(normalizeCheckpoint);
  let uids;
  if (scope === "following") {
    const snapshots = normalized.filter(state => state.kind === "following"
      && (!account || String(state.uid) === account) && (state.lastCompleteIds || isFinished(state)));
    snapshots.sort((a, b) => (b.lastCompleteAt ?? b.updatedAt) - (a.lastCompleteAt ?? a.updatedAt));
    const latest = snapshots[0];
    if (!latest) throw new Error("没有可导出的已完成关注列表，请先同步关注列表");
    uids = latest.lastCompleteIds ?? latest.ids;
  } else if (scope === "pending") {
    const completed = new Set(normalized.filter(state => state.kind === "uploads" && isFinished(state)).map(state => String(state.uid)));
    uids = creators.filter(creator => !completed.has(String(creator.uid))).map(creator => creator.uid);
  } else {
    uids = creators.map(creator => creator.uid);
  }
  return [...new Set(uids.map(String))].join("\r\n");
}

export function validateBackup(backup) {
  const invalid = field => { throw new Error(`备份格式无效或版本不受支持（${field}）`); };
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(backup) || backup.format !== "bilibili-random-feed-backup" || backup.version !== 1) invalid("版本");
  const data = backup.data;
  const stores = ["creators", "videos", "syncStates", "history", "meta"];
  if (!object(data) || !stores.every(key => Array.isArray(data[key]))) invalid("数据库");
  const uid = value => typeof value === "string" && /^\d+$/.test(value);
  const bvid = value => typeof value === "string" && /^BV[0-9A-Za-z_\-]+$/.test(value);
  const text = value => typeof value === "string";
  const bool = value => typeof value === "boolean";
  const integer = value => Number.isSafeInteger(value) && value >= 0;
  const time = value => value === null || integer(value);
  const list = (value, predicate) => Array.isArray(value) && value.every(predicate);
  const optional = (value, predicate) => value === undefined || predicate(value);
  const distinct = (value, predicate) => list(value, predicate) && new Set(value).size === value.length;
  function unique(rows, key, valid, name) {
    const seen = new Set();
    for (const row of rows) {
      if (!row || typeof row !== "object" || !valid(row) || seen.has(row[key])) invalid(name);
      seen.add(row[key]);
    }
    return seen;
  }
  unique(data.creators, "uid", row => object(row) && uid(row.uid)
    && optional(row.name, text) && optional(row.libraryOnly, bool) && optional(row.manual, bool) && optional(row.recommendEnabled, bool)
    && optional(row.followingAccounts, value => distinct(value, uid)), "UP 主");
  const videoIds = unique(data.videos, "bvid", row => object(row) && bvid(row.bvid) && uid(row.uid)
    && text(row.title) && ["author", "cover", "published", "duration", "url"].every(key => optional(row[key], text))
    && optional(row.sources, value => distinct(value, text))
    && optional(row.unavailable, bool) && optional(row.unavailableAt, time), "视频");
  unique(data.history, "bvid", row => object(row) && bvid(row.bvid)
    && ["excluded", "watched"].every(key => optional(row[key], bool))
    && ["excludedAt", "watchedAt", "recommendedAt"].every(key => optional(row[key], time)), "历史记录");
  unique(data.syncStates, "key", row => {
    if (!object(row)) return false;
    const isList = ["folder", "collection"].includes(row.kind);
    if (isList ? !uid(row.id) : !uid(row.uid) || !["following", "uploads"].includes(row.kind)) return false;
    const idCheck = row.kind === "following" ? uid : bvid;
    // Following snapshots describe the source account, independently of local imports.
    const existing = row.kind === "following" ? null : videoIds;
    const knownIds = value => distinct(value, id => idCheck(id) && (!existing || existing.has(id)));
    const pagesValid = row.pages === null ? row.scannedPages === 0
      : integer(row.pages) && row.pages > 0 && row.pages >= row.scannedPages;
    if (row.key !== `${row.kind}:${isList ? row.id : row.uid}` || !knownIds(row.ids)
        || !integer(row.scannedPages) || !pagesValid
        || !(row.total === null || integer(row.total)) || !integer(row.duplicateCount)
        || !["running", "complete", "updated", "warning", "partial", "error", "paused"].includes(row.status)
        || !optional(row.mode, value => ["full", "incremental"].includes(value))
        || !optional(row.baselineIds, knownIds) || !optional(row.lastCompleteIds, knownIds)
        || !optional(row.reason, text) || !integer(row.updatedAt)
        || !optional(row.lastCompleteAt, time) || !optional(row.lastFullAt, time)
        || !optional(row.firstFingerprint, text) || !optional(row.lastFingerprint, text)
        || !optional(row.pageFingerprints, value => list(value, fingerprint => fingerprint === null || text(fingerprint)))) return false;
    if (["complete", "updated"].includes(row.status) && (row.total !== row.ids.length || row.duplicateCount !== 0)) return false;
    if (row.status === "warning" && row.pages !== row.scannedPages) return false;
    if (["complete", "updated"].includes(row.status) && row.scannedPages < row.pages && row.mode !== "incremental") return false;
    if (row.status === "updated" && (row.mode !== "incremental" || row.scannedPages >= row.pages)) return false;
    return true;
  }, "同步进度");
  unique(data.meta, 0, row => Array.isArray(row) && row.length === 2 && typeof row[0] === "string"
    && (row[0] !== "feedPreferences" || object(row[1]) && optional(row[1].mode, mode => ["video", "creator"].includes(mode))), "设置");
  const meta = new Map(data.meta);
  const preferences = meta.get("feedPreferences");
  if (preferences && (!optional(preferences.scope, value => ["all", "uploads", "library"].includes(value))
      || !optional(preferences.listKey, text))) invalid("推荐范围");
  const catalog = meta.get("libraryCatalog");
  if (catalog !== undefined) {
    if (!object(catalog) || !uid(catalog.account) || !Array.isArray(catalog.lists)) invalid("收藏列表");
    unique(catalog.lists, "key", row => object(row) && ["folder", "collection"].includes(row.kind)
      && uid(row.id) && row.key === row.kind + ":" + row.id && text(row.title) && bool(row.created)
      && (row.count === null || integer(row.count)) && (row.owner === "" || uid(row.owner))
      && text(row.ownerName) && optional(row.recommendEnabled, bool), "收藏列表");
  }
  if (!optional(backup.settings, settings => object(settings)
      && optional(settings.theme, value => value === null || ["light", "dark"].includes(value))
      && optional(settings.launcherEnabled, bool)
      && optional(settings.launcherPosition, value => object(value) && ["top", "bottom", "left", "right"].includes(value.edge)
        && Number.isFinite(value.offset) && value.offset >= 0 && value.offset <= 1))) invalid("外观设置");
  return backup;
}
