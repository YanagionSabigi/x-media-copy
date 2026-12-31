const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const core = require("../core.js");
const extractor = require("../extractor.js");
const mediaApi = require("../media.js");

const PHOTO = (key, size = "small") => `https://pbs.twimg.com/media/${key}?format=jpg&name=${size}`;
const ORIG = key => `https://pbs.twimg.com/media/${key}?format=jpg&name=orig`;

// A profile media grid cell links to one photo of one post.
const tile = (id, key, index = 1, user = "rabiadraw") =>
  `<a href="https://x.com/${user}/status/${id}/photo/${index}"><img src="${PHOTO(key)}"></a>`;
const header = (bio = "我画当下喜欢的任何东西。不用AI。", marker = true) => `
  <div data-testid="UserName"><span><span>rabi 🌸</span></span><span>@rabiadraw</span></div>
  ${marker ? `<div data-testid="UserDescription" dir="auto">${bio}</div><div class="translate"><span>翻译自 英语</span><button id="show-original">显示原文</button></div>`
    : `<div data-testid="UserDescription" dir="auto">${bio}</div>`}`;

function profileFixture(options = {}) {
  const dom = new JSDOM(options.html, { url: options.url || "https://x.com/rabiadraw/media", runScripts: "outside-only" });
  const writes = [], calls = [];
  dom.window.document.hasFocus = () => true;
  Object.defineProperty(dom.window.document, 'hidden', { value:false });
  const index = new Map();
  for (const record of options.records || []) index.set(String(record.postId), record.media);
  const showOriginal = dom.window.document.querySelector("#show-original");
  if (showOriginal) showOriginal.addEventListener("click", () => {
    const bio = dom.window.document.querySelector('[data-testid="UserDescription"]');
    const translated = showOriginal.textContent === "显示原文";
    bio.textContent = translated ? "I draw whatever I like at the moment. NO A*I." : "我画当下喜欢的任何东西。不用AI。";
    showOriginal.textContent = translated ? "显示翻译" : "显示原文";
  });
  if (options.rects) for (const node of dom.window.document.querySelectorAll('a[href*="/status/"]')) {
    if (options.rects(node)) node.getBoundingClientRect = () => {
      const rect = options.rects(node);
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        right: rect.left + rect.width, bottom: rect.top + rect.height, x: rect.left, y: rect.top };
    };
  }
  Object.assign(dom.window, {
    XCopyCore: core,
    XCopyExtractor: extractor,
    XCopyMedia: mediaApi,
    XCopyMediaIndex: index,
    XCopyImageMerge: options.merge,
    XCopyClipboard: {
      inspectImages: options.inspectImages || (async images=>images),
      writeProfile: async data => { await options.beforeWrite?.(data); writes.push(core.buildProfilePayload(data)); },
      writeText: async data => { writes.push(core.buildClipboardPayload(data)); }
    },
    chrome: {
      runtime: {
        id: "test-extension",
        getManifest: () => ({}),
        sendMessage: async request => {
          calls.push(request);
          const data = await options.message?.(request);
          return { ok: true, data: data === undefined ? [] : data };
        }
      }
    }
  });
  dom.window.eval(fs.readFileSync(path.join(__dirname, "../action-menu.js"), "utf8"));
  dom.window.eval(fs.readFileSync(path.join(__dirname, "../profile.js"), "utf8"));
  const document = dom.window.document;
  return {
    dom, document, writes, index,
    calls,
    toolbar: () => document.querySelector(".x-copy-toolbar"),
    toggle: () => document.querySelector(".x-copy-select-toggle"),
    copyButton: () => document.querySelector(".x-copy-copy-selected"),
    count: () => document.querySelector(".x-copy-toolbar-count")?.textContent || "",
    tiles: () => [...document.querySelectorAll('a[href*="/status/"]')],
    imageCalls: () => calls.filter(call => call.type === "prepareImages")
  };
}
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (condition, timeout = 8000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (condition()) return true; await tick(50); }
  return false;
};

