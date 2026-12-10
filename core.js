(function (root) {
  "use strict";

  function cleanText(value) {
    return String(value || "").replace(/\r\n?/g, "\n").replace(/[\t ]+\n/g, "\n").trim();
  }

  function stripHashtags(value) {
    // Keep URL fragments and ordinary uses such as C# intact. Unicode covers
    // Chinese/Japanese tags, combining marks, digits and underscores.
    const parts = cleanText(value).split(/(https?:\/\/[^\s]+)/gi);
    const tag = /(?<![\p{L}\p{M}\p{N}_])(?:[#＃][\p{L}\p{M}\p{N}_]+(?:[.\-・･'’＆&][\p{L}\p{M}\p{N}_]+)*)+/gu;
    const pairs = [['(', ')'], ['（', '）'], ['[', ']'], ['【', '】'], ['「', '」'], ['『', '』']];
    const cleaned = parts.map((part, index) => {
      if (index % 2) return part;
      return part.split('\n').map(line => {
        const hadTag = new RegExp(tag.source, 'u').test(line);
        // Remove brackets only when their entire content consists of tags.
        for (const [open, close] of pairs) {
          let start = line.indexOf(open);
          while (start !== -1) {
            const end = line.indexOf(close, start + 1);
            if (end === -1) break;
            const inside = line.slice(start + 1, end);
            if (new RegExp(tag.source, 'u').test(inside) && !inside.replace(tag, '').trim()) {
              line = line.slice(0, start) + line.slice(end + 1);
            } else start = end;
            start = line.indexOf(open, start);
          }
        }
        line = line.replace(tag, '');
        return hadTag && /^[\s\p{P}\p{S}]*$/u.test(line) ? '' : line;
      }).join('\n');
    }).join("");
    return cleanText(cleaned.replace(/[\t ]{2,}/g, " ")
      .replace(/^[\t ]+|[\t ]+$/gm, "").replace(/\n{3,}/g, "\n\n"));
  }

  function canonicalPostUrl(raw) {
    try {
      const url = new URL(raw, "https://x.com");
      if (!/^(?:(?:www|mobile)\.)?(?:x\.com|twitter\.com)$/.test(url.hostname)) return "";
      if (!["https:", "http:"].includes(url.protocol)) return "";
      const path = url.pathname.match(/^\/(?:i\/web|i|[a-zA-Z0-9_]+)\/status\/[0-9]+/);
      return path ? `https://x.com${path[0]}` : "";
    } catch { return ""; }
  }

  function canonicalProfileUrl(raw) {
    try {
      const url = new URL(raw, "https://x.com");
      if (!/^(?:(?:www|mobile)\.)?(?:x\.com|twitter\.com)$/.test(url.hostname)) return "";
      if (!["https:", "http:"].includes(url.protocol)) return "";
      const path = url.pathname.match(/^\/([a-zA-Z0-9_]{1,15})(?:\/(?:media|with_replies|highlights|articles|photo|verified_followers))?\/?$/);
      return path ? `https://x.com/${path[1]}` : "";
    } catch { return ""; }
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    })[char]);
  }

  function htmlText(value) {
    return escapeHtml(value).replace(/\n/g, "<br>");
  }

  // Local image references let QQ paste originals that are too large for one
  // data-URI HTML record. Only drive paths and image extensions are accepted.
  function fileImageUrl(raw) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'file:' || url.hostname || url.search || url.hash ||
          !/\.(?:png|jpe?g|webp|gif)$/i.test(url.pathname)) return '';
      return url.href;
    } catch { return ''; }
  }

  function gifFileUrl(raw) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'file:' || url.hostname || url.search || url.hash ||
          !/\.gif$/i.test(url.pathname)) return '';
      return url.href;
    } catch { return ''; }
  }

  function buildClipboardPayload({ original, translation, postUrl, images = [], gifFileUrls = [], mergedImage = null, mergedImageFileUrl = '' }) {
    original = stripHashtags(original);
    translation = stripHashtags(translation);
    postUrl = canonicalPostUrl(postUrl);
    const sections = [];
    if (original) sections.push(original);
    if (translation) sections.push(translation);
    const text = sections.join("\n\n");
    const plain = [text, postUrl].filter(Boolean).join('\n');

    const htmlSections = [];
    if (original) htmlSections.push(htmlText(original));
    if (translation) htmlSections.push(htmlText(translation));
    let imageHtml = '', localSource = '', hasStaticImage = false;
    if (mergedImageFileUrl) {
      try {
        const url = new URL(mergedImageFileUrl);
        if (!mergedImage || images.length !== 1 || images[0] !== mergedImage || url.protocol !== 'file:' || url.hostname || url.search || url.hash || !url.pathname.toLowerCase().endsWith('.png')) throw new Error();
        localSource = url.href;
      } catch { throw new Error('合图的本地文件引用无效'); }
    }
    for (const item of images) {
      const local = item?.fileUrl ? fileImageUrl(item.fileUrl) : localSource;
      if (item?.fileUrl && !local) throw new Error('图片的本地文件引用无效');
      if (local || /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/=]+$/.test(item.dataUrl || '')) {
        if (!/\.gif$/i.test(local)) hasStaticImage = true;
        imageHtml += `<img src="${escapeHtml(local || item.dataUrl)}" alt="" style="max-width:100%;height:auto;vertical-align:bottom">`;
      }
    }
    if (!Array.isArray(gifFileUrls)) throw new Error('GIF 文件列表无效');
    let gifHtml = '';
    for (const raw of gifFileUrls) {
      const local = gifFileUrl(raw);
      if (!local) throw new Error('GIF 的本地文件引用无效');
      gifHtml += `<img src="${escapeHtml(local)}" alt="" style="max-width:100%;height:auto;vertical-align:bottom">`;
    }
    const body = htmlSections.join('<br><br>');
    const link = postUrl ? `<a href="${escapeHtml(postUrl)}">${escapeHtml(postUrl)}</a>` : '';
    const content = [body, imageHtml, gifHtml].filter(Boolean).join('<br>');
    // Keep the single leading space visible when a chat pastes a GIF-only record.
    const prefix = !text && !hasStaticImage && (imageHtml || gifHtml) ? '&nbsp;' : '';
    return { plain, html: `<div>${prefix}${[content, link].filter(Boolean).join('<br>')}</div>` };
  }

  // A profile media batch: author block, bio, its translation, the profile
  // link, then the selected originals in the order they were chosen.
  function buildProfilePayload({ name, handle, bio, bioTranslation, profileUrl, images = [] }) {
    const head = [cleanText(name), cleanText(handle)].filter(Boolean).join("\n");
    const original = cleanText(bio);
    const translated = cleanText(bioTranslation);
    const url = canonicalProfileUrl(profileUrl);
    const plain = [head, original, translated, url].filter(Boolean).join("\n\n");
    let imageHtml = '';
    for (const item of images) {
      const local = item?.fileUrl ? fileImageUrl(item.fileUrl) : '';
      if (item?.fileUrl && !local) throw new Error('图片的本地文件引用无效');
      if (local || /^data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/=]+$/.test(item.dataUrl || '')) {
        imageHtml += `<img src="${escapeHtml(local || item.dataUrl)}" alt="" style="max-width:100%;height:auto;vertical-align:bottom">`;
      }
    }
    const body = [head, original, translated].filter(Boolean).map(htmlText).join('<br><br>');
    const link = url ? `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>` : '';
    // The profile link reads as the source line; the images follow it.
    return { plain, html: `<div>${[body, link, imageHtml].filter(Boolean).join('<br><br>')}</div>` };
  }

  async function readImagePairs(urls, read) {
    // Two 16 MiB originals expand to under 43 MiB of Base64 per response.
    const pending = [];
    for (let index = 0; index < urls.length; index += 2) pending.push(read(urls.slice(index, index + 2)));
    return (await Promise.all(pending)).flat();
  }
  const api = { cleanText, stripHashtags, canonicalPostUrl, canonicalProfileUrl, buildClipboardPayload, buildProfilePayload, readImagePairs };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.XCopyCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
