const test = require('node:test');
const assert = require('node:assert/strict');
const bg = require('../background.js');

function setup(options = {}) {
  const stored = {...options.initialStorage}, calls = [], notifications = [];
  let listener, connectListener, removedListener;
  const api = {
    runtime: { onConnect: { addListener(fn) { connectListener = fn; } }, id: 'extension', getURL: path => `chrome-extension://extension/${path}`, getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
      sendMessage: async message => options.convert ? options.convert(message) : { ok: true, url: 'blob:chrome-extension://extension/test' } },
    storage: { session: { get: async () => stored, set: async value => Object.assign(stored, value) }, local: { get: async () => stored, set: async value => Object.assign(stored, value) } },
    offscreen: { createDocument: async () => {} },
    tabs: { onRemoved: { addListener(fn) { removedListener = fn; } }, sendMessage: async (id, message) => notifications.push(message) },
    downloads: { download: async args => { calls.push(args); return calls.length; }, search: async () => [], cancel: async () => {}, onChanged: { addListener(fn) { listener = fn; } } }
  };
  const service = bg.createService(api, { fetch: options.fetch || global.fetch, now: options.now || Date.now, setTimeout: options.setTimeout, clearTimeout: options.clearTimeout });
  return { service, api, calls, notifications, change: event => listener(event), connect: port => connectListener(port), removeTab: id => removedListener(id) };
}
const page = { id: 'extension', tab: { id: 7 }, url: 'https://x.com/home' };
const popup = { id: 'extension', url: 'chrome-extension://extension/popup.html' };

test('permanent profile download preserves the verified bytes and returns a reusable clipboard path',async()=>{
  const {service,api,calls}=setup();
  api.downloads.search=async()=>[{state:'complete',exists:true,filename:'C:/Downloads/X/123_2.png'}];
  const request={type:'saveProfileOriginal',postId:'123',index:1,url:originalUrl('A'),dataUrl:'data:image/png;base64,iVBORw0KGgo='};
  await assert.rejects(service.handle({...request,url:request.url.replace('orig','small')},page));
  await assert.rejects(service.handle({...request,dataUrl:'data:image/jpeg;base64,AAAA'},page));
  const result=await service.handle(request,page);
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,request.dataUrl);
  assert.equal(calls[0].filename,'X/123_2.png');
  assert.equal(result.fileUrl,'file:///C:/Downloads/X/123_2.png');
});

test('two thirteen-MiB originals fit one bounded response without being fetched again', async () => {
  const requests = [];
  const urls = ['ONE', 'TWO'].map(originalUrl);
  const { service } = setup({ fetch: async url => { requests.push(url); return imageResponse(13 * 1024 ** 2); } });
  const images = await service.handle({ type: 'prepareImages', pair: true, urls }, page);
  assert.deepEqual(requests, urls);
  assert.deepEqual(images.map(image => image.size), [13 * 1024 ** 2, 13 * 1024 ** 2]);
  await assert.rejects(service.handle({ type: 'prepareImages', pair: true, urls: [...urls, originalUrl('THREE')] }, page), /列表无效/);
});

test('staging supplied originals downloads their exact bytes without revisiting the CDN', async () => {
  let requests = 0;
  const { service, api, calls } = setup({ fetch: async () => { requests++; throw new Error('unexpected network request'); } });
  api.downloads.search = async ({ id }) => [{ state: 'complete', exists: true, filename: `C:/Downloads/X/clipboard/${id}.jpg` }];
  const urls = ['BIG1', 'BIG2', 'BIG3', 'BIG4'].map(originalUrl);
  const { batchId } = await service.handle({ type: 'stageClipboardImages', phase: 'begin', urls }, page);
  const dataUrls = urls.map((_, i) => 'data:image/jpeg;base64,' + Buffer.alloc(5 * 1024 ** 2, i).toString('base64'));
  await assert.rejects(service.handle({ type: 'stageClipboardImages', phase: 'append', batchId, index: 0, dataUrl: dataUrls[0] }, { ...page, tab: { id: 8 } }), /原图副本来源无效/);
  for (const [index, dataUrl] of dataUrls.entries()) {
    await service.handle({ type: 'stageClipboardImages', phase: 'append', batchId, index, dataUrl }, page);
  }
  const result = await service.handle({ type: 'stageClipboardImages', phase: 'finish', batchId }, page);
  assert.equal(requests, 0);
  assert.deepEqual(calls.map(call => call.url), dataUrls);
  assert.deepEqual(result.fileUrls, urls.map((_, index) => `file:///C:/Downloads/X/clipboard/${index + 1}.jpg`));
});

test('GIF clipboard files are restricted to the requesting tab and omit removed files', async () => {
  const gifJob = (id, tabId, downloadId) => ({ id, tabId, format: 'gif', status: 'complete', downloadId, index: downloadId });
  const { service, api } = setup({ initialStorage: { jobs: [
    gifJob('valid', 7, 1), gifJob('removed', 7, 2), gifJob('other-tab', 8, 3)
  ] } });
  api.downloads.search = async ({ id }) => [{ id, exists: id !== 2, state: 'complete', filename: `C:/Downloads/X/${id}.gif` }];
  const files = await service.handle({ type: 'getGifClipboardFiles', ids: ['valid', 'removed', 'other-tab'] }, page);
  assert.deepEqual(files, [{ id: 'valid', index: 1, fileUrl: 'file:///C:/Downloads/X/1.gif' }]);
});

test('restart cleans a uniquified staged filename only when Chrome attributes it to this extension', async () => {
  const batch = { id: 'upload', createdAt: 1, uploading: true, files: [
    { id: 1, leaf: '123_1.jpg' }, { id: 2, leaf: '123_2.jpg' }
  ] };
  const { service, api } = setup({ initialStorage: { clipboardImageBatches: [batch] } });
  const removed = [];
  api.downloads.search = async ({ id }) => [{ id, byExtensionId: id === 1 ? 'extension' : 'other',
    state: 'complete', filename: `C:/Downloads/X/clipboard/123_${id} (1).jpg` }];
  api.downloads.removeFile = async id => { removed.push(id); };
  await service.handle({ type: 'getJobs' }, page);
  assert.deepEqual(removed, [1]);
});

const stagedPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==';
test('stages the exact merged PNG and waits for its completed local file before returning an encoded URL', async () => {
  const {service,api,calls}=setup({setTimeout:fn=>setTimeout(fn,0)});
  let searches=0;
  api.downloads.search=async()=>++searches===1?[{state:'in_progress'}]:[{state:'complete',exists:true,filename:'C:\\Downloads\\中文 #100%\\merged.png'}];
  const result=await service.handle({type:'stageMergedImage',postId:'123',dataUrl:stagedPng},page);
  assert.equal(calls.length,1);assert.equal(calls[0].url,stagedPng);
  assert.match(calls[0].filename,/^X\/clipboard\/123_[\w-]+\.png$/);
  assert.equal(calls[0].saveAs,false);assert.equal(searches,2);
  assert.equal(result.fileUrl,'file:///C:/Downloads/%E4%B8%AD%E6%96%87%20%23100%25/merged.png');
});

