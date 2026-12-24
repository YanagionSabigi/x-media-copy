const test = require('node:test');
const assert = require('node:assert/strict');
const gif = require('../gif.js');
const mixedSlices = [
  { file: 'left.mp4', width: 720, height: 1278, duration: 1, fps: 30 },
  { file: 'middle.png', width: 651, height: 2451 },
  { file: 'right.mp4', width: 720, height: 1192, duration: 1, fps: 30 }
];
test('mixed resolution animation strips align both joins at every scanline', () => {
  const layout = gif.mosaicLayout(mixedSlices, 3);
  assert.deepEqual(layout, {width:1831, height:1278, placements:[
    {x:0,y:0,width:720,height:1278}, {x:720,y:0,width:339,height:1278}, {x:1059,y:0,width:772,height:1278}
  ]});
  const plan = gif.renderPlan(mixedSlices, layout, {colors:256, fps:0});
  for (const args of [plan.palette, plan.output]) {
    const graph = args[args.indexOf('-filter_complex') + 1];
    assert.match(graph, /scale=339:1278/);
    assert.match(graph, /scale=772:1278/);
    assert.match(graph, /overlay=1059:0/);
    assert.doesNotMatch(graph, /fps=/);
  }
});
test('vertical strips preserve proportions and a taller still never sets the output resolution', () => {
  const tiles = mixedSlices.map(t => ({...t,width:t.height,height:t.width}));
  const layout = gif.mosaicLayout(tiles, 1);
  assert.equal(layout.width,1278);
  assert.equal(layout.height,1831);
  assert.deepEqual(layout.placements.map(p=>p.y), [0,720,1059]);
});
test('mixed grids align proportional cuts, keep equal-size slices untouched and reject invalid layouts', () => {
  const tiles = [{width:80,height:60,fps:20}, {width:80,height:120}, {width:160,height:80}, {width:40,height:40}];
  const layout = gif.mosaicLayout(tiles, 2);
  assert.deepEqual(layout.placements, [
    {x:0,y:0,width:80,height:60},{x:80,y:0,width:40,height:60},
    {x:0,y:60,width:80,height:40},{x:80,y:60,width:40,height:40}
  ]);
  assert.throws(()=>gif.mosaicLayout(tiles,3),/布局/);
  assert.throws(()=>gif.mosaicLayout(tiles,0),/布局/);
  const original = [{width:95,height:64},{width:96,height:64,fps:20,duration:1}];
  const plan = gif.renderPlan(original, gif.mosaicLayout(original,2), {colors:256,fps:0});
  assert.doesNotMatch(plan.output.join(' '),/,scale=/);
});
test('GIF accepts 20 second 1080p60 and 4K60 sources within per-frame and file limits', () => {
  assert.doesNotThrow(() => gif.validate({ size: 100000, width: 800, height: 640, duration: 3, fps: 24 }));
  assert.doesNotThrow(() => gif.validate({ size: 100 * 1024 ** 2, width: 1920, height: 1080, duration: 20, fps: 60 }));
  assert.doesNotThrow(() => gif.validate({ size: 100 * 1024 ** 2, width: 3840, height: 2160, duration: 20, fps: 60 }));
  for (const patch of [{ size: 129 * 1024 ** 2 }, { duration: 61 }, { width: 4096, height: 4096, duration: 30 }, { fps: 0 }, { width: 0 }]) {
    assert.throws(() => gif.validate({ size: 1000, width: 800, height: 640, duration: 3, fps: 24, ...patch }));
  }
});

test('the default slim preset uses 10 fps / max 480 px / 128 colors on both passes', () => {
  const args = gif.argumentsFor('input.mp4', 'output.gif');
  const palette = gif.paletteArguments('input.mp4');
  const filter = "fps=10,scale=w='min(480,iw)':h=-1:flags=lanczos";
  assert.deepEqual(gif.preset, { fps: 10, maxWidth: 480, colors: 128 });
  assert.equal(palette[palette.indexOf('-vf') + 1], filter + ',palettegen=stats_mode=full:max_colors=128');
  assert.equal(args[args.indexOf('-lavfi') + 1], '[0:v:0]' + filter + '[sampled];[sampled][1:v:0]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle');
  assert.equal(args[args.indexOf('-gifflags') + 1], '+offsetting+transdiff');
  assert.ok(args.includes('-an'));
  assert.doesNotMatch(args.join(' '), /setpts=|-r /);
  assert.equal(args.at(-1), 'output.gif');
  assert.ok(args.includes('0'));
  assert.match([...palette, ...args].join(' '), /palettegen.*paletteuse/);
  assert.doesNotMatch(args.join(' '), /sierra2_4a/);
});

