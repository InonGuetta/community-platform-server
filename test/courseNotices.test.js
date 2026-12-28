import "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp } from "../app.js";
import { pool } from "../db/pool.js";
import { stubPoolQuery } from "./setup.js";
import { MAX_ANNOUNCEMENT_CHARS } from "../lib/validate.js";
import { notificationEmail } from "../lib/mailer.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { llmQueue } from "../queue/llmQueue.js";

// Who is told when their place in a course changes (NOTIF-10), a lecturer's
// message to a whole course (CRS-9), and a lesson taken out of one (CRS-8) —
// each asked of the server as every role.

after(async () => {
  await Promise.allSettled([transcriptionQueue.close(), llmQueue.close()]);
});

const app = createApp();

const OWNER = { id: 10, email: "owner@example.com", role: "lecturer", is_active: true, display_name: "הרב לוי" };
const OTHER = { id: 11, email: "other@example.com", role: "lecturer", is_active: true };
const ADMIN = { id: 12, email: "admin@example.com", role: "admin", is_active: true };
const STUDENT = { id: 13, email: "student@example.com", role: "student", is_active: true };
const COURSE = { id: 4, title: "גמרא", lecturer_id: OWNER.id, is_active: true };

const cookieFor = (user) =>
  `token=${jwt.sign({ id: user.id, email: user.email, role: user.role }, process.env.JWT_SECRET, { expiresIn: "1h" })}`;

// One request as `caller`. `notices` is every notification written, as
// { to, type, payload }; `after` is the course as an UPDATE left it.
const as = async (caller, method, path, body, { roster = [13, 14], updated = COURSE, inCourse = true, storeFails = false } = {}) => {
  const notices = [];
  let changed = false;
  const db = stubPoolQuery(pool, (text, params) => {
    if (/INSERT INTO notifications/i.test(text)) {
      if (storeFails) throw new Error("the database is away");
      notices.push({ to: params[0], type: params[1], payload: JSON.parse(params[2]) });
      return { rows: params[0].map((id) => ({ user_id: id, email: null, mail: false, sms_to: null })) };
    }
    if (/INSERT INTO courses/i.test(text)) { changed = true; return { rows: [{ id: COURSE.id }] }; }
    if (/UPDATE courses/i.test(text)) { changed = true; return { rows: [{ id: COURSE.id }] }; }
    if (/UPDATE media_items/i.test(text)) return { rows: inCourse ? [{ id: 7 }] : [] };
    if (/INSERT INTO enrollments|DELETE FROM enrollments/i.test(text)) return { rows: [{ id: 1 }] };
    if (/SELECT student_id FROM enrollments/i.test(text)) return { rows: roster.map((id) => ({ student_id: id })) };
    if (/SELECT role FROM users/i.test(text)) return { rows: [{ role: "lecturer" }] };
    if (/FROM courses/i.test(text)) return { rows: [changed ? updated : COURSE] };
    if (/FROM users/i.test(text)) return { rows: [caller] };
    return { rows: [] };
  });
  try {
    const res = await request(app)[method](path).set("Cookie", cookieFor(caller)).send(body);
    await new Promise((resolve) => setImmediate(resolve)); // the notice is not awaited by the answer
    return { res, notices, calls: db.calls };
  } finally {
    db.restore();
  }
};

// ── A place in a course ─────────────────────────────────────────────────────

test("a student added to a course, or taken off it, is told", async () => {
  const added = await as(OWNER, "post", "/api/courses/4/students", { studentId: 13 });
  assert.equal(added.res.status, 201);
  assert.deepEqual(added.notices, [{ to: [13], type: "course_enrolled", payload: { courseId: 4, courseTitle: "גמרא" } }]);

  const removed = await as(OWNER, "delete", "/api/courses/4/students/13");
  assert.equal(removed.res.status, 200);
  assert.deepEqual(removed.notices, [{ to: [13], type: "course_removed", payload: { courseId: 4, courseTitle: "גמרא" } }]);
});

test("a lecturer is told an admin gave them a course — once, and not of their own doing", async () => {
  const toOther = { ...COURSE, lecturer_id: OTHER.id };
  const created = await as(ADMIN, "post", "/api/courses", { title: "x", lecturerId: OTHER.id }, { updated: toOther });
  assert.deepEqual(created.notices.map((n) => [n.to, n.type]), [[[OTHER.id], "course_assigned"]]);

  const moved = await as(ADMIN, "put", "/api/courses/4", { lecturerId: OTHER.id }, { updated: toOther });
  assert.deepEqual(moved.notices.map((n) => [n.to, n.type]), [[[OTHER.id], "course_assigned"]]);

  // The form sends the lecturer with every save.
  const saved = await as(ADMIN, "put", "/api/courses/4", { title: "y", lecturerId: OWNER.id });
  assert.deepEqual(saved.notices, []);
  const detached = await as(ADMIN, "put", "/api/courses/4", { lecturerId: null }, { updated: { ...COURSE, lecturer_id: null } });
  assert.deepEqual(detached.notices, []);

  // A lecturer opening their own course; an admin taking one themselves.
  assert.deepEqual((await as(OWNER, "post", "/api/courses", { title: "x" })).notices, []);
  const own = await as(ADMIN, "put", "/api/courses/4", { lecturerId: ADMIN.id }, { updated: { ...COURSE, lecturer_id: ADMIN.id } });
  assert.deepEqual(own.notices, []);
});