test('merged staging waits for the browser completion event without polling', async () => {
  const { service, api, change } = setup();
  let searches = 0, completed = false;
  api.downloads.search = async () => {
    searches++;
    return [completed ? { state: 'complete', filename: 'C:/Downloads/X/clipboard/finished.png' } : { state: 'in_progress' }];
  };
  const pending = service.handle({ type: 'stageMergedImage', postId: '123', dataUrl: stagedPng }, page);
  await new Promise(resolve => setTimeout(resolve, 250));
  try {
    assert.equal(searches, 1);
  } finally {
    completed = true;
    change({ id: 1, state: { current: 'complete' } });
    assert.equal((await pending).fileUrl, 'file:///C:/Downloads/X/clipboard/finished.png');
  }
});

test('Shift passes ordered original URLs to the extension worker and downloads its Blob', async () => {
  const received = [];
  const { service, api, calls } = setup({ convert: message => {
    received.push(message);
    return { ok: true, url: 'blob:chrome-extension://extension/merged', size: 128, width: 10, height: 20 };
  } });
  api.downloads.search = async () => [{ state: 'complete', filename: 'C:/Downloads/X/clipboard/finished.png' }];
  const urls = Array.from({ length: 20 }, (_, index) => originalUrl('MERGE' + index));
  await assert.rejects(service.handle({ type: 'mergeAndStageImage', postId: '123', urls, columns: 0 }, page), /数量不匹配/);
  const merged = await service.handle({ type: 'mergeAndStageImage', postId: '123', urls, columns: 1 }, page);
  assert.deepEqual(received[0].urls, urls);
  assert.equal(received[0].type, 'mergePng');
  assert.equal(received[0].columns, 1);
  assert.equal(calls[0].url, 'blob:chrome-extension://extension/merged');
  assert.equal(merged.fileUrl, 'file:///C:/Downloads/X/clipboard/finished.png');
  assert.equal(received[1].type, 'releaseBlob');
});

test('merged staging rejects non-PNG, oversized data, invalid identity and non-page senders before downloading', async () => {
  const {service,calls}=setup();
  for(const dataUrl of ['https://evil.test/a.png','data:image/jpeg;base64,AAAA','data:image/png;base64,AAAA','data:image/png;base64,'+'A'.repeat(48*1024*1024+4)]){
    await assert.rejects(service.handle({type:'stageMergedImage',postId:'123',dataUrl},page));
  }
  await assert.rejects(service.handle({type:'stageMergedImage',postId:'../bad',dataUrl:stagedPng},page));
  await assert.rejects(service.handle({type:'stageMergedImage',postId:'123',dataUrl:stagedPng},popup));
  assert.equal(calls.length,0);
});

test('interrupted merged file cannot be reported as ready for copying', async () => {
  const {service,api}=setup();
  api.downloads.search=async()=>[{state:'interrupted',error:'FILE_FAILED'}];
  await assert.rejects(service.handle({type:'stageMergedImage',postId:'123',dataUrl:stagedPng},page),/失败|中断/);
});

test('merged clipboard cache retains at most three owned files and protects the currently copied file',async()=>{
  let clock=1000;const removed=[];
  const {service,api}=setup({now:()=>clock});
  api.downloads.search=async({id})=>[{id,state:'complete',exists:true,filename:`C:\\Downloads\\X\\clipboard\\${id}.png`}];
  api.downloads.removeFile=async id=>removed.push(id);
  const request={type:'stageMergedImage',postId:'123',dataUrl:stagedPng};
  const first=await service.handle(request,page);
  await service.handle({type:'confirmMergedCopy',downloadId:first.downloadId},page);
  for(let i=0;i<4;i++){clock++;const file=await service.handle(request,page);await service.handle({type:'releaseMergedCopy',downloadId:file.downloadId},page)}
  assert.deepEqual(removed,[2,3]);
  let saved=await api.storage.local.get('mergedClipboardFiles');
  assert.equal(saved.mergedClipboardFiles.length,3);
  assert.ok(saved.mergedClipboardFiles.some(file=>file.id===1));
  clock+=25*60*60*1000;
  await service.handle(request,page);
  saved=await api.storage.local.get('mergedClipboardFiles');
  assert.deepEqual(saved.mergedClipboardFiles.map(file=>file.id),[1,6]);
  assert.ok(!removed.includes(1));
});

test('failed cleanup prevents creating more merged files instead of growing the cache without bound',async()=>{
  const {service,api,calls}=setup();
  api.downloads.search=async({id})=>[{id,state:'complete',exists:true,filename:`C:\\Downloads\\X\\clipboard\\${id}.png`}];
  api.downloads.removeFile=async()=>{throw new Error('access denied')};
  for(let i=0;i<3;i++){const file=await service.handle({type:'stageMergedImage',postId:'123',dataUrl:stagedPng},page);await service.handle({type:'releaseMergedCopy',downloadId:file.downloadId},page)}
  await assert.rejects(service.handle({type:'stageMergedImage',postId:'123',dataUrl:stagedPng},page),/清理/);
  assert.equal(calls.length,3);
});

test('another tab cannot evict a staged PNG while its clipboard write is pending',async()=>{
  const {service,api,calls}=setup();
  api.downloads.search=async({id})=>[{id,state:'complete',filename:`C:\\Downloads\\X\\clipboard\\${id}.png`}];
  const request={type:'stageMergedImage',postId:'123',dataUrl:stagedPng};
  const first=await service.handle(request,page);
  await assert.rejects(service.handle(request,{...page,tab:{id:8}}),/复制|合图/);
  assert.equal(calls.length,1);
  await service.handle({type:'confirmMergedCopy',downloadId:first.downloadId},page);
  const second=await service.handle(request,page);
  await service.handle({type:'releaseMergedCopy',downloadId:second.downloadId},page);
  await service.handle(request,page);
  assert.equal(calls.length,3);
});

test('cache cleanup never deletes a different file when a stored download identity no longer matches',async()=>{
  const removed=[];
  const {service,api}=setup({now:()=>100000000,initialStorage:{mergedClipboardFiles:[{id:99,createdAt:1,filename:'C:\\Downloads\\X\\clipboard\\owned.png'}]}});
  api.downloads.removeFile=async id=>removed.push(id);
  api.downloads.search=async({id})=>[{id,state:'complete',exists:true,filename:id===99?'C:\\Downloads\\important.png':'C:\\Downloads\\X\\clipboard\\new.png'}];
  await service.handle({type:'stageMergedImage',postId:'123',dataUrl:stagedPng},page);
  assert.deepEqual(removed,[]);
});

