(() => {
  'use strict';
  if (globalThis.ReyScrape) return;

  // ReyScrape in-page engine. The native app calls this API with
  // evaluateJavaScript, so every public method keeps the 3.2 call shape and
  // result keys. Everything here runs locally; downloaded pages are parsed
  // into inert documents and none of their scripts or resources run.

  const VERSION = '3.3';
  const ROW_LIMIT = 1000;
  const CELL_LIMIT = 10000;
  const COLUMN_LIMIT = 20;
  const DEFAULT_NEXT = 'a[rel="next"],link[rel="next"]';

  let picking = false;
  let highlighted = null;
  let previousOutline = '';

  const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  const escape = value => CSS.escape(value);

  // Class names that change between builds, states or visits make recipes
  // break on the next page load, so selectors leave them out.
  const UNSTABLE_CLASS = /^(active|selected|current|open|hover|focus|visited|disabled|is-|has-|js-|rs-|ng-|css-|sc-|jsx-|svelte-|emotion-|chakra-|Mui[A-Z]\w*-)|[:[\]/@!]|[0-9a-f]{6,}|\d{4,}|^_|__[A-Za-z0-9]{5,}$/i;
  const classes = element => [...element.classList].filter(name =>
    name.length < 40 && !UNSTABLE_CLASS.test(name)
  ).slice(0, 3);
  const token = element => element.tagName.toLowerCase() + classes(element).map(c => '.' + escape(c)).join('');

  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'CANVAS', 'svg', 'SVG']);
  const BLOCK = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TBODY', 'TD', 'TH', 'THEAD', 'TR', 'UL']);

  // Visible-ish text: skips scripts and styles, and keeps words of adjacent
  // blocks apart ("<p>a</p><p>b</p>" gives "a b", not "ab").
  function text(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) return clean(node.data).slice(0, CELL_LIMIT);
    if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'IMG') return clean(node.getAttribute('alt')).slice(0, CELL_LIMIT);
    if (node.nodeType === Node.ELEMENT_NODE && ['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName)) return clean(node.value ?? node.getAttribute('value')).slice(0, CELL_LIMIT);
    const out = [];
    let length = 0;
    const visit = current => {
      if (length > CELL_LIMIT * 2) return;
      if (current.nodeType === Node.TEXT_NODE) { out.push(current.data); length += current.data.length; return; }
      if (current.nodeType !== Node.ELEMENT_NODE && current.nodeType !== Node.DOCUMENT_FRAGMENT_NODE && current.nodeType !== Node.DOCUMENT_NODE) return;
      if (current.nodeType === Node.ELEMENT_NODE && (SKIP.has(current.tagName) || current.hidden)) return;
      // Footnote markers such as <sup>[14]</sup> are citations, not data.
      if (current.nodeType === Node.ELEMENT_NODE && current.tagName === 'SUP' && /^\s*\[[^\]]{1,6}\]\s*$/.test(current.textContent)) return;
      const block = current.nodeType === Node.ELEMENT_NODE && BLOCK.has(current.tagName);
      if (block) out.push(' ');
      for (const child of current.childNodes) visit(child);
      if (block) out.push(' ');
    };
    visit(node);
    return clean(out.join('')).slice(0, CELL_LIMIT);
  }

  const select = (root, selector) => selector === ':scope' || !selector ? [root] : [...root.querySelectorAll(selector)];
  const validSelector = selector => {
    try { document.createDocumentFragment().querySelector(selector); return true; } catch { return false; }
  };

  const url = (value, base = document.baseURI) => {
    value = clean(value);
    if (!value) return '';
    try {
      const resolved = new URL(value, base);
      return ['https:', 'http:'].includes(resolved.protocol) ? resolved.href : '';
    } catch { return ''; }
  };

  // Largest candidate of a srcset ("a.jpg 1x, b.jpg 2x" or "a.jpg 320w, ...").
  function bestSrcset(value, base) {
    let best = '';
    let bestSize = -1;
    for (const part of String(value || '').split(/,\s+(?=\S)/)) {
      const [candidate, descriptor = '1x'] = part.trim().split(/\s+/);
      const size = parseFloat(descriptor) * (/w$/i.test(descriptor) ? 1 : 1000);
      const resolved = url(candidate, base);
      if (resolved && size > bestSize) { best = resolved; bestSize = size; }
    }
    return best;
  }

  function imageURL(node, base) {
    if (!node?.getAttribute) return '';
    let image = node.matches('img,source,image,video') ? node : node.querySelector('img,picture source,video[poster]');
    if (image) {
      const live = image.ownerDocument === document && image.currentSrc;
      const candidates = [
        live ? image.currentSrc : '',
        // Lazy loaders keep the real address in data-* and put a placeholder in src.
        image.getAttribute('data-src'), image.getAttribute('data-lazy-src'), image.getAttribute('data-original'),
        image.getAttribute('src'), image.getAttribute('href'), image.getAttribute('xlink:href'), image.getAttribute('poster')
      ];
      for (const candidate of candidates) {
        if (!candidate || /^data:/i.test(candidate) || /(?:^|\/)(?:blank|spacer|pixel|placeholder|transparent)\.(?:gif|png|svg)(?:$|\?)/i.test(candidate)) continue;
        const resolved = url(candidate, base);
        if (resolved) return resolved;
      }
      const set = bestSrcset(image.getAttribute('srcset') || image.getAttribute('data-srcset'), base);
      if (set) return set;
    }
    for (const holder of [node, ...node.querySelectorAll('[style*="background"]')].slice(0, 20)) {
      const match = /url\(\s*(['"]?)([^'")]+)\1\s*\)/i.exec(holder.getAttribute('style') || '');
      if (match) { const resolved = url(match[2], base); if (resolved) return resolved; }
    }
    return '';
  }

  function linkURL(node, base) {
    if (!node?.getAttribute) return '';
    const anchor = node.matches('a[href],area[href],link[href]') ? node
      : node.closest('a[href]') || node.querySelector('a[href]');
    return anchor ? url(anchor.getAttribute('href'), base) : url(node.getAttribute('data-href') || node.getAttribute('data-url'), base);
  }

  function relativeSelector(element, ancestor, generic = false) {
    if (element === ancestor) return ':scope';
    let current = element;
    const parts = [];
    while (current && current !== ancestor && current !== document.documentElement && current.parentElement !== null) {
      let part = token(current);
      if (!generic && current.parentElement) {
        const siblings = [...current.parentElement.children].filter(n => n.matches(part));
        if (siblings.length > 1) {
          const sameTag = [...current.parentElement.children].filter(n => n.tagName === current.tagName);
          part += ':nth-of-type(' + (sameTag.indexOf(current) + 1) + ')';
        }
      }
      parts.unshift(part);
      if (!generic && ancestor && select(ancestor, parts.join(' > ')).length === 1) break;
      current = current.parentElement;
    }
    if (generic && current === ancestor && parts.length) return ':scope > ' + parts.join(' > ');
    return parts.join(' > ') || ':scope';
  }

  function guessRow(element) {
    for (let current = element.parentElement; current && current !== document.body; current = current.parentElement) {
      const candidate = token(current);
      if (['UL', 'OL', 'TABLE', 'TBODY', 'THEAD', 'DL'].includes(current.tagName)) continue;
      const siblings = current.parentElement ? [...current.parentElement.children].filter(n => n.matches(candidate)) : [];
      if (siblings.length > 1 && siblings.length <= ROW_LIMIT) return { element: current, selector: candidate };
    }
    const candidate = token(element);
    if (document.querySelectorAll(candidate).length > 1) return { element, selector: candidate };
    return { element: document.body, selector: 'body' };
  }

  function clearHighlight() {
    if (highlighted) highlighted.style.outline = previousOutline;
    highlighted = null;
  }

  function pick(element, configuredRow) {
    let row = null;
    if (configuredRow) {
      try { row = element.closest(configuredRow); } catch { /* a fresh row will be suggested */ }
    }
    const inferred = row ? { element: row, selector: configuredRow } : guessRow(element);
    const image = element.matches('img,picture,picture *') || (!clean(element.textContent) && element.querySelector('img'));
    return {
      rowSelector: inferred.selector,
      selector: relativeSelector(element, inferred.element),
      text: text(element).slice(0, 240),
      tag: element.tagName.toLowerCase(),
      kind: image ? 'image' : 'text',
      count: document.querySelectorAll(inferred.selector).length,
      inferred: !row
    };
  }

  // ---- Table detection -----------------------------------------------------

  const ownRows = table => [...table.rows].filter(row => row.closest('table') === table);
  const cellsOf = row => [...row.children].filter(n => n.tagName === 'TD' || n.tagName === 'TH');

  function bestTable(root = document) {
    let best = null;
    let bestScore = 0;
    for (const table of root.querySelectorAll('table')) {
      const rows = ownRows(table);
      const dataRows = rows.filter(row => row.querySelector(':scope > td'));
      const width = Math.max(0, ...rows.slice(0, 30).map(row => cellsOf(row).length));
      // Layout tables usually hold other tables or a single wide column.
      const score = dataRows.length * Math.min(width, COLUMN_LIMIT) * (table.querySelector('table') ? 0.2 : 1) * (width > 1 ? 1 : 0.3);
      if (score > bestScore) { best = table; bestScore = score; }
    }
    return best;
  }

  function describeTable(table) {
    const rows = ownRows(table);
    if (!rows.length) throw new Error('This table has no cells.');
    // Header rows: everything in <thead>, else the leading rows made only of <th>.
    const allHeader = row => cellsOf(row).length && cellsOf(row).every(cell => cell.tagName === 'TH');
    let headerRows = table.tHead ? ownRows(table.tHead) : [];
    if (!headerRows.length) {
      const start = rows.findIndex(row => cellsOf(row).length);
      for (let i = Math.max(start, 0); i < rows.length && i < start + 3 && allHeader(rows[i]); i++) headerRows.push(rows[i]);
    }
    const headerRow = headerRows[headerRows.length - 1] || null;
    const dataRows = rows.filter(row => !headerRows.includes(row) && cellsOf(row).length);
    const width = Math.max(0, ...dataRows.slice(0, 30).map(row => cellsOf(row).length));
    if (!width && !headerRow) throw new Error('This table has no cells.');
    // Lay the header rows on a grid (rowspan and colspan) so each data column
    // gets its full label, e.g. "Urban area · Population".
    const grid = [];
    headerRows.slice(0, 4).forEach((row, r) => {
      grid[r] = grid[r] || [];
      let column = 0;
      for (const cell of cellsOf(row)) {
        while (grid[r][column] !== undefined) column++;
        const colspan = Math.max(1, Math.min(COLUMN_LIMIT, parseInt(cell.getAttribute('colspan'), 10) || 1));
        const rowspan = Math.max(1, Math.min(4, parseInt(cell.getAttribute('rowspan'), 10) || 1));
        const label = text(cell).replace(/\s*\[[^\]]{1,6}\]/g, '').trim();
        for (let dr = 0; dr < rowspan; dr++) for (let dc = 0; dc < colspan; dc++) {
          grid[r + dr] = grid[r + dr] || [];
          grid[r + dr][column + dc] = label;
        }
        column += colspan;
      }
    });
    const labels = [];
    const columns = Math.max(width, ...grid.map(row => row.length));
    for (let c = 0; c < columns; c++) {
      const parts = [];
      for (const row of grid) if (row[c] && parts[parts.length - 1] !== row[c]) parts.push(row[c]);
      labels.push(parts.join(' · '));
    }
    const seen = new Set();
    const fields = [];
    for (let index = 0; index < Math.min(columns, COLUMN_LIMIT); index++) {
      let name = clean(labels[index]).slice(0, 60) || 'Column ' + (index + 1);
      if (seen.has(name)) name += ' ' + (index + 1);
      seen.add(name);
      fields.push({ name, selector: ':scope > :nth-child(' + (index + 1) + ')', kind: 'text', attribute: '', multiple: false });
    }
    // Add a URL column when most rows carry a link, which plain cell text loses.
    const sampleRows = dataRows.slice(0, 50);
    let linkColumn = -1;
    let linkScore = 0;
    for (let index = 0; index < Math.min(columns, COLUMN_LIMIT); index++) {
      let rowsWithLink = 0;
      let words = 0;
      for (const row of sampleRows) {
        const anchor = cellsOf(row)[index]?.querySelector('a[href]:not([href^="javascript:" i])');
        if (anchor) { rowsWithLink += 1; words += Math.min(text(anchor).length, 200); }
      }
      // Link text decides (a title link beats a vote arrow or a username),
      // with a lean toward the leftmost column, where tables name the row.
      const score = rowsWithLink / Math.max(sampleRows.length, 1) >= 0.3 ? (words + rowsWithLink) / Math.sqrt(index + 1) : 0;
      if (score > linkScore) { linkScore = score; linkColumn = index; }
    }
    if (linkColumn >= 0 && fields.length < COLUMN_LIMIT && !seen.has('URL')) {
      fields.push({ name: 'URL', selector: ':scope > :nth-child(' + (linkColumn + 1) + ') a[href]', kind: 'link', attribute: '', multiple: false });
    }
    const tableSelector = table.id && document.querySelectorAll('#' + escape(table.id)).length === 1
      ? '#' + escape(table.id) : relativeSelector(table, document.body);
    const hasSections = rows.some(row => row.parentElement !== table);
    const rowPath = hasSections ? ' > :is(tbody, thead, tfoot) > tr' : ' > tr';
    return { rowSelector: tableSelector + rowPath + (headerRows.length ? ':has(> td)' : ''), fields };
  }

  // ---- Repeated-content detection -------------------------------------------

  const NOISE = 'nav,header,footer,aside,[role="navigation"],[role="banner"],[role="contentinfo"],[aria-hidden="true"],form,select,menu';
  const HEADING = 'h1,h2,h3,h4,h5,h6,[itemprop="name"],.name,.title,[class*="title"],[class*="name"]';
  const PRICE = /(?:[$€£¥₱₹₩₽]|\b(?:USD|EUR|GBP|PHP|JPY|INR|AUD|CAD)\b)\s?\d|\d[\d.,]*\s?(?:[$€£¥₱₹₩₽]|\b(?:USD|EUR|GBP|PHP)\b)/i;

  function richness(item) {
    const words = Math.min(text(item).length, 400);
    if (words < 2) return 0;
    let score = 10 + Math.sqrt(words) * 2;
    if (item.querySelector('a[href]') || item.matches('a[href]')) score += 15;
    if (item.querySelector('img')) score += 15;
    if (item.querySelector(HEADING)) score += 15;
    score += Math.min(item.querySelectorAll('*').length, 30);
    return score;
  }

  function repeatedGroups(root) {
    const groups = [];
    const parents = [root.body || root, ...(root.body || root).querySelectorAll('*')].slice(0, 30000);
    for (const parent of parents) {
      if (parent.children.length < 2 || SKIP.has(parent.tagName) || ['TABLE', 'TBODY', 'THEAD', 'TR', 'SELECT', 'HEAD'].includes(parent.tagName)) continue;
      const buckets = new Map();
      for (const child of parent.children) {
        if (SKIP.has(child.tagName) || ['BR', 'HR', 'OPTION', 'LINK', 'META'].includes(child.tagName)) continue;
        const key = token(child);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(child);
      }
      for (const [key, items] of buckets) {
        if (items.length < 2) continue;
        const sample = items.slice(0, 8);
        const rich = sample.reduce((sum, item) => sum + richness(item), 0) / sample.length;
        if (!rich) continue;
        const noisy = parent.closest(NOISE) ? 0.25 : 1;
        // Items the site itself marks up as schema.org things are the content.
        const marked = sample.every(item => item.matches('[itemscope][itemtype]')) ? 1.5 : 1;
        // Wrappers around single children add little: prefer the items themselves.
        const structure = sample.every(item => item.children.length === 0) ? 0.6 : 1;
        groups.push({ parent, key, items, score: Math.log2(items.length + 1) * rich * noisy * structure * marked });
      }
    }
    return groups.sort((a, b) => b.score - a.score);
  }

  function groupSelector(group) {
    const sameAll = elements => elements.length === group.items.length && group.items.every(item => elements.includes(item));
    try {
      const plain = [...document.querySelectorAll(group.key)];
      if (sameAll(plain) && group.key.includes('.')) return group.key;
      const scoped = relativeSelector(group.parent, document.body) + ' > ' + group.key;
      if (sameAll([...document.querySelectorAll(scoped)])) return scoped;
      if (sameAll(plain)) return group.key;
      return scoped;
    } catch { return group.key; }
  }

  const titleCase = value => clean(String(value).replace(/[-_]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2'))
    .replace(/\b\w/g, c => c.toUpperCase());

  function fieldName(element, item, kind, multiple) {
    if (kind === 'link') return 'URL';
    if (kind === 'image') return 'Image';
    const value = text(element);
    if (PRICE.test(value) && value.length < 40 && /\d/.test(value) && value.replace(/[^A-Za-z]/g, '').length < 6) return 'Price';
    if (element.closest('h1,h2,h3,h4,h5,h6,[itemprop="name"]') && item.contains(element.closest('h1,h2,h3,h4,h5,h6,[itemprop="name"]'))) return 'Name';
    const itemprop = element.getAttribute('itemprop');
    if (itemprop) return titleCase(itemprop);
    for (let current = element; current && current !== item; current = current.parentElement) {
      const name = classes(current).find(c => /[a-z]/i.test(c) && c.length > 1);
      if (name) {
        let label = titleCase(name);
        if (multiple && !/s$/i.test(label)) label += 's';
        return label;
      }
    }
    if (element.matches('time')) return 'Date';
    return /^H[1-6]$/.test(element.tagName) ? 'Name' : 'Text';
  }

  function suggestFields(items, maxFields = 10) {
    const sample = items.slice(0, 12);
    const first = sample[0];
    const stats = new Map();
    const note = (selector, kind, count, node, item) => {
      const key = kind + '\u0000' + selector;
      if (!stats.has(key)) stats.set(key, { selector, kind, items: 0, total: 0, node, item, order: stats.size });
      const entry = stats.get(key);
      entry.items += 1;
      entry.total += count;
    };
    for (const item of sample) {
      const seen = new Map();
      for (const element of [item, ...item.querySelectorAll('*')].slice(0, 400)) {
        if (SKIP.has(element.tagName) || element.closest('script,style,noscript,template')) continue;
        // Buttons and form controls are actions ("Add to basket"), not data.
        if (element.closest('button,select,option,label,[role="button"],.btn,.button')) continue;
        const ownText = [...element.childNodes].some(n => n.nodeType === Node.TEXT_NODE && clean(n.data));
        const kinds = [];
        if (ownText) kinds.push('text');
        // Presence is enough here: bundled sample pages load from file:// URLs.
        if (element.matches('img[src],img[data-src],img[srcset],img[data-srcset]')) kinds.push('image');
        if (element.matches('a[href]') && !/^\s*(?:javascript|mailto|tel|#)/i.test(element.getAttribute('href'))) kinds.push('link');
        if (!kinds.length) continue;
        const selector = relativeSelector(element, item, true);
        for (const kind of kinds) {
          const key = kind + '\u0000' + selector;
          seen.set(key, { selector, kind, count: (seen.get(key)?.count || 0) + 1, node: element });
        }
      }
      for (const { selector, kind, count, node } of seen.values()) note(selector, kind, count, node, item);
    }
    const threshold = Math.max(1, Math.ceil(sample.length * 0.5));
    const valuesOf = entry => sample.map(item => {
      const nodes = select(item, entry.selector);
      return nodes.map(node => entry.kind === 'link' ? linkURL(node, 'https://x.invalid/') : entry.kind === 'image' ? imageURL(node, 'https://x.invalid/') : text(node)).join('\u0001');
    }).join('\u0002');
    const signatures = new Set();
    const candidates = [...stats.values()].filter(entry => entry.items >= threshold).filter(entry => {
      // The same values reached through two paths (nested spans, itemprop
      // copies) would only repeat a column.
      const signature = entry.kind + valuesOf(entry);
      if (signatures.has(signature)) return false;
      signatures.add(signature);
      if (entry.kind !== 'text' || !entry.node.children.length) return true;
      // A wrapper whose own words are only a label ("Tags:") around child
      // values repeats what the child columns already hold.
      const own = clean([...entry.node.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.data).join(' '));
      return own.length >= text(entry.node).length * 0.5;
    });
    // Each kind of link and image is listed once: the first one is the main one.
    const fields = [];
    const names = new Set();
    let link = false;
    let image = false;
    for (const entry of candidates.sort((a, b) => a.order - b.order)) {
      if (fields.length >= maxFields) break;
      if (entry.kind === 'link') { if (link) continue; link = true; }
      if (entry.kind === 'image') { if (image) continue; image = true; }
      const multiple = entry.kind === 'text' && entry.total / entry.items >= 1.5;
      let name = fieldName(entry.node, entry.item, entry.kind, multiple);
      if (names.has(name)) { let n = 2; while (names.has(name + ' ' + n)) n++; name += ' ' + n; }
      names.add(name);
      fields.push({ name, selector: entry.selector, kind: entry.kind, attribute: '', multiple });
    }
    // Links and images go last, the way people read a row.
    fields.sort((a, b) => (a.kind === 'text' ? 0 : 1) - (b.kind === 'text' ? 0 : 1));
    if (!fields.some(f => f.kind === 'text')) fields.unshift({ name: 'Text', selector: ':scope', kind: 'text', attribute: '', multiple: false });
    if (first.matches('a[href]') && !link) fields.push({ name: 'URL', selector: ':scope', kind: 'link', attribute: '', multiple: false });
    return fields;
  }

  // ---- Pagination ----------------------------------------------------------

  const NEXT_TEXT = /^(?:next|next page|next ›|next »|next →|more|more results|older|older posts|load more|siguiente|suivant|weiter|próxima|seguinte|›|»|→|>|>>)$/i;
  function nextLink(doc, config, source) {
    const strip = value => value.split('#')[0];
    const here = strip(source || '');
    const accept = node => {
      if (!node) return '';
      const href = url(node.getAttribute('href'), source);
      return href && strip(href) !== here ? href : '';
    };
    const custom = clean(config.nextSelector);
    const isDefault = !custom || custom.replace(/\s+/g, '') === DEFAULT_NEXT;
    if (custom) {
      let nodes = [];
      try { nodes = [...doc.querySelectorAll(custom)]; } catch { throw new Error('The next-page selector is invalid.'); }
      for (const node of nodes) {
        const href = accept(node.matches('a,link,area') ? node : node.querySelector('a[href]') || node.closest('a[href]'));
        if (href) return href;
      }
      if (!isDefault) return '';
    }
    for (const node of doc.querySelectorAll('a[rel~="next" i],link[rel~="next" i]')) {
      const href = accept(node);
      if (href) return href;
    }
    // Fallback for pages without rel="next": a link labelled Next inside pagination.
    const anchors = [...doc.querySelectorAll('a[href]')].slice(0, 3000);
    const scored = anchors.map(a => {
      const label = clean(a.getAttribute('aria-label') || a.getAttribute('title') || text(a));
      const cls = String(a.className || '') + ' ' + String(a.parentElement?.className || '');
      let score = 0;
      if (NEXT_TEXT.test(label) || /^next\b/i.test(label)) score += 3;
      if (/(?:^|[\s_-])next(?:$|[\s_-])/i.test(cls)) score += 2;
      if (a.closest('nav,.pagination,.pager,[class*="paginat"],[aria-label*="pagination" i]')) score += 1;
      if (/prev|previous|back|newer/i.test(label + ' ' + cls)) score = 0;
      if (a.closest('[aria-disabled="true"],.disabled') || a.getAttribute('aria-disabled') === 'true') score = 0;
      return { a, score };
    }).filter(entry => entry.score >= 3);
    scored.sort((x, y) => y.score - x.score);
    for (const { a } of scored) { const href = accept(a); if (href) return href; }
    return '';
  }

  function challenged(doc) {
    if (doc.querySelector('#challenge-form,#cf-challenge-running,.cf-turnstile,.g-recaptcha,.h-captcha,iframe[src*="captcha" i],form[action*="captcha" i]')) return true;
    const sample = (clean(doc.title) + ' ' + text(doc.body).slice(0, 2000)).toLowerCase();
    return /unusual traffic|verify (?:you are|you're) (?:a )?human|are you a robot|checking your browser|just a moment\.\.\.|access denied|attention required|having trouble accessing google|sliderchallenge|captcha_id|"location":"\/captcha\//.test(sample);
  }

  // ---- Field filters ---------------------------------------------------------
  // A column's selector may end in filters: ".price | number",
  // "time | date", "a | attr:data-id", ".title | regex:#(\\d+)", "li | count".
  // A filter is split off only at " | " (spaces on both sides), which CSS
  // never needs, so every 3.2 selector reads exactly as before.

  const FILTERS = ['attr', 'regex', 'replace', 'number', 'date', 'lower', 'upper', 'count', 'default', 'max', 'url', 'trim'];
  function parseField(field) {
    const [css, ...steps] = String(field.selector ?? '').split(/\s+\|\s+/);
    const filters = steps.map(step => {
      const match = /^([a-z]+)(?::([\s\S]*))?$/.exec(step.trim());
      if (!match || !FILTERS.includes(match[1])) throw new Error('Unknown filter “' + step.trim() + '” in “' + field.name + '”. Use: ' + FILTERS.join(', ') + '.');
      const [, name, arg = ''] = match;
      if (['attr', 'regex', 'replace', 'default', 'max'].includes(name) && !arg) throw new Error('The ' + name + ' filter in “' + field.name + '” needs a value, e.g. ' + name + ':…');
      let pattern = null;
      if (name === 'regex' || name === 'replace') {
        const source = name === 'replace' ? arg.split('=>')[0] : arg;
        try { pattern = new RegExp(source, 'i'); } catch { throw new Error('Invalid pattern in “' + field.name + '”.'); }
      }
      return { name, arg, pattern };
    });
    return { css: css.trim() || ':scope', filters };
  }

  function toNumber(value) {
    const match = /-?\d[\d.,\s\u00a0\u202f']*/.exec(value);
    if (!match) return '';
    let digits = match[0].replace(/[\s\u00a0\u202f']/g, '').replace(/[.,]$/, '');
    const comma = digits.lastIndexOf(',');
    const dot = digits.lastIndexOf('.');
    // The separator that comes last is the decimal one ("1.234,56" and "1,234.56"),
    // unless it is followed by exactly three digits and is the only kind ("1,234").
    const decimal = comma > dot ? ',' : '.';
    const last = Math.max(comma, dot);
    const onlyKind = comma < 0 || dot < 0;
    if (last >= 0 && onlyKind && digits.length - last - 1 === 3 && digits.split(decimal).length >= 2 && !/^-?0[.,]/.test(digits)) digits = digits.split(decimal).join('');
    else digits = digits.split(decimal === ',' ? '.' : ',').join('').replace(',', '.');
    const number = Number(digits);
    return Number.isFinite(number) ? String(number) : '';
  }

  function toDate(value) {
    value = clean(value);
    if (!value) return '';
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    const time = Date.parse(value.replace(/(\d)(st|nd|rd|th)\b/g, '$1'));
    if (Number.isNaN(time)) return '';
    const date = new Date(time);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  }

  function applyFilters(value, filters, base) {
    for (const { name, arg, pattern } of filters) {
      if (name === 'attr' || name === 'count') continue;
      if (name === 'default') { if (!value) value = arg; continue; }
      if (!value) continue;
      if (name === 'regex') { const m = pattern.exec(value); value = m ? clean(m[1] ?? m[0]) : ''; }
      else if (name === 'replace') value = clean(value.replace(new RegExp(pattern.source, 'gi'), arg.split('=>').slice(1).join('=>')));
      else if (name === 'number') value = toNumber(value);
      else if (name === 'date') value = toDate(value);
      else if (name === 'lower') value = value.toLowerCase();
      else if (name === 'upper') value = value.toUpperCase();
      else if (name === 'url') value = url(value, base);
      else if (name === 'trim') value = clean(value);
      else if (name === 'max') value = value.slice(0, Math.max(0, parseInt(arg, 10) || 0));
    }
    return value;
  }

  function fieldValue(root, field, base) {
    const { css, filters } = field.parsed || parseField(field);
    const nodes = select(root, css);
    if (filters.some(f => f.name === 'count')) return applyFilters(String(nodes.length), filters, base);
    const attribute = filters.find(f => f.name === 'attr')?.arg;
    const dated = filters.some(f => f.name === 'date');
    const selected = field.multiple ? nodes : nodes.slice(0, 1);
    let values = selected.map(node => {
      let value;
      if (attribute) value = clean(node.getAttribute?.(attribute));
      else if (dated && node.getAttribute?.('datetime')) value = node.getAttribute('datetime');
      else if (field.kind === 'link') value = linkURL(node, base);
      else if (field.kind === 'image') value = imageURL(node, base);
      else if (field.kind === 'attribute') value = clean(node.getAttribute?.(clean(field.attribute)));
      else value = text(node);
      return applyFilters(String(value ?? '').slice(0, CELL_LIMIT), filters.filter(f => f.name !== 'default'), base);
    }).filter(Boolean);
    if (field.multiple) values = [...new Set(values)];
    return applyFilters(values.join(' | ').slice(0, CELL_LIMIT), filters.filter(f => f.name === 'default'), base);
  }

  // ---- Public API ----------------------------------------------------------

  const api = {
    version: VERSION,
    rowSelector: '',
    publicProfile(html) {
      // A detached template is inert. No downloaded page scripts or resources are executed.
      const template = document.createElement('template');
      template.innerHTML = html;
      const doc = template.content;
      const persons = [];
      const walk = (value, depth = 0) => {
        if (!value || depth > 8) return;
        if (Array.isArray(value)) { value.slice(0, 100).forEach(v => walk(v, depth + 1)); return; }
        if (typeof value !== 'object') return;
        const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
        if (types.some(t => t === 'Person' || t === 'https://schema.org/Person')) persons.push(value);
        if (value['@graph']) walk(value['@graph'], depth + 1);
        if (value.mainEntity) walk(value.mainEntity, depth + 1);
      };
      for (const node of [...doc.querySelectorAll('script[type="application/ld+json"]')].slice(0, 30)) {
        try { walk(JSON.parse(node.textContent)); } catch { /* ignore invalid metadata */ }
      }
      if (persons.length > 1) throw new Error('This page describes multiple people. Use one direct public profile page.');
      const person = persons[0] || {};
      const scalar = value => typeof value === 'string' || typeof value === 'number' ? clean(value) : '';
      const publicText = value => scalar(value).slice(0, 400)
        .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[contact omitted]')
        .replace(/(?:\+?\d[\s().-]*){8,}/g, '[contact omitted]');
      const names = value => (Array.isArray(value) ? value : [value]).slice(0, 20)
        .map(v => publicText(typeof v === 'object' && v ? v.name : v)).filter(Boolean);
      const meta = property => publicText(doc.querySelector('meta[property="' + property + '"]')?.getAttribute('content'));
      // Explicit professional-field allowlist: no contact details, location, family, demographics, or biography.
      return {
        name: publicText(person.name) || [meta('profile:first_name'), meta('profile:last_name')].filter(Boolean).join(' '),
        pageTitle: publicText(doc.querySelector('title')?.textContent) || meta('og:title'),
        role: names(person.jobTitle).join(' · '),
        organization: names(person.worksFor).join(' · '),
        skills: names(person.knowsAbout),
        structured: persons.length === 1
      };
    },
    setPicking(enabled, rowSelector) {
      picking = !!enabled;
      api.rowSelector = rowSelector || '';
      if (!picking) clearHighlight();
      return picking;
    },
    describe(element, rowSelector) { return pick(element, rowSelector); },
    table() {
      const table = bestTable();
      if (!table) throw new Error('No HTML table found. Try selecting repeated items with Pick a column.');
      return describeTable(table);
    },
    inspect(config) {
      let roots;
      try { roots = [...document.querySelectorAll(config.rowSelector || 'body')]; }
      catch { throw new Error('The repeated-item selector is invalid. Check it in Columns.'); }
      return {
        count: roots.length,
        checked: Math.min(roots.length, 50),
        fields: (config.fields || []).map(field => {
          let matched = 0;
          try { const { css } = parseField(field); matched = roots.slice(0, 50).filter(root => select(root, css).length > 0).length; } catch { matched = 0; }
          return { name: field.name, matched };
        })
      };
    },
    suggest() {
      const table = bestTable();
      if (table && ownRows(table).filter(row => row.querySelector(':scope > td')).length >= 2) return describeTable(table);
      const group = repeatedGroups(document).find(candidate => candidate.items.length >= 2);
      if (!group) {
        if (table) return describeTable(table);
        throw new Error('No clear repeated list found. Use Pick a column.');
      }
      return { rowSelector: groupSelector(group), fields: suggestFields(group.items) };
    },
    // Compact description of the page for the on-device model: the main
    // repeated lists, each with candidate columns and a few sample values.
    // The model only chooses among these; extraction stays deterministic.
    aiContext() {
      const lists = [];
      const table = bestTable();
      if (table && ownRows(table).filter(row => row.querySelector(':scope > td')).length >= 2) {
        try { lists.push({ ...describeTable(table), owner: table }); } catch { /* not a usable table */ }
      }
      for (const group of repeatedGroups(document)) {
        if (lists.length >= 4) break;
        if (group.items.length < 2) continue;
        // Skip lists nested inside an accepted list's items (tags inside cards).
        if (lists.some(list => list.owner && (list.owner.contains(group.parent) || group.parent.contains(list.owner)))) continue;
        lists.push({ rowSelector: groupSelector(group), fields: suggestFields(group.items, 16), owner: group.parent });
      }
      return {
        title: clean(document.title).slice(0, 200),
        url: location.href,
        lists: lists.map(list => {
          let sample = { rows: [], matchedRows: 0 };
          try { sample = api.extract({ rowSelector: list.rowSelector, fields: list.fields.map((f, i) => ({ ...f, name: 'c' + i })) }); } catch { /* keep empty samples */ }
          return {
            rowSelector: list.rowSelector,
            count: sample.matchedRows,
            fields: list.fields.map((field, i) => ({ ...field, samples: sample.rows.slice(0, 3).map(row => row[i].slice(0, 80)).filter(Boolean) }))
          };
        })
      };
    },
    // Visible page text for reading pages without repeated structure.
    aiPageText(limit = 6000) {
      return (clean(document.title) + '\n' + text(document.body)).slice(0, limit);
    },
    extractHTML(html, source, config) {
      // DOMParser documents have no browsing context: scripts never run and
      // images, styles and frames are never fetched.
      const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
      const baseHref = doc.querySelector('base[href]')?.getAttribute('href');
      const base = (baseHref && url(baseHref, source)) || source || document.baseURI;
      const result = api.extract(config, doc, base);
      // A 200 page can still be a bot check. Say so instead of returning
      // nothing; ReyScrape does not try to get past it.
      if (!result.rows.length && challenged(doc)) throw new Error('This page is a bot check or CAPTCHA, not content. ReyScrape will not bypass it; open the site in the browser tab instead.');
      return { ...result, nextURL: nextLink(doc, config || {}, source || base) };
    },
    extract(config, rootNode = document, base = document.baseURI) {
      if (!config || !Array.isArray(config.fields) || !config.fields.length) throw new Error('Add at least one column.');
      if (config.fields.length > COLUMN_LIMIT) throw new Error('Use at most 20 columns.');
      const names = config.fields.map(f => clean(f.name));
      if (names.some(n => !n)) throw new Error('Give each column a name.');
      if (new Set(names).size !== names.length) throw new Error('Column names must be different.');
      const rowSelector = clean(config.rowSelector) || 'body';
      let roots;
      try { roots = [...rootNode.querySelectorAll(rowSelector)]; }
      catch { throw new Error('The repeated-item selector is invalid. Check it in Columns.'); }
      if (!roots.length && rowSelector === 'body') roots = [rootNode];
      const fields = config.fields.map(field => {
        const parsed = parseField(field);
        if (parsed.css !== ':scope' && !validSelector(parsed.css)) throw new Error('Invalid selector for “' + field.name + '”.');
        if (field.kind === 'attribute' && !clean(field.attribute)) throw new Error('Enter an attribute name for “' + field.name + '”.');
        return { ...field, parsed };
      });
      const rows = [];
      for (const root of roots.slice(0, ROW_LIMIT)) {
        const row = fields.map(field => fieldValue(root, field, base));
        // Rows where every column is empty are layout spacers, not data.
        if (row.some(Boolean)) rows.push(row);
      }
      return { columns: names, rows, matchedRows: roots.length, truncated: roots.length > ROW_LIMIT };
    }
  };

  document.addEventListener('pointerover', event => {
    if (!picking || !(event.target instanceof Element)) return;
    clearHighlight();
    highlighted = event.target;
    previousOutline = highlighted.style.outline;
    highlighted.style.outline = '3px solid #6958ee';
  }, true);
  // Touch screens send no hover: outline what the finger is on.
  document.addEventListener('touchstart', event => {
    const target = event.target instanceof Element ? event.target : event.target?.parentElement;
    if (!picking || !target) return;
    clearHighlight();
    highlighted = target;
    previousOutline = highlighted.style.outline;
    highlighted.style.outline = '3px solid #6958ee';
  }, { capture: true, passive: true });
  document.addEventListener('click', event => {
    if (!picking || !(event.target instanceof Element)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const result = pick(event.target, api.rowSelector);
    clearHighlight();
    picking = false;
    globalThis.webkit?.messageHandlers?.picked?.postMessage(result);
  }, true);
  globalThis.ReyScrape = api;
})();
