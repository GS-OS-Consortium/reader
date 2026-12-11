import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml, pageHtml, readFrontMatter, renderPage } from './render-sample.mjs';
import { listBooks, outlineBook, tocHeadingIdsByPage } from './toc.mjs';
import { chapterNumber, groupPagesByChapter, renderChapterHtml } from './render-chapter.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mystDir = path.join(root, 'myst');
const port = Number(process.argv[2] || process.env.PORT || 8899);
const host = '127.0.0.1';

const tocCache = new Map();
const chapterCache = new Map();
const types = {
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

function pageHref(book, page) {
  return `/reader/${encodeURIComponent(book)}/page/${page}`;
}

function chapterHref(book, chapter, id) {
  const href = `/reader/${encodeURIComponent(book)}/chapter/${chapter}`;
  return id ? `${href}#${id}` : href;
}

function headingOf(filePath) {
  try {
    const { rawTitle, folio } = readFrontMatter(readFileSync(filePath, 'utf8'));
    return { title: rawTitle || 'Page', folio };
  } catch (error) {
    console.error(error.message);
    return { title: 'Page', folio: '' };
  }
}

function tocFor(book, pages) {
  const signature = pages.map((entry) => {
    const stat = statSync(path.join(mystDir, entry.name));
    return `${entry.name}:${stat.mtimeMs}:${stat.size}`;
  }).join('|');
  const cached = tocCache.get(book);
  if (cached?.signature === signature) return cached.toc;
  const toc = outlineBook(mystDir, pages, (name, error) => {
    console.error(`toc: skipped ${name}: ${error.message}`);
  });
  tocCache.set(book, { signature, toc });
  return toc;
}

function stepLabel(meta, page) {
  if (meta?.folio) return meta.folio;
  return String(page);
}

function tocName(node) {
  const html = String(node.html ?? '').trim();
  if (html) return html;
  return escapeHtml(String(node.title ?? ''));
}

function tocActive(node, page, next) {
  const nodePage = Number(node.page ?? 0);
  if (nodePage === page) return true;
  return nodePage <= page && (next === null || page < next);
}

function tocChildActive(children, page, end) {
  const last = children.length - 1;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (!child || typeof child !== 'object') continue;
    const next = index < last ? Number(children[index + 1]?.page ?? 0) : end;
    if (tocActive(child, page, next)) return true;
  }
  return false;
}

function tocHref(book, node, ctx) {
  if (ctx?.mode === 'chapter') {
    const chapter = ctx.chapterOfPage.get(Number(node.page)) ?? ctx.chapter;
    return chapterHref(book, chapter, node.id);
  }
  return pageHref(book, Number(node.page ?? 0));
}

function tocItems(nodes, book, page, end, ctx) {
  let html = '';
  const last = nodes.length - 1;
  nodes.forEach((node, index) => {
    if (!node || typeof node !== 'object') return;
    const next = index < last ? Number(nodes[index + 1]?.page ?? 0) : end;
    html += tocItem(node, book, page, next, ctx);
  });
  return html;
}

function tocItem(node, book, page, next, ctx) {
  const children = (node.children ?? []).filter((child) => child && typeof child === 'object');
  const title = tocName(node);
  const label = String(node.label ?? '').trim();
  if (title === '' && label === '') {
    return children.length === 0 ? '' : `<li>${tocList(children, book, page, next, ctx)}</li>`;
  }

  let level = String(node.level ?? 'section');
  if (!['chapter', 'section', 'subsection', 'section3', 'routine'].includes(level)) level = 'section';
  const nodePage = Number(node.page ?? 0);
  const nodeChapter = ctx?.chapterOfPage?.get(nodePage) ?? '';
  const chapterMode = ctx?.mode === 'chapter';
  const active = chapterMode
    ? (level === 'chapter' ? nodeChapter === ctx.chapter : tocActive(node, page, next))
    : tocActive(node, page, next);
  const childActive = active && tocChildActive(children, page, next);
  const current = chapterMode
    ? level === 'chapter' && nodeChapter === ctx.chapter
    : nodePage === page || (active && !childActive);
  const kicker = label !== '' ? `<span class="toc-kicker">${escapeHtml(label)}</span>` : '';
  const currentAttr = current ? ' aria-current="page"' : '';
  const link = `<a href="${escapeHtml(tocHref(book, node, ctx))}"${currentAttr}>${kicker}<span class="toc-name">${title}</span></a>`;

  if (children.length === 0) {
    return `<li class="toc-${level}">${link.replace('<a ', '<a class="toc-leaf" ')}</li>`;
  }
  const open = active ? ' open' : '';
  return `<li class="toc-${level}"><details${open}><summary>${link}</summary>${tocList(children, book, page, next, ctx)}</details></li>`;
}