test('source GIF preserves dimensions and frame timing with a full palette', () => {
  const args = gif.argumentsFor('a.mp4', 'b.gif', 'source');
  const palette = gif.paletteArguments('a.mp4', 'source');
  assert.equal(palette[palette.indexOf('-vf') + 1], 'palettegen=stats_mode=full');
  assert.equal(args[args.indexOf('-lavfi') + 1], '[0:v:0][1:v:0]paletteuse=dither=sierra2_4a');
  assert.doesNotMatch([...palette, ...args].join(' '), /fps=|scale=|setpts=|-r /);
  assert.equal(args[args.indexOf('-fps_mode') + 1], 'passthrough');
  assert.ok(args.includes('-an'));
  assert.equal(args[args.indexOf('-loop') + 1], '0');
});

const samplePixels = 48 * 32;
const black = new Uint8Array(samplePixels * 3);
const colorFrame = seed => Uint8Array.from({ length: black.length }, (_, i) => 40 + (i * 31 + seed * 43) % 170);
const samples = (...frames) => Buffer.concat(frames.map(frame => Buffer.from(frame)));
const loopFrames = [1, 2, 3, 4, 5, 6].map(colorFrame);

test('compact GIF strips black only at the start and selects the first whole verified cycle', () => {
  const near = loopFrames.map(frame => frame.map(value => value + 2));
  const bytes = samples(black, black, ...loopFrames, ...near, ...loopFrames.slice(0, 3));
  assert.deepEqual(gif.compactWindow(bytes), { startFrame: 2, endFrame: 8, repeated: true });
});

test('a dark opening, static scene, or an all-black video is left alone', () => {
  const dark = new Uint8Array(black.length).fill(20);
  assert.equal(gif.compactWindow(samples(...Array(12).fill(dark))), null);
  assert.equal(gif.compactWindow(samples(...Array(12).fill(black))), null);
  assert.equal(gif.compactWindow(samples(dark, dark, ...loopFrames)), null);
});

test('recurring black transitions and a matching start alone do not remove unique scenes', () => {
  const distinct = [7, 8, 9, 10].map(colorFrame);
  const bytes = samples(black, black, ...loopFrames, black, black, ...loopFrames, ...distinct);
  assert.deepEqual(gif.compactWindow(bytes), { startFrame: 2, endFrame: 20, repeated: false });
  assert.equal(gif.compactWindow(samples(...loopFrames, ...loopFrames, ...distinct)), null);
  assert.equal(gif.compactWindow(Uint8Array.of(1, 2)), null);
});

test('short loops and cycles with a recurring opening blackout retain one complete cycle', () => {
  const [a, b, c, d] = loopFrames;
  assert.deepEqual(gif.compactWindow(samples(a, b, c, a, b, c, a, b, c)), { startFrame: 0, endFrame: 3, repeated: true });
  assert.deepEqual(gif.compactWindow(samples(black, black, a, b, c, d, black, black, a, b, c, d)),
    { startFrame: 2, endFrame: 8, repeated: true });
});

test('a small bright title and local changes in the final frame are kept', () => {
  const title = black.slice();
  title.fill(255, 0, 21);
  assert.equal(gif.compactWindow(samples(title, title, ...loopFrames)), null);
  const cycle = [40, 80, 120, 160].map(value => new Uint8Array(black.length).fill(value));
  const uniqueEnd = cycle[0].slice();
  uniqueEnd.fill(135, 0, 15);
  assert.equal(gif.compactWindow(samples(...cycle, ...cycle, uniqueEnd)), null);
});

test('visually repeated frames with a different cadence keep the original timing', () => {
  const [a, b, c] = loopFrames;
  const frames = samples(a, b, c, a, b, c, a, b, c);
  const uneven = [0,.04,.08,.12,.16,.20,.24,.36,.40];
  assert.equal(gif.compactWindow(frames, uneven), null);
});

