export const FEED_BATCH_SIZE = 24;

function fromUploads(video) {
  return !video.sources?.length ? !video.unavailable : video.sources.some(key => key.startsWith("uploads:"));
}

export class RandomFeed {
  constructor(videos = [], history = [], options = {}) {
    this.videos = new Map();
    this.history = new Map(history.filter(record => record.excluded).map(record => [record.bvid, record]));
    this.options = { mode: "video", scope: "all", ...options };
    this.disabledCreators = new Set((options.disabledCreators || []).map(String));
    this.random = options.random || Math.random;
    this.cycleSeen = new Set();
    this.countByUid = new Map();
    this.rebuild();
    this.addVideos(videos);
  }

  includesList(key) {
    const { scope, listKeys, listKey } = this.options;
    return scope !== "uploads" && listKeys?.has(key) && (scope === "all" || !listKey || listKey === key);
  }

  eligible(id) {
    const video = this.videos.get(id);
    if (!video || video.unavailable || this.disabledCreators.has(String(video.uid)) || this.history.get(id)?.excluded) return false;
    const sources = video.sources || [];
    const uploads = fromUploads(video);
    if (this.options.scope === "uploads") return uploads;
    if (this.options.scope === "all" && uploads) return true;
    return sources.some(key => this.includesList(key));
  }

  addToQueue(id) {
    if (this.queued.has(id) || this.cycleSeen.has(id) || !this.eligible(id)) return;
    this.queued.add(id);
    if (this.options.mode === "creator") {
      const uid = String(this.videos.get(id).uid || id);
      if (!this.byCreator.has(uid)) {
        this.creatorIds.push(uid);
        this.byCreator.set(uid, []);
      }
      this.byCreator.get(uid).push(id);
    } else {
      this.remaining.push(id);
    }
  }

  rebuild() {
    this.queued = new Set();
    this.remaining = [];
    this.byCreator = new Map();
    this.creatorIds = [];
    for (const id of this.videos.keys()) this.addToQueue(id);
  }

  reset(options = {}) {
    this.options = { ...this.options, ...options };
    this.cycleSeen.clear();
    this.rebuild();
  }

  updateVideo(record, replace = false) {
    const prior = this.videos.get(record.bvid);
    const next = { ...prior, ...record };
    if (!replace && prior && record.sources) {
      const previous = prior.unavailable ? [] : prior.sources?.length ? prior.sources : ["uploads:" + prior.uid];
      next.sources = [...new Set([...previous, ...record.sources])];
    }
    const oldUid = prior && fromUploads(prior) ? String(prior.uid) : null;
    const uid = fromUploads(next) ? String(next.uid) : null;
    if (oldUid !== uid) {
      if (oldUid !== null && this.countByUid.has(oldUid)) {
        const remaining = this.countByUid.get(oldUid) - 1;
        if (remaining) this.countByUid.set(oldUid, remaining);
        else this.countByUid.delete(oldUid);
      }
      if (uid !== null) this.countByUid.set(uid, (this.countByUid.get(uid) || 0) + 1);
    }
    this.videos.set(record.bvid, next);
    return Boolean(prior && (prior.uid !== next.uid || (!prior.unavailable && next.unavailable)));
  }

  addVideos(records) {
    let rebuild = false;
    for (const record of records) {
      if (this.updateVideo(record)) rebuild = true;
      this.addToQueue(record.bvid);
    }
    if (rebuild) this.rebuild();
  }

  replaceSources(records) {
    for (const record of records) this.updateVideo(record, true);
    if (records.length) this.rebuild();
  }

  markUnavailable(ids) {
    let changed = false;
    for (const id of ids) {
      const video = this.videos.get(id);
      if (video && !video.unavailable) {
        this.videos.set(id, { ...video, unavailable: true });
        changed = true;
      }
    }
    if (changed) this.rebuild();
  }

  setListKeys(keys) {
    this.options.listKeys = keys;
    this.rebuild();
  }

  setCreatorEnabled(uid, enabled) {
    this.setCreatorsEnabled([uid], enabled);
  }

  setCreatorsEnabled(uids, enabled) {
    for (const uid of uids) {
      if (enabled) this.disabledCreators.delete(String(uid));
      else this.disabledCreators.add(String(uid));
    }
    this.rebuild();
  }

  setVideoExcluded(id, excluded) {
    if (excluded) this.history.set(id, { bvid: id, excluded, excludedAt: Date.now() });
    else this.history.delete(id);
    this.rebuild();
  }

  applyRemoval({ deleted, retained }, uid) {
    for (const id of deleted) {
      const video = this.videos.get(id);
      if (video && fromUploads(video)) {
        const key = String(video.uid);
        const count = (this.countByUid.get(key) || 0) - 1;
        if (count > 0) this.countByUid.set(key, count);
        else this.countByUid.delete(key);
      }
      this.videos.delete(id);
      this.history.delete(id);
      this.cycleSeen.delete(id);
    }
    for (const video of retained) this.updateVideo(video, true);
    if (uid) this.disabledCreators.delete(uid);
    this.rebuild();
  }

  canLoad() {
    return this.queued.size > 0;
  }

  takeFrom(array, index = Math.floor(this.random() * array.length)) {
    const picked = array[index];
    array[index] = array.at(-1);
    array.pop();
    return picked;
  }

  take() {
    let id;
    if (this.options.mode === "creator") {
      const index = Math.floor(this.random() * this.creatorIds.length);
      const uid = this.creatorIds[index];
      const bucket = this.byCreator.get(uid);
      id = this.takeFrom(bucket);
      if (!bucket.length) {
        this.byCreator.delete(uid);
        this.takeFrom(this.creatorIds, index);
      }
    } else {
      id = this.takeFrom(this.remaining);
    }
    this.queued.delete(id);
    return id;
  }

  nextBatch(limit = FEED_BATCH_SIZE) {
    const records = [];
    while (records.length < limit && this.queued.size) {
      const id = this.take();
      this.cycleSeen.add(id);
      records.push(this.videos.get(id));
    }
    return records;
  }
}
