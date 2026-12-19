import "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createApp } from "../app.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { llmQueue } from "../queue/llmQueue.js";

after(async () => {
  await Promise.allSettled([transcriptionQueue.close(), llmQueue.close()]);
});

// QA 2026-11-29 §6: an /api path nothing answers was Express's HTML page.
const app = createApp();

test("an unknown /api path answers JSON 404 with ROUTE_NOT_FOUND", async () => {
  const res = await request(app).get("/api/does-not-exist");
  assert.equal(res.status, 404);
  assert.match(res.headers["content-type"], /application\/json/);
  assert.deepEqual(res.body, { message: "Route not found", code: "ROUTE_NOT_FOUND" });
});

test("a missing verb on a real resource is JSON too", async () => {
  const res = await request(app).delete("/api/does-not-exist/7");
  assert.equal(res.status, 404);
  assert.equal(res.body.code, "ROUTE_NOT_FOUND");
});

test("the catch-all does not swallow real routes", async () => {
  const health = await request(app).get("/health");
  assert.notEqual(health.status, 404);
});
