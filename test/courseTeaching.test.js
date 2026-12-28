import "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp } from "../app.js";
import { pool } from "../db/pool.js";
import { stubPoolQuery, stubPoolConnect } from "./setup.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { llmQueue } from "../queue/llmQueue.js";

// What "הקורסים שלי" offers whoever teaches, asked of the server directly — the
// screen hides a button, and only this refuses the request behind it: a student
// opens no course, a lecturer opens one in their own name only, and what is
// waiting in a course is told to its own lecturer (or an admin) alone.

after(async () => {
  await Promise.allSettled([transcriptionQueue.close(), llmQueue.close()]);
});

const app = createApp();

const OWNER = { id: 10, email: "owner@example.com", role: "lecturer", is_active: true };
const OTHER = { id: 11, email: "other@example.com", role: "lecturer", is_active: true };
const ADMIN = { id: 12, email: "admin@example.com", role: "admin", is_active: true };
const STUDENT = { id: 13, email: "student@example.com", role: "student", is_active: true };

const COURSE = {
  id: 4, title: "גמרא", lecturer_id: OWNER.id, is_active: true,
  join_code: "ABC234", pending_join_count: 2, oldest_join_request_at: "2026-12-01T10:00:00Z", student_count: 7, media_count: 3,
};

const cookieFor = (user) =>
  `token=${jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET, { expiresIn: "1h" })}`;

// One request as `caller`; answers with the response and every statement sent.
const as = async (caller, method, path, body) => {
  const db = stubPoolQuery(pool, (text) => {
    if (/INSERT INTO courses/i.test(text)) return { rows: [{ id: COURSE.id }] };
    if (/SELECT role FROM users/i.test(text)) return { rows: [{ role: "lecturer" }] };
    if (/FROM courses/i.test(text)) return { rows: [COURSE] };
    if (/FROM users/i.test(text)) return { rows: [caller] };
    return { rows: [] };
  });
  try {
    const res = await request(app)[method](path).set("Cookie", cookieFor(caller)).send(body);
    return { res, calls: db.calls };
  } finally {
    db.restore();
  }
};

const inserted = (calls) => calls.find((c) => /INSERT INTO courses/i.test(c.text));

test("a student cannot create a course, in their own name or another's", async () => {
  for (const body of [{ title: "x" }, { title: "x", lecturerId: STUDENT.id }, { title: "x", lecturerId: OWNER.id }]) {
    const { res, calls } = await as(STUDENT, "post", "/api/courses", body);
    assert.equal(res.status, 403);
    assert.equal(inserted(calls), undefined, "nothing was written");
  }
});

test("a lecturer's course is in their own name, whoever the request names", async () => {
  for (const body of [{ title: "x" }, { title: "x", lecturerId: OTHER.id }, { title: "x", lecturerId: null }]) {
    const { res, calls } = await as(OWNER, "post", "/api/courses", body);
    assert.equal(res.status, 201);
    assert.equal(inserted(calls).params[2], OWNER.id, JSON.stringify(body));
  }
});

test("an admin's course is in the name they chose", async () => {
  for (const lecturerId of [ADMIN.id, OTHER.id]) {
    const { res, calls } = await as(ADMIN, "post", "/api/courses", { title: "x", lecturerId });
    assert.equal(res.status, 201);
    assert.equal(inserted(calls).params[2], lecturerId);
  }
});

test("how many wait to join is told to the course's lecturer and an admin only", async () => {
  for (const [caller, sees] of [[OWNER, true], [ADMIN, true], [OTHER, false], [STUDENT, false]]) {
    for (const path of ["/api/courses", "/api/courses/4"]) {
      const { res } = await as(caller, "get", path);
      assert.equal(res.status, 200);
      const course = Array.isArray(res.body) ? res.body[0] : res.body;
      assert.equal("pending_join_count" in course, sees, `${caller.email} ${path} pending_join_count`);
      assert.equal("oldest_join_request_at" in course, sees, `${caller.email} ${path} oldest_join_request_at`);
      assert.equal("join_code" in course, sees, `${caller.email} ${path} join_code`);
      // How many study in it is its lecturer's too; that it exists is everyone's.
      assert.equal("student_count" in course, sees, `${caller.email} ${path} student_count`);
      assert.equal(course.media_count, 3);
    }
  }
});

test("a course's queue, roster and report answer nobody but its lecturer or an admin", async () => {
  const doors = [
    ["get", "/api/courses/4/join-requests"],
    ["post", "/api/courses/4/join-requests/31/approve"],
    ["post", "/api/courses/4/join-requests/31/reject"],
    ["get", "/api/courses/4/students"],
    ["get", "/api/courses/4/report"],
  ];
  for (const caller of [OTHER, STUDENT]) {
    for (const [method, path] of doors) {
      const { res, calls } = await as(caller, method, path);
      assert.equal(res.status, 403, `${caller.email} ${method} ${path}`);
      assert.ok(!calls.some((c) => /^\s*(UPDATE|INSERT|DELETE)/i.test(c.text)), "nothing was written");
    }
  }
  for (const caller of [OWNER, ADMIN]) {
    const { res } = await as(caller, "get", "/api/courses/4/join-requests");
    assert.equal(res.status, 200, caller.email);
  }
});

