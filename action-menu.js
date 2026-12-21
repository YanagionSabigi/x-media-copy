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

  function show(anchor, { kind, count, select }, keyboard) {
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
        select(action);
      });
      parent.append(button);
      items.push(button);
      return button;
    }
    if (kind === 'gif') {
      item(menu, '无损 GIF', 'source', '原尺寸、原帧时序，最多 256 色', 'Alt');
      item(menu, '循环节 GIF', 'compact', '去片头黑幕，精简重复循环', 'Shift');
    } else {
      item(menu, '仅推文', 'text', '译文、原文和出处', 'Alt');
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

    const rect = anchor.getBoundingClientRect();
    const bg = getComputedStyle(document.body).backgroundColor.match(/\d+/g);
    if (bg && (bg.length === 3 || Number(bg[3]))) {
      menu.dataset.theme = (+bg[0] * 3 + +bg[1] * 6 + +bg[2]) < 1300 ? 'dark' : 'light';
    }
    document.body.append(menu);
    const gap = 8;
    const width = document.documentElement.clientWidth || innerWidth;
    const height = document.documentElement.clientHeight || innerHeight;
    menu.style.maxWidth = width - 2 * gap + 'px';
    const above = rect.top, below = height - rect.bottom;
    const left = rect.left - gap - menu.offsetWidth, right = rect.right + gap;
    const side = menu.offsetHeight + 2 * gap > Math.max(above, below) &&
      (left >= gap || right + menu.offsetWidth + gap <= width);
    const up = below < menu.offsetHeight + 2 * gap && above > below;
    menu.style.maxHeight = Math.max(0, (side ? height : Math.max(above, below)) - 2 * gap) + 'px';
    const x = side ? (left >= gap ? left : right) : rect.right - menu.offsetWidth;
    const y = side ? (rect.top + rect.bottom - menu.offsetHeight) / 2 :
      (up ? rect.top - gap - menu.offsetHeight : rect.bottom + gap);
    menu.style.left = Math.max(gap, Math.min(x, width - menu.offsetWidth - gap)) + 'px';
    menu.style.top = Math.max(gap, Math.min(y, height - menu.offsetHeight - gap)) + 'px';
    anchor.setAttribute('aria-expanded', 'true');
    dismiss = close;
    const outside = event => { if (!menu.contains(event.target)) close(); };
    document.addEventListener('pointerdown', outside, { capture: true, signal });
    document.addEventListener('focusin', outside, { signal });
    document.addEventListener('scroll', outside, { capture: true, signal });
    for (const name of ['resize', 'blur', 'pagehide']) window.addEventListener(name, () => close(), { signal });
    document.addEventListener('keydown', event => {
      const index = items.indexOf(document.activeElement);
      if (event.key === 'Tab') { close(true); return; }
      if (!['Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') return close(true);
      const back = event.key === 'ArrowUp' || event.key === 'ArrowLeft';
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
        (index + (back ? -1 : 1) + items.length) % items.length;
      items[next].focus({ preventScroll: true });
      items[next].scrollIntoView?.({ block: 'nearest' });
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
