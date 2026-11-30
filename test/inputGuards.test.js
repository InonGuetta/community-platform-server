import "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp, API_ROUTERS } from "../app.js";
import { pool } from "../db/pool.js";
import { stubPoolQuery } from "./setup.js";
import { optionalId, PG_INT_MAX, MAX_TAG_FILTER_IDS } from "../lib/validate.js";
import * as controllersTranscripts from "../controllers/controllersTranscripts.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { llmQueue } from "../queue/llmQueue.js";

// The guards at the edge of the application: what a request may say, and what it
// may not. Everything here answers 400 — and every one of these used to answer
// 500, or worse, be accepted.
//
// Driven through the real app rather than by calling the guards directly,
// wherever a guard's position in the chain is part of what is being asserted. A
// unit test on validateIntParam would pass just as happily if the middleware were
// mounted on the wrong verb, or after the handler it protects.
//
// Importing app.js reaches servicesAdmin, which constructs the Bull queues, whose
// Redis clients retry on a timer forever against setup.js's dead port. They keep
// the event loop alive, so this file closes what its imports opened.
after(async () => {
  await Promise.allSettled([transcriptionQueue.close(), llmQueue.close()]);
});

const app = createApp();

const asUser = ({ id = 7, role = "lecturer" } = {}) => {
  const token = jwt.sign({ id, email: "u@example.com", role }, process.env.JWT_SECRET, {
    expiresIn: "1h",
  });
  return { token, row: { id, email: "u@example.com", role } };
};

// verifyToken re-reads the user on every request, so an authenticated call always
// spends one query before the handler's own. This answers that one and lets the
// caller decide the rest.
const authed = (rest = () => ({ rows: [] })) => {
  const { token, row } = asUser();
  let call = 0;
  const stub = stubPoolQuery(pool, (text, params) =>
    call++ === 0 ? { rows: [row] } : rest(text, params)
  );
  return { token, stub };
};

// ── Ids that Postgres cannot store ──────────────────────────────────────────
//
// The digit test alone let "99999999999" through, and INT4 then answered "value
// out of range for type integer" — a 500 from the guard whose entire purpose is
// turning a malformed id into a 400. Driven through a real route because
// validateIntParam runs AFTER verifyToken here, and an anonymous probe would get
// a 401 and prove nothing about the id at all.

test("an id past INT4 is refused as a bad request, not left to Postgres", async () => {
  const { token, stub } = authed(() => {
    throw new Error("reached the database with an unstorable id");
  });
  try {
    const res = await request(app)
      .get(`/api/media/${PG_INT_MAX + 1}`)
      .set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Invalid id/);
  } finally {
    stub.restore();
  }
});

test("zero is refused — no SERIAL ever issues it", async () => {
  const { token, stub } = authed(() => {
    throw new Error("spent a query discovering that 0 is not a row");
  });
  try {
    const res = await request(app).get("/api/media/0").set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
  } finally {
    stub.restore();
  }
});

test("an ordinary id still passes the guard", async () => {
  // The other half of the contract: a bound that also rejects real ids would be
  // caught by nothing above.
  const { token, stub } = authed(() => ({
    rows: [{ id: 1, is_published: true, s3_key: "local/x.mp3", title: "x" }],
  }));
  try {
    const res = await request(app).get("/api/media/1").set("Cookie", `token=${token}`);
    assert.notEqual(res.status, 400, "a valid id must not be rejected by the range guard");
  } finally {
    stub.restore();
  }
});

// The same id arrives through the body as well as the path, and a guard on one
// door only is not a guard — hence the shared bound.
test("optionalId applies the same ceiling as the route guard", () => {
  assert.equal(optionalId(PG_INT_MAX, "courseId"), PG_INT_MAX, "the boundary itself is storable");
  assert.throws(() => optionalId(PG_INT_MAX + 1, "courseId"), { statusCode: 400 });
});

// ── transcript_status is not the client's to write ──────────────────────────

test("a status sent in the body never reaches the UPDATE", async () => {
  // The row the ownership check reads, then the transcript UPDATE.
  const calls = [];
  const stub = stubPoolQuery(pool, (text, params) => {
    calls.push({ text, params });
    if (/FROM media_items/i.test(text)) {
      return { rows: [{ id: 5, uploader_id: 7, is_published: true }] };
    }
    return { rows: [{ media_id: 5, status: "pending" }] };
  });

  try {
    const req = {
      user: { id: 7, role: "lecturer" },
      params: { mediaId: "5" },
      body: { editedText: "טקסט מתוקן", status: "done" },
    };
    const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };

    await controllersTranscripts.updateTranscript(req, res);

    const update = calls.find((c) => /UPDATE transcripts/i.test(c.text));
    assert.ok(update, "the edit should still have been written");
    assert.ok(
      update.params.includes("טקסט מתוקן"),
      "the fields a lecturer may edit must still go through"
    );
    assert.ok(
      !update.params.includes("done"),
      "status is the pipeline's to write — a body must never be able to set it"
    );
  } finally {
    stub.restore();
  }
});

