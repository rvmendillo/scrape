'use strict';
// End-to-end tests for app/scraper.js in a real browser engine.
// Run: npm test  (needs Playwright with Chromium available to require()).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const ENGINE = fs.readFileSync(path.join(ROOT, 'app/scraper.js'), 'utf8');
const ORIGINAL = fs.readFileSync(path.join(ROOT, 'original/scraper.js'), 'utf8');
const SAMPLE = name => 'file://' + path.join(ROOT, 'app', name);

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser.close(); });

async function open(html, { engine = ENGINE, url } = {}) {
  const page = await browser.newPage();
  page.on('pageerror', error => { throw error; });
  if (url) await page.goto(url);
  else await page.setContent(html);
  await page.addScriptTag({ content: engine });
  return page;
}
const run = (page, fn, arg) => page.evaluate(fn, arg);
// Mirrors the native call: JSON.stringify(ReyScrape.extractHTML(html, source, config)).
const extractHTML = (page, html, source, config) =>
  run(page, ([h, s, c]) => JSON.parse(JSON.stringify(ReyScrape.extractHTML(h, s, c))), [html, source, config]);
const field = (name, selector, kind = 'text', extra = {}) => ({ name, selector, kind, attribute: '', multiple: false, ...extra });

// ---- Contract with the native app ------------------------------------------

test('exposes every method the native app calls, with 3.2 result keys', async () => {
  const page = await open('', { url: SAMPLE('catalog.html') });
  const shape = await run(page, () => {
    const s = ReyScrape.suggest();
    const i = ReyScrape.inspect(s);
    const e = ReyScrape.extractHTML(document.documentElement.outerHTML, 'https://shop.example/', s);
    return {
      methods: ['publicProfile', 'setPicking', 'describe', 'table', 'inspect', 'suggest', 'extractHTML', 'extract'].map(m => typeof ReyScrape[m]),
      suggestKeys: Object.keys(s).sort(),
      fieldKeys: s.fields.map(f => Object.keys(f).sort().join()),
      inspectKeys: Object.keys(i).sort(),
      extractKeys: Object.keys(e).sort(),
      types: [typeof e.matchedRows, typeof e.truncated, typeof e.nextURL, Array.isArray(e.rows), e.rows.every(r => r.every(c => typeof c === 'string'))]
    };
  });
  assert.deepEqual(shape.methods, Array(8).fill('function'));
  assert.deepEqual(shape.suggestKeys, ['fields', 'rowSelector']);
  for (const keys of shape.fieldKeys) assert.equal(keys, 'attribute,kind,multiple,name,selector');
  assert.deepEqual(shape.inspectKeys, ['checked', 'count', 'fields']);
  assert.deepEqual(shape.extractKeys, ['columns', 'matchedRows', 'nextURL', 'rows', 'truncated']);
  assert.deepEqual(shape.types, ['number', 'boolean', 'string', true, true]);
  await page.close();
});

test('field kinds stay within the native enum (text, link, image, attribute)', async () => {
  for (const sample of ['catalog.html', 'quotes.html', 'table.html']) {
    const page = await open('', { url: SAMPLE(sample) });
    const kinds = await run(page, () => ReyScrape.suggest().fields.map(f => f.kind));
    for (const kind of kinds) assert.ok(['text', 'link', 'image', 'attribute'].includes(kind), sample + ': ' + kind);
    await page.close();
  }
});

test('second injection keeps the first instance', async () => {
  const page = await open('<p>x</p>');
  await run(page, () => { ReyScrape.marker = 1; });
  await page.addScriptTag({ content: ENGINE });
  assert.equal(await run(page, () => ReyScrape.marker), 1);
  await page.close();
});

// ---- Bundled sample pages ----------------------------------------------------

