import "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp } from "../app.js";
import { pool } from "../db/pool.js";
import { stubPoolQuery } from "./setup.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { llmQueue } from "../queue/llmQueue.js";

// Where the archive's date filter starts (the owner, 2026-12-16): the local day
// of the oldest lesson the caller may see.

after(async () => {
  await Promise.allSettled([transcriptionQueue.close(), llmQueue.close()]);
});

const app = createApp();
const STUDENT = { id: 13, email: "s@example.com", role: "student", is_active: true };
const cookie = `token=${jwt.sign({ id: STUDENT.id, email: STUDENT.email, role: STUDENT.role }, process.env.JWT_SECRET, { expiresIn: "1h" })}`;

const ask = async (earliest) => {
  const stub = stubPoolQuery(pool, (text) => {
    if (/AS earliest/.test(text)) return { rows: [{ earliest }] };
    if (/FROM users/i.test(text)) return { rows: [STUDENT] };
    if (/FROM enrollments/i.test(text)) return { rows: [{ course_id: 4 }] };
    return { rows: [] };
  });
  try {
    const res = await request(app).get("/api/media/date-range").set("Cookie", cookie);
    return { res, query: stub.calls.find((c) => /AS earliest/.test(c.text)) };
  } finally {
    stub.restore();
  }
};

test("answers with the oldest visible lesson's day", async () => {
  const { res } = await ask("2024-03-05");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { earliest: "2024-03-05" });
});

test("an archive with nothing visible has no start", async () => {
  const { res } = await ask(null);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { earliest: null });
});

// A student must not learn from the calendar that an older draft exists.
test("measures only what the caller may see, on the day the filter compares", async () => {
  const { query } = await ask("2024-03-05");
  assert.match(query.text, /is_published/);
  assert.match(query.text, /Asia\/Jerusalem/);
  assert.deepEqual(query.params[0], [4]);
});
