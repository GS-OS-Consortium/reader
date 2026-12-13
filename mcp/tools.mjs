import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { flattenPage, pageFromFilename } from '../index/flatten.mjs';
import {
  extractRoutineDetails,
  findRoutineInBooks,
  hasUnclosedRoutine,
  resolveContinuationPages,
} from './routines.mjs';

export { hasUnclosedRoutine };

export function isSafeBook(book) {
  const name = String(book ?? '');
  return Boolean(name) && !name.includes('/') && !name.includes('\\') && !name.includes('..') && name !== '.';
}

export function pageHref(book, page) {
  return `/reader/${encodeURIComponent(book)}/page/${page}`;
}

export const TOOL_DESCRIPTIONS = {
  search: [
    'Search Apple II / IIgs manuals by keyword and (when available) vectors.',
    'Prefer the printed call name (PaintOval, $0D09) when you know it.',
    'If the first query is a paraphrase, try a second with the manual\'s terms.',
    'collections is an optional list of book slugs (IIgs_Toolbox_1, IIgs_Toolbox_2); omit it to search every book.',
    'Set diagnostics: true to include separate keyword_rank, vector_rank, bm25, vector_distance, keyword_hits, and vector_hits.',
  ].join(' '),
  read_pages: [
    'Return the MyST source of one or more pages in a book.',
    'pages is a page number or an array of page numbers.',
    'When a tool-call definition continues onto following pages, those continuation pages are included and marked continued.',
  ].join(' '),
  read_routine: [
    'Return an entire Toolbox routine definition by name (e.g. NewControl, DragRect) or call number (e.g. $0910), across all pages it spans.',
    'Includes its full MyST text, extracted errors, examples, and associated figures (with figure images attached unless include_figures is false).',
  ].join(' '),
  page_image: [
    'Return the scanned page image.',
    'Use when the MyST points at a figure, a bit diagram, or a table that the text does not carry.',
  ].join(' '),
};

