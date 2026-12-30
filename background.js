/* Browser service worker. Export the same engine for isolated unit tests. */
if (typeof importScripts === 'function') importScripts('media.js');
(function (root) {
  'use strict';
  const media = typeof module !== 'undefined' && module.exports ? require('./media.js') : root.XCopyMedia;
  const ACTIVE = new Set(['queued', 'converting', 'downloading']);
  const CAT_IDS = ['jfedfbgedapdagkghmgibemcoggfppbb', 'oohmdefbjalncfplafanlagojlakmjci'];
  const formatFor = job => job.format || (job.type === 'animated_gif' ? 'gif' : 'mp4');
  const gifModes = ['slim', 'source', 'compact', 'custom', 'mosaic'];
  const gifModeFor = job => gifModes.includes(job.gifMode) ? job.gifMode : 'slim';
  function conversionSettings(message, items) {
    if (!['custom', 'mosaic'].includes(message.gifMode)) return;
    const { colors, fps, columns } = message.settings || {};
    if (message.format !== 'gif' || ![128, 256].includes(colors) || ![0, 10, 15, 30, 60].includes(fps)) throw new Error('GIF 参数无效');
    if (message.gifMode === 'custom') return { colors, fps };
    if (items.length < 2 || !Number.isInteger(columns) || columns < 1 || items.length % columns ||
        !items.some(item => item && item.type !== 'photo')) throw new Error('动图布局与素材数量不匹配');
    if (items.some(item => !item?.url)) throw new Error('未取得全部切片，请先播放动图再试');
    return { colors, fps, columns, tiles: items.map(({ type, url }) => ({ type, url })) };
  }
  function createService(api, dependencies = {}) {
    const request = dependencies.fetch || fetch;
    const now = dependencies.now || Date.now;
    const IMAGE_LIMIT = 24 * 1024 ** 2, ORIGINAL_LIMIT = 16 * 1024 ** 2;
    const CACHE_LIMIT = 16 * 1024 ** 2, PREFETCH_LIMIT = 8 * 1024 ** 2;
    const PREFETCH_RAW_LIMIT = 3 * 1024 ** 2 - 128, CACHE_TTL = 120000;
    const originalCache = new Map(), pendingImages = new Map(), imageQueue = [], owners = new Map();
    const later = dependencies.setTimeout || setTimeout, cancelTimer = dependencies.clearTimeout || clearTimeout;
    let cachedImageBytes = 0, activeImages = 0, activePrefetch = 0, expiryTimer;
    let jobs = [], gifQueue = Promise.resolve(), creating, stagingMerged = false;
    let mergedFiles = [], activeMergedFile = null, mergedFileQueue = Promise.resolve();
    let clipboardBatches = [], activeClipboardBatch = null, clipboardBatchQueue = Promise.resolve(), clipboardUpload = null;
    const downloadWaiters = new Map();
    const mergedFileStore = api.storage.local;
    const ready = (async () => {
      const saved = await api.storage.session.get('jobs');
      jobs = Array.isArray(saved.jobs) ? saved.jobs.slice(-100) : [];
      for (const job of jobs.filter(item => ACTIVE.has(item.status))) {
        if (job.downloadId) {
          const [item] = await api.downloads.search({ id: job.downloadId });
          job.status = item?.state === 'complete' ? 'complete' : item?.state === 'in_progress' ? 'downloading' : 'failed';
          if (formatFor(job) === 'gif' && job.status === 'complete') job.fileUrl = availableGifUrl(item) || undefined;
        } else job.status = 'failed';
        if (job.status === 'failed') job.error = '扩展后台已重启，请重试此任务';
      }
      const cached = await mergedFileStore.get(['mergedClipboardFiles','activeMergedClipboardId','clipboardImageBatches','activeClipboardBatchId']);
      mergedFiles = Array.isArray(cached.mergedClipboardFiles) ? cached.mergedClipboardFiles.filter(file => Number.isInteger(file.id) && Number.isFinite(file.createdAt)) : [];
      activeMergedFile = cached.activeMergedClipboardId ?? null;
      clipboardBatches = Array.isArray(cached.clipboardImageBatches)
        ? cached.clipboardImageBatches.filter(batch => batch && typeof batch.id === 'string' && Number.isFinite(batch.createdAt) &&
          Array.isArray(batch.files) && batch.files.length && batch.files.every(file => Number.isInteger(file.id) && typeof file.leaf === 'string'))
        : [];
      activeClipboardBatch = typeof cached.activeClipboardBatchId === 'string' ? cached.activeClipboardBatchId : null;
      await cleanClipboardBatches(2).catch(() => {});
    })();
    function senderKind(sender) {
      if (sender?.id !== api.runtime.id) throw new Error('不接受外部调用');
      if (sender.url === api.runtime.getURL('offscreen.html')) return 'offscreen';
      if (sender.url === api.runtime.getURL('popup.html')) return 'popup';
      try {
        const url = new URL(sender.url);
        if (sender.tab?.id >= 0 && url.protocol === 'https:' && ['x.com', 'twitter.com'].includes(url.hostname)) return 'page';
      } catch { /* Reject unknown senders. */ }
      throw new Error('调用来源无效');
    }
    async function save(job, notify = true) {
      await api.storage.session.set({ jobs: JSON.parse(JSON.stringify(jobs)) });
      if (job && notify) {
        try { await api.tabs.sendMessage(job.tabId, { type: 'xCopyJobUpdate', job: { ...job } }); } catch { /* Tab may be closed. */ }
      }
    }
    async function ensureOffscreen() {
      const contexts = await api.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [api.runtime.getURL('offscreen.html')] });
      if (contexts.length) return;
      if (!creating) creating = api.offscreen.createDocument({ url: 'offscreen.html', reasons: ['WORKERS', 'BLOBS', 'CLIPBOARD'], justification: 'Process X media locally and add downloaded GIFs to the clipboard.' }).finally(() => { creating = null; });
      await creating;
    }
    async function offscreen(message) {
      await ensureOffscreen();
      let result = await api.runtime.sendMessage({ target: 'offscreen', ...message });
      const started = now();
      // Each request returns promptly, including conversions over Chrome's
      // five-minute per-request limit. Offscreen heartbeats retain progress.
      while (result?.ok && result.pending) {
        if (now() - started > 11 * 60 * 1000) throw new Error('GIF 转换结果等待超时，请重试');
        await new Promise(resolve => later(resolve, 3000));
        result = await api.runtime.sendMessage({ target: 'offscreen', type: 'getConversionResult', conversionId: message.conversionId });
      }
      if (!result?.ok) throw new Error(result?.error || 'GIF 转换器无响应');
      return result;
    }
    async function readLimited(response, limit, signal) {
      if (!response.ok) throw new Error(`媒体请求失败（HTTP ${response.status}）`);
      const max = () => typeof limit === 'function' ? limit() : limit;
      const oversized = maximum => Object.assign(new Error('原图过大，无法安全写入剪贴板'), { speculativeLimit: maximum === PREFETCH_RAW_LIMIT });
      const advertisedLimit = max();
      if (Number(response.headers.get('content-length')) > advertisedLimit) {
        const error = oversized(advertisedLimit);
        await response.body?.cancel();
        throw error;
      }
      const reader = response.body.getReader(), chunks = [];
      const stop = () => { void reader.cancel().catch(() => {}); };
      signal?.addEventListener('abort', stop, { once: true });
      let size = 0;
      try {
        for (;;) {
          if (signal?.aborted) throw new Error('原图读取已取消');
          const { done, value } = await reader.read();
          if (signal?.aborted) throw new Error('原图读取已取消');
          if (done) break;
          size += value.length;
          const maximum = max();
          if (size > maximum) { const error = oversized(maximum); await reader.cancel(); throw error; }
          chunks.push(value);
        }
      } finally { signal?.removeEventListener('abort', stop); reader.releaseLock(); }
      const data = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
      return data;
    }
    function ownerKey(sender, name = 'default') {
      if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(name)) throw new Error('图片所有者无效');
      return JSON.stringify([sender.tab.id, sender.documentId || `frame:${sender.frameId ?? 0}`, name]);
    }
    function imageOwner(sender, name) {
      const key = ownerKey(sender, name);
      if (!owners.has(key)) {
        if (owners.size >= 256) throw new Error('图片所有者过多，请稍后重试');
        owners.set(key, { key, tabId: sender.tab.id, urls: new Set(), consumers: new Set(), batches: new Set(), live: true });
      }
      return owners.get(key);
    }
    function forgetUrl(url, entry) {
      for (const key of entry.owners) {
        const owner = owners.get(key);
        if (!owner) continue;
        owner.urls.delete(url);
        if (!owner.urls.size && !owner.batches.size && !owner.port) owners.delete(key);
      }
    }
    function removeCachedImage(url) {
      const existing = originalCache.get(url);
      if (existing) { cachedImageBytes -= existing.cost; originalCache.delete(url); forgetUrl(url, existing); }
    }
    function expireImages() {
      expiryTimer = undefined;
      for (const [url, entry] of originalCache) if (entry.expires <= now()) removeCachedImage(url);
      scheduleExpiry();
    }
    function scheduleExpiry() {
      if (expiryTimer) cancelTimer(expiryTimer);
      expiryTimer = undefined;
      if (!originalCache.size) return;
      const expires = Math.min(...Array.from(originalCache.values(), entry => entry.expires));
      expiryTimer = later(expireImages, Math.max(1, expires - now()));
      expiryTimer?.unref?.();
    }
    function releaseOwner(owner, keepUrls) {
      const keep = new Set(keepUrls || []);
      for (const batch of owner.batches) for (const url of batch.allowed) if (!keep.has(url)) batch.allowed.delete(url);
      for (const consumer of owner.consumers) if (!keep.has(consumer.url)) consumer.cancel();
      const referenced = new Set([...owner.urls, ...Array.from(owner.consumers, consumer => consumer.url)]);
      for (const url of referenced) {
        if (keep.has(url)) continue;
        owner.urls.delete(url);
        const cached = originalCache.get(url);
        if (cached) { cached.owners.delete(owner.key); if (!cached.owners.size) removeCachedImage(url); }
        const work = pendingImages.get(url);
        if (work) {
          work.owners.delete(owner.key); work.foreground.delete(owner.key);
          if (!work.owners.size) {
            pendingImages.delete(url);
            work.controller.abort();
            work.reject(new Error('原图读取已取消'));
          }
        }
      }
      if (keepUrls === undefined) { owner.live = false; if (owners.get(owner.key) === owner) owners.delete(owner.key); }
      scheduleExpiry();
      pumpImages();
    }
    function pumpImages() {
      while (activeImages < 3) {
        // A user click can promote an already queued speculative read.
        let index = imageQueue.findIndex(work => work.owners.size && work.foreground.size);
        if (index < 0 && !activePrefetch) index = imageQueue.findIndex(work => work.owners.size);
        if (index < 0) break;
        const work = imageQueue.splice(index, 1)[0];
        const speculative = !work.foreground.size;
        activeImages++; if (speculative) activePrefetch++;
        const finish = (error, image) => {
          if (pendingImages.get(work.url) === work) {
            pendingImages.delete(work.url);
            if (!originalCache.has(work.url)) forgetUrl(work.url, work);
          }
          if (error) work.reject(error); else work.resolve(image);
        };
        void runImage(work).then(image => finish(null, image), error => finish(error)).finally(() => {
          activeImages--; if (speculative) activePrefetch--;
          pumpImages();
        });
      }
      // Released queued work has already been rejected; do not retain its closures.
      for (let index = imageQueue.length - 1; index >= 0; index--) if (!imageQueue[index].owners.size) imageQueue.splice(index, 1);
    }
    async function runImage(work) {
      const { url, controller } = work;
      const timeout = later(() => controller.abort(), 30000);
      timeout?.unref?.();
      let onAbort;
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(new Error('原图读取已取消或超时'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      });
      const reading = (async () => {
        const response = await request(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted) { await response.body?.cancel(); throw new Error('原图读取已取消'); }
        if (response.url && (media.originalImageUrl(response.url) !== url || new URL(response.url).searchParams.get('name') !== 'orig')) throw new Error('原图请求发生了意外跳转，未接受缩略图');
        const type = (response.headers.get('content-type') || '').split(';')[0].trim();
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) throw new Error('服务器没有返回可复制的原图');
        const bytes = await readLimited(response, () => work.foreground.size ? ORIGINAL_LIMIT : PREFETCH_RAW_LIMIT, controller.signal);
        const image = { url, dataUrl: `data:${type};base64,${encodeBase64(bytes)}`, size: bytes.length, type };
        if (controller.signal.aborted || !work.owners.size || pendingImages.get(url) !== work) throw new Error('原图读取已取消');
        const cost = image.dataUrl.length * 2;
        // Large click reads still return unchanged bytes, but do not enter the bounded cache.
        if (cost <= CACHE_LIMIT) {
          originalCache.set(url, { image, cost, owners: new Set(work.owners), expires: now() + CACHE_TTL });
          cachedImageBytes += cost;
          while (cachedImageBytes > CACHE_LIMIT || originalCache.size > 24) removeCachedImage(originalCache.keys().next().value);
          scheduleExpiry();
        }
        return image;
      })();
      try { return await Promise.race([reading, cancelled]); }
      finally { cancelTimer(timeout); controller.signal.removeEventListener('abort', onAbort); controller.abort(); }
    }
    function encodeBase64(bytes) {
      if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
      let binary = '';
      for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
      return btoa(binary);
    }
    async function getOriginalImage(url, owner, speculative, retried = false) {
      if (!owner.live) throw new Error('原图读取已取消');
      const cached = originalCache.get(url);
      if (cached && cached.expires > now()) {
        owner.urls.add(url); cached.owners.add(owner.key);
        originalCache.delete(url); originalCache.set(url, cached);
        return cached.image;
      }
      removeCachedImage(url);
      let work = pendingImages.get(url);
      if (!work) {
        if (pendingImages.size >= 64 || (speculative && Array.from(pendingImages.values()).filter(item => !item.foreground.size).length >= 32)) throw new Error('图片请求过多，请稍后重试');
        let resolve, reject;
        const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
        work = { url, owners: new Set(), foreground: new Set(), controller: new AbortController(), promise, resolve, reject };
        pendingImages.set(url, work); imageQueue.push(work);
      }
      owner.urls.add(url);
      const consumer = { url, live: true };
      const cancelled = new Promise((_, reject) => {
        consumer.cancel = () => { consumer.live = false; reject(new Error('原图读取已取消')); };
      });
      owner.consumers.add(consumer);
      work.owners.add(owner.key);
      if (!speculative) work.foreground.add(owner.key);
      pumpImages();
      try {
        const image = await Promise.race([work.promise, cancelled]);
        if (!owner.live || !consumer.live) throw new Error('原图读取已取消');
        return image;
      } catch (error) {
        // A click can arrive while the speculative stream is already rejecting its size cap.
        if (!speculative && !retried && error.speculativeLimit && owner.live && consumer.live) {
          if (pendingImages.get(url) === work) pendingImages.delete(url);
          return await getOriginalImage(url, owner, false, true);
        }
        throw error;
      } finally {
        owner.consumers.delete(consumer);
        if (!originalCache.has(url) && pendingImages.get(url) !== work) owner.urls.delete(url);
      }
    }
    async function prepareImages(urls, owner, speculative = false, pair = false) {
      if (!Array.isArray(urls) || urls.length > (pair ? 2 : media.MAX_MEDIA)) throw new Error('图片列表无效');
      for (const url of urls) if (!media.originalImageUrl(url) || media.originalImageUrl(url) !== url) throw new Error('只能读取有效的 orig 原图地址');
      if (owner.batches.size >= 64) throw new Error('图片请求过多，请稍后重试');
      const batch = { allowed: new Set(urls) };
      owner.batches.add(batch);
      const result = new Array(urls.length);
      let next = 0, total = 0, failure;
      const workers = Array.from({ length: Math.min(3, urls.length) }, async () => {
        while (!failure && owner.live && next < urls.length) {
          const index = next++;
          if (!batch.allowed.has(urls[index])) continue;
          try {
            const image = await getOriginalImage(urls[index], owner, speculative);
            const cost = speculative ? image.dataUrl.length * 2 : image.size;
            if (speculative && total + cost > PREFETCH_LIMIT) continue;
            total += cost;
            if (!speculative && !pair && total > IMAGE_LIMIT) throw new Error('原图合计超过 24 MiB，无法安全写入剪贴板');
            result[index] = image;
          } catch (error) { if (!speculative) failure ||= error; }
        }
      });
      try {
        await Promise.all(workers);
        if (failure) throw failure;
        if (!owner.live && !speculative) throw new Error('原图读取已取消');
        return speculative ? result.filter(image => image && owner.live && batch.allowed.has(image.url)) : result;
      } finally {
        owner.batches.delete(batch);
        if (!owner.urls.size && !owner.batches.size && !owner.port && owners.get(owner.key) === owner) owners.delete(owner.key);
      }
    }
    api.runtime.onConnect?.addListener(port => {
      if (!port.name?.startsWith('xCopyImages:')) return;
      let owner;
      try {
        if (senderKind(port.sender) !== 'page') throw new Error('调用来源无效');
        owner = imageOwner(port.sender, port.name.slice('xCopyImages:'.length));
      } catch { port.disconnect(); return; }
      owner.port = port;
      port.onDisconnect.addListener(() => {
        if (owners.get(owner.key) === owner && owner.port === port) releaseOwner(owner);
      });
    });
    api.tabs.onRemoved?.addListener(tabId => {
      for (const owner of owners.values()) if (owner.tabId === tabId) releaseOwner(owner);
    });
    async function resolveMedia(list, tabId) {
      if (!Array.isArray(list) || list.length > media.MAX_MEDIA) throw new Error('媒体列表无效');
      const items = list.map((source, index) => {
        const item = media.normalizeMedia(source);
        if (!item) return null;
        return { ...item, mediaIndex: Number.isInteger(source?.mediaIndex) && source.mediaIndex >= 0 && source.mediaIndex <= 999 ? source.mediaIndex : index };
      }).filter(Boolean);
      if (items.every(item => item.type === 'photo' || item.url)) return items;
      let captured = [];
      for (const id of CAT_IDS) {
        let timer;
        try {
          const result = await Promise.race([api.runtime.sendMessage(id, { action: 'getData', tabId }), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('猫抓未响应')), 1500); })]);
          if (Array.isArray(result)) captured.push(...result.slice(0, 1000));
        } catch { /* Cat Catch is an optional supplement. */ }
        finally { clearTimeout(timer); }
      }
      const matched = media.matchCaptured(items, captured);
      return items.map(item => {
        if (item.url || item.type === 'photo') return item;
        const match = matched.find(candidate => candidate.type === item.type && (candidate.id || candidate.poster) === (item.id || item.poster));
        return match ? { ...match, mediaIndex: item.mediaIndex } : item;
      });
    }
    function schedule(job) {
      const generation = job.generation || 0;
      const format = formatFor(job);
      const gifMode = gifModeFor(job);
      const run = () => runJob(job, format, generation, gifMode);
      if (format === 'gif') gifQueue = gifQueue.then(run).catch(() => {});
      else void run();
    }
    async function runJob(job, format, generation, gifMode) {
      const current = () => (job.generation || 0) === generation && job.status !== 'cancelled';
      if (!current()) return;
      let blobUrl;
      try {
        let url = job.url;
        if (format === 'gif') {
          job.status = 'converting'; job.stage = '读取并转换 GIF'; await save(job);
          if (!current()) return;
          const result = await offscreen({ type: 'convertGif', jobId: job.id, conversionId: `${job.id}:${generation}`, url: job.url, gifMode, settings: job.settings });
          blobUrl = result.url;
          if (!blobUrl?.startsWith(`blob:chrome-extension://${api.runtime.id}/`)) throw new Error('转换器返回了无效文件');
          if (gifMode === 'compact' && current()) job.compaction = result.compaction;
          if (current() && result.size) job.output = { bytes: result.size, frames: result.frames, duration: result.duration, width: result.width, height: result.height };
          url = blobUrl;
        }
        if (!current()) { if (blobUrl) await offscreen({ type: 'releaseBlob', jobId: job.id }); return; }
        job.status = 'downloading'; job.stage = '浏览器正在下载';
        job.extension = format;
        // Persist the state before starting the browser download; completion is event-driven.
        await save(job);
        if (!current()) return;
        const downloadId = await api.downloads.download({ url, filename: `X/${job.postId}_${job.index + 1}.${job.extension}`, conflictAction: 'uniquify', saveAs: false });
        if (!current()) { try { await api.downloads.cancel(downloadId); } catch { /* Download may already be terminal. */ } return; }
        job.downloadId = downloadId;
        await save(job);
        // Very small downloads can finish before downloadId has been assigned.
        const [actual] = await api.downloads.search({ id: job.downloadId });
        if (actual?.state === 'complete' || actual?.state === 'interrupted') await downloadChanged({ id: job.downloadId, state: { current: actual.state }, error: { current: actual.error } });
      } catch (error) {
        if (current()) { job.status = 'failed'; job.error = String(error?.message || error); job.stage = ''; await save(job); }
        if (blobUrl) try { await offscreen({ type: 'releaseBlob', jobId: job.id }); } catch { /* Already gone. */ }
      }
    }
    async function downloadChanged(delta) {
      await ready;
      const job = jobs.find(item => item.downloadId === delta.id);
      if (!job) return;
      if (delta.exists?.current === false && job.fileUrl) {
        delete job.fileUrl;
        await save(job, false);
      }
      if (!['complete', 'interrupted'].includes(delta.state?.current)) return;
      if (job.status !== 'cancelled') {
        job.status = delta.state.current === 'complete' ? 'complete' : 'failed';
        job.error = job.status === 'failed' ? `下载中断：${delta.error?.current || '请重试'}` : '';
        job.stage = '';
      }
      if (job.status === 'complete') {
        try {
          const [item] = await api.downloads.search({ id: job.downloadId });
          const fileUrl = localFileUrl(item?.filename);
          if (item?.exists !== false && fileUrl) job.fileUrl = fileUrl;
          else delete job.fileUrl;
        } catch { delete job.fileUrl; }
      } else delete job.fileUrl;
      await save(job);
      if (job.extension === 'gif') try { await offscreen({ type: 'releaseBlob', jobId: job.id }); } catch { /* No surviving offscreen document. */ }
    }
    api.downloads.onChanged.addListener(delta => {
      const state = delta.state?.current;
      if (state === 'complete' || state === 'interrupted') downloadWaiters.get(delta.id)?.(state);
      void downloadChanged(delta).catch(() => {});
    });
    function waitForDownload(id, description, signal) {
      return new Promise((resolve, reject) => {
        let done = false;
        function finish(item, error) {
          if (done) return;
          done = true;
          cancelTimer(timer);
          downloadWaiters.delete(id);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error); else resolve(item);
        }
        function abort() { finish(null, new Error(description + '保存已取消')); }
        async function check(state) {
          try {
            if (state === 'interrupted') throw new Error(description + '保存中断，复制未完成');
            const [item] = await api.downloads.search({ id });
            if (item?.state === 'complete') finish(item);
            else if (item?.state === 'interrupted') throw new Error(description + '保存中断，复制未完成');
            else if (state === 'timeout') throw new Error('等待' + description + '保存超时，复制未完成');
          } catch (error) { finish(null, error); }
        }
        const timer = later(() => void check('timeout'), 30000);
        downloadWaiters.set(id, state => void check(state));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        // A small file can complete before downloads.download returns its id.
        else void check();
      });
    }
    const saveMergedFiles = () => mergedFileStore.set({mergedClipboardFiles:mergedFiles,activeMergedClipboardId:activeMergedFile});
    function withMergedFileLock(operation) {
      const result = mergedFileQueue.then(operation);
      mergedFileQueue = result.catch(() => {});
      return result;
    }
    const saveClipboardBatches = () => mergedFileStore.set({clipboardImageBatches:clipboardBatches,activeClipboardBatchId:activeClipboardBatch});
    function withClipboardBatchLock(operation) {
      const result = clipboardBatchQueue.then(operation);
      clipboardBatchQueue = result.catch(() => {});
      return result;
    }
    // QQ can read a local file path in pasted HTML even when the combined
    // data-URI record is too large; use the same safe path encoder as merging.
    function availableGifUrl(item) {
      return item?.state === 'complete' && item.exists !== false && /\.gif$/i.test(item.filename || '') ? localFileUrl(item.filename) : '';
    }
    function localFileUrl(filename) {
      const normalized = filename?.replace(/\\/g, '/');
      if (!normalized || normalized.startsWith('//') || !/^(?:[a-z]:\/|\/)/i.test(normalized)) return '';
      const pathname = normalized.split('/').map(encodeURIComponent).join('/').replace(/^([a-z])%3A\//i, '$1:/');
      return 'file://' + (pathname.startsWith('/') ? '' : '/') + pathname;
    }
    function ownsClipboardDownload(item, file) {
      if (!item) return false;
      if (file.filename) return item.filename === file.filename;
      const folder = '/X/clipboard/';
      const path = item.filename?.replace(/\\/g, '/') || '';
      if (path.endsWith(folder + file.leaf)) return true;
      if (item.byExtensionId !== api.runtime.id || !path.includes(folder)) return false;
      const actual = path.slice(path.lastIndexOf(folder) + folder.length);
      const dot = file.leaf.lastIndexOf('.'), extension = file.leaf.slice(dot);
      const prefix = file.leaf.slice(0, dot) + ' (';
      return dot > 0 && actual.startsWith(prefix) && actual.endsWith(extension) &&
        /^\d+\)$/.test(actual.slice(prefix.length, -extension.length));
    }
    async function removeClipboardBatch(batch) {
      for (const file of batch.files) {
        const [item] = await api.downloads.search({id:file.id});
        if (ownsClipboardDownload(item, file) && item.exists !== false) {
          if (item.state === 'in_progress') await api.downloads.cancel(file.id);
          await api.downloads.removeFile(file.id);
        }
      }
    }
    async function cleanClipboardBatches(limit) {
      const keep = new Set(clipboardBatches.filter(batch => batch.id === activeClipboardBatch ||
        (batch.uploading ? batch === clipboardUpload?.batch : batch.pendingUntil > now())).map(batch => batch.id));
      for (const batch of clipboardBatches.slice().reverse()) {
        if (!batch.uploading && keep.size < limit && now() - batch.createdAt < 24 * 60 * 60 * 1000) keep.add(batch.id);
      }
      let failed = false;
      for (const batch of clipboardBatches.slice()) {
        if (keep.has(batch.id)) continue;
        try {
          await removeClipboardBatch(batch);
          clipboardBatches = clipboardBatches.filter(record => record.id !== batch.id);
        } catch { failed = true; }
      }
      await saveClipboardBatches();
      return failed;
    }
    async function cleanMergedFiles(limit) {
      const keep = new Set(mergedFiles.filter(file => file.id === activeMergedFile || file.pendingUntil > now()).map(file => file.id));
      for (const file of mergedFiles.slice().reverse()) {
        if (keep.size < limit && now() - file.createdAt < 24 * 60 * 60 * 1000) keep.add(file.id);
      }
      for (const file of mergedFiles.slice()) {
        if (keep.has(file.id)) continue;
        try {
          const [item] = await api.downloads.search({id:file.id});
          const sameFile = item && (file.filename ? item.filename === file.filename : item.filename?.replace(/\\/g,'/').endsWith('/X/clipboard/'+file.leaf));
          if (sameFile && item.exists !== false) {
            if (item.state === 'in_progress') await api.downloads.cancel(file.id);
            await api.downloads.removeFile(file.id);
          }
          mergedFiles = mergedFiles.filter(record => record.id !== file.id);
        } catch { /* Keep ownership metadata and stop growth if cleanup fails. */ }
      }
      await saveMergedFiles();
    }
    function validateMergedData(message) {
      const prefix = 'data:image/png;base64,';
      if (typeof message.dataUrl !== 'string' ||
          !message.dataUrl.startsWith(prefix) || message.dataUrl.length > prefix.length + 48 * 1024 ** 2) throw new Error('无损合图数据无效或超过 36 MiB');
      const encoded = message.dataUrl.slice(prefix.length);
      if (encoded.length < 44 || encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('无损 PNG 数据无效');
      const header = Uint8Array.from(atob(encoded.slice(0, 44)), char => char.charCodeAt(0));
      const view = new DataView(header.buffer);
      if (![137,80,78,71,13,10,26,10].every((value,index) => header[index] === value) ||
          view.getUint32(8) !== 13 || String.fromCharCode(...header.slice(12,16)) !== 'IHDR') throw new Error('无损 PNG 数据无效');
      validateMergedDimensions(view.getUint32(16), view.getUint32(20));
    }
    function validateMergedDimensions(width, height) {
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
          width > 32767 || height > 32767 || width * height > 120000000) throw new Error('合图尺寸超过处理上限');
    }
    async function stageMergedImage(message, sender) {
      if (!/^\d{1,30}$/.test(message.postId)) throw new Error('帖子编号无效');
      const fromOriginals = message.type === 'mergeAndStageImage';
      if (fromOriginals) {
        const { urls, columns } = message;
        if (!Array.isArray(urls) || urls.length < 2 || urls.length > media.MAX_MEDIA ||
            urls.some(url => !url || media.originalImageUrl(url) !== url)) throw new Error('合图原图列表无效');
        if (columns !== undefined && (!Number.isInteger(columns) || columns < 1 || urls.length % columns)) {
          throw new Error('所选合图方式与图片数量不匹配');
        }
      } else validateMergedData(message);
      let downloadId, mergeJobId;
      try {
        if (mergedFiles.some(file => file.pendingUntil > now())) throw new Error('另一张合图正在写入剪贴板，请稍后重试');
        await cleanMergedFiles(2);
        if (mergedFiles.length >= 3) throw new Error('合图缓存清理失败，请检查下载目录的文件权限后重试');
        const token = crypto.randomUUID();
        let url = message.dataUrl;
        if (fromOriginals) {
          mergeJobId = 'merge-' + token;
          const result = await offscreen({ type: 'mergePng', jobId: mergeJobId, urls: message.urls, columns: message.columns });
          if (!result.url?.startsWith(`blob:chrome-extension://${api.runtime.id}/`) ||
              !Number.isInteger(result.size) || result.size <= 0 || result.size > 36 * 1024 ** 2) throw new Error('合图 Worker 未返回有效的 PNG');
          validateMergedDimensions(result.width, result.height);
          url = result.url;
        }
        const leaf = `${message.postId}_${token}.png`;
        const id = await api.downloads.download({ url, filename: `X/clipboard/${leaf}`, conflictAction: 'uniquify', saveAs: false });
        downloadId = id;
        const file = { id, createdAt: now(), tabId: sender.tab.id, leaf, pendingUntil: now() + 120000 };
        mergedFiles.push(file);
        await saveMergedFiles();
        const item = await waitForDownload(id, '无损合图文件');
        const fileUrl = localFileUrl(item.filename);
        if (item.exists === false || !fileUrl) throw new Error('无法取得合图的本地文件，复制未完成');
        file.filename = item.filename;
        await saveMergedFiles();
        return { fileUrl, downloadId: id };
      } catch (error) {
        const file = mergedFiles.find(record => record.id === downloadId);
        if (file) {
          delete file.pendingUntil;
          try { await api.downloads.cancel(downloadId); } catch { /* It may already be complete. */ }
          await saveMergedFiles();
        }
        throw error;
      } finally {
        if (mergeJobId) void offscreen({ type: 'releaseBlob', jobId: mergeJobId }).catch(() => {});
      }
    }
    async function newClipboardBatch(message, sender, upload = false) {
      if (clipboardUpload) throw new Error('正在保存另一批原图，请稍后重试');
      const { urls, postId, mediaIndexes } = message;
      if (!Array.isArray(urls) || !urls.length || urls.length > media.MAX_MEDIA) throw new Error('图片列表无效');
      if (urls.some(url => !media.originalImageUrl(url) || media.originalImageUrl(url) !== url)) throw new Error('只能读取有效的 orig 原图地址');
      if (postId !== undefined && !/^\d{1,30}$/.test(String(postId))) throw new Error('图片编号无效');
      if (mediaIndexes !== undefined && (!Array.isArray(mediaIndexes) || mediaIndexes.length !== urls.length ||
          mediaIndexes.some(value => !Number.isInteger(value) || value < 0 || value > 999))) throw new Error('图片编号无效');
      if (await cleanClipboardBatches(2) || clipboardBatches.length >= 3) throw new Error('原图副本缓存清理失败，请检查下载目录权限后重试');
      const id = crypto.randomUUID();
      return {
        id, owner: ownerKey(sender), createdAt: now(), pendingUntil: now() + 10 * 60 * 1000,
        files: [], ...(upload && { uploading: true })
      };
    }
    async function saveClipboardOriginal(batch, message, index, dataUrl) {
      const extension = dataUrl.startsWith('data:image/png') ? 'png' : dataUrl.startsWith('data:image/webp') ? 'webp' : 'jpg';
      const ordinal = message.mediaIndexes ? message.mediaIndexes[index] + 1 : index + 1;
      const leaf = (message.postId ?? batch.id) + '_' + ordinal + '.' + extension;
      const id = await api.downloads.download({ url: dataUrl, filename: 'X/clipboard/' + leaf, conflictAction: 'uniquify', saveAs: false });
      batch.files.push({ id, leaf, index });
    }
    async function completeClipboardBatch(batch) {
      const { files } = batch;
      files.sort((a, b) => a.index - b.index);
      const controller = new AbortController();
      let results;
      try {
        results = await Promise.all(files.map(file => waitForDownload(file.id, '原图副本', controller.signal)));
      } finally { controller.abort(); }
      const fileUrls = results.map((item, index) => {
        const fileUrl = localFileUrl(item.filename);
        if (item.exists === false || !fileUrl) throw new Error('无法取得原图副本的本地文件，复制未完成');
        files[index].filename = item.filename;
        return fileUrl;
      });
      delete batch.uploading;
      batch.pendingUntil = now() + 10 * 60 * 1000;
      if (!clipboardBatches.includes(batch)) clipboardBatches.push(batch);
      await saveClipboardBatches();
      return { batchId: batch.id, fileUrls };
    }
    async function discardClipboardBatch(batch) {
      clipboardBatches = clipboardBatches.filter(record => record.id !== batch.id);
      await saveClipboardBatches().catch(() => {});
      for (const file of batch.files) {
        try { await api.downloads.cancel(file.id); } catch { /* Already terminal. */ }
        try { await api.downloads.removeFile(file.id); } catch { /* Already gone. */ }
      }
    }
    async function stageClipboardImages(message, sender) {
      const batch = await newClipboardBatch(message, sender);
      try {
        let next = 0, failure;
        const workers = Array.from({ length: Math.min(3, message.urls.length) }, async () => {
          while (!failure && next < message.urls.length) {
            const index = next++;
            const owner = imageOwner(sender, 'stage_' + batch.id.slice(0, 8) + '_' + index);
            try {
              const [image] = await prepareImages([message.urls[index]], owner, false);
              if (!image?.dataUrl) throw new Error('原图没有全部读取成功，无法保存本地副本');
              await saveClipboardOriginal(batch, message, index, image.dataUrl);
            } catch (error) { failure ||= error; }
            finally { releaseOwner(owner); }
          }
        });
        await Promise.all(workers);
        if (failure) throw failure;
        return await completeClipboardBatch(batch);
      } catch (error) {
        await discardClipboardBatch(batch);
        throw error;
      }
    }
    function validateImageData(dataUrl) {
      const prefix = typeof dataUrl === 'string' && /^data:image\/(?:jpeg|png|webp);base64,/.exec(dataUrl)?.[0];
      const length = prefix && dataUrl.length - prefix.length;
      if (!length || length > Math.ceil(ORIGINAL_LIMIT / 3) * 4 || length % 4 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(dataUrl.slice(prefix.length))) throw new Error('原图副本数据无效或超过 16 MiB');
      const bytes = length / 4 * 3 - (dataUrl.endsWith('==') ? 2 : Number(dataUrl.endsWith('=')));
      if (bytes > ORIGINAL_LIMIT) throw new Error('原图副本超过处理上限');
    }
    async function saveProfileOriginal({postId, index, url, dataUrl}) {
      if (!/^\d{1,30}$/.test(postId) || !Number.isInteger(index) || index < 0 || index >= media.MAX_MEDIA ||
          !url || media.originalImageUrl(url) !== url) throw new Error('原图下载信息无效');
      validateImageData(dataUrl);
      const format = new URL(url).searchParams.get('format');
      if (!dataUrl.startsWith('data:image/' + (format === 'jpg' ? 'jpeg' : format) + ';base64,')) throw new Error('原图格式不符');
      const filename = 'X/' + postId + '_' + (index + 1) + '.' + format;
      const id = await api.downloads.download({ url:dataUrl, filename, conflictAction:'uniquify', saveAs:false });
      const result = await waitForDownload(id, '原图');
      const fileUrl = localFileUrl(result.filename);
      if (!fileUrl || result.exists === false) throw new Error('原图文件未保存');
      return {id,fileUrl};
    }
    async function handleClipboardUpload(message, sender) {
      const { phase, batchId, index, dataUrl } = message;
      if (phase === 'begin') {
        const batch = await newClipboardBatch(message, sender, true);
        const upload = { batch, options: message };
        upload.timer = later(() => void withClipboardBatchLock(async () => {
          if (clipboardUpload !== upload) return;
          clipboardUpload = null;
          await discardClipboardBatch(batch);
        }).catch(() => {}), 120000);
        upload.timer?.unref?.();
        clipboardUpload = upload;
        clipboardBatches.push(batch);
        return { batchId: batch.id };
      }
      const upload = clipboardUpload;
      if (!upload || upload.batch.id !== batchId || upload.batch.owner !== ownerKey(sender)) throw new Error('原图副本来源无效');
      const { batch, options } = upload;
      if (phase === 'append') {
        if (index !== batch.files.length || index >= options.urls.length) throw new Error('原图副本顺序无效');
        if (message.merged === true) validateMergedData(message);
        else validateImageData(dataUrl);
        await saveClipboardOriginal(batch, options, index, dataUrl);
        await saveClipboardBatches();
        return true;
      }
      try {
        if (phase === 'abort') { await discardClipboardBatch(batch); return true; }
        if (phase !== 'finish' || batch.files.length !== options.urls.length) throw new Error('原图副本不完整');
        return await completeClipboardBatch(batch);
      } catch (error) {
        await discardClipboardBatch(batch);
        throw error;
      } finally {
        cancelTimer(upload.timer);
        clipboardUpload = null;
      }
    }
    async function handle(message, sender) {
      const kind = senderKind(sender);
      await ready;
      if (!message || typeof message.type !== 'string') throw new Error('消息无效');
      if (message.type === 'conversionHeartbeat') {
        if (kind !== 'offscreen') throw new Error('状态来源无效');
        const job = jobs.find(item => item.id === message.jobId && item.status === 'converting');
        if (job) { job.stage = String(message.stage || '正在转换 GIF').slice(0, 100); await save(job, false); }
        return true;
      }
      if (message.type === 'getJobs') return jobs.filter(job => kind !== 'page' || job.tabId === sender.tab.id).map(job => ({ ...job }));
      if (message.type === 'upgradeGifClipboard' && kind === 'page') {
        const { plain, html } = message;
        if (typeof plain !== 'string' || !plain || plain.length > 262144 ||
            typeof html !== 'string' || !html || html.length > 1048576) throw new Error('GIF 剪贴板数据无效');
        const result = await offscreen({ type: 'upgradeGifClipboard', plain, html });
        return result.written === true;
      }
      if (message.type === 'getGifClipboardFiles' && kind === 'page') {
        if (!Array.isArray(message.ids) || message.ids.length > media.MAX_MEDIA ||
            message.ids.some(id => typeof id !== 'string' || !id || id.length > 100)) throw new Error('GIF 文件列表无效');
        const ids = new Set(message.ids);
        const candidates = jobs.filter(job => ids.has(job.id) && job.tabId === sender.tab.id &&
          job.status === 'complete' && formatFor(job) === 'gif' && Number.isInteger(job.downloadId));
        const files = await Promise.all(candidates.map(async job => {
          const [item] = await api.downloads.search({ id: job.downloadId });
          const fileUrl = availableGifUrl(item);
          return fileUrl ? { id: job.id, index: job.index, fileUrl } : null;
        }));
        return files.filter(Boolean);
      }
      if (message.type === 'mergeHeartbeat' && kind === 'offscreen') return stagingMerged;
      if (['stageMergedImage', 'mergeAndStageImage'].includes(message.type) && kind === 'page') {
        if (stagingMerged) throw new Error('正在准备另一张合图，请稍后重试');
        stagingMerged = true;
        return withMergedFileLock(() => stageMergedImage(message,sender)).finally(() => { stagingMerged = false; });
      }
      if (['confirmMergedCopy','releaseMergedCopy'].includes(message.type) && kind === 'page') return withMergedFileLock(async () => {
        const file = mergedFiles.find(record => record.id === message.downloadId && record.tabId === sender.tab.id);
        if (!file) throw new Error('合图缓存来源无效');
        delete file.pendingUntil;
        if (message.type === 'confirmMergedCopy') activeMergedFile = message.downloadId;
        await cleanMergedFiles(3);
        return true;
      });
      if (message.type === 'saveProfileOriginal' && kind === 'page') return saveProfileOriginal(message);
      if (message.type === 'stageClipboardImages' && kind === 'page') {
        return withClipboardBatchLock(() => message.phase ? handleClipboardUpload(message, sender) : stageClipboardImages(message, sender));
      }
      if (['confirmClipboardImages','releaseClipboardImages'].includes(message.type) && kind === 'page') return withClipboardBatchLock(async () => {
        const batch = clipboardBatches.find(record => record.id === message.batchId);
        if (!batch || batch.uploading || (batch.owner && batch.owner !== ownerKey(sender))) throw new Error('原图副本来源无效');
        if (message.type === 'confirmClipboardImages') {
          delete batch.pendingUntil;
          activeClipboardBatch = batch.id;
          await cleanClipboardBatches(2);
        } else {
          let removed = true;
          try { await removeClipboardBatch(batch); } catch { removed = false; }
          if (removed) clipboardBatches = clipboardBatches.filter(record => record.id !== batch.id);
          if (activeClipboardBatch === batch.id) activeClipboardBatch = null;
          await saveClipboardBatches();
        }
        return true;
      });
      if (['prepareImages', 'prefetchImages'].includes(message.type) && kind === 'page') {
        const speculative = message.type === 'prefetchImages';
        return prepareImages(message.urls, imageOwner(sender, message.owner), speculative, !speculative && message.pair === true);
      }
      if (message.type === 'releaseImages' && kind === 'page') {
        const key = ownerKey(sender, message.owner);
        if (message.keepUrls !== undefined && (!Array.isArray(message.keepUrls) || message.keepUrls.length > 32 || message.keepUrls.some(url => typeof url !== 'string'))) throw new Error('图片列表无效');
        const owner = owners.get(key);
        if (owner) releaseOwner(owner, message.keepUrls);
        return true;
      }
      if (message.type === 'resolveMedia' && kind === 'page') return resolveMedia(message.media, sender.tab.id);
      if (message.type === 'downloadMedia' && kind === 'page') {
        if (!/^\d{1,30}$/.test(message.postId) || !Array.isArray(message.media) || message.media.length > media.MAX_MEDIA) throw new Error('帖子或媒体列表无效');
        if (message.format !== undefined && !['gif', 'mp4'].includes(message.format)) throw new Error('下载格式无效');
        if (message.gifMode !== undefined && !gifModes.includes(message.gifMode)) throw new Error('GIF 模式无效');
        const items = message.media.map((source, index) => {
          const item = media.normalizeMedia(source);
          if (!item) return null;
          return { ...item, mediaIndex: Number.isInteger(source?.mediaIndex) && source.mediaIndex >= 0 && source.mediaIndex <= 999 ? source.mediaIndex : index };
        });
        const settings = conversionSettings(message, items);
        const selected = items.filter(item => item && item.type !== 'photo');
        if (settings?.tiles) selected.length = 1;
        const added = [];
        for (const item of selected) {
          const format = message.format || formatFor(item);
          const ordinaryAnimation = message.format === undefined && item.type === 'animated_gif';
          const gifMode = message.gifMode ?? (ordinaryAnimation ? 'source' : 'slim');
          const existing = jobs.find(job => job.postId === message.postId && job.tabId === sender.tab.id && job.type === item.type && job.url === item.url && formatFor(job) === format &&
            (format !== 'gif' || (gifModeFor(job) === gifMode && JSON.stringify(job.settings) === JSON.stringify(settings))) && ACTIVE.has(job.status));
          if (existing) { added.push({ ...existing }); continue; }
          jobs = jobs.filter(job => ACTIVE.has(job.status) || jobs.indexOf(job) >= jobs.length - 60);
          if (jobs.length >= 100) throw new Error('下载任务过多，请等待现有任务结束');
          const job = { id: crypto.randomUUID(), postId: message.postId, tabId: sender.tab.id, type: item.type, format, url: item.url, index: item.mediaIndex,
            ...(format === 'gif' ? { gifMode } : {}),
            ...(settings && { settings }),
            status: item.url ? 'queued' : 'failed', error: item.url ? '' : '尚未取得该帖完整 MP4；请播放媒体后重试，或使用猫抓处理 HLS', createdAt: Date.now() };
          jobs.push(job); added.push({ ...job });
          await save(job);
          if (item.url) {
            schedule(job);
          }
        }
        return added;
      }
      if (['cancelJob', 'retryMp4', 'retryJob'].includes(message.type) && kind !== 'offscreen') {
        const job = jobs.find(item => item.id === message.jobId && (kind !== 'page' || item.tabId === sender.tab.id));
        if (!job) throw new Error('任务不存在');
        if (message.type === 'cancelJob') {
          const downloadId = job.downloadId;
          job.generation = (job.generation || 0) + 1;
          job.status = 'cancelled'; job.stage = ''; await save(job);
          if (downloadId) try { await api.downloads.cancel(downloadId); } catch { /* Already terminal. */ }
          if (formatFor(job) === 'gif') try { await offscreen({ type: 'cancelConversion', jobId: job.id }); } catch { /* Nothing running. */ }
        } else {
          if (ACTIVE.has(job.status)) return { ...job };
          if (!media.validVideoUrl(job.url)) throw new Error('没有完整 MP4 地址，请回到原帖播放媒体后重新点击');
          job.generation = (job.generation || 0) + 1;
          job.status = 'queued'; job.error = ''; delete job.downloadId; delete job.fileUrl; delete job.compaction;
          if (message.type === 'retryMp4') job.format = 'mp4';
          delete job.output;
          await save(job);
          schedule(job);
        }
        return { ...job };
      }
      throw new Error('不支持的操作');
    }
    return { handle };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { createService };
  else {
    const service = createService(chrome);
    chrome.runtime.onMessage.addListener((message, sender, respond) => {
      if (message?.target === 'offscreen') return false;
      service.handle(message, sender).then(data => respond({ ok: true, data }), error => respond({ ok: false, error: error.message || String(error) }));
      return true;
    });
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
