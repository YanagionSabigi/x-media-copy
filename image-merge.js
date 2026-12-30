(function (root) {
  'use strict';
  const MAX_PIXELS = 120000000, MAX_SIDE = 32767, MAX_BYTES = 36 * 1024 * 1024;
  // One X post can carry twenty photos; merge all of them, matching QQ's limit.
  const MAX_TILES = 20;

  function validSize(width, height) {
    return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
      width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS;
  }
  function edgeDifference(a, b) {
    let total = 0;
    // Compare premultiplied colour over white, so invisible RGB is irrelevant.
    for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) {
      total += Math.abs((a[i + c] - 255) * a[i + 3] / 255 - (b[i + c] - 255) * b[i + 3] / 255);
    }
    return total / (a.length / 4 * 3 * 255);
  }
  // How much detail an edge carries. Flat margins or solid fills match anything,
  // so they must not be able to outvote seams that run through the artwork.
  function edgeDetail(edge, channel) {
    const count = edge.length / 4;
    if (!count) return 0;
    const values = new Float64Array(count);
    let mean = 0;
    for (let i = 0, pixel = 0; i < edge.length; i += 4, pixel++) {
      const alpha = edge[i + 3] / 255;
      const value = channel === undefined ? (edge[i] + edge[i + 1] + edge[i + 2]) / 3 : edge[i + channel];
      values[pixel] = 255 + (value - 255) * alpha;
      mean += values[pixel];
    }
    mean /= count;
    let variance = 0;
    for (let pixel = 0; pixel < count; pixel++) variance += (values[pixel] - mean) ** 2;
    return Math.min(1, Math.sqrt(variance / count) / 24);
  }
  function chooseLayout(tiles, fixedColumns) {
    if (!tiles.length || tiles.length > MAX_TILES) throw new Error(`合图需要 1–${MAX_TILES} 张静态图片`);
    if (tiles.some(tile => !validSize(tile.width, tile.height)) || tiles.reduce((area, tile) => area + tile.width * tile.height, 0) > MAX_PIXELS) {
      throw new Error('合成图片尺寸超过处理上限（1.2 亿像素、单边 32767 像素）');
    }
    const manual = fixedColumns !== undefined;
    if (manual && (!Number.isInteger(fixedColumns) || fixedColumns < 1 || tiles.length % fixedColumns)) {
      throw new Error('所选合图方式与图片数量不匹配');
    }
    const detail = !manual && tiles.map(tile => ({
      left: edgeDetail(tile.edges.left), right: edgeDetail(tile.edges.right),
      top: edgeDetail(tile.edges.top), bottom: edgeDetail(tile.edges.bottom)
    }));
    const layouts = [];
    // Attachments stay in post order. Allow up to 3% variation along a join:
    // independently exported slices can differ slightly in size. Pad at the
    // bottom/right instead of cropping or resampling any original pixels.
    for (let columns = 1; columns <= tiles.length; columns++) {
      if (tiles.length % columns || (manual && columns !== fixedColumns)) continue;
      const columnWidths = Array.from({ length: columns }, (_, col) =>
        Math.max(...tiles.filter((_, index) => index % columns === col).map(tile => tile.width)));
      const placements = []; let width = 0, height = 0, fits = true;
      let difference = 0, seams = 0, rawDifference = 0, rawSeams = 0, unverified = 0;
      const addSeam = (before, after, weight) => {
        const value = edgeDifference(before, after);
        rawDifference += value; rawSeams++;
        // A seam whose edges carry no detail proves nothing: exclude it from the
        // evidence and charge a fixed cost, so extra blank joins cannot make a
        // wrong layout look better than the real one.
        if (weight >= 0.25) { difference += value * weight; seams += weight; }
        else unverified++;
      };
      for (let start = 0; start < tiles.length; start += columns) {
        const row = tiles.slice(start, start + columns), rowHeight = Math.max(...row.map(tile => tile.height));
        if (!manual && row.some((tile, col) => tile.height < rowHeight * 0.97 || tile.width < columnWidths[col] * 0.97)) { fits = false; break; }
        width = columnWidths.reduce((sum, value) => sum + value, 0); let x = 0;
        for (let col = 0; col < columns; col++) {
          const index = start + col, tile = tiles[index];
          placements.push({ x, y: height }); x += columnWidths[col];
          if (manual) continue;
          if (col) addSeam(tiles[index - 1].edges.right, tile.edges.left, Math.min(detail[index - 1].right, detail[index].left));
          if (start) {
            const above = index - columns;
            addSeam(tiles[above].edges.bottom, tile.edges.top, Math.min(detail[above].bottom, detail[index].top));
          }
        }
        if (!fits) break;
        height += rowHeight;
      }
      if (fits && validSize(width, height)) {
        if (manual) return { width, height, placements };
        // Detail-free edges (white margins, solid fills) fall back to the plain
        // comparison so flat artwork keeps the old layout choice.
        const known = seams >= 0.5 ? difference / seams : (rawSeams ? rawDifference / rawSeams : 0);
        const unverifiedCost = rawSeams ? 0.04 * unverified / rawSeams : 0;
        const padding = 1 - tiles.reduce((area, tile) => area + tile.width * tile.height, 0) / (width * height);
        const score = known + unverifiedCost + padding + 0.005 * Math.abs(Math.log(width / height));
        layouts.push({ width, height, placements, score });
      }
    }
    if (manual) throw new Error('所选布局超过合图上限（1.2 亿像素、单边 32767 像素），请改选其他布局');
    if (!layouts.length) throw new Error('图片尺寸差异过大，或合成后超过处理上限（1.2 亿像素、单边 32767 像素）；请用普通点击分别复制');
    layouts.sort((a, b) => a.score - b.score);
    return layouts[0];
  }
  function edges(bitmap) {
    const canvas = new OffscreenCanvas(64, 64), ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('浏览器无法创建合图画布');
    const edge = (sx, sy, sw, sh, dw, dh) => {
      ctx.clearRect(0, 0, 64, 64);
      ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, dw, dh);
      return ctx.getImageData(0, 0, dw, dh).data;
    };
    try {
      return { left: edge(0, 0, 1, bitmap.height, 1, 64), right: edge(bitmap.width - 1, 0, 1, bitmap.height, 1, 64),
        top: edge(0, 0, bitmap.width, 1, 64, 1), bottom: edge(0, bitmap.height - 1, bitmap.width, 1, 64, 1) };
    } finally { canvas.width = canvas.height = 1; }
  }
  // In a profile batch unrelated works can be the same size. Require actual
  // detail and a close match at every join instead of always picking a layout.
  function detectSlices(tiles) {
    const n = tiles.length, matches = new Map();
    function seam(i, j, side, opposite) {
      const key = i + ':' + j + ':' + side;
      if (matches.has(key)) return matches.get(key);
      const a = tiles[i].edges[side], b = tiles[j].edges[opposite];
      // A hue gradient can have a constant mean intensity along the whole cut.
      const detail = Math.max(...[0,1,2].map(c => Math.min(edgeDetail(a,c), edgeDetail(b,c))));
      const diff = edgeDifference(a, b);
      const score = detail >= .45 && diff < .055 * detail ? 1 - diff : 0;
      matches.set(key, score);
      return score;
    }
    // Find disjoint contiguous groups while retaining unrelated originals.
    const best = Array(n + 1).fill(0), groups = [];
    for (let start = n - 1; start >= 0; start--) {
      best[start] = best[start + 1];
      groups[start] = { count:1 };
      for (let count = 2; count <= n - start; count++) {
        for (let columns = 1; columns <= count; columns++) {
          if (count % columns) continue;
          let score = 0, valid = true;
          for (let offset = 0; offset < count && valid; offset++) {
            const i = start + offset;
            if (offset % columns) {
              const weight = tiles[i-1].height === tiles[i].height && seam(i-1, i, 'right', 'left');
              if (!weight) valid = false;
              score += weight;
            }
            if (offset >= columns) {
              const weight = tiles[i-columns].width === tiles[i].width && seam(i-columns, i, 'bottom', 'top');
              if (!weight) valid = false;
              score += weight;
            }
          }
          if (!valid) continue;
          const width = tiles.slice(start, start + columns).reduce((sum, tile) => sum + tile.width, 0);
          let height = 0;
          for (let i = start; i < start + count; i += columns) height += tiles[i].height;
          if (!validSize(width, height)) continue;
          score += best[start + count];
          if (score > best[start]) { best[start] = score; groups[start] = {count, columns}; }
        }
      }
    }
    const result = [];
    for (let start = 0; start < n; start += groups[start].count) result.push({ start, ...groups[start] });
    return result;
  }
  async function mergeDetected(images, check = () => {}) {
    const tiles = [], originals = [], result = [];
    for (const image of images) {
      check();
      const blob = await (await fetch(image.dataUrl)).blob();
      originals.push(blob);
      const bitmap = await createImageBitmap(blob);
      try { tiles.push({ width:bitmap.width, height:bitmap.height, edges:edges(bitmap) }); }
      finally { bitmap.close(); }
    }
    for (const {start, count, columns} of detectSlices(tiles)) {
      check();
      if (count === 1) { result.push(images[start]); continue; }
      const {blob, width, height} = await mergePng(originals.slice(start, start + count), check, columns);
      result.push({ url:images[start].url, merged:true, dataUrl:await dataUrl(blob), size:blob.size, width, height });
    }
    return result;
  }
  function dataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('合成图片编码失败'));
      reader.readAsDataURL(blob);
    });
  }
  const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
    let value = n;
    for (let bit = 0; bit < 8; bit++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    return value >>> 0;
  });
  async function optimizePng(blob, check = () => {}) {
    check();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    check();
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (!signature.every((value, index) => bytes[index] === value)) throw new Error('无损 PNG 数据无效');
    const view = new DataView(bytes.buffer), chunks = [], idats = [];
    let offset = 8, ended = false;
    while (offset + 12 <= bytes.length) {
      const size = view.getUint32(offset), end = offset + size + 12;
      if (end > bytes.length) throw new Error('无损 PNG 数据不完整');
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      chunks.push({ type, bytes: bytes.subarray(offset, end) });
      if (type === 'IDAT') idats.push(bytes.subarray(offset + 8, end - 4));
      offset = end;
      if (type === 'IEND') { ended = true; break; }
    }
    if (!ended || !idats.length || offset !== bytes.length) throw new Error('无损 PNG 数据不完整');
    // Recompress the exact filtered scanline stream. No pixel decoding,
    // palette reduction, colour conversion, resizing or transparency changes.
    const stream = new Blob(idats).stream().pipeThrough(new DecompressionStream('deflate')).pipeThrough(new CompressionStream('deflate'));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    check();
    const idat = new Uint8Array(compressed.length + 12), outputView = new DataView(idat.buffer);
    outputView.setUint32(0, compressed.length); idat.set([73, 68, 65, 84], 4); idat.set(compressed, 8);
    let crc = 0xffffffff;
    for (let i = 4; i < idat.length - 4; i++) crc = crcTable[(crc ^ idat[i]) & 255] ^ (crc >>> 8);
    outputView.setUint32(idat.length - 4, (crc ^ 0xffffffff) >>> 0);
    let inserted = false;
    const parts = [bytes.subarray(0, 8)];
    for (const chunk of chunks) {
      if (chunk.type !== 'IDAT') parts.push(chunk.bytes);
      else if (!inserted) { parts.push(idat); inserted = true; }
    }
    const optimized = new Blob(parts, { type: 'image/png' });
    check();
    return optimized.size < blob.size ? optimized : blob;
  }
  async function mergePng(originals, check = () => {}, columns) {
    check();
    if (originals.length < 2 || originals.length > MAX_TILES) throw new Error(`一次可合并 2 至 ${MAX_TILES} 张静态图片`);
    const tiles = [];
    for (const original of originals) {
      const bitmap = await createImageBitmap(original);
      try {
        check();
        if (!validSize(bitmap.width, bitmap.height)) throw new Error('原图尺寸超过合图处理上限');
        tiles.push({ width: bitmap.width, height: bitmap.height, edges: columns === undefined ? edges(bitmap) : null });
      } finally { bitmap.close(); }
    }
    const layout = chooseLayout(tiles, columns);
    check();
    const canvas = new OffscreenCanvas(layout.width, layout.height), ctx = canvas.getContext('2d');
    try {
      if (!ctx) throw new Error('浏览器无法创建合图画布');
      // Decode and draw one original at a time, then release it immediately.
      for (let i = 0; i < originals.length; i++) {
        check();
        const bitmap = await createImageBitmap(originals[i]);
        try { check(); ctx.drawImage(bitmap, layout.placements[i].x, layout.placements[i].y); }
        finally { bitmap.close(); }
      }
      let blob = await canvas.convertToBlob({ type: 'image/png' });
      check();
      if (blob.size >= MAX_BYTES - 4 * 1024 ** 2 && blob.size <= MAX_BYTES + 4 * 1024 ** 2) blob = await optimizePng(blob, check);
      if (blob.size > MAX_BYTES) throw new Error('合成 PNG 超过 36 MiB，请用普通点击分别复制');
      return { blob, width: layout.width, height: layout.height };
    } finally { canvas.width = canvas.height = 1; }
  }
  async function mergeImages(images, check = () => {}) {
    check();
    if (images.length < 2) return images;
    const originals = [];
    for (const image of images) {
      check();
      originals.push(await (await fetch(image.dataUrl)).blob());
    }
    const { blob, width, height } = await mergePng(originals, check);
    const encoded = await dataUrl(blob);
    check();
    return [{ dataUrl: encoded, width, height }];
  }
  const api = { chooseLayout, detectSlices, mergeDetected, mergeImages, mergePng, optimizePng };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.XCopyImageMerge = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
