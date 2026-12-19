import "./setup.js";
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { stubPoolQuery, stubPoolConnect } from "./setup.js";

// QA 2026-11-29 §1 and §2 — the library search:
//   §1 it took 5–18s, nearly all of it one GPT-4o rerank over ~16,000 words and
//      a fresh embedding every time. The rerank is now batched and asked at
//      once, the embedding and a repeated search are remembered for ten
//      minutes, and a remembered answer is checked for visibility again.
//   §2 a lesson with no transcript could not be found by its title, its
//      description, its lecturer or its tags.
// OpenAI is a local fake (the SDK reads OPENAI_BASE_URL); nothing leaves.

const calls = { embeddings: 0, chats: [] };
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url.endsWith("/embeddings")) {
      calls.embeddings += 1;
      res.end(JSON.stringify({ object: "list", data: [{ object: "embedding", index: 0, embedding: [0.25, -0.5] }], model: "x", usage: { prompt_tokens: 1, total_tokens: 1 } }));
      return;
    }
    // A rerank batch: every candidate it was sent scores 80.
    const user = JSON.parse(body).messages.find((m) => m.role === "user").content;
    const count = (user.match(/^\d+\. /gm) || []).length;
    calls.chats.push(count);
    const scores = Array.from({ length: count }, (_, i) => ({ index: i + 1, score: 80 }));
    res.end(JSON.stringify({
      id: "x", object: "chat.completion", created: 0, model: "gpt-4o",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ scores }) } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
after(() => server.close());

const { pool } = await import("../db/pool.js");
const {
  searchTranscripts, mergeWithMetadata, normalizeQuery, clearSearchCaches, RERANK_BATCH,
} = await import("../services/transcripts/search.js");

const SCOPE = { courses: [5], drafts: [] };
const chunk = (id, media) => ({ id, media_id: media, chunk_index: 0, start_time: 12, end_time: 20, content: `קטע ${id}`, similarity: 0.5 });
const BOOK_245 = { media_id: 245, chunk_index: null, start_time: null, end_time: null, content: "גלגולי נשמות ותיקונים", media_title: "שבתאי צבי חזר בגלגול", similarity: null };

beforeEach(() => {
  clearSearchCaches();
  calls.embeddings = 0;
  calls.chats = [];
});

// The pool as one search sees it: the details match, the hybrid statement (on
// its own client, inside the widened-scan transaction) and the visibility
// re-check of a remembered answer.
const withDb = async ({ meta = [], chunks = [], visible = null }, run) => {
  const sent = [];
  const q = stubPoolQuery(pool, (text, params) => {
    sent.push({ text, params });
    if (/FROM media_items m\s+WHERE m\.id = ANY/i.test(text)) {
      return { rows: (visible ?? params[0]).map((id) => ({ id })) };
    }
    if (/media_tags mt JOIN tags/i.test(text)) return { rows: meta };
    return { rows: [] };
  });
  const c = stubPoolConnect(pool, (text) => (/\bfused\b/.test(text) ? { rows: chunks } : { rows: [] }));
  try {
    return await run(sent, c.calls);
  } finally {
    q.restore();
    c.restore();
  }
};

test("a lesson found only by its details comes back, in the search's shape, with no time", async () => {
  await withDb({ meta: [BOOK_245] }, async () => {
    const rows = await searchTranscripts("שבתאי צבי", "hybrid", SCOPE);
    assert.deepEqual(rows.map((r) => r.media_id), [245]);
    assert.equal(rows[0].start_time, null);
    assert.equal(rows[0].similarity, null);
  });
});

test("the details match reads title, description, lecturer and tags, under the archive's visibility", async () => {
  await withDb({}, async (sent) => {
    await searchTranscripts("גלגולי נשמות", "hybrid", SCOPE);
    const meta = sent.find(({ text }) => /media_tags mt JOIN tags/i.test(text));
    assert.ok(meta, "the details were searched");
    for (const field of ["m.title ILIKE", "m.description ILIKE", "m.creator_name ILIKE", "t.name ILIKE"]) {
      assert.ok(meta.text.includes(field), field);
    }
    assert.match(meta.text, /is_published/);
    assert.deepEqual(meta.params, ["גלגולי נשמות", "%גלגולי נשמות%", [5], []]);
  });
});