export function createManualTools({ booksRoot, searchDb, searchApi } = {}) {
  const root = String(booksRoot ?? '');

  return {
    async search({ query, collections, limit, diagnostics = false } = {}) {
      if (!searchDb || !searchApi?.search) {
        throw new Error('Search is not available.');
      }
      const q = String(query ?? '').trim();
      if (!q) throw new Error('query is required');
      const hybrid = Boolean(searchApi.vecTableExists?.(searchDb))
        && await searchApi.ollamaAvailable?.() === true;
      const options = {
        query: q,
        collections,
        limit,
        embed: hybrid ? undefined : false,
      };
      if (diagnostics && searchApi.searchDetailed) {
        const detailed = await searchApi.searchDetailed(searchDb, options);
        return {
          query: q,
          mode: detailed.mode,
          hits: detailed.hits.map((hit) => ({ ...hit, href: pageHref(hit.book, hit.page) })),
          keyword_hits: detailed.keyword_hits.map((hit) => ({ ...hit, href: pageHref(hit.book, hit.page) })),
          vector_hits: detailed.vector_hits
            ? detailed.vector_hits.map((hit) => ({ ...hit, href: pageHref(hit.book, hit.page) }))
            : null,
        };
      }
      const hits = await searchApi.search(searchDb, options);
      return {
        query: q,
        mode: hybrid ? 'hybrid' : 'fts',
        hits: hits.map((hit) => ({ ...hit, href: pageHref(hit.book, hit.page) })),
      };
    },

    async read_pages({ book, pages } = {}) {
      if (!isSafeBook(book)) throw new Error('Unknown book.');
      const requested = normalizePages(pages);
      if (!requested.length) throw new Error('pages is required');
      const catalog = listBookPages(root, book);
      if (!catalog.length) throw new Error('Unknown book.');
      const numbers = [...requested];
      const last = numbers[numbers.length - 1];
      const readPage = (page) => readMyst(root, book, page);
      for (const next of resolveContinuationPages(readPage, catalog, last)) {
        if (!numbers.includes(next)) numbers.push(next);
      }
      return {
        book,
        pages: numbers.map((page) => {
          const myst = readMyst(root, book, page);
          if (myst == null) throw new Error(`Unknown page: ${book} ${page}`);
          const filename = path.basename(mystPath(root, book, page));
          const meta = flattenPage(myst, { book, filename });
          return {
            page,
            folio: meta.folio ?? '',
            heading: meta.heading ?? '',
            myst,
            continued: !requested.includes(page),
          };
        }),
      };
    },

    async read_routine({ routine, book, include_figures = true } = {}) {
      if (book !== undefined && book !== null && String(book).trim() !== '') {
        if (!isSafeBook(book)) throw new Error('Unknown book.');
      }
      const bookSlug = book ? String(book).trim() : undefined;
      const found = findRoutineInBooks(root, { routine, book: bookSlug });
      const details = extractRoutineDetails(found.pages, found.book);
      const myst = found.pages.length === 1
        ? found.pages[0].myst
        : found.pages.map((item, idx) => (
            idx === 0
              ? item.myst
              : `<!-- page ${item.page}${item.folio ? ` (folio ${item.folio})` : ''} -->\n\n${item.myst}`
          )).join('\n\n');

      const images = [];
      if (include_figures) {
        for (const fig of details.figures) {
          const full = safeFigureFile(root, found.book, fig.path);
          if (!full) continue;
          const mimeType = figureMimeType(full);
          if (!mimeType) continue;
          images.push({
            path: fig.path,
            mimeType,
            data: readFileSync(full).toString('base64'),
          });
        }
      }

      return {
        book: found.book,
        header: found.header,
        call_number: found.callNumber,
        name: found.name,
        pages: found.pages.map((item) => ({
          page: item.page,
          folio: item.folio,
          href: pageHref(found.book, item.page),
        })),
        myst,
        errors: details.errors,
        examples: details.examples,
        figures: details.figures,
        images,
      };
    },

    async page_image({ book, page } = {}) {
      if (!isSafeBook(book)) throw new Error('Unknown book.');
      const n = Number(page);
      if (!Number.isInteger(n) || n < 1) throw new Error('page is required');
      const file = path.join(root, book, 'assets', `${book}-p${n}.png`);
      if (!existsSync(file)) throw new Error(`No page image for ${book} ${n}`);
      return {
        book,
        page: n,
        mimeType: 'image/png',
        data: readFileSync(file).toString('base64'),
      };
    },
  };
}

function normalizePages(pages) {
  const list = Array.isArray(pages) ? pages : pages == null ? [] : [pages];
  return list.map((value) => Number(value)).filter((n) => Number.isInteger(n) && n > 0);
}

function listBookPages(booksRoot, book) {
  const dir = path.join(booksRoot, book, 'myst');
  if (!existsSync(dir)) return [];
  const pages = [];
  for (const name of readdirSync(dir)) {
    const page = pageFromFilename(book, name);
    if (page != null) pages.push(page);
  }
  pages.sort((left, right) => left - right);
  return pages;
}

function mystPath(booksRoot, book, page) {
  const dir = path.join(booksRoot, book, 'myst');
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (pageFromFilename(book, name) === page) return path.join(dir, name);
  }
  return null;
}

function readMyst(booksRoot, book, page) {
  const file = mystPath(booksRoot, book, page);
  if (!file) return null;
  return readFileSync(file, 'utf8');
}

function safeFigureFile(booksRoot, book, relPath) {
  const base = path.resolve(booksRoot, book);
  const full = path.resolve(base, String(relPath ?? ''));
  if (!full.startsWith(`${base}${path.sep}`)) return null;
  return existsSync(full) ? full : null;
}

function figureMimeType(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case '.png': return 'image/png';
    case '.jpg':
    case '.jpeg': return 'image/jpeg';
    case '.gif': return 'image/gif';
    case '.webp': return 'image/webp';
    default: return null;
  }
}
