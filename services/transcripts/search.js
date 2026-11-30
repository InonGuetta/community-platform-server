// @ts-check
// ── Transcript search ────────────────────────────────────────────────────────
// Three modes, all returning the SAME row shape so the client never needs to
// branch on mode: { media_id, chunk_index, start_time, end_time, content,
// media_title, creator_name, media_type, headline }.
//   keyword  — the original full-text search (FTS over to_tsvector('simple')).
//   semantic — pure vector nearest-neighbour over the embeddings (meaning, not
//              words). No FTS terms, so the snippet is the chunk's opening text.
//   hybrid   — fuses keyword + semantic with Reciprocal Rank Fusion (RRF, k=60):
//              each result's score is Σ 1/(k + rank_in_each_list). This is the
//              default; it catches both exact-word and meaning matches.
import { pool } from "../../db/pool.js";
import { withTransaction } from "../../db/transaction.js";
import { visibleMediaSql } from "../../lib/permissions.js";
import { logger } from "../../lib/logger.js";
import { completionJson } from "../../lib/openaiClient.js";
import { embedQuery, toVectorLiteral } from "../servicesEmbeddings.js";
// The interactive client: a search is something a person is waiting on.
import { interactiveOpenai, GPT_MODEL } from "./gpt.js";
import { meterOpenAI } from "../../lib/openaiClient.js";

// Metered as "search" — the line this module's calls appear on in the
// admin's cost screen (PRD ADM-1; lib/openaiClient.js → meterOpenAI).
const openai = meterOpenAI(interactiveOpenai, "search");

// RRF_K and FUSE_DEPTH are exported for the search inside one lesson
// (services/discussion/retrieval.js), which fuses the same two lists the same
// way — one tuning for both, rather than two that drift apart.
export const RRF_K = 60;
const SEARCH_LIMIT = 30;
export const FUSE_DEPTH = 60; // how deep each list goes into the fusion
const SEMANTIC_SNIPPET_CHARS = 200;
// hybrid fetches more candidates than it returns so the reranker has a pool to
// reorder; the LLM then picks the best SEARCH_LIMIT.
const CANDIDATE_LIMIT = 40;
// Chunks are ~500 words (CHUNK_WORDS in ./chunks.js). The reranker must see the
// WHOLE chunk, not a slice — judging relevance on the first 100 words missed
// content that sat later in the chunk and depressed scores. 600 covers a full
// chunk with margin; 40 candidates × ~600 words stays well within gpt-4o's
// context window.
const RERANK_PREVIEW_WORDS = 600;
// Below this rerank relevance a hit is treated as noise and hidden entirely.
const RELEVANCE_FLOOR = 0.1;

// LLM reranking: the embedding/FTS fusion is good at *recall* (pulling the right
// candidates) but its scores don't reflect true relevance well — cosine values
// sit in a narrow band and RRF is rank-only. GPT-4o reads the query and each
// candidate together (a cross-encoder-style judgment) and scores 0–100 how well
// the segment actually matches the query's meaning. We reorder by that score and
// expose it as `similarity` (0–1) so the UI's colour tiers finally sit on a
// meaningful scale. Best-effort: any failure falls back to the RRF order.
const RERANK_PROMPT = `אתה מדרג רלוונטיות בחיפוש. תקבל שאילתת חיפוש ורשימת קטעי תמלול ממוספרים בעברית.
לכל קטע תן ציון שלם בין 0 ל-100: עד כמה הקטע באמת רלוונטי *במשמעות* לשאילתה — 100 = בדיוק על הנושא שחיפשו, 0 = לא קשור כלל. אל תתגמל הופעה מקרית של מילה; דרג לפי התוכן.
החזר JSON תקין בלבד במבנה: { "scores": [{ "index": <מספר הקטע>, "score": <0-100> }] } — ציון לכל הקטעים שקיבלת, בלי markdown ובלי הסברים.`;

// Exported for the search inside one lesson, which asks the same question of a
// smaller pool. `limit` is how many survive; the library-wide search keeps 30.
//
// The candidates go to the model in batches asked at the same time (QA
// 2026-11-29 §1): one call over 40 whole chunks was ~16,000 words and most of a
// search's 5–18 seconds. Each candidate is still scored on its own against the
// query, on the same 0–100 scale, so the batches' scores sort together; the
// wait is now the slowest batch, not the sum. Same words in, same cost.
// Five a batch: measured against ten, the slowest batch came back in ~1.5s
// rather than ~2s, for the same words in all.
export const RERANK_BATCH = 5;

