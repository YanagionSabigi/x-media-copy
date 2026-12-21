(function (root) {
  "use strict";
  const core = typeof module !== "undefined" && module.exports ? require("./core.js") : root.XCopyCore;
  const labels = {
    original: /^(?:show|view|see) original$|^(?:显示|查看|顯示|查看)原文$|^原文を表示$|^원문 보기$/i,
    translation: /^(?:(?:show|view|see) translation|translate (?:post|tweet))$|^(?:显示|查看|顯示|翻译|翻譯)(?:翻译|翻譯|帖子|推文|貼文)$|^翻訳(?:する|を表示)$|^게시물 번역$/i
  };
  const excluded = '[data-testid="card.wrapper"], [data-testid="quoteTweet"], [data-testid="socialContext"], [data-testid="birdwatch-pivot"], [data-x-copy-ui]';
  const metadata = /^(?:translated (?:by|from)|translation by|翻译自|翻譯自|由.{0,30}翻[译譯]|grok\s*(?:翻译|翻譯)|(?:翻译|翻譯)(?:由|提供)|正在翻译|翻译中|translating|loading)/i;

  function owns(article, node) {
    return !node.closest('[data-testid="User-Name"]') && belongsToPost(article, node);
  }
  function belongsToPost(article, node) {
    if (node.closest("article") !== article || node.closest(excluded)) return false;
    // X may render a quoted post as a nested post container instead of a card.
    const nested = node.closest('[data-testid="tweet"]');
    if (nested && nested !== article) return false;
    for (let parent = node.parentElement; parent && parent !== article; parent = parent.parentElement) {
      // Quote cards are clickable containers that repeat the quoted author's
      // header. X does not guarantee an inner /status/ anchor in every build,
      // so the author header alone has to mark the card as another post.
      if (parent.matches('[role="link"]') &&
        (parent.querySelector('a[href*="/status/"]') || parent.querySelector('[data-testid="User-Name"]'))) return false;
      if (parent.matches('[data-testid="quoteTweet"], [data-testid="card.wrapper"]')) return false;
    }
    return true;
  }
  // A quoted post always repeats its author header before its text. Anything
  // after that second header belongs to the quote, even when X drops every
  // container marker; the first header is this post's own author.
  function quotedText(article, node) {
    const author = article.querySelector('[data-testid="User-Name"]');
    if (!author) return false;
    let previous = null;
    for (const header of article.querySelectorAll('[data-testid="User-Name"]')) {
      if (header === node || header.contains(node)) continue;
      if (header.compareDocumentPosition(node) & 4) previous = header;
      else break;
    }
    return Boolean(previous && previous !== author);
  }
  const moreMarker = '[data-testid="tweet-text-show-more-link"], [data-testid="tweetTextShowMore"]';
  const moreLabel = /^(?:显示更多|顯示更多|展开全文|展開全文|查看更多|show more|read more|さらに表示|もっと見る|더 보기)$/i;
  const lessLabel = /^(?:显示更少|显示较少|顯示較少|顯示更少|收起|show less|read less|表示を減らす|닫기)$/i;
  const postText = '[data-testid="tweetText"], [data-testid="translatedText"], [data-testid="tweetTranslation"], div[lang], span[lang]';
  function moreControl(article) {
    for (const node of article.querySelectorAll(`${moreMarker}, button, [role="button"], [data-testid="tweetText"] + span`)) {
      const label = (node.textContent.trim() || node.getAttribute('aria-label') || '').trim();
      if (lessLabel.test(label) || node.getAttribute('aria-expanded') === 'true') continue;
      if (!node.matches(moreMarker)) {
        if (!moreLabel.test(label)) continue;
        // Do not activate unrelated "Show more" menus elsewhere in the post.
        const adjacent = node.previousElementSibling || node.parentElement?.previousElementSibling;
        if (!node.closest(postText) && !adjacent?.matches(postText) && !adjacent?.querySelector(postText)) continue;
      }
      if (!owns(article, node) || quotedText(article, node) || !visible(node) ||
          node.closest('[role="group"], [data-testid="videoPlayer"], [role="menu"]')) continue;
      const link = node.closest('a[href]');
      if (link && (!node.matches(moreMarker) || !postUrl(article) || core.canonicalPostUrl(link.href) !== postUrl(article))) continue;
      return node;
    }
    return null;
  }
  function text(node) {
    function walk(current) {
      if (current.nodeType === 3) return current.nodeValue;
      if (current.nodeType !== 1) return "";
      if (current.matches(moreMarker) || (current.matches('button, [role="button"]') &&
          (moreLabel.test(current.textContent.trim()) || lessLabel.test(current.textContent.trim())))) return "";
      if (current.tagName === 'A') {
        const href = current.getAttribute('href') || '';
        // X's own tag boundary is more reliable than guessing punctuation.
        if (/^(?:https:\/\/(?:www\.)?(?:x|twitter)\.com)?\/hashtag\//i.test(href) || current.dataset?.entityType === 'hashtag') return '\u0000';
        const label = current.textContent.trim();
        if (/^https?:\/\/t\.co\/[a-z0-9]+$/i.test(href)) {
          for (const candidate of [root.XCopyLinkIndex?.get(href), current.dataset.expandedUrl, current.title, label]) {
            if (!/^https?:\/\/[^\s]+$/i.test(candidate) || /(?:…|\.\.\.)$/.test(candidate)) continue;
            try { return new URL(candidate).href; } catch { /* Try the next complete destination. */ }
          }
          return href;
        }
        // Mentions and descriptive anchor labels are prose. URL labels use the actual href.
        if (/^(?:https?:\/\/|[\p{L}\p{N}-]+\.[\p{L}\p{N}-]+)/iu.test(label) &&
            /^https?:$/.test(current.protocol)) return current.href;
      }
      if (current.tagName === "IMG") return current.getAttribute("alt") || "";
      if (current.tagName === "BR") return "\n";
      return [...current.childNodes].map(walk).join("");
    }
    const pairs = { '(': ')', '（': '）', '[': ']', '【': '】', '「': '」', '『': '』' };
    const value = walk(node).replace(/([（(\[【「『])[\t ]*(?:\u0000[\t ]*)+([）)\]】」』])/g,
      (match, open, close) => pairs[open] === close ? '' : match).replace(/\u0000/g, '');
    return core.cleanText(value);
  }
  function visible(node) {
    for (let current = node; current && current.nodeType === 1; current = current.parentElement) {
      if (current.hidden || current.getAttribute("aria-hidden") === "true") return false;
      const style = current.ownerDocument.defaultView?.getComputedStyle(current);
      if (style?.display === "none" || style?.visibility === "hidden") return false;
    }
    return true;
  }
  function control(article, type) {
    const matches = [...article.querySelectorAll('button, [role="button"], a, span, div')].filter(node => {
      const values = [node.textContent || "", node.getAttribute("aria-label") || ""];
      if (!values.some(value => value.length < 100 && labels[type].test(value.replace(/\s+/g, " ").trim()))) return false;
      return owns(article, node) && visible(node) && !node.closest('[data-testid="tweetText"]');
    });
    // Choose the innermost label, then its clickable ancestor when present.
    const node = matches.find(candidate => !matches.some(other => other !== candidate && candidate.contains(other)));
    if (!node) return null;
    const clickable = node.closest('button, [role="button"], a');
    return clickable && owns(article, clickable) ? clickable : node;
  }
  function readState(article) {
    const primaryNodes = [...article.querySelectorAll('[data-testid="tweetText"]')]
      .filter(node => owns(article, node) && visible(node) && !quotedText(article, node));
    const primary = primaryNodes.map(text).filter(Boolean);
    const markers = [...article.querySelectorAll('span, div')].filter(node => {
      const value = (node.textContent || "").trim();
      return value.length < 100 && metadata.test(value) && owns(article, node) &&
        ![...node.children].some(child => metadata.test((child.textContent || "").trim()));
    });
    const markedNodes = genericTextNodes(article).filter(node => markers.some(marker =>
      marker.parentElement.parentElement?.contains(node) && (marker.compareDocumentPosition(node) & 4)));
    const extraNodes = [...new Set([...article.querySelectorAll('div[lang], span[lang], [data-testid*="translation" i], [data-testid*="translated" i], [data-testid*="translat" i] [dir="auto"]'), ...markedNodes])]
      .filter(node => owns(article, node) && visible(node) && !quotedText(article, node) &&
        !primaryNodes.some(main => main === node || main.contains(node) || node.contains(main)) &&
        !node.closest('button, [role="button"], [role="group"]'));
    const extras = extraNodes.filter(node => !extraNodes.some(other => other !== node && node.contains(other)))
      .map(text).filter(value => value && !primary.includes(value) && !metadata.test(value) &&
        !labels.original.test(value) && !labels.translation.test(value));
    return { primary: [...new Set(primary)], extras: [...new Set(extras)] };
  }
  function genericTextNodes(article) {
    const nodes = [...article.querySelectorAll('[dir="auto"], div[lang], span[lang]')].filter(node =>
      owns(article, node) && visible(node) && !quotedText(article, node) &&
      !node.closest('button, [role="button"], [role="group"], time') &&
      !node.closest('[data-testid="tweetText"]') && !node.querySelector('[data-testid="tweetText"]'));
    return nodes.filter(node => !nodes.some(other => other !== node && node.contains(other))).filter(node => {
      const value = text(node);
      return value && !metadata.test(value) && !labels.original.test(value) && !labels.translation.test(value) &&
        !/^[\d\s,.万萬千KMB]+$/.test(value) && !/^(?:翻译失败|无法翻译|重试|translation failed|try again)$/i.test(value);
    });
  }
  function postUrl(article) {
    // The timeline may expose the only permalink in the author header.
    // Allow its timestamp here without treating author names as post text.
    let fallback = '', media = '';
    for (const link of article.querySelectorAll('a[href*="/status/"]')) {
      if (link.closest('[data-testid="tweetText"]') || !belongsToPost(article, link)) continue;
      const url = core.canonicalPostUrl(link.getAttribute('href'));
      if (!url) continue;
      const header = link.closest('[data-testid="User-Name"]');
      if (header && header !== article.querySelector('[data-testid="User-Name"]')) continue;
      if (link.querySelector('time')) return url;
      if (header) continue;
      if (/\/photo\/|\/video\//.test(link.href)) media ||= url;
      else fallback ||= url;
    }
    return fallback || media;
  }

  function findTranslation(state, original) {
    return [...state.primary.slice(1), ...state.extras, ...state.primary]
      .find(value => value && value !== original) || "";
  }

  async function waitForValue(read, timeoutMs, settleMs) {
    const start = Date.now();
    let previous = "", stableSince = 0;
    while (Date.now() - start < timeoutMs) {
      const value = read();
      if (value && value === previous && Date.now() - stableSince >= settleMs) return value;
      if (value !== previous) { previous = value; stableSince = Date.now(); }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return read();
  }


  function waitForTranslation(article, getArticle, original, before, beforeGeneric, timeoutMs, settleMs) {
    return new Promise((resolve, reject) => {
      const Observer = article.ownerDocument.defaultView.MutationObserver;
      const observer = new Observer(() => inspect());
      let current, previous = '', previousWasExplicit = false, settleTimer, deadline, replacementCheck;
      function finish(value, error) {
        observer.disconnect();
        clearTimeout(settleTimer);
        clearTimeout(deadline);
        clearInterval(replacementCheck);
        if (error) reject(error); else resolve(value);
      }
      function inspect(settled = false, expired = false) {
        try {
          const next = current?.isConnected ? current : getArticle();
          if (next !== current) {
            observer.disconnect();
            current = next;
            observer.observe(current, { subtree: true, childList: true, characterData: true, attributes: true,
              attributeFilter: ['data-testid', 'lang', 'dir', 'hidden', 'aria-hidden', 'class', 'style'] });
          }
          const state = readState(current);
          const explicit = state.primary.includes(original) && state.primary.find(value => value !== original);
          const named = [...current.querySelectorAll('[data-testid*="translat" i] [dir="auto"], [data-testid="translatedText" i], [data-testid="tweetTranslation" i]')]
            .filter(node => owns(current, node) && visible(node) && !quotedText(current, node) && !node.closest('button, [role="button"], [role="group"]'))
            .map(text).find(value => state.extras.includes(value) && !before.extras.includes(value));
          const confirmed = explicit || named;
          const candidate = confirmed || findTranslation(state, original) || genericTextNodes(current).map(text)
            .find(value => value !== original && !beforeGeneric.has(value)) || '';
          const same = candidate === previous && Boolean(confirmed) === previousWasExplicit;
          if (candidate && (!settleMs || (settled && same))) { finish(candidate); return; }
          if (expired) { finish(''); return; }
          if (!same) {
            clearTimeout(settleTimer);
            previous = candidate;
            previousWasExplicit = Boolean(confirmed);
            if (candidate) settleTimer = setTimeout(() => inspect(true), confirmed ? Math.min(settleMs, 160) : settleMs);
          }
        } catch (error) { finish('', error); }
      }
      deadline = setTimeout(() => inspect(false, true), timeoutMs);
      replacementCheck = setInterval(() => { if (!current?.isConnected) inspect(); }, 100);
      inspect();
    });
  }

  // Profile header controls live outside any <article>, so they need the same
  // label matching without the post-ownership rules.
  const profileTranslate = /^(?:翻译|翻譯|translate)$/i;
  function profileControl(scope, type) {
    const pattern = type === "translation" ? new RegExp(`(?:${labels.translation.source})|(?:${profileTranslate.source})`, "i") : labels[type];
    const matches = [...scope.querySelectorAll('button, [role="button"], a, span, div')].filter(node => {
      const values = [node.textContent || "", node.getAttribute("aria-label") || ""];
      if (!values.some(value => value.length < 100 && pattern.test(value.replace(/\s+/g, " ").trim()))) return false;
      return visible(node);
    });
    const node = matches.find(candidate => !matches.some(other => other !== candidate && candidate.contains(other)));
    if (!node) return null;
    return node.closest('button, [role="button"], a') || node;
  }

  function profileIdentity(scope) {
    const node = scope.querySelector('[data-testid="UserName"]');
    const values = node ? [...node.querySelectorAll('span')].filter(span => !span.querySelector('span')).map(text).filter(Boolean) : [];
    const handle = values.find(value => /^@[a-zA-Z0-9_]{1,15}$/.test(value)) || "";
    return { name: values.find(value => value !== handle) || "", handle };
  }

  function profileBio(scope) {
    const node = scope.querySelector('[data-testid="UserDescription"]');
    if (!node) return "";
    // The attribution ("翻译自 英语") and the toggle labels can sit inside the
    // description container; they are chrome, not part of the introduction.
    return core.cleanText(String(text(node)).split("\n").filter(line => {
      const value = line.trim();
      return !value || !(metadata.test(value) || labels.original.test(value) || labels.translation.test(value) || profileTranslate.test(value));
    }).join("\n"));
  }

  function bioTranslated(scope) {
    return [...scope.querySelectorAll("span, div")].some(node => {
      const value = (node.textContent || "").trim();
      return value.length < 60 && /^(?:翻译自|翻譯自|translated (?:by|from)|translation by|由.{0,30}翻[译譯])/i.test(value) && visible(node);
    });
  }

  // X shows either the original bio or its translation; the requested output
  // needs both, so read one, reveal the other and restore the first view.
  async function captureProfile(scope, options = {}) {
    const timeoutMs = options.timeoutMs ?? 12000;
    const settleMs = options.settleMs ?? 500;
    const read = () => profileBio(scope);
    let bio = "", bioTranslation = read();
    const showOriginal = profileControl(scope, "original");
    if (showOriginal) {
      showOriginal.click();
      bio = await waitForValue(() => {
        const value = read();
        return value && value !== bioTranslation ? value : "";
      }, timeoutMs, settleMs);
      // Copying the translation in place of the original would silently drop
      // the text the user asked for, so stop and ask them to reveal it.
      if (!bio) throw new Error("未能读取简介原文，请点页面上的「显示原文」后重试");
      const showTranslation = profileControl(scope, "translation");
      if (showTranslation) {
        showTranslation.click();
        await waitForValue(() => (read() === bioTranslation ? bioTranslation : ""), Math.min(timeoutMs, 4000), settleMs);
      }
    } else if (bioTranslated(scope)) {
      throw new Error("未能读取简介原文，请点页面上的「显示原文」后重试");
    } else {
      bio = bioTranslation;
      bioTranslation = "";
      const showTranslation = profileControl(scope, "translation");
      if (showTranslation) {
        showTranslation.click();
        bioTranslation = await waitForValue(() => {
          const value = read();
          // Ignore X's inline failure notice: a profile copy should not treat
          // "翻译失败" or "正在翻译" as the introduction.
          return value && value !== bio && !metadata.test(value) && !/^(?:翻译失败|无法翻译|重试|translation failed|try again)/i.test(value) ? value : "";
        }, Math.min(timeoutMs, 6000), settleMs);
      }
    }
    return { ...profileIdentity(scope), bio, bioTranslation };
  }

  // X can remove the button before replacing the preview. Wait for the
  // actual post text to change, including when React replaces the article.
  async function expandPost(getArticle, timeoutMs, settleMs) {
    function values(article) {
      const state = readState(article);
      return [...state.primary, ...state.extras, ...genericTextNodes(article).map(text)];
    }
    const deadline = Date.now() + Math.min(timeoutMs, 5000);
    let expanded = false;
    for (let count = 0; ; count++) {
      const current = getArticle();
      const more = moreControl(current);
      if (!more) return expanded;
      const failure = '未能展开帖子全文，请在原帖点击「显示更多」后重试';
      if (count >= 4 || Date.now() >= deadline) throw new Error(failure);
      const before = new Set(values(current));
      // Some versions wrap the in-place toggle in a permalink.
      if (more.closest('a[href]')) more.addEventListener('click', event => event.preventDefault(), { once: true });
      more.click();
      const changed = await waitForValue(() => {
        const next = getArticle();
        if (moreControl(next) === more) return '';
        return values(next).find(value => value && !before.has(value)) || '';
      }, deadline - Date.now(), Math.min(settleMs, 200));
      if (!changed) throw new Error(failure);
      expanded = true;
    }
  }

  async function captureTexts(article, options = {}) {
    const source = postUrl(article);
    const getArticle = () => {
      const current = options.getArticle ? options.getArticle() : article;
      if (!current?.isConnected || (source && postUrl(current) !== source)) throw new Error('帖子已离开页面，请在原帖上重试');
      return current;
    };
    const timeoutMs = options.timeoutMs ?? 12000;
    const settleMs = options.settleMs ?? 500;
    const includeTranslation = options.includeTranslation !== false;
    if (moreControl(article)) {
      await expandPost(getArticle, timeoutMs, settleMs);
      article = getArticle();
    }
    const initial = readState(article);
    if (initial.primary.length >= 2) return { original: initial.primary[0], translation: includeTranslation ? initial.primary[1] : '' };
    let original = core.cleanText(options.cachedOriginal || "");
    let translation = "";
    const showOriginal = control(article, "original");
    if (showOriginal) {
      translation = initial.primary[0] || initial.extras[0] || "";
      if (!original) {
        showOriginal.click();
        const readOriginal = () => {
          const current = readState(getArticle());
          return [...current.primary, ...current.extras].find(value => value !== translation) || "";
        };
        try {
          original = await waitForValue(readOriginal, timeoutMs, settleMs);
          if (await expandPost(getArticle, timeoutMs, settleMs)) original = readOriginal();
        } finally {
          control(getArticle(), "translation")?.click();
        }
        if (!original) throw new Error('未能读取源语言原文，请在 X 页面显示原文后重试');
      }
    } else {
      original = initial.primary[0] || original || initial.extras[0] || "";
      translation = findTranslation(initial, original);
      const showTranslation = control(article, "translation");
      if (includeTranslation && !translation && showTranslation) {
        const beforeGeneric = new Set(genericTextNodes(article).map(text));
        showTranslation.click();
        translation = await waitForTranslation(article, getArticle, original, initial, beforeGeneric, timeoutMs, settleMs);
        if (await expandPost(getArticle, timeoutMs, settleMs)) {
          const current = getArticle();
          translation = findTranslation(readState(current), original) || genericTextNodes(current).map(text)
            .find(value => value !== original && !beforeGeneric.has(value)) || '';
        }
        if (!translation) throw Object.assign(new Error("X 的译文尚未生成，请展开“显示翻译”后重试"), { translationPending: Boolean(original) });
      }
    }
    return { original, translation: includeTranslation ? translation : '' };
  }

  const api = { owns, text, control, readState, postUrl, captureTexts, captureProfile };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.XCopyExtractor = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