const originalBatch = request => request.type === 'prepareImages' ? request.urls.map(url =>
  ({url, size:15, dataUrl:'data:image/' + (url.includes('format=png') ? 'png' : 'jpeg') + ';base64,AAAA'})) : [];
function openChoices(setup) {
  setup.copyButton().dispatchEvent(new setup.dom.window.KeyboardEvent('keydown', {key:'ArrowDown', bubbles:true}));
  return setup.document.querySelector('.x-copy-menu');
}
function choice(menu, name) {
  return [...menu.querySelectorAll('button')].find(button => button.textContent.includes(name));
}
const animated = '<a href="/rabiadraw/status/12/video/1"><img src="https://pbs.twimg.com/tweet_video_thumb/ABC.jpg?name=small"></a>';

test('late PNG metadata replaces a grid JPG of the same count and rejects thumbnail dimensions', async () => {
  const setup = profileFixture({html:header('',false)+tile(11,'A'),message:originalBatch,
    inspectImages:async images=>images.map(image=>({...image,width:320,height:180}))});
  try {
    setup.toggle().click();setup.tiles()[0].click();
    setup.index.set('11',[{type:'photo',url:'https://pbs.twimg.com/media/A.png',width:1920,height:1080}]);
    setup.copyButton().click();
    await until(()=>setup.writes.length || setup.document.querySelector('.x-copy-toast-error'),1500);
    assert.equal(setup.imageCalls()[0].urls[0], 'https://pbs.twimg.com/media/A?format=png&name=orig');
    assert.equal(setup.writes.length,0);
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent,/320.*180.*1920.*1080/);
  } finally {setup.dom.window.close();}
});

test('profile images-only menu skips the bio and only searches for joins inside a post', async () => {
  const groups=[];
  const setup = profileFixture({html:tile(11,'A')+tile(11,'B',2)+tile(13,'C'),message:originalBatch,
    merge:{mergeDetected:async images=>{groups.push(images.length);return [images[0]];}}});
  try {
    setup.toggle().click();setup.tiles()[0].click();setup.tiles()[2].click();
    const menu=openChoices(setup);
    assert.ok(menu);
    menu.querySelector('[role=menuitemcheckbox]').click();
    choice(menu,'仅复制图片').click();
    await until(()=>setup.writes.length,1000);
    assert.deepEqual(groups,[2]);
    assert.equal(setup.writes[0].plain,'');
    assert.doesNotMatch(setup.writes[0].html,/<a |rabiadraw/);
    assert.equal(setup.writes[0].html.match(/<img/g).length,2);
  } finally {setup.dom.window.close();}
});

test('profile GIF thumbnail becomes a source GIF between originals without copying the poster', async () => {
  const setup=profileFixture({html:tile(11,'A')+animated+tile(13,'B'),message:request=>{
    if(request.type==='downloadMedia')return [{id:'job',status:'queued'}];
    if(request.type==='getJobs')return [{id:'job',status:'complete'}];
    if(request.type==='getGifClipboardFiles')return [{id:'job',fileUrl:'file:///C:/Downloads/X/12_1.gif'}];
    return originalBatch(request);
  }});
  try {
    setup.toggle().click();setup.tiles().forEach(tile=>tile.click());
    assert.match(setup.count(),/3 .*3 帖/);
    choice(openChoices(setup),'仅复制图片').click();
    await until(()=>setup.writes.length,1500);
    const job=setup.calls.find(c=>c.type==='downloadMedia');
    assert.equal(job.gifMode,'source');
    assert.equal(job.media[0].url,'https://video.twimg.com/tweet_video/ABC.mp4');
    assert.equal(setup.imageCalls()[0].urls.length,2);
    assert.match(setup.writes[0].html,/data:image.*12_1\.gif.*data:image/);
  } finally {setup.dom.window.close();}
});

