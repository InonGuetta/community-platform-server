import "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp } from "../app.js";
import { pool } from "../db/pool.js";
import { stubPoolQuery } from "./setup.js";
import { notificationEmail } from "../lib/mailer.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { llmQueue } from "../queue/llmQueue.js";

// Filling a course by the dozen: several students, a pasted list of them, and
// lessons that are in the archive already.

after(async () => {
  await Promise.allSettled([transcriptionQueue.close(), llmQueue.close()]);
});

const app = createApp();
const OWNER = { id: 10, email: "owner@example.com", role: "lecturer", is_active: true };
const OTHER = { id: 11, email: "other@example.com", role: "lecturer", is_active: true };
const ADMIN = { id: 12, email: "admin@example.com", role: "admin", is_active: true };
const COURSE = { id: 4, title: "גמרא", lecturer_id: OWNER.id, is_active: true };
const cookieFor = (u) => `token=${jwt.sign({ id: u.id, email: u.email, role: u.role }, process.env.JWT_SECRET, { expiresIn: "1h" })}`;

const as = async (caller, method, path, body, { enrolled = [], people = [], moved = [], addable = [] } = {}) => {
  const notices = [];
  const db = stubPoolQuery(pool, (text, params) => {
    if (/INSERT INTO notifications/.test(text)) {
      notices.push({ to: params[0], type: params[1], payload: JSON.parse(params[2]) });
      return { rows: [] };
    }
    if (/INSERT INTO enrollments/.test(text)) return { rows: enrolled.map((student_id) => ({ student_id })) };
    if (/WITH ORDINALITY AS q/.test(text)) return { rows: people };
    if (/UPDATE media_items/.test(text)) return { rows: moved };
    if (/m\.course_id IS NULL/.test(text)) return { rows: addable };
    if (/FROM media_items m JOIN courses/.test(text)) {
      return { rows: [{ id: 7, title: "שיעור", media_type: "audio", uploader_id: 10, course_id: 4, is_published: true, course_title: "גמרא" }] };
    }
    if (/SELECT student_id FROM enrollments/.test(text)) return { rows: [{ student_id: 13 }] };
    if (/FROM courses c LEFT JOIN users/.test(text)) return { rows: [COURSE] };
    if (/FROM users/.test(text)) return { rows: [caller] };
    return { rows: [] };
  });
  try {
    const req = request(app)[method](path).set("Cookie", cookieFor(caller));
    const res = await (body ? req.send(body) : req);
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); // the notice is not awaited
    return { res, notices, find: (re) => db.calls.find((c) => re.test(c.text)) };
  } finally {
    db.restore();
  }
};

test("several students join at once, and only those who joined are told", async () => {
  const { res, notices, find } = await as(OWNER, "post", "/api/courses/4/students/bulk", { studentIds: [13, 14, 15] }, { enrolled: [13, 15] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { enrolled: 2, skipped: 1 });
  assert.deepEqual(notices, [{ to: [13, 15], type: "course_enrolled", payload: { courseId: 4, courseTitle: "גמרא" } }]);
  const { text } = find(/INSERT INTO enrollments/);
  assert.match(text, /ON CONFLICT \(student_id, course_id\) DO NOTHING/);
  assert.match(text, /u\.is_active = TRUE AND u\.id IS DISTINCT FROM c\.lecturer_id/);
});

test("none of it is open to a lecturer of another course, and nothing is written", async () => {
  for (const [method, path, body] of [
    ["post", "students/bulk", { studentIds: [13] }],
    ["post", "students/match", { entries: ["דוד"] }],
    ["get", "addable-lessons", undefined],
    ["post", "lessons", { mediaIds: [7] }],
  ]) {
    const { res, find } = await as(OTHER, method, `/api/courses/4/${path}`, body);
    assert.equal(res.status, 403, path);
    assert.equal(find(/INSERT INTO enrollments|UPDATE media_items|WITH ORDINALITY|m\.course_id IS NULL/), undefined, path);
  }
});

test("a pasted list is answered line by line, with addresses masked", async () => {
  const row = (n, id, in_course = false) => ({ n, id, display_name: `אדם ${id}`, email: `person${id}@example.com`, in_course });
  const { res } = await as(
    OWNER, "post", "/api/courses/4/students/match",
    { entries: ["person1@example.com", " דוד   כהן ", "משה", "אין כזה"] },
    { people: [row(1, 1), row(2, 2, true), row(3, 3), row(3, 4)] }
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, [
    { entry: "person1@example.com", status: "found", user: { id: 1, display_name: "אדם 1", email: "pe***@example.com" } },
    { entry: "דוד כהן", status: "enrolled" },
    { entry: "משה", status: "ambiguous" },
    { entry: "אין כזה", status: "unknown" },
  ]);
});

test("a list that is not one is refused", async () => {
  for (const entries of [undefined, [], [""], [5], ["x".repeat(256)], Array(201).fill("א")]) {
    const { res } = await as(OWNER, "post", "/api/courses/4/students/match", { entries });
    assert.equal(res.status, 400);
  }
});

test("a lecturer is offered, and may file, only their own lessons; an admin any", async () => {
  for (const [caller, uploader] of [[OWNER, 10], [ADMIN, null]]) {
    const listed = await as(caller, "get", "/api/courses/4/addable-lessons?q=50%25", undefined, { addable: [{ id: 7 }] });
    assert.deepEqual(listed.res.body, { items: [{ id: 7 }], hasMore: false });
    const read = listed.find(/m\.course_id IS NULL/);
    assert.equal(read.params[0], uploader);
    assert.equal(read.params[1], "%50\\%%");

    const added = await as(caller, "post", "/api/courses/4/lessons", { mediaIds: [7, 8] }, { moved: [{ id: 7, is_published: false }] });
    assert.deepEqual(added.res.body, { added: 1, skipped: 1 });
    const write = added.find(/UPDATE media_items/);
    assert.equal(write.params[2], uploader);
    assert.match(write.text, /m\.course_id IS NULL/);
    // Nothing published joined, so nobody is told.
    assert.deepEqual(added.notices, []);
  }
});

test("one notice for several lessons, the ordinary one for a single lesson", async () => {
  const moved = [{ id: 7, is_published: true }, { id: 8, is_published: true }, { id: 9, is_published: false }];
  const many = await as(OWNER, "post", "/api/courses/4/lessons", { mediaIds: [7, 8, 9] }, { moved });
  assert.deepEqual(many.notices, [{ to: [13], type: "new_lesson", payload: { lessonCount: 2, courseId: 4, courseTitle: "גמרא" } }]);
  const mail = notificationEmail("new_lesson", many.notices[0].payload, "he");
  assert.match(mail.subject, /2 שיעורים חדשים/);
  assert.match(mail.text, /\/my-courses\/4/);

  const one = await as(OWNER, "post", "/api/courses/4/lessons", { mediaIds: [7] }, { moved: moved.slice(0, 1) });
  assert.equal(one.notices.length, 1);
  assert.equal(one.notices[0].payload.mediaId, 7);
});
