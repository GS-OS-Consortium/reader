import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml, pageBody, pageHtml, readFrontMatter, renderPage } from './render-sample.mjs';
import { bookMystDir, listBooks, outlineBook, tocHeadingIdsByPage } from './toc.mjs';
import { chapterDocument, chapterHeadingLabel, groupPagesByChapter, renderChapter } from './render-chapter.mjs';

const readerRoot = path.dirname(fileURLToPath(import.meta.url));

function loadEnvFile(filePath) {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return;
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile(path.join(readerRoot, '.env'));
loadEnvFile(path.join(readerRoot, 'reader.env'));

function parseCliArgs(argv) {
  let configPath = null;
  let portArg = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config' || arg === '-c') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        console.error(`Missing path after ${arg}.`);
        process.exit(1);
      }
      configPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--config=')) {
      configPath = arg.slice('--config='.length);
      if (!configPath) {
        console.error('Missing path after --config=.');
        process.exit(1);
      }
      continue;
    }
    if (arg === '--port' || arg === '-p') {
      const next = argv[i + 1];
      if (!next || !/^\d+$/.test(next)) {
        console.error(`Invalid port after ${arg}.`);
        process.exit(1);
      }
      portArg = Number(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--port=')) {
      const raw = arg.slice('--port='.length);
      if (!/^\d+$/.test(raw)) {
        console.error(`Invalid port: ${raw}`);
        process.exit(1);
      }
      portArg = Number(raw);
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      console.log('usage: node serve.mjs [--config <file.json>] [--port <port>]');
      process.exit(0);
    }
    if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
    if (/^\d+$/.test(arg) && portArg === null) {
      portArg = Number(arg);
      continue;
    }
    if (configPath === null) {
      configPath = arg;
      continue;
    }
    console.error(`Unexpected argument: ${arg}`);
    process.exit(1);
  }
  return { configPath, portArg };
}

function loadConfigFile(filePath, { required = false } = {}) {
  const fullPath = path.resolve(filePath);
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    if (required) {
      console.error(`Config file not found: ${fullPath}`);
      process.exit(1);
    }
    return null;
  }
  let data;
  try {
    data = JSON.parse(readFileSync(fullPath, 'utf8'));
  } catch (error) {
    console.error(`Invalid JSON in config file ${fullPath}: ${error.message}`);
    process.exit(1);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    console.error(`Config file ${fullPath} must contain a JSON object.`);
    process.exit(1);
  }
  return { path: fullPath, dir: path.dirname(fullPath), data };
}

function findDefaultConfig() {
  for (const candidate of [path.resolve('reader.json'), path.join(readerRoot, 'reader.json')]) {
    const loaded = loadConfigFile(candidate, { required: false });
    if (loaded) return loaded;
  }
  return null;
}

const cli = parseCliArgs(process.argv.slice(2));
const explicitConfigArg = cli.configPath ?? process.env.READER_CONFIG ?? null;
const config = explicitConfigArg
  ? loadConfigFile(explicitConfigArg, { required: true })
  : findDefaultConfig();
const explicitConfig = Boolean(explicitConfigArg);

function resolveBooksRoot() {
  const fromConfig = config?.data.booksRoot ?? config?.data.books ?? config?.data.contentRoot;
  const fromEnv = process.env.BOOKS_ROOT || process.env.CONTENT_ROOT;
  if (explicitConfig && fromConfig) {
    return path.resolve(config.dir, String(fromConfig));
  }
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  if (fromConfig) {
    return path.resolve(config.dir, String(fromConfig));
  }
  if (existsSync(path.resolve('books'))) return path.resolve('books');
  return path.resolve(readerRoot, '../books');
}

const contentRoot = resolveBooksRoot();
const port = cli.portArg
  ?? (explicitConfig && config?.data.port !== undefined ? Number(config.data.port) : undefined)
  ?? (process.env.PORT ? Number(process.env.PORT) : undefined)
  ?? (config?.data.port !== undefined ? Number(config.data.port) : undefined)
  ?? 8899;
const host = (explicitConfig && config?.data.host)
  || process.env.HOST
  || config?.data.host
  || '127.0.0.1';

if (!existsSync(contentRoot)) {
  console.warn(`Warning: books root does not exist: ${contentRoot}`);
}

const searchApi = await import('./index/db.mjs')
  .then(async (db) => ({
    ...db,
    ...(await import('./index/search.mjs')),
    ...(await import('./index/embed.mjs')),
  }))
  .catch((error) => {
    console.warn(`search off: ${error.message}`);
    return null;
  });

