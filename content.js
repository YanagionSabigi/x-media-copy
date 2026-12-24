(function () {
  "use strict";
  const extractor = globalThis.XCopyExtractor;
  const clipboard = globalThis.XCopyClipboard;
  const mediaTools = globalThis.XCopyMedia;
  const originals = new Map();
  const preparedImages = new Map();
  const pendingCopies = new Set();
  const candidates = new Map();
  const pendingLikes = new Map();
  const gifTasks = new Map();
  const CACHE_BYTES = 8 * 1024 * 1024;
  const CACHE_TTL = 120000;
  const newOwner = () => globalThis.crypto?.randomUUID?.() || `page_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  let imageOwner = newOwner(), imageEpoch = 0, imagePort = null;
  let pageActive = !document.hidden, pagePath = location.pathname + location.search;
  let visibilityObserver, idleTask, activeAuto;
  let copying = false, latestCopy = 0;
  let invalidated = false;
  const contextError = error => invalidated || /extension context (?:was )?invalidated/i.test(error?.message || '');
  function assertContext() {
    try {
      if (invalidated || !globalThis.chrome?.runtime?.id) throw new Error();
      // This also fails synchronously in an orphaned content script, even if
      // cached images mean the operation would otherwise send no messages.
      chrome.runtime.getManifest();
    } catch {
      invalidated = true;
      throw new Error('Extension context invalidated.');
    }
  }
  function showError(error) {
    if (error.stalePage) return;
    if (!contextError(error) && /document is not focused/i.test(error?.message || '')) {
      toast('复制未完成：请回到 X，点击页面空白处后再点复制；看到“已复制，可粘贴”后再切换窗口。', true);
      return;
    }
    if (!contextError(error)) { toast(error.message || '复制失败', true); return; }
    invalidated = true;
    observer.disconnect();
    clearTimeout(scanTimer);
    resetImageState(false);
    const node = toast('扩展已重载或停用，此页的旧连接已失效。请确认扩展已启用，然后刷新 X 页面继续。', true, true);
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.textContent = '刷新此页';
    refresh.addEventListener('click', () => location.reload());
    node.append(refresh);
  }
  async function send(message) {
    assertContext();
    try {
      const response = await chrome.runtime.sendMessage(message);
      if (!response?.ok) throw new Error(response?.error || '扩展后台没有响应，请重新加载扩展和 X 页面');
      return response.data;
    } catch (error) {
      if (contextError(error)) invalidated = true;
      throw error;
    }
  }
  function getMedia(article, postUrl) {
    if (!mediaTools) return [];
    const id = postUrl.match(/\/status\/(\d+)/)?.[1];
    return mediaTools.selectMedia(globalThis.XCopyMediaIndex?.get(id), mediaTools.collectDom(article, extractor.owns));
  }
  function assertPage(epoch) {
    checkNavigation();
    if (epoch !== imageEpoch || !pageActive) {
      const error = new Error('帖子页面已改变，请重新复制'); error.stalePage = true; throw error;
    }
    assertContext();
  }
  function connectImages() {
    if (imagePort || !chrome.runtime.connect) return;
    const port = chrome.runtime.connect({ name: 'xCopyImages:' + imageOwner });
    imagePort = port;
    port.onDisconnect.addListener(() => { if (imagePort === port) imagePort = null; });
  }
  function releaseInterest(owner = imageOwner, keepUrls) {
    // Cleanup is best effort, including when an extension has just reloaded.
    try { Promise.resolve(chrome.runtime.sendMessage({ type: 'releaseImages', owner, ...(keepUrls ? { keepUrls } : {}) })).catch(() => {}); } catch {}
  }
  function syncInterest() {
    releaseInterest(imageOwner, [...new Set([...preparedImages.values()].flatMap(entry => entry.urls))]);
  }
  function dropEntry(key) {
    const entry = preparedImages.get(key);
    if (!entry) return;
    clearTimeout(entry.timer); preparedImages.delete(key);
  }
  function cacheEntry(key, urls) {
    let entry = preparedImages.get(key);
    if (entry && entry.urls.join('\n') !== urls.join('\n')) { dropEntry(key); entry = null; }
    if (!entry) {
      entry = { urls, images: new Map(), created: Date.now() };
      const epoch = imageEpoch;
      entry.timer = setTimeout(() => {
        if (epoch !== imageEpoch || preparedImages.get(key) !== entry) return;
        dropEntry(key); syncInterest();
      }, CACHE_TTL);
    }
    preparedImages.delete(key); preparedImages.set(key, entry);
    let changed = false;
    while (preparedImages.size > 2) { dropEntry(preparedImages.keys().next().value); changed = true; }
    if (changed) syncInterest();
    return entry;
  }
  function retainImages(key, entry, images, urls) {
    if (preparedImages.get(key) !== entry) return;
    for (const [index, image] of images.entries()) {
      const url = image.url || (images.length === urls.length ? urls[index] : null);
      if (url && urls.includes(url) && typeof image.dataUrl === 'string') entry.images.set(url, image);
    }
    const cost = () => [...preparedImages.values()].reduce((total, value) => total + [...value.images.values()].reduce((sum, image) => sum + image.dataUrl.length * 2, 0), 0);
    for (const value of preparedImages.values()) {
      if (cost() <= CACHE_BYTES) break;
      // Retain only recent URL metadata here. The worker has its own byte bound
      // and can still serve originals without another network request.
      value.images.clear();
    }
    syncInterest();
  }
  function readOriginals(urls) {
    return globalThis.XCopyCore.readImagePairs(urls, pair => send({ type: 'prepareImages', urls: pair, owner: imageOwner, pair: true }));
  }
  async function prepareImages(items, key, epoch = imageEpoch) {
    if (!items.length) return [];
    assertPage(epoch);
    const urls = items.map(item => item.url);
    const entry = cacheEntry(key || urls.join('\n'), urls);
    assertPage(epoch);
    const cachedImages = new Map(entry.images);
    const missing = urls.filter(url => !cachedImages.has(url));
    let fetched = [];
    if (missing.length) {
      entry.foreground = (entry.foreground || 0) + 1;
      try {
        connectImages();
        fetched = await readOriginals(missing);
        assertPage(epoch);
        if (!Array.isArray(fetched) || fetched.length !== missing.length) throw new Error('原图没有全部读取成功');
        retainImages(key || urls.join('\n'), entry, fetched, missing);
      } catch (error) { error.imageFailure = true; throw error; }
      finally { entry.foreground--; }
    }
    const fetchedByUrl = new Map(fetched.map((image, index) => [missing[index], image]));
    return urls.map(url => fetchedByUrl.get(url) || cachedImages.get(url));
  }
  function startImageRead(items, postUrl, epoch) {
    const slot = { images: null, closed: false };
    pendingCopies.add(slot);
    // The promise carries no encoded result: lifecycle cleanup can clear its
    // slot even while translation text is still loading.
    slot.promise = prepareImages(items, postUrl, epoch).then(images => {
      assertPage(epoch);
      if (!slot.closed) slot.images = images;
    });
    slot.promise.catch(() => {});
    return slot;
  }
  function discardImageRead(slot) {
    if (!slot) return;
    slot.closed = true; slot.images = null; pendingCopies.delete(slot);
  }
  function cancelIdle() {
    if (!idleTask) return;
    if (idleTask.idle) globalThis.cancelIdleCallback?.(idleTask.id);
    else clearTimeout(idleTask.id);
    idleTask = null;
  }
  function schedulePrefetch() {
    if (idleTask || activeAuto || !pageActive || invalidated) return;
    const run = () => { idleTask = null; void runPrefetch(); };
    idleTask = globalThis.requestIdleCallback ? { idle: true, id: requestIdleCallback(run, { timeout: 1000 }) } : { id: setTimeout(run, 0) };
  }
  async function runPrefetch() {
    if (activeAuto || !pageActive || copying || invalidated) return;
    const visible = [...candidates.values()].filter(value => value.visible).slice(0, 2);
    const candidate = [...candidates.values()].find(value => value.ready && !value.attempted && (value.interested || visible.includes(value)));
    if (!candidate) return;
    candidate.ready = false; candidate.attempted = true;
    const { article, postUrl, urls } = candidate;
    if (!article.isConnected || extractor.postUrl(article) !== postUrl) return;
    const epoch = imageEpoch, owner = imageOwner, token = { candidate };
    activeAuto = token;
    const entry = cacheEntry(postUrl, urls);
    const promise = (async () => {
      try {
        connectImages();
        const images = await send({ type: 'prefetchImages', urls, owner });
        assertPage(epoch);
        if (extractor.postUrl(article) !== postUrl || !article.isConnected) { dropEntry(postUrl); syncInterest(); return; }
        if (Array.isArray(images)) retainImages(postUrl, entry, images, urls);
      } catch (error) {
        if (epoch === imageEpoch && !entry.foreground) { dropEntry(postUrl); syncInterest(); }
        if (contextError(error)) showError(error);
      }
    })();
    entry.promise = promise;
    await promise;
    entry.promise = null;
    if (epoch === imageEpoch) syncInterest();
    if (activeAuto === token) { activeAuto = null; schedulePrefetch(); }
  }
  function warmImages(article) {
    if (!pageActive || invalidated || copying) return;
    const candidate = candidates.get(article);
    if (!candidate || candidate.attempted) return;
    candidate.interested = true; candidate.ready = true; schedulePrefetch();
  }
  function observeArticles() {
    if (!pageActive || invalidated) return;
    if (!visibilityObserver && globalThis.IntersectionObserver) visibilityObserver = new IntersectionObserver(entries => {
      for (const item of entries) {
        const candidate = candidates.get(item.target);
        if (!candidate) continue;
        clearTimeout(candidate.dwell);
        candidate.visible = item.isIntersecting;
        candidate.ready = false;
        if (!candidate.visible && activeAuto?.candidate === candidate && !candidate.interested && !preparedImages.get(candidate.postUrl)?.foreground) {
          dropEntry(candidate.postUrl); syncInterest();
        }
        if (candidate.visible && !candidate.attempted) candidate.dwell = setTimeout(() => {
          candidate.ready = candidate.visible && candidate.article.isConnected;
          schedulePrefetch();
        }, 500);
      }
      schedulePrefetch();
    });
    for (const [article, candidate] of candidates) {
      if (!article.isConnected || extractor.postUrl(article) !== candidate.postUrl) {
        clearTimeout(candidate.dwell); visibilityObserver?.unobserve(article); candidates.delete(article);
        if (preparedImages.has(candidate.postUrl)) { dropEntry(candidate.postUrl); syncInterest(); }
      }
    }
    for (const article of document.querySelectorAll('article')) {
      const postUrl = extractor.postUrl(article);
      if (!postUrl || candidates.has(article)) continue;
      const urls = getMedia(article, postUrl).filter(item => item.type === 'photo').map(item => item.url);
      if (!urls.length) continue;
      candidates.set(article, { article, postUrl, urls, visible: false, ready: false, attempted: false });
      visibilityObserver?.observe(article);
    }
  }
  function resetImageState(resume) {
    imageEpoch++;
    for (const slot of pendingCopies) discardImageRead(slot);
    for (const key of preparedImages.keys()) dropEntry(key);
    for (const value of candidates.values()) clearTimeout(value.dwell);
    candidates.clear(); visibilityObserver?.disconnect(); visibilityObserver = null;
    cancelIdle(); activeAuto = null;
    const owner = imageOwner, port = imagePort;
    imagePort = null; imageOwner = newOwner();
    if (port) { releaseInterest(owner); try { port.disconnect(); } catch {} }
    pageActive = resume && !document.hidden && !invalidated;
    if (pageActive) observeArticles();
  }
  function checkNavigation() {
    const path = location.pathname + location.search;
    if (path !== pagePath) { pagePath = path; resetImageState(true); }
  }
  chrome?.runtime?.onMessage?.addListener(message => {
    if (invalidated || message.type !== 'xCopyJobUpdate') return;
    const job = message.job;
    if (!job || updateGifJob(job) || copying) return;
    if (job.format === 'gif' && [...gifTasks.values()].some(task => !task.jobs && task.postId === job.postId)) return;
    if (job.status === 'complete') toast(`${job.extension === 'gif' ? 'GIF' : '视频'}已下载，可拖入聊天窗口`);
    else if (job.status === 'failed') toast(`${job.error}；点击扩展图标可查看任务或下载 MP4 备用文件`, true);
  });

  function toast(message, isError = false, persistent = false) {
    document.querySelector(".x-copy-toast")?.remove();
    const node = document.createElement("div");
    node.dataset.xCopyUi = "true";
    node.className = `x-copy-toast${isError ? " x-copy-toast-error" : ""}`;
    node.setAttribute("role", "status");
    node.textContent = message;
    document.documentElement.append(node);
    if (!persistent) setTimeout(() => node.remove(), 6000);
    return node;
  }
  async function runCopy(operation) {
    if (copying) throw new Error("正在复制另一条帖子，请稍候");
    copying = true;
    let unlocked = false;
    function unlock() {
      if (unlocked) return;
      unlocked = true;
      copying = false;
      schedulePrefetch();
      queueMicrotask(resumeGifCopy);
    }
    try { return await operation(unlock); }
    finally { unlock(); }
  }
  function copySourceOnly(postUrl) {
    const article = findPost(postUrl);
    const button = article && [...article.querySelectorAll('.x-copy-post-button')].find(node => node.closest('article') === article);
    if (!button) { toast('帖子已离开页面，请在原帖上重试', true); return; }
    void handleCopy(article, button, { textOnly: true, includeTranslation: false });
  }
  async function runButtonCopy(button, operation, sourceArticle) {
    if (copying || button.disabled) { toast('正在复制，请稍候'); return; }
    const postUrl = sourceArticle && extractor.postUrl(sourceArticle);
    const id = ++latestCopy;
    const report = (...args) => id === latestCopy ? toast(...args) : null;
    await runCopy(async unlock => {
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      let ready = false;
      function release() {
        if (ready) return;
        ready = true;
        button.disabled = false;
        button.removeAttribute('aria-busy');
        unlock();
      }
      report('正在准备复制…');
      try { await operation(release, report); }
      catch (error) {
        if (id === latestCopy && error.translationPending && postUrl) {
          const retry = document.createElement('button');
          retry.type = 'button';
          retry.textContent = '复制原文和出处';
          retry.addEventListener('click', () => copySourceOnly(postUrl));
          report(error.message, true, true)?.append(retry);
        } else if (id === latestCopy || contextError(error)) showError(error);
      }
      finally { release(); }
    });
  }
  function findPost(postUrl) {
    if (!postUrl) return null;
    return [...document.querySelectorAll("article")].find(article => extractor.postUrl(article) === postUrl) || null;
  }
  // A timeline scan can see only the collapsed preview. Cache only originals
  // returned by captureTexts after it has expanded the source.
  function rememberOriginal(postUrl, original) {
    if (!original) return;
    originals.set(postUrl, original);
    if (originals.size > 150) originals.delete(originals.keys().next().value);
  }
  function likeControl(article, state) {
    if (!article) return null;
    return [...article.querySelectorAll(`button[data-testid="${state}"], [role="button"][data-testid="${state}"]`)]
      .find(node => extractor.owns(article, node) && !node.hidden && node.getAttribute("aria-hidden") !== "true") || null;
  }
  function isLiked(article) {
    return Boolean(likeControl(article, "unlike") || likeControl(article, "like")?.getAttribute("aria-pressed") === "true");
  }
  async function autoLike(postUrl, epoch) {
    assertPage(epoch);
    // Resolve the source again after copying: X can replace or reuse articles.
    const article = findPost(postUrl);
    if (isLiked(article)) return "already-liked";
    const like = likeControl(article, "like");
    if (!like || like.disabled || like.getAttribute("aria-disabled") === "true") return "unavailable";
    like.click();
    // Confirm X's liked state, without retries that could toggle the action.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      assertPage(epoch);
      if (isLiked(findPost(postUrl))) return "liked";
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return "unconfirmed";
  }
  function confirmLike(postUrl, epoch) {
    const current = pendingLikes.get(postUrl);
    if (current?.epoch === epoch) return current.result;
    const entry = { epoch };
    entry.result = autoLike(postUrl, epoch).finally(() => {
      if (pendingLikes.get(postUrl) === entry) pendingLikes.delete(postUrl);
    });
    pendingLikes.set(postUrl, entry);
    return entry.result;
  }
  const terminalGifJob = job => ['complete', 'failed', 'cancelled'].includes(job.status);
  function startGifTask({ original, translation }, postUrl, photos, fixedImages = []) {
    const postId = postUrl.match(/\/status\/(\d+)/)?.[1];
    const task = { texts: { original, translation }, postUrl, postId, photos, fixedImages, copyId: latestCopy };
    const wasReady = gifTasks.get(postUrl)?.ready;
    gifTasks.delete(postUrl);
    gifTasks.set(postUrl, task);
    if (gifTasks.size > 20) gifTasks.delete(gifTasks.keys().next().value);
    if (wasReady) addButtons();
    return task;
  }
  function trackGifJobs(task, jobs) {
    if (gifTasks.get(task.postUrl) !== task) return;
    if (!jobs.length || !jobs.every(job => job.id)) { gifTasks.delete(task.postUrl); return; }
    task.jobs = new Map(jobs.map(job => [job.id, job]));
    updateGifState(task);
    void refreshGifJobs();
  }
  function updateGifState(task, announce = true) {
    if (gifTasks.get(task.postUrl) !== task || !task.jobs) return;
    const jobs = [...task.jobs.values()];
    if (jobs.some(job => !terminalGifJob(job))) {
      if (task.ready !== undefined) {
        task.ready = undefined;
        task.autoCopyAttempted = false;
        task.clipboardUpdated = false;
        addButtons();
      }
      return;
    }
    task.complete = jobs.filter(job => job.status === 'complete' && (job.fileUrl || Number.isInteger(job.downloadId)));
    task.failed = jobs.filter(job => !task.complete.includes(job));
    task.ready = task.complete.length > 0 || task.photos.length > 0;
    if (announce && tryAutoCopyGif(task)) return;
    addButtons();
    if (!announce || copying || !findPost(task.postUrl) || document.hidden) return;
    if (!task.complete.length) {
      toast(task.ready ? 'GIF 未完成，可复制图文和静态图' :
        task.failed.map(job => job.error).filter(Boolean).join('；') || 'GIF 制作失败，请在扩展图标中查看', true);
    }
  }
  function tryAutoCopyGif(task) {
    if (task.autoCopyAttempted || !task.ready || !task.complete?.length || gifTasks.get(task.postUrl) !== task ||
        task.copyId !== latestCopy || copying || invalidated) return false;
    task.autoCopyAttempted = true;
    task.autoCopyPending = true;
    addButtons();
    const report = (...args) => task.copyId === latestCopy && document?.documentElement ? toast(...args) : null;
    void runCopy(async release => {
      report('GIF 已下载，正在加入剪贴板…');
      try {
        await writeReadyGif(task, release, report, true);
      } catch (error) {
        if (contextError(error) && document?.documentElement) showError(error);
        else report(`GIF 已下载，自动加入剪贴板失败：${error.message}`, true);
      } finally {
        task.autoCopyPending = false;
        if (document?.documentElement) addButtons();
      }
    });
    return true;
  }
  function resumeGifCopy() {
    const task = [...gifTasks.values()].find(task => task.copyId === latestCopy);
    if (task) void tryAutoCopyGif(task);
  }
  function updateGifJob(job) {
    const task = [...gifTasks.values()].find(item => item.jobs?.has(job.id));
    if (!task) return false;
    const previous = task.jobs.get(job.id);
    if (job.format === 'mp4') {
      if (previous.format !== 'mp4') {
        task.jobs.set(job.id, { ...job, status: 'cancelled', fileUrl: undefined });
        updateGifState(task, false);
      }
      return false;
    }
    task.jobs.set(job.id, job);
    if (previous.status !== job.status || previous.fileUrl !== job.fileUrl || previous.generation !== job.generation) updateGifState(task);
    return true;
  }
  async function refreshGifJobs() {
    const pending = [...gifTasks.values()].filter(task => task.jobs && task.ready === undefined);
    if (!pending.length) return;
    try {
      const jobs = await send({ type: 'getJobs' });
      if (!Array.isArray(jobs)) return;
      for (const task of pending) {
        for (const job of jobs) {
          const previous = task.jobs.get(job.id);
          if (previous && !terminalGifJob(previous)) {
            task.jobs.set(job.id, job.format === 'mp4' ? { ...job, status: 'cancelled', fileUrl: undefined } : job);
          }
        }
        updateGifState(task);
      }
    } catch { /* Job updates and the next visible-page refresh can supply the result. */ }
  }
  async function writeReadyGif(task, release, report, automatic = false) {
    assertContext();
    checkNavigation();
    const epoch = imageEpoch;
    function assertSource() {
      if (!automatic) assertPage(epoch);
      if (!task.ready || gifTasks.get(task.postUrl) !== task || (!automatic && !findPost(task.postUrl))) {
        throw new Error('媒体状态已变化，请在原帖上重试');
      }
    }
    assertSource();
    const { postUrl, postId, photos, fixedImages, complete, failed, texts } = task;
    let imageFiles = [], batchId, photoError, gifFiles;
    if (photos.length) {
      if (!automatic) report('正在保存静态原图，请保持此页激活');
      try {
        const staged = await send({ type: 'stageClipboardImages', urls: photos.map(item => item.url), postId,
          mediaIndexes: photos.map(item => item.mediaIndex) });
        batchId = staged?.batchId;
        if (!batchId || !Array.isArray(staged.fileUrls) || staged.fileUrls.length !== photos.length) {
          if (batchId) await send({ type: 'releaseClipboardImages', batchId }).catch(() => {});
          batchId = null;
          throw new Error('静态原图没有全部保存成功');
        }
        imageFiles = staged.fileUrls;
      } catch (error) {
        if (contextError(error)) throw error;
        photoError = error;
      }
    }
    try {
      gifFiles = complete.length ? await send({ type: 'getGifClipboardFiles', ids: complete.map(job => job.id) }) : [];
      const images = [
        ...fixedImages,
        ...imageFiles.map((fileUrl, index) => ({ index: photos[index].mediaIndex, fileUrl })),
        ...gifFiles
      ].sort((a, b) => (a.index || 0) - (b.index || 0));
      assertSource();
      if (!images.length || (automatic && !gifFiles.length)) {
        throw photoError || new Error('没有可复制的 GIF 文件，请在扩展图标中重试下载');
      }
      if (automatic) {
        const written = await clipboard.upgradeGifClipboard({ ...texts, postUrl, images });
        if (!written) {
          if (batchId) await send({ type: 'releaseClipboardImages', batchId }).catch(() => {});
          report('GIF 已下载，已保留剪贴板中的新内容');
          return;
        }
      } else {
        await clipboard.writeText({ ...texts, postUrl, images, beforeWrite: assertSource });
      }
    } catch (error) {
      if (batchId) await send({ type: 'releaseClipboardImages', batchId }).catch(() => {});
      throw error;
    }
    task.clipboardUpdated = true;
    if (!automatic) addButtons();
    const ready = gifFiles.length
      ? automatic ? 'GIF 已加入剪贴板，可粘贴' : '已复制图文与 GIF，可粘贴'
      : '已复制图文与静态图，可粘贴';
    const unavailable = failed.length + complete.length - gifFiles.length;
    report(ready + (unavailable ? `（${unavailable} 个 GIF 未完成或文件已移除）` : '') +
      (imageFiles.length ? `（含 ${imageFiles.length} 张静态图）` : '') +
      (photoError ? `；静态图未加入：${photoError.message}` : ''), unavailable > 0 || !!photoError);
    if (batchId) {
      void send({ type: 'confirmClipboardImages', batchId }).catch(() => report('已复制，可粘贴；未能确认本地图片文件的保留状态', true));
    }
    release();
  }
  async function copyAndLike(data, sourcePostUrl, epoch, release, report) {
    const photos = (data.media || []).filter(item => item.type === 'photo');
    const merging = !data.textOnly && data.mergePhotos && photos.length > 1;
    let images = [], mergedDownloadId, mergedFileUrl, confirmation;
    if (!data.textOnly && !merging) {
      if (data.imageRead) { await data.imageRead.promise; images = data.imageRead.images; discardImageRead(data.imageRead); }
      else images = await prepareImages(photos, sourcePostUrl, epoch);
    }
    assertPage(epoch);
    if (!findPost(sourcePostUrl)) { const error = new Error('帖子已离开页面，请在原帖上重试'); error.stalePage = true; throw error; }
    try {
      if (merging) {
        report('正在合成并保存无损原图，请保持此页激活');
        const staged = await send({ type: 'mergeAndStageImage', postId: sourcePostUrl.match(/\/status\/(\d+)/)?.[1],
          urls: photos.map(item => item.url), columns: data.columns });
        mergedDownloadId = staged?.downloadId;
        assertPage(epoch);
        if (!Number.isInteger(mergedDownloadId) || typeof staged.fileUrl !== 'string') throw new Error('无损合图文件没有准备完成，请重试');
        mergedFileUrl = staged.fileUrl;
        images = [{ fileUrl: mergedFileUrl }];
      } else if (clipboard.inspectImages) images = await clipboard.inspectImages(images);
      assertPage(epoch);
      const receipt = await clipboard.writeText({ ...data, images,
        onStage: () => report('原图较多，正在保存本地副本以便 QQ 完整粘贴，请保持此页激活'),
        beforeWrite: () => {
          assertPage(epoch);
          if (!findPost(sourcePostUrl)) throw new Error('帖子已离开页面，请在原帖上重试');
        } });
      confirmation = receipt?.confirmed;
    } catch (error) {
      if (Number.isInteger(mergedDownloadId)) await send({type:'releaseMergedCopy',downloadId:mergedDownloadId}).catch(() => {});
      throw error;
    }
    const imageCount = images.length;
    images = null;
    if (merging) confirmation = send({ type: 'confirmMergedCopy', downloadId: mergedDownloadId }).then(() => true, () => false);
    const media = data.textOnly ? [] : (data.media || []).map((item, mediaIndex) => ({ ...item, mediaIndex }));
    const videos = media.filter(item => item.type !== 'photo');
    const task = videos.some(item => item.type === 'animated_gif') ? startGifTask(data, sourcePostUrl,
      merging ? [] : media.filter(item => item.type === 'photo'),
      mergedFileUrl ? [{ index: media.findIndex(item => item.type === 'photo'), fileUrl: mergedFileUrl }] : []) : null;
    report(data.textOnly ? '文案已复制，可粘贴；正在确认点赞状态' : '已复制，可粘贴；正在确认点赞状态');
    release();
    assertContext();
    let confirmationFailed = false;
    void confirmation?.then(confirmed => {
      if (!confirmed) {
        confirmationFailed = true;
        report('已复制，可粘贴；未能确认本地图片文件的保留状态', true);
      }
    });
    const reportStatus = (message, error) => {
      if (!confirmationFailed) report(message, error);
    };
    // Once copying succeeds, hand explicit media intent to the worker now.
    // Hiding the page may end like confirmation and clear photo caches later.
    const downloadPromise = videos.length ? (async () => {
      const resolved = videos.some(item => !item.url) ? await send({ type: 'resolveMedia', media: videos }) : videos;
      const jobs = await send({ type: 'downloadMedia', postId: sourcePostUrl.match(/\/status\/(\d+)/)?.[1], media: resolved });
      if (task) trackGifJobs(task, jobs.filter(job => job.format === 'gif'));
      return jobs;
    })() : null;
    downloadPromise?.catch(() => {});
    const reportDownloads = async message => {
      if (!downloadPromise) return;
      try {
        const jobs = await downloadPromise;
        if (task?.ready !== undefined) return;
        const failed = jobs.filter(job => job.status === 'failed');
        reportStatus(`${message}；${failed.length ? failed.map(job => job.error).join('；') : `已提交 ${jobs.length} 个媒体下载任务，可在扩展图标中查看或取消`}`, failed.length > 0);
      } catch (error) {
        if (task && gifTasks.get(task.postUrl) === task && !task.jobs) gifTasks.delete(task.postUrl);
        if (contextError(error)) { showError(error); return; }
        reportStatus(`${message}；媒体下载未启动：${error.message}`, true);
      }
    };
    let status;
    try { status = await confirmLike(sourcePostUrl, epoch); }
    catch (error) {
      if (error.stalePage) { await reportDownloads('已复制，可粘贴'); throw error; }
      if (contextError(error)) throw error;
      status = "unconfirmed";
    }
    const message = data.imagesOnly ? {
      liked: '已复制原图并点赞', 'already-liked': '已复制原图（该帖已点赞）',
      unavailable: '已复制原图，未找到点赞按钮', unconfirmed: '已复制原图，未能确认点赞'
    }[status] : {
      liked: data.textOnly ? '已复制译文、原文和出处链接，并已点赞（未触发媒体下载）' : '已复制贴文和出处链接，并已点赞',
      "already-liked": data.textOnly ? '已复制译文、原文和出处链接（该帖已点赞；未触发媒体下载）' : '已复制贴文和出处链接（该帖已点赞）',
      unavailable: data.textOnly ? '已复制译文、原文和出处链接；未找到可用的点赞按钮（未触发媒体下载）' : '已复制贴文和出处链接；未找到可用的点赞按钮',
      unconfirmed: data.textOnly ? '已复制译文、原文和出处链接；未能确认点赞，请检查页面（未触发媒体下载）' : '已复制贴文和出处链接；未能确认点赞，请检查页面'
    }[status];
    if (task?.ready === undefined) reportStatus(message + (imageCount ? (merging ? '（含 1 张合成图）' : `（含 ${imageCount} 张原图）`) : ''), status === "unavailable" || status === "unconfirmed");
    await reportDownloads(message);
  }
  async function handleCopy(article, button, { textOnly = false, imagesOnly = false, mergePhotos = false, includeTranslation = true, columns } = {}) {
    await runButtonCopy(button, async (release, report) => {
      let imageRead;
      try {
        assertContext();
        checkNavigation();
        const epoch = imageEpoch;
        assertPage(epoch);
        const postUrl = extractor.postUrl(article);
        if (!postUrl) throw new Error('未读取到帖子链接，请在原帖上重试');
        const getArticle = () => findPost(postUrl) || article;
        const originalPhotos = textOnly ? [] : getMedia(article, postUrl).filter(item => item.type === 'photo');
        if (imagesOnly) {
          if (!originalPhotos.length) throw new Error('没有可复制的静态原图');
          return await copyAndLike({ imagesOnly, media: originalPhotos, postUrl: '', original: '', translation: '' },
            postUrl, epoch, release, report);
        }
        if (!textOnly && (!mergePhotos || originalPhotos.length < 2)) imageRead = startImageRead(originalPhotos, postUrl, epoch);
        const texts = await extractor.captureTexts(article, { cachedOriginal: originals.get(postUrl), getArticle, includeTranslation });
        assertPage(epoch);
        // Never use a recycled article's media for the previous post.
        if (extractor.postUrl(getArticle()) !== postUrl) throw new Error('帖子已离开页面，请在原帖上重试');
        rememberOriginal(postUrl, texts.original);
        const currentMedia = textOnly ? [] : getMedia(getArticle(), postUrl);
        const samePhotos = !textOnly && currentMedia.filter(item => item.type === 'photo').map(item => item.url).join('\n') === originalPhotos.map(item => item.url).join('\n');
        if (!samePhotos) discardImageRead(imageRead);
        if (columns !== undefined && !samePhotos) throw new Error('图片列表已变化，请重新选择合图方式');
        const data = { ...texts, postUrl, media: currentMedia, imageRead: samePhotos ? imageRead : null, mergePhotos, columns, textOnly };
        await copyAndLike(data, postUrl, epoch, release, report);
      } finally { discardImageRead(imageRead); }
    }, article);
  }
  function convertible(item) { return item.type === 'video' || item.type === 'animated_gif'; }
  const mediaSignature = items => JSON.stringify(items.map(item => [item.type, item.id || item.url || item.poster]));
  async function handleGif(article, button, gifMode, settings, expected) {
    const gifLabel = { custom: '自定义 GIF', mosaic: '合并动图', compact: '精简 GIF', source: '源视频 GIF', slim: '瘦身 GIF' }[gifMode];
    await runButtonCopy(button, async (release, report) => {
        assertContext();
        checkNavigation();
        const epoch = imageEpoch;
        assertPage(epoch);
        const postUrl = extractor.postUrl(article);
        if (!postUrl) throw new Error('未读取到帖子链接，请在原帖上重试');
        const postId = postUrl.match(/\/status\/(\d+)/)?.[1];
        if (!getMedia(article, postUrl).some(convertible)) throw new Error('当前帖子没有可转换的视频或动图');
        const getArticle = () => findPost(postUrl) || article;
        const texts = await extractor.captureTexts(article, { cachedOriginal: originals.get(postUrl), getArticle, includeTranslation: true });
        assertPage(epoch);
        if (extractor.postUrl(getArticle()) !== postUrl) throw new Error('帖子已离开页面，请在原帖上重试');
        rememberOriginal(postUrl, texts.original);
        const allMedia = getMedia(getArticle(), postUrl).map((item, index) => ({ ...item, mediaIndex: index }));
        if (expected && mediaSignature(allMedia) !== expected) throw new Error('帖子媒体已变化，请重新选择制作方式');
        const mosaic = gifMode === 'mosaic';
        let media = mosaic ? allMedia : allMedia.filter(convertible);
        const photos = mosaic ? [] : allMedia.filter(item => item.type === 'photo');
        if (!media.length) throw new Error('当前帖子没有可转换的视频或动图');
        await clipboard.writeText({ ...texts, postUrl });
        const task = startGifTask(texts, postUrl, photos);
        report('已复制文字；请等待 GIF 加入剪贴板');
        release();
        assertContext();
        // Preserve the source snapshot once copying succeeds, including when
        // the page is hidden while resolving its original MP4 address.
        const downloadPromise = (async () => {
          if (media.some(item => !item.url)) media = await send({ type: 'resolveMedia', media });
          const jobs = await send({ type: 'downloadMedia', format: 'gif', gifMode, postId, media, ...(settings && { settings }) });
          trackGifJobs(task, jobs);
          return jobs;
        })();
        // Copying succeeded: do not delay the like until media resolution ends.
        // Observe early download failures while the liked state is being confirmed.
        downloadPromise.catch(() => {});
        let status;
        try { status = await confirmLike(postUrl, epoch); }
        catch (error) { if (contextError(error)) throw error; status = 'unconfirmed'; }
        const likeText = {
          liked: '已点赞', 'already-liked': '该帖已点赞',
          unavailable: '未找到可用的点赞按钮', unconfirmed: '未能确认点赞，请检查页面'
        }[status];
        const message = `已复制译文、原文和出处链接（${likeText}）`;
        try {
          const jobs = await downloadPromise;
          if (task.ready !== undefined) return;
          const failed = jobs.filter(job => job.status === 'failed');
          report(`${message}；${failed.length ? failed.map(job => job.error).join('；') : `正在制作 ${jobs.length} 个${gifLabel}，完成后将尝试加入剪贴板`}`, failed.length > 0 || ['unavailable', 'unconfirmed'].includes(status));
        } catch (error) {
          if (gifTasks.get(postUrl) === task && !task.jobs) gifTasks.delete(postUrl);
          if (contextError(error)) throw error;
          report(`${message}；GIF 下载未启动：${error.message}`, true);
        }
    }, article);
  }
  function bindActionMenu(article, button, kind) {
    globalThis.XCopyActionMenu.bind(button, () => {
      const postUrl = extractor.postUrl(article);
      const photoUrls = () => getMedia(article, postUrl).filter(item => item.type === 'photo').map(item => item.url);
      const attachments = getMedia(article, postUrl);
      const photos = attachments.filter(item => item.type === 'photo').map(item => item.url);
      const motion = attachments.filter(convertible);
      const players = [...article.querySelectorAll('video')].filter(node => extractor.owns(article, node));
      return { kind, count: photos.length, motion, players, select(action) {
        if (!button.isConnected || !postUrl || extractor.postUrl(article) !== postUrl) {
          toast('帖子已离开页面，请在原帖上重试', true);
          return;
        }
        if (typeof action === 'object') return void handleGif(article, button, action.mode, action.settings, mediaSignature(attachments));
        if (kind === 'gif') return void handleGif(article, button, action);
        if (action === 'text') return void handleCopy(article, button, { textOnly: true });
        if (photos.join('\n') !== photoUrls().join('\n')) {
          toast('图片列表已变化，请重新选择合图方式', true);
          return;
        }
        if (action === 'images') return void handleCopy(article, button, { imagesOnly: true });
        void handleCopy(article, button, { mergePhotos: true, columns: action === 'auto' ? undefined : action });
      } };
    });
  }
  function syncGifButton(article, group, postUrl) {
    let button = [...article.querySelectorAll('.x-copy-gif-button')].find(node => node.closest('article') === article);
    if (!getMedia(article, postUrl).some(convertible)) { button?.remove(); return; }
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.dataset.xCopyUi = 'true';
      button.className = 'x-copy-gif-button';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 16 16');
      svg.setAttribute('aria-hidden', 'true');
      const icon = document.createElementNS(svg.namespaceURI, 'path');
      icon.setAttribute('d', 'M3 2.5h10A1.5 1.5 0 0 1 14.5 4v8A1.5 1.5 0 0 1 13 13.5H3A1.5 1.5 0 0 1 1.5 12V4A1.5 1.5 0 0 1 3 2.5Zm3.1 2.1v6.8L11.8 8 6.1 4.6Z');
      icon.setAttribute('fill-rule', 'evenodd');
      svg.append(icon);
      const label = document.createElement('span');
      label.textContent = 'GIF';
      button.append(svg, label);
      button.title = '点击制作瘦身 GIF，长按或按 ↓ 选择无损 GIF（Alt）、循环节 GIF（Shift）或自定义色数和帧率';
      button.setAttribute('aria-label', button.title);
      bindActionMenu(article, button, 'gif');
      button.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation(); void handleGif(article, button, event.shiftKey ? 'compact' : event.altKey ? 'source' : 'slim');
      });
    }
    const copy = [...group.children].find(node => node.classList.contains('x-copy-post-button'));
    if (button.parentElement !== group || (copy ? button.nextElementSibling !== copy : group.lastElementChild !== button)) group.insertBefore(button, copy || null);
  }
  function syncGifReady(article, group, postUrl) {
    let button = [...article.querySelectorAll('.x-copy-gif-ready')].find(node => node.closest('article') === article);
    const task = gifTasks.get(postUrl);
    if (!task?.ready || task.autoCopyPending) { button?.remove(); return; }
    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.dataset.xCopyUi = 'true';
      button.className = 'x-copy-gif-ready';
      button.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        const current = gifTasks.get(extractor.postUrl(article));
        if (current?.ready) void runButtonCopy(button, (release, report) => writeReadyGif(current, release, report));
      });
    }
    const label = task.complete.length
      ? (task.clipboardUpdated ? '再次复制图文与 GIF' : '复制图文与 GIF')
      : '复制图文与静态图';
    const shortLabel = task.complete.length ? (task.clipboardUpdated ? '再次复制' : '复制 GIF') : '复制图文';
    if (button.textContent !== shortLabel) button.textContent = shortLabel;
    button.title = label;
    button.setAttribute('aria-label', label);
    const gif = [...group.children].find(node => node.classList.contains('x-copy-gif-button'));
    if (gif ? button.nextElementSibling !== gif : group.firstElementChild !== button) group.insertBefore(button, gif || group.firstElementChild);
  }
  function actionBar(article) {
    const actions = [...article.querySelectorAll('[data-testid="reply"], [data-testid="retweet"], [data-testid="unretweet"], [data-testid="like"], [data-testid="unlike"]')]
      .filter(node => extractor.owns(article, node));
    for (const action of actions) {
      const group = action.closest('[role="group"]');
      if (group && article.contains(group) && group !== article) return group;
    }
    // Without a group role, require multiple independent post controls.
    if (new Set(actions.map(action => action.dataset.testid)).size < 2) return null;
    for (let row = actions[0].parentElement; row && row !== article; row = row.parentElement) {
      if (actions.every(action => row.contains(action))) {
        return row.querySelector('time, [data-testid="tweetText"], video') ? null : row;
      }
    }
    return null;
  }
  function addButtons() {
    if (invalidated) return;
    checkNavigation();
    observeArticles();
    for (const article of document.querySelectorAll("article")) {
      const postUrl = extractor.postUrl(article);
      if (!postUrl) continue;
      const group = actionBar(article);
      if (!group) continue; // Wait for X to render its actual post action bar.
      syncGifButton(article, group, postUrl);
      syncGifReady(article, group, postUrl);
      const existing = [...article.querySelectorAll(".x-copy-post-button")].find(node => node.closest("article") === article);
      if (existing) {
        if (existing.parentElement !== group || group.lastElementChild !== existing) group.append(existing);
        continue;
      }
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.xCopyUi = "true";
      button.className = "x-copy-post-button";
      button.title = '复制图文并自动点赞，长按或按 ↓ 选择方式。Alt 仅推文，Shift 自动合图，Alt+Shift 合图并省略译文';
      button.setAttribute('aria-label', button.title);
      bindActionMenu(article, button, 'copy');
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("aria-hidden", "true");
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", "M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm4 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h12v14z");
      svg.append(path);
      button.append(svg);
      button.addEventListener('pointerenter', () => warmImages(article));
      button.addEventListener('focus', () => warmImages(article));
      button.addEventListener("click", event => {
        event.preventDefault(); event.stopPropagation();
        void handleCopy(article, button, {
          textOnly: event.altKey && !event.shiftKey,
          mergePhotos: event.shiftKey,
          includeTranslation: !(event.altKey && event.shiftKey)
        });
      });
      group.append(button);
    }
  }
  let scheduled = false;
  let scanTimer;
  const observer = new MutationObserver(mutations => {
    if (scheduled || mutations.every(change => (change.target.nodeType === 1 ? change.target : change.target.parentElement)?.closest('[data-x-copy-ui]'))) return;
    scheduled = true;
    scanTimer = setTimeout(() => { scheduled = false; addButtons(); }, 300);
  });
  observer.observe(document.documentElement, {
    childList: true, subtree: true, characterData: true,
    attributeFilter: ['href', 'data-testid', 'role', 'poster', 'src']
  });
  document.addEventListener('visibilitychange', () => {
    resetImageState(!document.hidden);
    if (!document.hidden) void refreshGifJobs();
  });
  addEventListener('pagehide', () => resetImageState(false));
  addEventListener('pageshow', () => { if (!pageActive) resetImageState(true); });
  addEventListener('popstate', checkNavigation);
  // X changes routes without a reload; mutation scans also cover isolated-world
  // history calls that do not pass through these wrappers.
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function (...args) { const result = original.apply(this, args); checkNavigation(); return result; };
  }
  addButtons();
})();