function tocList(nodes, book, page, end, ctx) {
  return `<ul>${tocItems(nodes, book, page, end, ctx)}</ul>`;
}

function navigatorHtml({
  book, page, meta, prev, next, prevMeta, nextMeta, scan, toc,
  tocCtx = { mode: 'page' },
  iframeSrc,
  documentTitle: titleOverride,
  heading: headingOverride,
  kickerHtml,
  prevHref,
  prevLabel,
  nextHref,
  nextLabel,
  hashSync = false,
}) {
  const heading = headingOverride ?? (meta.title || book);
  const documentTitle = titleOverride ?? (meta.folio ? `${meta.folio} · ${heading}` : heading);
  const src = iframeSrc ?? `/html/${encodeURIComponent(book)}-p${page}.html`;
  const tocHtml = toc.length ? `<ul class="toc-tree">${tocItems(toc, book, page, null, tocCtx)}</ul>` : '';
  const prevLink = prevHref ?? (prev === null ? null : pageHref(book, prev));
  const nextLink = nextHref ?? (next === null ? null : pageHref(book, next));
  const prevHtml = prevLink == null
    ? ''
    : `<a rel="prev" href="${escapeHtml(prevLink)}">${escapeHtml(prevLabel ?? `← ${stepLabel(prevMeta, prev)}`)}</a>`;
  const nextHtml = nextLink == null
    ? ''
    : `<a rel="next" href="${escapeHtml(nextLink)}">${escapeHtml(nextLabel ?? `${stepLabel(nextMeta, next)} →`)}</a>`;
  const folioHtml = kickerHtml ?? (meta.folio ? `<span class="folio">${escapeHtml(meta.folio)}</span>` : '');
  const scanButton = scan === '' ? '' : `
          <button type="button" class="scan" aria-haspopup="dialog" aria-controls="scan" aria-label="Show the original scan">
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <rect x="1.6" y="1.6" width="12.8" height="12.8" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <circle cx="5.2" cy="5.6" r="1.15" fill="currentColor"/>
              <path d="M2.4 12.2 6 8.6l2.1 2 2-1.7 3.5 3.3" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>
            </svg>
          </button>`;
  const scanDialog = scan === '' ? '' : `
<dialog class="scan-modal" id="scan">
  <form method="dialog">
    <button class="scan-close" aria-label="Close the original scan">×</button>
  </form>
  <img src="${escapeHtml(scan)}" alt="Original scan of ${escapeHtml(documentTitle)}">
</dialog>
<script>
  const scanDialog = document.querySelector('.scan-modal');
  document.querySelector('.scan').addEventListener('click', () => scanDialog.showModal());
  scanDialog.addEventListener('click', (event) => {
    if (event.target === scanDialog) scanDialog.close();
  });
</script>`;
  const hashScript = hashSync ? `
<script>
  const frame = document.querySelector('.stage iframe');
  const tocRoot = document.querySelector('.toc');
  const base = ${JSON.stringify(src)};
  const prefix = location.pathname + '#';
  if (location.hash) frame.src = base + location.hash;
  window.addEventListener('hashchange', () => {
    try { frame.contentWindow.location.hash = location.hash; }
    catch { frame.src = base + location.hash; }
  });

  function tocTargets() {
    const doc = frame.contentDocument;
    if (!doc || !tocRoot) return [];
    return [...tocRoot.querySelectorAll('a[href]')].flatMap((link) => {
      const href = link.getAttribute('href') ?? '';
      if (!href.startsWith(prefix)) return [];
      const el = doc.getElementById(decodeURIComponent(href.slice(prefix.length)));
      return el ? [{ link, el }] : [];
    });
  }

  function markLinks(matches) {
    if (!tocRoot) return;
    for (const link of tocRoot.querySelectorAll('a[aria-current="page"]')) {
      link.removeAttribute('aria-current');
    }
    let first = null;
    for (const match of matches) {
      if (!match) continue;
      match.setAttribute('aria-current', 'page');
      let details = match.closest('details');
      while (details) {
        details.open = true;
        details = details.parentElement?.closest('details');
      }
      first ??= match;
    }
    if (!first) return;
    const box = tocRoot.getBoundingClientRect();
    const linkBox = first.getBoundingClientRect();
    if (linkBox.top < box.top || linkBox.bottom > box.bottom) {
      tocRoot.scrollTop += linkBox.top - box.top - tocRoot.clientHeight / 2 + first.offsetHeight / 2;
    }
  }

  function markScroll() {
    const items = tocTargets();
    if (items.length === 0) return;
    const viewH = frame.contentWindow?.innerHeight ?? 0;
    const visible = items.filter((item) => {
      const box = item.el.getBoundingClientRect();
      return box.bottom > 0 && box.top < viewH;
    });
    if (visible.length) {
      markLinks(visible.map((item) => item.link));
      return;
    }
    let previous = items[0];
    for (const item of items) {
      if (item.el.getBoundingClientRect().bottom <= 0) previous = item;
    }
    markLinks([previous.link]);
  }

  function markHash() {
    if (!location.hash || !tocRoot) return;
    const href = location.pathname + location.hash;
    const match = [...tocRoot.querySelectorAll('a[href]')].find((link) => link.getAttribute('href') === href);
    markLinks([match]);
  }

  let ticking = false;
  function onFrameScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      markScroll();
    });
  }

  function bindFrame() {
    const win = frame.contentWindow;
    if (!win) return;
    win.removeEventListener('scroll', onFrameScroll);
    win.addEventListener('scroll', onFrameScroll, { passive: true });
    markScroll();
  }

  frame.addEventListener('load', bindFrame);
  if (frame.contentDocument?.readyState === 'complete') bindFrame();
  markHash();
  window.addEventListener('hashchange', markHash);
</script>` : '';
  const tocScript = toc.length === 0 ? '' : `
<script>
  const toc = document.querySelector('.toc');
  const current = [...toc.querySelectorAll('a[aria-current="page"]')];
  const link = current.at(-1);
  if (link) {
    const top = link.getBoundingClientRect().top - toc.getBoundingClientRect().top;
    toc.scrollTop += top - toc.clientHeight / 2 + link.offsetHeight / 2;
  }
</script>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(documentTitle)}</title>
  <link rel="stylesheet" href="/styles/navigator.css">
</head>
<body>
<div class="shell">
  <aside class="toc" aria-label="Table of contents">${tocHtml}</aside>
  <main class="stage">
    <header class="bar">
      <div class="step prev">
        ${prevHtml}
      </div>
      <div class="here">
        <p class="here-text">
          ${folioHtml}
          <span class="title">${escapeHtml(heading)}</span>
        </p>${scanButton}
      </div>
      <div class="step next">
        ${nextHtml}
      </div>
    </header>
    <iframe src="${escapeHtml(src)}" title="${escapeHtml(documentTitle)}"></iframe>
  </main>
</div>
${scanDialog}
${hashScript}
${tocScript}
</body>
</html>
`;
}

