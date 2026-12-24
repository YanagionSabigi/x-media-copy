(function (root) {
  'use strict';
  // X now allows twenty photos in one post, and that is also QQ's per-paste
  // image limit. Keep every photo X can attach instead of truncating at 16.
  const MAX_MEDIA = 20;
  function originalImageUrl(raw) {
    try {
      const u = new URL(raw);
      if (u.protocol !== 'https:' || u.hostname !== 'pbs.twimg.com' || !/^\/media\/[\w-]+(?:\.[a-z]+)?(?::[\w]+)?$/i.test(u.pathname)) return '';
      const extension = u.pathname.match(/\.(jpg|jpeg|png|webp)(?::\w+)?$/i)?.[1];
      let format = (u.searchParams.get('format') || extension || 'jpg').toLowerCase();
      if (!['png', 'jpg', 'jpeg'].includes(format)) format = 'jpg';
      if (format === 'jpeg') format = 'jpg';
      const pathname = u.pathname.replace(/\.[a-z]+(?::\w+)?$|:\w+$/i, '');
      return `https://pbs.twimg.com${pathname}?format=${format}&name=orig`;
    } catch { return ''; }
  }
  function validVideoUrl(raw) {
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && u.hostname === 'video.twimg.com' && !u.username && !u.password &&
        /^\/(?:ext_tw_video|amplify_video|tweet_video)\/[\w/.,%-]+\.mp4$/i.test(u.pathname) ? u.href : '';
    } catch { return ''; }
  }
  function identity(raw) {
    try {
      const u = new URL(raw);
      if (!['pbs.twimg.com', 'video.twimg.com'].includes(u.hostname)) return '';
      return u.pathname.match(/^\/(?:ext_tw_video(?:_thumb)?|amplify_video(?:_thumb)?)\/(\d+)(?:\/|$)/)?.[1] ||
        u.pathname.match(/^\/tweet_video(?:_thumb)?\/([\w-]+)(?:\.|\/|$)/)?.[1] || '';
    } catch { return ''; }
  }
  function normalizeMedia(item) {
    if (!item || !['photo', 'video', 'animated_gif'].includes(item.type)) return null;
    const poster = String(item.media_url_https || item.poster || '').slice(0, 2048);
    const candidates = (item.video_info?.variants || item.variants || []).filter(v => v.content_type === 'video/mp4' && validVideoUrl(v.url));
    candidates.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
    const url = item.type === 'photo' ? originalImageUrl(item.media_url_https || item.url) : validVideoUrl(candidates[0]?.url || item.url);
    const rate = Number(item.video_info?.frame_rate || item.video_info?.fps || item.fps);
    return { type: item.type, id: String(item.id_str || item.id || identity(poster) || identity(url)).slice(0, 100),
      ...(rate > 0 && rate <= 240 && { fps: rate }),
      mediaKey: String(item.media_key || item.mediaKey || '').slice(0, 100), url, poster,
      bitrate: Number(candidates[0]?.bitrate || item.bitrate) || 0,
      width: Number(item.original_info?.width || item.width) || 0,
      height: Number(item.original_info?.height || item.height) || 0,
      durationMs: Number(item.video_info?.duration_millis || item.durationMs) || 0 };
  }
  function collectRecords(json, expandedLinks) {
    const stack = [json], seen = new Set(), records = new Map();
    let count = 0;
    while (stack.length && count++ < 40000) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      // Both legacy entities.urls and long-post entity_set.urls contain these pairs.
      if (expandedLinks && expandedLinks.size < 500 && typeof node.expanded_url === 'string' &&
          /^https?:\/\/t\.co\/[a-z0-9]+$/i.test(node.url)) {
        expandedLinks.set(node.url, node.expanded_url);
      }
      const legacy = node.legacy || node;
      const postId = String(node.rest_id || legacy.id_str || '');
      const list = legacy.extended_entities?.media || legacy.entities?.media;
      if (/^\d+$/.test(postId) && Array.isArray(list)) {
        const media = list.slice(0, MAX_MEDIA).map(normalizeMedia).filter(Boolean);
        if (media.length) records.set(postId, { postId, media });
      }
      const values = Object.values(node);
      for (let i = values.length - 1; i >= 0; i--) if (values[i] && typeof values[i] === 'object') stack.push(values[i]);
    }
    return [...records.values()];
  }
  function collectDom(article, owns) {
    const output = [], keys = new Set(), nodes = new Map();
    const add = (item, node) => {
      const key = `${item.type}:${item.url || item.id || item.poster}`;
      if (!keys.has(key)) { keys.add(key); output.push(item); nodes.set(item, node); }
    };
    for (const img of article.querySelectorAll('img')) {
      if (!owns(article, img)) continue;
      const src = img.getAttribute('src') || '';
      const url = originalImageUrl(src);
      if (url && !img.closest('[data-testid="videoPlayer"], [data-testid="card.wrapper"]')) add(normalizeMedia({ type: 'photo', url }), img);
      else if (/^https:\/\/pbs\.twimg\.com\/tweet_video_thumb\//.test(src)) {
        const id = identity(src);
        if (id) add(normalizeMedia({ type: 'animated_gif', id, poster: src, url: `https://video.twimg.com/tweet_video/${id}.mp4` }), img);
      }
    }
    for (const video of article.querySelectorAll('video')) {
      if (!owns(article, video)) continue;
      const poster = video.getAttribute('poster') || '';
      const id = identity(poster);
      const gif = /^https:\/\/pbs\.twimg\.com\/tweet_video_thumb\//.test(poster);
      add(normalizeMedia({ type: gif ? 'animated_gif' : 'video', id, poster,
        url: gif && id ? `https://video.twimg.com/tweet_video/${id}.mp4` : validVideoUrl(video.currentSrc || video.getAttribute('src') || video.querySelector('source')?.src) }), video);
    }
    // An unloaded player still needs an explicit unresolved entry.
    for (const player of article.querySelectorAll('[data-testid="videoPlayer"]')) {
      if (owns(article, player) && !player.querySelector('video, img[src*="tweet_video_thumb"]')) add(normalizeMedia({ type: 'video' }), player);
    }
    // DOM fallback must preserve the interleaving of photos and players.
    return output.sort((a, b) => nodes.get(a).compareDocumentPosition(nodes.get(b)) & 4 ? -1 : 1);
  }
  function matchCaptured(evidence, captured) {
    return evidence.map(item => {
      if (item.type === 'photo' || item.url) return item;
      const id = identity(item.poster) || (/^[\w-]+$/.test(item.id || '') ? item.id : '');
      if (!id) return null;
      const matches = (captured || []).filter(record => validVideoUrl(record.url) && identity(record.url) === id);
      // Resolution in known X URLs is stronger than captured segment byte sizes.
      matches.sort((a, b) => {
        const area = u => { const m = u.match(/\/(\d+)x(\d+)\//); return m ? Number(m[1]) * Number(m[2]) : 0; };
        return area(b.url) - area(a.url);
      });
      return matches.length ? { ...item, url: validVideoUrl(matches[0].url) } : null;
    }).filter(Boolean);
  }
  function selectMedia(records, domEvidence) {
    const list = (records?.length ? records : domEvidence || []).map(normalizeMedia).filter(Boolean);
    const seen = new Set();
    return list.filter(item => { const key = `${item.type}:${item.id || item.url || item.poster}`; if (seen.has(key)) return false; seen.add(key); return true; });
  }
  const api = { MAX_MEDIA, originalImageUrl, validVideoUrl, identity, normalizeMedia, collectRecords, collectDom, matchCaptured, selectMedia };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.XCopyMedia = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
