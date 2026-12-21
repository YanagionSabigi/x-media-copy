const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const extractor = require("../extractor.js");

function fixture(html) {
  const dom = new JSDOM(`<article>${html}</article>`, { url: "https://x.com/author/status/123?s=20" });
  return { dom, article: dom.window.document.querySelector("article"), document: dom.window.document };
}
const fast = { timeoutMs: 600, settleMs: 0 };

test('long post expands the source and then the newly folded translation', async () => {
  const { dom, article, document } = fixture(`<div data-testid="tweetText">Short…<button data-testid="tweet-text-show-more-link">显示更多</button></div>
    <button id="translate">显示翻译</button>`);
  try {
    article.querySelector('button').onclick = () => {
      setTimeout(() => { article.firstElementChild.textContent = 'Short and long'; }, 30);
    };
    document.querySelector('#translate').onclick = () => {
      article.insertAdjacentHTML('beforeend', '<div lang="zh">译文…</div><button data-testid="tweet-text-show-more-link">Show more</button>');
      article.lastElementChild.onclick = function () {
        this.remove();
        setTimeout(() => { article.lastElementChild.textContent = '译文全文'; }, 40);
      };
    };
    assert.deepEqual(await extractor.captureTexts(article, fast), { original: 'Short and long', translation: '译文全文' });
  } finally { dom.window.close(); }
});

test('long post expands the original after switching from manually expanded Chinese', async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">手动展开后的译文全文</div><button id="toggle">显示原文</button>');
  try {
    const toggle = document.querySelector('#toggle');
    toggle.onclick = () => {
      if (toggle.textContent === '显示原文') {
        article.firstElementChild.innerHTML = 'Source…<span role="button">显示更多</span>';
        article.querySelector('span').onclick = () => { article.firstElementChild.textContent = 'Source in full'; };
        toggle.textContent = '显示翻译';
      } else {
        article.firstElementChild.textContent = '手动展开后的译文全文';
        toggle.textContent = '显示原文';
      }
    };
    assert.deepEqual(await extractor.captureTexts(article, fast), { original: 'Source in full', translation: '手动展开后的译文全文' });
    assert.equal(toggle.textContent, '显示原文');
  } finally { dom.window.close(); }
});

test('long post expands both visible languages but leaves quoted controls and ordinary links alone', async () => {
  const { dom, article } = fixture(`
    <div data-testid="tweetText">A…<button>Show more</button></div>
    <div data-testid="tweetText">中…<button>显示更多</button></div>
    <div data-testid="quoteTweet"><button data-testid="tweet-text-show-more-link">显示更多</button></div>
    <div role="link"><div data-testid="User-Name">Other</div><button>Show more</button></div>
    <div role="group"><button>显示更多</button></div>`);
  try {
    const clicked = [];
    article.querySelectorAll('button').forEach((button, index) => {
      button.onclick = () => {
        clicked.push(index);
        button.parentElement.innerHTML = index === 0 ? 'A full post <a href="https://example.com/">Show more</a>' : '中文全文';
      };
    });
    assert.deepEqual(await extractor.captureTexts(article, fast), { original: 'A full post Show more', translation: '中文全文' });
    assert.deepEqual(clicked, [0, 1]);
  } finally { dom.window.close(); }
});

test('long post ignores unrelated show-more actions and expands an adjacent label', async () => {
  const { dom, article } = fixture(`<aside><button>显示更多</button></aside>
    <div data-testid="tweetText">Text…</div><span>显示更多</span>`);
  try {
    let unrelated = 0;
    article.querySelector('button').onclick = () => unrelated++;
    article.querySelector('span').onclick = function () {
      this.previousElementSibling.textContent = 'Text in full';
      this.remove();
    };
    assert.deepEqual(await extractor.captureTexts(article, fast), { original: 'Text in full', translation: '' });
    assert.equal(unrelated, 0);
  } finally { dom.window.close(); }
});

