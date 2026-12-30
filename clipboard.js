(function (root) {
  "use strict";
  const core = typeof module !== "undefined" && module.exports ? require("./core.js") : root.XCopyCore;
  // QQ truncates a pasted rich-text record at about 16 MiB. Above this bound,
  // save originals locally and reference them by file path instead of Base64.
  const INLINE_HTML_LIMIT = 16 * 1024 ** 2 - 128 * 1024;
  // Keep individual src attributes within Chromium's cross-process URL limit.
  const INLINE_URL_LIMIT = 2 * 1024 ** 2;
  const maxPixels = 120000000;
  async function stageImages(images, onStage) {
    const urls = images.map(image => image?.url);
    if (urls.some(url => typeof url !== 'string' || !url)) throw new Error('原图地址缺失，无法保存本地副本');
    if (!globalThis.chrome?.runtime?.sendMessage) throw new Error('扩展后台不可用，无法保存原图副本');
    onStage?.();
    async function sendStage(phase, fields) {
      const response = await chrome.runtime.sendMessage({ type: 'stageClipboardImages', phase, ...fields });
      if (!response?.ok) throw new Error(response?.error || '保存原图副本失败');
      return response.data;
    }
    const { batchId } = await sendStage('begin', { urls }) || {};
    if (typeof batchId !== 'string') throw new Error('原图副本返回无效');
    try {
      // Keep each message below Chrome's limit even for 80 MiB profile batches.
      for (const [index, { dataUrl, merged }] of images.entries()) {
        await sendStage('append', { batchId, index, dataUrl, ...(merged && { merged:true }) });
      }
      const data = await sendStage('finish', { batchId });
      if (data?.batchId !== batchId || !Array.isArray(data.fileUrls) || data.fileUrls.length !== urls.length) {
        throw new Error('原图副本返回无效');
      }
      return data;
    } catch (error) {
      await sendStage('abort', { batchId }).catch(() => {});
      throw error;
    }
  }
  async function finishBatch(type, batchId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await chrome.runtime.sendMessage({ type, batchId });
        if (response?.ok) return true;
      } catch { /* The worker may be restarting. */ }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  }
  function inlineImagesTooLarge(data, buildPayload) {
    const images = data.images || [];
    if (images.some(image => !image?.fileUrl && image?.dataUrl?.length > INLINE_URL_LIMIT)) return true;
    const bytes = images.reduce((size, image) => size + (image?.fileUrl ? 0 : image?.dataUrl?.length || 0), 0);
    if (!bytes) return false;
    if (bytes > INLINE_HTML_LIMIT) return true;
    const base = buildPayload({ ...data, images: [] });
    // Reserve space for the image tags and the separator that precedes the source.
    return bytes + images.length * 160 + new Blob([base.html]).size > INLINE_HTML_LIMIT;
  }
  async function writePayload(data, buildPayload, limit, limitMessage) {
    let staged;
    try {
      const single = data.imagesOnly && data.images?.length === 1 && data.images[0].dataUrl ? data.images[0] : null;
      if (!data.mergedImage && !data.mergedImageFileUrl && inlineImagesTooLarge(data, buildPayload)) {
        // Converted GIFs are already local. Only stage inline images and keep
        // the two kinds interleaved in their original selection order.
        const inline = data.images.filter(image => !image.fileUrl && !image.savedFileUrl);
        if (inline.length) staged = await stageImages(inline, data.onStage);
        let next = 0;
        data = { ...data, images: data.images.map(image => ({ fileUrl:image.fileUrl || image.savedFileUrl || staged.fileUrls[next++] })) };
      }
      const payload = buildPayload(data);
      const formats = {
        ...(!data.imagesOnly && { 'text/plain': new Blob([payload.plain], { type: 'text/plain' }) }),
        'text/html': new Blob([payload.html], { type: 'text/html' })
      };
      if (formats['text/html'].size > limit) throw new Error(limitMessage);
      if (single) formats['image/png'] = await nativePng(single);
      data.beforeWrite?.();
      await navigator.clipboard.write([new ClipboardItem(formats)]);
    } catch (error) {
      if (staged) await finishBatch('releaseClipboardImages', staged.batchId);
      throw error;
    }
    return staged ? { confirmed: finishBatch('confirmClipboardImages', staged.batchId) } : undefined;
  }
  async function writeText(data) {
    if (data.mergedImage && !data.mergedImage.dataUrl?.startsWith('data:image/png;base64,')) throw new Error('合成图不是有效的 PNG，复制未完成');
    // 36 MiB PNG expands to 48 MiB Base64; reserve space for text and markup.
    return writePayload(data, core.buildClipboardPayload, data.mergedImage ? 50 * 1024 * 1024 : Infinity,
      '无损合图的图文数据超过 50 MiB 处理上限；请用普通点击分别复制原图');
  }
  async function writeProfile(data) {
    return writePayload(data, core.buildProfilePayload, 128 * 1024 * 1024,
      '所选图文数据超过 128 MiB 处理上限，请少选几张原图');
  }
  function jpegDimensions(view, size) {
    if (view.getUint16(0) !== 0xffd8) return null;
    for (let offset = 2; offset + 4 < view.byteLength;) {
      if (view.getUint8(offset++) !== 0xff) return null;
      while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset++;
      if (offset + 2 >= view.byteLength) break;
      const marker = view.getUint8(offset++), length = view.getUint16(offset);
      if (marker === 0xda || marker === 0xd9 || length < 2 || offset + length > size) break;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 8 && offset + 7 < view.byteLength) {
        return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
      }
      offset += length;
    }
    return null;
  }
  function imageDimensions(dataUrl) {
    const match = /^data:image\/(png|jpeg|webp);base64,/.exec(dataUrl);
    if (!match) return null;
    const type = match[1], start = match[0].length, length = dataUrl.length - start;
    if (length < 48 || length % 4) return null;
    const size = length / 4 * 3 - (dataUrl.endsWith('==') ? 2 : Number(dataUrl.endsWith('=')));
    const prefix = atob(dataUrl.slice(start, start + (type === 'jpeg' ? 87384 : 48)));
    const bytes = Uint8Array.from(prefix, char => char.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    if (type === 'jpeg') {
      if (!atob(dataUrl.slice(-16)).endsWith('\xff\xd9')) return null;
      return jpegDimensions(view, size);
    }
    if (type === 'png') {
      const end = atob(dataUrl.slice(-24));
      if (size < 57 || !prefix.startsWith('\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR') ||
          !end.endsWith('\0\0\0\0IEND\xaeB\x60\x82')) return null;
      return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    if (!prefix.startsWith('RIFF') || prefix.slice(8, 12) !== 'WEBP' || view.getUint32(4, true) + 8 !== size) return null;
    const chunkSize = view.getUint32(16, true);
    if (20 + chunkSize + (chunkSize % 2) > size) return null;
    switch (prefix.slice(12, 16)) {
      case 'VP8 ':
        if (chunkSize < 10 || (bytes[20] & 1) || prefix.slice(23, 26) !== '\x9d\x01\x2a') return null;
        return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      case 'VP8L': {
        if (chunkSize < 5 || bytes[20] !== 0x2f || (bytes[24] >> 5)) return null;
        const dimensions = view.getUint32(21, true);
        return { width: (dimensions & 0x3fff) + 1, height: ((dimensions >> 14) & 0x3fff) + 1 };
      }
      case 'VP8X':
        if (chunkSize !== 10) return null;
        return { width: (view.getUint32(23, true) >>> 8) + 1, height: (view.getUint32(26, true) >>> 8) + 1 };
      default: return null;
    }
  }
  async function inspectImages(images) {
    const result = [];
    for (const image of images) {
      let dimensions;
      try { dimensions = imageDimensions(image.dataUrl); } catch { /* Decode unfamiliar or malformed headers below. */ }
      if (!dimensions?.width || !dimensions.height) {
        const blob = await (await fetch(image.dataUrl)).blob();
        const bitmap = await createImageBitmap(blob);
        dimensions = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
      }
      if (!dimensions.width || !dimensions.height || dimensions.width * dimensions.height > maxPixels) throw new Error('原图尺寸超过剪贴板处理上限');
      result.push({ ...image, ...dimensions });
    }
    return result;
  }
  async function nativePng(image) {
    const source = await (await fetch(image.dataUrl)).blob();
    let png = source;
    if (source.type !== 'image/png') {
      const bitmap = await createImageBitmap(source);
      try {
        if (bitmap.width * bitmap.height > maxPixels) throw new Error('原图尺寸超过剪贴板处理上限');
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        canvas.getContext('2d').drawImage(bitmap, 0, 0);
        png = await canvas.convertToBlob({ type: 'image/png' });
      } finally { bitmap.close(); }
    }
    return png;
  }
  async function writeImage(image) {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': await nativePng(image) })]);
  }
  async function upgradeGifClipboard(data) {
    const payload = core.buildClipboardPayload(data);
    const response = await chrome.runtime.sendMessage({ type: 'upgradeGifClipboard', ...payload });
    if (!response?.ok) throw new Error(response?.error || '无法将 GIF 加入剪贴板');
    return response.data === true;
  }
  const api = { writeText, writeProfile, writeImage, inspectImages, upgradeGifClipboard };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.XCopyClipboard = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