test('the default slim GIF recipe serializes conversions and deduplicates identical requests', async () => {
  const conversions = []; let active = 0, peak = 0;
  const { service } = setup({ convert: async message => {
    if (message.type !== 'convertGif') return { ok: true };
    active++; peak = Math.max(peak, active); conversions.push(message);
    await new Promise(resolve => setTimeout(resolve, 10)); active--;
    throw new Error('conversion failed');
  } });
  const request = { type: 'downloadMedia', format: 'gif', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] };
  const [first] = await service.handle(request, page);
  const [duplicate] = await service.handle(request, page);
  const [animated] = await service.handle({ ...request, media: [{ type: 'animated_gif', url: 'https://video.twimg.com/tweet_video/ABC.mp4' }] }, page);
  const [mp4] = await service.handle({ ...request, format: 'mp4' }, page);
  assert.equal(duplicate.id, first.id);
  assert.notEqual(animated.id, first.id); assert.notEqual(mp4.id, first.id);
  assert.equal(first.format, 'gif'); assert.equal(first.gifFps, undefined);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(conversions.length, 2); assert.equal(peak, 1);
  assert.ok(conversions.every(message => !('gifFps' in message)));
  await service.handle({ type: 'retryJob', jobId: first.id }, popup);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(conversions.length, 3);
});

test('mixed GIF jobs validate tile URLs, keep order and distinguish layouts and settings', async () => {
  const conversions = [];
  const {service} = setup({convert: async message => {
    if (message.type === 'convertGif') conversions.push(message);
    return {ok:true, url:'blob:chrome-extension://extension/test'};
  }});
  const photo = {type:'photo', url:'https://pbs.twimg.com/media/ONE.png'};
  const motion = {type:'video', url:'https://video.twimg.com/ext_tw_video/11/a.mp4'};
  const media = [photo,motion,{...motion,url:'https://video.twimg.com/ext_tw_video/12/b.mp4'}];
  const settings = {colors:256, fps:15, columns:3};
  const request = {type:'downloadMedia', postId:'123', format:'gif', gifMode:'mosaic', media, settings};
  for (const change of [{columns:2},{colors:16},{fps:99}]) {
    await assert.rejects(service.handle({...request, settings:{...settings,...change}},page));
  }
  await assert.rejects(service.handle({...request, media:[photo,motion,{type:'photo',url:'https://example.com/x.png'}]}, page));
  const jobs = await service.handle(request,page);
  assert.equal(jobs.length,1);
  assert.equal((await service.handle(request,page))[0].id, jobs[0].id);
  for (const change of [{columns:1},{fps:10},{colors:128}]) {
    const [other] = await service.handle({...request,settings:{...settings,...change}},page);
    assert.notEqual(other.id,jobs[0].id);
  }
  assert.deepEqual(conversions[0].settings.tiles.map(t=>t.url),[originalUrl('ONE'),motion.url,media[2].url]);
});

test('ordinary X animation downloads retain source frames while the GIF button can choose slim', async () => {
  const conversions = [];
  const started = Promise.withResolvers();
  const { service } = setup({ convert: async message => {
    if (message.type === 'convertGif' && conversions.push(message.gifMode) === 2) started.resolve();
    return { ok: true, url: 'blob:chrome-extension://extension/test' };
  } });
  const animation = { type: 'animated_gif', url: 'https://video.twimg.com/tweet_video/ABC.mp4' };
  const video = { type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' };
  const request = { type: 'downloadMedia', postId: '123', media: [animation, video] };
  const [ordinary, originalVideo] = await service.handle(request, page);
  const gifRequest = { ...request, format: 'gif', media: [animation] };
  const [slim] = await service.handle({ ...gifRequest, gifMode: 'slim' }, page);
  const [source] = await service.handle({ ...gifRequest, gifMode: 'source' }, page);

  assert.equal(ordinary.format, 'gif');
  assert.equal(ordinary.gifMode, 'source');
  assert.equal(originalVideo.format, 'mp4');
  assert.notEqual(slim.id, ordinary.id);
  assert.equal(source.id, ordinary.id);
  await started.promise;
  assert.deepEqual(conversions, ['source', 'slim']);
});

test('source and slim GIF jobs deduplicate independently and retry with their own mode', async () => {
  const conversions = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { service } = setup({ convert: async message => {
    if (message.type === 'convertGif') { conversions.push(message); await gate; throw new Error('conversion failed'); }
    return { ok: true };
  } });
  const request = { type: 'downloadMedia', format: 'gif', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] };
  const [slim] = await service.handle(request, page);
  const [source] = await service.handle({ ...request, gifMode: 'source' }, page);
  const [duplicate] = await service.handle({ ...request, gifMode: 'source' }, page);
  const [compact] = await service.handle({ ...request, gifMode: 'compact' }, page);
  const [sameCompact] = await service.handle({ ...request, gifMode: 'compact' }, page);
  assert.notEqual(source.id, compact.id);
  assert.equal(compact.id, sameCompact.id);
  assert.equal(compact.gifMode, 'compact');
  assert.notEqual(slim.id, source.id);
  assert.equal(duplicate.id, source.id);
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(conversions.map(message => message.gifMode), ['slim', 'source', 'compact']);
  await service.handle({ type: 'retryJob', jobId: source.id }, popup);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(conversions.at(-1).gifMode, 'source');
  await assert.rejects(service.handle({ ...request, gifMode: 'fast' }, page), /模式/);
});

test('retrying a compact GIF preserves the mode and discards the previous result summary', async () => {
  const previous = { id: 'compact', tabId: 7, postId: '123', type: 'video', format: 'gif', gifMode: 'compact',
    status: 'complete', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4', compaction: { repeated: true } };
  const conversions = [];
  const { service } = setup({ initialStorage: { jobs: [previous] }, convert: async message => {
    if (message.type === 'convertGif') conversions.push(message);
    throw new Error('conversion failed');
  } });
  const retry = await service.handle({ type: 'retryJob', jobId: previous.id }, popup);
  assert.equal(retry.gifMode, 'compact');
  assert.equal(retry.compaction, undefined);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(conversions[0]?.gifMode, 'compact');
  assert.equal(conversions[0]?.conversionId, 'compact:1');
});

test('obsolete sampling fields are ignored instead of creating extra GIF jobs', async () => {
  const { service } = setup();
  const request = { type: 'downloadMedia', format: 'gif', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] };
  const jobs = [];
  for (const gifFps of [0, 30, '15', 'source', 10, null]) jobs.push((await service.handle({ ...request, gifFps }, page))[0]);
  assert.equal(new Set(jobs.map(job => job.id)).size, 1);
  assert.ok(jobs.every(job => job.format === 'gif' && job.gifFps === undefined));
  await assert.rejects(service.handle({ type: 'downloadMedia', format: 'webp', postId: '123', media: [] }, page), /格式/);
});

