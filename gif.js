(function (root) {
  'use strict';
  // Default chat preset; source mode preserves dimensions and frame timing.
  // Two streaming passes do not retain every decoded frame in memory.
  // Bound individual frames instead of rejecting cumulative pixel workloads.
  const limits = Object.freeze({ input: 128 * 1024 ** 2, output: 256 * 1024 ** 2, seconds: 60, framePixels: 3840 * 2160, timeout: 600000 });
  const preset = Object.freeze({ fps: 10, maxWidth: 480, colors: 128 });
  function validate({ size, width, height, duration, fps }) {
    if (![size, width, height, duration, fps].every(value => Number.isFinite(value) && value > 0)) throw new Error('无法验证动图的尺寸、时长或帧率');
    if (size > limits.input) throw new Error('动图原视频超过 128 MiB，请下载 MP4 备用文件');
    if (duration > limits.seconds) throw new Error('动图时长超过 60 秒，请下载 MP4 备用文件');
    if (width * height > limits.framePixels) throw new Error('视频单帧面积超过 4K（3840×2160）上限，请下载 MP4 备用文件');
  }
  // MP4 sample durations are in decode order. With reordered frames the last
  // presentation timestamp can already exceed the duration reported by FFprobe.
  function presentationTiming(stream, packets) {
    const ticks = Number(stream.duration_ts);
    if (!Array.isArray(packets) || !packets.length || packets.length > maxSamples ||
        packets.length !== Number(stream.nb_frames) || !Number.isSafeInteger(ticks) || ticks <= 0) return null;
    const pts = packets.map(packet => packet.pts), dts = packets.map(packet => packet.dts);
    if (!pts.every(Number.isSafeInteger) || !dts.every((t, i) => Number.isSafeInteger(t) && (!i || t > dts[i - 1]))) return null;
    const [numerator, denominator] = String(stream.time_base).split('/').map(Number);
    if (!(numerator > 0 && denominator > 0)) return null;
    const last = pts.indexOf(Math.max(...pts));
    const span = pts[last] - Math.min(...pts);
    const hold = ticks > span ? ticks - span : (dts[last + 1] ?? dts[0] + ticks) - dts[last];
    if (hold <= 0) return null;
    const duration = (span + hold) * numerator / denominator;
    // Round endpoints separately so fractional-rate frames do not accumulate drift.
    const finalDelay = Math.max(1, Math.round(duration * 100) - Math.round(span * numerator * 100 / denominator));
    return { duration, finalDelay };
  }
  function parseProbe(probe, size) {
    const stream = probe.streams?.[0];
    if (!stream) throw new Error('媒体没有可解码的视频流');
    const parts = String(stream.avg_frame_rate || stream.r_frame_rate || '').split('/').map(Number);
    const fps = parts.length === 2 ? parts[0] / parts[1] : parts[0];
    const result = { size, width: Number(stream.width), height: Number(stream.height), fps, duration: Number(stream.duration || probe.format?.duration) };
    const timing = presentationTiming(stream, probe.packets);
    if (timing) Object.assign(result, timing);
    validate(result);
    return result;
  }
  const sampleWidth = 48, sampleHeight = 32, sampleBytes = sampleWidth * sampleHeight * 3;
  // Spatially reduce each source frame without resampling its timestamps.
  const maxSamples = limits.seconds * 120 + 1;
  const modes = Object.freeze(['slim', 'source', 'compact', 'custom', 'mosaic']);

  // X can transcode each moving slice at a different resolution, while
  // photos arrive at orig size. Reconstruct each row from aspect ratios.
  function mosaicLayout(inputs, columns) {
    if (!Number.isInteger(columns) || columns < 1 || inputs.length < 2 || inputs.length > 20 ||
        inputs.length % columns || !inputs.some(input => input.fps)) throw new Error('动图布局与素材数量不匹配');
    const rows = [];
    let targetWidth = 0;
    for (let i = 0; i < inputs.length; i += columns) {
      const tiles = inputs.slice(i, i + columns);
      const aspect = tiles.reduce((sum, tile) => sum + tile.width / tile.height, 0);
      // Keep the sharpest moving tile at its native size. A large still
      // should never multiply the work required to encode every frame.
      for (const tile of tiles) if (tile.fps) targetWidth = Math.max(targetWidth, tile.height * aspect);
      rows.push({ tiles, aspect });
    }
    const width = Math.round(targetWidth), placements = [];
    let height = 0;
    for (const row of rows) {
      const rowHeight = Math.max(1, Math.round(targetWidth / row.aspect));
      let x = 0, edge = 0;
      for (const tile of row.tiles) {
        // Round cumulative edges so no gap opens up at fractional widths.
        edge += (tile.width / tile.height) / row.aspect;
        const right = Math.round(width * edge);
        if (right <= x) throw new Error('切片宽度过小，请更换动图布局');
        placements.push({ x, y: height, width: right - x, height: rowHeight });
        x = right;
      }
      height += rowHeight;
    }
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 32767) || width * height > limits.framePixels) {
      throw new Error('合成 GIF 单帧尺寸超过处理上限');
    }
    return { width, height, placements };
  }

  // A single moving layer drives the graph. Stills never supply timestamps.
  function renderPlan(inputs, layout, { colors, fps }) {
    if (![128, 256].includes(colors) || ![0, 10, 15, 30, 60].includes(fps)) throw new Error('GIF 参数无效');
    const motion = inputs.filter(input => input.fps);
    const master = motion.reduce((a, b) => a.duration >= b.duration ? a : b);
    const maxRate = Math.max(...motion.map(input => input.fps));
    const rate = Math.min(fps || maxRate, maxRate);
    const resample = motion.length > 1 ? rate !== master.fps : rate < master.fps;
    const { width, height, placements } = layout;
    if (width * height > limits.framePixels) throw new Error('合成 GIF 单帧面积超过 4K 上限');
    const files = inputs.flatMap(input => ['-i', input.file]);
    const index = inputs.indexOf(master);
    const graph = [];
    function fit(i) {
      const tile = placements?.[i], input = inputs[i];
      if (!tile || (tile.width === input.width && tile.height === input.height)) return '';
      return ',scale=' + tile.width + ':' + tile.height + ':flags=lanczos,setsar=1';
    }
    let chain = '[' + index + ':v:0]setpts=PTS-STARTPTS';
    if (resample) chain += ',fps=' + rate + ':round=near:eof_action=pass';
    if (inputs.length > 1) {
      const origin = placements[index];
      chain += fit(index) + ',format=rgb24,pad=' + [width, height, origin.x, origin.y].join(':') + ':color=white';
      inputs.forEach((input, i) => {
        if (i === index) return;
        graph.push(chain + '[base' + i + ']', '[' + i + ':v:0]setpts=PTS-STARTPTS' + fit(i) + '[layer' + i + ']');
        const { x, y } = placements[i];
        chain = '[base' + i + '][layer' + i + ']overlay=' + x + ':' + y + ':format=rgb:eof_action=repeat';
      });
    }
    graph.push(chain + '[frames]');
    const prefix = graph.join(';') + ';[frames]';
    const timing = ['-enc_time_base', '1:100'];
    if (!resample && master.finalDelay) timing.push('-final_delay', String(master.finalDelay));
    return {
      duration: master.duration, fps: rate,
      palette: [...files, '-filter_complex', prefix + 'palettegen=stats_mode=full:max_colors=' + colors,
        '-frames:v', '1', '-update', '1', 'palette.png'],
      output: [...files, '-i', 'palette.png', '-filter_complex', prefix + '[' + inputs.length +
        ':v:0]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle', '-an', '-fps_mode', 'passthrough',
        ...timing, '-gifflags', '+offsetting+transdiff', '-loop', '0', '-fs', String(limits.output), 'output.gif']
    };
  }

  function sampleArguments(input, output) {
    return ['-i', input, '-map', '0:v:0', '-an', '-vf', `scale=${sampleWidth}:${sampleHeight}:flags=area`,
      '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-threads:v', '1', '-frames:v', String(maxSamples), '-f', 'rawvideo', output];
  }
  function timelineArguments(input, output) {
    return ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+#' + maxSamples,
      '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', '-o', output, input];
  }
  function isBlack(frame) {
    let bright = 0, total = 0;
    const pixels = sampleWidth * sampleHeight;
    for (let i = 0; i < frame.length; i += 3) {
      const value = Math.max(frame[i], frame[i + 1], frame[i + 2]);
      if (value > 80 || (value > 18 && ++bright > pixels * 0.005)) return false;
      total += value;
      if (total > pixels * 8) return false;
    }
    return true;
  }
  function similarFrame(a, b) {
    let total = 0, strong = 0;
    // An 8px block catches small movements that a whole-frame average hides.
    for (let y = 0; y < sampleHeight; y += 8) {
      for (let x = 0; x < sampleWidth; x += 8) {
        let block = 0;
        for (let row = y; row < y + 8; row++) {
          for (let i = (row * sampleWidth + x) * 3, end = i + 24; i < end; i += 3) {
            const delta = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
            if (delta > 110 || (delta > 65 && ++strong > 4)) return false;
            block += delta;
          }
        }
        if (block > 7 * 64) return false;
        total += block;
      }
    }
    return total <= 4 * sampleWidth * sampleHeight;
  }
  function compactWindow(bytes, times) {
    const count = bytes?.length / sampleBytes;
    if (!Number.isInteger(count) || count < 2 || count >= maxSamples ||
        (times && (times.length !== count || times.some((time, i) => !Number.isFinite(time) || (i > 0 && time <= times[i - 1]))))) return null;
    const frames = Array.from({ length: count }, (_, i) => bytes.subarray(i * sampleBytes, (i + 1) * sampleBytes));
    function samePhase(index, reference) {
      return similarFrame(frames[index], frames[reference]) &&
        (!times || index === count - 1 || Math.abs((times[index + 1] - times[index]) - (times[reference + 1] - times[reference])) <= .01);
    }
    let startFrame = 0;
    while (startFrame < count && isBlack(frames[startFrame])) startFrame++;
    if (count - startFrame < 2) return null;
    const first = frames[startFrame], length = count - startFrame;
    const firstChange = frames.findIndex((frame, i) => i > startFrame && !similarFrame(first, frame));
    // Verify two full copies and all remaining frames. A static shot or a
    // recurring transition by itself is insufficient evidence for a loop.
    if (firstChange !== -1) {
      for (let period = Math.max(2, firstChange - startFrame + 1); period * 2 <= count && period < length; period++) {
        if (!samePhase(startFrame + period, startFrame) ||
            !similarFrame(frames[startFrame + (length - 1) % period], frames[count - 1])) continue;
        let offset = period + 1;
        while (offset < length && samePhase(startFrame + offset, startFrame + offset % period)) offset++;
        if (offset !== length) continue;
        const missing = Math.max(0, period * 2 - length);
        // An opening blackout can corroborate the missing tail of the
        // second cycle only when it matches the corresponding phase.
        let matched = 0;
        while (matched < missing && samePhase(startFrame - missing + matched, startFrame + length - period + matched)) matched++;
        if (matched === missing) return { startFrame, endFrame: startFrame + period, repeated: true };
      }
    }
    return startFrame ? { startFrame, endFrame: count, repeated: false } : null;
  }
  function compactTiming(times, window, inputDuration) {
    const first = times[window.startFrame], last = times[window.endFrame - 1];
    const end = times[window.endFrame] ?? times[0] + inputDuration;
    const totalTicks = Math.round((end - first) * 100);
    const lastTick = Math.round((last - first) * 100);
    if (!Number.isFinite(totalTicks) || !Number.isFinite(lastTick) || totalTicks <= lastTick) return null;
    return { duration: totalTicks / 100, finalDelay: totalTicks - lastTick };
  }
  function trimFilter(window) {
    return window ? `trim=start_frame=${window.startFrame}:end_frame=${window.endFrame},setpts=PTS-STARTPTS` : '';
  }
  function samplingFilter() {
    // Only shrink; narrower sources keep their original width.
    return `fps=${preset.fps},scale=w='min(${preset.maxWidth},iw)':h=-1:flags=lanczos`;
  }
  function checkMode(mode) {
    if (!modes.includes(mode)) throw new Error('GIF 模式无效');
  }
  function argumentsFor(input, output, mode = 'slim', window, sourceFinalDelay) {
    checkMode(mode);
    if (mode !== 'slim') {
      const trim = mode === 'compact' ? trimFilter(window) : '';
      const graph = trim ? `[0:v:0]${trim}[cycle];[cycle][1:v:0]paletteuse=dither=sierra2_4a` :
        '[0:v:0][1:v:0]paletteuse=dither=sierra2_4a';
      const timing = ['-enc_time_base', '1:100'];
      const finalDelay = window?.finalDelay ?? sourceFinalDelay;
      if (finalDelay !== undefined) timing.push('-final_delay', String(finalDelay));
      return ['-i', input, '-i', 'palette.png', '-lavfi', graph,
        '-an', '-fps_mode', 'passthrough', ...timing, '-loop', '0', '-fs', String(limits.output), output];
    }
    // Stable ordered dithering + rectangle diff keep the LZW input small.
    const graph = `[0:v:0]${samplingFilter()}[sampled];[sampled][1:v:0]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
    return ['-i', input, '-i', 'palette.png', '-lavfi', graph, '-an', '-fps_mode', 'passthrough',
      '-gifflags', '+offsetting+transdiff', '-loop', '0', '-fs', String(limits.output), output];
  }
  function paletteArguments(input, mode = 'slim', window) {
    checkMode(mode);
    const palette = {
      source: 'palettegen=stats_mode=full',
      compact: [trimFilter(window), 'palettegen=stats_mode=full:max_colors=256:reserve_transparent=0'].filter(Boolean).join(','),
      slim: samplingFilter() + `,palettegen=stats_mode=full:max_colors=${preset.colors}`
    }[mode];
    return ['-i', input, ...(mode === 'compact' ? ['-map', '0:v:0'] : []), '-vf', palette,
      '-frames:v', '1', '-update', '1', 'palette.png'];
  }
  function parseProbeOutput(code, text) {
    // @ffmpeg/core 0.12.10 can leave Module.ret at -1 after successful ffprobe.
    if (code !== 0 && code !== -1) throw new Error(`视频信息读取失败（${code}）`);
    const result = JSON.parse(text);
    if (!Array.isArray(result.streams) || !result.streams.length) throw new Error('媒体没有可解码的视频流');
    return result;
  }
  const api = { limits, preset, modes, mosaicLayout, renderPlan, maxSamples, validate, parseProbe, argumentsFor, paletteArguments, parseProbeOutput, sampleArguments, timelineArguments, compactWindow, compactTiming };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.XCopyGif = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
