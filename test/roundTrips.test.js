import { stubPoolQuery } from "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp } from "../app.js";
import { pool, keepConnectionsWarm } from "../db/pool.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { llmQueue } from "../queue/llmQueue.js";

// How many times the busiest requests wait for the database. The answer is the
// same either way, so nothing else would fail if one went back to asking one
// question after another — every page would just open more slowly.

after(async () => {
  await Promise.all([transcriptionQueue.close(), llmQueue.close()]);
});

const app = createApp();
const ADMIN = { id: 1, email: "admin@example.org", role: "admin" };
const cookie = (user) => `token=${jwt.sign({ id: user.id, role: user.role }, process.env.JWT_SECRET)}`;

test("GET /auth/me reads the user once, and keeps the password's date to itself", async () => {
  const calls = [];
  stubPoolQuery(pool, (text) => {
    calls.push(text);
    return { rows: [{ ...ADMIN, locale: "he", phone_e164: null, password_changed_at: new Date(0) }] };
  });
  const res = await request(app).get("/api/auth/me").set("Cookie", cookie(ADMIN));
  assert.equal(res.status, 200);
  assert.equal(res.body.email, ADMIN.email);
  assert.equal(calls.length, 1);
  assert.ok(!("password_changed_at" in res.body));
  assert.ok(!("phone_e164" in res.body));
});

test("GET /auth/me refuses a deactivated user, and a token older than the password", async () => {
  stubPoolQuery(pool, () => ({ rows: [] }));
  assert.equal((await request(app).get("/api/auth/me").set("Cookie", cookie(ADMIN))).status, 401);

  stubPoolQuery(pool, () => ({ rows: [{ ...ADMIN, password_changed_at: new Date(Date.now() + 60_000) }] }));
  assert.equal((await request(app).get("/api/auth/me").set("Cookie", cookie(ADMIN))).status, 401);
});

test("the admin's bell asks its three questions together", async () => {
  let open = 0;
  let most = 0;
  stubPoolQuery(pool, async (text) => {
    if (/is_active=TRUE/i.test(text)) return { rows: [ADMIN] };
    open += 1;
    most = Math.max(most, open);
    await new Promise((resolve) => setTimeout(resolve, 20));
    open -= 1;
    return { rows: [{ count: 3 }] };
  });
  const res = await request(app).get("/api/notifications").set("Cookie", cookie(ADMIN));
  assert.equal(res.status, 200);
  assert.equal(res.body.pendingRoleRequests, 3);
  assert.equal(most, 3);
});

test("keepConnectionsWarm raises the pool's floor and opens that many at once", async () => {
  const before = pool.options.min;
  let open = 0;
  let most = 0;
  stubPoolQuery(pool, async () => {
    open += 1;
    most = Math.max(most, open);
    await new Promise((resolve) => setTimeout(resolve, 10));
    open -= 1;
    return { rows: [] };
  });
  try {
    await keepConnectionsWarm(4);
    assert.equal(pool.options.min, 4);
    assert.equal(most, 4);
  } finally {
    pool.options.min = before;
  }
});