test('long GIF conversion uses short acknowledged requests and generation-tagged result polling', async () => {
  const messages = []; let polls = 0;
  const { service, calls } = setup({
    setTimeout: callback => setTimeout(callback, 0), clearTimeout,
    convert: async message => {
      messages.push(message);
      if (message.type === 'convertGif') return { ok: true, pending: true };
      if (message.type === 'getConversionResult') return ++polls === 1 ? { ok: true, pending: true } : { ok: true, url: 'blob:chrome-extension://extension/long-conversion' };
      return { ok: true };
    }
  });
  const [job] = await service.handle({ type: 'downloadMedia', format: 'gif', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] }, page);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'blob:chrome-extension://extension/long-conversion');
  const conversion = messages.find(message => message.type === 'convertGif');
  assert.equal(conversion.conversionId, job.id + ':0');
  assert.equal('gifFps' in conversion, false);
  assert.equal(messages.filter(message => message.type === 'getConversionResult').length, 2);
  assert.ok(messages.filter(message => message.type === 'getConversionResult').every(message => message.conversionId === conversion.conversionId));
});

test('ordinary video GIF and original MP4 jobs coexist and duplicate GIF requests share a job', async () => {
  const conversions = [];
  const { service, calls } = setup({ convert: async message => { conversions.push(message); return { ok: true, url: 'blob:chrome-extension://extension/video-gif' }; } });
  const request = { type: 'downloadMedia', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] };
  const [original] = await service.handle(request, page);
  const [converted] = await service.handle({ ...request, format: 'gif' }, page);
  const [duplicate] = await service.handle({ ...request, format: 'gif' }, page);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.notEqual(original.id, converted.id);
  assert.equal(duplicate.id, converted.id);
  assert.equal(converted.type, 'video');
  assert.equal(converted.format, 'gif');
  assert.equal(conversions.filter(message => message.type === 'convertGif').length, 1);
  assert.deepEqual(calls.map(call => call.filename).sort(), ['X/123_1.gif', 'X/123_1.mp4']);
  assert.equal(calls.find(call => call.filename.endsWith('.mp4')).url, 'https://video.twimg.com/ext_tw_video/11/a.mp4');
});

test('ordinary video GIF can be cancelled, retried as GIF, or explicitly downloaded as MP4', async () => {
  const messages = [];
  const { service, calls } = setup({ convert: async message => { messages.push(message); if (message.type === 'convertGif') throw new Error('conversion failed'); return { ok: true }; } });
  const [job] = await service.handle({ type: 'downloadMedia', format: 'gif', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] }, page);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await service.handle({ type: 'getJobs' }, popup))[0].status, 'failed');
  assert.equal(calls.length, 0);
  await service.handle({ type: 'cancelJob', jobId: job.id }, popup);
  assert.ok(messages.some(message => message.type === 'cancelConversion'));
  await service.handle({ type: 'retryJob', jobId: job.id }, popup);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(messages.filter(message => message.type === 'convertGif').length, 2);
  await service.handle({ type: 'retryMp4', jobId: job.id }, popup);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  assert.match(calls[0].filename, /\.mp4$/);
});

test('unsupported download formats are rejected before adding jobs', async () => {
  const { service } = setup();
  await assert.rejects(service.handle({ type: 'downloadMedia', format: 'wav', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] }, page));
  assert.deepEqual(await service.handle({ type: 'getJobs' }, popup), []);
});

test('background rejects external senders and arbitrary media fetch URLs', async () => {
  const { service } = setup();
  await assert.rejects(service.handle({ type: 'prepareImages', urls: ['https://evil.test/a.jpg'] }, page));
  await assert.rejects(service.handle({ type: 'getJobs' }, { id: 'other', url: 'https://x.com/' }));
  await assert.rejects(service.handle({ type: 'prepareImages', urls: ['https://pbs.twimg.com/profile_images/a.jpg'] }, page));
});

test('a twenty-photo batch is accepted and a twenty-first URL is rejected', async () => {
  const urls = Array.from({ length: 20 }, (unused, index) => originalUrl('TWENTY' + index));
  const { service } = setup({ fetch: async () => new Response('original', { headers: { 'content-type': 'image/png' } }) });
  const result = await service.handle({ type: 'prepareImages', owner: 'twenty', urls }, page);
  assert.equal(result.length, 20);
  assert.deepEqual(result.map(image => image.url), urls);
  await assert.rejects(service.handle({ type: 'prepareImages', owner: 'twenty', urls: [...urls, originalUrl('EXTRA')] }, page), /图片列表无效/);
});

test('stages every original as a local file when a twenty-photo HTML record would exceed QQ limits', async () => {
  let next = 0;
  const downloads = new Map();
  const { service, api, calls } = setup({ fetch: async () => imageResponse(1536 * 1024) });
  api.downloads.download = async args => {
    calls.push(args);
    const id = ++next;
    downloads.set(id, `C:\\Downloads\\X\\clipboard\\${args.filename.split('/').pop()}`);
    return id;
  };
  api.downloads.search = async ({ id }) => [{ id, state: 'complete', exists: true, filename: downloads.get(id) }];
  api.downloads.removeFile = async id => { downloads.delete(id); };
  const urls = Array.from({ length: 20 }, (unused, index) => originalUrl('STAGED' + index));
  const staged = await service.handle({ type: 'stageClipboardImages', urls }, page);
  assert.equal(staged.fileUrls.length, 20);
  assert.match(staged.fileUrls[0], /^file:\/\/\/C:\/Downloads\/X\/clipboard\/[a-z0-9-]+_1\.png$/i);
  assert.match(staged.fileUrls[19], /_20\.png$/i);
  assert.equal(calls.length, 20);
  await service.handle({ type: 'confirmClipboardImages', batchId: staged.batchId }, page);
  const saved = await api.storage.local.get('clipboardImageBatches');
  assert.equal(saved.clipboardImageBatches.length, 1);
  assert.equal(saved.activeClipboardBatchId, staged.batchId);
});

test('releasing a staged batch removes every file and leaves no cache record', async () => {
  let next = 0;
  const downloads = new Map(), removed = [];
  const { service, api } = setup({ fetch: async () => imageResponse() });
  api.downloads.download = async args => {
    const id = ++next;
    downloads.set(id, `C:\\Downloads\\X\\clipboard\\${args.filename.split('/').pop()}`);
    return id;
  };
  api.downloads.search = async ({ id }) => [{ id, state: 'complete', exists: true, filename: downloads.get(id) }];
  api.downloads.removeFile = async id => { removed.push(id); downloads.delete(id); };
  const staged = await service.handle({ type: 'stageClipboardImages', urls: ['REL1', 'REL2'].map(originalUrl) }, page);
  await service.handle({ type: 'releaseClipboardImages', batchId: staged.batchId }, page);
  assert.equal(removed.length, 2);
  const saved = await api.storage.local.get('clipboardImageBatches');
  assert.equal(saved.clipboardImageBatches.length, 0);
});