const scoreBatch = async (query, batch) => {
  const list = batch
    .map((r, i) => `${i + 1}. ${r.content.split(/\s+/).slice(0, RERANK_PREVIEW_WORDS).join(" ")}`)
    .join("\n\n");
  const response = await openai.chat.completions.create({
    model: GPT_MODEL,
    messages: [
      { role: "system", content: RERANK_PROMPT },
      { role: "user", content: `שאילתה: ${query}\n\nקטעים:\n${list}` },
    ],
    response_format: { type: "json_object" },
  });
  const scores = parseRerankScores(completionJson(response, "searchHybrid/rerank"));
  // If NOTHING parsed (the model returned an unexpected shape), don't zero these
  // results — throw so the caller falls back to the RRF/cosine order.
  if (scores.size === 0) throw new Error("rerank returned no usable scores");
  return scores;
};

export const rerankByRelevance = async (query, rows, limit = SEARCH_LIMIT) => {
  if (rows.length === 0) return rows;
  const batches = [];
  for (let start = 0; start < rows.length; start += RERANK_BATCH) batches.push(rows.slice(start, start + RERANK_BATCH));
  const batchScores = await Promise.all(batches.map((batch) => scoreBatch(query, batch)));
  // Back to one { index → score } over the whole list, 1-based as before.
  const scoreByIndex = new Map();
  batchScores.forEach((scores, b) => {
    for (const [index, score] of scores) scoreByIndex.set(b * RERANK_BATCH + index, score);
  });

  // Overwrite `similarity` with the LLM relevance (0–1) — a far better colour
  // signal than raw cosine. A row the model didn't score falls back to its
  // cosine (never 0). Keep the cosine under `cosine` for reference.
  const scored = rows.map((r, i) => {
    const score = scoreByIndex.get(i + 1);
    const relevance = Number.isFinite(score) ? score / 100 : null;
    return {
      ...r,
      cosine: r.similarity,
      similarity: relevance ?? r.similarity ?? 0,
    };
  });
  scored.sort((a, b) => b.similarity - a.similarity);
  // Drop near-zero / irrelevant hits so the list isn't padded with 0% noise.
  return scored.filter((r) => r.similarity >= RELEVANCE_FLOOR).slice(0, limit);
};

// Pull { index → score } out of whatever shape GPT-4o returned. Tolerates the
// array forms ({scores|results|data: [{index,score}]} or a bare array) and the
// object-map form ({ "1": 80, ... }). Field-name variants are accepted too.
const parseRerankScores = (parsed) => {
  const arr =
    (Array.isArray(parsed) && parsed) ||
    (Array.isArray(parsed?.scores) && parsed.scores) ||
    (Array.isArray(parsed?.results) && parsed.results) ||
    (Array.isArray(parsed?.data) && parsed.data) ||
    null;

  const map = new Map();
  if (arr) {
    for (const s of arr) {
      const idx = Number(s.index ?? s.i ?? s.id ?? s.idx);
      const score = Number(s.score ?? s.relevance ?? s.rating ?? s.value);
      if (Number.isFinite(idx) && Number.isFinite(score)) map.set(idx, score);
    }
    return map;
  }

  // Object-map fallback: { "1": 80, "2": 65 } possibly nested under `scores`.
  const obj = parsed?.scores && typeof parsed.scores === "object" ? parsed.scores : parsed;
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const idx = Number(k);
      const score = Number(v);
      if (Number.isFinite(idx) && Number.isFinite(score)) map.set(idx, score);
    }
  }
  return map;
};

// creator_name and media_type ride along so a result can say who said it — a
// title alone does not tell "פרשת שופטים" by one rav from the same title by
// another — and label the name מרצה or מחבר the way the archive card does.
const SELECT_COLS = `
  c.media_id, c.chunk_index, c.start_time, c.end_time, c.content,
  m.title AS media_title, m.creator_name, m.media_type`;

// Visibility predicate, shared by all three modes — and now with every other
// read of media in the application, which is why it comes from lib/permissions.js
// rather than being defined here. A chunk is searchable when its media item is
// published, or when the caller may see drafts. The boolean is a bound parameter
// rather than string-built SQL so the query text stays identical for every caller
// and stays in the plan cache.
//
// CRITICAL for hybrid: this has to sit INSIDE each ranking CTE, not only in the
// final SELECT. The CTEs take the top FUSE_DEPTH candidates first — filtering
// afterwards would let hidden chunks consume candidate slots and silently hand
// a student a shorter, worse-ranked list rather than an equivalent one. That
// remains true of whatever condition the shared predicate grows next.
const VISIBLE = visibleMediaSql;