// ── A search is billed by size, not only by frequency ───────────────────────

test("an oversized search query is refused before anything is billed", async () => {
  const { token, stub } = authed(() => {
    throw new Error("reached the database for a query that should have been refused");
  });
  try {
    const res = await request(app)
      .get(`/api/transcripts/search?q=${"א".repeat(301)}`)
      .set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /300 characters/);
  } finally {
    stub.restore();
  }
});

test("a repeated q parameter is refused rather than read as an array", async () => {
  // Express turns ?q=a&q=b into an array, which has a .length that means
  // something entirely different from a string's.
  const { token, stub } = authed(() => ({ rows: [] }));
  try {
    const res = await request(app)
      .get("/api/transcripts/search?q=a&q=b")
      .set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
  } finally {
    stub.restore();
  }
});

// There is deliberately no "and an ordinary question still goes through" case
// here. A query that passes the cap continues into embedQuery, which calls
// OpenAI for real — this suite's whole premise is that it needs no database,
// Redis, S3 or API key, and an outbound request in CI would break that for every
// contributor and every fork's pull request. The cap's number is pinned by the
// message assertion above instead, which fails if it is ever tightened.

// ── Donations ───────────────────────────────────────────────────────────────
//
// Both cases below are refused before servicesDonations is reached, which is what
// keeps this test off the network: neither one ever constructs a payment intent.

test("a donation type outside the enum is a 400, not an enum error from Postgres", async () => {
  const { token, stub } = authed(() => {
    throw new Error("reached the database with a type the column cannot hold");
  });
  try {
    const res = await request(app)
      .post("/api/donations/create-intent")
      .set("Cookie", `token=${token}`)
      .send({ type: "sponsorship", amountCents: 500, currency: "ILS" });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /one_time/);
  } finally {
    stub.restore();
  }
});

test("a non-string currency is a 400, not a TypeError", async () => {
  // currency.toUpperCase() on a number threw from inside the very block whose job
  // is to answer 400, and the handler returned 500 instead.
  const { token, stub } = authed(() => ({ rows: [] }));
  try {
    const res = await request(app)
      .post("/api/donations/create-intent")
      .set("Cookie", `token=${token}`)
      .send({ type: "one_time", amountCents: 5000, currency: 5 });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /currency/i);
  } finally {
    stub.restore();
  }
});

// The donate form's bounds (UI_UX_FIXES 5.1): ₪10 to ₪100,000, whole cents.
// Refused before the payments check, so neither reaches Stripe or a row.
test("a donation below ₪10 or above ₪100,000 is a 400 that names the bounds", async () => {
  // A fresh session per request: authed answers verifyToken's one query.
  const donate = async (amountCents) => {
    const { token, stub } = authed(() => ({ rows: [] }));
    try {
      return await request(app)
        .post("/api/donations/create-intent")
        .set("Cookie", `token=${token}`)
        .send({ type: "one_time", amountCents, currency: "ILS" });
    } finally {
      stub.restore();
    }
  };
  const BOUNDS = "amountCents must be a whole number between 1000 and 10000000";
  for (const amountCents of [999, 100, -5000, 0, 10_000_001, 1500.5, "5000"]) {
    const res = await donate(amountCents);
    assert.equal(res.status, 400, `amountCents ${amountCents}`);
    assert.equal(res.body.message, BOUNDS);
  }
  // Both ends are a gift — past the amount check, so whatever answers next (the
  // unconfigured-payments 503 here) is not the amount's 400.
  for (const amountCents of [1000, 10_000_000]) {
    const res = await donate(amountCents);
    assert.notEqual(res.body.message, BOUNDS, `amountCents ${amountCents}`);
  }
});

// ── The archive filter's two tag lists ──────────────────────────────────────
//
// Driven through the route because the guard's POSITION is half of what is being
// asserted: it runs before the visibility query, so a malformed filter costs
// nothing beyond the one query verifyToken always spends, and cannot reach the
// listing itself.

test("a tag id that is not an id is a 400, not a filter that quietly does nothing", async () => {
  const { token, stub } = authed(() => {
    throw new Error("a malformed filter reached the database");
  });
  try {
    const res = await request(app).get("/api/media/get-all?tagIds=abc").set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /tagIds/);
  } finally {
    stub.restore();
  }
});

