import "./setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { pool } from "../db/pool.js";
import { stubPoolConnect, stubPoolQuery } from "./setup.js";
import { setUserPassword, createResetLinkFor } from "../services/servicesUsers.js";
import { setPassword, sendResetLink } from "../controllers/controllersUsers.js";
import { ERROR_CODES } from "../lib/AppError.js";

// An admin gives a member a way back in: a new password, or a reset link by mail.

const ADMIN_ID = 1;
const MEMBER = { id: 5, email: "member@example.com", role: "student", locale: "he", is_active: true, has_password: true };

const answer = (user) => (text) => (/FROM users WHERE id=/i.test(text) ? { rows: user ? [user] : [] } : { rows: [] });
const writes = (db) => db.calls.filter((c) => /^\s*(UPDATE|INSERT)/i.test(c.text));

const fakeRes = () => ({
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test("the new password is stored hashed, ends open sessions and burns reset links only", async () => {
  const db = stubPoolConnect(pool, answer(MEMBER));
  try {
    await setUserPassword("5", "a new password", ADMIN_ID);
    const [update, burn] = writes(db);
    assert.match(update.text, /password_changed_at=NOW\(\)/);
    assert.equal(update.params[1], 5);
    assert.ok(await bcrypt.compare("a new password", update.params[0]));
    assert.match(burn.text, /UPDATE password_resets/);
    assert.deepEqual(burn.params, [5, "reset"], "a verification link must survive");
  } finally {
    db.restore();
  }
});

test("a lecturer's password can be reset too", async () => {
  const db = stubPoolConnect(pool, answer({ ...MEMBER, role: "lecturer" }));
  try {
    await setUserPassword(5, "a new password", ADMIN_ID);
    assert.equal(writes(db).length, 2);
  } finally {
    db.restore();
  }
});

test("a short or missing password is refused before the database is touched", async () => {
  const db = stubPoolConnect(pool, answer(MEMBER));
  try {
    for (const password of ["short", undefined, { a: 1 }]) {
      await assert.rejects(() => setUserPassword(5, password, ADMIN_ID), { code: ERROR_CODES.WEAK_PASSWORD });
    }
    assert.equal(db.calls.length, 0);
  } finally {
    db.restore();
  }
});

const REFUSED = [
  ["your own account", MEMBER, 5, { statusCode: 400 }],
  ["an account that does not exist", null, ADMIN_ID, { statusCode: 404 }],
  ["another admin", { ...MEMBER, role: "admin" }, ADMIN_ID, { statusCode: 403 }],
  ["a deactivated account", { ...MEMBER, is_active: false }, ADMIN_ID, { statusCode: 400 }],
  ["a provider-only account", { ...MEMBER, has_password: false }, ADMIN_ID, { code: ERROR_CODES.NO_PASSWORD_SET }],
];

for (const [name, user, adminId, expected] of REFUSED) {
  test(`both ways refuse ${name}, writing nothing`, async () => {
    const tx = stubPoolConnect(pool, answer(user));
    const direct = stubPoolQuery(pool, answer(user));
    try {
      await assert.rejects(() => setUserPassword("5", "a new password", adminId), expected);
      await assert.rejects(() => createResetLinkFor("5", adminId), expected);
      assert.deepEqual([...writes(tx), ...writes(direct)], []);
    } finally {
      direct.restore();
      tx.restore();
    }
  });
}

test("neither answer holds the password or the link's token, and an unsent mail says so", async () => {
  const tx = stubPoolConnect(pool, answer(MEMBER));
  const direct = stubPoolQuery(pool, answer(MEMBER));
  try {
    const req = { params: { id: "5" }, body: { password: "a new password" }, user: { id: ADMIN_ID } };
    const set = fakeRes();
    await setPassword(req, set);
    assert.deepEqual(set.body, { id: 5 });

    const link = fakeRes();
    await sendResetLink(req, link);
    // No SMTP in the tests, so nothing went out.
    assert.deepEqual(link.body, { id: 5, sent: false });
    assert.equal(writes(direct)[0].params[3], "reset");
  } finally {
    direct.restore();
    tx.restore();
  }
});