test('an interrupted staged file aborts the batch and removes every partial download', async () => {
  let next = 0;
  const downloads = new Map(), removed = [];
  const { service, api } = setup({ fetch: async () => imageResponse() });
  api.downloads.download = async args => {
    const id = ++next;
    downloads.set(id, `C:\\Downloads\\X\\clipboard\\${args.filename.split('/').pop()}`);
    return id;
  };
  api.downloads.search = async ({ id }) => [{ id, state: id === 2 ? 'interrupted' : 'complete', exists: true, filename: downloads.get(id) }];
  api.downloads.removeFile = async id => { removed.push(id); downloads.delete(id); };
  await assert.rejects(service.handle({ type: 'stageClipboardImages', urls: ['PART1', 'PART2'].map(originalUrl) }, page), /中断/);
  assert.equal(removed.length, 2);
  const saved = await api.storage.local.get('clipboardImageBatches');
  assert.equal(saved.clipboardImageBatches.length, 0);
});

test('staged batches retain the active copy and clean the previous one', async () => {
  let next = 0;
  const downloads = new Map(), removed = [];
  const { service, api } = setup({ fetch: async () => imageResponse() });
  api.downloads.download = async args => {
    const id = ++next;
    downloads.set(id, `C:\\Downloads\\X\\clipboard\\${args.filename.split('/').pop()}`);
    return id;
  };
  api.downloads.search = async ({ id }) => [{ id, state: 'complete', exists: true, filename: downloads.get(id) }];
  api.downloads.removeFile = async id => { removed.push(id); downloads.delete(id); };
  const first = await service.handle({ type: 'stageClipboardImages', urls: [originalUrl('OLD')] }, page);
  await service.handle({ type: 'confirmClipboardImages', batchId: first.batchId }, page);
  const second = await service.handle({ type: 'stageClipboardImages', urls: [originalUrl('KEEP')] }, page);
  await service.handle({ type: 'confirmClipboardImages', batchId: second.batchId }, page);
  const third = await service.handle({ type: 'stageClipboardImages', urls: [originalUrl('NEW')] }, page);
  await service.handle({ type: 'confirmClipboardImages', batchId: third.batchId }, page);
  const saved = await api.storage.local.get('clipboardImageBatches');
  assert.equal(saved.clipboardImageBatches.length, 2);
  assert.equal(saved.clipboardImageBatches.some(batch => batch.id === first.batchId), false);
  assert.equal(saved.activeClipboardBatchId, third.batchId);
  assert.equal(removed.length, 1);
});

test('staging rejects a twenty-first original and non-page senders before downloading', async () => {
  const { service, calls } = setup({ fetch: async () => imageResponse() });
  const urls = Array.from({ length: 21 }, (unused, index) => originalUrl('TOOMANY' + index));
  await assert.rejects(service.handle({ type: 'stageClipboardImages', urls }, page), /图片列表无效/);
  await assert.rejects(service.handle({ type: 'stageClipboardImages', urls: urls.slice(0, 1) }, popup), /不支持/);
  assert.equal(calls.length, 0);
});

test('staged GIF-mode photos use the post media numbering', async () => {
  let next = 0;
  const downloads = new Map();
  const { service, api } = setup({ fetch: async () => imageResponse() });
  api.downloads.download = async args => {
    const id = ++next;
    downloads.set(id, `C:\\Downloads\\X\\clipboard\\${args.filename.split('/').pop()}`);
    return id;
  };
  api.downloads.search = async ({ id }) => [{ id, state: 'complete', exists: true, filename: downloads.get(id) }];
  api.downloads.removeFile = async id => { downloads.delete(id); };
  const staged = await service.handle({ type: 'stageClipboardImages', urls: [originalUrl('PHOTO')], postId: '123', mediaIndexes: [11] }, page);
  assert.match(staged.fileUrls[0], /^file:\/\/\/C:\/Downloads\/X\/clipboard\/123_12\.png$/);
  await service.handle({ type: 'releaseClipboardImages', batchId: staged.batchId }, page);
});

test('GIF jobs keep the original media position in their local filename', async () => {
  const { service, calls } = setup();
  await service.handle({ type: 'downloadMedia', format: 'gif', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4', mediaIndex: 11 }] }, page);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.match(calls[0].filename, /^X\/123_12\.gif$/);
});

test('orig fetch rejects a redirected thumbnail instead of silently copying it', async () => {
  const response = new Response('image', { headers: { 'content-type': 'image/png' } });
  Object.defineProperty(response, 'url', { value: 'https://pbs.twimg.com/media/ABC?format=png&name=small' });
  const { service } = setup({ fetch: async () => response });
  await assert.rejects(service.handle({ type: 'prepareImages', urls: ['https://pbs.twimg.com/media/ABC?format=png&name=orig'] }, page), /跳转/);
});

test('three original photos fetch concurrently while preserving input order and exact bytes', async t => {
  let active = 0, peak = 0;
  const urls = ['A','B','C'].map(id => `https://pbs.twimg.com/media/${id}?format=png&name=orig`);
  const { service } = setup({ fetch: async url => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, url.includes('/A?') ? 60 : 20));
    active--;
    const response = new Response(Buffer.from('original-bytes:' + url), { headers: { 'content-type': 'image/png' } });
    Object.defineProperty(response, 'url', { value: url }); return response;
  } });
  const start = performance.now();
  const result = await service.handle({ type: 'prepareImages', urls }, page);
  t.diagnostic(`Three-image elapsed: ${(performance.now()-start).toFixed(1)} ms; peak requests: ${peak}`);
  assert.equal(peak, 3);
  assert.deepEqual(result.map(item => item.url), urls);
  result.forEach((item, index) => assert.equal(Buffer.from(item.dataUrl.split(',')[1], 'base64').toString(), 'original-bytes:' + urls[index]));
});

test('concurrent and repeated original-image requests share an unchanged cached result', async () => {
  let calls = 0;
  const { service } = setup({ fetch: async () => { calls++; await new Promise(resolve => setTimeout(resolve, 15)); return new Response('unchanged-original', { headers: { 'content-type': 'image/png' } }); } });
  const request = { type: 'prepareImages', urls: ['https://pbs.twimg.com/media/CACHE?format=png&name=orig'] };
  const [a,b] = await Promise.all([service.handle(request, page), service.handle(request, page)]);
  const c = await service.handle(request, page);
  assert.equal(calls, 1);
  assert.equal(a[0].dataUrl, b[0].dataUrl); assert.equal(a[0].dataUrl, c[0].dataUrl);
});

