const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

test('offscreen merge reads originals once, keeps their order, and passes Blobs to the worker', async () => {
  let listener, inputs, terminated = false, revoked;
  const requests = [];
  const context = vm.createContext({
    XCopyMedia: require('../media.js'), XCopyGif: require('../gif.js'), FFmpeg: class {},
    AbortController, URL: class extends URL {
      static createObjectURL() { return 'blob:chrome-extension://extension/merge'; }
      static revokeObjectURL(url) { revoked = url; }
    }, Blob, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: async url => {
      requests.push(url);
      return new Response(url.includes('FIRST') ? 'first' : 'second', { headers: { 'content-type': 'image/png' } });
    },
    Worker: class {
      constructor(file) { assert.equal(file, 'merge-worker.js'); }
      postMessage({ originals, columns }) {
        assert.equal(columns, 2);
        inputs = originals;
        queueMicrotask(() => this.onmessage({ data: { blob: new Blob(['merged'], { type: 'image/png' }), width: 2, height: 3 } }));
      }
      terminate() { terminated = true; }
    },
    chrome: { runtime: {
      id: 'extension', getURL: file => 'chrome-extension://extension/' + file,
      sendMessage: async () => ({ ok: true }), onMessage: { addListener(callback) { listener = callback; } }
    } }
  });
  const source = fs.readFileSync(path.join(__dirname, '../offscreen.js'), 'utf8')
    .replace(/^import .+;\r?\n/m, '').replace('export async function convertGif', 'async function convertGif');
  vm.runInContext(source, context);
  const sender = { id: 'extension', url: 'chrome-extension://extension/background.js' };
  const urls = ['FIRST', 'SECOND'].map(name => `https://pbs.twimg.com/media/${name}?format=png&name=orig`);
  const result = await new Promise(resolve => {
    assert.ok(listener({ target: 'offscreen', type: 'mergePng', jobId: 'merge-test', urls, columns: 2 }, sender, resolve));
  });
  try {
    assert.equal(result.ok, true);
    assert.deepEqual([result.width, result.height, result.size], [2, 3, 6]);
    assert.deepEqual(requests, urls);
    assert.equal(await inputs[0].text(), 'first');
    assert.equal(await inputs[1].text(), 'second');
    assert.equal(terminated, true);
  } finally {
    listener({ target: 'offscreen', type: 'releaseBlob', jobId: 'merge-test' }, sender, () => {});
  }
  assert.equal(revoked, result.url);
});

test('offscreen conversion acknowledges immediately and isolates terminal results by generation', async () => {
  let listener;
  const context = vm.createContext({
    XCopyMedia: require('../media.js'), XCopyGif: require('../gif.js'),
    FFmpeg: class { on() {} terminate() {} },
    AbortController, URL, Blob, setTimeout, clearTimeout, setInterval, clearInterval,
    chrome: { runtime: {
      id: 'extension', getURL: file => 'chrome-extension://extension/' + file,
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener(callback) { listener = callback; } }
    } }
  });
  const source = fs.readFileSync(path.join(__dirname, '../offscreen.js'), 'utf8')
    .replace(/^import .+;\r?\n/m, '').replace('export async function convertGif', 'async function convertGif');
  vm.runInContext(source, context);
  const sender = { id: 'extension', url: 'chrome-extension://extension/background.js' };
  const send = message => {
    let response;
    const pending = listener({ target: 'offscreen', ...message }, sender, value => { response = JSON.parse(JSON.stringify(value)); });
    return { response, pending };
  };
  const started = send({ type: 'convertGif', conversionId: 'job:0', jobId: 'job', url: 'https://invalid.test/a.mp4' });
  assert.equal(started.pending, false);
  assert.deepEqual(started.response, { ok: true, pending: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(send({ type: 'getConversionResult', conversionId: 'job:1' }).response.ok, false);
  const result = send({ type: 'getConversionResult', conversionId: 'job:0' }).response;
  assert.equal(result.ok, false);
  assert.match(result.error, /地址无效/);
  assert.equal(send({ type: 'getConversionResult', conversionId: 'job:0' }).response.ok, false);
});
