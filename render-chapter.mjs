import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml, readFrontMatter, renderPage } from './render-sample.mjs';
import { bookMystDir, listBooks } from './toc.mjs';

const readerRoot = path.dirname(fileURLToPath(import.meta.url));
const booksDir = process.env.BOOKS_ROOT
  ? path.resolve(process.env.BOOKS_ROOT)
  : process.env.CONTENT_ROOT
    ? path.resolve(process.env.CONTENT_ROOT)
    : existsSync(path.resolve('books'))
      ? path.resolve('books')
      : path.resolve(readerRoot, '../books');

export function chapterNumber(folio) {
  return String(folio ?? '').match(/^(\d+)-/)?.[1] ?? '';
}

export function chapterFromBanner(source) {
  const banner = String(source ?? '').match(/^:class:\s*chapter-banner\s+(.+)$/im)?.[1]?.trim() ?? '';
  if (!banner) return '';
  const numbered = banner.match(/^Chapter\s+(\d+)\b/i);
  if (numbered) return numbered[1];
  const appendix = banner.match(/^Appendix\s+([A-Z])\b/i);
  if (appendix) return appendix[1].toUpperCase();
  return banner;
}

export function chapterHeadingLabel(chapter) {
  const key = String(chapter ?? '');
  if (/^\d+$/.test(key)) return `Chapter ${key}`;
  if (/^[A-Z]$/i.test(key)) return `Appendix ${key}`;
  return key;
}

function addChapterPage(groups, chapter, page) {
  if (!groups.has(chapter)) groups.set(chapter, { chapter, pages: [] });
  groups.get(chapter).pages.push(page);
}

export function groupPagesByChapter(dir, entries) {
  const groups = new Map();
  const pages = [];
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    const source = readFileSync(file, 'utf8');
    const { folio } = readFrontMatter(source);
    pages.push({
      ...entry,
      file,
      folio,
      fromFolio: chapterNumber(folio),
      fromBanner: chapterFromBanner(source),
    });
  }
  if (pages.some((page) => page.fromFolio)) {
    for (const page of pages) {
      if (!page.fromFolio) continue;
      addChapterPage(groups, page.fromFolio, page);
    }
  } else {
    let current = '';
    for (const page of pages) {
      if (page.fromBanner) current = page.fromBanner;
      if (!current) continue;
      addChapterPage(groups, current, page);
    }
  }
  for (const group of groups.values()) {
    group.pages.sort((left, right) => left.page - right.page);
  }
  return groups;
}

export function chapterBody(chapter) {
  return chapter.pages.map((page) => {
    const id = `p-${page.folio}`;
    const folio = page.folio ? `\n<p class="folio">${escapeHtml(page.folio)}</p>` : '';
    return `<section class="printed-page" id="${escapeHtml(id)}">\n${page.body}${folio}\n</section>`;
  }).join('\n');
}

export function chapterDocument(title, innerHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="../styles/toolbox.css">
</head>
<body class="chapter">
${innerHtml}
</body>
</html>
`;
}

export function chapterHtml(chapter) {
  const title = chapter.pages.find((page) => page.rawTitle)?.rawTitle || `Chapter ${chapter.chapter}`;
  return chapterDocument(title, chapterBody(chapter));
}

function loadChapter(dir, book, chapter, entries, headingIdsByPage) {
  const group = groupPagesByChapter(dir, entries).get(String(chapter));
  if (!group) return null;
  const pages = group.pages.map((entry) => (
    renderPage(entry.file, { headingIds: headingIdsByPage?.get(entry.page) ?? [] })
  ));
  return { book, chapter: group.chapter, pages };
}

export function renderChapter(dir, book, chapter, entries, headingIdsByPage) {
  const data = loadChapter(dir, book, chapter, entries, headingIdsByPage);
  if (!data) return null;
  const title = data.pages.find((page) => page.rawTitle)?.rawTitle || `Chapter ${data.chapter}`;
  return { title, body: chapterBody(data) };
}

export function renderChapterHtml(dir, book, chapter, entries, headingIdsByPage) {
  const result = renderChapter(dir, book, chapter, entries, headingIdsByPage);
  if (!result) return null;
  return chapterDocument(result.title, result.body);
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const filters = parseArgs(process.argv.slice(2));
  const books = listBooks(booksDir);
  const names = filters.book ? [filters.book] : [...books.keys()].sort((left, right) => left.localeCompare(right));
  let found = 0;
  for (const book of names) {
    const entries = books.get(book);
    if (!entries) continue;
    const groups = groupPagesByChapter(bookMystDir(booksDir, book), entries);
    const chapters = filters.chapter
      ? (groups.has(filters.chapter) ? [groups.get(filters.chapter)] : [])
      : [...groups.values()].sort((left, right) => Number(left.chapter) - Number(right.chapter));
    for (const chapter of chapters) {
      found += 1;
      console.log(`${book} chapter ${chapter.chapter} (${chapter.pages.length} pages)`);
    }
  }
  if (found === 0) {
    console.error(`No chapter matches ${describeFilters(filters)}.`);
    process.exit(1);
  }
}

function parseArgs(args) {
  if (args.length > 2) {
    console.error('usage: node render-chapter.mjs [book] [chapter]');
    console.error('       node render-chapter.mjs IIgs_Toolbox_1 2');
    process.exit(1);
  }
  let book = null;
  let chapter = null;
  for (const arg of args) {
    const named = arg.match(/^(.*)-c(\d+)$/);
    if (named) {
      book = named[1];
      chapter = named[2];
      continue;
    }
    if (/^c?\d+$/.test(arg)) {
      chapter = arg.replace(/^c/, '');
      continue;
    }
    book = arg;
  }
  return { book, chapter };
}

function describeFilters({ book, chapter }) {
  if (book && chapter) return `${book} chapter ${chapter}`;
  if (book) return book;
  if (chapter) return `chapter ${chapter}`;
  return 'the books directory';
}
