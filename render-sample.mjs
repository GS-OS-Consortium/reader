import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTokenizer, tokensToMyst } from 'myst-parser';
import { defaultDirectives } from 'myst-directives';
import { defaultRoles } from 'myst-roles';
import { mystToHtml } from 'myst-to-html';
import { VFile } from 'vfile';
import { visit } from 'unist-util-visit';
import toolbox from './plugins/toolbox.mjs';
import { stampTocIds } from './toc.mjs';

const mystParserEntry = import.meta.resolve('myst-parser');
const { applyDirectives } = await import(new URL('./directives.js', mystParserEntry));
const { applyRoles } = await import(new URL('./roles.js', mystParserEntry));

const readerRoot = path.dirname(fileURLToPath(import.meta.url));

function resolveArg(name) {
  return path.resolve(readerRoot, name);
}

export function escapeHtml(value) {
  return value.replace(/[&<>"]/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
  }[character]));
}

function captionKinds(source) {
  const kinds = [];
  for (const match of source.matchAll(/^:::+\{(table|figure|record)\}(.*)$/gm)) {
    const [, name, rest] = match;
    if (name === 'record') {
      if (rest.trim()) kinds.push('figure');
      continue;
    }
    kinds.push(name);
  }
  return kinds;
}

function chapterFromFolio(folio) {
  const numbered = folio.match(/^(\d+)-/);
  if (numbered) return numbered[1];
  if (/^[ivxlcdm]+$/i.test(folio)) return 'P';
  return '';
}

function chapterFromBanner(source) {
  return source.match(/^:class:\s*chapter-banner\s+Chapter\s+(\d+)\b/im)?.[1] ?? '';
}

function captionNumbers(filePath, bodySource, folio, pdf) {
  const kinds = captionKinds(bodySource);
  if (!kinds.length || !Number.isInteger(pdf)) return [];
  const base = path.basename(filePath);
  const match = base.match(/^(?:(.*)-)?p\d+\.myst$/);
  const continuous = /^\d+$/.test(folio);
  let chapter = continuous ? chapterFromBanner(bodySource) : chapterFromFolio(folio);
  if (!match || (!chapter && !continuous)) return [];
  const bookPrefix = match[1] ?? '';
  const dir = path.dirname(filePath);
  const pages = [];
  for (const name of readdirSync(dir)) {
    const m = name.match(/^(?:(.*)-)?p(\d+)\.myst$/);
    if (m && (m[1] ?? '') === bookPrefix && Number(m[2]) < pdf) {
      pages.push({ name, page: Number(m[2]) });
    }
  }
  // Walk backwards so continuous folios stop at the nearest chapter banner.
  pages.sort((left, right) => right.page - left.page);
  const seen = { table: 0, figure: 0 };
  for (const { name } of pages) {
    if (continuous && chapter) break;
    const source = readFileSync(path.join(dir, name), 'utf8');
    const previous = readFrontMatter(source);
    if (continuous) {
      chapter = chapterFromBanner(source);
      if (!/^\d+$/.test(previous.folio)) continue;
    } else if (chapterFromFolio(previous.folio) !== chapter) {
      continue;
    }
    for (const kind of captionKinds(source)) seen[kind] += 1;
  }
  if (!chapter) return [];
  const label = { table: 'Table', figure: 'Figure' };
  return kinds.map((kind) => {
    seen[kind] += 1;
    return `${label[kind]} ${chapter}-${seen[kind]}`;
  });
}

function addCaptionNumbers(html, labels) {
  if (labels.length === 0) return html;
  let index = 0;
  const numbered = html.replace(/<figcaption>\s*<p>(?:<span class="caption-number">[^<]*<\/span>)?|<figure\b[^>]*\bclass="numbered"[^>]*>\s*<img\b[^>]*>\s*<p>/g, (match) => {
    const label = labels[index];
    index += 1;
    if (!label) return match;
    const span = `<span class="caption-number">${escapeHtml(label)}</span>`;
    if (match.startsWith('<figcaption>')) return `<figcaption><p>${span}`;
    return match.replace(/<p>$/, `<p>${span}`);
  });
  if (index !== labels.length) {
    console.error(`Caption count ${index} does not match ${labels.length} table or figure directives.`);
  }
  return numbered;
}

function div(state, node) {
  const properties = { ...(node.data?.hProperties ?? {}) };
  const fromClass = node.class ? String(node.class).split(/\s+/) : [];
  const fromProps = properties.className
    ? (Array.isArray(properties.className) ? properties.className : String(properties.className).split(/\s+/))
    : [];
  const className = [...fromClass, ...fromProps].filter(Boolean);
  if (className.length) properties.className = className;
  else delete properties.className;
  return {
    type: 'element',
    tagName: node.data?.hName || 'div',
    properties,
    children: state.all(node),
  };
}

// A <br> is raw HTML, which the renderer drops. A break node is the line break it emits.
function useBreakTags(node) {
  const children = node?.children;
  if (!Array.isArray(children)) return;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (child?.type === 'html' && /^<br\s*\/?>$/i.test(String(child.value).trim())) {
      children[index] = { type: 'break' };
    } else {
      useBreakTags(child);
    }
  }
}

