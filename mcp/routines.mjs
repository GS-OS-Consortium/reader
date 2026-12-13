import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { flattenInline, isEmptyPage, pageFromFilename, splitFrontMatter } from '../index/flatten.mjs';

const MAX_CONTINUATION_PAGES = 10;

export function parseRoutineHeader(raw) {
  const header = flattenInline(String(raw ?? '')).trim();
  const match = header.match(/^(\$[^\s]+)\s+(.+)$/);
  if (match) {
    return {
      header,
      callNumber: match[1],
      name: match[2].trim(),
    };
  }
  return {
    header,
    callNumber: '',
    name: header,
  };
}

export function extractRoutineBlocks(source) {
  const { body } = splitFrontMatter(source);
  const lines = body.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const open = lines[i].match(/^(:{3,})\{routine\}(?:\s+(.*))?$/);
    if (!open) {
      i += 1;
      continue;
    }
    const fenceLen = open[1].length;
    const rawHeader = (open[2] ?? '').trim();
    let depth = 1;
    let end = lines.length;
    let closed = false;

    for (let j = i + 1; j < lines.length; j += 1) {
      const marker = lines[j].match(/^(:{3,})(.*)$/);
      if (!marker || marker[1].length < fenceLen) continue;
      const tail = marker[2].trim();
      if (tail === '') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          closed = true;
          break;
        }
      } else if (/^\{/.test(tail)) {
        depth += 1;
      }
    }

    const innerLines = lines.slice(i + 1, end);
    const continued = hasContinuedOption(innerLines);
    const sliceEnd = closed ? end + 1 : lines.length;
    blocks.push({
      ...parseRoutineHeader(rawHeader),
      continued,
      closed,
      startLine: i,
      endLine: sliceEnd,
      myst: lines.slice(i, sliceEnd).join('\n').trim(),
    });
    i = sliceEnd;
  }

  return blocks;
}

function hasContinuedOption(innerLines) {
  for (const line of innerLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^:continued:(?:\s*(?:true)?)?$/i.test(trimmed)) return true;
    if (!/^:[A-Za-z][\w-]*:/.test(trimmed)) break;
  }
  return false;
}

export function hasUnclosedRoutine(source) {
  return extractRoutineBlocks(source).some((block) => !block.closed);
}