test('download and copy preserves 19 full-resolution photos and an interleaved GIF in one clipboard write', async () => {
  const keys = Array.from({length:19},(_,i)=>String(i+100));
  const setup=profileFixture({html:keys.map((key,i)=>tile(key,'IMG'+key)+(i===6?animated:'')).join(''),
    message:request=>{
      if(request.type==='downloadMedia')return [{id:'g',status:'queued'}];
      if(request.type==='getJobs')return [{id:'g',status:'complete'}];
      if(request.type==='getGifClipboardFiles')return [{id:'g',fileUrl:'file:///C:/Downloads/X/12_1.gif'}];
      if(request.type==='saveProfileOriginal')return {fileUrl:'file:///C:/Downloads/X/'+request.postId+'_1.jpg'};
      if(request.type==='prepareImages')return request.urls.map(url=>({url,size:10,dataUrl:'data:image/jpeg;base64,'+url.match(/media\/(\w+)/)[1]}));
    }});
  try {
    setup.toggle().click();setup.tiles().forEach(node=>node.click());
    assert.match(setup.count(),/20 张图.*1 GIF/);
    choice(openChoices(setup),'下载并复制图片').click();
    await until(()=>setup.writes.length,1500);
    assert.equal(setup.calls.filter(call=>call.type==='saveProfileOriginal').length,19);
    assert.equal(setup.writes.length,1);
    assert.equal(setup.writes[0].plain,'');
    assert.match(setup.writes[0].html,/IMG106.*12_1\.gif.*IMG107/);
    assert.equal(setup.writes[0].html.match(/<img/g).length,20);
    choice(openChoices(setup),'下载并复制 GIF').click();
    await until(()=>setup.writes.length===2,1000);
    assert.equal(setup.calls.filter(call=>call.type==='downloadMedia').length,1);
    assert.equal(setup.writes[1].html.match(/<img/g).length,1);
    assert.match(setup.writes[1].html,/12_1\.gif/);
  } finally {setup.dom.window.close();}
});

test('a focus change during download permits one-click copy without a second download',async()=>{
  const setup=profileFixture({html:tile(15,'C'),message:request=>{
    if(request.type==='saveProfileOriginal')return {fileUrl:'file:///C:/Downloads/X/15_1.jpg'};
    return originalBatch(request);
  }});
  try {
    setup.toggle().click();setup.tiles()[0].click();
    setup.document.hasFocus=()=>false;
    choice(openChoices(setup),'下载并复制图片').click();
    await until(()=>setup.copyButton().textContent.includes('准备'),1000);
    assert.equal(setup.writes.length,0);
    setup.document.hasFocus=()=>true;
    setup.copyButton().click();
    await until(()=>setup.writes.length,1000);
    assert.equal(setup.writes[0].plain,'');
    assert.equal(setup.calls.filter(c=>c.type==='saveProfileOriginal').length,1);
    assert.equal(setup.imageCalls().length,1);
  } finally {setup.dom.window.close();}
});

test('profile GIF conversion failure leaves the clipboard untouched', async () => {
  const setup=profileFixture({html:animated,message:request=>{
    if(request.type==='downloadMedia')return [{id:'g',status:'queued'}];
    if(request.type==='getJobs')return [{id:'g',status:'failed',error:'GIF 超限'}];
  }});
  try {
    setup.toggle().click();setup.tiles()[0].click();
    choice(openChoices(setup),'下载并复制 GIF').click();
    await until(()=>setup.document.querySelector('.x-copy-toast-error'),1000);
    assert.equal(setup.writes.length,0);
    assert.match(setup.document.querySelector('.x-copy-toast-error').textContent,/GIF 超限/);
  } finally {setup.dom.window.close();}
});

test("toolbar appears only on the media tab and toggles selection mode", async () => {
  const setup = profileFixture({ html: header() + tile(101, "A") });
  try {
    assert.ok(setup.toolbar(), "toolbar should render on /<user>/media");
    assert.equal(setup.toggle().textContent, "多选");
    assert.equal(setup.copyButton().hidden, true);
    setup.toggle().click(); await tick(0);
    assert.equal(setup.toggle().textContent, "退出多选");
    assert.equal(setup.copyButton().hidden, false);
    assert.equal(setup.copyButton().disabled, true);
    assert.match(setup.count(), /已选 0 张图 \/ 0 帖/);
  } finally { setup.dom.window.close(); }

  const profile = profileFixture({ html: header() + tile(101, "A"), url: "https://x.com/rabiadraw" });
  try { assert.equal(profile.toolbar(), null, "no toolbar outside the media tab"); } finally { profile.dom.window.close(); }
});