// UI_UX_FIXES 5.1. The parameter names are cross-repository pair 5 and stay.
test("an upload date range that ends before it starts is a 400, before the listing is queried", async () => {
  const { token, stub } = authed(() => {
    throw new Error("a backwards date range reached the database");
  });
  try {
    const res = await request(app)
      .get("/api/media/get-all?uploadedAfter=2026-03-31&uploadedBefore=2026-01-06")
      .set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.equal(res.body.message, "uploadedAfter must not be later than uploadedBefore");
    // Its own code (QA 2026-11-29 §3), so the client can word it.
    assert.equal(res.body.code, "INVALID_DATE_RANGE");
  } finally {
    stub.restore();
  }
});

test("an upload date that is not a date is a 400 that names the field", async () => {
  const { token, stub } = authed(() => {
    throw new Error("a malformed date reached the database");
  });
  try {
    const res = await request(app)
      .get("/api/media/get-all?uploadedAfter=2026-02-30")
      .set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.equal(res.body.message, "uploadedAfter is not a real date");
  } finally {
    stub.restore();
  }
});

test("the same guard applies to the exclusion list", async () => {
  const { token, stub } = authed(() => {
    throw new Error("a malformed filter reached the database");
  });
  try {
    const res = await request(app).get("/api/media/get-all?excludeTagIds=abc").set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /excludeTagIds/);
  } finally {
    stub.restore();
  }
});

// Each id becomes a recursive walk of its own subtree, so an unbounded list is a
// way to buy a few hundred tree walks with one short URL.
test("more tags than the cap is refused", async () => {
  const { token, stub } = authed(() => {
    throw new Error("an over-long filter reached the database");
  });
  try {
    const tooMany = Array.from({ length: MAX_TAG_FILTER_IDS + 1 }, (_, i) => `tagIds=${i + 1}`);
    const res = await request(app).get(`/api/media/get-all?${tooMany.join("&")}`).set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.match(res.body.message, new RegExp(String(MAX_TAG_FILTER_IDS)));
  } finally {
    stub.restore();
  }
});

// The exclusion wins in SQL, so this would answer 200 with an empty archive —
// which is indistinguishable from "nothing matches" and is how somebody concludes
// the filter is broken.
test("a tag both chosen and excluded is said out loud, not answered with nothing", async () => {
  const { token, stub } = authed(() => {
    throw new Error("a contradictory filter reached the database");
  });
  try {
    const res = await request(app).get("/api/media/get-all?tagIds=5&excludeTagIds=5").set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /chosen and excluded/i);
  } finally {
    stub.restore();
  }
});

// ── The recording endpoint is gone, and stays gone ──────────────────────────

test("no route accepts a recording key — the only recording routes are the host's three", () => {
  // Asserted against the mounted routers rather than a file, so re-adding the
  // handler anywhere — under any prefix — fails here. The old POST
  // /:id/recording was removed because nothing called it while it let any host
  // write an arbitrary bucket key onto their own session.
  //
  // Recording now exists (PRD REC-1, migration 048), and none of its routes
  // takes a key: the server names the file itself
  // (lib/recordingFiles.js → assembleRecording). Pinned to exactly these three,
  // so a route that DID take one would have to be added here on purpose.
  const paths = [];
  for (const [prefix, router] of API_ROUTERS) {
    for (const layer of router.stack ?? []) {
      if (layer.route) paths.push(prefix + layer.route.path);
    }
  }
  assert.ok(paths.length > 40, "the inventory must actually be populated");
  assert.deepEqual(
    paths.filter((p) => /recording/i.test(p)).sort(),
    [
      "/api/sessions/:id/recordings",
      "/api/sessions/:id/recordings/:recordingId/finish",
      "/api/sessions/:id/recordings/:recordingId/parts/:part",
    ]
  );
});

// The archive's type toggle sends `type` once per chosen type. An unknown one
// would reach an enum column and come back as a 500.
test("an unknown media type in the archive filter is a 400", async () => {
  const { token, stub } = authed(() => {
    throw new Error("an unknown media type reached the database");
  });
  try {
    const res = await request(app).get("/api/media/get-all?type=video&type=banana").set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /type/);
  } finally {
    stub.restore();
  }
});

test("several media types reach the query as one list", async () => {
  let listed;
  const { token, stub } = authed((text, params) => {
    if (/media_type = ANY/.test(text)) listed = params.find(Array.isArray);
    return { rows: [] };
  });
  try {
    const res = await request(app).get("/api/media/get-all?type=video&type=audio").set("Cookie", `token=${token}`);
    assert.equal(res.status, 200);
    assert.ok(listed, "the type filter reached the listing query");
  } finally {
    stub.restore();
  }
});

// ── The archive's sort order ────────────────────────────────────────────────
//
// Through the real router, controller and service: what is asserted is the SQL
// the listing actually sends, which is the one place the order takes effect.