test('catalog sample: auto detect finds every product column and the link', async () => {
  const page = await open('', { url: SAMPLE('catalog.html') });
  const html = await run(page, () => document.documentElement.outerHTML);
  const config = await run(page, () => ReyScrape.suggest());
  assert.equal(config.rowSelector, 'article.product');
  assert.deepEqual(config.fields.map(f => f.name), ['Number', 'Name', 'Category', 'Price', 'Stock', 'URL']);
  const result = await extractHTML(page, html, 'https://shop.example/list', config);
  assert.equal(result.matchedRows, 6);
  assert.deepEqual(result.rows[0], ['01 / DESK', 'Dot grid notebook', 'Stationery', '₱240.00', 'In stock', 'https://shop.example/products/dot-notebook']);
  await page.close();
});

test('quotes sample: splits text, author and multi-value tags', async () => {
  const page = await open('', { url: SAMPLE('quotes.html') });
  const config = await run(page, () => ReyScrape.suggest());
  assert.equal(config.rowSelector, 'article.quote');
  assert.deepEqual(config.fields.map(f => [f.name, f.multiple]), [['Text', false], ['Author', false], ['Tags', true]]);
  const result = await run(page, c => ReyScrape.extract(c), config);
  assert.equal(result.rows.length, 5);
  assert.deepEqual(result.rows[0], ['A small experiment can make a large idea feel possible.', 'Mira Santos', 'learning | curiosity']);
  await page.close();
});

test('table sample: Table preset reads header names and all rows', async () => {
  const page = await open('', { url: SAMPLE('table.html') });
  const config = await run(page, () => ReyScrape.table());
  assert.deepEqual(config.fields.map(f => f.name), ['Workshop', 'Day', 'Time', 'Seats']);
  const result = await run(page, c => ReyScrape.extract(c), config);
  assert.deepEqual(result.rows, [
    ['Creative coding', 'Monday', '18:00', '12'], ['Piano patterns', 'Wednesday', '19:00', '8'],
    ['Paper & collage', 'Friday', '17:30', '15'], ['Build a tiny app', 'Saturday', '10:00', '10']]);
  await page.close();
});

test('recipes saved by 3.2 give the same rows in 3.3', async () => {
  for (const sample of ['catalog.html', 'quotes.html', 'table.html']) {
    const old = await open('', { url: SAMPLE(sample), engine: ORIGINAL });
    const recipe = await run(old, () => ReyScrape.suggest());
    const html = await run(old, () => document.documentElement.outerHTML);
    const before = await extractHTML(old, html, 'https://site.example/a', recipe);
    const page = await open('', { url: SAMPLE(sample) });
    const now = await extractHTML(page, html, 'https://site.example/a', recipe);
    // 3.3 only adds a space between adjacent blocks ("possible.Mira" became
    // "possible. Mira"); with spaces ignored the output must be identical.
    const squash = r => ({ ...r, rows: r.rows.map(row => row.map(c => c.replace(/\s+/g, ''))) });
    assert.deepEqual(squash(now), squash(before), sample);
    assert.deepEqual(now.columns, before.columns);
    await old.close(); await page.close();
  }
});

// ---- Extraction --------------------------------------------------------------

test('downloaded HTML is inert: no scripts, handlers or loads run', async () => {
  const page = await open('<p>host</p>');
  const html = `<html><body><script>window.top.__ran = 1</script>
    <img src="x" onerror="window.top.__ran = 2"><svg onload="window.top.__ran = 3"></svg>
    <iframe srcdoc="<script>parent.__ran=4</script>"></iframe><div class="r">ok</div></body></html>`;
  const result = await extractHTML(page, html, 'https://a.example/', { rowSelector: '.r', fields: [field('A', ':scope')] });
  await page.waitForTimeout(200);
  assert.deepEqual(result.rows, [['ok']]);
  assert.equal(await run(page, () => window.__ran), undefined);
  await page.close();
});

test('text skips script/style and keeps adjacent blocks apart', async () => {
  const page = await open('<p>x</p>');
  const html = '<div class="r"><style>.x{}</style><script>var a=1</script><p>One</p><p>Two</p>Three<br>Four<noscript>no</noscript></div>';
  const result = await extractHTML(page, html, 'https://a.example/', { rowSelector: '.r', fields: [field('T', ':scope')] });
  assert.deepEqual(result.rows, [['One Two Three Four']]);
  await page.close();
});