test("the toolbar is centred from the viewport width instead of a percentage", async () => {
  const setup = profileFixture({ html: header() + tile(101, "A") });
  try {
    const toolbar = setup.toolbar();
    const win = setup.dom.window;
    toolbar.getBoundingClientRect = () => ({width:79.5,height:44});
    win.dispatchEvent(new win.Event('resize'));
    assert.equal(parseFloat(toolbar.style.left) + 79.5 / 2, win.innerWidth / 2);
    const viewport = Object.assign(new win.EventTarget(), {width:360,offsetLeft:50,height:450,offsetTop:100});
    Object.defineProperty(win,'visualViewport',{value:viewport});
    win.dispatchEvent(new win.Event('resize'));
    assert.equal(parseFloat(toolbar.style.left) + 79.5 / 2, 230);
    win.history.pushState({}, '', '/home');
    assert.equal(setup.document.documentElement.style.getPropertyValue('--x-copy-toast-bottom'),'');
  } finally { setup.dom.window.close(); }
});

test("selecting a tile selects every photo of its post", async () => {
  const setup = profileFixture({
    html: header() + tile(101, "A") + tile(102, "B"),
    records: [
      { postId: 101, media: ["A", "A2", "A3", "A4"].map(key => ({ type: "photo", url: ORIG(key) })) },
      { postId: 102, media: [{ type: "photo", url: ORIG("B") }] }
    ]
  });
  try {
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    assert.match(setup.count(), /已选 4 张图 \/ 1 帖/, "a four-photo post contributes four images");
    assert.equal(setup.document.querySelectorAll(".x-copy-tile-box").length, 1, "the overlay marks the selected tile");
    assert.equal(setup.tiles()[0].children.length, 1, "nothing is injected into X's grid cell");
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    assert.match(setup.count(), /已选 0 张图 \/ 0 帖/);
    assert.equal(setup.document.querySelectorAll(".x-copy-tile-box").length, 0);
  } finally { setup.dom.window.close(); }
});

test("rejects a post that would exceed the 20-image limit", async () => {
  const records = [];
  for (let id = 100; id < 106; id++) records.push({ postId: id, media: ["A", "B", "C"].map(key => ({ type: "photo", url: ORIG(`${id}${key}`) })) });
  records.push({ postId: 200, media: ["X", "Y", "Z", "W", "V"].map(key => ({ type: "photo", url: ORIG(`200${key}`) })) });
  const setup = profileFixture({
    html: header() + records.slice(0, 6).map((record, index) => tile(record.postId, `${record.postId}A`, index + 1)).join("") + tile(200, "200X"),
    records
  });
  try {
    setup.toggle().click(); await tick(0);
    const click = node => node.dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    for (const node of setup.tiles().slice(0, 6)) { click(node); await tick(0); }
    assert.match(setup.count(), /已选 18 张图 \/ 6 帖/);
    assert.equal(setup.document.querySelectorAll(".x-copy-tile-box").length, 6);
    click(setup.tiles()[6]); await tick(0);
    assert.match(setup.count(), /已选 18 张图 \/ 6 帖/, "the post that would exceed 20 images is not added");
    assert.equal(setup.document.querySelectorAll(".x-copy-tile-box").length, 6, "the rejected post adds no overlay");
    assert.match(setup.document.querySelector(".x-copy-toast-error").textContent, /20 张/);
  } finally { setup.dom.window.close(); }
});