test("a % or _ typed into the search is a character, not a wildcard", async () => {
  await withDb({}, async (sent) => {
    await searchTranscripts("100%_", "keyword", SCOPE);
    const meta = sent.find(({ text }) => /media_tags mt JOIN tags/i.test(text));
    assert.equal(meta.params[1], "%100\\%\\_%");
  });
});

test("transcript passages still come back beside the details, the passage first when it is the same lesson", async () => {
  const chunks = [chunk(1, 197), chunk(2, 245)];
  await withDb({ meta: [BOOK_245], chunks }, async () => {
    const rows = await searchTranscripts("תשובה", "hybrid", SCOPE);
    assert.deepEqual(rows.map((r) => [r.media_id, r.start_time]), [[197, 12], [245, 12]]);
  });
});

test("the rerank goes out in batches asked at once", async () => {
  const chunks = Array.from({ length: 25 }, (_, i) => chunk(i + 1, 197));
  await withDb({ chunks }, async () => {
    const rows = await searchTranscripts("אלול", "hybrid", SCOPE);
    const expected = Array.from({ length: Math.ceil(25 / RERANK_BATCH) }, (_, i) => Math.min(RERANK_BATCH, 25 - i * RERANK_BATCH));
    assert.deepEqual([...calls.chats].sort(), expected.sort(), `batches of ${RERANK_BATCH}`);
    assert.ok(RERANK_BATCH < 25, "more than one batch");
    assert.equal(rows.length, 25);
    assert.ok(rows.every((r) => r.similarity === 0.8), "every candidate kept its own score");
  });
});

test("the same search again: no embedding, no rerank, no hybrid statement — only the visibility check", async () => {
  await withDb({ chunks: [chunk(1, 197)] }, async () => {
    await searchTranscripts("אלול", "hybrid", SCOPE);
  });
  assert.equal(calls.embeddings, 1);
  await withDb({ chunks: [chunk(1, 197)] }, async (sent, clientCalls) => {
    const rows = await searchTranscripts("  אלול  ", "hybrid", SCOPE);
    assert.equal(rows.length, 1);
    assert.equal(calls.embeddings, 1, "the embedding was remembered");
    assert.equal(calls.chats.length, 1, "the rerank was not asked again");
    assert.equal(clientCalls.filter(({ text }) => /\bfused\b/.test(text)).length, 0);
    assert.ok(sent.some(({ text }) => /WHERE m\.id = ANY/.test(text)), "visibility was asked again");
  });
});

test("a remembered answer drops a lesson the reader can no longer see", async () => {
  await withDb({ chunks: [chunk(1, 197), chunk(2, 300)] }, async () => {
    await searchTranscripts("תשובה", "hybrid", SCOPE);
  });
  await withDb({ visible: [197] }, async () => {
    const rows = await searchTranscripts("תשובה", "hybrid", SCOPE);
    assert.deepEqual(rows.map((r) => r.media_id), [197]);
  });
});

test("another reader's scope is another search", async () => {
  await withDb({ chunks: [chunk(1, 197)] }, async () => {
    await searchTranscripts("אלול", "hybrid", SCOPE);
    await searchTranscripts("אלול", "hybrid", { courses: null, drafts: null });
  });
  assert.equal(calls.chats.length, 2);
});

test("mergeWithMetadata interleaves by rank and keeps the limit", () => {
  const merged = mergeWithMetadata([chunk(1, 1), chunk(2, 2)], [{ media_id: 9 }, { media_id: 1 }, { media_id: 8 }], 3);
  assert.deepEqual(merged.map((r) => r.media_id), [1, 9, 2]);
});

test("normalizeQuery trims and joins the spaces", () => {
  assert.equal(normalizeQuery("  איך   מתקנים נשמה "), "איך מתקנים נשמה");
});