function resolveIndexPath() {
  const fromConfig = config?.data.index ?? config?.data.searchIndex;
  const fromEnv = process.env.READER_INDEX || process.env.INDEX;
  if (explicitConfig && fromConfig) {
    return path.resolve(config.dir, String(fromConfig));
  }
  if (fromEnv) {
    return path.isAbsolute(fromEnv) ? fromEnv : path.resolve(fromEnv);
  }
  if (fromConfig) {
    return path.resolve(config.dir, String(fromConfig));
  }
  return path.join(path.dirname(contentRoot), 'index', 'manuals.sqlite');
}

const searchIndexPath = resolveIndexPath();
const searchDb = searchApi ? searchApi.openIndex(searchIndexPath, { create: false }) : null;
const searchEnabled = Boolean(searchDb);

const mcpApi = await import('./mcp/http.mjs').catch((error) => {
  console.warn(`mcp off: ${error.message}`);
  return null;
});
const mcpHandle = mcpApi
  ? mcpApi.createMcpHandler({
      booksRoot: contentRoot,
      searchDb,
      searchApi,
    })
  : null;

function isSafeBook(book) {
  return Boolean(book) && !book.includes('/') && !book.includes('\\') && !book.includes('..') && book !== '.';
}

function isSafeChapter(chapter) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(chapter);
}

function bookDir(book) {
  return path.join(contentRoot, book);
}

function mystDirFor(book) {
  return bookMystDir(contentRoot, book);
}

function figuresDirFor(book) {
  return path.join(bookDir(book), 'figures');
}

function assetsDirFor(book) {
  return path.join(bookDir(book), 'assets');
}

function configText(envName, configKey) {
  const fromConfig = configKey ? config?.data[configKey] : undefined;
  const fromEnv = process.env[envName];
  let full = '';
  if (explicitConfig && fromConfig) {
    full = path.resolve(config.dir, String(fromConfig));
  } else if (fromEnv) {
    full = path.isAbsolute(fromEnv) ? fromEnv : path.resolve(readerRoot, fromEnv);
  } else if (fromConfig) {
    full = path.resolve(config.dir, String(fromConfig));
  }
  if (!full || !existsSync(full) || !statSync(full).isFile()) return '';
  return readFileSync(full, 'utf8').replaceAll('{{year}}', String(new Date().getFullYear()));
}

