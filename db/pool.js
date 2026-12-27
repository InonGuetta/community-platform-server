// @ts-check
import pg from "pg";
import { logger, debugEnabled } from "../lib/logger.js";
import { env } from "../lib/env.js";

const { Pool } = pg;

if (!env.databaseUrl) throw new Error("Missing DATABASE_URL");

// ── Zoneless TIMESTAMP columns are UTC ──────────────────────────────────────
//
// Most of the schema stores times as TIMESTAMP (no zone), and every one of them
// holds UTC wall-clock time: they are written with NOW() on a database whose
// TimeZone is UTC, or — scheduled_at — from an ISO string ending in Z, whose zone
// Postgres drops on the cast. (Audited 2026-11-02: no write passes a JS Date.)
//
// node-postgres, by default, reads a zoneless value as the SERVER PROCESS's
// local time. On a server running in UTC that is the same thing and nothing was
// wrong; on any machine set to Israel time — every development machine here —
// every one of those times arrived two hours early. The sessions page showed a
// session at 16:55 that starts at 18:55, and a password change did not end
// sessions created in the two hours before it (tokenPredatesPasswordChange
// compares a JWT's true-UTC iat with password_changed_at).
//
// So, in the one module that touches pg:
//   · a TIMESTAMP (OID 1114) is parsed as UTC — "2026-11-02 16:55:00" becomes
//     that instant, whatever zone the process runs in;
//   · a JS Date sent as a parameter is serialised in UTC, so a future write of a
//     Date into one of these columns stores UTC like everything else, instead of
//     the local wall-clock time (Postgres drops the offset on the cast).
// TIMESTAMPTZ (1184) carries its own zone and is unaffected.
const TIMESTAMP_OID = 1114;
pg.types.setTypeParser(TIMESTAMP_OID, (value) =>
  value === null ? null : new Date(`${value.replace(" ", "T")}Z`)
);
pg.defaults.parseInputDatesAsUTC = true;

// Certificate verification on the database connection, and why it is off by
// default.
//
// The connection IS encrypted either way; what rejectUnauthorized decides is
// whether the server's certificate is checked against a trusted CA. Supabase
// presents a chain Node does not trust out of the box, so verifying without
// supplying its root certificate fails every connection — which is why this was
// turned off, and then never written down. Left as a bare `false` it reads as a
// setting nobody chose, and an unverified certificate means a machine positioned
// between this process and the database can present its own and read every query,
// passwords and transcripts included.
//
// So it stays permissive by DEFAULT — flipping it here would break every existing
// deployment on the next restart, which is not a change to make on someone's
// behalf — but it is now one variable, stated in .env.example, rather than a
// decision buried in a constructor. To tighten it: download the provider's root
// certificate, point PGSSLROOTCERT at it (Node's TLS stack reads that), and set
// DATABASE_SSL_STRICT=true.
const sslStrict = env.databaseSslStrict;

export const pool = new Pool({
  connectionString: env.databaseUrl,
  ssl: { rejectUnauthorized: sslStrict },
  keepAlive: true,
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  // One connection is never closed for being idle (QA 2026-11-29 §9). Opening
  // one to the Supabase pooler measured ~2.5s, and with every idle connection
  // gone after idleTimeoutMillis, the first request after half a minute's quiet
  // paid it — /auth/me at 5.7s. server.js's warmup opens it at boot; this keeps
  // it. Supabase may still drop it; the pool's error handler below lets it go
  // and the next request opens another.
  min: 1,
  // ...without holding a process open: an idle connection does not keep Node
  // alive, so a script, a test file or a worker shutting down still exits. The
  // API server stays up on its HTTP listener, and the connection stays warm.
  allowExitOnIdle: true,
  query_timeout: 15000,
});

if (!sslStrict) {
  logger.warn(
    "[pg pool] TLS certificate verification is disabled (DATABASE_SSL_STRICT is not \"true\") — " +
    "the connection is encrypted but the server's identity is not checked"
  );
}

// ── More than one warm connection, for the API server only ──────────────────
//
// A page asks for six to eight things at once, and `min: 1` leaves one
// connection to answer them: the rest each opened their own, ~400ms to the
// pooler (measured 2026-12-27: 550-660ms for a burst after 30 seconds' quiet,
// 150-170ms for the same burst straight after). So the API server raises the
// floor at boot and opens that many. The workers and the scripts never call
// this: one connection is all they use between jobs.
//
// pg-pool reads `options.min` each time a connection is released, so raising it
// after the pool was built is enough to keep them. The queries run TOGETHER on
// purpose: one after another they would all be answered by the same connection.
/** @param {number} count */
export const keepConnectionsWarm = async (count) => {
  pool.options.min = count;
  await Promise.all(Array.from({ length: count }, () => pool.query("SELECT 1")));
};