test('long post follows the same permalink when expansion replaces the article', async () => {
  const link = '<a href="/author/status/123"><time>now</time></a>';
  const { dom, article, document } = fixture(`${link}<div data-testid="tweetText">Preview…</div><button>显示更多</button>`);
  try {
    article.querySelector('button').onclick = () => {
      article.outerHTML = `<article>${link}<div data-testid="tweetText">Preview and remainder<button>Show less</button></div></article>`;
    };
    const result = await extractor.captureTexts(article, { ...fast, includeTranslation: false, getArticle: () => document.querySelector('article') });
    assert.deepEqual(result, { original: 'Preview and remainder', translation: '' });
  } finally { dom.window.close(); }
});

test('long post does not copy a different post when the timeline reuses its node', async () => {
  const { dom, article } = fixture('<a href="/a/status/1"><time>now</time></a><div data-testid="tweetText">Preview…</div><button>显示更多</button>');
  try {
    article.querySelector('button').onclick = () => {
      article.innerHTML = '<a href="/a/status/2"><time>now</time></a><div data-testid="tweetText">Someone else</div>';
    };
    await assert.rejects(extractor.captureTexts(article, fast), /离开页面/);
  } finally { dom.window.close(); }
});

test('copies complete destinations from shortened link labels in original and translated text', async () => {
  const destination = 'https://genome.ucsc.edu/cgi-bin/hgTracks?db=hs1&position=chr1%3A123986888-124109287';
  const display = 'genome.ucsc.edu/cgi-bin/hgTrac…';
  const short = 'https://t.co/HtJGPxTmBg';
  const { dom, article } = fixture(`<div data-testid="tweetText">Original <a href="${short}" title="${destination}">${display}</a></div>
    <div data-testid="tweetText">译文（<a href="${destination}"><span>${display}</span></a>）</div>`);
  try {
    assert.deepEqual(await extractor.captureTexts(article, fast), {
      original: 'Original ' + destination, translation: '译文（' + destination + '）'
    });
    const link = article.querySelector('a');
    link.title = 'genome.ucsc.edu/cgi-bin/hgTrac…';
    assert.equal(extractor.text(link), short);
    link.title = 'javascript:alert(1)';
    assert.equal(extractor.text(link), short);
  } finally { dom.window.close(); }
});

test('structural hashtag links remove the entire marked label including punctuation', () => {
  const { dom, article } = fixture('<div data-testid="tweetText">正文 <a href="/hashtag/foo">#foo+bar!</a> 继续 <a href="https://example.com/a#section">链接</a></div>');
  assert.equal(extractor.readState(article).primary[0], '正文  继续 链接');
  dom.window.close();
});
test('removing structured tags also removes their otherwise-empty wrapping brackets', () => {
  const { dom, article } = fixture('<div data-testid="tweetText">正文（<a href="/hashtag/art">#art</a>）\n【<a href="/hashtag/cat">#猫</a>】</div>');
  assert.equal(extractor.readState(article).primary[0], '正文');
  dom.window.close();
});

test("keeps original and translation when both are tweetText blocks", async () => {
  const { dom, article } = fixture('<div data-testid="tweetText">Original</div><div data-testid="tweetText">独立译文</div><span>显示原文</span>');
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Original", translation: "独立译文" });
  dom.window.close();
});

test("clicks a plain span 显示翻译 and waits for an independent lang text block", async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">Original<br>second line<img alt="🐱"></div><div><span id="toggle">显示翻译</span></div>');
  document.getElementById("toggle").onclick = () => {
    setTimeout(() => {
      const translated = document.createElement("div");
      translated.lang = "zh";
      translated.dir = "auto";
      translated.textContent = "中文译文";
      article.append(translated);
    }, 40);
  };
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Original\nsecond line🐱", translation: "中文译文" });
  dom.window.close();
});