// ── Deleting and closing ────────────────────────────────────────────────────

// A published lesson with no course is the general library, open to every
// student — so what the delete does to the lessons is the point here.
const remove = async (caller, { inUse, exists = true } = {}) => {
  const queries = stubPoolQuery(pool, (text) => {
    if (/FROM courses/i.test(text)) return { rows: exists ? [COURSE] : [] };
    if (/FROM users/i.test(text)) return { rows: [caller] };
    return { rows: [] };
  });
  const tx = stubPoolConnect(pool, (text) => {
    if (/FOR UPDATE/i.test(text)) return { rows: [{ id: COURSE.id }] };
    if (/AS in_use/i.test(text)) return { rows: [{ in_use: inUse }] };
    if (/UPDATE media_items/i.test(text)) return { rows: [], rowCount: 3 };
    return { rows: [], rowCount: 1 };
  });
  try {
    const res = await request(app).delete("/api/courses/4").set("Cookie", cookieFor(caller));
    return { res, sent: tx.calls.map((c) => c.text.trim()) };
  } finally {
    queries.restore();
    tx.restore();
  }
};
const indexOf = (sent, pattern) => sent.findIndex((text) => pattern.test(text));

test("deleting a course turns its lessons into drafts first, in the same transaction", async () => {
  const { res, sent } = await remove(ADMIN, { inUse: true });
  assert.equal(res.status, 200);
  assert.equal(res.body.lessonsUnpublished, 3);
  const drafts = indexOf(sent, /UPDATE media_items SET is_published = FALSE WHERE course_id = \$1/);
  const deleted = indexOf(sent, /^DELETE FROM courses/);
  assert.ok(drafts > indexOf(sent, /^BEGIN$/), "inside the transaction");
  assert.ok(drafts < deleted, "while the lessons still name the course");
  assert.ok(deleted < indexOf(sent, /^COMMIT$/));
});

test("a lecturer deletes their own empty course, and is refused one in use", async () => {
  assert.equal((await remove(OWNER, { inUse: false })).res.status, 200);

  const { res, sent } = await remove(OWNER, { inUse: true });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "COURSE_NOT_EMPTY");
  assert.equal(indexOf(sent, /^(DELETE|UPDATE)/), -1, "nothing was changed");
  assert.ok(sent.includes("ROLLBACK"));
});

test("a colleague and a student delete nothing, empty or not", async () => {
  for (const caller of [OTHER, STUDENT]) {
    const { res, sent } = await remove(caller, { inUse: false });
    assert.equal(res.status, 403, caller.email);
    assert.deepEqual(sent, []);
  }
});

test("closing and reopening a course is its lecturer's or an admin's", async () => {
  for (const [caller, status] of [[OWNER, 200], [ADMIN, 200], [OTHER, 403], [STUDENT, 403]]) {
    const queries = stubPoolQuery(pool, (text) => {
      if (/UPDATE courses/i.test(text)) return { rows: [{ id: 4 }] };
      if (/FROM courses/i.test(text)) return { rows: [COURSE] };
      if (/FROM users/i.test(text)) return { rows: [caller] };
      return { rows: [] };
    });
    try {
      const res = await request(app).put("/api/courses/4").set("Cookie", cookieFor(caller)).send({ isActive: false });
      assert.equal(res.status, status, caller.email);
      const update = queries.calls.find((c) => /UPDATE courses/i.test(c.text));
      assert.equal(update?.params[3], status === 200 ? false : undefined);
    } finally {
      queries.restore();
    }
  }
});

test("an enrolled student still follows a closed course, and is told it is closed", async () => {
  const queries = stubPoolQuery(pool, (text) => {
    if (/SELECT course_id FROM enrollments/i.test(text)) return { rows: [{ course_id: 4 }] };
    if (/FROM media_items/i.test(text) && !/FROM courses/i.test(text)) return { rows: [{ id: 1, title: "שיעור", media_type: "audio" }] };
    if (/FROM courses/i.test(text)) return { rows: [{ ...COURSE, is_active: false }] };
    if (/FROM users/i.test(text)) return { rows: [STUDENT] };
    return { rows: [] };
  });
  try {
    const res = await request(app).get("/api/courses/4/lessons").set("Cookie", cookieFor(STUDENT));
    assert.equal(res.status, 200);
    assert.equal(res.body.course.is_active, false);
    assert.equal(res.body.lessons.length, 1);
    assert.equal("join_code" in res.body.course, false);
  } finally {
    queries.restore();
  }
});