test('images: lazy data-src, srcset, picture and background-image', async () => {
  const page = await open('<p>x</p>');
  const html = `
    <div class="r"><img src="data:image/gif;base64,R0l" data-src="/lazy.jpg"></div>
    <div class="r"><img src="/img/spacer.gif" data-lazy-src="/lazy2.jpg"></div>
    <div class="r"><img srcset="/s.jpg 320w, /l.jpg 1200w, /m.jpg 640w"></div>
    <div class="r"><picture><source srcset="/p.webp 1x, /p2.webp 2x"><img></picture></div>
    <div class="r"><div style="background-image: url('/bg.png')">x</div></div>
    <div class="r"><img src="javascript:alert(1)"></div>`;
  const result = await extractHTML(page, html, 'https://a.example/list/', { rowSelector: '.r', fields: [field('I', ':scope', 'image')] });
  assert.deepEqual(result.rows.map(r => r[0]), [
    'https://a.example/lazy.jpg', 'https://a.example/lazy2.jpg', 'https://a.example/l.jpg',
    'https://a.example/p2.webp', 'https://a.example/bg.png']);
  assert.equal(result.matchedRows, 6);
  await page.close();
});

test('links: from a card, from text inside a link, and unsafe schemes dropped', async () => {
  const page = await open('<p>x</p>');
  const html = `
    <li class="r"><a href="item/1">One</a></li>
    <li class="r"><a href="/item/2"><b class="t">Two</b></a></li>
    <li class="r"><a href="javascript:void(0)">Bad</a></li>
    <li class="r"><a href="mailto:x@y.z">Mail</a></li>`;
  const result = await extractHTML(page, html, 'https://a.example/list/', {
    rowSelector: '.r', fields: [field('Card', ':scope', 'link'), field('Inner', 'b.t', 'link')] });
  assert.deepEqual(result.rows, [
    ['https://a.example/list/item/1', ''], ['https://a.example/item/2', 'https://a.example/item/2']]);
  await page.close();
});

test('<base href> in the downloaded page is honoured', async () => {
  const page = await open('<p>x</p>');
  const html = '<head><base href="https://cdn.example/root/"></head><body><a class="r" href="p">x</a></body>';
  const result = await extractHTML(page, html, 'https://a.example/x/', { rowSelector: '.r', fields: [field('U', ':scope', 'link')] });
  assert.equal(result.rows[0][0], 'https://cdn.example/root/p');
  await page.close();
});

test('attribute columns, multiple values joined once each, empty rows dropped', async () => {
  const page = await open('<p>x</p>');
  const html = `<div class="r" data-id="7"><i>a</i><i>b</i><i>a</i></div><div class="r"></div><div class="r" data-id="9"><i>c</i></div>`;
  const result = await extractHTML(page, html, 'https://a.example/', { rowSelector: '.r', fields: [
    field('Id', ':scope', 'attribute', { attribute: 'data-id' }), field('Tags', 'i', 'text', { multiple: true })] });
  assert.deepEqual(result.rows, [['7', 'a | b'], ['9', 'c']]);
  assert.equal(result.matchedRows, 3);
  await page.close();
});

test('row limit: 1000 rows kept and truncated flagged', async () => {
  const page = await open('<p>x</p>');
  const html = '<ul>' + Array.from({ length: 1500 }, (_, i) => `<li>${i}</li>`).join('') + '</ul>';
  const result = await extractHTML(page, html, 'https://a.example/', { rowSelector: 'li', fields: [field('N', ':scope')] });
  assert.equal(result.rows.length, 1000);
  assert.equal(result.matchedRows, 1500);
  assert.equal(result.truncated, true);
  await page.close();
});