test("reads an already expanded translation without another click", async () => {
  const { dom, article } = fixture('<div data-testid="tweetText" lang="en">Original</div><span>由 Grok 翻译</span><div lang="zh">已经生成的译文</div>');
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Original", translation: "已经生成的译文" });
  dom.window.close();
});

test("captures a newly generated dir=auto translation without lang or testid", async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">Original</div><span id="toggle">显示翻译</span>');
  document.getElementById("toggle").onclick = () => {
    const block = document.createElement("div");
    block.dir = "auto"; block.textContent = "不带语言属性的译文"; article.append(block);
  };
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Original", translation: "不带语言属性的译文" });
  dom.window.close();
});

test("uses Grok attribution to recognize an already visible untagged translation", async () => {
  const { dom, article } = fixture('<div><div data-testid="tweetText">Original</div><span>由 Grok 翻译</span><div dir="auto">已显示的不带语言属性的译文</div></div>');
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Original", translation: "已显示的不带语言属性的译文" });
  dom.window.close();
});

test("handles translation replacing original text", async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">Original</div><button id="toggle">显示翻译</button>');
  document.getElementById("toggle").onclick = function () {
    document.querySelector('[data-testid="tweetText"]').textContent = "替换后的译文";
    this.textContent = "显示原文";
  };
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Original", translation: "替换后的译文" });
  dom.window.close();
});

test("recovers original when translation was displayed before extension loaded", async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">已有译文</div><button id="toggle">显示原文</button>');
  document.getElementById("toggle").onclick = function () {
    const translated = this.textContent === "显示原文";
    document.querySelector('[data-testid="tweetText"]').textContent = translated ? "Actual original" : "已有译文";
    this.textContent = translated ? "显示翻译" : "显示原文";
  };
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Actual original", translation: "已有译文" });
  dom.window.close();
});

test('timeline timestamps take priority over links in text and quoted headers', () => {
  const dom = new JSDOM(`<article data-testid="tweet">
    <div data-testid="User-Name"><a href="/author/status/123"><time>main</time></a></div>
    <div data-testid="tweetText"><a href="/other/status/456">link</a></div>
    <div role="link"><div data-testid="User-Name"><a href="/quoted/status/789"><time>quote</time></a></div></div>
  </article>`);
  try {
    const article = dom.window.document.querySelector('article');
    assert.equal(extractor.postUrl(article), 'https://x.com/author/status/123');
    article.querySelector('a').remove();
    assert.equal(extractor.postUrl(article), '');
  } finally { dom.window.close(); }
});

test("ignores quote text and quote status links in the same article", async () => {
  const { dom, article } = fixture(`
    <div data-testid="tweetText">Main post</div><div lang="zh">主帖译文</div>
    <div role="link" tabindex="0"><a href="https://x.com/quoted/status/456"><time>quote</time></a><div data-testid="tweetText">Quote</div><div lang="zh">引用译文</div><img src="https://pbs.twimg.com/media/Quote?format=jpg&name=small"></div>
    <a href="https://x.com/author/status/123?s=20"><time>main</time></a>
    <img src="https://pbs.twimg.com/media/A?format=jpg&name=small"><img src="https://pbs.twimg.com/media/B?format=png&name=large">
  `);
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Main post", translation: "主帖译文" });
  assert.equal(extractor.postUrl(article), "https://x.com/author/status/123");
  dom.window.close();
});

test("reads a translation container without lang attributes and skips its attribution", async () => {
  const { dom, article } = fixture('<div data-testid="tweetText">Original</div><div data-testid="translation"><span>Translated by Grok</span><div dir="auto">Translation without lang</div></div>');
  assert.deepEqual(await extractor.captureTexts(article, fast), { original: "Original", translation: "Translation without lang" });
  dom.window.close();
});

