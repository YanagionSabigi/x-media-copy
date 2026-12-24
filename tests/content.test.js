const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const core = require("../core.js");
const extractor = require("../extractor.js");
const bar = '<div role="group" class="actions"><button data-testid="reply">评论</button><button data-testid="retweet">转帖</button><button data-testid="like">喜欢</button><button data-testid="share">转发</button></div>';
const link = id => `<a href="https://x.com/a/status/${id}?s=20"><time>now</time></a>`;
function fixture(html, options = {}) {
  const dom = new JSDOM(html, { url: "https://x.com", runScripts: "outside-only" });
  const writes = [], likes = [], ports = [], observations = [];
  let runtimeListener;
  const timers = new Map(); let clock = 0, timerId = 0;
  if (options.clock) {
    dom.window.setTimeout = (callback, delay = 0) => { const id = ++timerId; timers.set(id, { callback, at: clock + delay }); return id; };
    dom.window.clearTimeout = id => timers.delete(id);
    dom.window.Date.now = () => clock;
  }
  let hidden = false;
  Object.defineProperty(dom.window.document, 'hidden', { get: () => hidden });
  dom.window.document.hasFocus = () => !hidden;
  Object.defineProperty(dom.window.document, 'visibilityState', { get: () => hidden ? 'hidden' : 'visible' });
  if (options.observer) dom.window.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; this.targets = new Set(); observations.push(this); }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  };
  for (const button of dom.window.document.querySelectorAll('[data-testid="like"], [data-testid="unlike"]')) {
    button.addEventListener('click', () => {
      likes.push(button);
      if (options.likeHandler) options.likeHandler(button);
      else button.dataset.testid = button.dataset.testid === 'like' ? 'unlike' : 'like';
    });
  }
  const fixtureExtractor = options.translationTimeout === undefined ? extractor : {
    ...extractor, captureTexts: (article, settings) => extractor.captureTexts(article, { ...settings, timeoutMs: options.translationTimeout })
  };
  Object.assign(dom.window, { XCopyCore: core, XCopyExtractor: fixtureExtractor, XCopyMedia: options.media ? require('../media.js') : undefined,
    chrome: { runtime: { id: 'test-extension', getManifest: () => { if (options.invalidated?.()) throw new Error('Extension context invalidated.'); return {}; }, connect: ({ name }) => { const listeners = []; const port = { name, disconnected: false, onDisconnect: { addListener(fn) { listeners.push(fn); } }, disconnect() { port.disconnected = true; listeners.forEach(fn => fn()); } }; ports.push(port); return port; }, sendMessage: async request => ({ ok: true, data: request.type === 'mergeAndStageImage' && options.stageMergedImage ? await options.stageMergedImage(request) : await options.message?.(request) }), onMessage: { addListener(listener) { runtimeListener = listener; }, removeListener() {} } } },
    XCopyClipboard: { inspectImages: options.inspectImages, upgradeGifClipboard: async data => {
      if (!await options.stillOwnsText?.(data)) return false;
      writes.push(core.buildClipboardPayload(data));
      return true;
    }, writeText: async data => { await options.beforeWrite?.(data); writes.push(core.buildClipboardPayload(data)); }, writeImage: async data => { await options.beforeWrite?.(data); writes.push({ image: data }); } } });
  dom.window.eval(fs.readFileSync(path.join(__dirname, "../action-menu.js"), "utf8"));
  dom.window.eval(fs.readFileSync(path.join(__dirname, "../content.js"), "utf8"));
  return { dom, document: dom.window.document, writes, likes, ports,
    async advance(ms) { const target = clock + ms; let next; while ((next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0])) { timers.delete(next[0]); clock = next[1].at; next[1].callback(); await tick(0); } clock = target; },
    intersect(article, visible = true) { observations.at(-1)?.callback([{ target: article, isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }]); },
    visibility(value) { hidden = value; dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange')); },
    jobUpdate(job) { runtimeListener({ type: 'xCopyJobUpdate', job }); } };
}
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const photoPost = (id, extra = '') => `<article><img src="https://pbs.twimg.com/media/P${id}.jpg">${extra}${link(id)}${bar}</article>`;
const imageResult = request => request.urls.map(url => ({ url, dataUrl: 'data:image/jpeg;base64,AAAA' }));

test('long post never reuses a timeline preview after the user expands the translation', async () => {
  const url = 'https://x.com/nagi_aiwatch/status/2134511080940408996';
  const preview = '<div data-testid="tweetText">Source…</div><button data-testid="tweet-text-show-more-link">显示更多</button>';
  const setup = fixture(`<article><section>${preview}</section><button id="toggle">显示翻译</button><a href="${url}"><time>now</time></a>${bar}</article>`);
  try {
    const section = setup.document.querySelector('section');
    const toggle = setup.document.querySelector('#toggle');
    toggle.onclick = () => {
      if (toggle.textContent === '显示原文') {
        section.innerHTML = preview;
        section.querySelector('button').onclick = () => { section.innerHTML = '<div data-testid="tweetText">Source in full</div>'; };
        toggle.textContent = '显示翻译';
      } else {
        section.innerHTML = '<div data-testid="tweetText">译文全文</div>';
        toggle.textContent = '显示原文';
      }
    };
    toggle.click();
    setup.document.querySelector('.x-copy-post-button').click();
    for (let i = 0; i < 50 && !setup.writes.length; i++) await tick(50);
    assert.equal(setup.writes[0]?.plain, `译文全文\n\nSource in full\n${url}`);
    assert.match(setup.writes[0].html, /译文全文<br><br>Source in full<br><a /);
  } finally { setup.dom.window.close(); }
});

test('long post expansion failure never copies, likes or downloads a partial GIF post', async () => {
  const calls = [];
  const setup = fixture(`<article><div data-testid="tweetText">Preview…</div><button id="more">显示更多</button>
    <video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`,
    { media: true, translationTimeout: 120, message: request => calls.push(request) });
  try {
    setup.document.querySelector('#more').onclick = function () { this.remove(); };
    setup.document.querySelector('.x-copy-gif-button').click();
    await tick(400);
    assert.match(setup.document.querySelector('.x-copy-toast-error')?.textContent, /展开帖子全文/);
    assert.equal(setup.writes.length + setup.likes.length + calls.length, 0);
  } finally { setup.dom.window.close(); }
});

test('X action row without a group role shows both copy actions', () => {
  const controls = bar.replace('role="group"', '').replaceAll(/<button.*?<\/button>/g, '<div>$&</div>');
  const setup = fixture(`<article><video></video>${link(1)}${controls}</article>`, { media: true });
  try {
    assert.ok(setup.document.querySelector('.actions > .x-copy-gif-button'));
    assert.ok(setup.document.querySelector('.actions > .x-copy-post-button'));
  } finally { setup.dom.window.close(); }
});

test('timeline with the timestamp in User-Name and no analytics link keeps both actions', async () => {
  const url = 'https://x.com/Lilliamio_/status/2132760394171326853';
  const setup = fixture(`<article data-testid="tweet">
    <div data-testid="User-Name"><a href="/Lilliamio_">Lilliamio</a><a role="link" href="${url}"><time>5小时</time></a></div>
    <div data-testid="tweetText">#art</div>
    <video poster="https://pbs.twimg.com/tweet_video_thumb/ABC.jpg"></video>${bar}
  </article>`, { media: true, message: () => [] });
  try {
    assert.ok(setup.document.querySelector('.actions .x-copy-gif-button'));
    setup.document.querySelector('.actions .x-copy-post-button').click();
    await tick(20);
    assert.equal(setup.writes[0]?.plain, url);
  } finally { setup.dom.window.close(); }
});

test('timeline actions appear when X fills in a timestamp href after mounting', async () => {
  const setup = fixture(`<article><a><time>now</time></a><video></video>${bar}</article>`, { media: true });
  try {
    assert.equal(setup.document.querySelector('.x-copy-post-button'), null);
    setup.document.querySelector('a').href = '/a/status/123';
    await tick(450);
    assert.equal(setup.document.querySelectorAll('.actions .x-copy-gif-button').length, 1);
    assert.equal(setup.document.querySelectorAll('.actions .x-copy-post-button').length, 1);
  } finally { setup.dom.window.close(); }
});