const searchKeyword = async (query, scope) => {
  const result = await pool.query(
    `SELECT
       ${SELECT_COLS},
       ts_headline('simple', c.content, plainto_tsquery('simple', $1),
         'MaxWords=20, MinWords=5') AS headline
     FROM transcript_chunks c
     JOIN media_items m ON c.media_id = m.id
     WHERE to_tsvector('simple', c.content) @@ plainto_tsquery('simple', $1)
       AND ${VISIBLE("$2", "m", "$3")}
     ORDER BY ts_rank(to_tsvector('simple', c.content), plainto_tsquery('simple', $1)) DESC
     LIMIT ${SEARCH_LIMIT}`,
    [query, scope.courses, scope.drafts]
  );
  return result.rows;
};

// ── Widening the vector index's candidate pool ──────────────────────────────
//
// The HNSW index (010) is walked first and the visibility WHERE is applied to
// what it returns — pgvector filters AFTER the index scan, which yields at most
// hnsw.ef_search rows (default 40). For a student whose visible set is a small
// part of the library, most of those nearest neighbours are then filtered out,
// and semantic/hybrid returned far fewer than SEARCH_LIMIT rows: the "hidden
// rows consume candidate slots" problem the comment on VISIBLE describes, one
// level lower.
//
// SET LOCAL needs a transaction, hence a client of its own rather than
// pool.query. LOCAL so the setting dies with the transaction and never leaks to
// the next user of the pooled connection. ef_search exists in every pgvector
// with HNSW (0.5+); the iterative scans of 0.8 would be the fuller answer, but
// naming that setting on an older server is an error, not a no-op.
const VECTOR_EF_SEARCH = 400;

export const withWideVectorScan = (run) =>
  withTransaction(async (client) => {
    await client.query(`SET LOCAL hnsw.ef_search = ${VECTOR_EF_SEARCH}`);
    return run(client);
  });

const searchSemantic = async (query, scope) => {
  const queryVector = await queryVectorFor(query);
  const result = await withWideVectorScan((client) => client.query(
    `SELECT
       ${SELECT_COLS},
       LEFT(c.content, ${SEMANTIC_SNIPPET_CHARS}) AS headline,
       1 - (c.embedding <=> $1::vector) AS similarity
     FROM transcript_chunks c
     JOIN media_items m ON c.media_id = m.id
     WHERE c.embedding IS NOT NULL
       AND ${VISIBLE("$2", "m", "$3")}
     ORDER BY c.embedding <=> $1::vector
     LIMIT ${SEARCH_LIMIT}`,
    [queryVector, scope.courses, scope.drafts]
  ));
  return result.rows;
};

// ── The hybrid statement, across every lesson the caller may see ────────────
//
// Shared by this library-wide search and the archive chat's retrieval
// (../discussion/archive.js): the same two rankings, the same visibility inside
// each, the same fusion. Each caller chooses only what it reads back for each
// fused chunk (`columns`, over `c` = transcript_chunks and `m` = media_items)
// and how many (`limit`). The search inside ONE lesson
// (../discussion/retrieval.js) is a different statement — it ranks a
// materialized lesson rather than the vector index — and is not built here.
//
// $1 = query text (FTS), $2 = query embedding (vector), $3 = visible courses,
// $4 = whose drafts. Each CTE ranks its own top FUSE_DEPTH; the FULL OUTER JOIN
// unions the two id sets and RRF sums the reciprocal ranks. Both CTEs join
// media_items solely to apply the visibility predicate — inside each ranking,
// for the reason on VISIBLE above.
/**
 * @param {string} columns  the SELECT list for each fused chunk
 * @param {number} limit    how many fused chunks, best first
 */
export const hybridSearchSql = (columns, limit) => `WITH kw AS (
       SELECT c.id,
         row_number() OVER (
           ORDER BY ts_rank(to_tsvector('simple', c.content), plainto_tsquery('simple', $1)) DESC
         ) AS rank
       FROM transcript_chunks c
       JOIN media_items m ON c.media_id = m.id
       WHERE to_tsvector('simple', c.content) @@ plainto_tsquery('simple', $1)
         AND ${VISIBLE("$3", "m", "$4")}
       ORDER BY rank
       LIMIT ${FUSE_DEPTH}
     ),
     vec AS (
       SELECT c.id,
         row_number() OVER (ORDER BY c.embedding <=> $2::vector) AS rank
       FROM transcript_chunks c
       JOIN media_items m ON c.media_id = m.id
       WHERE c.embedding IS NOT NULL
         AND ${VISIBLE("$3", "m", "$4")}
       ORDER BY c.embedding <=> $2::vector
       LIMIT ${FUSE_DEPTH}
     ),
     fused AS (
       SELECT
         COALESCE(kw.id, vec.id) AS id,
         COALESCE(1.0 / (${RRF_K} + kw.rank), 0) +
         COALESCE(1.0 / (${RRF_K} + vec.rank), 0) AS score
       FROM kw FULL OUTER JOIN vec ON kw.id = vec.id
     )
     SELECT
       ${columns}
     FROM fused f
     JOIN transcript_chunks c ON c.id = f.id
     JOIN media_items m ON c.media_id = m.id
     ORDER BY f.score DESC
     LIMIT ${limit}`;