test('validation errors keep the 3.2 messages', async () => {
  const page = await open('<p>x</p>');
  const errors = await run(page, () => {
    const f = (name, selector = 'p') => ({ name, selector, kind: 'text', attribute: '', multiple: false });
    const cases = [
      null, { fields: [] }, { fields: Array.from({ length: 21 }, (_, i) => f('c' + i)) },
      { fields: [f(' ')] }, { fields: [f('a'), f('a')] }, { rowSelector: '[[', fields: [f('a')] },
      { fields: [f('bad', 'p[')] }, { fields: [{ name: 'x', selector: 'p', kind: 'attribute', attribute: ' ' }] }];
    return cases.map(c => { try { ReyScrape.extract(c); return 'ok'; } catch (e) { return e.message; } });
  });
  assert.deepEqual(errors, [
    'Add at least one column.', 'Add at least one column.', 'Use at most 20 columns.', 'Give each column a name.',
    'Column names must be different.', 'The repeated-item selector is invalid. Check it in Columns.',
    'Invalid selector for “bad”.', 'Enter an attribute name for “x”.']);
  await page.close();
});

// ---- Pagination --------------------------------------------------------------

test('next page: rel=next, custom selector, labelled Next fallback, loops refused', async () => {
  const page = await open('<p>x</p>');
  const cfg = nextSelector => ({ rowSelector: 'p', nextSelector, fields: [field('T', ':scope')] });
  const src = 'https://a.example/list?page=2';
  const cases = [
    ['<p>a</p><link rel="next" href="?page=3">', 'a[rel="next"], link[rel="next"]'],
    ['<p>a</p><a rel="prev next" href="/p3">x</a>', ''],
    ['<p>a</p><div class="more"><a href="/load?x=2">More</a></div>', '.more'],
    ['<p>a</p><nav class="pagination"><a href="?page=1">Previous</a><a href="?page=3" aria-label="Next page">›</a></nav>', 'a[rel="next"], link[rel="next"]'],
    ['<p>a</p><a class="next" href="?page=2#top">Next</a>', ''],
    ['<p>a</p><a href="/elsewhere">Next</a>', '.no-such-link'],
    ['<p>a</p><span class="next disabled"><a href="?page=3">Next</a></span>', '']
  ];
  const urls = [];
  for (const [html, sel] of cases) urls.push((await extractHTML(page, html, src, cfg(sel))).nextURL);
  assert.deepEqual(urls, [
    'https://a.example/list?page=3', 'https://a.example/p3', 'https://a.example/load?x=2',
    'https://a.example/list?page=3', '', '', '']);
  await assert.rejects(extractHTML(page, '<p>a</p>', src, cfg('a[')), /next-page selector is invalid/);
  await page.close();
});

// ---- Detection on harder pages -----------------------------------------------

test('table(): picks the data table over a layout table, expands colspan, adds URL', async () => {
  const page = await open(`
    <table id="layout"><tr><td>menu</td></tr></table>
    <table class="data">
      <thead><tr><th colspan="2">Name</th><th>Score</th></tr></thead>
      <tbody>
        <tr><td><a href="https://x.example/1">A</a></td><td>a</td><td>1</td></tr>
        <tr><td><a href="https://x.example/2">B</a></td><td>b</td><td>2</td></tr>
        <tr><td><a href="https://x.example/3">C</a><table><tr><td>nested</td></tr></table></td><td>c</td><td>3</td></tr>
      </tbody>
      <tfoot><tr><td>Total</td><td></td><td>6</td></tr></tfoot>
    </table>`);
  const config = await run(page, () => ReyScrape.table());
  assert.deepEqual(config.fields.map(f => f.name), ['Name', 'Name 2', 'Score', 'URL']);
  const result = await run(page, c => ReyScrape.extract(c), config);
  assert.deepEqual(result.rows.map(r => [r[2], r[3]]), [['1', 'https://x.example/1'], ['2', 'https://x.example/2'], ['3', 'https://x.example/3'], ['6', '']]);
  await page.close();
});

test('table(): header row of <th> without <thead>', async () => {
  const page = await open('<table><tr><th>K</th><th>V</th></tr><tr><td>a</td><td>1</td></tr><tr><td>b</td><td>2</td></tr></table>');
  const config = await run(page, () => ReyScrape.table());
  assert.deepEqual(config.fields.map(f => f.name), ['K', 'V']);
  assert.deepEqual((await run(page, c => ReyScrape.extract(c), config)).rows, [['a', '1'], ['b', '2']]);
  await page.close();
});