test('a definitive translation can finish before heuristic settling', async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">Source</div><button id="toggle">Show translation</button>');
  let expired;
  try {
    document.querySelector('#toggle').onclick = () => setTimeout(() => {
      article.insertAdjacentHTML('beforeend', '<div data-testid="tweetText">译文</div>');
    }, 10);
    const result = await Promise.race([
      extractor.captureTexts(article, { timeoutMs: 1600, settleMs: 900 }),
      new Promise((_, reject) => { expired = setTimeout(() => reject(new Error('Explicit translation waited for settling')), 550); })
    ]);
    assert.deepEqual(result, { original: 'Source', translation: '译文' });
  } finally { clearTimeout(expired); dom.window.close(); }
});

test('an explicit translation can finish filling the same node before it is copied', async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">Source</div><button id="toggle">Show translation</button>');
  let update;
  try {
    document.querySelector('#toggle').onclick = () => {
      article.insertAdjacentHTML('beforeend', '<div data-testid="translatedText">第一部分</div>');
      update = setTimeout(() => { document.querySelector('[data-testid="translatedText"]').textContent += '和第二部分'; }, 100);
    };
    assert.deepEqual(await extractor.captureTexts(article, { timeoutMs: 1000, settleMs: 500 }),
      { original: 'Source', translation: '第一部分和第二部分' });
  } finally { clearTimeout(update); dom.window.close(); }
});

test("translation timeout fails visibly rather than silently copying source only", async () => {
  const { dom, article } = fixture('<div data-testid="tweetText">Original</div><span>显示翻译</span>');
  await assert.rejects(extractor.captureTexts(article, { timeoutMs: 120, settleMs: 0 }), /译文尚未生成/);
  dom.window.close();
});

test('original-only capture never requests translation', async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">Original</div><button id="translate">显示翻译</button>');
  let clicks = 0; document.querySelector('#translate').onclick = () => clicks++;
  assert.deepEqual(await extractor.captureTexts(article, { ...fast, includeTranslation: false }), { original: 'Original', translation: '' });
  assert.equal(clicks, 0); dom.window.close();
});

test('original-only capture recovers source from replaced translation and restores display', async () => {
  const { dom, article, document } = fixture('<div data-testid="tweetText">已有译文</div><button id="toggle">显示原文</button>');
  document.querySelector('#toggle').onclick = function () {
    const translated = this.textContent === '显示原文';
    document.querySelector('[data-testid="tweetText"]').textContent = translated ? 'Actual source' : '已有译文';
    this.textContent = translated ? '显示翻译' : '显示原文';
  };
  assert.deepEqual(await extractor.captureTexts(article, { ...fast, includeTranslation: false }), { original: 'Actual source', translation: '' });
  assert.equal(document.querySelector('[data-testid="tweetText"]').textContent, '已有译文');
  dom.window.close();
});

test('original-only capture fails if X cannot reveal the real source', async () => {
  const { dom, article } = fixture('<div data-testid="tweetText">Only translation</div><button>显示原文</button>');
  try {
    await assert.rejects(extractor.captureTexts(article, { timeoutMs: 120, settleMs: 0, includeTranslation: false }), /未能读取源语言原文/);
  } finally { dom.window.close(); }
});

test('profile capture reads the translated bio, its original and restores the translation', async () => {
  const dom = new JSDOM(`
    <div id="profile">
      <div data-testid="UserName"><span><span>rabi 🌸</span></span><span>@rabiadraw</span></div>
      <div data-testid="UserDescription" dir="auto">我画当下喜欢的任何东西。不用AI。</div>
      <div class="translate"><span>翻译自 英语</span><button id="show">显示原文</button></div>
    </div>`, { url: 'https://x.com/rabiadraw/media' });
  const document = dom.window.document;
  document.querySelector('#show').addEventListener('click', function () {
    const translated = this.textContent === '显示原文';
    document.querySelector('[data-testid="UserDescription"]').textContent = translated
      ? 'I draw whatever I like at the moment. NO A*I.'
      : '我画当下喜欢的任何东西。不用AI。';
    this.textContent = translated ? '显示翻译' : '显示原文';
  });
  const scope = document.querySelector('#profile');
  const result = await extractor.captureProfile(scope, { timeoutMs: 2000, settleMs: 10 });
  assert.equal(result.name, 'rabi 🌸');
  assert.equal(result.handle, '@rabiadraw');
  assert.equal(result.bio, 'I draw whatever I like at the moment. NO A*I.');
  assert.equal(result.bioTranslation, '我画当下喜欢的任何东西。不用AI。');
  assert.equal(document.querySelector('[data-testid="UserDescription"]').textContent, '我画当下喜欢的任何东西。不用AI。');
  dom.window.close();
});