function inlineFigures(html, book) {
  const prefix = `/reader/${encodeURIComponent(book)}/figures/`;
  return String(html).replace(/\b(src|href)="figures\//g, `$1="${prefix}`);
}

function isEmbedRequest(req, url) {
  const dest = String(req.headers['sec-fetch-dest'] ?? '').toLowerCase();
  if (dest === 'document') return false;
  if (dest === 'iframe' || dest === 'frame' || dest === 'embed') return true;
  return url.searchParams.get('embed') === '1';
}

function withEmbedGuards(html, canonicalPath, book) {
  const baseHref = `/reader/${encodeURIComponent(book)}/`;
  const bits = `<base href="${baseHref}"><script>if(window.top===window)location.replace(${JSON.stringify(canonicalPath)}+location.hash)</script>`;
  if (html.includes('<head>')) return html.replace('<head>', `<head>${bits}`);
  return bits + html;
}

function documentShell({ title, body, framed = false }) {
  const head = configText('READER_HEAD', 'head');
  const header = configText('READER_HEADER', 'header');
  const footer = configText('READER_FOOTER', 'footer');
  const classes = ['reader'];
  if (header || footer) classes.push('reader-app');
  if (framed && (header || footer)) classes.push('page-books');
  const toolbox = framed
    ? '  <link rel="stylesheet" href="/reader/styles/toolbox.css">\n'
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
${head}
  <link rel="stylesheet" href="/reader/styles/navigator.css">
${toolbox}</head>
<body class="${escapeHtml(classes.join(' '))}">
${header}
${body}
${footer}
</body>
</html>
`;
}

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
  const href = `/reader/${encodeURIComponent(book)}/chapter/${encodeURIComponent(chapter)}`;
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
  const dir = mystDirFor(book);
  const signature = pages.map((entry) => {
    const stat = statSync(path.join(dir, entry.name));
    return `${entry.name}:${stat.mtimeMs}:${stat.size}`;
  }).join('|');
  const cached = tocCache.get(book);
  if (cached?.signature === signature) return cached.toc;
  const toc = outlineBook(dir, pages, (name, error) => {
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

function tocNodeLabel(node) {
  if (!node) return '';
  if (node.level === 'routine') {
    const name = String(node.html ?? '').match(/class="routine-name"[^>]*>([^<]*)/)?.[1];
    if (name?.trim()) return name.trim();
    return String(node.title ?? '').replace(/^\$[0-9A-Fa-f]+\s+/, '').trim();
  }
  return String(node.title ?? '').trim() || String(node.label ?? '').trim();
}

function tocActive(node, page, next) {
  const nodePage = Number(node.page ?? 0);
  if (nodePage === page) return true;
  return nodePage <= page && (next === null || page < next);
}

function tocSectionForPage(nodes, page, end = null) {
  let continued = null;
  const last = nodes.length - 1;
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!node || typeof node !== 'object') continue;
    const next = index < last ? Number(nodes[index + 1]?.page ?? 0) : end;
    if (!tocActive(node, page, next)) continue;
    const children = (node.children ?? []).filter((child) => child && typeof child === 'object');
    const labeled = tocNodeLabel(node) !== '';
    if (labeled && Number(node.page ?? 0) === page) {
      return { started: node, continued };
    }
    const child = tocSectionForPage(children, page, next);
    if (child.started) return child;
    continued = child.continued ?? (labeled ? node : continued);
  }
  return { started: null, continued };
}

function pageHeading(toc, page, meta, book) {
  const { started, continued } = tocSectionForPage(toc, page);
  const yaml = String(meta?.title ?? '').trim();
  const fromYaml = yaml && yaml !== 'Page' ? yaml : '';
  return tocNodeLabel(started) || fromYaml || tocNodeLabel(continued) || yaml || book;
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
  content,
  chapterView = false,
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
  const tocToggle = toc.length === 0 ? '' : `
      <button type="button" class="toc-toggle" aria-expanded="false" aria-controls="toc" aria-label="Table of contents">
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <path d="M2 4h12M2 8h12M2 12h12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
        </svg>
      </button>`;
  const tocBackdrop = toc.length === 0 ? '' : '<div class="toc-backdrop"></div>';
  const findButton = searchEnabled ? searchButtonHtml() : '';
  const findDialog = searchEnabled ? `${searchDialogHtml()}${searchClientScript()}` : '';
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
  const pageScroll = document.querySelector('.page-scroll');
  const tocRoot = document.querySelector('.toc');
  const prefix = location.pathname + '#';

  function scrollRoot() {
    if (!pageScroll) return window;
    if (window.matchMedia('(max-width: 50rem)').matches) return window;
    const overflow = getComputedStyle(pageScroll).overflowY;
    if (overflow === 'auto' || overflow === 'scroll') return pageScroll;
    return window;
  }

  function viewBox(root) {
    if (root === window) {
      const top = bar ? bar.offsetHeight : 0;
      return { top, bottom: window.innerHeight };
    }
    const box = root.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom };
  }

  function tocTargets() {
    if (!tocRoot) return [];
    return [...tocRoot.querySelectorAll('a[href]')].flatMap((link) => {
      const href = link.getAttribute('href') ?? '';
      if (!href.startsWith(prefix)) return [];
      const el = document.getElementById(decodeURIComponent(href.slice(prefix.length)));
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
    const view = viewBox(scrollRoot());
    const visible = items.filter((item) => {
      const box = item.el.getBoundingClientRect();
      return box.bottom > view.top && box.top < view.bottom;
    });
    if (visible.length) {
      markLinks(visible.map((item) => item.link));
      return;
    }
    let previous = items[0];
    for (const item of items) {
      if (item.el.getBoundingClientRect().bottom <= view.top) previous = item;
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
  function onPageScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      markScroll();
    });
  }

  let bound = null;
  function bindScroll() {
    const root = scrollRoot();
    const target = root === window ? window : root;
    if (bound && bound !== target) bound.removeEventListener('scroll', onPageScroll);
    target.addEventListener('scroll', onPageScroll, { passive: true });
    bound = target;
    markScroll();
  }

  bindScroll();
  window.addEventListener('resize', bindScroll);
  markHash();
  window.addEventListener('hashchange', markHash);
</script>` : '';
  const tocScript = toc.length === 0 ? '' : `
<script>
  const toc = document.querySelector('.toc');
  const tocToggle = document.querySelector('.toc-toggle');
  const tocBackdrop = document.querySelector('.toc-backdrop');

  function setTocOpen(open) {
    document.body.classList.toggle('toc-open', open);
    tocToggle?.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  tocToggle?.addEventListener('click', () => {
    setTocOpen(!document.body.classList.contains('toc-open'));
  });
  tocBackdrop?.addEventListener('click', () => setTocOpen(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setTocOpen(false);
  });
  toc.querySelectorAll('a[href]').forEach((link) => {
    link.addEventListener('click', () => setTocOpen(false));
  });
  window.addEventListener('resize', () => {
    if (!window.matchMedia('(max-width: 50rem)').matches) setTocOpen(false);
  });

  const current = [...toc.querySelectorAll('a[aria-current="page"]')];
  const link = current.at(-1);
  if (link) {
    const top = link.getBoundingClientRect().top - toc.getBoundingClientRect().top;
    toc.scrollTop += top - toc.clientHeight / 2 + link.offsetHeight / 2;
  }
</script>`;
  const pageClass = chapterView ? 'page chapter' : 'page';

  return documentShell({
    title: documentTitle,
    framed: true,
    body: `<div class="shell">
  ${tocBackdrop}
  <aside class="toc" id="toc" aria-label="Table of contents">${tocHtml}</aside>
  <main id="main" class="stage">
    <header class="bar">
      ${tocToggle}
      <div class="step prev">
        ${prevHtml}
      </div>
      <div class="here">
        <p class="here-text">
          ${folioHtml}
          <span class="title">${escapeHtml(heading)}</span>
        </p>${findButton}${scanButton}
      </div>
      <div class="step next">
        ${nextHtml}
      </div>
    </header>
    <div class="page-scroll">
      <article class="${pageClass}">${content}</article>
    </div>
  </main>
</div>
${scanDialog}
${findDialog}
<script>
  const bar = document.querySelector('.bar');
  function syncBarHeight() {
    if (!bar) return;
    document.documentElement.style.setProperty('--reader-bar-height', bar.offsetHeight + 'px');
  }
  syncBarHeight();
  window.addEventListener('resize', syncBarHeight);

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const focused = event.target;
    if (focused instanceof HTMLElement) {
      if (focused.isContentEditable) return;
      const tag = focused.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    }
    if (document.querySelector('dialog[open]')) return;
    const rel = event.key === 'ArrowLeft' ? 'prev' : 'next';
    const link = document.querySelector(\`a[rel="\${rel}"]\`);
    if (!link) return;
    event.preventDefault();
    link.click();
  });
</script>
${hashScript}
${tocScript}`,
  });
}

function renderErrorPage(filePath, error) {
  const where = path.relative(contentRoot, filePath);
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

function send(res, status, body, type, extra = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(body);
}

function sendText(res, status, message) {
  send(res, status, message, 'text/plain; charset=utf-8');
}

function sendJson(res, status, data) {
  send(res, status, `${JSON.stringify(data)}\n`, 'application/json; charset=utf-8');
}

function wantsJson(req, url) {
  if (url.searchParams.get('format') === 'json') return true;
  const accept = String(req.headers.accept ?? '');
  return accept.includes('application/json') && !accept.includes('text/html');
}

function searchLimit(url) {
  const n = Number(url.searchParams.get('limit'));
  if (!Number.isInteger(n) || n < 1) return 8;
  return Math.min(n, 20);
}

function searchHref(hit) {
  return pageHref(hit.book, hit.page);
}

function searchFormHtml(query = '') {
  return `<form class="search-form" action="/reader/search" method="get" role="search">
    <label>
      <span class="visually-hidden">Search the manuals</span>
      <input type="search" name="q" value="${escapeHtml(query)}" placeholder="Search the manuals" autocomplete="off">
    </label>
    <button type="submit">Search</button>
  </form>
  <ul class="search-hits" hidden></ul>`;
}

function searchHitTitle(hit) {
  return String(hit.heading || hit.folio || `Page ${hit.page}`).trim();
}

function searchHitsHtml(hits) {
  if (!hits.length) return '<p class="search-empty">No pages matched.</p>';
  return `<ul class="search-results">${hits.map((hit) => {
    const meta = [hit.book, hit.folio].filter(Boolean).join(' · ');
    const snippet = hit.snippet ? `<p class="search-hit-snippet">${escapeHtml(hit.snippet)}</p>` : '';
    return `<li>
      <a href="${escapeHtml(hit.href)}">${escapeHtml(searchHitTitle(hit))}</a>
      ${meta ? `<div class="search-hit-meta">${escapeHtml(meta)}</div>` : ''}
      ${snippet}
    </li>`;
  }).join('')}</ul>`;
}

function searchPageHtml({ query, mode, hits }) {
  const status = query
    ? `<p class="search-status">${hits.length} ${hits.length === 1 ? 'page' : 'pages'}${mode ? ` · ${escapeHtml(mode)}` : ''}</p>`
    : '<p class="search-status">Type a query to search the manuals.</p>';
  return documentShell({
    title: query ? `Search · ${query}` : 'Search',
    body: `<main id="main" class="catalog search-page">
  <p class="catalog-nav"><a href="/reader/">Books</a></p>
  <h1>Search</h1>
  ${searchFormHtml(query)}
  ${status}
  ${query ? searchHitsHtml(hits) : ''}
</main>
${searchClientScript()}`,
  });
}

function searchClientScript() {
  return `<script>
  function bindSearchForm(form) {
    const hits = form.parentElement.querySelector('.search-hits');
    if (!hits) return;
    const field = form.querySelector('[name="q"]');
    if (!field) return;
    let timer = 0;
    async function run() {
      const q = field.value.trim();
      if (q.length < 2) {
        hits.hidden = true;
        hits.replaceChildren();
        return;
      }
      const url = '/reader/search?format=json&q=' + encodeURIComponent(q);
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) {
        hits.hidden = true;
        return;
      }
      const data = await res.json();
      hits.replaceChildren();
      for (const hit of data.hits ?? []) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.href = hit.href;
        a.textContent = hit.heading || hit.folio || ('Page ' + hit.page);
        li.append(a);
        const meta = [hit.book, hit.folio].filter(Boolean).join(' · ');
        if (meta) {
          const div = document.createElement('div');
          div.className = 'search-hit-meta';
          div.textContent = meta;
          li.append(div);
        }
        if (hit.snippet) {
          const p = document.createElement('p');
          p.className = 'search-hit-snippet';
          p.textContent = hit.snippet;
          li.append(p);
        }
        hits.append(li);
      }
      hits.hidden = hits.children.length === 0;
    }
    field.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(run, 250);
    });
  }
  for (const form of document.querySelectorAll('.search-form')) bindSearchForm(form);
</script>`;
}

function searchButtonHtml() {
  return `
          <button type="button" class="find" aria-haspopup="dialog" aria-controls="find" aria-label="Search the manuals">
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <circle cx="6.6" cy="6.6" r="4.1" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M9.8 9.8 13.5 13.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
            </svg>
          </button>`;
}

function searchDialogHtml() {
  return `
<dialog class="find-modal" id="find">
  <form method="dialog">
    <button class="scan-close" aria-label="Close search">×</button>
  </form>
  ${searchFormHtml()}
</dialog>
<script>
  const findDialog = document.querySelector('.find-modal');
  const findButton = document.querySelector('.find');
  if (findDialog && findButton) {
    findButton.addEventListener('click', () => {
      findDialog.showModal();
      findDialog.querySelector('[name="q"]')?.focus();
    });
    findDialog.addEventListener('click', (event) => {
      if (event.target === findDialog) findDialog.close();
    });
  }
</script>`;
}

async function sendSearch(req, url, res) {
  if (!searchDb || !searchApi) {
    sendText(res, 404, 'Search is not available.');
    return;
  }
  const query = String(url.searchParams.get('q') ?? '').trim();
  const json = wantsJson(req, url);
  if (!query) {
    if (json) {
      sendJson(res, 400, { error: 'Missing q' });
      return;
    }
    sendHtml(res, 200, searchPageHtml({ query: '', mode: '', hits: [] }));
    return;
  }
  const collections = url.searchParams.get('collections') || url.searchParams.get('book') || '';
  const diagnostics = ['1', 'true'].includes(String(url.searchParams.get('diagnostics') ?? url.searchParams.get('explain') ?? '').toLowerCase());
  const hybrid = searchApi.vecTableExists(searchDb) && await searchApi.ollamaAvailable();
  const options = {
    query,
    collections,
    limit: searchLimit(url),
    embed: hybrid ? undefined : false,
  };
  let payload;
  if (diagnostics && searchApi.searchDetailed) {
    const detailed = await searchApi.searchDetailed(searchDb, options);
    payload = {
      query,
      mode: detailed.mode,
      hits: detailed.hits.map((hit) => ({ ...hit, href: searchHref(hit) })),
      keyword_hits: detailed.keyword_hits.map((hit) => ({ ...hit, href: searchHref(hit) })),
      vector_hits: detailed.vector_hits
        ? detailed.vector_hits.map((hit) => ({ ...hit, href: searchHref(hit) }))
        : null,
    };
  } else {
    const hits = await searchApi.search(searchDb, options);
    payload = {
      query,
      mode: hybrid ? 'hybrid' : 'fts',
      hits: hits.map((hit) => ({ ...hit, href: searchHref(hit) })),
    };
  }
  if (json) {
    sendJson(res, 200, payload);
    return;
  }
  sendHtml(res, 200, searchPageHtml(payload));
}

function sendHtml(res, status, html, extra) {
  send(res, status, html, 'text/html; charset=utf-8', extra);
}

function sendEmbedHtml(res, html, canonicalPath, book) {
  sendHtml(res, 200, withEmbedGuards(html, canonicalPath, book), {
    'X-Robots-Tag': 'noindex',
  });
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

function catalogEntry(book) {
  const file = path.join(bookDir(book), 'meta.json');
  let meta;
  try {
    meta = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Cannot read ${file}: ${error.message}`);
  }
  if (typeof meta?.title !== 'string' || !meta.title.trim()) {
    return { book, title: book, details: [] };
  }

  const text = (value) => typeof value === 'string' ? value.trim() : '';
  const volume = Number.isInteger(meta.volume) ? `, Volume ${meta.volume}` : '';
  const copyright = [Number.isInteger(meta.copyrightYear) && meta.copyrightYear, text(meta.copyrightHolder)]
    .filter(Boolean).join(' ');
  let printing = text(meta.firstPrinting);
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(printing)) {
    printing = new Date(`${printing}-01`).toLocaleDateString('en-US', {
      month: 'long', year: 'numeric', timeZone: 'UTC',
    });
  }
  const details = [
    text(meta.author),
    text(meta.publisher),
    printing && `First printing: ${printing}`,
    text(meta.isbn) && `ISBN ${meta.isbn.trim()}`,
    copyright && `© ${copyright}`,
  ].filter(Boolean);
  return { book, title: meta.title.trim() + volume, details };
}

function catalogHtml(books) {
  const catalog = [...books.keys()].map(catalogEntry)
    .sort((a, b) => a.title.localeCompare(b.title, 'en', { numeric: true }));
  const items = catalog.map(({ book, title, details }) => {
    const entries = books.get(book);
    const firstPage = entries[0].page;
    const chapterKeys = [...groupPagesByChapter(mystDirFor(book), entries).keys()];
    const firstChapter = chapterKeys.find((key) => /^\d+$/.test(key)) ?? chapterKeys[0];
    const chapterLink = firstChapter
      ? `<a href="${escapeHtml(chapterHref(book, firstChapter))}">Read by chapter</a>`
      : '';
    return `<li>
      <span class="catalog-book">${escapeHtml(title)}</span>
      ${details.length ? `<div class="catalog-meta">${details.map((detail) => `<span>${escapeHtml(detail)}</span>`).join('')}</div>` : ''}
      <span class="catalog-modes">
        <a href="${escapeHtml(pageHref(book, firstPage))}">Read by page</a>
        ${chapterLink}
      </span>
    </li>`;
  }).join('');
  const search = searchEnabled
    ? `${searchFormHtml()}${searchClientScript()}`
    : '';
  return documentShell({
    title: 'Books',
    body: `<main id="main" class="catalog">
  <h1>Books</h1>
  ${search}
  <ul>${items}</ul>
</main>`,
  });
}

function sendRedirect(res, location) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
  });
  res.end();
}

function sendCatalog(res) {
  const books = listBooks(contentRoot);
  if (books.size === 0) {
    sendText(res, 404, 'No pages found.');
    return;
  }
  sendHtml(res, 200, catalogHtml(books));
}

function readerPathFromQuery(url) {
  const books = listBooks(contentRoot);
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

function sendNavigator(book, page, req, url, res) {
  const canonical = pageHref(book, page);
  if (isEmbedRequest(req, url)) {
    sendRenderedPage(book, page, res, canonical);
    return;
  }
  if (url.searchParams.has('embed')) {
    sendRedirect(res, canonical);
    return;
  }
  const books = listBooks(contentRoot);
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
  const dir = mystDirFor(book);
  const fileFor = (number) => path.join(dir, entries.find((entry) => entry.page === number).name);
  const file = fileFor(page);
  const meta = headingOf(file);
  const prevMeta = prev === null ? null : headingOf(fileFor(prev));
  const nextMeta = next === null ? null : headingOf(fileFor(next));
  const scanFile = `${book}-p${page}.png`;
  const scan = existsSync(path.join(assetsDirFor(book), scanFile))
    ? `/reader/${encodeURIComponent(book)}/assets/${encodeURIComponent(scanFile)}`
    : '';
  const toc = tocFor(book, entries);
  const heading = pageHeading(toc, page, meta, book);
  let content;
  try {
    content = inlineFigures(pageBody(renderPage(file)), book);
  } catch (error) {
    console.error(`render ${path.basename(file)}: ${error.message}`);
    sendHtml(res, 500, renderErrorPage(file, error));
    return;
  }
  sendHtml(res, 200, navigatorHtml({
    book, page, meta, prev, next, prevMeta, nextMeta, scan, toc, content,
    heading,
  }));
}

function pageIndex(book, entries) {
  const chapterOfPage = new Map();
  for (const group of groupPagesByChapter(mystDirFor(book), entries).values()) {
    for (const page of group.pages) {
      chapterOfPage.set(page.page, group.chapter);
    }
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

function sendChapterNavigator(book, chapter, req, url, res) {
  const canonical = chapterHref(book, chapter);
  if (isEmbedRequest(req, url)) {
    sendRenderedChapter(book, chapter, res, canonical);
    return;
  }
  if (url.searchParams.has('embed')) {
    sendRedirect(res, canonical);
    return;
  }
  const books = listBooks(contentRoot);
  if (books.size === 0) {
    sendText(res, 404, 'No pages found.');
    return;
  }
  if (!books.has(book)) {
    sendText(res, 404, 'Unknown book.');
    return;
  }
  const entries = books.get(book);
  const dir = mystDirFor(book);
  const groups = groupPagesByChapter(dir, entries);
  const group = groups.get(String(chapter));
  if (!group) {
    sendText(res, 404, 'Unknown chapter.');
    return;
  }
  const chapterOfPage = pageIndex(book, entries);
  const order = chapterOrder(chapterOfPage);
  const index = order.indexOf(String(chapter));
  const prev = index > 0 ? order[index - 1] : null;
  const next = index < order.length - 1 ? order[index + 1] : null;
  const toc = tocFor(book, entries);
  const tocChapter = toc.find((node) => chapterOfPage.get(Number(node.page)) === String(chapter));
  const heading = tocChapter?.title
    || headingOf(path.join(dir, group.pages[0].name)).title
    || chapterHeadingLabel(chapter);
  const label = String(tocChapter?.label ?? '').trim() || chapterHeadingLabel(chapter);
  const firstPage = group.pages[0].page;
  let chapterContent;
  try {
    chapterContent = cachedChapter(book, chapter, entries);
  } catch (error) {
    console.error(`render ${book} chapter ${chapter}: ${error.message}`);
    sendHtml(res, 500, renderErrorPage(path.join(dir, `${book}-c${chapter}`), error));
    return;
  }
  if (chapterContent === null) {
    sendText(res, 404, 'Unknown chapter.');
    return;
  }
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
    content: chapterContent.body,
    chapterView: true,
    documentTitle: `${label} · ${heading}`,
    heading,
    kickerHtml: `<span class="folio">${escapeHtml(label)}</span>`,
    prevHref: prev === null ? null : chapterHref(book, prev),
    prevLabel: prev === null ? '' : `← ${chapterHeadingLabel(prev)}`,
    nextHref: next === null ? null : chapterHref(book, next),
    nextLabel: next === null ? '' : `${chapterHeadingLabel(next)} →`,
    hashSync: true,
  }));
}

function chapterSignature(book, entries) {
  const dir = mystDirFor(book);
  return entries.map((entry) => {
    const stat = statSync(path.join(dir, entry.name));
    return `${entry.name}:${stat.mtimeMs}:${stat.size}`;
  }).join('|');
}

function cachedChapter(book, chapter, entries) {
  const signature = chapterSignature(book, entries);
  const key = String(chapter);
  const cached = chapterCache.get(book);
  if (cached?.signature === signature && cached.chapters.has(key)) {
    return cached.chapters.get(key);
  }
  const toc = tocFor(book, entries);
  const result = renderChapter(mystDirFor(book), book, key, entries, tocHeadingIdsByPage(toc));
  if (result === null) return null;
  const record = { title: result.title, body: inlineFigures(result.body, book) };
  const chapters = cached?.signature === signature ? cached.chapters : new Map();
  chapters.set(key, record);
  chapterCache.set(book, { signature, chapters });
  return record;
}

function sendRenderedChapter(book, chapter, res, canonicalPath = chapterHref(book, chapter)) {
  const entries = listBooks(contentRoot).get(book);
  if (!entries) {
    sendText(res, 404, 'Unknown page.');
    return;
  }
  let record;
  try {
    record = cachedChapter(book, chapter, entries);
  } catch (error) {
    console.error(`render ${book} chapter ${chapter}: ${error.message}`);
    sendHtml(res, 500, renderErrorPage(path.join(mystDirFor(book), `${book}-c${chapter}`), error));
    return;
  }
  if (record === null) {
    sendText(res, 404, 'Unknown chapter.');
    return;
  }
  sendEmbedHtml(res, chapterDocument(record.title, record.body), canonicalPath, book);
}

function sendRenderedPage(book, page, res, canonicalPath = pageHref(book, page)) {
  const entries = listBooks(contentRoot).get(book);
  const entry = entries?.find((item) => item.page === page);
  if (!entry || entry.name !== path.basename(entry.name)) {
    sendText(res, 404, 'Unknown page.');
    return;
  }
  const file = path.join(mystDirFor(book), entry.name);
  try {
    sendEmbedHtml(res, pageHtml(renderPage(file)), canonicalPath, book);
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
  if (readerMatch && isSafeBook(readerMatch[1])) {
    sendNavigator(readerMatch[1], Number(readerMatch[2]), req, url, res);
    return;
  }
  const chapterReaderMatch = pathName.match(/^\/reader\/([^/]+)\/chapter\/([^/]+)$/);
  if (chapterReaderMatch && isSafeBook(chapterReaderMatch[1]) && isSafeChapter(chapterReaderMatch[2])) {
    sendChapterNavigator(chapterReaderMatch[1], chapterReaderMatch[2], req, url, res);
    return;
  }
  const pageMatch = pathName.match(/^\/reader\/html\/(.+)-p(\d+)\.html$/);
  if (pageMatch && isSafeBook(pageMatch[1])) {
    const canonical = pageHref(pageMatch[1], Number(pageMatch[2]));
    if (!isEmbedRequest(req, url)) {
      sendRedirect(res, canonical);
      return;
    }
    sendRenderedPage(pageMatch[1], Number(pageMatch[2]), res, canonical);
    return;
  }
  const chapterMatch = pathName.match(/^\/reader\/html\/(.+)-c(\d+)\.html$/);
  if (chapterMatch && isSafeBook(chapterMatch[1])) {
    const canonical = chapterHref(chapterMatch[1], chapterMatch[2]);
    if (!isEmbedRequest(req, url)) {
      sendRedirect(res, canonical);
      return;
    }
    sendRenderedChapter(chapterMatch[1], chapterMatch[2], res, canonical);
    return;
  }
  if (pathName.startsWith('/reader/styles/')) {
    sendStatic(res, path.join(readerRoot, 'styles'), pathName.slice('/reader/styles/'.length));
    return;
  }
  const figureMatch = pathName.match(/^\/reader\/([^/]+)\/figures\/(.+)$/);
  if (figureMatch && isSafeBook(figureMatch[1])) {
    sendStatic(res, figuresDirFor(figureMatch[1]), figureMatch[2]);
    return;
  }
  const assetMatch = pathName.match(/^\/reader\/([^/]+)\/assets\/(.+)$/);
  if (assetMatch && isSafeBook(assetMatch[1])) {
    sendStatic(res, assetsDirFor(assetMatch[1]), assetMatch[2]);
    return;
  }
  sendText(res, 404, 'Not found.');
}

const server = createServer((req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${host}`);
    let pathName;
    try {
      pathName = decodeURIComponent(url.pathname);
    } catch {
      sendText(res, 400, 'Bad request.');
      return;
    }
    if (pathName === '/reader/mcp') {
      if (!mcpHandle) {
        sendText(res, 404, 'MCP is not available.');
        return;
      }
      mcpHandle(req, res).catch((error) => {
        console.error(error);
        if (!res.headersSent) sendText(res, 500, 'MCP failed.');
      });
      return;
    }
    if (pathName === '/reader/search') {
      sendSearch(req, url, res).catch((error) => {
        console.error(error);
        if (!res.headersSent) sendText(res, 500, 'Search failed.');
      });
      return;
    }
    handle(req, res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendText(res, 500, 'Render failed.');
    else res.end();
  }
});

server.listen(port, host, () => {
  console.log(`viewer http://${host}:${port}/reader/`);
  console.log(`books ${contentRoot}`);
  if (searchEnabled) console.log(`search ${searchIndexPath}`);
  else console.log('search off');
  if (mcpHandle) console.log(`mcp http://${host}:${port}/reader/mcp`);
  else console.log('mcp off');
});
