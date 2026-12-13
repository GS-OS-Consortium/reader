import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';
import { isEmptyPage } from './flatten.mjs';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY,
  book TEXT NOT NULL,
  page INTEGER NOT NULL,
  folio TEXT,
  heading TEXT,
  body TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  ingested_at TEXT,
  embedded_hash TEXT,
  embedded_at TEXT,
  UNIQUE (book, page)
);

CREATE TABLE IF NOT EXISTS index_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
  heading, body,
  content='pages', content_rowid='id',
  tokenize = 'unicode61 remove_diacritics 2 tokenchars ''$'''
);
`;

export function vecBlob(vector) {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

function ensurePageColumns(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(pages)').all().map((row) => row.name));
  const now = new Date().toISOString();
  const addedEmbeddedHash = !cols.has('embedded_hash');
  if (!cols.has('ingested_at')) {
    db.exec('ALTER TABLE pages ADD COLUMN ingested_at TEXT');
    db.prepare('UPDATE pages SET ingested_at = ? WHERE ingested_at IS NULL').run(now);
  }
  if (addedEmbeddedHash) {
    db.exec('ALTER TABLE pages ADD COLUMN embedded_hash TEXT');
  }
  if (!cols.has('embedded_at')) {
    db.exec('ALTER TABLE pages ADD COLUMN embedded_at TEXT');
  }
  if (addedEmbeddedHash && vecTableExists(db)) {
    db.prepare(`
      UPDATE pages
      SET embedded_hash = content_hash,
          embedded_at = COALESCE(embedded_at, ?)
      WHERE id IN (SELECT page_id FROM pages_vec)
        AND embedded_hash IS NULL
    `).run(now);
  }
}

export function openIndex(dbPath, { create = true } = {}) {
  const memory = !dbPath || dbPath === ':memory:';
  if (!memory && !existsSync(dbPath)) {
    if (!create) return null;
    mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(memory ? ':memory:' : dbPath, {
    allowExtension: true,
    readOnly: !create && !memory,
  });
  sqliteVec.load(db);
  db.enableLoadExtension(false);
  if (create) {
    db.exec(SCHEMA);
    ensurePageColumns(db);
  }
  return db;
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM index_meta WHERE key = ?').get(key)?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare(`
    INSERT INTO index_meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

export function vecTableExists(db) {
  return Boolean(db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pages_vec'`,
  ).get());
}

export function ensureVecTable(db, { model, dim, force = false }) {
  const width = Number(dim);
  if (!Number.isInteger(width) || width < 1) {
    throw new Error(`Invalid embedding dimension: ${dim}`);
  }
  const existingModel = getMeta(db, 'embedding_model');
  const existingDim = Number(getMeta(db, 'embedding_dim'));
  const exists = vecTableExists(db);
  const recreate = !exists || force || existingModel !== model || existingDim !== width;
  if (exists && recreate) {
    db.exec('DROP TABLE pages_vec');
  }
  if (recreate) {
    db.exec(`
      CREATE VIRTUAL TABLE pages_vec USING vec0(
        page_id INTEGER PRIMARY KEY,
        embedding float[${width}] distance_metric=cosine
      )
    `);
    db.exec('UPDATE pages SET embedded_hash = NULL, embedded_at = NULL');
    setMeta(db, 'embedding_model', model);
    setMeta(db, 'embedding_dim', width);
  }
}

export function snapshotHashes(db) {
  return db.prepare('SELECT id, book, page, content_hash, embedded_hash FROM pages').all();
}

export function listDirtyPages(db, options = {}) {
  const { forceAll = false, previous = null } = Array.isArray(options)
    ? { previous: options }
    : (options ?? {});
  const prev = previous
    ? new Map(previous.map((row) => [`${row.book}\t${row.page}`, row.content_hash]))
    : null;
  const hasVec = new Set();
  if (vecTableExists(db)) {
    for (const row of db.prepare('SELECT page_id FROM pages_vec').all()) {
      hasVec.add(Number(row.page_id));
    }
  }
  const dirty = [];
  for (const row of db.prepare(
    'SELECT id, book, page, heading, body, content_hash, embedded_hash FROM pages',
  ).all()) {
    const id = Number(row.id);
    const hashChanged = row.embedded_hash !== row.content_hash
      || (prev ? prev.get(`${row.book}\t${row.page}`) !== row.content_hash : false);
    if (forceAll || hashChanged || !hasVec.has(id)) dirty.push({ ...row, id });
  }
  return dirty;
}

export function deleteOrphanVecRows(db) {
  if (!vecTableExists(db)) return;
  db.prepare(`
    DELETE FROM pages_vec
    WHERE page_id NOT IN (SELECT id FROM pages)
  `).run();
}

export function upsertVectors(db, rows, { embeddedAt = new Date().toISOString() } = {}) {
  const remove = db.prepare('DELETE FROM pages_vec WHERE page_id = ?');
  const insert = db.prepare('INSERT INTO pages_vec(page_id, embedding) VALUES (?, ?)');
  const markEmbedded = db.prepare(`
    UPDATE pages
    SET embedded_hash = COALESCE(?, content_hash),
        embedded_at = ?
    WHERE id = ?
  `);
  db.exec('BEGIN');
  try {
    for (const row of rows) {
      const id = BigInt(row.id);
      remove.run(id);
      insert.run(id, vecBlob(row.embedding));
      markEmbedded.run(row.content_hash ?? null, embeddedAt, Number(row.id));
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function syncPages(db, pages, { forceAll = false, ingestedAt = new Date().toISOString() } = {}) {
  const nonEmpty = pages.filter((row) => !isEmptyPage(row));
  const existingRows = db.prepare(
    'SELECT id, book, page, folio, heading, body, content_hash FROM pages',
  ).all();
  const existingByKey = new Map(existingRows.map((row) => [`${row.book}\t${row.page}`, row]));

  const upsert = db.prepare(`
    INSERT INTO pages (book, page, folio, heading, body, content_hash, ingested_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(book, page) DO UPDATE SET
      folio = excluded.folio,
      heading = excluded.heading,
      body = excluded.body,
      content_hash = excluded.content_hash,
      ingested_at = excluded.ingested_at
  `);
  const remove = db.prepare('DELETE FROM pages WHERE id = ?');
  const rebuild = db.prepare(`INSERT INTO pages_fts(pages_fts) VALUES('rebuild')`);

  const keep = new Set(nonEmpty.map((row) => `${row.book}\t${row.page}`));
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let removed = 0;

  db.exec('BEGIN');
  try {
    for (const row of nonEmpty) {
      const key = `${row.book}\t${row.page}`;
      const prev = existingByKey.get(key);
      const folio = row.folio ?? '';
      const heading = row.heading ?? '';
      const changed = !prev
        || forceAll
        || prev.folio !== folio
        || prev.heading !== heading
        || prev.body !== row.body
        || prev.content_hash !== row.content_hash;
      if (!changed) {
        unchanged += 1;
        continue;
      }
      upsert.run(row.book, row.page, folio, heading, row.body, row.content_hash, ingestedAt);
      if (prev) updated += 1;
      else inserted += 1;
    }
    for (const row of existingRows) {
      if (!keep.has(`${row.book}\t${row.page}`)) {
        remove.run(row.id);
        removed += 1;
      }
    }
    if (removed > 0) deleteOrphanVecRows(db);
    if (forceAll || inserted > 0 || updated > 0 || removed > 0) {
      rebuild.run();
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return { total: nonEmpty.length, inserted, updated, unchanged, removed };
}
