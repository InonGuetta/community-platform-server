import "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "fs/promises";
import { pool } from "../db/pool.js";
import { stubPoolQuery } from "./setup.js";
import { llmQueue } from "../queue/llmQueue.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { requestAiAction, runAiAction, AI_ACTIONS } from "../services/transcripts/aiActions.js";
import { AI_ACTION_STALE_MINUTES } from "../services/transcripts/claims.js";
import { badRequest } from "../lib/AppError.js";
import { triggerPipeline } from "../services/transcripts/pipeline.js";

// "תיקון עברית" and "כותרות משנה" as queued work (PRD PIPE-5): the request
// claims and queues, the worker runs and records. Redis is replaced by a stub
// on llmQueue.add; the database by the usual pool stub.

after(async () => {
  await Promise.all([transcriptionQueue.close(), llmQueue.close()]);
});

const originalAdd = llmQueue.add.bind(llmQueue);
const withQueue = async (add, fn) => {
  llmQueue.add = add;
  try {
    return await fn();
  } finally {
    llmQueue.add = originalAdd;
  }
};

const db = ({ hasText = true, claimed = true } = {}) =>
  stubPoolQuery(pool, (text) => {
    if (/AS has_text|AS has_chunks/.test(text)) return { rows: [{ has_text: hasText, has_chunks: hasText }] };
    if (/SET hebrew_fix_status = 'queued'|SET headings_status = 'queued'/.test(text)) {
      return { rows: claimed ? [{ media_id: 9, hebrew_fix_status: "queued", headings_status: "queued" }] : [] };
    }
    return { rows: [] };
  });

test("a request claims the action and queues one job, by name", async () => {
  const stub = db();
  const added = [];
  try {
    const row = await withQueue(async (...args) => { added.push(args); return { id: 1 }; }, () => requestAiAction(9, "hebrewFix"));
    assert.equal(row.hebrew_fix_status, "queued");
    assert.deepEqual(added, [["hebrew-fix", { mediaId: 9 }, { attempts: 1 }]]);
    const claim = stub.calls.find((c) => /SET hebrew_fix_status = 'queued'/.test(c.text));
    assert.match(claim.text, /hebrew_fix_status IN \('queued', 'running'\).* IS NOT TRUE/s, "not while queued or running");
    assert.match(claim.text, new RegExp(`INTERVAL '${AI_ACTION_STALE_MINUTES} minutes'`), "unless the claim is stale");
  } finally {
    stub.restore();
  }
});

test("a second press while it runs is a 409, and nothing is queued", async () => {
  const stub = db({ claimed: false });
  let queued = false;
  try {
    const err = await withQueue(async () => { queued = true; }, () => requestAiAction(9, "headings")).catch((e) => e);
    assert.equal(err.statusCode, 409);
    assert.equal(err.code, "ALREADY_QUEUED");
    assert.equal(queued, false);
  } finally {
    stub.restore();
  }
});

test("nothing to work on is refused at once — before any claim", async () => {
  const stub = db({ hasText: false });
  try {
    const err = await withQueue(async () => ({}), () => requestAiAction(9, "hebrewFix")).catch((e) => e);
    assert.equal(err.statusCode, 400);
    assert.equal(err.code, "NO_TRANSCRIPT_TEXT");
    assert.equal(stub.calls.some((c) => /_status = 'queued'/.test(c.text)), false);
  } finally {
    stub.restore();
  }
});

// Otherwise the button says "already running" about work that never started.
test("a queue that refuses the job releases the claim and answers 503", async () => {
  const stub = db();
  try {
    const err = await withQueue(async () => { throw new Error("connection refused"); }, () => requestAiAction(9, "hebrewFix")).catch((e) => e);
    assert.equal(err.statusCode, 503);
    assert.ok(stub.calls.some((c) => /SET hebrew_fix_status = NULL/.test(c.text)), "the claim was released");
  } finally {
    stub.restore();
  }
});

test("the worker records running, then done", async () => {
  const stub = stubPoolQuery(pool, () => ({ rows: [] }));
  // AI_ACTIONS is frozen one level deep; each action's own object is not, so
  // its work can be replaced here and put back.
  const original = AI_ACTIONS.headings.run;
  AI_ACTIONS.headings.run = async () => {};
  try {
    await runAiAction(9, "headings");
    const statuses = stub.calls.map((c) => c.text.match(/headings_status = '(\w+)'/)?.[1]).filter(Boolean);
    assert.deepEqual(statuses, ["running", "done"]);
  } finally {
    AI_ACTIONS.headings.run = original;
    stub.restore();
  }
});

test("a failure records 'error' with the AppError's code, and rethrows", async () => {
  const stub = stubPoolQuery(pool, (text) => {
    // The Hebrew correction's own first read: no transcript row.
    if (/SELECT edited_text FROM transcripts/.test(text)) return { rows: [] };
    return { rows: [] };
  });
  try {
    const err = await runAiAction(9, "hebrewFix").catch((e) => e);
    assert.equal(err.statusCode, 404);
    const record = stub.calls.find((c) => /SET hebrew_fix_status = 'error'/.test(c.text));
    assert.deepEqual(record.params, [9, "TRANSCRIPT_NOT_FOUND"]);
  } finally {
    stub.restore();
  }
});

