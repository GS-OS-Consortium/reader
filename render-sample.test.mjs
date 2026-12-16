import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { renderPage } from './render-sample.mjs';

const figure = ':::{figure} figures/example.png\nExample\n:::';
const banner = (n) => `:::{div}\n:class: chapter-banner\nChapter ${n}\n:::\n\n# Introduction`;

test('figure numbers follow chapter banners when folios are continuous', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'reader-captions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (n) => path.join(dir, `book-p${n}.myst`);
  function page(n, folio, body) {
    writeFileSync(file(n), `---\npdf_page: ${n}\nfolio: "${folio}"\n---\n\n${body}\n`);
  }
  function labels(n) {
    return [...renderPage(file(n)).body.matchAll(/<span class="caption-number">([^<]+)<\/span>/g)]
      .map((match) => match[1]);
  }

  page(1, '', figure);
  page(2, 'iii', figure);
  page(8, '1', banner(1));
  page(9, '2', figure);
  page(10, '3', 'No figures here.');
  page(11, '4', `${figure}\n\n${figure}`);
  page(12, '5', `${banner(2)}\n\n${figure}`);
  page(13, '6', figure);
  page(14, '3-1', figure);
  page(15, '3-2', figure);

  assert.deepEqual(labels(1), []);
  assert.deepEqual(labels(2), ['Figure P-1']);
  assert.deepEqual(labels(9), ['Figure 1-1']);
  assert.deepEqual(labels(11), ['Figure 1-2', 'Figure 1-3']);
  assert.deepEqual(labels(12), ['Figure 2-1']);
  assert.deepEqual(labels(13), ['Figure 2-2']);
  assert.deepEqual(labels(15), ['Figure 3-2']);
});