test('profile capture keeps the original when no translation exists and never clicks a post control', async () => {
  const dom = new JSDOM(`<div id="profile">
      <div data-testid="UserName"><span>rabi</span><span>@rabiadraw</span></div>
      <div data-testid="UserDescription">Only original</div>
    </div><div id="elsewhere"><button>显示翻译</button></div>`, { url: 'https://x.com/rabiadraw/media' });
  let clicks = 0;
  dom.window.document.querySelector('#elsewhere button').addEventListener('click', () => clicks++);
  const result = await extractor.captureProfile(dom.window.document.querySelector('#profile'), { timeoutMs: 200, settleMs: 10 });
  assert.equal(result.bio, 'Only original');
  assert.equal(result.bioTranslation, '');
  assert.equal(clicks, 0, 'controls outside the profile header must be ignored');
  dom.window.close();
});

test('profile capture ignores the inline translation failure notice', async () => {
  const dom = new JSDOM(`<div id="profile">
      <div data-testid="UserName"><span>rabi</span><span>@rabiadraw</span></div>
      <div data-testid="UserDescription">Original bio</div>
      <div><button id="tr">显示翻译</button></div>
    </div>`, { url: 'https://x.com/rabiadraw/media' });
  const document = dom.window.document, button = document.querySelector('#tr');
  button.addEventListener('click', () => {
    document.querySelector('[data-testid="UserDescription"]').textContent = '翻译失败，请重试';
    button.textContent = '显示原文';
  });
  const result = await extractor.captureProfile(document.querySelector('#profile'), { timeoutMs: 600, settleMs: 10 });
  assert.equal(result.bio, 'Original bio');
  assert.equal(result.bioTranslation, '');
  dom.window.close();
});

test('profile capture fails clearly when the original bio cannot be revealed', async () => {
  const dom = new JSDOM(`<div id="profile">
      <div data-testid="UserName"><span>rabi</span><span>@rabiadraw</span></div>
      <div data-testid="UserDescription">中文简介</div>
      <div><span>翻译自 英语</span><button id="show">显示原文</button></div>
    </div>`, { url: 'https://x.com/rabiadraw/media' });
  try {
    await assert.rejects(extractor.captureProfile(dom.window.document.querySelector('#profile'), { timeoutMs: 300, settleMs: 10 }), /简介原文/);
  } finally { dom.window.close(); }
});

test('profile capture refuses to pass a translation off as the original', async () => {
  const dom = new JSDOM(`<div id="profile">
      <div data-testid="UserName"><span>rabi</span><span>@rabiadraw</span></div>
      <div data-testid="UserDescription">中文简介</div>
      <div><span>翻译自 英语</span></div>
    </div>`, { url: 'https://x.com/rabiadraw/media' });
  try {
    await assert.rejects(extractor.captureProfile(dom.window.document.querySelector('#profile'), { timeoutMs: 200, settleMs: 10 }), /简介原文/);
  } finally { dom.window.close(); }
});