export function readFrontMatter(source) {
  const frontMatter = source.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const rawTitle = frontMatter.match(/^title:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  const folio = frontMatter.match(/^folio:\s*"?([^"\n]+)"?/m)?.[1]?.trim() ?? '';
  const pdf = Number(frontMatter.match(/^pdf_page:\s*(\d+)/m)?.[1]);
  return {
    rawTitle,
    folio,
    pdf: Number.isInteger(pdf) ? pdf : null,
  };
}

// A colon fence closes at the first line of equal length. {parameters} and
// {stack} both use :::, so the stack closer also closes parameters, and the
// parameters closer opens a code fence around the next block. Count nested
// openers so each closer matches the fence it belongs to.
function colonMarker(state, line) {
  if (state.sCount[line] - state.blkIndent >= 4) return null;
  const start = state.bMarks[line] + state.tShift[line];
  const max = state.eMarks[line];
  if (start + 3 > max || state.src.charCodeAt(start) !== 0x3a) return null;
  const end = state.skipChars(start, 0x3a);
  const len = end - start;
  if (len < 3) return null;
  return { len, tail: state.src.slice(end, max) };
}

function nestedColonFence(state, startLine, endLine, silent) {
  const opening = colonMarker(state, startLine);
  if (!opening) return false;
  if (silent) return true;

  let nextLine = startLine;
  let depth = 1;
  let haveEndMarker = false;
  for (;;) {
    nextLine += 1;
    if (nextLine >= endLine) break;
    const pos = state.bMarks[nextLine] + state.tShift[nextLine];
    const max = state.eMarks[nextLine];
    if (pos < max && state.sCount[nextLine] < state.blkIndent) break;
    const marker = colonMarker(state, nextLine);
    if (!marker || marker.len < opening.len) continue;
    if (marker.tail.trim() === '') {
      depth -= 1;
      if (depth === 0) {
        haveEndMarker = true;
        break;
      }
    } else if (/^\s*\{/.test(marker.tail)) {
      depth += 1;
    }
  }

  state.line = nextLine + (haveEndMarker ? 1 : 0);
  const token = state.push('fence', 'code', 0);
  token.info = opening.tail;
  token.content = state.getLines(startLine + 1, nextLine, state.sCount[startLine], true);
  token.markup = ':'.repeat(opening.len);
  token.map = [startLine, state.line];
  return true;
}

function parseMyst(content, opts) {
  const vfile = opts?.vfile ?? new VFile();
  const parsed = { ...opts, vfile };
  const tokenizer = createTokenizer(parsed);
  tokenizer.block.ruler.at('colon_fence', nestedColonFence, {
    alt: ['paragraph', 'reference', 'blockquote', 'list', 'footnote_def'],
  });
  const tree = tokensToMyst(content, tokenizer.parse(content, { vfile }), {});
  const extras = parsed.directives ?? [];
  const extraNames = new Set(extras.map((spec) => spec.name));
  applyDirectives(tree, [...extras, ...defaultDirectives.filter((spec) => !extraNames.has(spec.name))], vfile, {
    parseMyst: (source, offset = 0) => {
      const mdast = parseMyst(source, parsed);
      visit(mdast, (node) => {
        if (node.position) {
          node.position.start.line += offset;
          node.position.end.line += offset;
        }
      });
      return mdast;
    },
  });
  applyRoles(tree, [...defaultRoles, ...(parsed.roles ?? [])], vfile);
  return tree;
}

export function renderPage(inputPath, { headingIds } = {}) {
  const source = readFileSync(inputPath, 'utf8');
  const { rawTitle, folio, pdf } = readFrontMatter(source);
  const bodySource = source.replace(/^---\n[\s\S]*?\n---\n/, '');
  const tree = parseMyst(bodySource, {
    directives: toolbox.directives,
    roles: toolbox.roles,
    extensions: { frontmatter: false },
  });
  if (headingIds?.length) stampTocIds(tree, headingIds);
  useBreakTags(tree);
  let body = mystToHtml(tree, {
    formatHtml: true,
    hast: { handlers: { div } },
  });
  body = body.replace(
    /(<aside class="admonition note">)\s*<p class="admonition-title">Note<\/p>(?=\s*<p class="admonition-title">)/,
    '$1',
  );
  body = body.replace(
    /(<div class="chapter-banner">[\s\S]*?<\/div>\s*<h1\b[^>]*>[\s\S]*?<\/h1>)/,
    '<div class="chapter-open">$1</div>',
  );
  body = addCaptionNumbers(body, captionNumbers(inputPath, bodySource, folio, pdf));
  return {
    title: rawTitle || 'Page',
    rawTitle,
    folio,
    pdf: Number.isInteger(pdf) ? pdf : null,
    body,
  };
}

export function pageBody({ body, folio }) {
  return `${body}
${folio ? `<p class="folio">${escapeHtml(folio)}</p>` : ''}`;
}

export function pageHtml({ title, body, folio }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="../styles/toolbox.css">
</head>
<body>
${pageBody({ body, folio })}
</body>
</html>
`;
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const inputName = process.argv[2] ?? '../Test.myst';
  const outputName = process.argv[3] ?? '../sample/index.html';
  const inputPath = resolveArg(inputName);
  const outputPath = resolveArg(outputName);
  mkdirSync(path.dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, pageHtml(renderPage(inputPath)));
  console.log(`wrote ${outputName}`);
}
