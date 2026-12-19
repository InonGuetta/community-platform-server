import "./setup.js";
import { stubPoolQuery } from "./setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import { pool } from "../db/pool.js";
import { openai } from "../services/transcripts/gpt.js";
import { correctHebrewText, fixHebrewTranscript, keepsTheText } from "../services/transcripts/hebrew.js";

const text = (n, word = "מילה") => Array.from({ length: n }, (_, i) => `${word}${i}`).join(" ");
const countOf = (s) => s.trim().split(/\s+/).length;

// `answer(source)` is what the model returns for a batch.
const withModel = async (answer, fn) => {
  const original = openai.chat.completions.create;
  const sizes = [];
  openai.chat.completions.create = async (params) => {
    const source = params.messages.at(-1).content;
    sizes.push(countOf(source));
    const reply = answer(source);
    return { model: "m", usage: {}, choices: [{ finish_reason: "stop", message: { content: reply } }] };
  };
  // The metered client records each call.
  const db = stubPoolQuery(pool, (sql) => (/edited_text FROM transcripts/.test(sql) ? { rows: [{ edited_text: text(2000) }] } : { rows: [] }));
  try {
    return await fn({ sizes, db });
  } finally {
    await new Promise((resolve) => setImmediate(resolve));
    db.restore();
    openai.chat.completions.create = original;
  }
};

test("a correction keeps the length; a summary does not", () => {
  assert.ok(keepsTheText(text(1000), text(1000)));
  assert.ok(keepsTheText(text(413), text(380)));
  // The two lessons it happened to.
  assert.equal(keepsTheText(text(2011), text(224)), false);
  assert.equal(keepsTheText(text(3810), text(1611)), false);
  assert.equal(keepsTheText(text(100), text(300)), false);
});

test("a faithful correction is used as it is, batch by batch", async () => {
  await withModel((s) => s.replaceAll("מילה", "תורה"), async ({ sizes }) => {
    const out = await correctHebrewText(text(3000));
    assert.equal(countOf(out), 3000);
    assert.doesNotMatch(out, /מילה/);
    assert.deepEqual(sizes, [2500, 500]);
  });
});

test("a batch that came back as a summary is asked again in halves, in order", async () => {
  await withModel((s) => (countOf(s) > 1000 ? "סיכום קצר" : s), async ({ sizes }) => {
    const source = text(2000);
    assert.equal(await correctHebrewText(source), source);
    assert.deepEqual(sizes, [2000, 1000, 1000]);
  });
});

test("when even a small batch is summarised, nothing is written over the transcript", async () => {
  await withModel(() => "סיכום קצר", async ({ db }) => {
    await assert.rejects(() => fixHebrewTranscript(46), /rewrote the text/);
    assert.equal(db.calls.some((c) => /UPDATE transcripts/.test(c.text)), false);
  });
});