test('failed original-image requests are retriable and successful cache expires', async () => {
  let calls = 0, now = 1000;
  const { service } = setup({ now: () => now, fetch: async () => { calls++; if (calls===1) throw new Error('network'); return new Response('original', { headers: { 'content-type': 'image/png' } }); } });
  const request = { type: 'prepareImages', urls: ['https://pbs.twimg.com/media/TTL?format=png&name=orig'] };
  await assert.rejects(service.handle(request, page), /network/);
  await service.handle(request, page); await service.handle(request, page);
  assert.equal(calls, 2);
  now += 11 * 60 * 1000;
  await service.handle(request, page); assert.equal(calls, 3);
});

test('downloads start after request but complete only after browser completion event', async () => {
  const { service, calls, change } = setup();
  const request = { type: 'downloadMedia', postId: '123', media: [{ type: 'video', id: '11', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] };
  await service.handle(request, page);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(calls.length, 1);
  assert.equal((await service.handle({ type: 'getJobs' }, popup))[0].status, 'downloading');
  await service.handle(request, page);
  assert.equal(calls.length, 1);
  await change({ id: 1, state: { current: 'complete' } });
  assert.equal((await service.handle({ type: 'getJobs' }, popup))[0].status, 'complete');
});

test('completed GIF download exposes its local file URL for clipboard upgrades', async () => {
  const { service, api } = setup({ convert: async () => ({ ok: true, url: 'blob:chrome-extension://extension/gif' }) });
  api.downloads.search = async ({ id }) => [{ id, state: 'complete', exists: true, filename: 'C:\\Downloads\\X\\123_1.gif' }];
  await service.handle({ type: 'downloadMedia', format: 'gif', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] }, page);
  await new Promise(resolve => setTimeout(resolve, 30));
  const [job] = await service.handle({ type: 'getJobs' }, popup);
  assert.equal(job.status, 'complete');
  assert.equal(job.fileUrl, 'file:///C:/Downloads/X/123_1.gif');
});

test('interrupted download reports failure and cancellation is terminal', async () => {
  const { service, change } = setup();
  await service.handle({ type: 'downloadMedia', postId: '123', media: [{ type: 'video', url: 'https://video.twimg.com/ext_tw_video/11/a.mp4' }] }, page);
  await new Promise(resolve => setTimeout(resolve, 10));
  await change({ id: 1, state: { current: 'interrupted' }, error: { current: 'NETWORK_FAILED' } });
  const [job] = await service.handle({ type: 'getJobs' }, popup);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /NETWORK_FAILED/);
  await service.handle({ type: 'cancelJob', jobId: job.id }, popup);
  assert.equal((await service.handle({ type: 'getJobs' }, popup))[0].status, 'cancelled');
});

test('failed GIF conversion never downloads a fake GIF; explicit fallback uses mp4', async () => {
  const { service, calls } = setup({ convert: async () => { throw new Error('转换超时'); } });
  await service.handle({ type: 'downloadMedia', postId: '123', media: [{ type: 'animated_gif', url: 'https://video.twimg.com/tweet_video/ABC.mp4' }] }, page);
  await new Promise(resolve => setTimeout(resolve, 10));
  const [job] = await service.handle({ type: 'getJobs' }, popup);
  assert.equal(job.status, 'failed');
  assert.equal(calls.length, 0);
  await service.handle({ type: 'retryMp4', jobId: job.id }, popup);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.match(calls[0].filename, /\.mp4$/);
});

test('late conversion result after cancel and retry cannot start the cancelled GIF download', async () => {
  let finish;
  const { service, calls } = setup({ convert: async message => message.type === 'convertGif' ? new Promise(resolve => { finish = resolve; }) : { ok: true } });
  await service.handle({ type: 'downloadMedia', postId: '123', media: [{ type: 'animated_gif', url: 'https://video.twimg.com/tweet_video/ABC.mp4' }] }, page);
  await new Promise(resolve => setTimeout(resolve, 10));
  const [job] = await service.handle({ type: 'getJobs' }, popup);
  await service.handle({ type: 'cancelJob', jobId: job.id }, popup);
  await service.handle({ type: 'retryMp4', jobId: job.id }, popup);
  finish({ ok: true, url: 'blob:chrome-extension://extension/late' });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(calls.length, 1);
  assert.match(calls[0].filename, /\.mp4$/);
});


const originalUrl = id => `https://pbs.twimg.com/media/${id}?format=png&name=orig`;
const imageResponse = (size = 10) => new Response(new Uint8Array(size), { headers: { 'content-type': 'image/png' } });
const tick = () => new Promise(resolve => setImmediate(resolve));

test('original reads bypass disk cache and owner release forces a fresh read', async () => {
  const calls = [];
  const { service } = setup({ fetch: async (url, options) => { calls.push(options); return imageResponse(); } });
  const request = { type: 'prepareImages', owner: 'first', urls: [originalUrl('OWNER')] };
  await service.handle(request, page);
  assert.equal(calls[0].cache, 'no-store');
  await service.handle({ type: 'releaseImages', owner: 'first' }, page);
  await service.handle(request, page);
  assert.equal(calls.length, 2);
});

test('prefetch returns successful subset, skips oversized images, and clicks keep original bytes', async () => {
  const { service } = setup({ fetch: async url => {
    if (url.includes('/FAIL?')) throw new Error('network');
    return imageResponse(url.includes('/BIG?') ? 4 * 1024 ** 2 : 10);
  } });
  const urls = ['OK', 'FAIL', 'BIG'].map(originalUrl);
  const prefetched = await service.handle({ type: 'prefetchImages', owner: 'prefetch', urls }, page);
  assert.deepEqual(prefetched.map(image => image.url), [urls[0]]);
  const clicked = await service.handle({ type: 'prepareImages', owner: 'prefetch', urls: [urls[2]] }, page);
  assert.equal(clicked[0].size, 4 * 1024 ** 2);
});

test('releasing one of two tabs preserves shared fetch, releasing last aborts and prevents late cache insertion', async () => {
  let complete, signal, calls = 0;
  const { service } = setup({ fetch: async (url, options) => { calls++; signal = options.signal; return new Promise(resolve => { complete = resolve; }); } });
  const message = { type: 'prepareImages', owner: 'shared', urls: [originalUrl('SHARED')] };
  const other = { ...page, tab: { id: 8 } };
  const first = service.handle(message, page); first.catch(() => {});
  const second = service.handle(message, other); second.catch(() => {});
  await tick();
  await service.handle({ type: 'releaseImages', owner: 'shared' }, page);
  assert.equal(signal.aborted, false);
  await service.handle({ type: 'releaseImages', owner: 'shared' }, other);
  assert.equal(signal.aborted, true);
  complete(imageResponse());
  await assert.rejects(first); await assert.rejects(second);
  const fresh = service.handle(message, other);
  await tick();
  assert.equal(calls, 2);
  complete(imageResponse()); await fresh;
});