function renderErrorPage(filePath, error) {
  const where = path.relative(root, filePath);
  const detail = error?.message || String(error);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Render error</title>
</head>
<body>
<pre>Could not render ${escapeHtml(where)}

${escapeHtml(detail)}</pre>
</body>
</html>
`;
}

function send(res, status, body, type) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, message) {
  send(res, status, message, 'text/plain; charset=utf-8');
}

function sendHtml(res, status, html) {
  send(res, status, html, 'text/html; charset=utf-8');
}

function sendStatic(res, baseDir, rel) {
  if (rel.includes('\0')) {
    sendText(res, 400, 'Bad request.');
    return;
  }
  const base = path.resolve(baseDir);
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(`${base}${path.sep}`)) {
    sendText(res, 403, 'Forbidden.');
    return;
  }
  const type = types[path.extname(full).toLowerCase()];
  if (!type || !existsSync(full) || !statSync(full).isFile()) {
    sendText(res, 404, 'Not found.');
    return;
  }
  send(res, 200, readFileSync(full), type);
}

function catalogHtml(books) {
  const names = [...books.keys()].sort((left, right) => left.localeCompare(right));
  const items = names.map((book) => {
    const entries = books.get(book);
    const firstPage = entries[0].page;
    const firstChapter = [...groupPagesByChapter(mystDir, entries).keys()]
      .sort((left, right) => Number(left) - Number(right))[0];
    const chapterLink = firstChapter
      ? `<a href="${escapeHtml(chapterHref(book, firstChapter))}">chapter</a>`
      : '';
    return `<li>
      <span class="catalog-book">${escapeHtml(book)}</span>
      <span class="catalog-modes">
        <a href="${escapeHtml(pageHref(book, firstPage))}">page</a>
        ${chapterLink}
      </span>
    </li>`;
  }).join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Books</title>
  <link rel="stylesheet" href="/styles/navigator.css">
</head>
<body>
<main class="catalog">
  <h1>Books</h1>
  <ul>${items}</ul>
</main>
</body>
</html>
`;
}

function sendRedirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
  });
  res.end();
}

function sendCatalog(res) {
  const books = listBooks(mystDir);
  if (books.size === 0) {
    sendText(res, 404, 'No pages found.');
    return;
  }
  sendHtml(res, 200, catalogHtml(books));
}

function readerPathFromQuery(url) {
  const books = listBooks(mystDir);
  if (books.size === 0) return null;
  const names = [...books.keys()].sort((left, right) => left.localeCompare(right));
  const book = url.searchParams.get('book') ?? names[0];
  if (!books.has(book)) return null;
  const pageNumbers = books.get(book).map((entry) => entry.page);
  let page;
  if (url.searchParams.has('page')) {
    page = Number(url.searchParams.get('page'));
    if (!Number.isInteger(page) || !pageNumbers.includes(page)) return null;
  } else {
    page = pageNumbers[0];
  }
  return pageHref(book, page);
}

function sendNavigator(book, page, res) {
  const books = listBooks(mystDir);
  if (books.size === 0) {
    sendText(res, 404, 'No pages found.');
    return;
  }
  if (!books.has(book)) {
    sendText(res, 404, 'Unknown book.');
    return;
  }
  const entries = books.get(book);
  const pageNumbers = entries.map((entry) => entry.page);
  if (!Number.isInteger(page) || !pageNumbers.includes(page)) {
    sendText(res, 404, 'Unknown page.');
    return;
  }
  const index = pageNumbers.indexOf(page);
  const prev = index > 0 ? pageNumbers[index - 1] : null;
  const next = index < pageNumbers.length - 1 ? pageNumbers[index + 1] : null;
  const fileFor = (number) => path.join(mystDir, entries.find((entry) => entry.page === number).name);
  const meta = headingOf(fileFor(page));
  const prevMeta = prev === null ? null : headingOf(fileFor(prev));
  const nextMeta = next === null ? null : headingOf(fileFor(next));
  const scanFile = `${book}-p${page}.png`;
  const scan = existsSync(path.join(root, 'tmp', scanFile)) ? `/tmp/${encodeURIComponent(scanFile)}` : '';
  const toc = tocFor(book, entries);
  sendHtml(res, 200, navigatorHtml({
    book, page, meta, prev, next, prevMeta, nextMeta, scan, toc,
  }));
}

