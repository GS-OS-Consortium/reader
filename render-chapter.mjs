import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml, readFrontMatter, renderPage } from './render-sample.mjs';
import { listBooks } from './toc.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, '..');
const mystDir = path.join(root, 'myst');

export function chapterNumber(folio) {
  return String(folio ?? '').match(/^(\d+)-/)?.[1] ?? '';
}

export function groupPagesByChapter(dir, entries) {
  const groups = new Map();
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    const { folio } = readFrontMatter(readFileSync(file, 'utf8'));
    const chapter = chapterNumber(folio);
    if (!chapter) continue;
    if (!groups.has(chapter)) groups.set(chapter, { chapter, pages: [] });
    groups.get(chapter).pages.push({ ...entry, file, folio });
  }
  for (const group of groups.values()) {
    group.pages.sort((left, right) => left.page - right.page);
  }
  return groups;
}

export function chapterHtml(chapter) {
  const title = chapter.pages.find((page) => page.rawTitle)?.rawTitle || `Chapter ${chapter.chapter}`;
  const sections = chapter.pages.map((page) => {
    const id = `p-${page.folio}`;
    const folio = page.folio ? `\n<p class="folio">${escapeHtml(page.folio)}</p>` : '';
    return `<section class="printed-page" id="${escapeHtml(id)}">\n${page.body}${folio}\n</section>`;
  });
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="../styles/toolbox.css">
</head>
<body class="chapter">
${sections.join('\n')}
</body>
</html>
`;
}

export function renderChapterHtml(dir, book, chapter, entries, headingIdsByPage) {
  const group = groupPagesByChapter(dir, entries).get(String(chapter));
  if (!group) return null;
  const pages = group.pages.map((entry) => (
    renderPage(entry.file, { headingIds: headingIdsByPage?.get(entry.page) ?? [] })
  ));
  return chapterHtml({ book, chapter: group.chapter, pages });
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const filters = parseArgs(process.argv.slice(2));
  const books = listBooks(mystDir);
  const names = filters.book ? [filters.book] : [...books.keys()].sort((left, right) => left.localeCompare(right));
  let found = 0;
  for (const book of names) {
    const entries = books.get(book);
    if (!entries) continue;
    const groups = groupPagesByChapter(mystDir, entries);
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
    console.error('usage: node scripts/render-chapter.mjs [book] [chapter]');
    console.error('       node scripts/render-chapter.mjs IIgs_Toolbox_1 2');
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
  return 'the myst directory';
}