test('foreground work passes queued prefetch and speculative requests never overlap', async () => {
  const started = [], finishes = [];
  const { service } = setup({ fetch: async url => { started.push(url); return new Promise(resolve => finishes.push(() => resolve(imageResponse()))); } });
  const prefetched = service.handle({ type: 'prefetchImages', owner: 'auto', urls: ['S1','S2','S3'].map(originalUrl) }, page);
  await tick();
  assert.equal(started.length, 1);
  const clicked = service.handle({ type: 'prepareImages', owner: 'click', urls: ['C1','C2','C3'].map(originalUrl) }, page);
  await tick();
  assert.deepEqual(started.map(url => /media\/(.*?)\?/.exec(url)[1]), ['S1','C1','C2']);
  finishes.shift()(); await tick();
  assert.equal(started[3], originalUrl('C3'));
  while (finishes.length || started.length < 6) { finishes.shift()?.(); await tick(); }
  await Promise.all([prefetched, clicked]);
});

test('release cancels queued originals and document identity isolates stale cleanup', async () => {
  const started = [], finishes = [];
  const { service } = setup({ fetch: async url => { started.push(url); return new Promise(resolve => finishes.push(() => resolve(imageResponse()))); } });
  const oldPage = { ...page, documentId: 'old' }, newPage = { ...page, documentId: 'new' };
  const first = service.handle({ type: 'prepareImages', owner: 'owner', urls: ['Q1','Q2','Q3','Q4'].map(originalUrl) }, oldPage); first.catch(() => {});
  await tick();
  await service.handle({ type: 'releaseImages', owner: 'owner' }, oldPage);
  finishes.splice(0).forEach(finish => finish()); await assert.rejects(first); await tick();
  assert.equal(started.length, 3);
  const fresh = service.handle({ type: 'prepareImages', owner: 'owner', urls: [originalUrl('NEW')] }, newPage);
  await tick();
  await service.handle({ type: 'releaseImages', owner: 'owner' }, oldPage);
  finishes.shift()(); assert.equal((await fresh).length, 1);
});

test('a released prefetch operation returns no earlier partial images', async () => {
  let finish;
  const { service } = setup({ fetch: async url => url.includes('/FAST?') ? imageResponse() : new Promise(resolve => { finish = resolve; }) });
  const result = service.handle({ type: 'prefetchImages', owner: 'hidden', urls: ['FAST','SLOW'].map(originalUrl) }, page);
  await tick();
  await service.handle({ type: 'releaseImages', owner: 'hidden' }, page);
  finish(imageResponse());
  assert.deepEqual(await result, []);
});

test('owner ports and tab close release originals without removing another tab cache ownership', async () => {
  let count = 0, disconnect;
  const { service, connect, removeTab } = setup({ fetch: async () => { count++; return imageResponse(); } });
  const port = { name: 'xCopyImages:portOwner', sender: page, onDisconnect: { addListener(fn) { disconnect = fn; } }, disconnect() { throw new Error('unexpected disconnect'); } };
  connect(port);
  const message = { type: 'prepareImages', owner: 'portOwner', urls: [originalUrl('PORT')] };
  const other = { ...page, tab: { id: 8 } };
  await service.handle(message, page); await service.handle(message, other);
  disconnect(); await service.handle(message, other); assert.equal(count, 1);
  removeTab(8);
  await service.handle(message, page); assert.equal(count, 2);
});

test('keepUrls prunes only this owner and rejects invalid owner identities', async () => {
  let count = 0;
  const { service } = setup({ fetch: async () => { count++; return imageResponse(); } });
  const urls = ['KEEP','DROP'].map(originalUrl);
  await service.handle({ type: 'prepareImages', owner: 'owner', urls }, page);
  await service.handle({ type: 'releaseImages', owner: 'owner', keepUrls: [urls[0]] }, page);
  await service.handle({ type: 'prepareImages', owner: 'owner', urls }, page);
  assert.equal(count, 3);
  for (const owner of ['', '../bad', 'a'.repeat(101), {}]) await assert.rejects(service.handle({ type: 'prefetchImages', owner, urls }, page), /所有者/);
});

test('cache expires proactively by 120 seconds without another image request', async () => {
  let time = 1000, nextId = 0, count = 0;
  const timers = new Map();
  const { service } = setup({ now: () => time,
    setTimeout: (fn, delay) => { const id = ++nextId; timers.set(id, { fn, due: time + delay }); return id; },
    clearTimeout: id => timers.delete(id), fetch: async () => { count++; return imageResponse(); } });
  const message = { type: 'prepareImages', urls: [originalUrl('EXPIRY')] };
  await service.handle(message, page);
  assert.equal(timers.size, 1);
  const [[id, timer]] = timers; assert.ok(timer.due <= time + 120000);
  time += 120000; timers.delete(id); timer.fn();
  assert.equal(timers.size, 0);
  await service.handle(message, page); assert.equal(count, 2);
});

test('encoded cache stays below16MiB and prefetch response below8MiB', async () => {
  let count = 0;
  const { service } = setup({ fetch: async () => { count++; return imageResponse(2 * 1024 ** 2); } });
  const urls = ['CAP1','CAP2','CAP3','CAP4'].map(originalUrl);
  const result = await service.handle({ type: 'prefetchImages', owner: 'budget', urls }, page);
  assert.ok(result.reduce((sum, image) => sum + image.dataUrl.length * 2, 0) <= 8 * 1024 ** 2);
  assert.equal(result.length, 1);
  await service.handle({ type: 'prepareImages', owner: 'budget', urls: [urls[0]] }, page);
  assert.equal(count, 5, 'four encoded2MiB originals exceed16MiB and evict the oldest');
});

test('a click promotes an active prefetch to the full original size allowance', async () => {
  let deliver, count = 0;
  const { service } = setup({ fetch: async () => { count++; return new Response(new ReadableStream({ start(controller) { deliver = () => { controller.enqueue(new Uint8Array(4 * 1024 ** 2)); controller.close(); }; } }), { headers: { 'content-type': 'image/png' } }); } });
  const urls = [originalUrl('PROMOTE')];
  const auto = service.handle({ type: 'prefetchImages', owner: 'auto', urls }, page);
  await tick();
  const click = service.handle({ type: 'prepareImages', owner: 'click', urls }, page);
  await tick(); deliver();
  assert.equal((await click)[0].size, 4 * 1024 ** 2);
  assert.deepEqual(await auto, []);
  assert.equal(count, 1);
});