test("copy writes the author block and the selected originals in order", async () => {
  const setup = profileFixture({
    html: header() + tile(101, "A") + tile(102, "B") + tile(102, "C", 2) + tile(102, "D", 3),
    records: [
      { postId: 101, media: [{ type: "photo", url: ORIG("A") }, { type: "photo", url: ORIG("A2") }] },
      { postId: 102, media: ["B", "C", "D"].map(key => ({ type: "photo", url: ORIG(key) })) }
    ],
    message: request => request.urls.map(url => ({ url, dataUrl: `data:image/jpeg;base64,${url.match(/media\/(\w+)/)[1]}`, size: 10 }))
  });
  try {
    setup.toggle().click(); await tick(0);
    const click = node => node.dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    click(setup.tiles()[0]); await tick(0);
    click(setup.tiles()[1]); await tick(0);
    assert.match(setup.count(), /已选 5 张图 \/ 2 帖/);
    setup.copyButton().click();
    await until(() => setup.writes.length || setup.document.querySelector(".x-copy-toast-error"));
    assert.equal(setup.writes.length, 1);
    assert.equal(setup.writes[0].plain, "rabi 🌸\n@rabiadraw\n\n我画当下喜欢的任何东西。不用AI。\n\nI draw whatever I like at the moment. NO A*I.\n\nhttps://x.com/rabiadraw");
    assert.equal((setup.writes[0].html.match(/<img/g) || []).length, 5);
    assert.ok(setup.writes[0].html.indexOf("A2") < setup.writes[0].html.indexOf("B"), "images keep selection order");
    assert.match(setup.writes[0].html, /https:\/\/x\.com\/rabiadraw/);
    assert.equal(setup.document.querySelector('[data-testid="UserDescription"]').textContent, "我画当下喜欢的任何东西。不用AI。", "translation is restored after reading");
    assert.match(setup.document.querySelector(".x-copy-toast").textContent, /已复制/);
  } finally { setup.dom.window.close(); }
});

test("a four-photo post split into four grid cells is selected as one post with four images", async () => {
  const setup = profileFixture({
    html: header() + ["A", "B", "C", "D"].map((key, index) => tile(701, key, index + 1)).join(""),
    message: request => request.urls.map(url => ({ url, dataUrl: "data:image/jpeg;base64,AAAA", size: 10 }))
  });
  try {
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    assert.match(setup.count(), /已选 4 张图 \/ 1 帖/, "the grid fallback finds every photo of the post");
    assert.equal(setup.document.querySelectorAll(".x-copy-tile-box").length, 4, "every cell of the post is marked");
    setup.copyButton().click();
    await until(() => setup.writes.length || setup.document.querySelector(".x-copy-toast-error"));
    assert.equal(setup.writes.length, 1);
    assert.equal((setup.writes[0].html.match(/<img/g) || []).length, 4);
  } finally { setup.dom.window.close(); }
});

test("copy reads all twenty selected images in bounded pairs", async () => {
  const records = [];
  for (let id = 0; id < 20; id++) records.push({ postId: 300 + id, media: [{ type: "photo", url: ORIG(`K${id}`) }] });
  const setup = profileFixture({
    html: header() + records.map((record, index) => tile(record.postId, `K${index}`, 1)).join(""),
    records,
    message: request => request.urls.map(url => ({ url, dataUrl: "data:image/jpeg;base64,AAAA", size: 10 }))
  });
  try {
    setup.toggle().click(); await tick(0);
    const click = node => node.dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    for (const node of setup.tiles()) { click(node); await tick(0); }
    assert.match(setup.count(), /已选 20 张图 \/ 20 帖/);
    setup.copyButton().click();
    await until(() => setup.writes.length || setup.document.querySelector(".x-copy-toast-error"));
    const batches = setup.imageCalls();
    assert.equal(batches.length, 10);
    assert.ok(batches.every(batch => batch.pair && batch.urls.length === 2));
    assert.equal(batches.flatMap(call => call.urls).length, 20);
    assert.equal(setup.writes.length, 1);
    assert.equal((setup.writes[0].html.match(/<img/g) || []).length, 20);
  } finally { setup.dom.window.close(); }
});

