import { FFmpeg } from './vendor/ffmpeg/index.js';
const media = globalThis.XCopyMedia, gif = globalThis.XCopyGif;
const blobs = new Map();
const conversionResults = new Map();
let active = null;
function notify(jobId, stage) {
  chrome.runtime.sendMessage({ type: 'conversionHeartbeat', jobId, stage }).catch(() => {});
}
function release(jobId) {
  const value = blobs.get(jobId);
  if (value) { URL.revokeObjectURL(value.url); clearTimeout(value.timer); blobs.delete(jobId); }
}
async function downloadInput(url, signal) {
  if (!media.validVideoUrl(url)) throw new Error('动图 MP4 地址无效');
  const response = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!response.ok || (response.url && !media.validVideoUrl(response.url))) throw new Error(`读取动图原视频失败（HTTP ${response.status}）`);
  if (Number(response.headers.get('content-length')) > gif.limits.input) { await response.body?.cancel(); throw new Error('动图原视频超过 128 MiB'); }
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > gif.limits.input) { await reader.cancel(); throw new Error('动图原视频超过 128 MiB'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}
async function probe(ffmpeg, filename, output) {
  // Read stored GIF timings: the demuxer's default replaces 10 ms delays
  // with 100 ms and would incorrectly reject preserved 60 fps timestamps.
  const isGif = filename.endsWith('.gif');
  const timing = isGif ? ['-min_delay', '0'] : ['-read_intervals', '%+#' + gif.maxSamples];
  const entries = 'stream=width,height,avg_frame_rate,r_frame_rate,duration,duration_ts,time_base,nb_frames:format=duration';
  const code = await ffmpeg.ffprobe(['-v', 'error', ...timing, '-select_streams', 'v:0', '-show_entries', entries + (isGif ? '' : ':packet=pts,dts'), '-of', 'json', '-o', output, filename], 20000);
  let result;
  try { result = await ffmpeg.readFile(output, 'utf8'); }
  catch { throw new Error(`无法读取视频信息（FFprobe 返回 ${code}，没有输出文件）`); }
  return gif.parseProbeOutput(code, result);
}
async function mosaicPlan(ffmpeg, signal, info, settings) {
  let total = info.size, first = true;
  const inputs = [];
  for (const tile of settings.tiles) {
    signal.throwIfAborted();
    const name = 'tile' + inputs.length;
    if (tile.type === 'photo') {
      if (media.originalImageUrl(tile.url) !== tile.url) throw new Error('合图原图地址无效');
      const blob = await originalBlob(tile.url, signal);
      total += blob.size;
      if (total > gif.limits.input) throw new Error('合成素材合计超过 128 MiB');
      const bitmap = await createImageBitmap(blob);
      const file = name + (blob.type === 'image/png' ? '.png' : '.jpg');
      inputs.push({ width: bitmap.width, height: bitmap.height, file });
      bitmap.close();
      await ffmpeg.writeFile(file, new Uint8Array(await blob.arrayBuffer()));
    } else if (first) {
      inputs.push({ ...info, file: 'input.mp4' });
      first = false;
    } else {
      const bytes = await downloadInput(tile.url, signal);
      const size = bytes.length, file = name + '.mp4';
      total += size;
      if (total > gif.limits.input) throw new Error('合成素材合计超过 128 MiB');
      await ffmpeg.writeFile(file, bytes);
      inputs.push({ ...gif.parseProbe(await probe(ffmpeg, file, name + '.json'), size), file });
    }
  }
  const layout = globalThis.XCopyImageMerge.chooseLayout(inputs, settings.columns);
  return gif.renderPlan(inputs, layout, settings);
}
export async function convertGif({ jobId, url, testBytes, gifMode = 'slim', settings }) {
  if (active) throw new Error('已有 GIF 正在转换，请稍候');
  if (!gif.modes.includes(gifMode)) throw new Error('GIF 模式无效');
  const ffmpeg = new FFmpeg(), controller = new AbortController();
  const logs = [];
  ffmpeg.on('log', ({ message }) => { logs.push(message); if (logs.length > 14) logs.shift(); });
  let stage = '读取动图原视频', timedOut = false;
  active = { jobId, ffmpeg, controller };
  const heartbeat = setInterval(() => notify(jobId, stage), 15000);
  const timer = setTimeout(() => { timedOut = true; controller.abort(); ffmpeg.terminate(); }, gif.limits.timeout);
  try {
    notify(jobId, stage);
    // testBytes is used by the isolated extension QA page; runtime callers cannot supply it.
    const bytes = testBytes || await downloadInput(url, controller.signal);
    if (bytes.length > gif.limits.input) throw new Error('动图原视频超过 128 MiB');
    const size = bytes.length;
    stage = '加载随扩展打包的 GIF 编码器'; notify(jobId, stage);
    await ffmpeg.load({ classWorkerURL: chrome.runtime.getURL('vendor/ffmpeg/worker.js'), coreURL: chrome.runtime.getURL('vendor/core/ffmpeg-core.js'), wasmURL: chrome.runtime.getURL('vendor/core/ffmpeg-core.wasm') });
    await ffmpeg.writeFile('input.mp4', bytes);
    const info = gif.parseProbe(await probe(ffmpeg, 'input.mp4', 'input.json'), size);
    let window, analyzed = false;
    if (gifMode === 'compact') {
      stage = '识别片头黑幕和重复画面'; notify(jobId, stage);
      try {
        const code = await ffmpeg.exec(gif.sampleArguments('input.mp4', 'analysis.rgb'), 120000);
        if (code !== 0) throw new Error('无法取样');
        const timelineCode = await ffmpeg.ffprobe(gif.timelineArguments('input.mp4', 'timeline.json'), 120000);
        if (timelineCode !== 0 && timelineCode !== -1) throw new Error('无法读取帧时序');
        // This WASM build can keep show_packets enabled after the input probe.
        const report = JSON.parse(await ffmpeg.readFile('timeline.json', 'utf8'));
        const timeline = report.frames ?? report.packets_and_frames.filter(entry => entry.type === 'frame');
        const sampleTimes = timeline.map(frame => Number(frame.best_effort_timestamp_time));
        const candidate = gif.compactWindow(await ffmpeg.readFile('analysis.rgb'), sampleTimes);
        if (candidate) {
          const timing = gif.compactTiming(sampleTimes, candidate, info.duration);
          if (timing) window = { ...candidate, ...timing, blackSeconds: sampleTimes[candidate.startFrame] - sampleTimes[0] };
        }
        analyzed = true;
      } catch (error) {
        if (controller.signal.aborted) throw error;
        // If sampling fails, encode the full GIF with source dimensions and timing.
      } finally {
        await ffmpeg.deleteFile('analysis.rgb').catch(() => {});
        await ffmpeg.deleteFile('timeline.json').catch(() => {});
      }
    }
    let plan;
    if (gifMode === 'mosaic') {
      stage = '读取切片并对齐动图时序'; notify(jobId, stage);
      plan = await mosaicPlan(ffmpeg, controller.signal, info, settings);
    } else if (gifMode === 'custom') {
      plan = gif.renderPlan([{ ...info, file: 'input.mp4' }], info, settings);
    }
    const paletteArgs = plan?.palette || gif.paletteArguments('input.mp4', gifMode, window);
    const outputArgs = plan?.output || gif.argumentsFor('input.mp4', 'output.gif', gifMode, window, info.finalDelay);
    stage = gifMode === 'slim' ? '分析瘦身 GIF 的调色板' : '分析原视频色彩'; notify(jobId, stage);
    const paletteCode = await ffmpeg.exec(paletteArgs, gif.limits.timeout);
    if (paletteCode !== 0) throw new Error('GIF 调色板生成失败');
    stage = plan ? '制作 GIF · ' + settings.colors + ' 色 · ' + Number(plan.fps.toFixed(2)) + ' fps' :
      gifMode === 'source' ? '按原尺寸和源帧率制作 GIF' :
      gifMode === 'compact' ? '按原尺寸和帧时序制作精简 GIF' : `制作瘦身 GIF：${gif.preset.fps} fps / 最宽 ${gif.preset.maxWidth} px / ${gif.preset.colors} 色`;
    notify(jobId, stage);
    const code = await ffmpeg.exec(outputArgs, gif.limits.timeout);
    if (code !== 0) throw new Error('GIF 转换失败或超过处理时间');
    const output = await ffmpeg.readFile('output.gif');
    if (output.length >= gif.limits.output || output[output.length - 1] !== 0x3b) throw new Error('GIF 超过 256 MiB 或输出不完整，请下载原始 MP4');
    const resultInfo = await probe(ffmpeg, 'output.gif', 'output.json');
    const duration = Number(resultInfo.streams?.[0]?.duration || resultInfo.format?.duration);
    const outputFps = plan?.fps ?? (gifMode === 'slim' ? gif.preset.fps : info.fps);
    const frames = Number(resultInfo.streams?.[0]?.nb_frames) || 0;
    if (!Number.isFinite(duration) || (window
      ? Math.abs(duration - window.duration) > .011 || frames !== window.endFrame - window.startFrame
      : Math.abs(duration - (plan?.duration ?? info.duration)) > Math.max(0.2, 2 / outputFps))) throw new Error('GIF 时长校验未通过，请下载原始 MP4');
    const blobUrl = URL.createObjectURL(new Blob([output], { type: 'image/gif' }));
    release(jobId);
    const expires = setTimeout(() => release(jobId), 30 * 60 * 1000);
    blobs.set(jobId, { url: blobUrl, timer: expires });
    return { ok: true, url: blobUrl, size: output.length, width: Number(resultInfo.streams?.[0]?.width), height: Number(resultInfo.streams?.[0]?.height),
      duration, frames, ...(gifMode === 'compact' && { compaction: {
        analyzed, inputDuration: info.duration, outputDuration: duration,
        blackSeconds: window?.blackSeconds || 0, repeated: window?.repeated === true
      } }) };
  } catch (error) {
    if (timedOut) throw new Error('GIF 转换超过 10 分钟，请下载原始 MP4');
    if (controller.signal.aborted) throw new Error('GIF 转换已取消');
    const details = logs.filter(line => line.trim() !== 'Aborted()').slice(-4).join(' ').slice(-500);
    throw new Error(`${error?.message || String(error)}${details ? `（${details}）` : ''}`);
  } finally {
    clearTimeout(timer); clearInterval(heartbeat); ffmpeg.terminate(); active = null;
  }
}
const maxImageBytes = 16 * 1024 ** 2;

async function originalBlob(url, signal) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, 30000);
  try { return await fetchMergeBlob(url, controller.signal); }
  catch (error) {
    if (controller.signal.aborted && !signal.aborted) throw new Error('读取合图原图超时，请重试');
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

async function fetchMergeBlob(url, signal) {
  const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`原图请求失败（HTTP ${response.status}）`);
  }
  if (response.url && (media.originalImageUrl(response.url) !== url || new URL(response.url).searchParams.get('name') !== 'orig')) {
    await response.body?.cancel();
    throw new Error('原图请求发生了意外跳转，未接受缩略图');
  }
  const mime = (response.headers.get('content-type') || '').split(';')[0].trim();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime) || !response.body) {
    await response.body?.cancel();
    throw new Error('服务器没有返回可合成的原图');
  }
  const reader = response.body.getReader(), parts = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxImageBytes) {
        await reader.cancel();
        throw new Error('单张合图原图超过 16 MiB');
      }
      parts.push(value);
    }
    return new Blob(parts, { type: mime });
  } finally { reader.releaseLock(); }
}