function pageIndex(entries) {
  const chapterOfPage = new Map();
  for (const entry of entries) {
    const meta = headingOf(path.join(mystDir, entry.name));
    const chapter = chapterNumber(meta.folio);
    if (chapter) chapterOfPage.set(entry.page, chapter);
  }
  return chapterOfPage;
}

function chapterOrder(chapterOfPage) {
  const seen = [];
  for (const chapter of chapterOfPage.values()) {
    if (seen[seen.length - 1] !== chapter) seen.push(chapter);
  }
  return seen;
}

function sendChapterNavigator(book, chapter, res) {
  const books = listBooks(mystDir);
  if (books.size === 0) {
    sendText(res, 404, 'No pages found.');
    return;
  }
  if (!books.has(book)) {
    sendText(res, 404, 'Unknown book.');
    return;
  }
  const entries = books.get(book);
  const groups = groupPagesByChapter(mystDir, entries);
  const group = groups.get(String(chapter));
  if (!group) {
    sendText(res, 404, 'Unknown chapter.');
    return;
  }
  const chapterOfPage = pageIndex(entries);
  const order = chapterOrder(chapterOfPage);
  const index = order.indexOf(String(chapter));
  const prev = index > 0 ? order[index - 1] : null;
  const next = index < order.length - 1 ? order[index + 1] : null;
  const toc = tocFor(book, entries);
  const tocChapter = toc.find((node) => chapterOfPage.get(Number(node.page)) === String(chapter));
  const heading = tocChapter?.title
    || headingOf(path.join(mystDir, group.pages[0].name)).title
    || `Chapter ${chapter}`;
  const label = String(tocChapter?.label ?? '').trim() || `Chapter ${chapter}`;
  const firstPage = group.pages[0].page;
  sendHtml(res, 200, navigatorHtml({
    book,
    page: firstPage,
    meta: { title: heading, folio: label },
    prev: null,
    next: null,
    prevMeta: null,
    nextMeta: null,
    scan: '',
    toc,
    tocCtx: { mode: 'chapter', chapter: String(chapter), chapterOfPage },
    iframeSrc: `/html/${encodeURIComponent(book)}-c${chapter}.html`,
    documentTitle: `${label} · ${heading}`,
    heading,
    kickerHtml: `<span class="folio">${escapeHtml(label)}</span>`,
    prevHref: prev === null ? null : chapterHref(book, prev),
    prevLabel: prev === null ? '' : `← Chapter ${prev}`,
    nextHref: next === null ? null : chapterHref(book, next),
    nextLabel: next === null ? '' : `Chapter ${next} →`,
    hashSync: true,
  }));
}

function chapterSignature(entries) {
  return entries.map((entry) => {
    const stat = statSync(path.join(mystDir, entry.name));
    return `${entry.name}:${stat.mtimeMs}:${stat.size}`;
  }).join('|');
}