test('profile capture strips the translation attribution from the bio text', async () => {
  const dom = new JSDOM(`<div id="profile">
      <div data-testid="UserName"><span>rabi</span><span>@rabiadraw</span></div>
      <div data-testid="UserDescription">中文简介<br>翻译自 英语</div>
      <div><button id="show">显示原文</button></div>
    </div>`, { url: 'https://x.com/rabiadraw/media' });
  const document = dom.window.document, bio = document.querySelector('[data-testid="UserDescription"]');
  document.querySelector('#show').addEventListener('click', function () {
    bio.textContent = 'English bio';
    this.textContent = '翻译';
  });
  try {
    const result = await extractor.captureProfile(document.querySelector('#profile'), { timeoutMs: 1000, settleMs: 10 });
    assert.equal(result.bio, 'English bio');
    assert.equal(result.bioTranslation, '中文简介');
  } finally { dom.window.close(); }
});

// x.com/Clara1587151/status/2120411821920383303 quotes another post. X renders
// the quote as a clickable card that repeats the quoted author's header; the
// card does not guarantee an inner /status/ anchor, so the quoted text used to
// be read as this post's own text. The second block then passed for the
// translation and the real translation was dropped from the copy.
const quotedPost = `
  <div data-testid="User-Name"><span>Harum</span><span>@arr4m</span></div>
  <div data-testid="tweetText" lang="in">Lagi pengen kelapa mudaa, dibantuin sama sodarakuu bukanyaa.... xixiixxi</div>
  <div lang="zh" dir="auto">好想喝嫩椰子，被姐妹们帮忙，结果不是……哈哈哈</div>
  <img src="https://pbs.twimg.com/amplify_video_thumb/2120405328080916480/img/cover.jpg">`;
const ownPost = {
  original: 'चूहे को हाथ का "गुफा जैसा" अहसास अच्छा लगता है और उसे हाथ से बाहर निकलना पसंद है।',
  translation: '老鼠喜欢手带来的“洞穴般”触感，也喜欢从手里钻出去。'
};
function quotePost(card) {
  const dom = new JSDOM(`<article data-testid="tweet">
    <div data-testid="User-Name"><span>Clara</span><span>@Clara1587151</span></div>
    <div data-testid="tweetText" lang="hi">${ownPost.original}</div>
    <div lang="zh" dir="auto">${ownPost.translation}</div>
    ${card}
    <a href="/Clara1587151/status/2120411821920383303"><time>上午7:02 · 2026年11月11日</time></a>
    <div role="group"><button data-testid="like">喜欢</button></div>
  </article>`, { url: 'https://x.com/Clara1587151/status/2120411821920383303' });
  return { dom, article: dom.window.document.querySelector('article') };
}

for (const [shape, card] of [
  ['a clickable card without a status anchor', `<div role="link" tabindex="0">${quotedPost}</div>`],
  ['a clickable card without tabindex', `<div role="link">${quotedPost}</div>`],
  ['a nested post container', `<div data-testid="tweet">${quotedPost}</div>`],
  ['a card without any X marker', `<div class="quote-card">${quotedPost}</div>`]
]) {
  test(`keeps this post's own text and translation when the quote is ${shape}`, async () => {
    const { dom, article } = quotePost(card);
    try {
      assert.deepEqual(await extractor.captureTexts(article, fast), ownPost);
      assert.equal(extractor.readState(article).primary.length, 1);
      assert.equal(extractor.postUrl(article), 'https://x.com/Clara1587151/status/2120411821920383303');
    } finally { dom.window.close(); }
  });
}

test('still ignores a quote card whose status link is inside the clickable card', async () => {
  const { dom, article } = quotePost(`<div role="link" tabindex="0">${quotedPost}
    <a href="https://x.com/arr4m/status/2120405383764484443"><time>quote time</time></a></div>`);
  try {
    assert.deepEqual(await extractor.captureTexts(article, fast), ownPost);
    assert.equal(extractor.postUrl(article), 'https://x.com/Clara1587151/status/2120411821920383303');
  } finally { dom.window.close(); }
});
