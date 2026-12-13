import { createHash } from 'node:crypto';
import { load as loadYaml } from 'js-yaml';

const YAML_DIRECTIVES = new Set(['record', 'stack']);
const PIPE_DIRECTIVES = new Set(['table', 'grid', 'errors']);

export function pageFromFilename(book, name) {
  const match = String(name).match(/^(?:(.*)-)?p(\d+)\.myst$/);
  if (!match) return null;
  if (match[1] && match[1] !== book) return null;
  return Number(match[2]);
}

export function isEmptyPage(page) {
  const body = String(page?.body ?? '').trim();
  if (!body) return true;
  return /^(?:blank page|this page (?:is )?intentionally left blank\.?)$/i.test(body);
}

export function flattenPage(source, { book, filename } = {}) {
  const { front, body: bodySource } = splitFrontMatter(source);
  const filenamePage = book && filename ? pageFromFilename(book, filename) : null;
  if (filenamePage != null && front.pdf != null && filenamePage !== front.pdf) {
    throw new Error(`${filename}: pdf_page ${front.pdf} does not match filename page ${filenamePage}`);
  }
  const blocks = parseBlocks(bodySource);
  const heading = pageHeading(front, blocks);
  const body = flattenBlocks(blocks);
  return {
    book: book ?? '',
    page: front.pdf ?? filenamePage,
    folio: front.folio,
    heading,
    body,
    content_hash: createHash('sha256').update(`${heading}\n${body}`).digest('hex'),
  };
}

export function splitFrontMatter(source) {
  const match = String(source).match(/^---\n([\s\S]*?)\n---\n?/);
  const raw = match?.[1] ?? '';
  const rawTitle = raw.match(/^title:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  const folio = raw.match(/^folio:\s*"?([^"\n]+)"?/m)?.[1]?.trim() ?? '';
  const pdf = Number(raw.match(/^pdf_page:\s*(\d+)/m)?.[1]);
  return {
    front: {
      rawTitle,
      folio,
      pdf: Number.isInteger(pdf) ? pdf : null,
    },
    body: match ? String(source).slice(match[0].length) : String(source),
  };
}

