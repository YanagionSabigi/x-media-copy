const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test('only images writes no plain text, with native PNG for a single original', async () => {
  let written;
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const sandbox = vm.createContext({Blob, fetch, ClipboardItem, XCopyCore:require('../core.js'), navigator:{clipboard:{write:async items=>written=items}}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../clipboard.js'),'utf8'),sandbox);
  const image = {dataUrl:'data:image/png;base64,iVBORw0KGgo='};
  await sandbox.XCopyClipboard.writeText({imagesOnly:true, images:[image]});
  assert.deepEqual(Object.keys(written[0].formats), ['text/html','image/png']);
  await sandbox.XCopyClipboard.writeText({imagesOnly:true, images:[image,image]});
  assert.deepEqual(Object.keys(written[0].formats), ['text/html']);
  assert.equal((await written[0].formats['text/html'].text()).match(/<img /g).length, 2);
});

test('local-file merged copy writes mixed HTML and text without a competing native image',async()=>{
  let written;class ClipboardItem {constructor(formats){this.formats=formats;}}
  const image={dataUrl:'data:image/png;base64,AAAA'};
  const sandbox=vm.createContext({Blob,ClipboardItem,XCopyCore:require('../core.js'),navigator:{clipboard:{write:async items=>written=items}}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../clipboard.js'),'utf8'),sandbox);
  await sandbox.XCopyClipboard.writeText({original:'Text',postUrl:'https://x.com/a/status/1',images:[image],mergedImage:image,mergedImageFileUrl:'file:///C:/Downloads/X/clipboard/1.png'});
  assert.deepEqual(Object.keys(written[0].formats),['text/plain','text/html']);
  const html=await written[0].formats['text/html'].text();
  assert.match(html,/file:\/\/\/C:\/Downloads\/X\/clipboard\/1.png/);assert.doesNotMatch(html,/base64/);
  assert.equal(await written[0].formats['text/plain'].text(),'Text\nhttps://x.com/a/status/1');
});

test("writes just one text record with filtered source, translation and clean link", async () => {
  const writes = [];
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const sandbox = vm.createContext({ Blob, ClipboardItem, XCopyCore: require("../core.js"), navigator: { clipboard: { write: async items => writes.push(items) } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../clipboard.js"), "utf8"), sandbox);
  await sandbox.XCopyClipboard.writeText({ original: "Original #art", translation: "译文 #艺术", postUrl: "https://x.com/a/status/123?s=20" });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 1);
  const formats = writes[0][0].formats;
  assert.deepEqual(Object.keys(formats), ["text/plain", "text/html"]);
  assert.equal(await formats["text/plain"].text(), "译文\n\nOriginal\nhttps://x.com/a/status/123");
  assert.doesNotMatch(await formats["text/html"].text(), /<img|<strong>|#art|#艺术/);
});

test('original photo PNG copying keeps native dimensions without creating a merged bitmap', async () => {
  const writes = [];
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const sandbox = vm.createContext({ Blob, ClipboardItem, fetch, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async items => writes.push(items) } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await sandbox.XCopyClipboard.writeImage({ dataUrl, width: 2048, height: 1024 });
  assert.deepEqual(Object.keys(writes[0][0].formats), ['image/png']);
});

test('merged PNG stays byte-identical in mixed HTML without a competing native image format', async () => {
  const writes = [];
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const image = { dataUrl: 'data:image/png;base64,iVBORw0KGgo=', width: 4050, height: 1800 };
  const sandbox = vm.createContext({ Blob, ClipboardItem, fetch, createImageBitmap: async () => { throw new Error('Image decode failed'); }, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async items => writes.push(items) } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await sandbox.XCopyClipboard.writeText({ original: '🐺', translation: '测试译文', postUrl: 'https://x.com/LitFor20_/status/2113041098461339954', images: [image], mergedImage: image });
  const formats=writes[0][0].formats;
  assert.deepEqual(Object.keys(formats), ['text/plain','text/html']);
  assert.equal(await formats['text/plain'].text(),'测试译文\n\n🐺\nhttps://x.com/LitFor20_/status/2113041098461339954');
  assert.match(await formats['text/html'].text(),/data:image\/png;base64,iVBORw0KGgo=/);
  assert.equal((await formats['text/html'].text()).match(/<img /g).length,1);
});

test('invalid merged PNG aborts the entire clipboard write', async () => {
  const writes = [];
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const image = { dataUrl: 'data:image/jpeg;base64,AAAA' };
  const sandbox = vm.createContext({ Blob, ClipboardItem, fetch, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async items => writes.push(items) } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await assert.rejects(() => sandbox.XCopyClipboard.writeText({ images: [image], mergedImage: image }), /PNG/);
  assert.equal(writes.length, 0);
});

test('36 MiB merged PNG fits as Base64 HTML with text and source intact', async () => {
  const writes = [];
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const image = {dataUrl:'data:image/png;base64,'+'A'.repeat(48*1024*1024)};
  const sandbox=vm.createContext({Blob,ClipboardItem,XCopyCore:require('../core.js'),navigator:{clipboard:{write:async items=>writes.push(items)}}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../clipboard.js'),'utf8'),sandbox);
  await sandbox.XCopyClipboard.writeText({original:'Text',postUrl:'https://x.com/a/status/1',images:[image],mergedImage:image});
  assert.equal(writes.length,1);
  assert.equal(await writes[0][0].formats['text/plain'].text(),'Text\nhttps://x.com/a/status/1');
  assert.ok((await writes[0][0].formats['text/html'].text()).includes(image.dataUrl));
});

test('oversized lossless mixed HTML fails explicitly instead of dropping text or image in desktop chats', async () => {
  const writes = [];
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const image = {dataUrl:'data:image/png;base64,'+'A'.repeat(50*1024*1024)};
  const sandbox=vm.createContext({Blob,ClipboardItem,XCopyCore:require('../core.js'),navigator:{clipboard:{write:async items=>writes.push(items)}}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../clipboard.js'),'utf8'),sandbox);
  await assert.rejects(()=>sandbox.XCopyClipboard.writeText({original:'Text',postUrl:'https://x.com/a/status/1',images:[image],mergedImage:image}),/50 MiB/);
  assert.equal(writes.length,0);
});

test('oversized inline HTML stages originals and writes local file references instead of Base64', async () => {
  let written, stagedCalls = 0;
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const sent = [];
  const chrome = { runtime: { sendMessage: async message => {
    sent.push(message);
    if (message.phase === 'begin') return { ok: true, data: { batchId: 'batch-20' } };
    if (message.phase === 'finish') {
      return { ok: true, data: { batchId: 'batch-20', fileUrls: sent[0].urls.map((unused, index) => `file:///C:/Downloads/X/clipboard/batch-20_${index + 1}.jpg`) } };
    }
    return { ok: true, data: true };
  } } };
  const dataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(900 * 1024);
  const images = Array.from({ length: 20 }, (unused, index) => ({ url: `https://pbs.twimg.com/media/BIG${index}?format=jpg&name=orig`, dataUrl }));
  const sandbox = vm.createContext({ Blob, ClipboardItem, chrome, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async items => { written = items; } } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await sandbox.XCopyClipboard.writeText({ original: 'Text', postUrl: 'https://x.com/a/status/1', images, onStage: () => stagedCalls++ });
  assert.equal(stagedCalls, 1);
  assert.equal(sent[0].type, 'stageClipboardImages');
  assert.equal(sent[0].urls.length, 20);
  const html = await written[0].formats['text/html'].text();
  assert.equal((html.match(/<img/g) || []).length, 20);
  assert.match(html, /src="file:\/\/\/C:\/Downloads\/X\/clipboard\/batch-20_20.jpg"/);
  assert.doesNotMatch(html, /base64/);
  assert.ok(html.length < 4000);
  assert.ok(sent.some(message => message.type === 'confirmClipboardImages' && message.batchId === 'batch-20'));
});

test('a four-photo post below the total HTML limit uses local references for oversized image URLs', async () => {
  const sent = [], payloadInputs = [];
  const urls = Array.from({ length: 4 }, (_, i) => `https://pbs.twimg.com/media/RAW${i}?format=jpg&name=orig`);
  // The lostack3 post is under the total HTML budget, with three oversized image URLs.
  const sizes = [3369905, 3725517, 2261020, 895232];
  const images = urls.map((url, index) => ({
    url, dataUrl: 'data:image/jpeg;base64,' + Buffer.alloc(sizes[index], index).toString('base64')
  }));
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const chrome = { runtime: { sendMessage: async message => {
    sent.push(message);
    if (message.phase === 'begin') return { ok: true, data: { batchId: 'reuse' } };
    if (message.phase === 'finish') return { ok: true, data: { batchId: 'reuse', fileUrls: urls.map((_, i) => `file:///C:/Downloads/X/clipboard/${i}.jpg`) } };
    return { ok: true, data: true };
  } } };
  const core = require('../core.js');
  const XCopyCore = { ...core, buildClipboardPayload: data => { payloadInputs.push(data.images); return core.buildClipboardPayload(data); } };
  let written;
  const sandbox = vm.createContext({ Blob, ClipboardItem, chrome, XCopyCore, TextEncoder, navigator: { clipboard: { write: async items => { written = items; } } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await sandbox.XCopyClipboard.writeText({ original: 'Text', postUrl: 'https://x.com/a/status/1', images });
  const appends = sent.filter(message => message.phase === 'append');
  assert.equal(appends.length, images.length);
  assert.ok(appends.every((message, index) => message.dataUrl === images[index].dataUrl));
  assert.equal(payloadInputs.some(images => images?.some(image => image.dataUrl && !image.fileUrl)), false);
  const html = await written[0].formats['text/html'].text();
  assert.deepEqual(Array.from(html.matchAll(/<img src="([^"]+)"/g), match => match[1]),
    urls.map((_, i) => `file:///C:/Downloads/X/clipboard/${i}.jpg`));
  assert.ok(html.length < 2048);
});

test('clipboard failure releases staged originals so they are not left behind', async () => {
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const sent = [];
  const chrome = { runtime: { sendMessage: async message => {
    sent.push(message);
    if (message.phase === 'begin') return { ok: true, data: { batchId: 'batch-fail' } };
    if (message.phase === 'finish') {
      return { ok: true, data: { batchId: 'batch-fail', fileUrls: sent[0].urls.map((unused, index) => `file:///C:/Downloads/X/clipboard/batch-fail_${index + 1}.jpg`) } };
    }
    return { ok: true, data: true };
  } } };
  const dataUrl = 'data:image/jpeg;base64,' + 'B'.repeat(900 * 1024);
  const images = Array.from({ length: 20 }, (unused, index) => ({ url: `https://pbs.twimg.com/media/FAIL${index}?format=jpg&name=orig`, dataUrl }));
  const sandbox = vm.createContext({ Blob, ClipboardItem, chrome, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async () => { throw new Error('Document is not focused'); } } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await assert.rejects(() => sandbox.XCopyClipboard.writeText({ original: 'Text', postUrl: 'https://x.com/a/status/1', images }), /focused/);
  assert.ok(sent.some(message => message.type === 'releaseClipboardImages' && message.batchId === 'batch-fail'));
  assert.equal(sent.some(message => message.type === 'confirmClipboardImages'), false);
});

test('staging failure aborts before any clipboard write', async () => {
  let writes = 0;
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const chrome = { runtime: { sendMessage: async () => ({ ok: false, error: '下载目录不可写' }) } };
  const dataUrl = 'data:image/jpeg;base64,' + 'C'.repeat(900 * 1024);
  const images = Array.from({ length: 20 }, (unused, index) => ({ url: `https://pbs.twimg.com/media/DISK${index}?format=jpg&name=orig`, dataUrl }));
  const sandbox = vm.createContext({ Blob, ClipboardItem, chrome, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async () => writes++ } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await assert.rejects(() => sandbox.XCopyClipboard.writeText({ original: 'Text', postUrl: 'https://x.com/a/status/1', images }), /下载目录不可写/);
  assert.equal(writes, 0);
});

test('small inline HTML never contacts the staging worker', async () => {
  let written, calls = 0;
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const chrome = { runtime: { sendMessage: async () => { calls++; return { ok: true, data: true }; } } };
  const sandbox = vm.createContext({ Blob, ClipboardItem, chrome, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async items => { written = items; } } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await sandbox.XCopyClipboard.writeText({ original: 'Text', postUrl: 'https://x.com/a/status/1', images: [{ url: 'https://pbs.twimg.com/media/SMALL?format=jpg&name=orig', dataUrl: 'data:image/jpeg;base64,AAAA' }] });
  assert.equal(calls, 0);
  assert.match(await written[0].formats['text/html'].text(), /data:image\/jpeg;base64,AAAA/);
});

test('large images-only profile batches preserve saved originals, staged PNG and GIF order without duplicate downloads',async()=>{
  let written;
  const sent=[];
  class ClipboardItem {constructor(data){this.formats=data;}}
  const chrome={runtime:{sendMessage:async message=>{
    sent.push(message);
    return {ok:true,data:{batchId:'mixed',fileUrls:['file:///C:/Downloads/X/clipboard/staged.png']}};
  }}};
  const sandbox=vm.createContext({Blob,ClipboardItem,chrome,XCopyCore:require('../core.js'),navigator:{clipboard:{write:async items=>written=items}}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../clipboard.js'),'utf8'),sandbox);
  const dataUrl='data:image/png;base64,'+'A'.repeat(2*1024*1024);
  const images=[{savedFileUrl:'file:///C:/Downloads/X/orig.png',dataUrl},{fileUrl:'file:///C:/Downloads/X/2.gif'},
    {url:'https://pbs.twimg.com/media/P?format=png&name=orig',dataUrl,merged:true}];
  await sandbox.XCopyClipboard.writeProfile({imagesOnly:true,name:'Author',profileUrl:'https://x.com/abc',images});
  assert.deepEqual(Object.keys(written[0].formats),['text/html']);
  const html=await written[0].formats['text/html'].text();
  assert.match(html,/orig\.png.*2\.gif.*staged\.png/);
  assert.doesNotMatch(html,/Author|<a |base64/);
  assert.equal(sent[0].urls.length,1);
  assert.equal(sent[1].merged,true);
});

test('oversized profile batches also use local files and confirm the staged batch', async () => {
  let written;
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const sent = [];
  const chrome = { runtime: { sendMessage: async message => {
    sent.push(message);
    if (message.phase === 'begin') return { ok: true, data: { batchId: 'profile-batch' } };
    if (message.phase === 'finish') {
      return { ok: true, data: { batchId: 'profile-batch', fileUrls: sent[0].urls.map((unused, index) => `file:///C:/Downloads/X/clipboard/profile_${index + 1}.jpg`) } };
    }
    return { ok: true, data: true };
  } } };
  const dataUrl = 'data:image/jpeg;base64,' + 'D'.repeat(900 * 1024);
  const images = Array.from({ length: 20 }, (unused, index) => ({ url: `https://pbs.twimg.com/media/PROFILE${index}?format=jpg&name=orig`, dataUrl }));
  const sandbox = vm.createContext({ Blob, ClipboardItem, chrome, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async items => { written = items; } } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await sandbox.XCopyClipboard.writeProfile({ name: 'rabi', handle: '@rabiadraw', bio: 'Bio', profileUrl: 'https://x.com/rabiadraw', images });
  const html = await written[0].formats['text/html'].text();
  assert.equal((html.match(/<img/g) || []).length, 20);
  assert.match(html, /src="file:\/\/\/C:\/Downloads\/X\/clipboard\/profile_20.jpg"/);
  assert.doesNotMatch(html, /base64/);
  assert.ok(sent.some(message => message.type === 'confirmClipboardImages' && message.batchId === 'profile-batch'));
});

test('GIF file reference is written into the mixed clipboard without an extra blank line', async () => {
  let written;
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const sandbox = vm.createContext({ Blob, ClipboardItem, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async items => { written = items; } } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await sandbox.XCopyClipboard.writeText({ original: 'cat wave', postUrl: 'https://x.com/a/status/1', gifFileUrls: ['file:///C:/Downloads/X/1.gif'] });
  const html = await written[0].formats['text/html'].text();
  assert.match(html, /<img[^>]+file:\/\/\/C:\/Downloads\/X\/1\.gif/);
  assert.match(html, /1\.gif[^>]*><br><a href/);
  assert.doesNotMatch(html, /<br><br>/);
  assert.equal(await written[0].formats['text/plain'].text(), 'cat wave\nhttps://x.com/a/status/1');
});

test('image inspection reads PNG dimensions without decoding and falls back for incomplete headers', async () => {
  let decodes = 0, closes = 0;
  const sandbox = vm.createContext({ atob, fetch, XCopyCore: require('../core.js'), createImageBitmap: async () => {
    decodes++;
    return { width: 2, height: 3, close: () => closes++ };
  } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
  const asPng = bytes => 'data:image/png;base64,' + bytes.toString('base64');
  const dataUrl = asPng(png);
  const [image, fallback] = await sandbox.XCopyClipboard.inspectImages([{ dataUrl }, { dataUrl: asPng(png.subarray(0, 40)) }]);
  assert.equal(image.dataUrl, dataUrl);
  assert.deepEqual([image.width, image.height, fallback.width, fallback.height, decodes, closes], [1, 1, 2, 3, 1, 1]);
  png.writeUInt32BE(120000001, 16);
  await assert.rejects(sandbox.XCopyClipboard.inspectImages([{ dataUrl: asPng(png) }]), /尺寸超过/);
  assert.equal(decodes, 1);
});

test('profile copy writes the author block and images as mixed HTML and text', async () => {
  const writes = [];
  class ClipboardItem { constructor(formats) { this.formats = formats; } }
  const sandbox = vm.createContext({ Blob, ClipboardItem, XCopyCore: require('../core.js'), navigator: { clipboard: { write: async items => writes.push(items) } } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../clipboard.js'), 'utf8'), sandbox);
  await sandbox.XCopyClipboard.writeProfile({
    name: 'rabi', handle: '@rabiadraw', bio: 'Bio', bioTranslation: '介绍',
    profileUrl: 'https://x.com/rabiadraw', images: [{ dataUrl: 'data:image/png;base64,AAAA' }]
  });
  assert.equal(writes.length, 1);
  const formats = writes[0][0].formats;
  assert.deepEqual(Object.keys(formats), ['text/plain', 'text/html']);
  assert.equal(await formats['text/plain'].text(), 'rabi\n@rabiadraw\n\n介绍\n\nBio\n\nhttps://x.com/rabiadraw');
  assert.match(await formats['text/html'].text(), /<img[^>]+data:image\/png;base64,AAAA/);
});
