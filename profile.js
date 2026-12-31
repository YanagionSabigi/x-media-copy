/* Profile media tab: select posts in the grid and copy the author block plus
   the selected originals in one clipboard record for QQ pastes. */
(function () {
  "use strict";
  const core = globalThis.XCopyCore;
  const extractor = globalThis.XCopyExtractor;
  const clipboard = globalThis.XCopyClipboard;
  const mediaTools = globalThis.XCopyMedia;
  const MEDIA_TAB = /^\/([a-zA-Z0-9_]{1,15})\/media\/?$/i;
  const TILE_HREF = /\/status\/\d+(?:\/(?:photo|video)\/\d+)?/;
  const LIMIT = 20, TOTAL_BYTES = 80 * 1024 ** 2;
  const selected = new Map();
  const contextError = error => invalidated || /extension context (?:was )?invalidated/i.test(error?.message || "");
  let invalidated = false, mode = false, busy = false, toolbar, countNode, copyNode, toggleNode;
  let scanScheduled = false, scanTimer, activeHandle = "";
  let layer = null, keyOwners = null, marked = [];
  const gifJobs = new Map();
  let readyCopy;

  function discardReady() {
    clearTimeout(readyCopy?.timer);
    readyCopy = null;
  }

  function assertContext() {
    try {
      if (invalidated || !globalThis.chrome?.runtime?.id) throw new Error();
      chrome.runtime.getManifest();
    } catch {
      invalidated = true;
      throw new Error("Extension context invalidated.");
    }
  }

  async function send(message) {
    assertContext();
    try {
      const response = await chrome.runtime.sendMessage(message);
      if (!response?.ok) throw new Error(response?.error || "扩展后台没有响应，请重新加载扩展和 X 页面");
      return response.data;
    } catch (error) {
      if (contextError(error)) invalidated = true;
      throw error;
    }
  }

  function toast(message, isError = false) {
    document.querySelector(".x-copy-toast")?.remove();
    const node = document.createElement("div");
    node.dataset.xCopyUi = "true";
    node.className = `x-copy-toast${isError ? " x-copy-toast-error" : ""}`;
    node.setAttribute("role", "status");
    node.textContent = message;
    document.documentElement.append(node);
    setTimeout(() => node.remove(), 6000);
    return node;
  }

  function showError(error) {
    if (contextError(error)) {
      invalidated = true;
      teardown();
    }
    if (!contextError(error) && /document is not focused/i.test(error?.message || "")) {
      toast("复制未完成：请回到 X，点击页面空白处后再点复制；看到“已复制，可粘贴”后再切换窗口。", true);
      return;
    }
    toast(error?.message || "复制失败", true);
  }

  function mediaHandle() {
    return location.pathname.match(MEDIA_TAB)?.[1] || "";
  }

  function isTile(link) {
    if (!TILE_HREF.test(link.getAttribute("href") || "")) return false;
    return Boolean(tileSource(link) || postMedia(postIdOf(link)).some(item => item.type === 'animated_gif'));
  }

  function mediaTiles() {
    return [...document.querySelectorAll('a[href*="/status/"]')].filter(isTile);
  }

  function postIdOf(link) {
    return (link.getAttribute("href") || "").match(/\/status\/(\d+)/)?.[1] || "";
  }

  function attachmentKey(item) {
    if (!item) return '';
    if (item.type === 'photo') return item.url?.match(/\/media\/([\w-]+)/)?.[1] || '';
    const id = mediaTools.identity(item.poster) || mediaTools.identity(item.url) || item.id;
    return id ? 'gif:' + id : '';
  }

  function tileSource(link) {
    const img = link.querySelector('img[src*="pbs.twimg.com/media/"],img[src*="pbs.twimg.com/tweet_video_thumb/"]');
    const raw = img?.getAttribute('src') || link.querySelector('video')?.poster || '';
    const url = mediaTools.originalImageUrl(raw);
    if (url) return { type: 'photo', url };
    const id = mediaTools.identity(raw);
    if (id && /^https:\/\/pbs\.twimg\.com\/tweet_video_thumb\//.test(raw)) {
      return { type: 'animated_gif', poster: raw, url: 'https://video.twimg.com/tweet_video/' + id + '.mp4' };
    }
    return null;
  }

  function postMedia(postId) {
    const record = globalThis.XCopyMediaIndex?.get(postId);
    if (!Array.isArray(record)) return [];
    return record.map((source, mediaIndex) => {
      const item = mediaTools.normalizeMedia(source);
      if (!item || item.type === 'video') return null;
      if (item.type === 'animated_gif' && !item.url && /^https:\/\/pbs\.twimg\.com\/tweet_video_thumb\//.test(item.poster)) {
        const id = mediaTools.identity(item.poster);
        if (id) item.url = 'https://video.twimg.com/tweet_video/' + id + '.mp4';
      }
      return { ...item, mediaIndex };
    }).filter(Boolean);
  }

  function keyOwner(key) {
    if (!key) return "";
    if (!keyOwners) {
      keyOwners = new Map();
      const index = globalThis.XCopyMediaIndex;
      if (index?.size) for (const [id, record] of index) {
        if (!Array.isArray(record)) continue;
        for (const item of record) {
          const value = attachmentKey(item);
          if (value && !keyOwners.has(value)) keyOwners.set(value, id);
        }
      }
    }
    return keyOwners.get(key) || "";
  }

  // X recycles grid cells while scrolling, so the link on a cell can already
  // point at another post. The photo shown in the cell is what was clicked:
  // trust the link when it owns that photo, otherwise follow the photo.
  function tilePostId(tile) {
    const hrefId = postIdOf(tile);
    const key = attachmentKey(tileSource(tile));
    if (!key) return hrefId;
    const record = hrefId ? globalThis.XCopyMediaIndex?.get(hrefId) : null;
    if (Array.isArray(record) && record.some(item => attachmentKey(item) === key)) return hrefId;
    return keyOwner(key) || hrefId;
  }

  function attachmentsFor(postId, link) {
    const record = postMedia(postId);
    const key = attachmentKey(tileSource(link));
    if (record.length && (!key || record.some(item => attachmentKey(item) === key))) return record;
    const items = new Map();
    for (const tile of mediaTiles()) {
      const item = tileSource(tile);
      if (!item || tilePostId(tile) !== postId) continue;
      const index = Number(tile.getAttribute('href').match(/\/(?:photo|video)\/(\d+)/)?.[1]);
      items.set(attachmentKey(item), { ...item, mediaIndex: index ? index - 1 : items.size });
    }
    return [...items.values()].sort((a,b) => a.mediaIndex - b.mediaIndex);
  }

  function snapshot() {
    return [...selected.values()].map(({postId, items}) => {
      const latest = postMedia(postId);
      // Even a one-photo record can replace a JPG preview with the native PNG.
      const keys = new Set(latest.map(attachmentKey));
      const current = items.every(item => keys.has(attachmentKey(item))) ? latest : items;
      return { postId, items: current };
    });
  }

  function totalImages() {
    let total = 0;
    for (const entry of selected.values()) total += entry.items.length;
    return total;
  }

  function toggleTile(link) {
    const postId = tilePostId(link);
    if (!postId) return;
    if (busy) { toast("正在复制，请稍候", true); return; }
    if (selected.has(postId)) {
      discardReady();
      selected.delete(postId);
      paint();
      return;
    }
    const items = attachmentsFor(postId, link);
    if (!items.length) {
      toast("这个帖子没有可复制的静态图片", true);
      return;
    }
    const total = totalImages();
    if (total + items.length > LIMIT) {
      toast(`该帖有 ${items.length} 张图，当前已选 ${total}/${LIMIT}，加入后会超过 20 张上限；请先取消一些帖子`, true);
      return;
    }
    discardReady();
    selected.set(postId, { postId, items });
    paint();
  }

  let toolbarObserver;
  // Use the visible viewport even if X's layout extends past the window.
  // The toolbar's intrinsic width can change independently of window resize.
  function placeToolbar() {
    if (!toolbar?.isConnected) return;
    const visual = window.visualViewport;
    const viewport = document.documentElement.clientWidth || innerWidth;
    const view = Math.min(viewport, visual?.width || viewport);
    const raised = Math.max(0, (document.documentElement.clientHeight || innerHeight) -
      (visual ? visual.offsetTop + visual.height : innerHeight));
    toolbar.classList.toggle('x-copy-compact', view <= 460);
    toolbar.style.maxWidth = Math.max(0, view - 16) + 'px';
    toolbar.style.bottom = 24 + raised + 'px';
    const {width, height} = toolbar.getBoundingClientRect();
    toolbar.style.left = (visual?.offsetLeft || 0) + Math.max(0, view - width) / 2 + 'px';
    document.documentElement.style.setProperty('--x-copy-toast-bottom', 36 + raised + height + 'px');
    document.documentElement.style.setProperty('--x-copy-toast-right', 20 + Math.max(0, viewport - view - (visual?.offsetLeft || 0)) + 'px');
    document.documentElement.style.setProperty('--x-copy-toast-width', Math.max(0, view - 40) + 'px');
  }

  function ensureToolbar() {
    if (toolbar?.isConnected) return;
    toolbar = document.createElement("div");
    toolbar.dataset.xCopyUi = "true";
    toolbar.className = "x-copy-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", "主页媒体多选复制");
    countNode = document.createElement("span");
    countNode.className = "x-copy-toolbar-count";
    copyNode = document.createElement("button");
    copyNode.type = "button";
    copyNode.className = "x-copy-copy-selected";
    copyNode.textContent = "复制";
    copyNode.title = '点击复制作者和图片，长按或按 ↓ 选择仅复制图片、自动合图与下载';
    globalThis.XCopyActionMenu.bind(copyNode, () => {
      const entries = snapshot(), button = copyNode;
      const all = entries.flatMap(entry => entry.items);
      const count = all.filter(item => item.type === 'photo').length;
      return { kind:'profile', count, gifs:all.length - count,
        canMerge:entries.some(entry => entry.items.filter(item => item.type === 'photo').length > 1),
        select(options) {
          if (!mode || button !== copyNode || !button.isConnected || activeHandle !== mediaHandle() ||
              JSON.stringify(entries) !== JSON.stringify(snapshot())) return toast('选中的媒体已变化，请重新打开菜单', true);
          void copySelected(options);
        } };
    });
    copyNode.addEventListener("click", () => void copySelected({ resume:true }));
    toggleNode = document.createElement("button");
    toggleNode.type = "button";
    toggleNode.className = "x-copy-select-toggle";
    toggleNode.textContent = "多选";
    toggleNode.addEventListener("click", () => {
      if (busy) { toast("正在复制，请稍候"); return; }
      mode = !mode;
      if (!mode) { selected.clear(); discardReady(); }
      paint();
    });
    toolbar.append(countNode, copyNode, toggleNode);
    document.documentElement.append(toolbar);
    if (window.ResizeObserver) {
      toolbarObserver = new ResizeObserver(placeToolbar);
      toolbarObserver.observe(toolbar);
    }
    window.visualViewport?.addEventListener('resize', placeToolbar);
    window.visualViewport?.addEventListener('scroll', placeToolbar);
  }

  function ensureLayer() {
    if (layer?.isConnected) return layer;
    layer = document.createElement("div");
    layer.dataset.xCopyUi = "true";
    layer.className = "x-copy-layer";
    layer.setAttribute("aria-hidden", "true");
    document.documentElement.append(layer);
    return layer;
  }

  // Draw selection marks in their own fixed layer: touching X's grid markup
  // (position, children) changes how X lays out its absolutely positioned
  // images, which showed up as distorted thumbnails on hover.
  function markBox(tile, box) {
    const rect = tile.getBoundingClientRect();
    box.style.left = `${rect.left}px`;
    box.style.top = `${rect.top}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;
  }

  function renderLayer(rebuild = false) {
    if (!mode || invalidated) {
      layer?.remove();
      layer = null;
      marked = [];
      return;
    }
    const tiles = mediaTiles().filter(tile => selected.has(tilePostId(tile)));
    const node = ensureLayer();
    if (rebuild || tiles.length !== marked.length || tiles.some((tile, index) => tile !== marked[index])) {
      node.textContent = "";
      marked = tiles;
      for (const tile of tiles) {
        const box = document.createElement("div");
        box.className = "x-copy-tile-box";
        const check = document.createElement("span");
        check.className = "x-copy-tile-check";
        check.textContent = "✓";
        box.append(check);
        node.append(box);
      }
    }
    // Scrolling only moves the existing boxes; rebuilding them every scroll
    // event would churn the DOM for no visual benefit.
    [...node.children].forEach((box, index) => { if (marked[index]) markBox(marked[index], box); });
  }

  function paint() {
    if (!mediaHandle() || invalidated) return;
    document.documentElement.classList.toggle("x-copy-selecting", mode);
    if (toggleNode) toggleNode.textContent = mode ? "退出多选" : "多选";
    if (countNode) {
      countNode.hidden = !mode;
      const gifs = [...selected.values()].flatMap(entry => entry.items).filter(item => item.type === 'animated_gif').length;
      countNode.textContent = `已选 ${totalImages()} 张图 / ${selected.size} 帖（${gifs ? gifs + ' GIF · ' : ''}上限 ${LIMIT}）`;
    }
    if (copyNode) {
      copyNode.hidden = !mode;
      copyNode.disabled = !selected.size || busy;
      copyNode.textContent = busy ? "正在复制…" : readyCopy ? "复制已准备内容" : "复制";
    }
    renderLayer();
    placeToolbar();
  }

  function teardown() {
    mode = false;
    busy = false;
    selected.clear();
    gifJobs.clear();
    discardReady();
    document.documentElement.classList.remove("x-copy-selecting");
    layer?.remove();
    layer = null;
    marked = [];
    toolbarObserver?.disconnect();
    toolbarObserver = null;
    window.visualViewport?.removeEventListener('resize', placeToolbar);
    window.visualViewport?.removeEventListener('scroll', placeToolbar);
    for (const key of ['bottom', 'right', 'width']) document.documentElement.style.removeProperty('--x-copy-toast-' + key);
    toolbar?.remove();
    toolbar = countNode = copyNode = toggleNode = null;
    activeHandle = "";
  }

  function refresh() {
    if (invalidated) return;
    const handle = mediaHandle();
    if (!handle || !document.documentElement) {
      if (toolbar || selected.size) teardown();
      return;
    }
    // Switching authors keeps the same URL shape; a new handle invalidates the
    // old selection instead of pasting one author's images under another's bio.
    if (handle !== activeHandle) {
      teardown();
      activeHandle = handle;
    }
    keyOwners = null;
    for (const entry of snapshot()) selected.set(entry.postId, entry);
    ensureToolbar();
    paint();
  }

  function profileScope() {
    const name = document.querySelector('[data-testid="UserName"]');
    const bio = document.querySelector('[data-testid="UserDescription"]');
    if (!name) return document.body;
    let candidate = name;
    for (let depth = 0; depth < 4 && candidate.parentElement; depth++) {
      candidate = candidate.parentElement;
      if (bio && candidate.contains(bio)) return candidate;
    }
    return bio?.parentElement || name.parentElement || document.body;
  }

  async function readImages(photos, owner) {
    const urls = photos.map(item => item.url);
    if (urls.some(url => !url || mediaTools.originalImageUrl(url) !== url)) throw new Error('缺少有效的原图地址，请刷新媒体页后重试');
    let bytes = 0;
    const images = await core.readImagePairs(urls, async pair => {
      const batch = await send({ type: 'prepareImages', urls: pair, owner, pair: true });
      for (const image of batch) bytes += Number(image?.size) || 0;
      if (bytes > TOTAL_BYTES) throw new Error(`所选原图合计超过 ${Math.round(TOTAL_BYTES / 1024 ** 2)} MiB 处理上限，请少选几张再复制`);
      return batch;
    });
    if (images.length !== urls.length || images.some(image => !image)) throw new Error("原图没有全部读取成功，请重试");
    const checked = await clipboard.inspectImages(images);
    for (const [i, image] of checked.entries()) {
      const { url, width, height } = photos[i];
      const format = new URL(url).searchParams.get('format');
      const mime = format === 'jpg' ? 'jpeg' : format;
      if (image.url !== url || !image.dataUrl?.startsWith('data:image/' + mime + ';base64,')) {
        throw new Error(`第 ${i+1} 张图片的原图地址或格式不符，已停止，未使用缩略图`);
      }
      if ((width && image.width !== width) || (height && image.height !== height)) {
        throw new Error(`第 ${i+1} 张实际为 ${image.width} × ${image.height}，原图应为 ${width} × ${height}，已停止，未使用缩略图`);
      }
    }
    return checked;
  }

  function releaseOwner(owner) {
    try { Promise.resolve(chrome.runtime.sendMessage({ type: "releaseImages", owner })).catch(() => {}); } catch { /* Extension may be gone. */ }
  }

  async function readGifs(entries, check) {
    const pending = [];
    for (const { postId, items } of entries) {
      for (const item of items) {
        if (item.type !== 'animated_gif') continue;
        check();
        if (!item.url) throw new Error('没有取得 GIF 源文件，请先打开原帖播放后再试');
        const key = postId + ':' + item.url;
        if (!gifJobs.has(key)) {
          const [job] = await send({ type:'downloadMedia', format:'gif', gifMode:'source', postId, media:[item] });
          check();
          if (!job?.id || job.status === 'failed') throw new Error(job?.error || 'GIF 下载未启动');
          gifJobs.set(key, job.id);
        }
        pending.push({ key, id:gifJobs.get(key), item });
      }
    }
    const result = new Map();
    if (!pending.length) return result;
    for (;;) {
      check();
      const jobs = new Map((await send({type:'getJobs'})).map(job => [job.id, job]));
      let done = 0;
      for (const {key,id} of pending) {
        const job = jobs.get(id);
        if (!job || ['failed','cancelled'].includes(job.status)) {
          gifJobs.delete(key);
          throw new Error(job?.error || 'GIF 任务已取消或失效，请重试');
        }
        if (job.status === 'complete') done++;
      }
      if (done === pending.length) break;
      toast(`正在制作 GIF（${done}/${pending.length}），请保持媒体页打开`);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    check();
    const files = await send({type:'getGifClipboardFiles', ids:[...new Set(pending.map(job=>job.id))]});
    for (const {key,id,item} of pending) {
      const file = files.find(value => value.id === id);
      if (!file?.fileUrl) { gifJobs.delete(key); throw new Error('GIF 文件已移动或丢失，请重试'); }
      result.set(item, { fileUrl:file.fileUrl });
    }
    return result;
  }

  async function assemble(entries, originals, gifs, auto, check) {
    const output = [];
    let index = 0;
    for (const { items } of entries) {
      let photos = [];
      async function flush() {
        if (auto && photos.length > 1) photos = await globalThis.XCopyImageMerge.mergeDetected(photos, check);
        output.push(...photos);
        photos = [];
      }
      for (const item of items) {
        if (item.type === 'photo') photos.push(originals[index++]);
        else {
          await flush();
          if (gifs.has(item)) output.push(gifs.get(item));
        }
      }
      await flush();
    }
    return output;
  }

  async function writeBatch({entries, payload, message}, check) {
    check();
    if (JSON.stringify(entries) !== JSON.stringify(snapshot())) throw new Error('帖子媒体信息已更新，请重新复制');
    if (document.hidden || !document.hasFocus()) throw new Error('请回到媒体页点击「复制已准备内容」，无需重新下载');
    const receipt = await clipboard.writeProfile({
      ...payload,
      onStage: () => toast("原图较多，正在保存本地副本以便 QQ 完整粘贴，请保持此页激活"),
      beforeWrite: check
    });
    toast(message);
    void receipt?.confirmed.then(confirmed => {
      if (!confirmed && mediaHandle() === activeHandle && !busy) toast('已复制，可粘贴；未能确认本地图片文件的保留状态', true);
    });
  }

  async function copySelected({imagesOnly = false, auto = false, includeGif = true, download = false, gifOnly = false, resume = false} = {}) {
    if (busy || !selected.size) return;
    const handle = mediaHandle();
    if (!handle) return;
    // Snapshot the batch before the awaited reads: leaving selection mode or
    // clearing the grid must not shrink the clipboard record.
    const entries = snapshot(), button = copyNode;
    function check() {
      if (button !== copyNode || mediaHandle() !== handle) throw new Error("页面已切换，请重新选择要复制的帖子");
      assertContext();
    }
    const owner = `profile_${globalThis.crypto?.randomUUID?.() || Date.now()}`;
    let prepared = resume && readyCopy;
    discardReady();
    busy = true;
    paint();
    try {
      if (prepared) return await writeBatch(prepared, check);
      const all = entries.flatMap(entry => entry.items);
      if (all.length > LIMIT) throw new Error(`补齐多图帖子后共 ${all.length} 张，超过 20 张上限；请先取消一些帖子`);
      const photos = gifOnly ? [] : all.filter(item => item.type === 'photo');
      let author = {};
      if (!imagesOnly && !download) {
        toast("正在读取作者介绍，请保持此页激活");
        author = await extractor.captureProfile(profileScope(), {});
        check();
      }
      toast('正在核对原图，请保持此页激活');
      const originals = await readImages(photos, owner);
      check();
      if (JSON.stringify(entries) !== JSON.stringify(snapshot())) throw new Error('帖子媒体信息已更新，请重新复制');
      const gifs = includeGif ? await readGifs(entries, check) : new Map();
      check();
      if (download) {
        let index = 0;
        for (const { postId, items } of entries) {
          for (const item of items) {
            if (item.type !== 'photo') continue;
            check();
            toast(`正在保存原图（${index+1}/${photos.length}）`);
            const original = originals[index++];
            const saved = await send({type:'saveProfileOriginal', postId, index:item.mediaIndex, url:original.url, dataUrl:original.dataUrl});
            if (!saved?.fileUrl) throw new Error('已下载但无法取得原图的本地文件，请检查下载目录');
            original.savedFileUrl = saved.fileUrl;
          }
        }
      }
      if (auto) toast('正在逐帖识别拆分图，请保持此页激活');
      const images = gifOnly ? [...gifs.values()] : await assemble(entries, originals, gifs, auto, check);
      check();
      if (!images.length) throw new Error('没有可复制的图片');
      const payload = {
        imagesOnly,
        ...(!imagesOnly && { name:author.name, handle:author.handle || `@${handle}`,
          bio:author.bio, bioTranslation:author.bioTranslation, profileUrl:`https://x.com/${handle}` }),
        images
      };
      const merged = images.filter(image => image.merged).length;
      const message = `${download || gifOnly ? '已下载并复制' : '已复制'}${imagesOnly ? '' : '作者信息与'} ${images.length} 张图片（${entries.length} 帖${merged ? '，合图 ' + merged + ' 张' : ''}${gifs.size ? '，GIF ' + gifs.size + ' 个' : ''}），可粘贴`;
      prepared = { entries, payload, message };
      await writeBatch(prepared, check);
    } catch (error) {
      // Do not replace a clipboard the user may be using in a different app.
      if (prepared && button === copyNode && !contextError(error) &&
          JSON.stringify(prepared.entries) === JSON.stringify(snapshot())) {
        readyCopy = prepared;
        readyCopy.timer = setTimeout(() => { discardReady(); paint(); }, 5 * 60 * 1000);
      }
      showError(error);
    } finally {
      releaseOwner(owner);
      if (button === copyNode) { busy = false; paint(); }
    }
  }

  function tileAt(event) {
    let node = event.target;
    if (typeof document.elementFromPoint === "function" && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      try { node = document.elementFromPoint(event.clientX, event.clientY) || node; } catch { /* Not available here. */ }
    }
    const tile = node?.closest?.('a[href*="/status/"]') || event.target?.closest?.('a[href*="/status/"]');
    return tile && TILE_HREF.test(tile.getAttribute("href") || "") ? tile : null;
  }

  document.addEventListener("click", event => {
    if (!mode || event.target?.closest?.('[data-x-copy-ui]')) return;
    const tile = tileAt(event);
    if (!tile) return;
    // Block navigation for every media tile, including video posters that
    // cannot be copied, so one stray click cannot discard the whole selection.
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    if (!isTile(tile)) { toast("这个帖子没有可复制的静态图片或 GIF", true); return; }
    toggleTile(tile);
  }, true);

  const observer = new MutationObserver(mutations => {
    if (invalidated || scanScheduled) return;
    if (mutations.every(change => (change.target.nodeType === 1 ? change.target : change.target.parentElement)?.closest?.("[data-x-copy-ui]"))) return;
    scanScheduled = true;
    scanTimer = setTimeout(() => { scanScheduled = false; refresh(); }, 300);
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  addEventListener("scroll", () => renderLayer(false), true);
  addEventListener("resize", () => { renderLayer(false); placeToolbar(); });
  addEventListener("popstate", refresh);
  for (const method of ["pushState", "replaceState"]) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      refresh();
      return result;
    };
  }
  refresh();
})();
