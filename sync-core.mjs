export function normalizeUid(value) {
  const uid = String(value ?? "").trim();
  if (!/^\d+$/.test(uid)) throw new Error("UID 必须为数字");
  return uid;
}

export function sourceKey(source) {
  if (["folder", "collection"].includes(source.kind)) return source.kind + ":" + normalizeUid(source.id);
  const uid = normalizeUid(source.uid);
  if (!["uploads", "following"].includes(source.kind)) throw new Error("未知数据来源");
  return `${source.kind}:${uid}`;
}

export function isFinished(state) {
  return ["complete", "updated", "warning"].includes(state?.status);
}

// Older versions treated a traversed list with a count discrepancy as "partial".
export function normalizeCheckpoint(state) {
  if (state?.status === "complete" && state.mode === "incremental" && state.scannedPages < state.pages) {
    return { ...state, status: "updated", reason: "已增量收录新投稿，历史页仍待完整核对" };
  }
  if (state?.pages != null && state.scannedPages === state.pages
      && (state.status === "running" || state.status === "partial" && state.reason === "页面总量或去重结果未能完整核验")) {
    const finished = finishCheckpoint(state);
    return { ...finished, updatedAt: state.updatedAt, lastCompleteAt: state.updatedAt, lastFullAt: state.updatedAt };
  }
  return state;
}

export function createCheckpoint(source, previous, mode = "full") {
  previous = normalizeCheckpoint(previous);
  const list = ["folder", "collection"].includes(source.kind);
  const lastCompleteIds = list && previous
    ? [...new Set([...(previous.lastCompleteIds || []), ...previous.ids])]
    : previous?.kind === "following" ? previous.lastCompleteIds ?? (isFinished(previous) ? previous.ids : undefined)
    : undefined;
  const lastCompleteAt = previous?.lastCompleteAt ?? (isFinished(previous) ? previous.updatedAt : undefined);
  const lastFullAt = previous?.lastFullAt ?? (isFinished(previous) ? previous.updatedAt : undefined);
  const incremental = mode === "incremental" && ["complete", "updated"].includes(previous?.status)
    && previous.total === previous.ids.length && lastFullAt
    && Date.now() - lastFullAt < 7 * 24 * 60 * 60 * 1000;
  return {
    ...source,
    key: sourceKey(source),
    status: "running",
    mode: incremental ? "incremental" : "full",
    baselineIds: incremental ? previous.ids : undefined,
    lastFullAt,
    lastCompleteIds,
    lastCompleteAt,
    pages: null,
    total: null,
    scannedPages: 0,
    ids: [],
    duplicateCount: 0,
    pageFingerprints: [],
    reason: "同步中",
    updatedAt: Date.now()
  };
}

export function resumeCheckpoint(source, previous, mode = "resume") {
  previous = normalizeCheckpoint(previous);
  if (mode === "resume" && previous && !isFinished(previous) && previous.scannedPages > 0
      && previous.scannedPages < previous.pages && previous.lastFingerprint != null) {
    return { ...previous, status: "running", reason: "正在恢复同步", updatedAt: Date.now() };
  }
  return createCheckpoint(source, previous, mode);
}

export function matchesSavedPage(state, result) {
  if (result.pages !== state.pages || result.total !== state.total) return false;
  const saved = state.pageFingerprints?.[result.page - 1]
    ?? (result.page === 1 ? state.firstFingerprint : undefined)
    ?? (result.page === state.scannedPages ? state.lastFingerprint : undefined);
  return saved === undefined || saved === result.fingerprint;
}