const listingOrder = async (query) => {
  let orderBy = null;
  const { token, stub } = authed((text) => {
    const at = text.lastIndexOf("ORDER BY");
    // The page query ends "ORDER BY … LIMIT … OFFSET …" (ARCH-1); the order is
    // what sits between. The count query beside it has no ORDER BY at all.
    if (/FROM media_items m/.test(text) && at !== -1) {
      orderBy = text.slice(at + "ORDER BY".length).split(/\sLIMIT\s/)[0].trim();
    }
    return { rows: [] };
  });
  try {
    const res = await request(app).get(`/api/media/get-all${query}`).set("Cookie", `token=${token}`);
    return { status: res.status, body: res.body, orderBy };
  } finally {
    stub.restore();
  }
};

test("with no sort, the archive is newest first, as it always was", async () => {
  const { status, orderBy } = await listingOrder("");
  assert.equal(status, 200);
  assert.equal(orderBy, "m.created_at DESC, m.id DESC");
});

test("each sort reaches the query as its own ORDER BY", async () => {
  const expected = {
    oldest: /^m\.created_at ASC/,
    title: /^LOWER\(m\.title\) ASC/,
    creator: /^LOWER\(m\.creator_name\) ASC/,
    liked: /^like_count DESC/,
  };
  for (const [sort, pattern] of Object.entries(expected)) {
    const { status, orderBy } = await listingOrder(`?sort=${sort}`);
    assert.equal(status, 200, sort);
    assert.match(orderBy ?? "", pattern, `sort=${sort} sent ORDER BY ${orderBy}`);
  }
});

test("a sort combines with the filters rather than replacing them", async () => {
  let sent;
  const { token, stub } = authed((text) => {
    if (/FROM media_items m/.test(text) && /ORDER BY/.test(text)) sent = text;
    return { rows: [] };
  });
  try {
    const res = await request(app).get("/api/media/get-all?type=audio&sort=title").set("Cookie", `token=${token}`);
    assert.equal(res.status, 200);
    assert.match(sent, /media_type = ANY/);
    assert.match(sent, /ORDER BY LOWER\(m\.title\)/);
  } finally {
    stub.restore();
  }
});

// Refused before the database is asked anything.
test("an unknown sort is a 400 that names the choices", async () => {
  const { token, stub } = authed(() => {
    throw new Error("an unknown sort reached the database");
  });
  try {
    const res = await request(app).get("/api/media/get-all?sort=created_at").set("Cookie", `token=${token}`);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /sort must be one of newest, oldest, title, creator, liked/);
  } finally {
    stub.restore();
  }
});

// ── The archive's length filter ─────────────────────────────────────────────

const listingWith = async (query) => {
  let sent = null;
  const { token, stub } = authed((text, params) => {
    if (/FROM media_items m/.test(text) && /ORDER BY/.test(text)) sent = { text, params };
    return { rows: [] };
  });
  try {
    const res = await request(app).get(`/api/media/get-all${query}`).set("Cookie", `token=${token}`);
    return { status: res.status, body: res.body, sent };
  } finally {
    stub.restore();
  }
};

test("a length range reaches the query, min inclusive and max exclusive", async () => {
  const { status, sent } = await listingWith("?minDuration=900&maxDuration=1800");
  assert.equal(status, 200);
  assert.match(sent.text, /m\.duration_seconds >= \$\d+/);
  assert.match(sent.text, /m\.duration_seconds < \$\d+/);
  assert.ok(sent.params.includes(900) && sent.params.includes(1800));
});

// Asking for a length is asking for something to listen to: a document has
// none, and a recording whose length is unknown cannot be placed in a range.
test("asking for a length leaves out documents and recordings of unknown length", async () => {
  const { sent } = await listingWith("?minDuration=3600");
  assert.match(sent.text, /m\.media_type <> 'text'/);
  assert.match(sent.text, /m\.duration_seconds IS NOT NULL/);
  assert.doesNotMatch(sent.text, /m\.duration_seconds < /);
});

test("with no length asked for, documents are not left out", async () => {
  const { sent } = await listingWith("");
  assert.doesNotMatch(sent.text, /duration_seconds/);
});

test("a length that is not a whole number of seconds is a 400", async () => {
  // One stub per request: `authed` answers only the first query — the sign-in
  // lookup — and each request makes its own.
  for (const query of ["?minDuration=abc", "?maxDuration=1e3", "?minDuration=1800&maxDuration=900"]) {
    const { token, stub } = authed(() => {
      throw new Error("a malformed length reached the database");
    });
    try {
      const res = await request(app).get(`/api/media/get-all${query}`).set("Cookie", `token=${token}`);
      assert.equal(res.status, 400, query);
      assert.match(res.body.message, /Duration/, query);
    } finally {
      stub.restore();
    }
  }
});