test('suggest(): prefers content cards over navigation and ignores unstable classes', async () => {
  const page = await open(`
    <nav><ul>${['Home', 'Shop', 'About', 'Blog', 'Help', 'Login', 'Cart', 'FAQ'].map(x => `<li><a href="/${x}">${x}</a></li>`).join('')}</ul></nav>
    <main><div class="grid">${[1, 2, 3, 4].map(i => `
      <div class="card css-1a2b3c4 is-active">
        <img src="/img/${i}.jpg" alt=""><h3 class="title"><a href="/p/${i}">Item ${i}</a></h3>
        <span class="price">$${i}9.00</span><p class="blurb">Description of item ${i} goes here.</p>
      </div>`).join('')}</div></main>
    <footer><ul><li>a</li><li>b</li></ul></footer>`);
  const config = await run(page, () => ReyScrape.suggest());
  assert.equal(config.rowSelector, 'div.card');
  assert.deepEqual(config.fields.map(f => [f.name, f.kind]), [
    ['Name', 'text'], ['Price', 'text'], ['Blurb', 'text'], ['Image', 'image'], ['URL', 'link']]);
  const rows = (await run(page, c => ReyScrape.extract(c), config)).rows;
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[1].slice(0, 2), ['Item 2', '$29.00']);
  await page.close();
});

test('suggest(): scopes an ambiguous item selector to its list', async () => {
  const page = await open(`<div class="side"><div class="item">x</div><div class="item">y</div></div>
    <section id="results">${[1, 2, 3, 4, 5].map(i => `<div class="item"><a href="/r/${i}">Result ${i}</a> <span class="meta">info ${i} with more words here</span></div>`).join('')}</section>`);
  const config = await run(page, () => ReyScrape.suggest());
  assert.equal(await run(page, s => document.querySelectorAll(s).length, config.rowSelector), 5);
  await page.close();
});

test('suggest(): clear error on a page with nothing repeated', async () => {
  const page = await open('<h1>Only a heading</h1>');
  await assert.rejects(run(page, () => ReyScrape.suggest()), /No clear repeated list found/);
  await page.close();
});

test('suggest() stays fast on a large page', async () => {
  const page = await open('<main>' + Array.from({ length: 2500 }, (_, i) =>
    `<article class="post"><h2><a href="/p/${i}">Post ${i}</a></h2><p class="sum">Summary ${i}</p><span class="by">Author ${i % 9}</span></article>`).join('') + '</main>');
  const ms = await run(page, () => { const t = performance.now(); ReyScrape.suggest(); return performance.now() - t; });
  assert.ok(ms < 3000, 'suggest took ' + ms + ' ms');
  await page.close();
});

// ---- Visual picking ------------------------------------------------------------

test('picking: tap reports the column, blocks navigation, restores outline', async () => {
  const page = await open('', { url: SAMPLE('catalog.html') });
  await run(page, () => {
    window.__picked = [];
    window.webkit = { messageHandlers: { picked: { postMessage: m => window.__picked.push(m) } } };
    ReyScrape.setPicking(true, '');
  });
  const before = page.url();
  await page.hover('article.product:nth-of-type(2) .price');
  const outline = await run(page, () => document.querySelectorAll('article .price')[1].style.outline);
  assert.deepEqual(outline.split(' ').sort(), ['3px', 'rgb(105,', '238)', '88,', 'solid'].sort());
  await page.click('article.product:nth-of-type(2) h2 a');
  const picked = await run(page, () => window.__picked);
  assert.equal(page.url(), before);
  assert.equal(picked.length, 1);
  assert.deepEqual(picked[0], {
    rowSelector: 'article.product', selector: 'a', text: 'Midnight roller pen',
    tag: 'a', kind: 'text', count: 6, inferred: true });
  assert.equal(await run(page, () => document.querySelectorAll('article h2 a')[1].style.outline), '');
  // Once a column is picked, taps go through again.
  assert.equal(await run(page, () => ReyScrape.setPicking(false, '')), false);
  await page.close();
});