async function readMergeOriginals(urls) {
  if (!Array.isArray(urls) || urls.length < 2 || urls.length > media.MAX_MEDIA ||
      urls.some(url => !url || media.originalImageUrl(url) !== url)) throw new Error('合图原图列表无效');
  const controller = new AbortController();
  try {
    const originals = new Array(urls.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(3, urls.length) }, async () => {
      while (next < urls.length) {
        const index = next++;
        originals[index] = await originalBlob(urls[index], controller.signal);
      }
    }));
    return originals;
  } catch (error) {
    controller.abort();
    throw error;
  }
}

let mergeActive = false;
async function createMergedFile(urls, jobId, columns) {
  if (mergeActive) throw new Error('已有合图正在处理，请稍候');
  mergeActive = true;
  const heartbeat = setInterval(() => chrome.runtime.sendMessage({ type: 'mergeHeartbeat' }).catch(() => {}), 15000);
  try {
    const originals = await readMergeOriginals(urls);
    return await mergeInWorker(originals, jobId, columns);
  } finally {
    mergeActive = false;
    clearInterval(heartbeat);
  }
}
function mergeInWorker(originals, jobId, columns) {
  const worker = new Worker('merge-worker.js');
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(null, '合图处理超时，请重试'), 90000);
    function finish(result, error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      if (error) { reject(new Error(error)); return; }
      try {
        if (result?.blob?.type !== 'image/png') throw new Error('合图 Worker 未生成 PNG');
        const url = URL.createObjectURL(result.blob);
        const expires = setTimeout(() => release(jobId), 3 * 60 * 1000);
        blobs.set(jobId, { url, timer: expires });
        resolve({ ok: true, url, size: result.blob.size, width: result.width, height: result.height });
      } catch (failure) { reject(failure); }
    }
    worker.onmessage = ({ data }) => finish(data, data?.error);
    worker.onerror = () => finish(null, '无法运行合图 Worker，请重试');
    try { worker.postMessage({ originals, columns }); }
    catch (error) { finish(null, error.message); }
  });
}

