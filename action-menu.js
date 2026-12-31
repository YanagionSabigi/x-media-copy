// Long presses expose the existing actions without dispatching a second click.
(function () {
  'use strict';
  const HOLD_MS = 450;
  let dismiss, cancelHold;

  function layouts(count) {
    const choices = [['横向合图', count], ['竖向合图', 1]];
    // The factor pair nearest the square root gives the least elongated grid.
    for (let n = Math.floor(Math.sqrt(count)); n >= 2; n--) {
      if (count % n) continue;
      const other = count / n;
      if (n === other) choices.push(['方形合图', n]);
      else choices.push([n + ' × ' + other, n], [other + ' × ' + n, other]);
      break;
    }
    return choices;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  // Observe frames the page is presenting already. Never play, seek, or fetch.
  const measured = new WeakMap();
  function preview(video) {
    // A cross-origin player can be displayed but may not allow pixel reads.
    try {
      const ctx = new OffscreenCanvas(32, 18).getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, 32, 18);
      const rgba = ctx.getImageData(0, 0, 32, 18).data;
      const values = [];
      for (let i = 0; i < rgba.length; i += 4) {
        values.push((rgba[i] >> 4) * 256 + (rgba[i + 1] >> 4) * 16 + (rgba[i + 2] >> 4));
      }
      return values;
    } catch { return null; }
  }
  function observeRate(video, signal, update, sample = false) {
    if (!video?.requestVideoFrameCallback) return;
    const source = () => video.currentSrc + '|' + video.poster;
    const key = source(), cached = measured.get(video);
    if (cached?.key === key) {
      update(cached.fps, cached.complexity);
      if (!sample || cached.complexity !== undefined) return;
    }
    let first, handle, pixels, attempts = 0;
    function frame(_, meta) {
      if (signal.aborted || key !== source()) return;
      if (!first || meta.mediaTime <= first.mediaTime) {
        first = meta;
        if (sample && !attempts) pixels = preview(video);
      }
      const frames = meta.presentedFrames - first.presentedFrames;
      if (frames >= 4) {
        const fps = frames / (meta.mediaTime - first.mediaTime);
        if (fps > 0 && fps <= 240) {
          const later = pixels && preview(video);
          let complexity;
          if (later) {
            const changed = later.filter((value, i) => pixels[i] !== value).length / later.length;
            complexity = Math.min(1, new Set(later).size / 256) * .4 + changed * .6;
          }
          measured.set(video, { key, fps, complexity });
          update(fps, complexity);
        }
      } else if (++attempts < 16) handle = video.requestVideoFrameCallback(frame);
    }
    handle = video.requestVideoFrameCallback(frame);
    signal.addEventListener('abort', () => video.cancelVideoFrameCallback?.(handle), { once: true });
  }
  // Remember a short cadence sample even if the player is paused by menu time.
  document.addEventListener('playing', event => {
    const video = event.target;
    if (video.tagName === 'VIDEO' && video.closest('article')) {
      observeRate(video, AbortSignal.timeout(3000), () => {});
    }
  }, true);
  function estimate(sources, rate, colors) {
    let low = 0, high = 0;
    for (const source of sources) {
      const { player } = source;
      const width = source.width || player?.videoWidth, height = source.height || player?.videoHeight;
      const duration = source.durationMs / 1000 || player?.duration;
      const fps = rate || source.fps;
      if (!width || !height || !Number.isFinite(duration) || duration <= 0 || !fps) return '';
      const mib = width * height * Math.ceil(duration * fps) * Math.log2(colors) / 8 / 1048576;
      low += mib * (.04 + .18 * (source.complexity ?? .2));
      high += mib * (.32 + .6 * (source.complexity ?? .9));
    }
    // Rough range for sparse vs busy indexed frames, not a file-size bound.
    const range = high < .1 ? '<0.1' : low.toFixed(1) + '–' + high.toFixed(1);
    return '粗估' + (sources.length > 1 ? '合计' : '') + ' ' + range + ' MiB';
  }
  function show(anchor, { kind, count, motion = [], players = [], select, gifs = 0, canMerge = false }, keyboard) {
    dismiss?.();
    const menu = element('div', 'x-copy-menu');
    menu.dataset.xCopyUi = 'true';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', kind === 'gif' ? 'GIF 制作方式' : '复制方式');
    const events = new AbortController();
    const { signal } = events;
    const items = [];
    function close(restore = false) {
      events.abort();
      menu.remove();
      anchor.setAttribute('aria-expanded', 'false');
      dismiss = null;
      if (restore && anchor.isConnected) anchor.focus({ preventScroll: true });
    }
    function item(parent, name, action, hint, shortcut) {
      const button = element('button', 'x-copy-choice');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      button.tabIndex = -1;
      const label = element('span', 'x-copy-label', name);
      if (hint) label.append(element('small', 'x-copy-hint', hint));
      button.append(label);
      if (shortcut) button.append(element('kbd', 'x-copy-key', shortcut));
      button.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        close();
        select(typeof action === 'function' ? action() : action);
      });
      parent.append(button);
      items.push(button);
      return button;
    }
    function settingsPanel(mosaic) {
      const total = count + motion.length;
      const title = element('div', 'x-copy-caption', mosaic ? '合并动图 · ' + total + ' 张' : '自定义 GIF · 原尺寸');
      const status = element('span', '');
      title.append(status);
      const fields = element('div', 'x-copy-fields');
      menu.append(title, fields);
      function field(name, choices) {
        const input = element('select', '');
        input.setAttribute('aria-label', name);
        for (const [text, value] of choices) input.add(new Option(text, value));
        fields.append(input);
        items.push(input);
        return input;
      }
      const layout = mosaic && field('动图布局', layouts(total));
      const colors = !mosaic && field('色数', [['256 色', 256], ['128 色', 128]]);
      const multiple = motion.length > 1;
      const rate = field('帧率', [[mosaic && multiple ? '自动帧率' : '原帧率', 0]]);
      const hint = element('div', 'x-copy-estimate');
      menu.append(hint);
      const sources = motion.map((item, i) => ({ ...item, player: players.find(player =>
        item.poster && item.poster === player.poster) || (players.length === motion.length ? players[i] : null) }));
      function describe() {
        if (mosaic) {
          hint.textContent = multiple ? '按最长动图合成，短片结束后保留末帧' : '保留原帧时序，静图嵌入每一帧';
          return;
        }
        const range = estimate(sources, Number(rate.value), Number(colors.value));
        hint.textContent = range ? range + ' · 随画面变化' :
          rate.options.length === 1 && !sources.every(s => s.fps) ? '播放几帧后可选帧率，未预下载' : '缺少尺寸或时长，暂无法估算大小';
      }
      function refresh() {
        const known = sources.length && sources.every(s => s.fps);
        const ceiling = known ? (mosaic ? Math.max : Math.min)(...sources.map(s => s.fps)) : 0;
        status.textContent = known ? (multiple ? (mosaic ? '最高 ' : '最低 ') : '约 ') + Number(ceiling.toFixed(2)) + ' fps' : '';
        const previous = rate.value;
        rate.length = 1;
        if (!mosaic || multiple) {
          for (const fps of [10, 15, 30, 60]) {
            if (known ? fps <= ceiling + .001 : mosaic) rate.add(new Option(fps + ' fps', fps));
          }
        }
        rate.value = previous;
        if (!rate.value) rate.value = '0';
        rate.disabled = rate.length === 1;
        describe();
      }
      refresh();
      fields.addEventListener('change', describe);
      for (const source of sources) {
        observeRate(source.player, signal, (fps, complexity) => {
          source.fps ||= fps;
          source.complexity = complexity;
          refresh();
        }, !mosaic);
        source.player?.addEventListener('loadedmetadata', describe, { signal });
      }
      const go = item(menu, mosaic ? '合并为 GIF' : '制作 GIF', () => ({
        mode: mosaic ? 'mosaic' : 'custom',
        settings: { fps: Number(rate.value), colors: mosaic ? 256 : Number(colors.value), ...(mosaic && { columns: Number(layout.value) }) }
      }));
      go.classList.add('x-copy-run');
    }
    function profileChoices() {
      menu.classList.add('x-copy-profile-menu');
      const caption = element('div', 'x-copy-caption', '媒体多选');
      caption.append(element('span', '', count + ' 张原图 · ' + gifs + ' 个 GIF'));
      menu.append(caption);
      function option(name, hint, checked) {
        const control = element('button', 'x-copy-choice');
        control.type = 'button';
        control.tabIndex = -1;
        control.setAttribute('role', 'menuitemcheckbox');
        const label = element('span', 'x-copy-label', name);
        label.append(element('small', 'x-copy-hint', hint));
        const box = element('span', 'x-copy-switch');
        box.setAttribute('aria-hidden', 'true');
        control.append(label, box);
        control.setAttribute('aria-checked', String(checked));
        control.addEventListener('click', event => {
          event.stopPropagation();
          checked = !checked;
          control.setAttribute('aria-checked', String(checked));
        });
        items.push(control);
        menu.append(control);
        return () => checked;
      }
      const auto = canMerge && option('自动合并拆分图', '仅拼接同一帖内接缝吻合的原图', false);
      const include = gifs && count && option('包含 GIF', '按源尺寸下载并加入复制内容', true);
      const options = () => ({ auto: !!auto && auto(), includeGif: !!gifs && (!include || include()) });
      item(menu, '复制作者和图片', options, '包含作者简介和主页链接');
      item(menu, '仅复制图片', () => ({ ...options(), imagesOnly: true }), '不附带文字和链接').classList.add('x-copy-run');
      if (count) item(menu, '下载并复制图片', () => ({ ...options(), download: true, imagesOnly: true }),
        canMerge ? '原图分别保存，剪贴板按上方设置合图' : '保存原图并复制，不附带文字');
      if (gifs) item(menu, '下载并复制 GIF', () => ({ imagesOnly: true, includeGif: true, gifOnly: true }), '仅复制所选动图，不附带静图');
    }
    if (kind === 'profile') {
      profileChoices();
    } else if (kind === 'gif') {
      item(menu, '无损 GIF', 'source', '原尺寸、原帧时序，最多 256 色', 'Alt');
      item(menu, '循环节 GIF', 'compact', '去片头黑幕，精简重复循环', 'Shift');
      settingsPanel(false);
    } else {
      item(menu, '仅推文', 'text', '译文、原文和出处', 'Alt');
      if (count) item(menu, '仅图片', 'images', '只复制 ' + count + ' 张静态原图');
      if (motion.length && count + motion.length >= 2) settingsPanel(true);
      if (count >= 2 || !motion.length) staticLayouts();
    }
    function staticLayouts() {
      const merge = item(menu, '合并图片', 'auto', count >= 2 ? '自动判断拼接方向' : '需要至少 2 张静态图片', 'Shift');
      if (count < 2) {
        merge.disabled = true;
        items.pop();
      } else {
        const caption = element('div', 'x-copy-caption', '手动布局 · ' + count + ' 张');
        caption.append(element('span', '', '列 × 行'));
        menu.append(caption);
        const grid = element('div', 'x-copy-layouts');
        menu.append(grid);
        for (const [name, columns] of layouts(count)) {
          const rows = count / columns;
          const button = item(grid, name, columns, columns === rows ? columns + ' × ' + rows : '');
          button.title = columns + ' 列 × ' + rows + ' 行，按原帖顺序排列';
          const icon = element('span', 'x-copy-grid-icon');
          icon.setAttribute('aria-hidden', 'true');
          const w = Math.min(columns, 6), h = Math.min(rows, 6);
          icon.style.gridTemplateColumns = 'repeat(' + w + ', 1fr)';
          for (let i = 0; i < w * h; i++) icon.append(document.createElement('i'));
          button.prepend(icon);
        }
      }
    }

    const toolbar = kind === 'profile' && anchor.closest('.x-copy-toolbar');
    const rect = (toolbar || anchor).getBoundingClientRect();
    const bg = getComputedStyle(document.body).backgroundColor.match(/\d+/g);
    if (bg && (bg.length === 3 || Number(bg[3]))) {
      menu.dataset.theme = (+bg[0] * 3 + +bg[1] * 6 + +bg[2]) < 1300 ? 'dark' : 'light';
    }
    document.body.append(menu);
    const gap = 8;
    const visual = window.visualViewport;
    const width = visual?.width || document.documentElement.clientWidth || innerWidth;
    const height = visual?.height || document.documentElement.clientHeight || innerHeight;
    const x0 = visual?.offsetLeft || 0, y0 = visual?.offsetTop || 0;
    menu.style.maxWidth = width - 2 * gap + 'px';
    const above = rect.top - y0, below = y0 + height - rect.bottom;
    const left = rect.left - gap - menu.offsetWidth, right = rect.right + gap;
    const side = !toolbar && menu.offsetHeight + 2 * gap > Math.max(above, below) &&
      (left >= x0 + gap || right + menu.offsetWidth + gap <= x0 + width);
    const up = below < menu.offsetHeight + 2 * gap && above > below;
    menu.style.maxHeight = Math.max(0, (side ? height : Math.max(above, below)) - 2 * gap) + 'px';
    const x = toolbar ? (rect.left + rect.right - menu.offsetWidth) / 2 :
      side ? (left >= x0 + gap ? left : right) : rect.right - menu.offsetWidth;
    const y = side ? (rect.top + rect.bottom - menu.offsetHeight) / 2 :
      (up ? rect.top - gap - menu.offsetHeight : rect.bottom + gap);
    menu.style.left = Math.max(x0 + gap, Math.min(x, x0 + width - menu.offsetWidth - gap)) + 'px';
    menu.style.top = Math.max(y0 + gap, Math.min(y, y0 + height - menu.offsetHeight - gap)) + 'px';
    anchor.setAttribute('aria-expanded', 'true');
    dismiss = close;
    const outside = event => { if (!menu.contains(event.target)) close(); };
    document.addEventListener('pointerdown', outside, { capture: true, signal });
    document.addEventListener('focusin', outside, { signal });
    document.addEventListener('scroll', outside, { capture: true, signal });
    for (const name of ['resize', 'blur', 'pagehide']) window.addEventListener(name, () => close(), { signal });
    for (const name of ['resize', 'scroll']) visual?.addEventListener(name, () => close(), { signal });
    document.addEventListener('keydown', event => {
      const enabled = items.filter(input => !input.disabled);
      const index = enabled.indexOf(document.activeElement);
      if (event.key === 'Tab') {
        const next = index + (event.shiftKey ? -1 : 1);
        if (next < 0 || next >= enabled.length) { close(true); return; }
        event.preventDefault();
        enabled[next].focus();
        return;
      }
      if (event.target.tagName === 'SELECT' && event.key !== 'Escape') return;
      if (!['Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') return close(true);
      const back = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? enabled.length - 1 :
        (index + (back ? -1 : 1) + enabled.length) % enabled.length;
      enabled[next].focus({ preventScroll: true });
      enabled[next].scrollIntoView?.({ block: 'nearest' });
    }, { capture: true, signal });
    if (keyboard) items[0].focus({ preventScroll: true });
  }

  function bind(button, prepare) {
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ContextMenu') return;
      event.preventDefault();
      event.stopPropagation();
      show(button, prepare(), true);
    });
    let suppress = false;
    button.addEventListener('click', event => {
      if (!suppress) return;
      suppress = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
    button.addEventListener('contextmenu', event => {
      if (cancelHold || suppress) event.preventDefault();
    });
    button.addEventListener('pointerdown', start => {
      if (start.button !== 0 || start.isPrimary === false || button.disabled) return;
      cancelHold?.();
      suppress = false;
      const events = new AbortController();
      const options = { capture: true, signal: events.signal };
      const timer = setTimeout(() => {
        suppress = true;
        if (button.isConnected && !button.disabled) show(button, prepare(), false);
      }, HOLD_MS);
      function end() {
        clearTimeout(timer);
        events.abort();
        cancelHold = null;
        // Release usually produces a click on the trigger. A later keyboard
        // activation must still work if the browser did not generate one.
        if (suppress) setTimeout(() => { suppress = false; }, 350);
      }
      function cancel() { suppress = true; end(); }
      cancelHold = cancel;
      window.addEventListener('pointermove', event => {
        if (!suppress && event.pointerId === start.pointerId &&
            Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 10) cancel();
      }, options);
      window.addEventListener('pointerup', event => { if (event.pointerId === start.pointerId) end(); }, options);
      for (const name of ['pointercancel', 'scroll']) window.addEventListener(name, cancel, options);
      for (const name of ['blur', 'pagehide']) window.addEventListener(name, cancel, { signal: events.signal });
    });
  }
  globalThis.XCopyActionMenu = { bind, layouts };
})();