test('picking honours the configured row selector', async () => {
  const page = await open('', { url: SAMPLE('quotes.html') });
  const result = await run(page, () => ReyScrape.describe(document.querySelectorAll('.tag')[3], 'article.quote'));
  assert.equal(result.rowSelector, 'article.quote');
  assert.equal(result.inferred, false);
  assert.equal(result.text, 'planning');
  assert.deepEqual(await run(page, s => document.querySelectorAll('article.quote')[1].querySelectorAll(s).length, result.selector), 1);
  await page.close();
});

test('inspect() counts matches and survives bad selectors', async () => {
  const page = await open('', { url: SAMPLE('catalog.html') });
  const report = await run(page, () => ReyScrape.inspect({ rowSelector: '.product', fields: [{ name: 'P', selector: '.price' }, { name: 'Bad', selector: 'p[' }] }));
  assert.deepEqual(report, { count: 6, checked: 6, fields: [{ name: 'P', matched: 6 }, { name: 'Bad', matched: 0 }] });
  await assert.rejects(run(page, () => ReyScrape.inspect({ rowSelector: '[[', fields: [] })), /selector is invalid/);
  await page.close();
});

// ---- Public profile (unchanged privacy allowlist) -------------------------------

test('publicProfile keeps the privacy allowlist and redaction', async () => {
  const page = await open('<p>x</p>');
  const one = JSON.stringify({ '@context': 'https://schema.org', '@type': 'Person', name: 'Sam Doe sam@x.example',
    jobTitle: 'Engineer', worksFor: { name: 'Acme' }, knowsAbout: ['Swift', 'Call +1 555 123 4567'], email: 'sam@x.example', address: 'Street 1' });
  const profile = await run(page, h => ReyScrape.publicProfile(h), `<title>Sam</title><script type="application/ld+json">${one}</script>`);
  assert.deepEqual(profile, { name: 'Sam Doe [contact omitted]', pageTitle: 'Sam', role: 'Engineer', organization: 'Acme',
    skills: ['Swift', 'Call [contact omitted]'], structured: true });
  const two = JSON.stringify({ '@graph': [{ '@type': 'Person', name: 'A' }, { '@type': 'Person', name: 'B' }] });
  await assert.rejects(run(page, h => ReyScrape.publicProfile(h), `<script type="application/ld+json">${two}</script>`), /multiple people/);
  await page.close();
});

// ---- 3.3 additions -------------------------------------------------------------

test('bot-check pages raise a clear error; empty normal pages do not', async () => {
  const page = await open('<p>x</p>');
  const config = { rowSelector: '.r', fields: [field('A', ':scope')] };
  const checks = [
    '<title>Just a moment...</title><div id="challenge-form"></div>',
    '<body>Our systems have detected unusual traffic from your computer network.</body>',
    '<div class="g-recaptcha"></div>'];
  for (const html of checks) await assert.rejects(extractHTML(page, html, 'https://a.example/', config), /bot check or CAPTCHA/);
  assert.deepEqual((await extractHTML(page, '<p>No results</p>', 'https://a.example/', config)).rows, []);
  // Content wins over a stray marker: rows found means no error.
  assert.equal((await extractHTML(page, '<div class="r">ok</div><div class="g-recaptcha"></div>', 'https://a.example/', config)).rows.length, 1);
  await page.close();
});

test('suggest(): schema.org items beat a longer unmarked list', async () => {
  const page = await open(`<ul class="links">${Array.from({ length: 8 }, (_, i) => `<li class="l"><a href="/t/${i}">Topic number ${i} here</a> <span class="c">${i} posts</span></li>`).join('')}</ul>
    <div>${[1, 2, 3, 4].map(i => `<div class="p" itemscope itemtype="https://schema.org/Product"><a href="/p/${i}"><span itemprop="name">Thing ${i}</span></a> <span itemprop="price">$${i}.00</span></div>`).join('')}</div>`);
  assert.equal((await run(page, () => ReyScrape.suggest())).rowSelector, 'div.p');
  await page.close();
});