test('GIF button copies text, likes the post and downloads one slim GIF', async () => {
  const calls = [];
  const setup = fixture(`<article><div data-testid="tweetText">Original #art</div><div data-testid="tweetText">译文 #艺术</div><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, { media: true, message: request => { assert.ok(setup.writes.length > 0); calls.push(request); return [{ status: 'queued' }]; } });
  try {
    const button = setup.document.querySelector('.x-copy-gif-button');
    assert.ok(button);
    assert.ok(button.querySelector('svg'));
    assert.equal(button.querySelector('span').textContent, 'GIF');
    assert.equal(setup.document.querySelector('.actions').lastElementChild.className, 'x-copy-post-button');
    button.click(); await tick(20);
    const requests = calls.filter(request => request.type === 'downloadMedia');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].format, 'gif');
    assert.equal(requests[0].gifMode, 'slim');
    assert.equal('gifFps' in requests[0], false);
    assert.equal(requests[0].postId, '1');
    assert.equal(requests[0].media.length, 1);
    assert.equal(requests[0].media[0].type, 'video');
    assert.equal(setup.writes.length, 1); assert.equal(setup.likes.length, 1);
    assert.equal(setup.writes[0].plain, '译文\n\nOriginal\nhttps://x.com/a/status/1');
    assert.match(setup.writes[0].html, /译文<br><br>Original<br><a /);
    assert.doesNotMatch(setup.writes[0].html, /<img/);
    assert.equal(button.disabled, false);
    // Alt selects the source recipe, preserving translation and the existing like.
    button.dispatchEvent(new setup.dom.window.MouseEvent('click', { altKey: true, bubbles: true })); await tick(20);
    const repeats = calls.filter(request => request.type === 'downloadMedia');
    assert.equal(repeats.length, 2);
    assert.equal('gifFps' in repeats.at(-1), false);
    assert.equal(repeats.at(-1).gifMode, 'source');
    assert.equal(setup.writes.length, 2); assert.equal(setup.likes.length, 1);
    assert.deepEqual(setup.writes[1], setup.writes[0]);
    setup.document.querySelector('.x-copy-post-button').click(); await tick(20);
    assert.equal(calls.filter(request => request.type === 'downloadMedia').at(-1).format, undefined);
    assert.equal(setup.writes.length, 3);
    assert.equal(setup.writes[2].plain, '译文\n\nOriginal\nhttps://x.com/a/status/1');
  } finally { setup.dom.window.close(); }
});

test('GIF download automatically adds its local file reference to the original clipboard record', async () => {
  for (const clipboardChanged of [false, true]) {
    const job = { id: 'gif-auto', status: 'queued', index: 0 };
    const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
      media: true,
      stillOwnsText: async data => {
        assert.equal(data.postUrl, 'https://x.com/a/status/1');
        return !clipboardChanged;
      },
      message: request => {
        if (request.type === 'getGifClipboardFiles') return [{ ...job, fileUrl: 'file:///C:/Downloads/X/1.gif' }];
        return [job];
      }
    });
    try {
      setup.document.querySelector('.x-copy-gif-button').click(); await tick(30);
      assert.equal(setup.writes.length, 1);
      setup.jobUpdate({ ...job, status: 'complete', fileUrl: 'file:///C:/Downloads/X/1.gif' });
      await tick(30);
      assert.equal(setup.writes.length, clipboardChanged ? 1 : 2);
      const button = setup.document.querySelector('.x-copy-gif-ready');
      assert.equal(button?.textContent, clipboardChanged ? '复制 GIF' : '再次复制');
      assert.equal(button.title, clipboardChanged ? '复制图文与 GIF' : '再次复制图文与 GIF');
      assert.equal(button.getAttribute('aria-label'), button.title);
      if (clipboardChanged) { button.click(); await tick(30); }
      assert.match(setup.writes[1].html, /^<div>&nbsp;<img src="file:\/\/\/C:\/Downloads\/X\/1\.gif"/);
    } finally { setup.dom.window.close(); }
  }
});

test('ordinary copy of an X animation automatically adds the GIF to the clipboard', async () => {
  const postId = '2127304371688128816';
  const queued = { id: 'psaltix-animation', postId, format: 'gif', type: 'animated_gif', status: 'queued', index: 0 };
  const fileUrl = 'file:///C:/Downloads/X/' + postId + '_1.gif';
  const setup = fixture(`<article><div data-testid="tweetText">Animation</div><video poster="https://pbs.twimg.com/tweet_video_thumb/HXZ4G4rWAAAmSKz.jpg"></video><a href="https://x.com/Psaltix/status/${postId}"><time>now</time></a>${bar}</article>`, {
    media: true,
    stillOwnsText: async () => true,
    message: request => request.type === 'getGifClipboardFiles' ? [{ id: queued.id, index: 0, fileUrl }] : [queued]
  });
  try {
    setup.document.querySelector('.x-copy-post-button').click();
    await tick(0);
    setup.jobUpdate({ ...queued, status: 'complete', extension: 'gif', downloadId: 1, fileUrl });
    await tick(0);
    assert.match(setup.document.querySelector('.x-copy-toast').textContent, /GIF 已加入剪贴板/);
    assert.equal(setup.writes.length, 2);
    assert.equal(setup.writes[1].plain, setup.writes[0].plain);
    assert.ok(setup.writes[1].html.includes(`<img src="${fileUrl}"`));
    assert.equal(setup.likes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('GIF completion updates the clipboard while X is still hidden', async () => {
  const queued = { id: 'hidden-gif', status: 'queued', format: 'gif', index: 0 };
  const fileUrl = 'file:///C:/Downloads/X/1_1.gif';
  const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
    media: true, stillOwnsText: async () => true,
    message: request => request.type === 'getGifClipboardFiles' ? [{ id: queued.id, index: 0, fileUrl }] : [queued]
  });
  try {
    setup.document.querySelector('.x-copy-gif-button').click();
    await tick(0);
    setup.visibility(true);
    setup.document.querySelector('article').remove();
    setup.jobUpdate({ ...queued, status: 'complete', downloadId: 2, fileUrl });
    await tick(0);
    assert.equal(setup.writes.length, 2);
    setup.visibility(false);
    await tick(0);
    assert.equal(setup.writes.length, 2);
    assert.match(setup.document.querySelector('.x-copy-toast').textContent, /GIF 已加入剪贴板/);
  } finally { setup.dom.window.close(); }
});

test('Shift click on GIF starts the compact mode without changing text copy', async () => {
  const requests = [];
  const setup = fixture(`<article><div data-testid="tweetText">Original</div><div data-testid="tweetText">译文</div><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
    media: true,
    message: request => {
      if (request.type === 'downloadMedia') { requests.push(request); return [{ status: 'queued' }]; }
      return [];
    }
  });
  try {
    const button = setup.document.querySelector('.x-copy-gif-button');
    button.dispatchEvent(new setup.dom.window.MouseEvent('click', { shiftKey: true }));
    await tick(40);
    assert.equal(requests[0]?.gifMode, 'compact');
    assert.equal(setup.writes[0]?.plain, '译文\n\nOriginal\nhttps://x.com/a/status/1');
    assert.equal(setup.likes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('GIF completion preserves a newer clipboard copy until the user clicks the ready button', async () => {
  const calls = [];
  const gifJob = { id: 'gif-1', status: 'queued', index: 0, extension: 'gif' };
  const setup = fixture(`<article><div data-testid="tweetText">Original #art</div><div data-testid="tweetText">译文 #艺术</div><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article><article><div data-testid="tweetText">New clipboard text</div>${link(2)}${bar}</article>`, {
    media: true,
    message: request => {
      calls.push(request);
      if (request.type === 'downloadMedia') return [gifJob];
      if (request.type === 'getJobs') return [gifJob];
      if (request.type === 'getGifClipboardFiles') return [{ ...gifJob, fileUrl: 'file:///C:/Downloads/X/1.gif' }];
      return true;
    }
  });
  try {
    setup.document.querySelector('.x-copy-gif-button').click();
    await tick(40);
    setup.document.querySelectorAll('.x-copy-post-button')[1].click();
    await tick(30);
    setup.visibility(true); setup.visibility(false);
    setup.jobUpdate({ ...gifJob, status: 'complete', fileUrl: 'file:///C:/Downloads/X/1.gif' });
    await tick(30);
    assert.equal(setup.writes.length, 2);
    assert.match(setup.writes[1].plain, /New clipboard text/);
    const ready = setup.document.querySelector('.x-copy-gif-ready');
    assert.equal(ready?.textContent, '复制 GIF');
    ready.click(); await tick(30);
    assert.equal(setup.writes.length, 3);
    assert.match(setup.writes[2].html, /<img[^>]+file:\/\/\/C:\/Downloads\/X\/1\.gif/);
    assert.equal(setup.writes[2].plain, '译文\n\nOriginal\nhttps://x.com/a/status/1');
  } finally { setup.dom.window.close(); }
});

test('starting GIF work on a second post keeps the first post ready to copy', async () => {
  const article = id => `<article><video src="https://video.twimg.com/ext_tw_video/${id}/a.mp4"></video>${link(id)}${bar}</article>`;
  const jobs = ['1', '2'].map(id => ({ id, status: 'complete', fileUrl: `file:///C:/Downloads/X/${id}.gif` }));
  const setup = fixture(article(1) + article(2), {
    media: true, message: request => {
      if (request.type === 'downloadMedia') return jobs.filter(job => job.id === request.postId);
      if (request.type === 'getJobs') return jobs;
      return true;
    }
  });
  try {
    const [first, second] = setup.document.querySelectorAll('.x-copy-gif-button');
    first.click(); await tick(40);
    assert.equal(setup.document.querySelectorAll('.x-copy-gif-ready').length, 1);
    second.click(); await tick(40);
    assert.equal(setup.document.querySelectorAll('.x-copy-gif-ready').length, 2);
    assert.equal(setup.writes.length, 2);
  } finally { setup.dom.window.close(); }
});

test('a retried GIF leaves a newer clipboard copy alone and offers manual copy', async () => {
  const job = { id: 'retry', status: 'failed', error: 'conversion failed' };
  const fileUrl = 'file:///C:/Downloads/X/retry.gif';
  const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
    media: true,
    message: request => request.type === 'getGifClipboardFiles' ? [{ id: job.id, index: 0, fileUrl }] : [job]
  });
  try {
    setup.document.querySelector('.x-copy-gif-button').click(); await tick(40);
    assert.equal(setup.document.querySelector('.x-copy-gif-ready'), null);
    setup.jobUpdate({ ...job, generation: 1, format: 'gif', status: 'queued' });
    setup.jobUpdate({ ...job, generation: 1, format: 'gif', status: 'complete', fileUrl });
    assert.equal(setup.document.querySelector('.x-copy-gif-ready'), null);
    await tick(0);
    assert.ok(setup.document.querySelector('.x-copy-gif-ready'));
    assert.match(setup.document.querySelector('.x-copy-toast').textContent, /已保留剪贴板中的新内容/);
    assert.equal(setup.writes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('a missing downloaded GIF reports the missing file without touching text on the clipboard', async () => {
  const job = { id: 'lost', status: 'complete', fileUrl: 'file:///C:/Downloads/X/lost.gif' };
  const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
    media: true, message: request => request.type === 'getGifClipboardFiles' ? [] : [job]
  });
  try {
    setup.document.querySelector('.x-copy-gif-button').click(); await tick(40);
    setup.document.querySelector('.x-copy-gif-ready').click(); await tick(30);
    assert.equal(setup.writes.length, 1);
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent, /没有可复制的 GIF/);
  } finally { setup.dom.window.close(); }
});

test('a post with nineteen GIFs copies every local file in order when asked', async () => {
  const videos = Array.from({ length: 19 }, (unused, index) =>
    `<video src="https://video.twimg.com/ext_tw_video/${index + 1}/a.mp4"></video>`).join('');
  const jobs = Array.from({ length: 19 }, (unused, index) => ({ id: `gif-${index}`, status: 'queued', index, extension: 'gif' }));
  const setup = fixture(`<article><div data-testid="tweetText">20</div>${videos}${link(1)}${bar}</article>`, {
    media: true,
    message: request => {
      if (request.type === 'downloadMedia') return jobs;
      if (request.type === 'getJobs' || request.type === 'getGifClipboardFiles') return jobs.map(job => ({ ...job, status: 'complete', fileUrl: `file:///C:/Downloads/X/${job.index + 1}.gif` }));
      return true;
    }
  });
  try {
    setup.document.querySelector('.x-copy-gif-button').click();
    await tick(60);
    assert.equal(setup.writes.length, 1);
    setup.document.querySelector('.x-copy-gif-ready').click(); await tick(30);
    assert.equal(setup.writes.length, 2);
    assert.equal((setup.writes[1].html.match(/<img/g) || []).length, 19);
    assert.match(setup.writes[1].html, /src="file:\/\/\/C:\/Downloads\/X\/1\.gif"/);
    assert.match(setup.writes[1].html, /src="file:\/\/\/C:\/Downloads\/X\/19\.gif"/);
    assert.ok(setup.writes[1].html.indexOf('1.gif') < setup.writes[1].html.indexOf('19.gif'));
  } finally { setup.dom.window.close(); }
});

test('GIF mode also stages static photos and keeps media order with numbering', async () => {
  const calls = [];
  const gifJob = { id: 'gif-photo', status: 'queued', index: 1, extension: 'gif' };
  const setup = fixture(`<article><div data-testid="tweetText">20</div><img src="https://pbs.twimg.com/media/STILL.jpg"><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
    media: true,
    message: request => {
      calls.push(request);
      if (request.type === 'downloadMedia') return [gifJob];
      if (request.type === 'getJobs' || request.type === 'getGifClipboardFiles') return [{ ...gifJob, status: 'complete', fileUrl: 'file:///C:/Downloads/X/1_2.gif' }];
      if (request.type === 'stageClipboardImages') {
        assert.deepEqual(request.mediaIndexes, [0]);
        return { batchId: 'photo-batch', fileUrls: ['file:///C:/Downloads/X/clipboard/1_1.jpg'] };
      }
      return true;
    }
  });
  try {
    setup.document.querySelector('.x-copy-gif-button').click();
    await tick(60);
    assert.equal(setup.writes.length, 1);
    setup.document.querySelector('.x-copy-gif-ready').click(); await tick(30);
    assert.equal(setup.writes.length, 2);
    const html = setup.writes[1].html;
    assert.equal((html.match(/<img/g) || []).length, 2);
    assert.ok(html.indexOf('1_1.jpg') < html.indexOf('1_2.gif'));
    assert.doesNotMatch(html, /<br><br>/);
    assert.match(setup.document.querySelector('.x-copy-toast').textContent, /含 1 张静态图/);
    assert.ok(calls.some(request => request.type === 'confirmClipboardImages' && request.batchId === 'photo-batch'));
  } finally { setup.dom.window.close(); }
});

test('GIF copy still likes when download submission fails', async () => {
  const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
    media: true, message: () => { throw new Error('下载任务过多，请等待现有任务结束'); }
  });
  try {
    setup.document.querySelector('.x-copy-gif-button').click(); await tick(20);
    assert.equal(setup.writes.length, 1);
    assert.equal(setup.likes.length, 1);
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent, /已点赞.*下载任务过多/);
    assert.equal(setup.document.querySelector('.x-copy-gif-button').disabled, false);
  } finally { setup.dom.window.close(); }
});

test('GIF copy likes before slow media resolution and keeps downloading after switching windows', async () => {
  let resolveMedia;
  const calls = [];
  const setup = fixture(`<article><video poster="https://pbs.twimg.com/ext_tw_video_thumb/11/a.jpg"></video>${link(1)}${bar}</article>`, {
    media: true, message: request => {
      calls.push(request);
      if (request.type === 'resolveMedia') return new Promise(resolve => { resolveMedia = resolve; });
      return [{ status: 'queued' }];
    }
  });
  try {
    setup.document.querySelector('.x-copy-gif-button').click(); await tick(20);
    assert.equal(setup.writes.length, 1);
    assert.equal(setup.likes.length, 1);
    assert.match(setup.document.querySelector('.x-copy-toast').textContent, /已复制文字.*等待 GIF 加入剪贴板/);
    setup.visibility(true);
    resolveMedia([{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }]);
    await tick(20);
    assert.equal(calls.filter(request => request.type === 'downloadMedia').length, 1);
    assert.equal(setup.likes.length, 1);
    assert.equal(setup.document.querySelector('.x-copy-gif-button').disabled, false);
  } finally { setup.dom.window.close(); }
});

test('GIF button on an X animation submits an animated_gif job and likes the post', async () => {
  const calls = [];
  const setup = fixture(`<article><div data-testid="tweetText">Cat wave</div><video poster="https://pbs.twimg.com/tweet_video_thumb/ABC.jpg"></video>${link(9)}${bar}</article>`, { media: true, message: request => { calls.push(request); return [{ status: 'queued' }]; } });
  try {
    const button = setup.document.querySelector('.x-copy-gif-button');
    assert.ok(button);
    button.click(); await tick(20);
    const requests = calls.filter(request => request.type === 'downloadMedia');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].format, 'gif');
    assert.equal(requests[0].media.length, 1);
    assert.equal(requests[0].media[0].type, 'animated_gif');
    assert.equal(requests[0].media[0].url, 'https://video.twimg.com/tweet_video/ABC.mp4');
    assert.equal(setup.writes.length, 1);
    assert.equal(setup.likes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('GIF copy focus failure does not submit a download or like, with or without Alt', async () => {
  for (const altKey of [false, true]) {
    const calls = [];
    const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, { media: true, beforeWrite: async () => { throw new Error('Document is not focused'); }, message: request => { calls.push(request); return []; } });
    try {
      const button = setup.document.querySelector('.x-copy-gif-button');
      button.dispatchEvent(new setup.dom.window.MouseEvent('click', { altKey })); await tick(20);
      assert.equal(setup.writes.length, 0); assert.equal(setup.likes.length, 0); assert.equal(calls.length, 0);
      assert.equal(button.disabled, false);
      assert.match(setup.document.querySelector('.x-copy-toast-error').textContent, /回到 X/);
    } finally { setup.dom.window.close(); }
  }
});

test('GIF download stops when the extension is invalidated during clipboard writing', async () => {
  let invalidated = false; const calls = [];
  const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, { media: true, invalidated: () => invalidated, beforeWrite: async () => { invalidated = true; }, message: request => { calls.push(request); return []; } });
  try {
    setup.document.querySelector('.x-copy-gif-button').click(); await tick(20);
    assert.equal(setup.writes.length, 1); assert.equal(calls.length, 0); assert.equal(setup.likes.length, 0);
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent, /刷新/);
  } finally { setup.dom.window.close(); }
});

test('GIF copy rejects a recycled source post while translation is being captured', async () => {
  const calls = [];
  const setup = fixture(`<article><div data-testid="tweetText">Source</div><button id="translate">显示翻译</button><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, { media: true, message: request => { calls.push(request); return []; } });
  try {
    setup.document.querySelector('#translate').onclick = () => {
      setup.document.querySelector('article a').href = 'https://x.com/a/status/2';
      setup.document.querySelector('article').insertAdjacentHTML('beforeend', '<div data-testid="tweetText">译文</div>');
    };
    setup.document.querySelector('.x-copy-gif-button').click(); await tick(700);
    assert.equal(setup.writes.length, 0); assert.equal(calls.length, 0);
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent, /离开页面/);
  } finally { setup.dom.window.close(); }
});

test('GIF and copy buttons serialize clipboard writes while a GIF copy is pending', async () => {
  let finish; const calls = [];
  const setup = fixture(`<article><div data-testid="tweetText">Source</div><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, { media: true, beforeWrite: () => new Promise(resolve => { finish = resolve; }), message: request => { calls.push(request); return [{ status: 'queued' }]; } });
  try {
    setup.document.querySelector('.x-copy-gif-button').click(); await tick(0);
    setup.document.querySelector('.x-copy-post-button').click(); await tick(0);
    assert.equal(setup.writes.length, 0); assert.equal(calls.length, 0); assert.equal(setup.likes.length, 0);
    finish(); await tick(20);
    assert.equal(setup.writes.length, 1); assert.equal(calls.filter(call => call.type === 'downloadMedia').length, 1);
    assert.equal(setup.writes[0].plain, 'Source\nhttps://x.com/a/status/1');
  } finally { setup.dom.window.close(); }
});

test('GIF action resolves unloaded videos and reports failed jobs', async () => {
  const calls = [];
  const setup = fixture(`<article><video poster="https://pbs.twimg.com/ext_tw_video_thumb/11/a.jpg"></video>${link(1)}${bar}</article>`, { media: true, message: request => {
    calls.push(request);
    return request.type === 'resolveMedia' ? [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] : [{ status: 'failed', error: '无法转换' }];
  } });
  try {
    const button = setup.document.querySelector('.x-copy-gif-button'); assert.ok(button);
    button.click(); await tick(20);
    assert.deepEqual(calls.map(request => request.type), ['resolveMedia', 'downloadMedia']);
    assert.equal(calls[1].format, 'gif');
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent, /无法转换/);
    assert.equal(button.disabled, false);
  } finally { setup.dom.window.close(); }
});

test('GIF button covers videos and X animations, follows recycled articles, and excludes photos and quoted videos', async () => {
  const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>` + photoPost(2) + `<article><video poster="https://pbs.twimg.com/tweet_video_thumb/ABC.jpg"></video>${link(3)}${bar}</article>` + `<article><div data-testid="quoteTweet"><video></video></div>${link(4)}${bar}</article>`, { media: true });
  try {
    assert.equal(setup.document.querySelectorAll('.x-copy-gif-button').length, 2);
    const article = setup.document.querySelector('article');
    article.querySelector('video').remove();
    article.querySelector('a').href = 'https://x.com/a/status/5';
    await tick(650);
    assert.equal(setup.document.querySelectorAll('.x-copy-gif-button').length, 1);
    article.insertAdjacentHTML('afterbegin', '<video></video>'); await tick(650);
    assert.equal(article.querySelectorAll('.x-copy-gif-button').length, 1);
    assert.equal(article.querySelector('.actions').lastElementChild.className, 'x-copy-post-button');
  } finally { setup.dom.window.close(); }
});

test('click promotes missing originals immediately while speculative reads remain pending', async () => {
  const calls = []; let finish;
  const setup = fixture(photoPost(1), { media: true, message: request => { calls.push(request); if (request.type === 'prefetchImages') return new Promise(resolve => { finish = () => resolve(imageResult(request)); }); return request.urls ? imageResult(request) : true; } });
  try {
    const button = setup.document.querySelector('.x-copy-post-button'); button.dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
    button.click(); await tick(20);
    assert.equal(calls.filter(call => call.type === 'prepareImages').length, 1);
    assert.equal(setup.writes.length, 1); finish(); await tick(0);
  } finally { setup.dom.window.close(); }
});

test('scrolling away cancels speculation without releasing an explicit copy of the same originals', async () => {
  const calls = []; let finishAuto, finishCopy;
  const setup = fixture(photoPost(1), { media: true, observer: true, message: request => { calls.push(request); if (request.type === 'prefetchImages') return new Promise(resolve => { finishAuto = () => resolve(imageResult(request)); }); if (request.type === 'prepareImages') return new Promise(resolve => { finishCopy = () => resolve(imageResult(request)); }); return true; } });
  try {
    const article = setup.document.querySelector('article'); setup.intersect(article); await tick(550);
    article.querySelector('.x-copy-post-button').click(); await tick(0);
    setup.intersect(article, false); await tick(0);
    assert.ok(!calls.some(call => call.type === 'releaseImages' && call.keepUrls?.length === 0));
    finishCopy(); await tick(20); assert.equal(setup.writes.length, 1);
    finishAuto(); await tick(0);
  } finally { setup.dom.window.close(); }
});

test('oversized encoded originals keep only URL metadata and explicit copies preserve full bytes', async () => {
  const calls = []; const dataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(4 * 1024 * 1024);
  const copied = [];
  const setup = fixture(photoPost(1), { media: true, beforeWrite: data => copied.push(data.images[0].dataUrl), message: request => { calls.push(request); return request.urls ? request.urls.map(url => ({ url, dataUrl })) : true; } });
  try {
    const button = setup.document.querySelector('.x-copy-post-button'); button.dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
    assert.ok(calls.some(call => call.type === 'releaseImages' && call.keepUrls?.some(url => url.includes('/media/P1?'))));
    button.click(); await tick(20); button.click(); await tick(20);
    assert.equal(calls.filter(call => call.type === 'prepareImages').length, 2);
    assert.deepEqual(copied, [dataUrl, dataUrl]);
  } finally { setup.dom.window.close(); }
});

test('page byte eviction retains worker interest for two recent groups, and a third group releases the oldest', async () => {
  const calls = []; const dataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(2200000);
  const setup = fixture(photoPost(1) + photoPost(2) + photoPost(3), { media: true, message: request => { calls.push(request); return request.urls ? request.urls.map(url => ({ url, dataUrl })) : true; } });
  try {
    const buttons = setup.document.querySelectorAll('.x-copy-post-button');
    buttons[0].dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
    buttons[1].dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
    let keep = calls.filter(call => call.type === 'releaseImages').at(-1).keepUrls;
    assert.equal(keep.length, 2); assert.ok(keep.some(url => url.includes('/media/P1?')));
    buttons[2].dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
    keep = calls.filter(call => call.type === 'releaseImages').at(-1).keepUrls;
    assert.equal(keep.length, 2); assert.ok(!keep.some(url => url.includes('/media/P1?')));
  } finally { setup.dom.window.close(); }
});

test('foreground output keeps all original images when page byte eviction clears its cached subset', async () => {
  const dataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(2200000); let copied;
  const setup = fixture(photoPost(1, '<img src="https://pbs.twimg.com/media/SECOND.jpg">'), { media: true, beforeWrite: data => { copied = data.images; }, message: request => request.urls ? request.urls.slice(0, request.type === 'prefetchImages' ? 1 : undefined).map(url => ({ url, dataUrl })) : true });
  try {
    const button = setup.document.querySelector('.x-copy-post-button'); button.dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
    button.click(); await tick(20);
    assert.equal(copied.length, 2); assert.ok(copied.every(image => image?.dataUrl === dataUrl));
  } finally { setup.dom.window.close(); }
});

test('encoded original expiry proactively releases the worker and next copy fetches again', async () => {
  const calls = [];
  const setup = fixture(photoPost(1), { media: true, clock: true, message: request => { calls.push(request); return request.urls ? imageResult(request) : true; } });
  try {
    const button = setup.document.querySelector('.x-copy-post-button'); button.dispatchEvent(new setup.dom.window.Event('pointerenter')); await setup.advance(0);
    calls.length = 0;
    await setup.advance(120000);
    assert.ok(calls.some(call => call.type === 'releaseImages' && call.keepUrls?.length === 0));
    button.click(); await tick(20);
    assert.equal(calls.filter(call => call.type === 'prepareImages').length, 1);
    assert.equal(setup.writes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('a worker port disconnect reconnects on the next image request without invalidating the page', async () => {
  const calls = [];
  const setup = fixture(photoPost(1) + photoPost(2), { media: true, message: request => { calls.push(request); return request.urls ? imageResult(request) : true; } });
  try {
    const buttons = setup.document.querySelectorAll('.x-copy-post-button'); buttons[0].dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
    setup.ports[0].disconnect(); buttons[1].click(); await tick(20);
    assert.equal(setup.ports.length, 2); assert.equal(setup.ports[0].name, setup.ports[1].name);
    assert.equal(setup.writes.length, 1); assert.equal(setup.likes.length, 1);
    assert.equal(setup.document.querySelector('.x-copy-toast button'), null);
  } finally { setup.dom.window.close(); }
});

test('SPA navigation and visibility changes reject late reads and resume with a fresh owner', async () => {
  for (const event of ['navigation', 'visibility']) {
    const calls = []; let finish;
    const setup = fixture(photoPost(1), { media: true, observer: true, message: request => { calls.push(request); if (request.type === 'prefetchImages' && !finish) return new Promise(resolve => { finish = () => resolve(imageResult(request)); }); return request.urls ? imageResult(request) : true; } });
    try {
      const button = setup.document.querySelector('.x-copy-post-button'); button.dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
      const owner = calls[0].owner;
      if (event === 'navigation') setup.dom.window.history.pushState({}, '', '/new');
      else { setup.visibility(true); setup.visibility(false); }
      finish(); await tick(10);
      button.click(); await tick(20);
      const foreground = calls.find(call => call.type === 'prepareImages');
      assert.ok(foreground, event); assert.notEqual(foreground.owner, owner, event);
      assert.equal(setup.writes.length, 1); assert.equal(setup.likes.length, 1);
    } finally { setup.dom.window.close(); }
  }
});

test('automatic reads cover only the first two visible posts and release when a new visible post replaces one', async () => {
  const calls = [];
  const setup = fixture(photoPost(1) + photoPost(2) + photoPost(3), { media: true, observer: true, message: request => { calls.push(request); return request.urls ? imageResult(request) : true; } });
  try {
    const articles = [...setup.document.querySelectorAll('article')];
    articles.forEach(article => setup.intersect(article)); await tick(580);
    assert.equal(calls.filter(call => call.type === 'prefetchImages').length, 2);
    setup.intersect(articles[0], false); await tick(30);
    assert.equal(calls.filter(call => call.type === 'prefetchImages').length, 3);
    assert.ok(calls.some(call => call.type === 'releaseImages' && call.keepUrls && !call.keepUrls.some(url => url.includes('/media/P1?'))));
  } finally { setup.dom.window.close(); }
});

test('offscreen cancellation releases an in-flight automatic read and a late result is not reused', async () => {
  const calls = []; let finish;
  const setup = fixture(photoPost(1), { media: true, observer: true, message: request => {
    calls.push(request);
    if (request.type === 'prefetchImages') return new Promise(resolve => { finish = () => resolve(imageResult(request)); });
    return request.urls ? imageResult(request) : true;
  } });
  try {
    const article = setup.document.querySelector('article'); setup.intersect(article); await tick(550);
    setup.intersect(article, false); await tick(0);
    assert.ok(calls.some(call => call.type === 'releaseImages' && call.keepUrls?.length === 0));
    finish(); await tick(10);
    article.querySelector('.x-copy-post-button').click(); await tick(20);
    assert.equal(calls.filter(call => call.type === 'prepareImages').length, 1);
    assert.equal(setup.writes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('partial speculative originals combine with missing foreground originals in source order', async () => {
  const calls = []; let inspected;
  const setup = fixture(photoPost(1, '<img src="https://pbs.twimg.com/media/SECOND.jpg">'), { media: true, inspectImages: async images => { inspected = images; return images; }, message: request => {
    calls.push(request);
    if (request.type === 'prefetchImages') return imageResult(request).slice(0, 1);
    return request.urls ? imageResult(request) : true;
  } });
  try {
    const button = setup.document.querySelector('.x-copy-post-button'); button.dispatchEvent(new setup.dom.window.Event('pointerenter')); await tick(20);
    button.click(); await tick(20);
    const foreground = calls.find(call => call.type === 'prepareImages');
    assert.equal(foreground.urls.length, 1); assert.match(foreground.urls[0], /SECOND/);
    assert.equal(inspected.length, 2); assert.match(inspected[0].url, /P1/); assert.match(inspected[1].url, /SECOND/);
  } finally { setup.dom.window.close(); }
});

test('visible photos dwell before sequential prefetch and decode only on explicit copy', async () => {
  const calls = []; let decoded = 0;
  const setup = fixture(photoPost(1), { media: true, observer: true, inspectImages: async images => { decoded++; return images; }, message: request => { calls.push(request); return request.urls ? imageResult(request) : true; } });
  try {
    setup.intersect(setup.document.querySelector('article'));
    await tick(250); assert.equal(calls.length, 0);
    await tick(320);
    assert.equal(calls[0]?.type, 'prefetchImages');
    assert.match(calls[0].owner, /^[a-zA-Z0-9_-]{1,100}$/);
    assert.equal(decoded, 0); assert.equal(setup.writes.length, 0); assert.equal(setup.likes.length, 0);
    setup.document.querySelector('.x-copy-post-button').click(); await tick(20);
    assert.equal(calls.filter(call => call.type === 'prepareImages').length, 0);
    assert.equal(decoded, 1); assert.equal(setup.writes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('offscreen or hidden dwell and videos never initiate automatic image reads', async () => {
  const calls = [];
  const setup = fixture(photoPost(1) + `<article><video></video>${link(2)}${bar}</article>`, { media: true, observer: true, message: request => { calls.push(request); return []; } });
  try {
    const [photo, video] = setup.document.querySelectorAll('article');
    setup.intersect(photo); await tick(80); setup.intersect(photo, false);
    setup.intersect(video); await tick(550);
    assert.equal(calls.length, 0);
    setup.intersect(photo); setup.visibility(true); await tick(550);
    assert.equal(calls.filter(call => call.type === 'prefetchImages').length, 0);
  } finally { setup.dom.window.close(); }
});

test('pagehide drops ownership and pending image results cannot copy or like after pageshow', async () => {
  const calls = []; let finish;
  const setup = fixture(photoPost(1), { media: true, observer: true, message: request => { calls.push(request); return request.type === 'prepareImages' ? new Promise(resolve => { finish = () => resolve(imageResult(request)); }) : request.urls ? imageResult(request) : true; } });
  try {
    setup.document.querySelector('.x-copy-post-button').click(); await tick(0);
    const owner = calls[0].owner;
    setup.dom.window.dispatchEvent(new setup.dom.window.Event('pagehide'));
    setup.dom.window.dispatchEvent(new setup.dom.window.Event('pageshow'));
    finish(); await tick(20);
    assert.equal(setup.writes.length, 0); assert.equal(setup.likes.length, 0);
    assert.ok(calls.some(call => call.type === 'releaseImages' && call.owner === owner));
    assert.equal(setup.ports[0].disconnected, true);
    setup.intersect(setup.document.querySelector('article')); await tick(550);
    assert.notEqual(calls.find(call => call.type === 'prefetchImages')?.owner, owner);
  } finally { setup.dom.window.close(); }
});

test("all media types and text-only posts receive a compact button at the action bar end", async () => {
  const attachments = ['<img src="https://pbs.twimg.com/media/A">', '<video></video>', '<div data-testid="videoPlayer">GIF</div>', ''];
  const { dom, document, writes } = fixture(attachments.map((media, index) => `<article><div data-testid="tweetText">Post ${index} #art</div>${media}${link(index + 1)}${bar}</article>`).join(''));
  try {
    const articles = [...document.querySelectorAll('article')];
    assert.equal(document.querySelectorAll('.x-copy-post-button').length, 4);
    for (const [index, article] of articles.entries()) {
      const button = article.querySelector('.x-copy-post-button');
      assert.equal(button.parentElement, article.querySelector('.actions'));
      assert.equal(button.parentElement.lastElementChild, button);
      assert.ok(button.querySelector('svg'));
      assert.equal(button.textContent, '');
      button.click();
      await tick(0);
      assert.equal(writes[index].plain, `Post ${index}\nhttps://x.com/a/status/${index + 1}`);
      assert.equal(document.querySelector('.x-copy-preview'), null);
    }
  } finally { dom.window.close(); }
});

test("attachment-only posts copy the source link without demanding text or translation", async () => {
  const { dom, document, writes } = fixture(`<article><video></video>${link(9)}${bar}</article>`);
  try {
    document.querySelector('.x-copy-post-button').click();
    await tick(0);
    assert.equal(writes[0].plain, 'https://x.com/a/status/9');
  } finally { dom.window.close(); }
});

test("handles delayed action bars, ignores quote actions and maintains one final button", async () => {
  const { dom, document } = fixture(`<article><div data-testid="tweetText">Main</div><div data-testid="quoteTweet">${link(2)}${bar}</div>${link(1)}</article>`);
  try {
    assert.equal(document.querySelector('.x-copy-post-button'), null);
    const article = document.querySelector('article');
    article.insertAdjacentHTML('beforeend', bar);
    await tick(360);
    const mainBar = article.lastElementChild;
    const copy = mainBar.lastElementChild;
    assert.ok(copy.matches('.x-copy-post-button'));
    assert.equal(article.querySelector('[data-testid="quoteTweet"] .x-copy-post-button'), null);
    mainBar.insertAdjacentHTML('beforeend', '<button data-testid="bookmark">收藏</button>');
    await tick(700);
    assert.equal(mainBar.lastElementChild, copy);
    assert.equal(article.querySelectorAll('.x-copy-post-button').length, 1);
  } finally { dom.window.close(); }
});

test("quote cards copy this post's text and translation, never the quoted post", async () => {
  const { dom, document, writes } = fixture(`<article data-testid="tweet">
    <div data-testid="User-Name"><span>Clara</span><span>@Clara1587151</span></div>
    <div data-testid="tweetText" lang="hi">चूहे को हाथ का अहसास अच्छा लगता है।</div>
    <div lang="zh" dir="auto">老鼠喜欢手的触感。</div>
    <div role="link" tabindex="0">
      <div data-testid="User-Name"><span>Harum</span><span>@arr4m</span></div>
      <div data-testid="tweetText" lang="in">Lagi pengen kelapa mudaa</div>
      <div lang="zh" dir="auto">好想喝嫩椰子</div>
    </div>
    ${link(1)}${bar}
  </article>`);
  try {
    document.querySelector('.x-copy-post-button').click();
    await tick(0);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].plain, `老鼠喜欢手的触感。

चूहे को हाथ का अहसास अच्छा लगता है।
https://x.com/a/status/1`);
    assert.doesNotMatch(writes[0].plain, /kelapa|好想喝嫩椰子/);
    assert.equal(document.querySelectorAll('.x-copy-post-button').length, 1);
  } finally { dom.window.close(); }
});

test("expanded translations also have hashtags filtered and keep the requested separators", async () => {
  const { dom, document, writes } = fixture(`<article><div data-testid="tweetText">Original #art</div><div data-testid="tweetText">译文 #艺术</div>${link(1)}${bar}</article>`);
  try {
    document.querySelector('.x-copy-post-button').click();
    await tick(0);
    assert.equal(writes[0].plain, '译文\n\nOriginal\nhttps://x.com/a/status/1');
  } finally { dom.window.close(); }
});


test("likes only after clipboard success and does not undo a like on repeated copy", async () => {
  let copied = false;
  const { dom, document, likes, writes } = fixture(`<article><div data-testid="tweetText">Main</div>${link(1)}${bar}</article>`, {
    beforeWrite: async () => { copied = true; },
    likeHandler: button => { assert.equal(copied, true); button.dataset.testid = 'unlike'; }
  });
  try {
    assert.equal(likes.length, 0);
    const copy = document.querySelector('.x-copy-post-button');
    copy.click(); await tick(0);
    assert.equal(likes.length, 1);
    assert.ok(document.querySelector('[data-testid="unlike"]'));
    assert.match(document.querySelector('.x-copy-toast').textContent, /并已点赞/);
    copy.click(); await tick(0);
    assert.equal(writes.length, 2);
    assert.equal(likes.length, 1);
    assert.ok(document.querySelector('[data-testid="unlike"]'));
  } finally { dom.window.close(); }
});

test("does not click an already liked post or its quoted post", async () => {
  const likedBar = bar.replace('data-testid="like"', 'data-testid="unlike"');
  const { dom, document, likes } = fixture(`<article><div data-testid="tweetText">Main</div><div data-testid="quoteTweet">${link(2)}${bar}</div>${link(1)}${likedBar}</article>`);
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(0);
    assert.equal(likes.length, 0);
    assert.match(document.querySelector('.x-copy-toast').textContent, /该帖已点赞/);
  } finally { dom.window.close(); }
});

test("likes the copied parent post rather than a quoted or adjacent post", async () => {
  const { dom, document, likes } = fixture(`<article id="main"><div data-testid="tweetText">Main</div><div data-testid="quoteTweet">${link(2)}${bar}</div>${link(1)}${bar}</article><article id="other">${link(3)}${bar}</article>`);
  try {
    const main = document.getElementById('main');
    main.querySelector('.x-copy-post-button').click(); await tick(0);
    assert.equal(likes.length, 1);
    assert.equal(likes[0].closest('article'), main);
    assert.equal(likes[0].closest('[data-testid="quoteTweet"]'), null);
    assert.ok(document.querySelector('#other [data-testid="like"]'));
    assert.ok(main.querySelector('[data-testid="quoteTweet"] [data-testid="like"]'));
  } finally { dom.window.close(); }
});

test("clipboard failure does not trigger a like", async () => {
  const { dom, document, likes, writes } = fixture(`<article>${link(1)}${bar}</article>`, { beforeWrite: async () => { throw new Error('Clipboard denied'); } });
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(0);
    assert.equal(likes.length, 0);
    assert.equal(writes.length, 0);
    assert.match(document.querySelector('.x-copy-toast-error').textContent, /Clipboard denied/);
  } finally { dom.window.close(); }
});

test('clipboard focus failure explains how to retry and does not like or download', async () => {
  let downloads = 0;
  const { dom, document, likes, writes } = fixture(`<article><video poster="https://pbs.twimg.com/tweet_video_thumb/ABC.jpg"></video>${link(1)}${bar}</article>`, {
    media: true, beforeWrite: async () => { throw new Error("Failed to execute 'write' on 'Clipboard': Document is not focused."); },
    message: () => { downloads++; return []; }
  });
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(10);
    assert.equal(writes.length, 0); assert.equal(likes.length, 0); assert.equal(downloads, 0);
    assert.match(document.querySelector('.x-copy-toast-error').textContent, /回到 X.*空白处.*再点复制/);
    assert.doesNotMatch(document.querySelector('.x-copy-toast-error').textContent, /Document is not focused/);
  } finally { dom.window.close(); }
});

test("Shift on a text-only post copies normally without an editing dialog", async () => {
  const { dom, document, likes, writes } = fixture(`<article id="main">${link(1)}${bar}</article><article id="other">${link(2)}${bar}</article>`);
  try {
    const copy = document.querySelector('#main .x-copy-post-button');
    copy.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, shiftKey: true })); await tick(0);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(writes.length, 1);
    assert.equal(likes.length, 1);
    assert.equal(likes[0].closest('article').id, 'main');
    assert.ok(document.querySelector('#other [data-testid="like"]'));
  } finally { dom.window.close(); }
});

test("does not like a different post when X reuses the article during clipboard writing", async () => {
  let document;
  const setup = fixture(`<article>${link(1)}${bar}</article>`, {
    beforeWrite: async () => { document.querySelector('a').href = 'https://x.com/a/status/2'; }
  });
  document = setup.document;
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(0);
    assert.equal(setup.likes.length, 0);
    assert.equal(setup.writes.length, 1);
    assert.match(document.querySelector('.x-copy-toast').textContent, /未找到可用的点赞按钮/);
  } finally { setup.dom.window.close(); }
});

test("disabled like controls do not prevent text copying", async () => {
  const { dom, document, likes, writes } = fixture(`<article>${link(1)}${bar.replace('data-testid="like"', 'data-testid="like" aria-disabled="true"')}</article>`);
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(0);
    assert.equal(writes.length, 1);
    assert.equal(likes.length, 0);
    assert.match(document.querySelector('.x-copy-toast').textContent, /已复制.*未找到/);
  } finally { dom.window.close(); }
});

test("waits for delayed liked state without sending duplicate likes", async () => {
  const { dom, document, likes } = fixture(`<article>${link(1)}${bar}</article>`, {
    likeHandler: button => { setTimeout(() => { button.dataset.testid = 'unlike'; }, 60); }
  });
  try {
    const copy = document.querySelector('.x-copy-post-button');
    copy.click(); await tick(0);
    assert.equal(copy.disabled, false);
    copy.click();
    await tick(140);
    assert.equal(likes.length, 1);
    assert.equal(copy.disabled, false);
    assert.match(document.querySelector('.x-copy-toast').textContent, /并已点赞/);
  } finally { dom.window.close(); }
});

test("unconfirmed like reports the copied text accurately and makes no automatic retry", async () => {
  const { dom, document, likes, writes } = fixture(`<article>${link(1)}${bar}</article>`, { likeHandler: () => {} });
  try {
    document.querySelector('.x-copy-post-button').click();
    await tick(2150);
    assert.equal(writes.length, 1);
    assert.equal(likes.length, 1);
    assert.match(document.querySelector('.x-copy-toast').textContent, /已复制.*未能确认点赞/);
  } finally { dom.window.close(); }
});

test('Alt copies only original, translation and source without images or media downloads', async () => {
  const calls = [];
  const { dom, document, likes, writes } = fixture(`<article><div data-testid="tweetText">Source</div><div data-testid="tweetText">中文译文</div><img src="https://pbs.twimg.com/media/PHOTO?format=png&name=small"><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
    media: true, message: request => { calls.push(request); return request.urls ? imageResult(request) : true; }
  });
  try {
    document.querySelector('.x-copy-post-button').dispatchEvent(new dom.window.MouseEvent('click', { altKey: true }));
    await tick(30);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(calls.some(request => request.type === 'prepareImages'), false);
    assert.equal(calls.some(request => request.type === 'downloadMedia'), false);
    assert.equal(writes.length, 1);
    assert.doesNotMatch(writes[0].html, /<img/);
    assert.equal(writes[0].plain, '中文译文\n\nSource\nhttps://x.com/a/status/1');
    assert.match(writes[0].html, /中文译文<br><br>Source<br><a /);
    assert.equal(likes.length, 1);
  } finally { dom.window.close(); }
});

test('a twenty-photo post copies every original instead of stopping at sixteen', async () => {
  const calls = [];
  const photos = Array.from({ length: 20 }, (unused, index) =>
    `<img src="https://pbs.twimg.com/media/TWENTY${index}.jpg">`).join('');
  const setup = fixture(`<article>${photos}${link(1)}${bar}</article>`, {
    media: true, message: request => { calls.push(request); return imageResult(request); }
  });
  try {
    setup.document.querySelector('.x-copy-post-button').click();
    await tick(30);
    const reads = calls.filter(call => call.type === 'prepareImages');
    assert.equal(reads.flatMap(call => call.urls).length, 20);
    assert.equal(setup.writes.length, 1);
    assert.equal((setup.writes[0].html.match(/<img /g) || []).length, 20);
    assert.equal(setup.likes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('a twenty-photo post reads each original once in ordered pairs', async () => {
  const reads = [];
  const photos = Array.from({ length: 20 }, (unused, index) =>
    `<img src="https://pbs.twimg.com/media/BIG${index}.jpg">`).join('');
  const setup = fixture(`<article>${photos}${link(1)}${bar}</article>`, {
    media: true,
    message: request => {
      if (request.type !== 'prepareImages') return request.urls ? imageResult(request) : true;
      assert.ok(request.pair && request.urls.length === 2);
      reads.push(...request.urls);
      return imageResult(request);
    }
  });
  try {
    setup.document.querySelector('.x-copy-post-button').click();
    await tick(30);
    assert.deepEqual(reads, Array.from({ length: 20 }, (_, index) => `https://pbs.twimg.com/media/BIG${index}?format=jpg&name=orig`));
    assert.equal(setup.writes.length, 1);
    assert.equal((setup.writes[0].html.match(/<img /g) || []).length, 20);
    assert.equal(setup.likes.length, 1);
  } finally { setup.dom.window.close(); }
});

const multiPhoto = count => photoPost(1, Array.from({ length: count - 1 }, (_, i) =>
  `<img src="https://pbs.twimg.com/media/IMG${i}.jpg">`).join(''));
function point(setup, button, type, options = {}) {
  button.dispatchEvent(new setup.dom.window.MouseEvent(type, { bubbles: true, cancelable: true, ...options }));
}
async function longPress(setup, selector) {
  const button = setup.document.querySelector(selector);
  point(setup, button, 'pointerdown');
  await setup.advance(460);
  point(setup, button, 'pointerup');
  point(setup, button, 'click', { detail: 1 });
  return setup.document.querySelector('.x-copy-menu');
}

test('long press opens layout choices and release does not copy or like', async () => {
  const calls = [];
  const setup = fixture(multiPhoto(12), { media: true, clock: true, stageMergedImage: request => {
    calls.push(request);
    return {downloadId: 1, fileUrl: 'file:///C:/Downloads/X/clipboard/1.png'};
  } });
  try {
    const menu = await longPress(setup, '.x-copy-post-button');
    assert.equal(setup.writes.length + setup.likes.length + calls.length, 0);
    const choices = [...menu.querySelectorAll('.x-copy-layouts button')];
    assert.deepEqual(choices.map(button => button.textContent), ['横向合图', '竖向合图', '3 × 4', '4 × 3']);
    choices[2].click(); await tick(30);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].columns, 3);
    assert.equal(calls[0].urls.length, 12);
    assert.equal(setup.writes.length, 1);
    assert.equal(setup.likes.length, 1);
    assert.equal(menu.isConnected, false);
  } finally { setup.dom.window.close(); }
});

test('long press offers the nearest grid pair, one square or only strips', () => {
  const setup = fixture('');
  try {
    for (const [count, extra] of [[2,[]],[4,[2]],[6,[2,3]],[8,[2,4]],[9,[3]],[12,[3,4]],[15,[3,5]],[16,[4]],[17,[]],[18,[3,6]],[20,[4,5]]]) {
      const choices = setup.dom.window.XCopyActionMenu.layouts(count);
      assert.deepEqual(Array.from(choices, choice => choice[1]), [count, 1, ...extra]);
      if (extra.length === 1) assert.equal(choices[2][0], '方形合图');
    }
  } finally { setup.dom.window.close(); }
});

test('long press GIF choices match Alt and Shift without default slim download', async () => {
  for (const [index, mode] of ['source','compact'].entries()) {
    const requests = [];
    const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`, {
      media: true, clock: true, message: request => { requests.push(request); return [{status:'queued'}]; }
    });
    try {
      const menu = await longPress(setup, '.x-copy-gif-button');
      assert.equal(setup.writes.length + requests.length, 0);
      assert.match(menu.textContent, /无损 GIF.*循环节 GIF/);
      menu.querySelectorAll('button')[index].click(); await tick(30);
      assert.deepEqual(requests.filter(r => r.type === 'downloadMedia').map(r => r.gifMode), [mode]);
    } finally { setup.dom.window.close(); }
  }
});

test('only images ignores long text, translations, post URL and moving attachments', async () => {
  const calls = [];
  const setup = fixture(photoPost(1, '<video poster="https://pbs.twimg.com/tweet_video_thumb/TEST.jpg"></video><div data-testid="tweetText">Source</div><button id="more" data-testid="tweet-text-show-more-link">显示更多</button>'),
    {clock:true, media:true, message: request => { calls.push(request); return imageResult(request); }});
  try {
    let expanded = false;
    setup.document.querySelector('#more').onclick = () => { expanded = true; };
    const menu = await longPress(setup, '.x-copy-post-button');
    menu.querySelectorAll('button')[1].click(); await tick(30);
    assert.equal(expanded, false);
    assert.equal(setup.writes[0].plain, '');
    assert.match(setup.writes[0].html, /^<div><img .*<\/div>$/);
    assert.doesNotMatch(setup.writes[0].html, /Source|<a |x\.com/);
    assert.equal(calls.some(request => request.type === 'downloadMedia'), false);
    assert.equal(setup.likes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('custom GIF observes playback without downloading and hides rates above 24 fps', async () => {
  const calls = [];
  const setup = fixture(`<article><video src="https://video.twimg.com/ext_tw_video/11/a.mp4"></video>${link(1)}${bar}</article>`,
    {clock:true, media:true, message: request => { calls.push(request); return []; }});
  try {
    const video = setup.document.querySelector('video');
    Object.defineProperties(video, {videoWidth:{value:960}, videoHeight:{value:540}, duration:{value:3}});
    let next;
    video.requestVideoFrameCallback = fn => { next = fn; return 1; };
    const menu = await longPress(setup, '.x-copy-gif-button');
    const [colors, rate] = menu.querySelectorAll('select');
    assert.deepEqual(Array.from(rate.options, option => option.value), ['0']);
    for (let i = 0; i <= 4; i++) next(0, {presentedFrames:i, mediaTime:i / 24});
    assert.deepEqual(Array.from(rate.options, option => option.value), ['0','10','15']);
    assert.match(menu.textContent, /粗估.*MiB/);
    assert.equal(calls.length, 0);
    const estimate = menu.querySelector('.x-copy-estimate');
    const previous = estimate.textContent;
    colors.value = '128'; rate.value = '10';
    rate.dispatchEvent(new setup.dom.window.Event('change', { bubbles:true }));
    assert.notEqual(estimate.textContent, previous);
    menu.querySelector('.x-copy-run').click(); await tick(30);
    const request = calls.find(r => r.type === 'downloadMedia');
    assert.equal(request.gifMode, 'custom');
    assert.deepEqual({...request.settings}, {colors:128, fps:10});
  } finally { setup.dom.window.close(); }
});

test('only the copy menu assembles mixed slices, in post order, without duplicate stills', async () => {
  const calls = [];
  const setup = fixture(`<article><video poster="https://pbs.twimg.com/tweet_video_thumb/A.jpg"></video><img src="https://pbs.twimg.com/media/B.jpg"><video poster="https://pbs.twimg.com/tweet_video_thumb/C.jpg"></video>${link(1)}${bar}</article>`,
    {clock:true, media:true, stillOwnsText:async()=>true, message: request => {
      calls.push(request);
      if (request.type === 'downloadMedia') return [{id:'m',status:'complete',downloadId:2}];
      if (request.type === 'getGifClipboardFiles') return [{fileUrl:'file:///C:/Downloads/X/1.gif',index:0}];
      return [];
    }});
  try {
    const gifMenu = await longPress(setup, '.x-copy-gif-button');
    assert.doesNotMatch(gifMenu.textContent, /合并/);
    const menu = await longPress(setup, '.x-copy-post-button');
    const [layout, rate] = menu.querySelectorAll('select');
    layout.value = '1'; rate.value = '15';
    menu.querySelector('.x-copy-run').click(); await tick(50);
    const request = calls.find(r => r.type === 'downloadMedia');
    assert.equal(request.gifMode, 'mosaic');
    assert.deepEqual({...request.settings}, {colors:256, fps:15, columns:1});
    assert.deepEqual(Array.from(request.media, item => item.type), ['animated_gif','photo','animated_gif']);
    assert.equal(calls.some(r => r.type === 'stageClipboardImages'), false);
    assert.match(setup.writes.at(-1).html, /1\.gif/);
    assert.equal(setup.writes.at(-1).html.match(/<img/g).length, 1);
  } finally { setup.dom.window.close(); }
});

test('only-post menu action omits media and disables merge with fewer than two photos', async () => {
  const calls = [];
  const setup = fixture(photoPost(1,'<div data-testid="tweetText">Source</div><div data-testid="tweetText">译文</div>'),
    {clock:true, media:true, message: request => calls.push(request)});
  try {
    const menu = await longPress(setup, '.x-copy-post-button');
    assert.match(menu.querySelector('button:disabled').textContent, /合并图片/);
    menu.querySelector('button').click(); await tick(20);
    assert.equal(setup.writes[0].plain, '译文\n\nSource\nhttps://x.com/a/status/1');
    assert.doesNotMatch(setup.writes[0].html, /<img/);
    assert.equal(calls.length, 0);
  } finally { setup.dom.window.close(); }
});

test('movement cancels hold, keyboard opens the menu and Escape or outside click closes it', async () => {
  const setup = fixture(multiPhoto(4), {clock:true, media:true});
  const button = setup.document.querySelector('.x-copy-post-button');
  const key = key => button.dispatchEvent(new setup.dom.window.KeyboardEvent('keydown', {key, bubbles:true}));
  try {
    point(setup, button, 'pointerdown');
    point(setup, button, 'pointermove', {clientX:14});
    await setup.advance(500);
    assert.equal(setup.document.querySelector('.x-copy-menu'), null);
    key('ArrowDown');
    assert.match(setup.document.querySelector('.x-copy-menu').textContent, /方形合图/);
    key('Escape');
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    key('ArrowDown');
    point(setup, setup.document.body, 'pointerdown');
    assert.equal(setup.document.querySelector('.x-copy-menu'), null);
    const menu = await longPress(setup, '.x-copy-post-button');
    setup.document.querySelector('article a').href = '/a/status/999';
    menu.querySelector('button').click(); await tick(10);
    assert.equal(setup.writes.length + setup.likes.length, 0);
  } finally { setup.dom.window.close(); }
});

test('Shift copies text and translation with only the merged photo, then likes', async () => {
  const requests = [];
  const setup = fixture(photoPost(1, '<img src="https://pbs.twimg.com/media/SECOND.jpg"><div data-testid="tweetText">Source</div><div data-testid="tweetText">译文</div>'), {
    media: true,
    beforeWrite: data => {
      assert.equal(data.images[0].fileUrl, 'file:///C:/Downloads/X/clipboard/1.png');
      assert.equal(data.images.length, 1);
    },
    stageMergedImage: async request => {
      assert.equal(request.urls.length, 2);
      assert.equal(request.columns, undefined);
      assert.equal(setup.likes.length, 0);
      return { downloadId: 1, fileUrl: 'file:///C:/Downloads/X/clipboard/1.png' };
    },
    message: request => { requests.push(request); return request.urls ? imageResult(request) : true; }
  });
  try {
    setup.document.querySelector('.x-copy-post-button').dispatchEvent(new setup.dom.window.MouseEvent('click', { shiftKey: true }));
    await tick(30);
    assert.equal(setup.writes.length, 1);
    assert.equal((setup.writes[0].html.match(/<img /g) || []).length, 1);
    assert.match(setup.writes[0].html, /file:\/\/\/C:\/Downloads\/X\/clipboard\/1.png/);
    assert.equal(setup.writes[0].plain, '译文\n\nSource\nhttps://x.com/a/status/1');
    assert.equal(setup.likes.length, 1);
    assert.equal(requests.some(request => request.type === 'downloadMedia'), false);
  } finally { setup.dom.window.close(); }
});

test('Shift does not read all Base64 originals into the page before merging', async () => {
  const requests = [];
  const { dom, document, writes } = fixture(photoPost(1, '<img src="https://pbs.twimg.com/media/SECOND.jpg">'), {
    media: true,
    message: request => {
      requests.push(request);
      if (request.type === 'mergeAndStageImage') return { downloadId: 1, fileUrl: 'file:///C:/Downloads/X/clipboard/1.png' };
      return request.urls ? imageResult(request) : true;
    }
  });
  try {
    document.querySelector('.x-copy-post-button').dispatchEvent(new dom.window.MouseEvent('click', { shiftKey: true }));
    await tick(25);
    assert.equal(requests.some(request => request.type === 'prepareImages'), false);
    assert.equal(requests.find(request => request.type === 'mergeAndStageImage')?.urls.length, 2);
    assert.equal(writes.length, 1);
  } finally { dom.window.close(); }
});

test('failed merged confirmation reports clipboard success and keeps the saved file', async () => {
  const requests = [];
  const { dom, document, writes, likes } = fixture(photoPost(1, '<img src="https://pbs.twimg.com/media/SECOND.jpg">'), {
    media: true,
    stageMergedImage: async () => ({ fileUrl: 'file:///C:/Downloads/X/clipboard/1.png', downloadId: 1 }),
    message: request => {
      requests.push(request.type);
      if (request.type === 'confirmMergedCopy') throw new Error('confirmation failed');
      return request.urls ? imageResult(request) : true;
    }
  });
  try {
    const button = document.querySelector('.x-copy-post-button');
    button.dispatchEvent(new dom.window.MouseEvent('click', { shiftKey: true }));
    await tick(20);
    assert.equal(writes.length, 1);
    assert.equal(button.disabled, false);
    assert.equal(likes.length, 1);
    assert.equal(requests.includes('releaseMergedCopy'), false);
    assert.match(document.querySelector('.x-copy-toast')?.textContent || '', /已复制.*未能确认/);
  } finally { dom.window.close(); }
});

test('merged local staging failure leaves clipboard and likes untouched',async()=>{
  const setup=fixture(photoPost(1,'<img src="https://pbs.twimg.com/media/SECOND.jpg">'),{
    media:true,
    stageMergedImage:async()=>{throw new Error('合图保存失败')},message:request=>request.urls?imageResult(request):true
  });
  try{
    setup.document.querySelector('.x-copy-post-button').dispatchEvent(new setup.dom.window.MouseEvent('click',{shiftKey:true}));await tick(30);
    assert.equal(setup.writes.length,0);assert.equal(setup.likes.length,0);
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent,/保存失败/);
  }finally{setup.dom.window.close()}
});

test('Shift merge failure leaves clipboard and like untouched and button can be retried', async () => {
  const setup = fixture(photoPost(1, '<img src="https://pbs.twimg.com/media/SECOND.jpg">'), {
    media: true, stageMergedImage: async () => { throw new Error('图片无法排成矩形'); },
    message: request => request.urls ? imageResult(request) : true
  });
  try {
    const button = setup.document.querySelector('.x-copy-post-button');
    button.dispatchEvent(new setup.dom.window.MouseEvent('click', { shiftKey: true })); await tick(30);
    assert.equal(setup.writes.length, 0); assert.equal(setup.likes.length, 0);
    assert.equal(button.disabled, false);
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent, /矩形/);
  } finally { setup.dom.window.close(); }
});

test('Alt+Shift merges while omitting translation; ordinary keeps photos and Alt copies text only', async () => {
  const setup = fixture(photoPost(1, '<img src="https://pbs.twimg.com/media/SECOND.jpg"><div data-testid="tweetText">Source</div><div data-testid="tweetText">译文</div>'), {
    media: true, stageMergedImage: async () => ({ downloadId: 1, fileUrl: 'file:///C:/Downloads/X/clipboard/1.png' }),
    message: request => request.urls ? imageResult(request) : true
  });
  try {
    const button = setup.document.querySelector('.x-copy-post-button');
    for (const modifiers of [{ altKey: true, shiftKey: true }, {}, { altKey: true }]) {
      button.dispatchEvent(new setup.dom.window.MouseEvent('click', modifiers)); await tick(30);
    }
    assert.deepEqual(setup.writes.map(write => (write.html.match(/<img /g) || []).length), [1, 2, 0]);
    assert.equal(setup.writes[0].plain, 'Source\nhttps://x.com/a/status/1');
    assert.equal(setup.writes[1].plain, '译文\n\nSource\nhttps://x.com/a/status/1');
    assert.equal(setup.writes[2].plain, '译文\n\nSource\nhttps://x.com/a/status/1');
    assert.equal(setup.likes.length, 1);
  } finally { setup.dom.window.close(); }
});

test('video download starts only after clipboard success and uses source post id', async () => {
  let copied = false;
  const calls = [];
  const { dom, document, likes } = fixture(`<article><video poster="https://pbs.twimg.com/tweet_video_thumb/ABC.jpg"></video>${link(1)}${bar}</article>`, {
    media: true, beforeWrite: async () => { copied = true; }, message: request => { assert.equal(copied, true); calls.push(request); return []; }
  });
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(20);
    assert.equal(calls[0].type, 'downloadMedia');
    assert.equal(calls[0].postId, '1');
    assert.equal(calls[0].media[0].type, 'animated_gif');
    assert.equal(likes.length, 1);
  } finally { dom.window.close(); }
});

test('hiding after clipboard success preserves explicit GIF downloads while like confirmation is pending', async () => {
  const calls = [];
  const setup = fixture(`<article><img src="https://pbs.twimg.com/media/STILL.jpg"><video poster="https://pbs.twimg.com/tweet_video_thumb/ABC.jpg"></video>${link(1)}${bar}</article>`, {
    media: true, likeHandler: () => {}, message: request => { calls.push(request); return request.urls ? imageResult(request) : request.type === 'releaseImages' ? true : []; }
  });
  try {
    setup.document.querySelector('.x-copy-post-button').click(); await tick(20);
    assert.equal(setup.writes.length, 1); assert.equal(setup.likes.length, 1);
    assert.match(setup.document.querySelector('.x-copy-toast').textContent, /已复制.*可粘贴/);
    setup.visibility(true); await tick(130);
    const downloads = calls.filter(call => call.type === 'downloadMedia');
    assert.equal(downloads.length, 1); assert.equal(downloads[0].postId, '1');
    assert.equal(downloads[0].media[0].type, 'animated_gif');
    assert.equal(setup.likes.length, 1);
    assert.ok(calls.some(call => call.type === 'releaseImages' && !('keepUrls' in call)));
    assert.equal(setup.ports[0].disconnected, true);
  } finally { setup.dom.window.close(); }
});

test('original image failure reports an error without a dialog, partial copy or like', async () => {
  const { dom, document, likes, writes } = fixture(`<article><img src="https://pbs.twimg.com/media/PHOTO.jpg">${link(1)}${bar}</article>`, {
    media: true, message: async () => { throw new Error('原图请求失败'); }
  });
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(20);
    assert.equal(writes.length, 0); assert.equal(likes.length, 0);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.match(document.querySelector('.x-copy-toast-error').textContent, /原图请求失败/);
  } finally { dom.window.close(); }
});

test('hover preloads original photos once without copying or liking and click reuses them', async () => {
  const calls = [];
  const { dom, document, writes, likes } = fixture(`<article><img src="https://pbs.twimg.com/media/WARM?format=png&name=small">${link(1)}${bar}</article>`, {
    media: true, message: request => { if (request.type !== 'releaseImages') calls.push(request); return [{ dataUrl:'data:image/png;base64,AAAA', width:2048, height:1024 }]; }
  });
  try {
    const button = document.querySelector('.x-copy-post-button');
    button.dispatchEvent(new dom.window.Event('pointerenter')); await tick(20);
    assert.equal(calls.length, 1); assert.equal(writes.length, 0); assert.equal(likes.length, 0);
    button.click(); await tick(20);
    assert.equal(calls.length, 1); assert.equal(writes.length, 1); assert.equal(likes.length, 1);
  } finally { dom.window.close(); }
});

test('clipboard success releases the page lock while liked-state confirmation is pending', async () => {
  const { dom, document, writes } = fixture(`<article>${link(1)}${bar}</article><article>${link(2)}${bar}</article>`, { likeHandler: () => {} });
  try {
    const [first, second] = document.querySelectorAll('.x-copy-post-button');
    first.click(); await tick(10);
    assert.equal(writes.length, 1);
    assert.equal(first.disabled, false);
    assert.match(document.querySelector('.x-copy-toast')?.textContent || '', /已复制.*可粘贴/);
    second.click(); await tick(10);
    assert.equal(writes.length, 2);
    assert.match(writes[1].plain, /status\/2/);
  } finally { dom.window.close(); }
});

test('invalidated context offers refresh even for text-only posts without background requests', async () => {
  let invalidated = false;
  const { dom, document, writes, likes } = fixture(`<article>${link(1)}${bar}</article>`, { invalidated: () => invalidated });
  try {
    invalidated = true;
    document.querySelector('.x-copy-post-button').click(); await tick(10);
    assert.equal(writes.length, 0); assert.equal(likes.length, 0);
    assert.match(document.querySelector('.x-copy-toast').textContent, /刷新/);
    assert.equal(document.querySelector('.x-copy-toast button')?.textContent, '刷新此页');
    assert.doesNotMatch(document.querySelector('.x-copy-toast').textContent, /Extension context invalidated/);
    document.querySelector('article').insertAdjacentHTML('beforeend', '<div>new content</div>');
    await tick(350);
    assert.equal(document.querySelectorAll('.x-copy-post-button').length, 1);
  } finally { dom.window.close(); }
});

test('cached original images cannot bypass the context check after extension reload', async () => {
  let invalidated = false, requests = 0;
  const { dom, document, writes, likes } = fixture(`<article><img src="https://pbs.twimg.com/media/CACHE.jpg">${link(1)}${bar}</article>`, {
    media: true, invalidated: () => invalidated, message: request => { if (request.type !== 'releaseImages') requests++; return [{ dataUrl: 'data:image/png;base64,AAAA' }]; }
  });
  try {
    const button = document.querySelector('.x-copy-post-button');
    button.dispatchEvent(new dom.window.Event('pointerenter')); await tick(10);
    invalidated = true;
    button.click(); await tick(10);
    assert.equal(requests, 1); assert.equal(writes.length, 0); assert.equal(likes.length, 0);
    assert.equal(document.querySelector('.x-copy-toast button')?.textContent, '刷新此页');
  } finally { dom.window.close(); }
});

test('invalidation during clipboard writing prevents a subsequent like or download', async () => {
  let invalidated = false, downloads = 0;
  const { dom, document, writes, likes } = fixture(`<article><video poster="https://pbs.twimg.com/tweet_video_thumb/ABC.jpg"></video>${link(1)}${bar}</article>`, {
    media: true, invalidated: () => invalidated, beforeWrite: async () => { invalidated = true; }, message: () => { downloads++; return []; }
  });
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(10);
    assert.equal(writes.length, 1); assert.equal(likes.length, 0); assert.equal(downloads, 0);
    assert.equal(document.querySelector('.x-copy-toast button')?.textContent, '刷新此页');
  } finally { dom.window.close(); }
});

test('invalidation during original fetch does not open a dialog or trigger like', async () => {
  const { dom, document, writes, likes } = fixture(`<article><img src="https://pbs.twimg.com/media/PHOTO.jpg">${link(1)}${bar}</article>`, {
    media: true, message: async () => { throw new Error('Extension context invalidated.'); }
  });
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(20);
    assert.equal(writes.length, 0); assert.equal(likes.length, 0);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(document.querySelector('.x-copy-toast button')?.textContent, '刷新此页');
  } finally { dom.window.close(); }
});

test('translation timeout offers an explicit copy of the original and source link', async () => {
  const { dom, document, writes } = fixture(`<article><div data-testid="tweetText">Original</div><button id="translate">显示翻译</button>${link(1)}${bar}</article>`, { translationTimeout: 35 });
  let translations = 0;
  document.querySelector('#translate').onclick = () => translations++;
  try {
    document.querySelector('.x-copy-post-button').click(); await tick(160);
    assert.equal(writes.length, 0);
    const fallback = document.querySelector('.x-copy-toast button');
    assert.equal(fallback?.textContent, '复制原文和出处');
    fallback.click(); await tick(20);
    assert.equal(writes[0].plain, 'Original\nhttps://x.com/a/status/1');
    assert.equal(translations, 1);
  } finally { dom.window.close(); }
});

test('Alt bypasses translation generation including when Shift is held', async () => {
  const { dom, document, writes } = fixture(`<article><div data-testid="tweetText">Original</div><button id="translate">显示翻译</button>${link(1)}${bar}</article>`);
  let translations = 0;
  document.querySelector('#translate').onclick = () => translations++;
  try {
    document.querySelector('.x-copy-post-button').dispatchEvent(new dom.window.MouseEvent('click', { altKey: true, shiftKey: true })); await tick(10);
    assert.equal(translations, 0);
    assert.equal(writes[0].plain, 'Original\nhttps://x.com/a/status/1');
    assert.equal(document.querySelector('[role="dialog"]'), null);
  } finally { dom.window.close(); }
});