export function isRoutineContinuationPage(nextSource, routineInfo = null) {
  const { body } = splitFrontMatter(nextSource);
  const trimmed = body.trim();
  if (!trimmed) return false;
  if (isEmptyPage({ body: trimmed })) return false;
  if (/:class:\s*chapter-banner/.test(trimmed)) return false;
  if (/^#\s+/m.test(trimmed)) return false;
  if (/^#{2,3}\s+.*\bsummary\b/im.test(trimmed)) return false;

  const blocks = extractRoutineBlocks(nextSource);
  if (blocks.length > 0) {
    const first = blocks[0];
    if (!first.continued) return false;
    if (routineInfo?.name && first.name) {
      return normalizeKey(first.name) === normalizeKey(routineInfo.name);
    }
    return true;
  }

  const firstLine = trimmed.split('\n')[0].trim();
  const h2 = firstLine.match(/^##\s+(.+)$/);
  if (h2) {
    const heading = flattenInline(h2[1]);
    if (routineInfo?.name && heading.toLowerCase().includes(routineInfo.name.toLowerCase())) {
      return true;
    }
    if (/^(?:more about\b|.*example\b|parameters\b|errors\b|c\b|stack\b)/i.test(heading)) {
      return true;
    }
    return false;
  }

  return true;
}

export function resolveContinuationPages(readPage, catalog, startPage, { maxExtra = MAX_CONTINUATION_PAGES } = {}) {
  const startIdx = catalog.indexOf(startPage);
  if (startIdx < 0) return [];

  const startSource = readPage(startPage);
  if (!startSource) return [];

  const startBlocks = extractRoutineBlocks(startSource);
  let routineInfo = startBlocks.length > 0 ? startBlocks[startBlocks.length - 1] : null;

  if (!routineInfo) {
    routineInfo = findOwningRoutine(readPage, catalog, startIdx, maxExtra);
    if (!routineInfo) return [];
  }

  const extra = [];
  for (let i = startIdx + 1; i < catalog.length && extra.length < maxExtra; i += 1) {
    const nextPage = catalog[i];
    const nextSource = readPage(nextPage);
    if (!nextSource) break;
    if (!isRoutineContinuationPage(nextSource, routineInfo)) break;
    extra.push(nextPage);
    const nextBlocks = extractRoutineBlocks(nextSource);
    if (nextBlocks.length > 1) break;
  }
  return extra;
}

function findOwningRoutine(readPage, catalog, pageIdx, maxBack) {
  for (let i = pageIdx - 1; i >= 0 && pageIdx - i <= maxBack; i -= 1) {
    const src = readPage(catalog[i]);
    if (!src) return null;
    const blocks = extractRoutineBlocks(src);
    if (blocks.length > 0) {
      const candidate = blocks[blocks.length - 1];
      for (let j = i + 1; j <= pageIdx; j += 1) {
        const stepSrc = readPage(catalog[j]);
        if (!stepSrc || !isRoutineContinuationPage(stepSrc, candidate)) {
          return null;
        }
      }
      return candidate;
    }
    const { body } = splitFrontMatter(src);
    const trimmed = body.trim();
    if (!trimmed || /:class:\s*chapter-banner/.test(trimmed) || /^#\s+/m.test(trimmed) || /^#{2,3}\s+.*\bsummary\b/im.test(trimmed)) {
      return null;
    }
  }
  return null;
}

export function sliceRoutineOnStartPage(source, blockIndex) {
  const { body } = splitFrontMatter(source);
  const lines = body.split('\n');
  const blocks = extractRoutineBlocks(source);
  const block = blocks[blockIndex];
  if (!block) return '';
  const next = blocks[blockIndex + 1];
  const endLine = next ? next.startLine : lines.length;
  return lines.slice(block.startLine, endLine).join('\n').trim();
}

export function sliceRoutineOnContinuationPage(source) {
  const { body } = splitFrontMatter(source);
  const lines = body.split('\n');
  const blocks = extractRoutineBlocks(source);
  if (blocks.length > 1 && blocks[0].continued) {
    return lines.slice(0, blocks[1].startLine).join('\n').trim();
  }
  return body.trim();
}

export function extractDirectiveBlocks(myst, directiveName) {
  const lines = String(myst ?? '').split('\n');
  const results = [];
  const pattern = new RegExp(`^(:{3,})\\{${directiveName}\\}(?:\\s+(.*))?$`);
  let i = 0;

  while (i < lines.length) {
    const open = lines[i].match(pattern);
    if (!open) {
      i += 1;
      continue;
    }
    const fenceLen = open[1].length;
    const arg = (open[2] ?? '').trim();
    let depth = 1;
    let end = lines.length;

    for (let j = i + 1; j < lines.length; j += 1) {
      const marker = lines[j].match(/^(:{3,})(.*)$/);
      if (!marker || marker[1].length < fenceLen) continue;
      const tail = marker[2].trim();
      if (tail === '') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      } else if (/^\{/.test(tail)) {
        depth += 1;
      }
    }

    const innerLines = lines.slice(i + 1, end);
    const options = {};
    let k = 0;
    while (k < innerLines.length) {
      const line = innerLines[k];
      if (!line.trim()) {
        k += 1;
        continue;
      }
      const opt = line.match(/^:([A-Za-z][\w-]*):\s*(.*)$/);
      if (!opt) break;
      options[opt[1]] = opt[2].trim();
      k += 1;
    }
    results.push({
      arg,
      options,
      body: innerLines.slice(k).join('\n').trim(),
    });
    i = end + 1;
  }

  return results;
}

export function extractRoutineDetails(pages, book) {
  const errors = [];
  const figures = [];
  const examples = [];

  for (const item of pages) {
    for (const block of extractDirectiveBlocks(item.myst, 'errors')) {
      if (block.body) errors.push(block.body);
    }

    for (const block of extractDirectiveBlocks(item.myst, 'figure')) {
      const figPath = block.arg;
      if (!figPath) continue;
      figures.push({
        path: figPath,
        label: block.options.label ?? '',
        caption: flattenInline(block.body),
        page: item.page,
        folio: item.folio,
        href: `/reader/${encodeURIComponent(book)}/${figPath.split('/').map(encodeURIComponent).join('/')}`,
      });
    }

    const pageExamples = extractExamples(item.myst, item.page, item.folio);
    examples.push(...pageExamples);
  }

  return { errors, examples, figures };
}

function extractExamples(myst, page, folio) {
  const lines = String(myst ?? '').split('\n');
  const results = [];
  let inExampleSection = false;
  let sectionHeading = '';
  let sectionLevel = 0;
  let sectionLines = [];

  const flushSection = () => {
    if (!inExampleSection) return;
    const text = sectionLines.join('\n').trim();
    if (text) {
      results.push({ heading: sectionHeading, page, folio, myst: text });
    }
    inExampleSection = false;
    sectionHeading = '';
    sectionLevel = 0;
    sectionLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = line.match(/^(#{2,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const text = flattenInline(heading[2]);
      if (inExampleSection && level <= sectionLevel) {
        flushSection();
      }
      if (/\bexample(?:s)?\b/i.test(text)) {
        flushSection();
        inExampleSection = true;
        sectionHeading = text;
        sectionLevel = level;
        sectionLines = [line];
        continue;
      }
    }
    if (inExampleSection) {
      sectionLines.push(line);
    }
  }
  flushSection();

  if (results.length === 0) {
    // Capture standalone fenced code blocks (not inside :::{c} and not c prototypes)
    const stripped = stripDirective(myst, 'c');
    const fences = [...stripped.matchAll(/^```([^\n]*)\n([\s\S]*?)^```/gm)];
    for (const match of fences) {
      const lang = (match[1] ?? '').trim().toLowerCase();
      if (lang === 'c' && /^\s*extern\s+pascal\b/i.test(match[2])) continue;
      results.push({
        heading: lang ? `${lang} example` : 'example',
        page,
        folio,
        myst: match[0].trim(),
      });
    }
  }

  return results;
}

function stripDirective(myst, directiveName) {
  const lines = String(myst ?? '').split('\n');
  const out = [];
  const pattern = new RegExp(`^(:{3,})\\{${directiveName}\\}`);
  let i = 0;
  while (i < lines.length) {
    const open = lines[i].match(pattern);
    if (!open) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    const fenceLen = open[1].length;
    let depth = 1;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const marker = lines[j].match(/^(:{3,})(.*)$/);
      if (!marker || marker[1].length < fenceLen) continue;
      const tail = marker[2].trim();
      if (tail === '') {
        depth -= 1;
        if (depth === 0) {
          end = j;
          break;
        }
      } else if (/^\{/.test(tail)) {
        depth += 1;
      }
    }
    i = end + 1;
  }
  return out.join('\n');
}

function normalizeKey(value) {
  return String(value ?? '')
    .replace(/\{[A-Za-z][\w-]*\}`([^`]*)`/g, '$1')
    .replace(/[`$]/g, '')
    .trim()
    .toLowerCase();
}

export function listBooksWithMyst(booksRoot) {
  if (!booksRoot || !existsSync(booksRoot)) return [];
  const books = [];
  for (const entry of readdirSync(booksRoot, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (existsSync(path.join(booksRoot, entry.name, 'myst'))) {
      books.push(entry.name);
    }
  }
  books.sort((left, right) => left.localeCompare(right));
  return books;
}

export function findRoutineInBooks(booksRoot, { routine, book } = {}) {
  const rawQuery = String(routine ?? '').trim();
  if (!rawQuery) throw new Error('routine is required');
  const queryKey = normalizeKey(rawQuery);
  const queryFull = rawQuery.replace(/[`]/g, '').trim().toLowerCase();

  const books = book ? [book] : listBooksWithMyst(booksRoot);
  const suggestions = [];

  for (const slug of books) {
    const dir = path.join(booksRoot, slug, 'myst');
    if (!existsSync(dir)) continue;

    const files = new Map();
    const catalog = [];
    for (const name of readdirSync(dir)) {
      const page = pageFromFilename(slug, name);
      if (page == null) continue;
      files.set(page, path.join(dir, name));
      catalog.push(page);
    }
    catalog.sort((left, right) => left - right);

    const readPage = (page) => {
      const file = files.get(page);
      return file ? readFileSync(file, 'utf8') : null;
    };

    for (const page of catalog) {
      const src = readPage(page);
      if (!src) continue;
      const blocks = extractRoutineBlocks(src);
      for (let idx = 0; idx < blocks.length; idx += 1) {
        const block = blocks[idx];
        if (block.continued) continue;
        const nameKey = normalizeKey(block.name);
        const callKey = normalizeKey(block.callNumber);
        const headerKey = block.header.toLowerCase();
        const isExact = queryKey === nameKey
          || (callKey && queryKey === callKey)
          || queryFull === headerKey;

        if (isExact) {
          const isLastOnPage = idx === blocks.length - 1;
          const extraPages = isLastOnPage
            ? resolveContinuationPages(readPage, catalog, page)
            : [];
          const { front: startFront } = splitFrontMatter(src);
          const pages = [{
            page,
            folio: startFront.folio ?? '',
            myst: sliceRoutineOnStartPage(src, idx),
          }];

          for (const contPage of extraPages) {
            const contSrc = readPage(contPage);
            if (!contSrc) continue;
            const { front } = splitFrontMatter(contSrc);
            pages.push({
              page: contPage,
              folio: front.folio ?? '',
              myst: sliceRoutineOnContinuationPage(contSrc),
            });
          }

          return {
            book: slug,
            header: block.header,
            callNumber: block.callNumber,
            name: block.name,
            pages,
          };
        }

        if (nameKey.includes(queryKey) || (callKey && callKey.includes(queryKey))) {
          suggestions.push(`${block.name}${block.callNumber ? ` (${block.callNumber})` : ''} [${slug}]`);
        }
      }
    }
  }

  const hint = suggestions.length
    ? ` Did you mean: ${suggestions.slice(0, 8).join(', ')}?`
    : '';
  throw new Error(`Unknown routine: ${rawQuery}.${hint}`);
}