test("a failure that is not the user's records no message", async () => {
  const stub = stubPoolQuery(pool, (text) => {
    if (/SELECT edited_text FROM transcripts/.test(text)) throw new Error("socket hang up");
    return { rows: [] };
  });
  try {
    await runAiAction(9, "hebrewFix").catch(() => {});
    const record = stub.calls.find((c) => /SET hebrew_fix_status = 'error'/.test(c.text));
    assert.deepEqual(record.params, [9, null]);
  } finally {
    stub.restore();
  }
  assert.ok(badRequest("x").expose, "AppError is the one kind whose code is stored");
});

// Bull leaves a named job with no matching processor waiting for ever, so the
// worker must register one for every action — checked on its source, because
// running it needs Redis.
test("the LLM worker has a processor for every action's job name", async () => {
  const source = await readFile(new URL("../queue/workers/llmWorker.js", import.meta.url), "utf8");
  assert.match(source, /for \(const \[name, action\] of Object\.entries\(AI_ACTIONS\)\)/);
  assert.match(source, /llmQueue\.process\(action\.jobName,/);
  assert.match(source, /runAiAction\(mediaId,/);
  assert.deepEqual(Object.values(AI_ACTIONS).map((a) => a.jobName).sort(), ["book-scan", "hebrew-fix", "key-point-headings"]);
});

// ── A book scan and a summary never run on one book at once (PRD PIPE-14) ──
// The scan replaces the chunks a summary reads, and queues its own summary under
// the fixed job id — which a summary already live would swallow, leaving the
// scanned text never summarised. Each refuses while the other runs.

const originalGetJob = llmQueue.getJob.bind(llmQueue);
const withSummaryJob = async (state, fn) => {
  llmQueue.getJob = async () => (state ? { getState: async () => state } : null);
  try {
    return await fn();
  } finally {
    llmQueue.getJob = originalGetJob;
  }
};
const pdfBook = () =>
  stubPoolQuery(pool, (text) => {
    if (/FROM media_items/.test(text)) return { rows: [{ id: 9, media_type: "text", s3_key: "local/a.pdf" }] };
    if (/SET book_scan_status = 'queued'/.test(text)) return { rows: [{ media_id: 9, book_scan_status: "queued" }] };
    return { rows: [] };
  });

test("a scan is refused while a summary of the book is queued or being written", async () => {
  for (const state of ["waiting", "active", "delayed"]) {
    const stub = pdfBook();
    let queued = false;
    try {
      const err = await withSummaryJob(state, () => withQueue(async () => { queued = true; }, () => requestAiAction(9, "bookScan"))).catch((e) => e);
      assert.equal(err.code, "ALREADY_QUEUED", state);
      assert.equal(queued, false);
      assert.ok(!stub.calls.some((c) => /book_scan_status = 'queued'|INSERT/.test(c.text)), "nothing claimed, no row written");
    } finally {
      stub.restore();
    }
  }
});

test("a scan goes ahead when the book's last summary has finished", async () => {
  for (const state of [null, "completed", "failed"]) {
    const stub = pdfBook();
    const added = [];
    try {
      await withSummaryJob(state, () => withQueue(async (...args) => { added.push(args[0]); return { id: 1 }; }, () => requestAiAction(9, "bookScan")));
      assert.deepEqual(added, ["book-scan"], String(state));
      const sent = stub.calls.map((c) => c.text);
      const row = sent.findIndex((sql) => /INSERT INTO transcripts .* NULL/.test(sql));
      assert.ok(row >= 0 && row < sent.findIndex((sql) => /book_scan_status = 'queued'/.test(sql)), "a book with no row gets one, before the claim");
    } finally {
      stub.restore();
    }
  }
});

test("a summary is refused while the book is being scanned, and nothing is reset", async () => {
  const stub = stubPoolQuery(pool, (text) => {
    if (/FROM media_items/.test(text)) return { rows: [{ id: 9, media_type: "text", s3_key: "local/a.pdf" }] };
    if (/book_scan_status IN/.test(text)) return { rows: [{ "?column?": 1 }] };
    return { rows: [] };
  });
  let queued = false;
  try {
    const err = await withSummaryJob(null, () => withQueue(async () => { queued = true; }, () => triggerPipeline(9))).catch((e) => e);
    assert.equal(err.code, "ALREADY_QUEUED");
    assert.equal(queued, false);
    const check = stub.calls.find((c) => /book_scan_status IN/.test(c.text));
    assert.match(check.text, new RegExp(`INTERVAL '${AI_ACTION_STALE_MINUTES} minutes'`), "a scan abandoned long ago does not block it");
    assert.ok(!stub.calls.some((c) => /status ?= ?'pending'/.test(c.text)), "the row is not set back to pending");
  } finally {
    stub.restore();
  }
});