test('picking: touch outlines the element under the finger', async () => {
  const browserContext = await browser.newContext({ hasTouch: true });
  const page = await browserContext.newPage();
  await page.goto(SAMPLE('catalog.html'));
  await page.addScriptTag({ content: ENGINE });
  await run(page, () => { window.webkit = { messageHandlers: { picked: { postMessage() {} } } }; ReyScrape.setPicking(true, ''); });
  await page.dispatchEvent('article.product:nth-of-type(3) .price', 'touchstart', { touches: [] });
  assert.match(await run(page, () => document.querySelectorAll('.price')[2].style.outline), /solid/);
  await run(page, () => ReyScrape.setPicking(false, ''));
  assert.equal(await run(page, () => document.querySelectorAll('.price')[2].style.outline), '');
  await browserContext.close();
});

test('filters: number, date, attr, regex, replace, case, count, default, max, url', async () => {
  const page = await open('<p>x</p>');
  const html = `<div class="r" data-id="A-7">
      <span class="p">₱1,240.50</span><span class="eu">1.234,56 €</span><span class="k">1,234</span><span class="d">12,5</span>
      <time datetime="2026-03-04T10:00:00Z">4 March</time><span class="t">March 5th, 2026</span>
      <h2>Order #4521 shipped</h2><i>a</i><i>b</i><i>c</i><span class="rel">/x/y</span></div>`;
  const f = (name, selector, extra) => field(name, selector, 'text', extra);
  const result = await extractHTML(page, html, 'https://a.example/list/', { rowSelector: '.r', fields: [
    f('P', '.p | number'), f('EU', '.eu | number'), f('K', '.k | number'), f('D', '.d | number'),
    f('Time', 'time | date'), f('Text date', '.t | date'), f('Id', ':scope | attr:data-id | regex:-(\\d+)'),
    f('Order', 'h2 | regex:#(\\d+)'), f('Shout', 'h2 | replace:\\s*#\\d+\\s*=> | upper'), f('N', 'i | count'),
    f('Missing', '.none | default:n/a'), f('Short', 'h2 | max:5'), f('Abs', '.rel | url'), f('All', 'i | upper', { multiple: true })] });
  assert.deepEqual(result.rows[0], ['1240.5', '1234.56', '1234', '12.5', '2026-03-04', '2026-03-05', '7', '4521', 'ORDERSHIPPED', '3', 'n/a', 'Order', 'https://a.example/x/y', 'A | B | C']);
  await page.close();
});

test('filters: bad names and patterns give clear errors; old selectors unchanged', async () => {
  const page = await open('<p lang="en-US">x</p>');
  const errors = await run(page, () => ['p | bogus', 'p | regex:(', 'p | attr'].map(selector => {
    try { ReyScrape.extract({ fields: [{ name: 'C', selector, kind: 'text' }] }); return 'ok'; } catch (e) { return e.message.slice(0, 22); }
  }));
  assert.deepEqual(errors, ['Unknown filter “bogus”', 'Invalid pattern in “C”', 'The attr filter in “C”']);
  assert.deepEqual((await run(page, () => ReyScrape.extract({ fields: [{ name: 'C', selector: '[lang|="en"]', kind: 'text' }] }))).rows, [['x']]);
  assert.equal((await run(page, () => ReyScrape.inspect({ rowSelector: 'body', fields: [{ name: 'C', selector: 'p | upper' }] }))).fields[0].matched, 1);
  await page.close();
});

test('aiContext(): lists with candidate columns and samples, nested lists skipped', async () => {
  const page = await open('', { url: SAMPLE('quotes.html') });
  const context = await run(page, () => ReyScrape.aiContext());
  assert.equal(context.title, 'A few good words');
  assert.equal(context.lists[0].rowSelector, 'article.quote');
  assert.equal(context.lists[0].count, 5);
  assert.deepEqual(context.lists[0].fields.map(f => f.name), ['Text', 'Author', 'Tags']);
  assert.deepEqual(context.lists[0].fields[1].samples, ['Mira Santos', 'Leo Cruz', 'Ada Reyes']);
  assert.ok(!context.lists.some(list => /tag/.test(list.rowSelector)), 'tags inside quotes are not a separate list');
  assert.ok(JSON.stringify(context).length < 6000);
  await page.close();
});