// What a library search result carries. ts_headline highlights the FTS terms
// (semantic-only hits simply have no terms to highlight, which is fine).
const HYBRID_COLS = `${SELECT_COLS},
       ts_headline('simple', c.content, plainto_tsquery('simple', $1),
         'MaxWords=20, MinWords=5') AS headline,
       1 - (c.embedding <=> $2::vector) AS similarity`;

// ── Caches (QA 2026-11-29 §1) ───────────────────────────────────────────────
//
// A query's embedding is the same every time, and asking OpenAI for it took up
// to 2.7s; a search typed again within ten minutes — the reader going back, a
// second reader — answers from memory. In this process only, at most `max`
// entries, the least recently used out first.
const TEN_MINUTES = 10 * 60 * 1000;
const lruCache = (max, ttlMs) => {
  const entries = new Map();
  return {
    get(key) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      entries.delete(key);
      if (Date.now() - hit.at > ttlMs) return undefined;
      entries.set(key, hit);
      return hit.value;
    },
    set(key, value) {
      entries.delete(key);
      entries.set(key, { value, at: Date.now() });
      if (entries.size > max) entries.delete(entries.keys().next().value);
    },
    clear() { entries.clear(); },
  };
};
const embeddingCache = lruCache(500, TEN_MINUTES);
const resultCache = lruCache(200, TEN_MINUTES);
export const clearSearchCaches = () => { embeddingCache.clear(); resultCache.clear(); };

// "  אלול " and "אלול" are one search.
/** @param {string} query */
export const normalizeQuery = (query) => query.trim().replace(/\s+/g, " ");

/** @param {string} query */
const queryVectorFor = async (query) => {
  const cached = embeddingCache.get(query);
  if (cached) return cached;
  const vector = toVectorLiteral(await embedQuery(query));
  embeddingCache.set(query, vector);
  return vector;
};