// ── A message to the course ─────────────────────────────────────────────────

test("a course's lecturer, or an admin, writes to all of its students", async () => {
  for (const caller of [OWNER, ADMIN]) {
    const { res, notices, calls } = await as(caller, "post", "/api/courses/4/announcements", { message: "  אין שיעור מחר  " });
    assert.equal(res.status, 201, caller.email);
    assert.deepEqual(res.body, { sent: 2 });
    assert.deepEqual(notices[0].to, [13, 14]);
    assert.equal(notices[0].type, "course_announcement");
    assert.equal(notices[0].payload.message, "אין שיעור מחר");
    assert.equal(notices[0].payload.senderName, caller.display_name ?? null);
    const audience = calls.find((c) => /SELECT student_id FROM enrollments/i.test(c.text));
    assert.deepEqual(audience.params, [4, caller.id], "of this course, but not the writer");
  }
});

test("a colleague and a student write to nobody", async () => {
  for (const caller of [OTHER, STUDENT]) {
    const { res, notices } = await as(caller, "post", "/api/courses/4/announcements", { message: "שלום" });
    assert.equal(res.status, 403, caller.email);
    assert.deepEqual(notices, []);
  }
});

test("an empty message, one too long, and a course with nobody in it are refused", async () => {
  for (const message of [undefined, "", "   ", 7, "א".repeat(MAX_ANNOUNCEMENT_CHARS + 1)]) {
    const { res, notices } = await as(OWNER, "post", "/api/courses/4/announcements", { message });
    assert.equal(res.status, 400);
    assert.deepEqual(notices, []);
  }
  const nobody = await as(OWNER, "post", "/api/courses/4/announcements", { message: "שלום" }, { roster: [] });
  assert.equal(nobody.res.status, 400);
});

test("a message that was not stored is not reported as sent", async () => {
  const { res } = await as(ADMIN, "post", "/api/courses/4/announcements", { message: "שלום" }, { storeFails: true });
  assert.equal(res.status, 500);
});

test("the message reaches the mail as text, a line for a line", () => {
  const mail = notificationEmail("course_announcement", {
    courseId: 4, courseTitle: "גמרא", senderName: "לוי", message: "שורה <b>אחת</b>\n\nשורה שתיים",
  });
  assert.doesNotMatch(mail.html, /<b>אחת/);
  assert.match(mail.html, /<p>שורה שתיים<\/p>/);
  assert.match(mail.text, /\/my-courses\/4$/);
});

test("a join request's mail opens that course's requests", () => {
  const mail = notificationEmail("course_join_request", { courseId: 4, courseTitle: "גמרא", requesterName: "דנה" });
  assert.match(mail.text, /\/my-courses\/4\?requests=1$/);
});

test("the message box stops where the server's limit is", async () => {
  const source = await readFile(new URL("../../community-platform-client/src/utilities/constant.js", import.meta.url), "utf8");
  const match = /MAX_ANNOUNCEMENT_CHARS = (\d+);/.exec(source);
  assert.ok(match, "the client's MAX_ANNOUNCEMENT_CHARS was not found — moved or renamed?");
  assert.equal(Number(match[1]), MAX_ANNOUNCEMENT_CHARS);
});

// ── A lesson out of the course ──────────────────────────────────────────────

test("a lesson leaves its course as a draft, whoever uploaded it", async () => {
  for (const caller of [OWNER, ADMIN]) {
    const { res, calls } = await as(caller, "delete", "/api/courses/4/lessons/7");
    assert.equal(res.status, 200, caller.email);
    const update = calls.find((c) => /UPDATE media_items/i.test(c.text));
    // Published with no course is open to every student: the two go together.
    assert.match(update.text, /course_id = NULL[\s\S]*is_published = FALSE/);
    assert.match(update.text, /WHERE id = \$1 AND course_id = \$2/, "only a lesson of this course");
    assert.deepEqual(update.params.map(Number), [7, 4]);
  }
});

test("a colleague and a student take nothing out, and a lesson of another course is a 404", async () => {
  for (const caller of [OTHER, STUDENT]) {
    const { res, calls } = await as(caller, "delete", "/api/courses/4/lessons/7");
    assert.equal(res.status, 403, caller.email);
    assert.ok(!calls.some((c) => /UPDATE media_items/i.test(c.text)));
  }
  assert.equal((await as(OWNER, "delete", "/api/courses/4/lessons/7", undefined, { inCourse: false })).res.status, 404);
});
