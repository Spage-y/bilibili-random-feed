export const FEED_BATCH_SIZE = 24;

export class RandomFeed {
  constructor(videos = [], history = [], options = {}) {
    this.videos = new Map();
    this.history = new Map(history.filter(record => record.excluded).map(record => [record.bvid, record]));
    this.options = { mode: options.mode || "video" };
    this.disabledCreators = new Set((options.disabledCreators || []).map(String));
    this.random = options.random || Math.random;
    this.cycleSeen = new Set();
    this.countByUid = new Map();
    this.rebuild();
    this.addVideos(videos);
  }

  eligible(id) {
    return !this.videos.get(id)?.unavailable
      && !this.disabledCreators.has(String(this.videos.get(id)?.uid))
      && !this.history.get(id)?.excluded;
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

  addVideos(records) {
    let rebuild = false;
    for (const record of records) {
      const prior = this.videos.get(record.bvid);
      const uid = String(record.uid ?? prior?.uid ?? "");
      if (!prior || String(prior.uid ?? "") !== uid) {
        if (prior) {
          const oldUid = String(prior.uid ?? "");
          this.countByUid.set(oldUid, this.countByUid.get(oldUid) - 1);
          rebuild = true;
        }
        this.countByUid.set(uid, (this.countByUid.get(uid) || 0) + 1);
      }
      if (prior && Boolean(prior.unavailable) !== Boolean(record.unavailable ?? prior.unavailable)) rebuild = true;
      this.videos.set(record.bvid, { ...prior, ...record });
      this.addToQueue(record.bvid);
    }
    if (rebuild) this.rebuild();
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
