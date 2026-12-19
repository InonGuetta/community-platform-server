import "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { createApp } from "../app.js";
import { pool } from "../db/pool.js";
import { stubPoolQuery } from "./setup.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { llmQueue } from "../queue/llmQueue.js";

// "׳–׳›׳•׳¨ ׳׳•׳×׳™" on the sign-in form: checked is 30 days, unchecked ends with the
// browser, and absent ג€” any other client ג€” keeps the 7 days it always had. The
// cookie and the token must agree, and a password change must not turn one
// kind of session into the other.

after(async () => {
  await Promise.all([transcriptionQueue.close(), llmQueue.close()]);
});
const app = createApp();
const DAY = 24 * 60 * 60;

const ROW = {
  id: 8, email: "r@example.com", role: "student", is_active: true,
  password_hash: bcrypt.hashSync("correct-horse", 4),
};

const signIn = async (body) => {
  const s = stubPoolQuery(pool, (text) => (/FROM users WHERE email=\$1/.test(text) ? { rows: [ROW] } : { rows: [] }));
  try {
    return await request(app).post("/api/auth/login").send({ email: ROW.email, password: "correct-horse", ...body });
  } finally {
    s.restore();
  }
};

const tokenCookie = (res) => (res.headers["set-cookie"] || []).find((c) => c.startsWith("token="));
const tokenOf = (cookie) => jwt.decode(cookie.split(";")[0].slice("token=".length));
const maxAgeOf = (cookie) => {
  const m = /Max-Age=(\d+)/.exec(cookie);
  return m ? Number(m[1]) : null;
};

test("checked: a 30-day cookie and a 30-day token", async () => {
  const res = await signIn({ remember: true });
  assert.equal(res.status, 200);
  const cookie = tokenCookie(res);
  assert.equal(maxAgeOf(cookie), 30 * DAY);
  const token = tokenOf(cookie);
  assert.equal(token.exp - token.iat, 30 * DAY);
  assert.equal(token.rem, true);
});

test("unchecked: a cookie that ends with the browser, and a token that still expires in 7 days", async () => {
  const res = await signIn({ remember: false });
  assert.equal(res.status, 200);
  const cookie = tokenCookie(res);
  assert.equal(maxAgeOf(cookie), null, "no Max-Age");
  assert.ok(!/Expires=/.test(cookie), "no Expires either");
  const token = tokenOf(cookie);
  assert.equal(token.exp - token.iat, 7 * DAY);
  assert.equal(token.rem, false);
});

test("absent: the 7 days it always was, and nothing written into the token", async () => {
  const res = await signIn({});
  assert.equal(res.status, 200);
  const cookie = tokenCookie(res);
  assert.equal(maxAgeOf(cookie), 7 * DAY);
  const token = tokenOf(cookie);
  assert.equal(token.exp - token.iat, 7 * DAY);
  assert.ok(!("rem" in token));
});

test("anything but a boolean is refused, before the password is checked", async () => {
  const res = await signIn({ remember: "yes" });
  assert.equal(res.status, 400);
  assert.equal(tokenCookie(res), undefined);
});

test("a password change keeps the kind of session it was", async () => {
  for (const remember of [true, false, undefined]) {
    const claims = { id: ROW.id, email: ROW.email, role: ROW.role, ...(remember !== undefined && { rem: remember }) };
    const cookie = `token=${jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: "1h" })}`;
    const s = stubPoolQuery(pool, (text) => {
      if (/FROM users WHERE id=\$1 AND is_active=TRUE/.test(text)) return { rows: [{ ...ROW, password_changed_at: null }] };
      if (/password_hash/.test(text) && /^\s*SELECT/i.test(text)) return { rows: [ROW] };
      return { rows: [{ id: ROW.id }], rowCount: 1 };
    });
    try {
      const res = await request(app)
        .post("/api/auth/change-password")
        .set("Cookie", cookie)
        .send({ currentPassword: "correct-horse", newPassword: "a-new-long-password-1" });
      assert.equal(res.status, 200, `remember=${remember}: ${JSON.stringify(res.body)}`);
      const issued = tokenCookie(res);
      const expected = remember === true ? 30 * DAY : remember === false ? null : 7 * DAY;
      assert.equal(maxAgeOf(issued), expected, `remember=${remember}`);
      assert.equal(tokenOf(issued).rem, remember);
    } finally {
      s.restore();
    }
  }
});