test("keeps the original order across large photo pairs", async () => {
  const keys = Array.from({ length: 20 }, (unused, index) => `S${index}`);
  const setup = profileFixture({
    html: header() + tile(401, "S0"),
    records: [{ postId: 401, media: keys.map(key => ({ type: "photo", url: ORIG(key) })) }],
    message: request => {
      assert.ok(request.pair && request.urls.length <= 2);
      return request.urls.map(url => ({ url, dataUrl: "data:image/jpeg;base64,AAAA", size: 10 }));
    }
  });
  try {
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    assert.match(setup.count(), /已选 20 张图 \/ 1 帖/);
    setup.copyButton().click();
    await until(() => setup.writes.length || setup.document.querySelector(".x-copy-toast-error"));
    assert.equal(setup.writes.length, 1);
    assert.equal((setup.writes[0].html.match(/<img/g) || []).length, 20);
    assert.deepEqual(setup.imageCalls().flatMap(call => call.urls), keys.map(ORIG));
  } finally { setup.dom.window.close(); }
});

test("selection mode intercepts tile clicks instead of opening the photo", async () => {
  const setup = profileFixture({ html: header() + tile(101, "A") });
  try {
    let navigations = 0;
    setup.tiles()[0].addEventListener("click", () => navigations++);
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    assert.equal(navigations, 0, "the tile link must not run while selecting");
    assert.match(setup.count(), /已选 1 张图/);
  } finally { setup.dom.window.close(); }
});

test("stops before writing when the selected originals exceed the total budget", async () => {
  const setup = profileFixture({
    html: header() + tile(501, "T1") + tile(502, "T2"),
    records: [501, 502].map(id => ({ postId: id, media: [{ type: "photo", url: ORIG(`T${id}`) }] })),
    message: request => request.urls.map(url => ({ url, dataUrl: "data:image/jpeg;base64,AAAA", size: 50 * 1024 * 1024 }))
  });
  try {
    setup.toggle().click(); await tick(0);
    const click = node => node.dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    click(setup.tiles()[0]); await tick(0);
    click(setup.tiles()[1]); await tick(0);
    setup.copyButton().click();
    await until(() => setup.document.querySelector(".x-copy-toast-error"));
    assert.equal(setup.writes.length, 0, "a batch over the budget must not be written");
    assert.match(setup.document.querySelector(".x-copy-toast-error").textContent, /80 MiB/);
    assert.equal(setup.copyButton().disabled, false, "the copy button recovers");
  } finally { setup.dom.window.close(); }
});

test("switching to another author's media tab clears the selection", async () => {
  const setup = profileFixture({ html: header() + tile(101, "A") });
  try {
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    assert.match(setup.count(), /已选 1 张图/);
    setup.dom.window.history.pushState({}, "", "/someoneelse/media");
    setup.dom.window.dispatchEvent(new setup.dom.window.Event("popstate"));
    await tick(0);
    assert.match(setup.count(), /已选 0 张图 \/ 0 帖/);
    assert.equal(setup.toggle().textContent, "多选");
    assert.equal(setup.document.querySelector(".x-copy-layer"), null, "the selection layer is removed");
  } finally { setup.dom.window.close(); }
});

test("the selection overlay follows the tile and its scroll position", async () => {
  let rect = { left: 10, top: 20, width: 120, height: 90 };
  const setup = profileFixture({ html: header() + tile(101, "A"), rects: () => rect });
  try {
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    const box = () => setup.document.querySelector(".x-copy-tile-box");
    assert.equal(box().style.left, "10px");
    assert.equal(box().style.width, "120px");
    rect = { left: 30, top: 40, width: 120, height: 90 };
    setup.dom.window.dispatchEvent(new setup.dom.window.Event("scroll"));
    await tick(40);
    assert.equal(box().style.left, "30px", "the overlay re-reads the tile rect after scrolling");
    assert.equal(box().style.top, "40px");
  } finally { setup.dom.window.close(); }
});