test('foreground cache eviction does not cancel an otherwise valid multi-image copy', async () => {
  const { service } = setup({ fetch: async () => imageResponse(4 * 1024 ** 2) });
  const result = await service.handle({ type: 'prepareImages', owner: 'batch', urls: ['FULL1','FULL2','FULL3'].map(originalUrl) }, page);
  assert.deepEqual(result.map(image => image.size), Array(3).fill(4 * 1024 ** 2));
  for (const image of result) assert.equal(Buffer.from(image.dataUrl.split(',')[1], 'base64').length, 4 * 1024 ** 2);
});

test('a just-failed speculative size read cannot poison a foreground retry', async () => {
  let count = 0, click;
  const urls = [originalUrl('RETRYBIG')];
  const { service } = setup({ fetch: async () => {
    count++;
    if (count === 1) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(4 * 1024 ** 2)); }, cancel() {
      click = service.handle({ type: 'prepareImages', owner: 'click', urls }, page);
    } }), { headers: { 'content-type': 'image/png' } });
    return imageResponse(4 * 1024 ** 2);
  } });
  await service.handle({ type: 'prefetchImages', owner: 'auto', urls }, page);
  assert.equal((await click)[0].size, 4 * 1024 ** 2);
  assert.equal(count, 2);
});

test('speculative pending work is bounded and releases all queued requests promptly', async () => {
  let calls = 0, finished = 0;
  const { service } = setup({ fetch: async () => { calls++; return new Promise(() => {}); } });
  const operations = Array.from({ length: 40 }, (_, index) => service.handle({ type: 'prefetchImages', owner: 'bounded', urls: [originalUrl('BOUND' + index)] }, page).then(images => { finished++; return images; }));
  await tick();
  assert.equal(calls, 1);
  assert.equal(finished, 8, 'at most32 speculative requests are pending');
  await service.handle({ type: 'releaseImages', owner: 'bounded' }, page);
  assert.ok((await Promise.all(operations)).every(images => !images.length));
  assert.equal(calls, 1);
});

test('foreground pending work is bounded at64 including running requests', async () => {
  let calls = 0, rejected = 0;
  const { service } = setup({ fetch: async () => { calls++; return new Promise(() => {}); } });
  const operations = Array.from({ length: 65 }, (_, index) => service.handle({ type: 'prepareImages', owner: 'bounded', urls: [originalUrl('FRONT' + index)] }, page).catch(error => { rejected++; return error; }));
  await tick();
  assert.equal(calls, 3);
  assert.equal(rejected, 1);
  await service.handle({ type: 'releaseImages', owner: 'bounded' }, page);
  await Promise.all(operations);
  assert.equal(calls, 3);
});

test('invalid image responses stop their underlying network read', async () => {
  let aborted = false;
  const { service } = setup({ fetch: async (url, options) => {
    options.signal.addEventListener('abort', () => { aborted = true; });
    return new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'text/html' } });
  } });
  await assert.rejects(service.handle({ type: 'prepareImages', urls: [originalUrl('INVALID')] }, page));
  assert.equal(aborted, true);
});

test('cache retains at most24 originals even when every encoded image is tiny', async () => {
  let calls = 0;
  const { service } = setup({ fetch: async () => { calls++; return imageResponse(); } });
  const urls = Array.from({ length: 25 }, (_, index) => originalUrl('SMALL' + index));
  await service.handle({ type: 'prepareImages', owner: 'many', urls: urls.slice(0, 16) }, page);
  await service.handle({ type: 'prepareImages', owner: 'many', urls: urls.slice(16) }, page);
  await service.handle({ type: 'prepareImages', owner: 'many', urls: [urls[0]] }, page);
  assert.equal(calls, 26);
});

test('30 second original timeout aborts the fetch and cannot insert a late result', async () => {
  let time = 0, nextId = 0, finish, calls = 0, signal;
  const timers = new Map();
  const { service } = setup({ now: () => time,
    setTimeout: (fn, delay) => { const id = ++nextId; timers.set(id, { fn, due: time + delay }); return id; },
    clearTimeout: id => timers.delete(id), fetch: async (url, options) => { calls++; signal = options.signal; return new Promise(resolve => { finish = resolve; }); } });
  const message = { type: 'prepareImages', owner: 'timeout', urls: [originalUrl('TIMEOUT')] };
  const result = service.handle(message, page); result.catch(() => {});
  await tick();
  const [[id, timer]] = timers; assert.equal(timer.due, 30000);
  time = timer.due; timers.delete(id); timer.fn();
  await assert.rejects(result, /超时/); assert.equal(signal.aborted, true);
  finish(imageResponse()); await tick();
  const fresh = service.handle(message, page); await tick();
  assert.equal(calls, 2); finish(imageResponse()); await fresh;
});

test('releasing a batch promptly rejects its consumer while another tab continues the shared fetch', async () => {
  let finishShared, signal, calls = 0;
  const { service } = setup({ fetch: async (url, options) => {
    calls++;
    if (url.includes('/EARLY?')) return imageResponse(1024);
    signal = options.signal;
    return new Promise(resolve => { finishShared = resolve; });
  } });
  const shared = originalUrl('WAITSHARED');
  let firstSettled = false, secondSettled = false;
  const first = service.handle({ type: 'prepareImages', owner: 'departing', urls: [originalUrl('EARLY'), shared] }, page);
  first.catch(() => { firstSettled = true; });
  const second = service.handle({ type: 'prepareImages', owner: 'remaining', urls: [shared] }, { ...page, tab: { id: 8 } });
  second.then(() => { secondSettled = true; });
  await tick();
  await service.handle({ type: 'releaseImages', owner: 'departing' }, page);
  await tick();
  assert.equal(firstSettled, true, 'the departing batch must release its completed image without waiting for the shared network read');
  assert.equal(secondSettled, false);
  assert.equal(signal.aborted, false);
  finishShared(imageResponse());
  await assert.rejects(first, /取消/);
  assert.equal((await second)[0].url, shared);
  assert.equal(calls, 2);
});

test('clearing keepUrls preserves the connected owner registration for later requests', async () => {
  let disconnect, calls = 0;
  const { service, connect } = setup({ fetch: async () => { calls++; return imageResponse(); } });
  connect({ name: 'xCopyImages:reusable', sender: page, onDisconnect: { addListener(fn) { disconnect = fn; } }, disconnect() {} });
  const message = { type: 'prepareImages', owner: 'reusable', urls: [originalUrl('REUSABLE')] };
  await service.handle(message, page);
  await service.handle({ type: 'releaseImages', owner: 'reusable', keepUrls: [] }, page);
  await service.handle(message, page);
  assert.equal(calls, 2);
  disconnect();
  await service.handle(message, page);
  assert.equal(calls, 3, 'the original port must still release the reused owner');
});