function sendRenderedChapter(book, chapter, res) {
  const entries = listBooks(mystDir).get(book);
  if (!entries) {
    sendText(res, 404, 'Unknown page.');
    return;
  }
  const signature = chapterSignature(entries);
  const key = String(chapter);
  const cached = chapterCache.get(book);
  if (cached?.signature === signature && cached.chapters.has(key)) {
    sendHtml(res, 200, cached.chapters.get(key));
    return;
  }
  const toc = tocFor(book, entries);
  let html;
  try {
    html = renderChapterHtml(mystDir, book, key, entries, tocHeadingIdsByPage(toc));
  } catch (error) {
    console.error(`render ${book} chapter ${chapter}: ${error.message}`);
    sendHtml(res, 500, renderErrorPage(path.join(mystDir, `${book}-c${chapter}`), error));
    return;
  }
  if (html === null) {
    sendText(res, 404, 'Unknown chapter.');
    return;
  }
  const chapters = cached?.signature === signature ? cached.chapters : new Map();
  chapters.set(key, html);
  chapterCache.set(book, { signature, chapters });
  sendHtml(res, 200, html);
}

function sendRenderedPage(book, page, res) {
  const entries = listBooks(mystDir).get(book);
  const entry = entries?.find((item) => item.page === page);
  if (!entry || entry.name !== path.basename(entry.name)) {
    sendText(res, 404, 'Unknown page.');
    return;
  }
  const file = path.join(mystDir, entry.name);
  try {
    sendHtml(res, 200, pageHtml(renderPage(file)));
  } catch (error) {
    console.error(`render ${entry.name}: ${error.message}`);
    sendHtml(res, 500, renderErrorPage(file, error));
  }
}

function handle(req, res) {
  let url;
  try {
    url = new URL(req.url ?? '/', `http://${host}`);
  } catch {
    sendText(res, 400, 'Bad request.');
    return;
  }
  let pathName;
  try {
    pathName = decodeURIComponent(url.pathname);
  } catch {
    sendText(res, 400, 'Bad request.');
    return;
  }

  if (pathName === '/') {
    sendRedirect(res, '/reader/');
    return;
  }
  if (pathName === '/index.php') {
    const location = readerPathFromQuery(url);
    if (location === null) {
      sendText(res, 404, 'Not found.');
      return;
    }
    sendRedirect(res, location);
    return;
  }
  if (pathName === '/reader' || pathName === '/reader/') {
    sendCatalog(res);
    return;
  }
  const readerMatch = pathName.match(/^\/reader\/([^/]+)\/page\/(\d+)$/);
  if (readerMatch && !readerMatch[1].includes('..')) {
    sendNavigator(readerMatch[1], Number(readerMatch[2]), res);
    return;
  }
  const chapterReaderMatch = pathName.match(/^\/reader\/([^/]+)\/chapter\/(\d+)$/);
  if (chapterReaderMatch && !chapterReaderMatch[1].includes('..')) {
    sendChapterNavigator(chapterReaderMatch[1], chapterReaderMatch[2], res);
    return;
  }
  const pageMatch = pathName.match(/^\/html\/(.+)-p(\d+)\.html$/);
  if (pageMatch && !pageMatch[1].includes('/') && !pageMatch[1].includes('..')) {
    sendRenderedPage(pageMatch[1], Number(pageMatch[2]), res);
    return;
  }
  const chapterMatch = pathName.match(/^\/html\/(.+)-c(\d+)\.html$/);
  if (chapterMatch && !chapterMatch[1].includes('/') && !chapterMatch[1].includes('..')) {
    sendRenderedChapter(chapterMatch[1], chapterMatch[2], res);
    return;
  }
  if (pathName.startsWith('/styles/')) {
    sendStatic(res, path.join(root, 'styles'), pathName.slice('/styles/'.length));
    return;
  }
  if (pathName.startsWith('/html/figures/')) {
    sendStatic(res, path.join(root, 'html', 'figures'), pathName.slice('/html/figures/'.length));
    return;
  }
  if (pathName.startsWith('/tmp/')) {
    sendStatic(res, path.join(root, 'tmp'), pathName.slice('/tmp/'.length));
    return;
  }
  sendText(res, 404, 'Not found.');
}

const server = createServer((req, res) => {
  try {
    handle(req, res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendText(res, 500, 'Render failed.');
    else res.end();
  }
});

server.listen(port, host, () => {
  console.log(`viewer http://${host}:${port}/reader/`);
});