test('compact palette and encoding keep the first cycle at source size, frame timing and full palette', () => {
  const window = { startFrame: 2, endFrame: 8, repeated: true, finalDelay: 4 };
  const args = gif.argumentsFor('input.mp4', 'output.gif', 'compact', window);
  const palette = gif.paletteArguments('input.mp4', 'compact', window);
  const expected = 'trim=start_frame=2:end_frame=8,setpts=PTS-STARTPTS';
  assert.doesNotMatch([...args, ...palette].join(' '), /fps=|scale=|max_colors=128/);
  assert.match(palette.join(' '), /max_colors=256:reserve_transparent=0/);
  assert.equal(args[args.indexOf('-final_delay') + 1], '4');
  assert.equal(args[args.indexOf('-enc_time_base') + 1], '1:100');
  assert.ok(args[args.indexOf('-lavfi') + 1].includes(expected));
  assert.ok(palette[palette.indexOf('-vf') + 1].startsWith(expected));
  assert.equal(palette[palette.indexOf('-map') + 1], '0:v:0');
  assert.equal(args[args.indexOf('-loop') + 1], '0');
});

test('a 24 fps cycle has the true wrap delay on the centisecond GIF clock', () => {
  const times = Array.from({ length: 18 }, (_, index) => index / 24);
  assert.deepEqual(gif.compactTiming(times, { startFrame: 0, endFrame: 6 }, .75), { duration: .25, finalDelay: 4 });
  const uneven = [.02,.07,.15,.215];
  assert.deepEqual(gif.compactTiming(uneven, { startFrame: 0, endFrame: 3 }, .25), { duration: .2, finalDelay: 7 });
});

test('unknown GIF modes are rejected', () => {
  for (const mode of [15, 'fast', null]) {
    assert.throws(() => gif.argumentsFor('a.mp4', 'b.gif', mode), /模式/);
    assert.throws(() => gif.paletteArguments('a.mp4', mode), /模式/);
  }
});
test('GIF probe handles rational frame rates and rejects broken probe data', () => {
  assert.deepEqual(gif.parseProbe({ streams: [{ width: 100, height: 90, avg_frame_rate: '30000/1001' }], format: { duration: '1.5' } }, 1000), { size: 1000, width: 100, height: 90, fps: 30000 / 1001, duration: 1.5 });
  assert.throws(() => gif.parseProbe({ streams: [] }, 100));
});
test('reordered MP4 samples preserve the presentation end and final GIF hold', () => {
  const stream = { width: 600, height: 1000, avg_frame_rate: '625/64', duration: '2.56',
    duration_ts: 256, nb_frames: '4', time_base: '1/100' };
  // Same track length, first DTS and final PTS/DTS as post 2131125940533313718.
  const packets = [{ pts: 0, dts: -14 }, { pts: 213, dts: 0 }, { pts: 188, dts: 188 }, { pts: 288, dts: 238 }];
  const info = gif.parseProbe({ streams: [stream], packets }, 1000);
  assert.equal(info.duration, 2.92);
  assert.equal(info.finalDelay, 4);
  for (const mode of ['source', 'compact']) {
    const args = gif.argumentsFor('in.mp4', 'out.gif', mode, undefined, info.finalDelay);
    assert.equal(args[args.indexOf('-final_delay') + 1], '4');
  }
  // The last displayed frame can precede another packet in decode order.
  const reordered = packets.map((packet, i) => ({ ...packet, pts: [0, 213, 288, 188][i] }));
  assert.equal(gif.parseProbe({ streams: [stream], packets: reordered }, 1000).finalDelay, 50);
  assert.equal(gif.parseProbe({ streams: [stream], packets: packets.slice(1) }, 1000).duration, 2.56);
  const tooLong = [...packets.slice(0, 3), { pts: 6000, dts: 238 }];
  assert.throws(() => gif.parseProbe({ streams: [stream], packets: tooLong }, 1000), /超过 60 秒/);
  const atLimit = { ...stream, duration: '60', duration_ts: 36000, time_base: '1/600' };
  assert.equal(gif.parseProbe({ streams: [atLimit], packets }, 1000).duration, 60);
});
test('FFprobe legacy unset exit status requires valid structured output', () => {
  assert.equal(gif.parseProbeOutput(-1, '{"streams":[{"width":96}]}').streams[0].width, 96);
  assert.throws(() => gif.parseProbeOutput(1, '{"streams":[{}]}'));
  assert.throws(() => gif.parseProbeOutput(-1, ''));
  assert.throws(() => gif.parseProbeOutput(-1, '{"streams":[]}'));
});
test('palette generation runs in a separate pass to avoid buffering every decoded frame', () => {
  assert.match(gif.paletteArguments('input.mp4').join(' '), /palettegen/);
  assert.doesNotMatch(gif.argumentsFor('input.mp4', 'output.gif').join(' '), /split\[/);
});