// ── A lesson's own details (QA 2026-11-29 §2) ───────────────────────────────
//
// The chunks are the transcript, and a lesson with none — not transcribed yet,
// or a recording whose title says what it is about — could not be found at
// all. This matches the title, the description, the lecturer and the tag names:
// every word of the query as a whole word (the 'simple' FTS of migration 056),
// or the whole query inside any of them (ILIKE, for a prefix or part of a
// phrase — Hebrew has no stemmer). The visibility rule is the archive's own.
// A row in the search's shape, with no chunk and no time: it opens the lesson
// at its start. `similarity` is null — there is no score to show for it.
const META_LIMIT = 10;
/** @param {string} query */
const likePattern = (query) => `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export const searchMetadata = async (query, scope) => {
  const result = await pool.query(
    `SELECT m.id AS media_id, NULL::int AS chunk_index, NULL::float AS start_time, NULL::float AS end_time,
            COALESCE(NULLIF(m.description, ''), m.title) AS content,
            m.title AS media_title, m.creator_name, m.media_type,
            COALESCE(NULLIF(LEFT(m.description, ${SEMANTIC_SNIPPET_CHARS}), ''), m.title) AS headline,
            NULL::float AS similarity
       FROM media_items m
      WHERE ${VISIBLE("$3", "m", "$4")}
        AND (
          to_tsvector('simple', COALESCE(m.title, '') || ' ' || COALESCE(m.description, '') || ' ' || COALESCE(m.creator_name, ''))
            @@ plainto_tsquery('simple', $1)
          OR m.title ILIKE $2 OR m.description ILIKE $2 OR m.creator_name ILIKE $2
          OR EXISTS (SELECT 1 FROM media_tags mt JOIN tags t ON t.id = mt.tag_id
                      WHERE mt.media_id = m.id AND t.name ILIKE $2)
        )
      ORDER BY (m.title ILIKE $2) DESC, m.created_at DESC, m.id DESC
      LIMIT ${META_LIMIT}`,
    [query, likePattern(query), scope.courses, scope.drafts]
  );
  return result.rows;
};

// The two lists as one, by reciprocal rank (the same k as the chunk fusion):
// a lesson matched by its details sits beside the passages, the first of each
// side level with the other's first. A lesson already present through one of
// its passages is not listed a second time — the passage says more.
export const mergeWithMetadata = (chunkRows, metaRows, limit = SEARCH_LIMIT) => {
  const present = new Set(chunkRows.map((r) => r.media_id));
  const scored = [
    ...chunkRows.map((row, i) => ({ row, score: 1 / (RRF_K + i + 1), order: i * 2 })),
    ...metaRows
      .filter((r) => !present.has(r.media_id))
      .map((row, i) => ({ row, score: 1 / (RRF_K + i + 1), order: i * 2 + 1 })),
  ];
  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.slice(0, limit).map((s) => s.row);
};

const searchHybrid = async (query, scope, timing) => {
  // Three things that need nothing from each other start together: the query's
  // embedding, the details match, and the widened-scan transaction — whose
  // BEGIN and SET LOCAL are two round trips to the database that used to wait
  // for the embedding. Only the ranking statement itself waits for the vector.
  // If the embedding fails, the transaction rolls back with it.
  let t = performance.now();
  const vectorPromise = queryVectorFor(query).then((v) => { timing.embed = performance.now() - t; return v; });
  const metaPromise = searchMetadata(query, scope).then((rows) => { timing.meta = performance.now() - t; return rows; });
  const resultPromise = withWideVectorScan(async (client) => client.query(
    hybridSearchSql(HYBRID_COLS, CANDIDATE_LIMIT),
    [query, await vectorPromise, scope.courses, scope.drafts]
  ));
  const [result, metaRows] = await Promise.all([resultPromise, metaPromise]);
  timing.db = performance.now() - t;

  // Rerank the candidates with GPT-4o for true relevance ordering + scoring.
  // Best-effort: if the LLM call/parse fails, return the RRF order untouched so
  // search never breaks (those rows keep their cosine `similarity`).
  t = performance.now();
  let chunks;
  try {
    chunks = await rerankByRelevance(query, result.rows);
  } catch (err) {
    logger.warn(`[BE:svc] searchHybrid rerank failed (non-fatal) — ${err.message}`);
    chunks = result.rows.slice(0, SEARCH_LIMIT);
  }
  timing.rerank = performance.now() - t;
  return mergeWithMetadata(chunks, metaRows);
};

// A cached answer is served only after its lessons are asked again whether
// this reader may see them — one short query — so a lesson unpublished or
// moved out of a course within the ten minutes drops out at once.
const stillVisible = async (rows, scope) => {
  const ids = [...new Set(rows.map((r) => r.media_id))];
  if (ids.length === 0) return rows;
  const { rows: visible } = await pool.query(
    `SELECT m.id FROM media_items m WHERE m.id = ANY($1::int[]) AND ${VISIBLE("$2", "m", "$3")}`,
    [ids, scope.courses, scope.drafts]
  );
  const keep = new Set(visible.map((r) => r.id));
  return rows.filter((r) => keep.has(r.media_id));
};

/** @param {number|undefined} ms */
const fmt = (ms) => (ms === undefined ? "-" : `${ms.toFixed(0)}ms`);

export const searchTranscripts = async (rawQuery, mode = "hybrid", scope = { courses: [], drafts: [] }) => {
  const query = normalizeQuery(rawQuery);
  const started = performance.now();
  /** @type {{ embed?: number, meta?: number, db?: number, rerank?: number }} */
  const timing = {};
  const key = `${mode}|${JSON.stringify(scope.courses)}|${JSON.stringify(scope.drafts)}|${query}`;

  let rows;
  let cache = "miss";
  const cached = resultCache.get(key);
  if (cached) {
    cache = "hit";
    rows = await stillVisible(cached, scope);
  } else if (mode === "keyword" || mode === "semantic") {
    const t = performance.now();
    const [main, metaRows] = await Promise.all([
      mode === "keyword" ? searchKeyword(query, scope) : searchSemantic(query, scope),
      searchMetadata(query, scope),
    ]);
    timing.db = performance.now() - t;
    rows = mergeWithMetadata(main, metaRows);
  } else {
    rows = await searchHybrid(query, scope, timing);
  }
  if (!cached) resultCache.set(key, rows);

  // One line, the stages apart — the query's length, never its words.
  logger.debug(
    `[BE:svc] search mode=${mode} qLen=${query.length} cache=${cache} rows=${rows.length} ` +
    `embed=${fmt(timing.embed)} meta=${fmt(timing.meta)} db=${fmt(timing.db)} rerank=${fmt(timing.rerank)} ` +
    `total=${fmt(performance.now() - started)}`
  );
  return rows;
};
