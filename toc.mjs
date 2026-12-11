import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { mystParse } from 'myst-parser';
import { mystToHtml } from 'myst-to-html';
import toolbox from './plugins/toolbox.mjs';

const levels = { 1: 'chapter', 2: 'section', 3: 'subsection', 4: 'section3' };

export function bookMystDir(booksDir, book) {
  return path.join(booksDir, book, 'myst');
}

function pageNumberFromName(book, name) {
  const match = name.match(/^(?:(.*)-)?p(\d+)\.myst$/);
  if (!match) return null;
  if (match[1] && match[1] !== book) return null;
  return Number(match[2]);
}

/** @returns {Map<string, {name: string, page: number}[]>} */
export function listBooks(booksDir) {
  const books = new Map();
  let entries;
  try {
    entries = readdirSync(booksDir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return books;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const book = entry.name;
    let names;
    try {
      names = readdirSync(bookMystDir(booksDir, book));
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      throw error;
    }
    const pages = [];
    for (const name of names) {
      const page = pageNumberFromName(book, name);
      if (page === null) continue;
      pages.push({ name, page });
    }
    if (pages.length === 0) continue;
    pages.sort((left, right) => left.page - right.page);
    books.set(book, pages);
  }
  return books;
}

export function buildToc(booksDir, onError) {
  const books = listBooks(booksDir);
  const toc = {};
  for (const book of [...books.keys()].sort((left, right) => left.localeCompare(right))) {
    toc[book] = outlineBook(bookMystDir(booksDir, book), books.get(book), onError);
  }
  return toc;
}

export function outlineBook(mystDir, pages, onError) {
  const chapters = [];
  let chapter = null;
  let section = null;
  let subsection = null;

  for (const { name, page } of pages) {
    try {
      const source = readFileSync(path.join(mystDir, name), 'utf8');
      const body = source.replace(/^---\n[\s\S]*?\n---\n?/, '');
      const tree = mystParse(body, {
        directives: toolbox.directives,
        roles: toolbox.roles,
        extensions: { frontmatter: false },
      });
      let label = '';
      for (const node of tree.children ?? []) {
        const banner = chapterBanner(node);
        if (banner) {
          label = banner;
          continue;
        }
        const routine = routineHeading(node);
        if (routine) {
          addEntry({ level: 'routine', ...headingParts(routine), page, children: [] });
          continue;
        }
        const level = levels[node.type === 'heading' ? node.depth : 0];
        if (!level) continue;
        const entry = { level, ...headingParts(node), page, children: [] };
        if (level === 'chapter' && label) entry.label = label;
        if (level === 'chapter') label = '';
        addEntry(entry);
      }
    } catch (error) {
      if (typeof onError !== 'function') throw error;
      onError(name, error);
    }
  }
  assignHeadingIds(chapters);
  return chapters;

  function addEntry(entry) {
    if (entry.level === 'chapter') {
      chapter = entry;
      section = null;
      subsection = null;
      chapters.push(chapter);
      return;
    }
    if (!chapter) {
      chapter = { level: 'chapter', title: '', html: '', page: entry.page, children: [] };
      chapters.push(chapter);
    }
    if (entry.level === 'section') {
      section = entry;
      subsection = null;
      chapter.children.push(section);
      return;
    }
    if (entry.level === 'subsection') {
      if (!section) {
        section = { level: 'section', title: '', html: '', page: entry.page, children: [] };
        chapter.children.push(section);
      }
      subsection = entry;
      section.children.push(subsection);
      return;
    }
    if (entry.level === 'section3') {
      (subsection || section || chapter).children.push(entry);
      return;
    }
    (section || chapter).children.push(entry);
  }
}

export function stampTocIds(tree, ids) {
  let index = 0;
  for (const node of tree.children ?? []) {
    const heading = tocHeadingNode(node);
    if (!heading) continue;
    const { title } = headingParts(heading);
    if (title === '') continue;
    const id = ids[index];
    index += 1;
    if (!id) continue;
    heading.data ??= {};
    heading.data.hProperties = { ...heading.data.hProperties, id };
  }
}

export function tocHeadingIdsByPage(toc) {
  const map = new Map();
  const walk = (node) => {
    if (node.id) {
      const page = Number(node.page);
      if (!map.has(page)) map.set(page, []);
      map.get(page).push(node.id);
    }
    for (const child of node.children ?? []) walk(child);
  };
  for (const node of toc) walk(node);
  return map;
}

function tocHeadingNode(node) {
  const routine = routineHeading(node);
  if (routine) return routine;
  if (node.type === 'div' && hasClass(node, 'routine')) {
    return (node.children ?? []).find((child) => child.type === 'heading') ?? null;
  }
  if (node.type === 'heading' && levels[node.depth]) return node;
  return null;
}

function assignHeadingIds(chapters) {
  for (const chapter of chapters) {
    const used = new Map();
    assignNodeId(chapter, used);
  }
}

function assignNodeId(node, used) {
  const title = String(node.title ?? '').trim();
  if (title !== '') {
    const base = node.level === 'routine' ? routineSlug(node) : slugify(title);
    const count = (used.get(base) ?? 0) + 1;
    used.set(base, count);
    node.id = count === 1 ? base : `${base}-${count}`;
  }
  for (const child of node.children ?? []) assignNodeId(child, used);
}

function routineSlug(node) {
  const fromHtml = String(node.html ?? '').match(/class="routine-name"[^>]*>([^<]*)/)?.[1];
  const name = (fromHtml ?? String(node.title ?? '').replace(/^\$[0-9A-Fa-f]+/, '')).trim();
  return slugify(name);
}

function slugify(text) {
  const slug = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'section';
}

function routineHeading(node) {
  if (node.type !== 'mystDirective' || node.name !== 'routine') return null;
  const block = (node.children ?? []).find((child) => child.type === 'div' && hasClass(child, 'routine'));
  return (block?.children ?? []).find((child) => child.type === 'heading') ?? null;
}

function headingParts(node) {
  const html = mystToHtml({ type: 'root', children: [node] }).trim();
  const inner = html.replace(/^<h[1-6][^>]*>/i, '').replace(/<\/h[1-6]>$/i, '').trim();
  const title = decodeEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  return { title, html: inner };
}

function decodeEntities(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function chapterBanner(node) {
  if (node.type === 'div' && hasClass(node, 'chapter-banner')) {
    return plainText(node).replace(/\s+/g, ' ').trim();
  }
  if (node.type !== 'mystDirective') return '';
  for (const child of node.children ?? []) {
    const label = chapterBanner(child);
    if (label) return label;
  }
  return '';
}

function hasClass(node, name) {
  return String(node.class ?? '').split(/\s+/).includes(name);
}

function plainText(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.value === 'string') return node.value;
  return (node.children ?? []).map(plainText).join('');
}