function upgradeGifClipboard({ plain, html }) {
  const input = document.createElement('textarea');
  document.body.append(input);
  input.select();
  let current;
  let written = false;
  function readClipboard(event) {
    event.preventDefault();
    current = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
  }
  function writeClipboard(event) {
    event.preventDefault();
    event.clipboardData.setData('text/plain', plain);
    event.clipboardData.setData('text/html', html);
    written = true;
  }
  document.addEventListener('paste', readClipboard, { once: true });
  try {
    document.execCommand('paste');
    if (current === undefined) throw new Error('无法检查当前剪贴板内容');
    if (current !== plain) return false;
    // Keep the ownership check and both format writes in one synchronous task.
    document.addEventListener('copy', writeClipboard, { once: true });
    if (!document.execCommand('copy') || !written) throw new Error('无法将 GIF 加入剪贴板');
    return true;
  } finally {
    document.removeEventListener('paste', readClipboard);
    document.removeEventListener('copy', writeClipboard);
    input.remove();
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== 'offscreen') return false;
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('background.js') && sender.url !== undefined) {
    respond({ ok: false, error: '转换请求来源无效' }); return false;
  }
  if (message.type === 'upgradeGifClipboard') {
    try { respond({ ok: true, written: upgradeGifClipboard(message) }); }
    catch (error) { respond({ ok: false, error: error.message }); }
    return false;
  }
  if (message.type === 'mergePng') {
    Promise.resolve().then(() => createMergedFile(message.urls, message.jobId, message.columns))
      .then(respond, error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message.type === 'convertGif') {
    const id = message.conversionId;
    if (typeof id !== 'string' || !id || id.length > 150 || conversionResults.has(id) || conversionResults.size >= 100) {
      respond({ ok: false, error: 'GIF 转换任务标识无效或任务过多' }); return false;
    }
    const entry = { result: { ok: true, pending: true } };
    const expire = () => { if (conversionResults.get(id) === entry) conversionResults.delete(id); };
    entry.timer = setTimeout(expire, gif.limits.timeout + 60000);
    entry.timer?.unref?.();
    conversionResults.set(id, entry);
    const finish = result => {
      entry.result = result;
      clearTimeout(entry.timer); entry.timer = setTimeout(expire, 5 * 60 * 1000); entry.timer?.unref?.();
    };
    respond({ ok: true, pending: true });
    void convertGif({ jobId: message.jobId, url: message.url, gifMode: message.gifMode, settings: message.settings }).then(finish, error => finish({ ok: false, error: error.message }));
    return false;
  }
  if (message.type === 'getConversionResult') {
    const entry = conversionResults.get(message.conversionId);
    if (!entry) { respond({ ok: false, error: 'GIF 转换任务不存在或已过期' }); return false; }
    respond(entry.result);
    if (!entry.result.pending) { clearTimeout(entry.timer); conversionResults.delete(message.conversionId); }
    return false;
  }
  if (message.type === 'releaseBlob') { release(message.jobId); respond({ ok: true }); return false; }
  if (message.type === 'cancelConversion') {
    if (active?.jobId === message.jobId) { active.controller.abort(); active.ffmpeg.terminate(); }
    release(message.jobId); respond({ ok: true }); return false;
  }
  respond({ ok: false, error: '转换操作无效' }); return false;
});