test("the selection follows the clicked image when the grid link is stale", async () => {
  // X recycles grid cells while scrolling; the visible image can belong to a
  // newer post than the link that is still attached to the cell.
  const setup = profileFixture({
    html: header() + '<a href="https://x.com/rabiadraw/status/101/photo/1"><img src="https://pbs.twimg.com/media/BBBB?format=jpg&name=small"></a>',
    records: [
      { postId: 101, media: [{ type: "photo", url: ORIG("AAAA") }] },
      { postId: 202, media: ["BBBB", "CCCC", "DDDD"].map(key => ({ type: "photo", url: ORIG(key) })) }
    ]
  });
  try {
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    assert.match(setup.count(), /已选 3 张图 \/ 1 帖/, "the selected post comes from the clicked photo, not the stale link");
  } finally { setup.dom.window.close(); }
});

test("leaving selection mode during a copy keeps the snapshotted images", async () => {
  const setup = profileFixture({
    html: header() + tile(101, "A") + tile(102, "B") + tile(102, "C", 2),
    records: [
      { postId: 101, media: [{ type: "photo", url: ORIG("A") }] },
      { postId: 102, media: ["B", "C"].map(key => ({ type: "photo", url: ORIG(key) })) }
    ],
    message: request => request.urls.map(url => ({ url, dataUrl: "data:image/jpeg;base64,AAAA", size: 10 }))
  });
  try {
    setup.toggle().click(); await tick(0);
    const click = node => node.dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    click(setup.tiles()[0]); await tick(0);
    click(setup.tiles()[1]); await tick(0);
    setup.copyButton().click();
    setup.toggle().click();
    await until(() => setup.writes.length);
    assert.equal(setup.writes.length, 1);
    assert.equal((setup.writes[0].html.match(/<img/g) || []).length, 3, "the copy list is snapshotted before the awaited reads");
  } finally { setup.dom.window.close(); }
});

test("clicking a video tile while selecting does not navigate or clear the selection", async () => {
  const video = '<a href="https://x.com/rabiadraw/status/102/video/1"><img src="https://pbs.twimg.com/ext_tw_video_thumb/9/pu/img/x.jpg"></a>';
  const setup = profileFixture({ html: header() + tile(101, "A") + video });
  try {
    let navigations = 0;
    setup.document.querySelector('a[href*="/video/1"]').addEventListener("click", () => navigations++);
    setup.toggle().click(); await tick(0);
    const click = node => node.dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    click(setup.tiles()[0]); await tick(0);
    click(setup.document.querySelector('a[href*="/video/1"]')); await tick(0);
    assert.equal(navigations, 0);
    assert.match(setup.document.querySelector(".x-copy-toast-error").textContent, /没有可复制的静态图片/);
    assert.match(setup.count(), /已选 1 张图/, "the existing selection survives");
  } finally { setup.dom.window.close(); }
});

test("the profile link comes before the images in the copied HTML", async () => {
  const setup = profileFixture({
    html: header() + tile(101, "A"),
    records: [{ postId: 101, media: [{ type: "photo", url: ORIG("A") }] }],
    message: request => request.urls.map(url => ({ url, dataUrl: "data:image/jpeg;base64,AAAA", size: 10 }))
  });
  try {
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    setup.copyButton().click();
    await until(() => setup.writes.length || setup.document.querySelector(".x-copy-toast-error"));
    const html = setup.writes[0].html;
    assert.ok(html.indexOf('href="https://x.com/rabiadraw"') < html.indexOf("<img"), "link first, then the images");
  } finally { setup.dom.window.close(); }
});

test("leaving the media tab removes the toolbar and clears the selection", async () => {
  const setup = profileFixture({ html: header() + tile(101, "A") });
  try {
    setup.toggle().click(); await tick(0);
    setup.tiles()[0].dispatchEvent(new setup.dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await tick(0);
    assert.match(setup.count(), /已选 1 张图/);
    setup.dom.window.history.pushState({}, "", "/rabiadraw");
    setup.dom.window.dispatchEvent(new setup.dom.window.Event("popstate"));
    await tick(0);
    assert.equal(setup.toolbar(), null);
    setup.dom.window.history.pushState({}, "", "/rabiadraw/media");
    setup.dom.window.dispatchEvent(new setup.dom.window.Event("popstate"));
    await tick(0);
    assert.ok(setup.toolbar());
    assert.match(setup.count(), /已选 0 张图/);
  } finally { setup.dom.window.close(); }
});