// A pool-level error (e.g. an idle client dropped by Supabase) will crash the
// process if nothing listens. Log and swallow — the next acquire opens a fresh
// connection.
pool.on("error", (err) => {
  logger.error("[pg pool] idle client error:", err.message);
});

// ── Query instrumentation ───────────────────────────────────────────────────
//
// Every query is timed and logged with the id of the request that issued it, so
// a slow endpoint can be attributed to the specific statement responsible
// instead of being guessed at.
//
// The SQL text is logged; the PARAMETERS ARE NOT, and that is not an oversight.
// They hold exactly what the logger's header forbids recording — the password
// hash on registration, the email on login, the full text of a search, the body
// of a saved transcript. The statement alone identifies which query ran, which
// is all this needs to be useful.
const SLOW_QUERY_MS = 500;

// One line, whatever the source formatting: these are written as multi-line
// template literals throughout services/, and a raw dump would spread a single
// query over a dozen log lines.
const summarise = (text) => {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
};

const rowCount = (result) =>
  result?.rowCount ?? (Array.isArray(result?.rows) ? result.rows.length : 0);

// Wrapping by reassignment rather than by subclassing Pool is deliberate: it is
// what keeps test/setup.js working. Those helpers swap pool.query for a stub and
// restore it afterwards, so the stub simply replaces this wrapper for the
// duration of a test and the restore puts it back.
// pg's query() accepts a callback as well as returning a promise, and it uses
// the callback form INTERNALLY — Pool.query() checks out a client and calls
// `client.query(text, values, cb)`. A wrapper that only understands the promise
// form drops that callback, and the query then never completes: no error, no
// timeout, just a request that hangs until the browser gives up. That is not
// theoretical, it is the bug this shape exists to prevent.
//
// So: anything with a callback goes straight through untouched. Only the
// promise form — which is what every call in this application uses — is timed.
// Exported for test/poolInstrumentation.test.js, which drives it over a fake pg
// to prove both call forms survive. Testing it through the real pool is not an
// option: the rest of the suite replaces pool.query wholesale, so the wrapper
// would never run.
export const instrument = (label, original) => (...args) => {
  if (args.some((arg) => typeof arg === "function")) return original(...args);
  return timed(label, original, args[0], args[1]);
};

const timed = async (label, original, text, params) => {
  const startedAt = process.hrtime.bigint();
  try {
    const result = await original(text, params);
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    if (ms >= SLOW_QUERY_MS) {
      logger.warn(`[${label}] slow ${ms.toFixed(1)}ms (${rowCount(result)} rows): ${summarise(text)}`);
    } else if (debugEnabled()) {
      logger.debug(`[${label}] ${ms.toFixed(1)}ms (${rowCount(result)} rows): ${summarise(text)}`);
    }
    return result;
  } catch (err) {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    // The message only — a pg error can carry the offending values in its
    // `detail` field, which is the same PII the parameters were withheld for.
    logger.error(`[${label}] failed after ${ms.toFixed(1)}ms: ${err.message} — ${summarise(text)}`);
    throw err;
  }
};

pool.query = instrument("pg", pool.query.bind(pool));

// Transactions (servicesUsers, services/transcripts/chunks.js) take a client out
// of the pool and run their statements on it, so without this they would be the
// only SQL in the app that never appears in the log.
//
// The guard matters: pg RECYCLES clients, so the same object comes back on a
// later checkout. Wrapping unconditionally would wrap the wrapper, again on
// every checkout, until a transaction was buried under dozens of layers.
const INSTRUMENTED = Symbol("instrumented");

const instrumentClient = (client) => {
  if (!client[INSTRUMENTED]) {
    client[INSTRUMENTED] = true;
    client.query = instrument("pg:tx", client.query.bind(client));
  }
  return client;
};

const rawConnect = pool.connect.bind(pool);

// pool.connect has TWO call signatures and both have to keep working.
//
// This is not a hypothetical: pg's own Pool.query() checks out its client by
// calling `this.connect((err, client) => …)` — the callback form — and
// `this.connect` is this function. An earlier version of this wrapper accepted
// no arguments, so that callback was silently dropped and the promise
// Pool.query returns never settled. Every single query in the application hung
// forever, with no error and no timeout, because the query was never issued.
//
// The callback form is passed straight through and left uninstrumented on
// purpose. It is pg's internal path, whose statements are already timed by the
// pool.query wrapper above; instrumenting it as well would log each of those
// queries twice.
pool.connect = (callback) => {
  if (typeof callback === "function") return rawConnect(callback);
  return rawConnect().then(instrumentClient);
};
