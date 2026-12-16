import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chapterFromBanner, chapterHeadingLabel, groupPagesByChapter } from './render-chapter.mjs';

function page(dir, n, folio, body) {
  const name = `book-p${n}.myst`;
  writeFileSync(path.join(dir, name), `---\npdf_page: ${n}\nfolio: "${folio}"\n---\n\n${body}\n`);
  return { name, page: n };
}

test('groups Toolbox-style prefixed folios by chapter number', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'reader-chapters-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = [
    page(dir, 8, 'iii', '# Preface'),
    page(dir, 20, '1-1', ':::{div}\n:class: chapter-banner\nChapter 1\n:::\n\n# One'),
    page(dir, 21, '1-2', 'More of one.'),
    page(dir, 40, '2-1', ':::{div}\n:class: chapter-banner\nChapter 2\n:::\n\n# Two'),
  ];
  const groups = groupPagesByChapter(dir, entries);
  assert.deepEqual([...groups.keys()], ['1', '2']);
  assert.deepEqual(groups.get('1').pages.map((item) => item.page), [20, 21]);
});

test('groups continuous folios from chapter banners', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'reader-chapters-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = [
    page(dir, 20, 'xix', 'Front matter.'),
    page(dir, 25, '1', ':::{div}\n:class: chapter-banner\nChapter 1\n:::\n\n# Introduction'),
    page(dir, 26, '2', 'Body of one.'),
    page(dir, 35, '11', ':::{div}\n:class: chapter-banner\nChapter 2\n:::\n\n# Memory'),
    page(dir, 263, '239', ':::{div}\n:class: chapter-banner\nAppendix A\n:::\n\n# Roadmap'),
    page(dir, 305, '281', ':::{div}\n:class: chapter-banner\nGlossary\n:::\n\n# Glossary'),
  ];
  const groups = groupPagesByChapter(dir, entries);
  assert.deepEqual([...groups.keys()], ['1', '2', 'A', 'Glossary']);
  assert.deepEqual(groups.get('1').pages.map((item) => item.page), [25, 26]);
  assert.equal(chapterFromBanner(':class: chapter-banner\nAppendix A'), 'A');
  assert.equal(chapterHeadingLabel('1'), 'Chapter 1');
  assert.equal(chapterHeadingLabel('A'), 'Appendix A');
  assert.equal(chapterHeadingLabel('Glossary'), 'Glossary');
});