test('aiContext() includes the data table; aiPageText() is bounded visible text', async () => {
  const page = await open('', { url: SAMPLE('table.html') });
  const context = await run(page, () => ReyScrape.aiContext());
  assert.deepEqual(context.lists[0].fields.map(f => f.name), ['Workshop', 'Day', 'Time', 'Seats']);
  assert.deepEqual(context.lists[0].fields[0].samples, ['Creative coding', 'Piano patterns', 'Paper & collage']);
  const textValue = await run(page, () => ReyScrape.aiPageText(120));
  assert.ok(textValue.startsWith('Workshop schedule\nMake something this week.'));
  assert.ok(textValue.length <= 120 && !textValue.includes('{'));
  await page.close();
});

// ---- Cases found on real pages ---------------------------------------------------

test('table(): two-level headers, rowspan, footnote markers, title link column', async () => {
  const page = await open(`<table class="wikitable"><tbody>
    <tr><th rowspan="2">City<sup class="reference">[a]</sup></th><th colspan="2">Urban area<sup>[13]</sup></th></tr>
    <tr><th>Population</th><th>Area</th></tr>
    <tr><td><a href="/wiki/Jakarta">Jakarta</a></td><td>33,756,000<sup>[14]</sup></td><td><a href="/wiki/Area_measure">3,546 km²</a></td></tr>
    <tr><td><a href="/wiki/Dhaka">Dhaka</a></td><td>21,741,000</td><td><a href="/wiki/Area_measure">306 km²</a></td></tr>
  </tbody></table>`);
  const config = await run(page, () => ReyScrape.table());
  assert.deepEqual(config.fields.map(f => f.name), ['City', 'Urban area · Population', 'Urban area · Area', 'URL']);
  const rows = (await run(page, c => ReyScrape.extractHTML(document.documentElement.outerHTML, 'https://en.example/wiki/x', c), config)).rows;
  assert.deepEqual(rows[0], ['Jakarta', '33,756,000', '3,546 km²', 'https://en.example/wiki/Jakarta']);
  await page.close();
});

test('suggest(): skips buttons, names prices inside headings, drops duplicate paths', async () => {
  const page = await open(`<div class="list">${[1, 2, 3].map(i => `
    <div class="thumb"><h4 class="price">$${i}16.99</h4><h4><a class="title" href="/p/${i}">Laptop ${i}</a></h4>
    <p class="text" itemprop="text"><span class="text">Fast machine ${i} with words</span></p>
    <button class="btn">Add to basket</button><form><label>Qty</label></form></div>`).join('')}</div>`);
  const config = await run(page, () => ReyScrape.suggest());
  assert.deepEqual(config.fields.map(f => f.name), ['Price', 'Name', 'Text', 'URL']);
  await page.close();
});

test('multi-page crawl the way the native app runs it: follows nextURL until it stops', async () => {
  const pages = {
    'https://shop.example/c/1': '<ul><li class="i"><a href="/p/a">A</a></li><li class="i"><a href="/p/b">B</a></li></ul><a rel="next" href="/c/2">next</a>',
    'https://shop.example/c/2': '<ul><li class="i"><a href="/p/c">C</a></li></ul><nav class="pagination"><a href="/c/1">Previous</a><a href="/c/3">Next ›</a></nav>',
    'https://shop.example/c/3': '<ul><li class="i"><a href="/p/d">D</a></li></ul><a href="/c/3" class="next">Next</a>'
  };
  const page = await open('<p>x</p>');
  const config = { rowSelector: 'li.i', nextSelector: 'a[rel="next"], link[rel="next"]', fields: [field('Name', 'a'), field('URL', 'a', 'link')] };
  let source = 'https://shop.example/c/1';
  const all = [];
  const visited = new Set();
  for (let n = 0; source && n < 10 && !visited.has(source); n++) {
    visited.add(source);
    const result = await extractHTML(page, pages[source], source, config);
    all.push(...result.rows);
    source = result.nextURL;
  }
  assert.deepEqual(all.map(r => r[0]), ['A', 'B', 'C', 'D']);
  assert.equal(all[3][1], 'https://shop.example/p/d');
  assert.equal(visited.size, 3);
  await page.close();
});
