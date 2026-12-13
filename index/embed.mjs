import {
  deleteOrphanVecRows,
  ensureVecTable,
  getMeta,
  listDirtyPages,
  upsertVectors,
  vecTableExists,
} from './db.mjs';

export const DEFAULT_MODEL = process.env.EMBED_MODEL || 'qwen3-embedding:4b';
export const DEFAULT_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const BATCH = 32;

export function bookTitle(meta) {
  const title = String(meta?.title ?? '').trim();
  if (!title) return '';
  if (meta.volume == null || meta.volume === '') return title;
  return `${title} Volume ${meta.volume}`;
}

export function embedText(title, heading, body) {
  return [title, heading, body].filter((part) => String(part ?? '').trim() !== '').join('\n');
}

export async function ollamaEmbed(texts, { model = DEFAULT_MODEL, host = DEFAULT_HOST } = {}) {
  const input = Array.isArray(texts) ? texts : [texts];
  const url = `${String(host).replace(/\/$/, '')}/api/embed`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input }),
    });
  } catch (error) {
    throw new Error(`Ollama is not reachable at ${url}: ${error.message}`);
  }
  if (!response.ok) {
    const detail = (await response.text()).trim();
    throw new Error(`Ollama embed failed (${response.status}): ${detail || response.statusText}`);
  }
  const data = await response.json();
  const embeddings = data.embeddings;
  if (!Array.isArray(embeddings) || embeddings.length !== input.length) {
    throw new Error('Ollama embed returned an unexpected payload');
  }
  return embeddings.map((row) => Float32Array.from(row));
}

export async function ollamaAvailable({ host = DEFAULT_HOST, timeout = 200 } = {}) {
  const url = `${String(host).replace(/\/$/, '')}/api/tags`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
    return response.ok;
  } catch {
    return false;
  }
}

export function ollamaEmbedder(options = {}) {
  const model = options.model ?? DEFAULT_MODEL;
  return {
    model,
    embed(texts) {
      return ollamaEmbed(texts, { ...options, model });
    },
  };
}

export async function syncVectors(
  db,
  { embed, titles = new Map(), previous = null, forceAll = false, batchSize = BATCH },
) {
  deleteOrphanVecRows(db);
  const modelMatches = vecTableExists(db) && getMeta(db, 'embedding_model') === embed.model;
  if (!forceAll && modelMatches) {
    const dirty = listDirtyPages(db, { previous });
    if (dirty.length === 0) return 0;
  }
  const [probe] = await embed.embed(['probe']);
  if (!probe?.length) throw new Error('Embedding probe returned an empty vector');
  ensureVecTable(db, { model: embed.model, dim: probe.length, force: forceAll });
  const dirty = listDirtyPages(db, { forceAll, previous });
  const step = Math.max(1, Math.trunc(batchSize) || BATCH);
  for (let i = 0; i < dirty.length; i += step) {
    const batch = dirty.slice(i, i + step);
    const texts = batch.map((row) => embedText(titles.get(row.book) ?? '', row.heading, row.body));
    const vectors = await embed.embed(texts);
    upsertVectors(
      db,
      batch.map((row, index) => ({
        id: row.id,
        content_hash: row.content_hash,
        embedding: vectors[index],
      })),
    );
  }
  return dirty.length;
}