export function acceptPage(state, result) {
  const nextPage = state.scannedPages + 1;
  if (result.page !== nextPage || !Number.isSafeInteger(result.pages) || result.pages < nextPage) {
    throw new Error("分页页码与预期不一致");
  }
  const list = ["folder", "collection"].includes(state.kind);
  if (state.pages !== null && ((!list && state.pages !== result.pages) || state.total !== result.total)) {
    throw new Error("同步期间页面总量发生变化");
  }
  if (result.total !== null && (!Number.isSafeInteger(result.total) || result.total < 0)) {
    throw new Error("页面总量无效");
  }
  const seen = new Set(state.ids);
  let duplicates = state.duplicateCount;
  for (const record of result.records) {
    const id = state.kind === "following" ? record.uid : record.bvid;
    if (!id) throw new Error("数据条目缺少稳定标识");
    if (seen.has(id)) duplicates++;
    seen.add(id);
  }
  const pageFingerprints = [...(state.pageFingerprints || [])];
  pageFingerprints[result.page - 1] = result.fingerprint;
  return {
    ...state,
    pages: result.pages,
    total: result.total,
    scannedPages: result.page,
    ids: [...seen],
    duplicateCount: duplicates,
    pageFingerprints,
    firstFingerprint: state.firstFingerprint ?? result.fingerprint,
    lastFingerprint: result.fingerprint,
    updatedAt: Date.now()
  };
}

// Only reuse the old suffix when an entire current page matches a contiguous
// portion of the previous list and the combined unique count equals today's total.
export function incrementalIds(state, records) {
  if (state.mode !== "incremental" || !state.baselineIds || !records.length
      || state.duplicateCount || state.total == null || state.scannedPages >= state.pages) return null;
  const ids = records.map(record => record.bvid);
  const start = state.baselineIds.indexOf(ids[0]);
  if (start < 0 || !ids.every((id, index) => state.baselineIds[start + index] === id)) return null;
  const prefix = state.ids.slice(0, -ids.length);
  const suffix = state.baselineIds.slice(start);
  const combined = [...prefix, ...suffix];
  const oldIds = new Set(state.baselineIds);
  const added = prefix.filter(id => !oldIds.has(id)).length;
  // A matching first page with no new records cannot rule out changes deeper in the list.
  // In that situation continue traversing the full list.
  if (!added || state.total !== state.baselineIds.length + added
      || start !== prefix.length - added
      || !prefix.filter(id => oldIds.has(id)).every((id, index) => id === state.baselineIds[index])) return null;
  return combined.length === state.total && new Set(combined).size === combined.length ? combined : null;
}

export function finishCheckpoint(state, error, reusedIds = null, paused = false) {
  const traversed = state.pages !== null && state.scannedPages === state.pages;
  const finished = !error && (traversed || reusedIds !== null);
  const ids = reusedIds ?? state.ids;
  const exact = finished && state.total !== null && ids.length === state.total && state.duplicateCount === 0;
  const status = finished ? (exact ? (reusedIds !== null ? "updated" : "complete") : "warning")
    : paused || error === "同步已停止" ? "paused" : error ? "error" : "partial";
  const difference = state.total == null ? "页面统计未知"
    : ids.length === state.total ? "数量相同"
    : `相差 ${Math.abs(ids.length - state.total)} 条`;
  const result = {
    ...state,
    ids,
    status,
    reason: reusedIds ? "已增量收录新投稿，历史页仍待完整核对"
      : exact ? "页数、条数和去重结果一致"
      : finished ? `已读取全部页面，实际 ${ids.length} / 页面统计 ${state.total ?? "未知"} 条（${difference}），跨页重复 ${state.duplicateCount} 条`
      : error || "还有未读取的页面",
    updatedAt: Date.now()
  };
  if (finished) {
    delete result.baselineIds;
    if (traversed) result.lastFullAt = result.updatedAt;
    result.lastCompleteAt = result.updatedAt;
    if (state.kind === "following" || ["folder", "collection"].includes(state.kind)) {
      result.lastCompleteIds = status === "warning" && state.kind !== "following"
        ? [...new Set([...(state.lastCompleteIds || []), ...ids])] : ids;
    }
  }
  return result;
}

export function pendingSources(sources, states, mode = "resume") {
  const byKey = new Map(states.map(state => [state.key, normalizeCheckpoint(state)]));
  const unique = new Map(sources.map(source => [sourceKey(source), source]));
  return [...unique.values()].filter(source => {
    const state = byKey.get(sourceKey(source));
    if (mode === "failed") return state?.status === "error";
    if (mode === "warning") return state?.status === "warning";
    if (mode === "verifyUpdated") return state?.status === "updated";
    if (mode === "resume" || mode === false) return !isFinished(state);
    return true;
  });
}
