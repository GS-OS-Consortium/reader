import { vecBlob, vecTableExists } from './db.mjs';
import { ollamaEmbedder } from './embed.mjs';

const MATCH_START = '\u0001';
const MATCH_END = '\u0002';
const RRF_K = 60;
const FTS_K = 20;
const VEC_K = 80;
const VEC_KEEP = 20;

export function ftsQuery(query) {
  return String(query)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => {
      const prefix = term.endsWith('*');
      const core = prefix ? term.slice(0, -1) : term;
      const escaped = core.replaceAll('"', '""');
      return prefix ? `"${escaped}"*` : `"${escaped}"`;
    })
    .join(' ');
}

export async function searchDetailed(db, { query, collections, limit = 8, embed } = {}) {
  const match = ftsQuery(query);
  if (!match) {
    return { mode: 'fts', hits: [], keyword_hits: [], vector_hits: null };
  }
  const books = normalizeCollections(collections);
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 8;
  const ftsHits = keywordHits(db, { match, books, limit: FTS_K });
  const vecHits = embed === false
    ? null
    : await vectorHits(db, { query, books, embed, k: VEC_K, keep: VEC_KEEP });

  const merged = vecHits
    ? fuse(ftsHits, vecHits, cap)
    : ftsHits.slice(0, cap).map((hit) => ({
        ...hit,
        vector_rank: null,
        vector_distance: null,
        rrf_score: null,
      }));

  return {
    mode: vecHits ? 'hybrid' : 'fts',
    hits: merged.map((hit) => publicHit(hit, { diagnostics: true })),
    keyword_hits: ftsHits.map((hit) => ({
      rank: hit.keyword_rank,
      book: hit.book,
      page: hit.page,
      folio: hit.folio,
      heading: hit.heading,
      bm25: hit.bm25,
    })),
    vector_hits: vecHits
      ? vecHits.map((hit) => ({
          rank: hit.vector_rank,
          book: hit.book,
          page: hit.page,
          folio: hit.folio,
          heading: hit.heading,
          distance: hit.vector_distance,
        }))
      : null,
  };
}

export async function search(db, { query, collections, limit = 8, embed, diagnostics = false } = {}) {
  const detailed = await searchDetailed(db, { query, collections, limit, embed });
  if (diagnostics) return detailed.hits;
  return detailed.hits.map((hit) => publicHit(hit, { diagnostics: false }));
}

function normalizeCollections(collections) {
  if (Array.isArray(collections)) return collections.filter(Boolean);
  return String(collections ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

function keywordHits(db, { match, books, limit }) {
  const filters = books.length
    ? `AND pages.book IN (${books.map(() => '?').join(', ')})`
    : '';
  const sql = `
    SELECT
      pages.id AS id,
      pages.book AS book,
      pages.page AS page,
      pages.folio AS folio,
      pages.heading AS heading,
      bm25(pages_fts, 5.0, 1.0) AS bm25,
      snippet(pages_fts, 1, '${MATCH_START}', '${MATCH_END}', '…', 16) AS body_snippet
    FROM pages_fts
    JOIN pages ON pages.id = pages_fts.rowid
    WHERE pages_fts MATCH ?
    ${filters}
    ORDER BY bm25(pages_fts, 5.0, 1.0)
    LIMIT ?
  `;
  return db.prepare(sql).all(match, ...books, limit).map((row, index) => ({
    id: Number(row.id),
    book: row.book,
    page: row.page,
    folio: row.folio ?? '',
    heading: row.heading ?? '',
    snippet: pickSnippet(row),
    keyword_rank: index + 1,
    bm25: Number(row.bm25),
  }));
}

async function vectorHits(db, { query, books, embed, k, keep }) {
  if (!vecTableExists(db)) return null;
  let vector;
  try {
    const embedder = embed ?? ollamaEmbedder();
    [vector] = await embedder.embed([query]);
  } catch {
    return null;
  }
  if (!vector?.length) return null;
  const sql = `
    SELECT
      pages.id AS id,
      pages.book AS book,
      pages.page AS page,
      pages.folio AS folio,
      pages.heading AS heading,
      pages.body AS body,
      pages_vec.distance AS distance
    FROM pages_vec
    JOIN pages ON pages.id = pages_vec.page_id
    WHERE pages_vec.embedding MATCH ?
      AND k = ?
    ORDER BY distance
  `;
  let rows;
  try {
    rows = db.prepare(sql).all(vecBlob(vector), k);
  } catch {
    return null;
  }
  const allowed = books.length ? new Set(books) : null;
  const hits = [];
  for (const row of rows) {
    if (allowed && !allowed.has(row.book)) continue;
    hits.push({
      id: Number(row.id),
      book: row.book,
      page: row.page,
      folio: row.folio ?? '',
      heading: row.heading ?? '',
      snippet: (row.heading || preview(row.body)).trim(),
      vector_rank: hits.length + 1,
      vector_distance: Number(row.distance),
    });
    if (hits.length >= keep) break;
  }
  return hits;
}

function fuse(ftsHits, vecHits, limit) {
  const byId = new Map();
  addRanks(byId, ftsHits, true);
  addRanks(byId, vecHits, false);
  return [...byId.values()]
    .sort((left, right) => right.rrf_score - left.rrf_score)
    .slice(0, limit);
}

function addRanks(byId, hits, fromFts) {
  hits.forEach((hit, index) => {
    const current = byId.get(hit.id) ?? {
      id: hit.id,
      book: hit.book,
      page: hit.page,
      folio: hit.folio,
      heading: hit.heading,
      snippet: hit.snippet,
      keyword_rank: null,
      vector_rank: null,
      bm25: null,
      vector_distance: null,
      rrf_score: 0,
    };
    current.rrf_score += 1 / (RRF_K + index + 1);
    if (fromFts) {
      current.snippet = hit.snippet;
      current.keyword_rank = hit.keyword_rank;
      current.bm25 = hit.bm25;
    } else {
      current.vector_rank = hit.vector_rank;
      current.vector_distance = hit.vector_distance;
    }
    byId.set(hit.id, current);
  });
}

function pickSnippet(row) {
  const body = String(row.body_snippet ?? '');
  if (body.includes(MATCH_START)) {
    return body.replaceAll(MATCH_START, '').replaceAll(MATCH_END, '');
  }
  return row.heading ?? '';
}

function preview(body) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= 160) return text;
  return `${text.slice(0, 157).trimEnd()}…`;
}

function publicHit(hit, { diagnostics = false } = {}) {
  const base = {
    book: hit.book,
    page: hit.page,
    folio: hit.folio,
    heading: hit.heading,
    snippet: hit.snippet,
  };
  if (!diagnostics) return base;
  return {
    ...base,
    keyword_rank: hit.keyword_rank ?? null,
    vector_rank: hit.vector_rank ?? null,
    bm25: hit.bm25 ?? null,
    vector_distance: hit.vector_distance ?? null,
    rrf_score: hit.rrf_score ?? null,
  };
}