export function flattenInline(text) {
  return String(text ?? '')
    .replace(/\{[A-Za-z][\w-]*\}`([^`]*)`/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function pageHeading(front, blocks) {
  const title = front.rawTitle.trim();
  if (title) return flattenInline(title);
  const routines = [];
  collectRoutines(blocks, routines);
  if (routines.length) return routines.map(flattenInline).join('; ');
  const heading = firstAtx(blocks);
  return heading ? flattenInline(heading) : '';
}

function collectRoutines(blocks, out) {
  for (const block of blocks) {
    if (block.type !== 'directive') continue;
    if (block.name === 'routine' && block.arg) out.push(block.arg);
    collectRoutines(block.children, out);
  }
}

function firstAtx(blocks) {
  for (const block of blocks) {
    if (block.type === 'text') {
      const match = block.text.match(/^#{1,6}\s+(.+)$/m);
      if (match) return match[1];
    }
    if (block.type === 'directive') {
      const inner = firstAtx(block.children);
      if (inner) return inner;
    }
  }
  return '';
}

function colonMarker(line) {
  const match = String(line).match(/^(:{3,})(.*)$/);
  if (!match) return null;
  return { len: match[1].length, tail: match[2] };
}

function parseDirective(lines, start) {
  const opening = colonMarker(lines[start]);
  if (!opening) return null;
  const named = opening.tail.match(/^\s*\{([^\s}]+)\}(.*)$/);
  if (!named) return null;
  const name = named[1];
  const arg = named[2].trim();
  let depth = 1;
  let end = start;
  let closed = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    const marker = colonMarker(lines[i]);
    if (!marker || marker.len < opening.len) continue;
    if (marker.tail.trim() === '') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        closed = true;
        break;
      }
    } else if (/^\s*\{/.test(marker.tail)) {
      depth += 1;
    }
  }
  if (!closed) end = lines.length;
  const inner = lines.slice(start + 1, end);
  const { options, rest } = splitOptions(inner);
  return {
    directive: {
      type: 'directive',
      name,
      arg,
      options,
      raw: rest.join('\n'),
      children: parseBlocks(rest.join('\n')),
    },
    next: closed ? end + 1 : lines.length,
  };
}

function splitOptions(lines) {
  let i = 0;
  const options = {};
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const match = line.match(/^:([A-Za-z][\w-]*):\s*(.*)$/);
    if (!match) break;
    options[match[1]] = match[2].trim();
    i += 1;
  }
  return { options, rest: lines.slice(i) };
}

function parseBlocks(source) {
  const lines = String(source ?? '').split(/\n/);
  const blocks = [];
  let i = 0;
  let textLines = [];
  const flushText = () => {
    if (!textLines.length) return;
    blocks.push({ type: 'text', text: textLines.join('\n') });
    textLines = [];
  };
  while (i < lines.length) {
    const parsed = parseDirective(lines, i);
    if (parsed) {
      flushText();
      blocks.push(parsed.directive);
      i = parsed.next;
      continue;
    }
    textLines.push(lines[i]);
    i += 1;
  }
  flushText();
  return blocks;
}

function flattenBlocks(blocks) {
  const lines = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      for (const line of flattenText(block.text)) lines.push(line);
      continue;
    }
    for (const line of flattenDirective(block).split('\n')) {
      const trimmed = line.trim();
      if (trimmed) lines.push(trimmed);
    }
  }
  return lines.join('\n');
}

function flattenText(text) {
  const lines = [];
  for (const raw of String(text).split('\n')) {
    let line = raw.replace(/^#{1,6}\s+/, '').replace(/^[-*]\s+/, '');
    line = flattenInline(line);
    if (line) lines.push(line);
  }
  return lines;
}

function flattenDirective(block) {
  if (block.name === 'figure') return flattenBlocks(block.children);
  if (YAML_DIRECTIVES.has(block.name)) {
    const yaml = flattenYamlList(block.raw);
    return [flattenInline(block.arg), yaml].filter(Boolean).join('\n');
  }
  if (PIPE_DIRECTIVES.has(block.name)) {
    return [flattenInline(block.arg), flattenPipes(block.raw)].filter(Boolean).join('\n');
  }
  if (block.name === 'c') {
    return [flattenInline(block.arg), flattenCode(block.raw)].filter(Boolean).join('\n');
  }
  return [flattenInline(block.arg), flattenBlocks(block.children)].filter(Boolean).join('\n');
}

function flattenCode(raw) {
  return String(raw)
    .split('\n')
    .map((line) => line.replace(/<[^>]+>/g, '').trimEnd())
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
}

function flattenPipes(raw) {
  const lines = [];
  for (const rawLine of String(raw ?? '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[\s|:-]+$/.test(line) && line.includes('-')) continue;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => flattenInline(cell));
    const joined = cells.filter(Boolean).join(' ');
    if (joined) lines.push(joined);
  }
  return lines.join('\n');
}

function flattenYamlList(raw) {
  let loaded;
  try {
    loaded = loadYaml(String(raw ?? ''));
  } catch {
    return flattenInline(String(raw ?? '').replace(/<br\s*\/?>/gi, ' '));
  }
  if (!Array.isArray(loaded)) return flattenInline(String(raw ?? ''));
  const lines = [];
  for (const item of loaded) {
    if (item === 'sp') {
      lines.push('sp');
      continue;
    }
    if (item === '...' || item === '…') {
      lines.push('...');
      continue;
    }
    if (!Array.isArray(item)) {
      const text = flattenYamlValue(item);
      if (text) lines.push(text);
      continue;
    }
    const parts = item.map(flattenYamlValue).filter(Boolean);
    if (parts.length) lines.push(parts.join(' '));
  }
  return lines.join('\n');
}

function flattenYamlValue(value) {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(flattenYamlValue).filter(Boolean).join(' ');
  return flattenInline(String(value));
}
