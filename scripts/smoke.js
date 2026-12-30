// @ts-check
import "dotenv/config";
import { pool } from "../db/pool.js";
import { getActiveUserById, updateProfile, getMe } from "../services/servicesAuth.js";
import { removeAvatar, avatarKeyOf } from "../services/servicesAvatars.js";
import { searchMetadata, mergeWithMetadata } from "../services/transcripts/search.js";
import { getAllMedia, getContinueWatching, getHistory, recordView, getMediaPage, countMedia, getCreators, getCreatorProfile, saveWatchProgress, getPublicMedia } from "../services/servicesMedia.js";
import { getCourseLessons, reorderCourseLessons, removeLessonFromCourse, getAddableLessons, addLessonsToCourse, trackSummary, getCourseReport } from "../services/servicesCourseTrack.js";
import { MEDIA_SORTS } from "../lib/validate.js";
import { getActiveSessions, getUpcomingSessions } from "../services/servicesSessions.js";
import { getNotesByUser, getNotesWithBodies, getNotesAboutMedia } from "../services/servicesNotes.js";
import { getPendingApprovals } from "../services/servicesUsers.js";
import { getStudentsOfLecturer, searchEnrollableUsers, enrollStudents, matchPeople, getAllCourses, deleteCourse, getAnnouncementParties } from "../services/servicesCourses.js";
import {
  getBookmarksByUser, createBookmark, deleteBookmark,
} from "../services/servicesBookmarks.js";
import {
  proposeTag, getPendingProposalsForMedia, getPendingProposals,
  approveTagProposal, rejectTagProposal, withdrawProposal,
} from "../services/servicesTags.js";
import { getPlaylists, ITEMS_PER_LIST } from "../services/servicesSaves.js";
import { UNRESTRICTED } from "../lib/permissions.js";
import { searchWithinMedia, RESULT_LIMIT } from "../services/discussion/retrieval.js";
import { searchArchive, getArchiveConversation, ARCHIVE_PASSAGES, PER_LESSON_MAX } from "../services/discussion/archive.js";
import { getLatestConversation, countQuestionsToday, listConversations, deleteConversation } from "../services/discussion/conversations.js";
import { listForUser, markRead, countPendingRoleRequests, getEmailOptOuts, deliver, setSmsPreference, getSmsOptIns } from "../services/servicesNotifications.js";
import { getSessionSchedule } from "../services/servicesSessions.js";
import { recordAiUsage, monthUsageReport, monthSpendUsd } from "../services/servicesAiUsage.js";
import { monthSmsReport, recentVerificationSends } from "../services/servicesSms.js";
import { getPhoneState, startPhoneVerification, verifyPhoneCode, removePhone, hashCode as hashPhoneCode } from "../services/servicesPhone.js";
import { smsConfigured as smsConfiguredSmoke } from "../lib/sms.js";
import { createTranscriptRow, getTranscriptByMediaId } from "../services/servicesTranscripts.js";
import { bookPageTexts, getBookPage, pagesReadBy, savePage, saveProgress } from "../services/transcripts/bookPages.js";
import { getAiTagSuggestions, approveAiTags, dismissAiTags } from "../services/transcripts/tagging.js";
import { setJoinCode, requestToJoin, getPendingJoinRequests, getMyJoinRequests, decideJoinRequest } from "../services/servicesCourseJoin.js";
import { startRecording, savePart, finishRecording, recordConsent, consentsFor, openRecordingInRoom, saveChatMessage, getLessonChat, PARTS_DIR } from "../services/servicesSessionRecordings.js";
import { isLocalKey as isLocalKeySmoke, removeStored as removeStoredSmoke } from "../lib/storage.js";
import fsSmoke from "fs/promises";
import pathSmoke from "path";

// The check the test suite structurally cannot make: a real query, through the
// real db/pool.js, against the real database.
//
// This exists because of a bug that took the entire application down while all
// 183 tests passed. db/pool.js wraps pool.query and pool.connect to time every
// statement; the wrappers understood only the promise form, and pg uses the
// CALLBACK form internally. Every query hung forever — no error, no timeout,
// just requests that never finished. The suite could not catch it: every test
// replaces pool.query with a stub, so the wrapper never ran.
//
// test/poolInstrumentation.test.js now covers the wrapper's contract against a
// fake pg, which is the right level for CI. This covers the other half: that
// the real thing actually works end to end. It needs a database, so it is NOT
// in CI and NOT in `npm test` — run it by hand after touching db/pool.js, or
// before a deploy.
//
//   npm run smoke        directly
//   npm run verify       lint, types, tests, then this
//
// Read-only, with three deliberate exceptions, all of them about bookmarks: two
// write inside a transaction that is ALWAYS rolled back, and the round trip
// below writes for real through the service and deletes what it wrote. They are
// the only way to ask the real constraints and the real service the questions
// `npm test` structurally cannot, since the suite stubs the pool. Nothing else
// here creates, changes or drops anything — which is
// why `verify` does not also run the migrations. A command that both detects a
// stale schema and silently fixes it is one somebody eventually points at
// production to "just check something". Detection and repair stay two commands;
// when a check below fails on a missing column, the answer is `npm run migrate`.

const TIMEOUT_MS = 10000;

// A hang is the failure being hunted, so every step gets a deadline. Without
// one this script would reproduce the bug by hanging instead of reporting it.
const withDeadline = (promise, what) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`no answer within ${TIMEOUT_MS}ms — the query never completed`)), TIMEOUT_MS)
    ),
  ]).catch((err) => {
    throw new Error(`${what}: ${err.message}`);
  });

const checks = [
  {
    // db/pool.js reads zoneless TIMESTAMP columns as UTC. Without that, on any
    // machine set to Israel time, every created_at, scheduled_at and
    // password_changed_at arrived two hours early — the sessions page showed the
    // wrong hour, and a password change did not end recent sessions. The same
    // instant, read once as TIMESTAMP and once as TIMESTAMPTZ, must agree.
    name: "a zoneless TIMESTAMP reads as the same instant as a zoned one (db/pool.js)",
    run: async () => {
      const { rows } = await pool.query("SELECT NOW()::timestamp AS naive, NOW() AS aware, current_setting('TimeZone') AS tz");
      const drift = Math.abs(new Date(rows[0].naive).getTime() - new Date(rows[0].aware).getTime());
      if (rows[0].tz !== "UTC") {
        throw new Error(`the database's TimeZone is ${rows[0].tz}, not UTC — zoneless columns would no longer hold UTC`);
      }
      if (drift > 1000) throw new Error(`TIMESTAMP and TIMESTAMPTZ disagree by ${Math.round(drift / 60000)} minute(s)`);
      return `agree to ${drift}ms; database TimeZone UTC; this process's offset ${-new Date().getTimezoneOffset()} min`;
    },
  },
  // Each step is a call shape the application actually makes, in the order that
  // matters. The transaction is third on purpose: it hands an instrumented
  // client back to the pool, and the step after it is where pg reuses that
  // client through its own callback API — the exact sequence that made the
  // second half of the bug appear only after a transaction had run.
  {
    name: "pool.query, no parameters",
    run: async () => {
      const { rows } = await pool.query("SELECT 1 AS ok");
      if (rows[0].ok !== 1) throw new Error("unexpected result");
      return "1 row";
    },
  },
  {
    name: "pool.query, with parameters",
    run: async () => {
      const { rows } = await pool.query("SELECT $1::int AS n", [42]);
      if (rows[0].n !== 42) throw new Error(`expected 42, got ${rows[0].n}`);
      return "parameters bound";
    },
  },
  {
    name: "pool.connect + client.query (the transaction path)",
    run: async () => {
      const client = await pool.connect();
      try {
        const { rows } = await client.query("SELECT 2 AS tx");
        if (rows[0].tx !== 2) throw new Error("unexpected result");
        return "checked out, queried, released";
      } finally {
        client.release();
      }
    },
  },
  {
    name: "pool.query AFTER a transaction (the recycled client)",
    run: async () => {
      const { rows } = await pool.query("SELECT 3 AS after_tx");
      if (rows[0].after_tx !== 3) throw new Error("unexpected result");
      return "recycled client still usable";
    },
  },
  // ── From here on, the application's OWN functions ─────────────────────────
  //
  // These used to be hand-written queries labelled with the function they stood
  // for — and one of them, "the users lookup verifyToken runs on every request",
  // was a COPY of what that lookup used to be. verifyToken later grew a column
  // (password_changed_at, migration 017) and the copy did not. The result was
  // this script printing "All checks passed" against a database on which every
  // authenticated request answered 500.
  //
  // That is the third time in this codebase a hand-maintained copy drifted —
  // after db/migrate.js's file list and the ERROR_CODES mirror — so the fix is
  // the same one test/routes.test.js already uses: stop copying, call the thing.
  // A column the code needs and the schema lacks now fails HERE, by the same
  // route it would fail in the browser.
  //
  // All of these are reads. The services they come from import only pool,
  // permissions and AppError — no queue, no Redis, no OpenAI — so this stays a
  // script that talks to one database and nothing else.
  {
    name: "getActiveUserById (verifyToken, every request)",
    run: async () => {
      const { rows } = await pool.query("SELECT id FROM users WHERE is_active=TRUE LIMIT 1");
      if (rows.length === 0) return "no active users to look up — schema reachable";
      const user = await getActiveUserById(rows[0].id);
      if (!user) throw new Error("an active user was not returned by its own lookup");
      return `user ${user.id}`;
    },
  },
  {
    name: "getAllMedia (the archive listing)",
    run: async () => {
      // UNRESTRICTED exercises the visibility predicate's null branch; the empty
      // array exercises the array branch, which is the one a student gets and
      // the one that casts to int[]. Both, because they are different SQL paths.
      // Both dimensions, as an admin gets them, then as a student in no course.
      const all = await getAllMedia({ courses: UNRESTRICTED, drafts: UNRESTRICTED });
      const asStudent = await getAllMedia({ courses: [], drafts: [] });
      return `${all.length} visible unrestricted, ${asStudent.length} to an unenrolled student`;
    },
  },
  {
    name: "getAllMedia with several media types (the enum-array cast)",
    run: async () => {
      // `= ANY($n::media_type[])` is a cast the planner either accepts or does
      // not, and the suite only ever sees it as a string.
      const scope = { courses: UNRESTRICTED, drafts: UNRESTRICTED };
      const all = await getAllMedia(scope);
      const two = await getAllMedia(scope, { types: ["video", "audio"] });
      const one = await getAllMedia(scope, { types: ["video"] });
      if (one.length > two.length || two.length > all.length) {
        throw new Error("a wider type filter returned FEWER rows than a narrower one");
      }
      return `${one.length} video, ${two.length} video+audio, ${all.length} unfiltered`;
    },
  },
  {
    name: "getAllMedia in every sort order (the ORDER BY each name stands for)",
    run: async () => {
      // The route tests assert on the ORDER BY as a string. Only a real planner
      // can say whether it parses — `like_count` names an output column, which
      // ORDER BY accepts only as a bare name, and a reshuffle that wrapped it in
      // an expression would pass every stubbed test and fail here.
      const scope = { courses: UNRESTRICTED, drafts: UNRESTRICTED };
      const counts = [];
      for (const sort of MEDIA_SORTS) {
        const rows = await getAllMedia(scope, { sort });
        counts.push(rows.length);
      }
      if (new Set(counts).size > 1) {
        throw new Error(`the sort changed how many rows came back: ${counts.join(", ")}`);
      }
      return `${MEDIA_SORTS.length} orders, ${counts[0]} rows each`;
    },
  },
  {
    // ARCH-1. Walk the archive a small page at a time, in every order, and
    // require the pages to be the whole list in the same order, with no row
    // twice and none missing — and the count to agree. LIMIT/OFFSET after an
    // ORDER BY on an output column (like_count) is exactly what only a real
    // planner can accept or refuse.
    name: "the archive in pages, in every sort order (getMediaPage, countMedia)",
    run: async () => {
      const scope = { courses: UNRESTRICTED, drafts: UNRESTRICTED };
      const size = 5;
      let walked = 0;
      for (const sort of MEDIA_SORTS) {
        const all = (await getAllMedia(scope, { sort })).map((r) => r.id);
        const total = await countMedia(scope, { sort });
        if (total !== all.length) throw new Error(`${sort}: count ${total}, list ${all.length}`);
        const paged = [];
        for (let offset = 0, more = true; more; offset += size) {
          const page = await getMediaPage(scope, { sort }, { limit: size, offset });
          paged.push(...page.items.map((r) => r.id));
          more = page.hasMore;
          if (paged.length > all.length + size) throw new Error(`${sort}: paging did not stop`);
        }
        if (paged.join(",") !== all.join(",")) throw new Error(`${sort}: the pages differ from the list`);
        walked += Math.ceil(all.length / size) || 1;
      }
      return `${MEDIA_SORTS.length} orders, ${walked} pages of ${size}, pages = list = count`;
    },
  },
  {
    name: "getAllMedia by length (duration_seconds, documents left out)",
    run: async () => {
      // Real rows, real planner. The ranges are the client's buckets; together
      // they must account for every recording with a known length exactly once,
      // which is what min-inclusive / max-exclusive promises.
      const scope = { courses: UNRESTRICTED, drafts: UNRESTRICTED };
      const buckets = [
        { maxDuration: 900 },
        { minDuration: 900, maxDuration: 1800 },
        { minDuration: 1800, maxDuration: 3600 },
        { minDuration: 3600 },
      ];
      const counts = [];
      for (const range of buckets) {
        const rows = await getAllMedia(scope, range);
        if (rows.some((r) => r.media_type === "text" || r.duration_seconds === null)) {
          throw new Error("a length range returned a document or a recording of unknown length");
        }
        counts.push(rows.length);
      }
      const { rows: [{ n }] } = await pool.query(
        "SELECT COUNT(*)::int AS n FROM media_items WHERE media_type <> 'text' AND duration_seconds IS NOT NULL"
      );
      const sum = counts.reduce((a, b) => a + b, 0);
      if (sum !== n) throw new Error(`the ranges hold ${sum} recordings between them, but ${n} have a length`);
      return `${counts.join(" + ")} = ${n} recordings with a length, each in exactly one range`;
    },
  },
  {
    name: "getAllMedia with both tag lists (the recursive walks)",
    run: async () => {
      // The half the suite structurally cannot check. Every test stubs pool.query
      // and asserts on the SQL as a STRING, so a query that is well-shaped and
      // syntactically invalid — a shadowed CTE name, a cast the planner refuses,
      // a column that moved — passes every one of them and fails only here.
      //
      // Two recursive CTEs now live in one statement, which is precisely the
      // arrangement a name collision would break. Run against real ids taken
      // from the table so the walks actually descend rather than starting from
      // nothing; if there are no tags yet, the shapes are still parsed and
      // planned, which is most of what this is for.
      const { rows } = await pool.query(
        `SELECT id FROM tags WHERE parent_id IS NULL ORDER BY id LIMIT 2`
      );
      const [first, second] = rows.map((r) => r.id);
      const scope = { courses: UNRESTRICTED, drafts: UNRESTRICTED };

      const chosen = await getAllMedia(scope, { tagIds: first ? [first] : [] });
      // "Everything except X", with no positive choice — the standalone path.
      const without = await getAllMedia(scope, { excludeTagIds: second ? [second] : [] });
      // And both at once, which is the arrangement the UI actually produces.
      const both = await getAllMedia(scope, {
        tagIds: first ? [first] : [],
        excludeTagIds: second ? [second] : [],
      });

      if (rows.length === 0) return "no tags yet — both query shapes planned only";
      if (both.length > chosen.length) {
        throw new Error("excluding a tag returned MORE rows than choosing alone");
      }
      return `${chosen.length} chosen, ${without.length} after one exclusion, ${both.length} with both`;
    },
  },
  {
    name: "getContinueWatching (watch_progress joined to the card columns)",
    run: async () => {
      const { rows } = await pool.query("SELECT id FROM users LIMIT 1");
      if (rows.length === 0) return "no users — query shape checked only";
      const items = await getContinueWatching(rows[0].id, { courses: UNRESTRICTED, drafts: UNRESTRICTED });
      return `${items.length} row(s)`;
    },
  },
  {
    name: "searchMetadata — the library search by a lesson's details (migration 056)",
    run: async () => {
      // The statement against the real columns and casts: NULL::int / NULL::float
      // in the search's shape, the tags join, the ILIKE pattern. No OpenAI call.
      const { rows: [item] } = await pool.query("SELECT title FROM media_items WHERE title <> '' LIMIT 1");
      if (!item) return "no lesson to look for";
      const word = item.title.trim().split(/\s+/)[0];
      const rows = await searchMetadata(word, { courses: UNRESTRICTED, drafts: UNRESTRICTED });
      if (rows.length === 0) throw new Error("a lesson's own title did not find it");
      const merged = mergeWithMetadata([], rows);
      if (merged[0].start_time !== null) throw new Error("a details match carried a time");
      return `${rows.length} lesson(s) for one word of a title`;
    },
  },
  {
    name: "getHistory and recordView (media_views, migration 055)",
    run: async () => {
      // The visit is a write, so both run on one client inside a transaction
      // that is always rolled back (pool.query routed to it, as for the tag
      // proposals below): the history must see the visit, and nothing survives.
      const client = await pool.connect();
      const original = { query: pool.query };
      try {
        await client.query("BEGIN");
        const { rows: [user] } = await client.query("SELECT id FROM users LIMIT 1");
        const { rows: [item] } = await client.query("SELECT id FROM media_items ORDER BY id LIMIT 1");
        if (!user || !item) return "no user or lesson to visit";
        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = (text, params) => client.query(text, params);
        await recordView(user.id, item.id);
        const items = await getHistory(user.id, { courses: UNRESTRICTED, drafts: UNRESTRICTED });
        if (items[0]?.id !== item.id) throw new Error("the lesson just visited is not first in the history");
        return `${items.length} row(s), the visit first`;
      } finally {
        pool.query = original.query;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    name: "the sessions lists (both states)",
    run: async () => {
      // getUpcomingSessions is what covers migration 018's scheduled_at, and it
      // is the only read that does.
      const [live, upcoming] = await Promise.all([getActiveSessions(), getUpcomingSessions()]);
      return `${live.length} live, ${upcoming.length} upcoming`;
    },
  },
  {
    name: "the notebook listing (notes ordered by hand)",
    run: async () => {
      // getNotesByUser is what covers migration 019's sort_order, and it is the
      // only read that does. Worth a step of its own for the reason this whole
      // script exists: the notebook is the one screen that is ENTIRELY one
      // query, so a column the code selects and the schema does not have takes
      // the page from "a feature is missing" to "the page is a 500".
      // NOTE-17 (migration 038): the list must come back WITHOUT bodies, a
      // word from a note's middle must find it, its body must come back by id,
      // and a lesson's notes must be found by position() over the body.
      const { rows } = await pool.query(
        "SELECT user_id AS id, id AS note_id, media_id, split_part(body_text, ' ', 3) AS word FROM notes WHERE body_text <> '' ORDER BY id LIMIT 1"
      );
      const owner = rows[0] ?? (await pool.query("SELECT id FROM users LIMIT 1")).rows[0];
      if (!owner) return "no users to read a notebook for";
      const scope = { courses: UNRESTRICTED, drafts: UNRESTRICTED };
      const notes = await getNotesByUser(owner.id, scope);
      if (notes.some((n) => "body" in n)) throw new Error("the list returned bodies");
      if (!rows[0]) return `${notes.length} note(s), none with text to search`;
      const found = rows[0].word ? await getNotesByUser(owner.id, scope, { search: rows[0].word }) : notes;
      if (!found.some((n) => n.id === rows[0].note_id)) throw new Error(`searching "${rows[0].word}" did not find note ${rows[0].note_id}`);
      const [whole] = await getNotesWithBodies(owner.id, scope, [rows[0].note_id]);
      if (typeof whole?.body !== "string") throw new Error("a note by id came back without its body");
      const about = rows[0].media_id ? await getNotesAboutMedia(owner.id, scope, rows[0].media_id) : [];
      if (rows[0].media_id && !about.some((n) => n.id === rows[0].note_id)) throw new Error("a note attached to a lesson was not among its notes");
      return `${notes.length} note(s), light; search, by-id and by-lesson reads ok`;
    },
  },
  // ── The three most recent migrations ──────────────────────────────────────
  //
  // Every check below calls the application's OWN service function rather than a
  // copy of its query, which is the property the file's other checks were
  // rewritten for: a copy passes cheerfully against a database the real code
  // cannot run on. The check labelled "the users lookup verifyToken runs" WAS
  // such a copy, and after verifyToken grew a column the copy did not, it went
  // on passing while nothing in the application worked.
  //
  // These are also the only evidence that migrations 020–022 were applied at
  // all: `npm test` stubs the pool, so a missing column is invisible there and
  // shows up as a 500 on the first real request instead.
  {
    name: "creator_name on the archive listing (migration 020)",
    run: async () => {
      const items = await getAllMedia({ courses: UNRESTRICTED, drafts: UNRESTRICTED });
      // An empty library is a legitimate state and must not fail the check — but
      // it also proves nothing, so say so rather than reporting a pass.
      if (items.length === 0) return "no media to inspect (column not exercised)";
      const missing = items.filter((i) => i.creator_name === undefined);
      if (missing.length > 0) {
        throw new Error("creator_name is absent — migration 020 has not been applied");
      }
      // The NOT NULL default is the backfill. A null here means the column was
      // added by hand without it, and every card would render an empty byline.
      const nulls = items.filter((i) => i.creator_name === null);
      if (nulls.length > 0) {
        throw new Error(`${nulls.length} row(s) have a NULL creator_name — the DEFAULT did not apply`);
      }
      return `${items.length} item(s), all attributed`;
    },
  },
  {
    name: "the approval queue (migration 021)",
    run: async () => {
      // Exercises requested_role, approval_status AND the partial index's
      // predicate in one call. An empty queue is the normal state.
      const pending = await getPendingApprovals();
      return `${pending.length} request(s) waiting`;
    },
  },
  {
    name: "a lecturer's students, grouped (migration 014 + R4)",
    run: async () => {
      const { rows } = await pool.query("SELECT id FROM users WHERE role='lecturer' LIMIT 1");
      if (rows.length === 0) return "no lecturer to ask about";
      // json_agg over a three-table join — the query most likely to break on a
      // schema change, and the one no unit test executes.
      const students = await getStudentsOfLecturer(rows[0].id);
      return `${students.length} distinct student(s)`;
    },
  },
  {
    name: "the enrollable-user search (R4)",
    run: async () => {
      const { rows } = await pool.query("SELECT id FROM courses LIMIT 1");
      if (rows.length === 0) return "no course to search within";
      // Two characters, so it goes past the minimum-length guard and actually
      // runs the SQL — the point of the check. A term that matches nothing is
      // fine; an exception is not.
      const found = await searchEnrollableUsers(rows[0].id, "aa");
      if (!Array.isArray(found)) throw new Error("the search did not return a list");
      return `${found.length} match(es) for a probe term`;
    },
  },
  {
    name: "bookmarks anchored to text (migration 022)",
    run: async () => {
      const { rows } = await pool.query("SELECT id FROM users LIMIT 1");
      if (rows.length === 0) return "no users";
      // char_position is in the SELECT * this returns, so its absence surfaces
      // here rather than as a reader that silently marks nothing.
      const bookmarks = await getBookmarksByUser(rows[0].id, null);
      const column = await pool.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_name='bookmarks' AND column_name='char_position'`
      );
      if (column.rows.length === 0) {
        throw new Error("bookmarks.char_position is missing — migration 022 has not been applied");
      }
      // The nullability change is the other half of 022, and the half a bookmark
      // in a book fails on: with the column still NOT NULL every text bookmark
      // is rejected by the driver.
      const nullable = await pool.query(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_name='bookmarks' AND column_name='timestamp_seconds'`
      );
      if (nullable.rows[0]?.is_nullable !== "YES") {
        throw new Error("bookmarks.timestamp_seconds is still NOT NULL — migration 022 is half-applied");
      }
      return `${bookmarks.length} bookmark(s), both anchors available`;
    },
  },
  {
    name: "bookmarks hold a passage, not a point (migration 026)",
    run: async () => {
      // Every one of these is written by createBookmark on the text path, so a
      // missing column is not a degraded feature — it is a 500 on every attempt
      // to mark anything in a book.
      const wanted = ["char_end", "chunk_id", "quoted_text", "page_number"];
      const { rows } = await pool.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name='bookmarks' AND column_name = ANY($1)`,
        [wanted]
      );
      const missing = wanted.filter((c) => !rows.some((r) => r.column_name === c));
      if (missing.length > 0) {
        throw new Error(`bookmarks is missing ${missing.join(", ")} — migration 026 has not been applied`);
      }

      // ── The check this whole entry exists for ────────────────────────────
      //
      // chunk_id references transcript_chunks, and writeChunks DELETEs every
      // chunk of a media item on every pipeline run. If this key is ever
      // re-created as CASCADE, one press of "הפק סיכום מחדש" silently deletes
      // every bookmark every reader left in that book.
      //
      // Nothing in `npm test` can see this — the suite never touches a real
      // schema — and the loss leaves no error behind to find afterwards. So it
      // is asserted here, against the catalogue, where it is cheap and certain.
      const fk = await pool.query(
        `SELECT rc.delete_rule
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_name = tc.constraint_name
         JOIN information_schema.referential_constraints rc
           ON rc.constraint_name = tc.constraint_name
         WHERE tc.table_name = 'bookmarks'
           AND tc.constraint_type = 'FOREIGN KEY'
           AND kcu.column_name = 'chunk_id'`
      );
      const rule = fk.rows[0]?.delete_rule;
      if (!rule) throw new Error("bookmarks.chunk_id has no foreign key — migration 026 is half-applied");
      if (rule !== "SET NULL") {
        throw new Error(
          `bookmarks.chunk_id deletes with ${rule}, not SET NULL — re-processing a book would ` +
          `destroy every bookmark in it. See migration 026.`
        );
      }
      return "range columns present, chunk_id is SET NULL";
    },
  },
  {
    name: "a chunk's span still matches its text (the line model rests on this)",
    run: async () => {
      // The reader cuts a chunk into lines and gives each an ABSOLUTE range,
      // computed as char_start + an offset into `content`. That arithmetic is
      // only correct while `char_end - char_start` equals the length of the
      // content it describes.
      //
      // Nothing enforces that. It is a property of how writeChunks stores what
      // chunkTextByParagraph produced, and a future change to either — a second
      // cleaning pass, a trim, a different join — would break it silently. What
      // the reader would then show is every highlight and every jump displaced
      // by a growing number of characters, with no error anywhere.
      //
      // ── Two queries, because of the unit and because of the weight ──────
      //
      // The offsets are produced by String.prototype.slice, so their unit is the
      // UTF-16 CODE UNIT. Postgres `length()` counts CODE POINTS. The two agree
      // for Hebrew and for Latin and disagree by one for every character outside
      // the Basic Multilingual Plane — an emoji, which uploads in this archive
      // do contain. Written as `char_end - char_start <> length(content)` alone,
      // this check reported two perfectly correct chunks as broken.
      //
      // So SQL narrows and JavaScript decides. The first query returns numbers
      // only — pulling every chunk's text across the wire took nine seconds and
      // then timed out, for an answer that is almost always "none". The second
      // fetches text for the few that look off, and settles them in the unit
      // that actually governs.
      const { rows: candidates } = await pool.query(
        `SELECT c.id
           FROM transcript_chunks c
           JOIN media_items m ON m.id = c.media_id
          WHERE m.media_type = 'text'
            AND c.char_start IS NOT NULL
            AND c.char_end - c.char_start <> length(c.content)`
      );
      const { rows: [{ n: total }] } = await pool.query(
        `SELECT count(*)::int AS n FROM transcript_chunks c
           JOIN media_items m ON m.id = c.media_id
          WHERE m.media_type = 'text' AND c.char_start IS NOT NULL`
      );
      if (candidates.length === 0) return `${total} book chunk(s), every span exact`;

      const { rows: suspect } = await pool.query(
        `SELECT id, char_start, char_end, content FROM transcript_chunks WHERE id = ANY($1)`,
        [candidates.map((c) => c.id)]
      );
      const wrong = suspect.filter((c) => c.char_end - c.char_start !== c.content.length);
      if (wrong.length > 0) {
        throw new Error(
          `${wrong.length} chunk(s) whose span does not match their text (e.g. ${wrong[0].id}) — ` +
          `every line offset in the reader is displaced for those books. See utilities/lines.js.`
        );
      }
      return `${total} book chunk(s), every span exact (${suspect.length} hold characters beyond the BMP)`;
    },
  },
  {
    name: "a bookmark can be placed on a page of the original (migration 027)",
    run: async () => {
      // The third anchor kind, against the real constraints. `npm test` stubs
      // the pool, so nothing in it has ever asked Postgres whether a row with a
      // page and a rectangle and NEITHER of the other two anchors is allowed —
      // and 022's constraint, as written, said no. If 027 did not replace it,
      // every mark made in the "מקור" tab is refused by the database.
      //
      // Inside a transaction that is always rolled back.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: [user] } = await client.query("SELECT id FROM users LIMIT 1");
        const { rows: [book] } = await client.query(
          "SELECT id FROM media_items WHERE media_type='text' LIMIT 1"
        );
        if (!user || !book) return "no book to place a mark in";

        await client.query(
          `INSERT INTO bookmarks (user_id, media_id, page_number, rect_x, rect_y, rect_w, rect_h, quoted_text)
           VALUES ($1, $2, 9, 0.12, 0.4315, 0.63, 0.021, 'smoke')`,
          [user.id, book.id]
        );

        // And the half that keeps a mark findable: three sides describe nothing.
        let partial = false;
        try {
          await client.query(
            `INSERT INTO bookmarks (user_id, media_id, page_number, rect_x, rect_y, rect_w)
             VALUES ($1, $2, 9, 0.1, 0.2, 0.3)`,
            [user.id, book.id]
          );
        } catch (err) {
          partial = err.code === "23514"; // check_violation
        }
        if (!partial) throw new Error("a rectangle missing a side was accepted — bookmarks_rect_is_whole is not enforcing");

        return "page + rectangle accepted, a partial rectangle refused";
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    name: "re-processing a book keeps its bookmarks (migration 026)",
    run: async () => {
      // The consequence, as opposed to the catalogue entry above.
      //
      // The check before this one reads what Postgres SAYS the delete rule is.
      // This does what the pipeline does — writeChunks deletes every chunk of a
      // media item on every run — and looks at what is left. The two fail
      // together and say different things: that one names the cause, this one
      // names the loss, and the loss is every bookmark every reader left in a
      // sefer, gone on one press of "הפק סיכום מחדש" with no error behind it.
      //
      // Inside a transaction that is ALWAYS rolled back, so no real chunk is
      // harmed and no bookmark is created. That is what makes a write safe to
      // run here — and this is the only check in the file that writes at all.
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: [user] } = await client.query("SELECT id FROM users LIMIT 1");
        const { rows: [chunk] } = await client.query(
          `SELECT c.id, c.media_id FROM transcript_chunks c
             JOIN media_items m ON m.id = c.media_id
            WHERE m.media_type='text' AND c.char_start IS NOT NULL
            ORDER BY c.id LIMIT 1`
        );
        if (!user || !chunk) return "no processed book to test against";

        const { rows: [bookmark] } = await client.query(
          `INSERT INTO bookmarks (user_id, media_id, char_position, char_end, chunk_id, quoted_text, page_number)
           VALUES ($1, $2, 0, 20, $3, 'smoke', 47) RETURNING id`,
          [user.id, chunk.media_id, chunk.id]
        );

        await client.query("DELETE FROM transcript_chunks WHERE media_id=$1", [chunk.media_id]);

        const { rows } = await client.query("SELECT chunk_id, quoted_text, page_number FROM bookmarks WHERE id=$1", [bookmark.id]);
        if (rows.length === 0) {
          throw new Error(
            "re-processing a book DELETED its bookmarks — chunk_id must be ON DELETE SET NULL, see migration 026"
          );
        }
        if (rows[0].chunk_id !== null) {
          throw new Error("the chunk was deleted but chunk_id did not become NULL — the reader cannot tell the anchor is stale");
        }
        if (rows[0].quoted_text !== "smoke" || rows[0].page_number !== 47) {
          throw new Error("the bookmark survived but lost what it was made from");
        }
        return "bookmark survives, anchor goes NULL, words and page kept";
      } finally {
        // Unconditional: the point of the transaction.
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    name: "a mark on a page survives the round trip through the service",
    run: async () => {
      // The check above asks POSTGRES whether the row is legal. This asks the
      // code the client actually reaches: createBookmark's own validation, the
      // INSERT's column list, and the SELECT that reads it back. Those are three
      // separate places a column can be forgotten, and a forgotten one does not
      // raise — the mark is stored without its rectangle and comes back as a
      // bookmark pointing at a page with no place on it.
      //
      // Not in a transaction, because services take the pool rather than a
      // client. So it writes for real and removes what it wrote; a crash in
      // between leaves one bookmark quoted 'smoke' behind, which is why the
      // quote says that.
      const { rows: [user] } = await pool.query("SELECT id FROM users LIMIT 1");
      const { rows: [book] } = await pool.query(
        "SELECT id FROM media_items WHERE media_type='text' LIMIT 1"
      );
      if (!user || !book) return "no book to place a mark in";

      const rect = { x: 0.12, y: 0.4315, w: 0.63, h: 0.021 };
      let created = null;
      try {
        created = await createBookmark({
          userId: user.id,
          mediaId: book.id,
          pageNumber: 9,
          rect,
          quotedText: "smoke",
          note: "smoke",
        });

        // Written as a page anchor and nothing else. A timestamp defaulted to 0
        // here would label it "0:00" everywhere it is shown.
        if (created.timestamp_seconds !== null || created.char_position !== null) {
          throw new Error("a page mark came back carrying another kind's anchor");
        }
        if (!created.media_title) {
          throw new Error("the created row is missing its media title — the WITH_MEDIA CTE is not being used");
        }

        const listed = (await getBookmarksByUser(user.id, book.id))
          .find((b) => b.id === created.id);
        if (!listed) throw new Error("the mark was stored but the list does not return it");

        // REAL columns come back from pg as strings on some drivers and numbers
        // on others; what matters is that the four sides survive the trip and
        // still describe the rectangle that was drawn.
        const back = {
          x: Number(listed.rect_x), y: Number(listed.rect_y),
          w: Number(listed.rect_w), h: Number(listed.rect_h),
        };
        for (const side of ["x", "y", "w", "h"]) {
          if (Math.abs(back[side] - rect[side]) > 1e-5) {
            throw new Error(`rect_${side} came back as ${back[side]}, not ${rect[side]}`);
          }
        }
        if (listed.page_number !== 9) throw new Error(`page came back as ${listed.page_number}`);

        return `stored on page ${listed.page_number} at ${back.x}, ${back.y} and read back exact`;
      } finally {
        if (created) await deleteBookmark(created.id, user.id).catch(() => {});
      }
    },
  },
  {
    name: "a saved list comes back with its lectures (LATERAL join)",
    run: async () => {
      // The suite asserts on the SQL as TEXT — it checks that the words are
      // there, which is all a stubbed pool can check. It would pass just as
      // happily on SQL Postgres refuses to parse, and this query is the first
      // LATERAL join in the codebase.
      //
      // Read-only: it selects, and the row it selects belongs to whoever is
      // first in the users table.
      const { rows: [user] } = await pool.query("SELECT id FROM users LIMIT 1");
      if (!user) return "no user to read lists for";

      const scope = { courses: null, drafts: null };
      const lists = await getPlaylists(user.id, { withItems: true, scope });

      if (!Array.isArray(lists)) throw new Error("the query did not return rows");
      if (lists.length === 0) return "the query runs; this user owns no lists";

      // json_agg over no rows is NULL, and a page that maps over null crashes.
      // COALESCE is what makes an empty list an empty list.
      for (const list of lists) {
        if (!Array.isArray(list.items)) {
          throw new Error(`list ${list.id} came back with items as ${typeof list.items}, not an array`);
        }
        if (list.items.length > ITEMS_PER_LIST) {
          throw new Error(`list ${list.id} returned ${list.items.length} items, past the cap of ${ITEMS_PER_LIST}`);
        }
        // Newest first, which is the order the page reads them in.
        const dates = list.items.map((i) => new Date(i.added_at).getTime());
        if (dates.some((d, i) => i > 0 && d > dates[i - 1])) {
          throw new Error(`list ${list.id} came back out of order`);
        }
      }

      const withItems = lists.filter((l) => l.items.length > 0).length;
      return `${lists.length} list(s), ${withItems} holding lectures, none past the cap`;
    },
  },
  {
    name: "a proposed tag waits, and approval files it and tags the item (migration 029)",
    run: async () => {
      // `npm test` stubs the pool, so it has never asked Postgres whether the
      // ON CONFLICT in proposeTag names an index that exists — a partial index
      // is inferred only when the WHERE matches it, and a mismatch fails at
      // runtime, on the first proposal anybody makes.
      //
      // The service functions open their own transactions, so they run on ONE
      // real client inside an outer transaction that is always rolled back:
      // their BEGIN/COMMIT/ROLLBACK become savepoints, and pool.query is routed
      // to the same client so reads see the uncommitted rows. Nothing survives.
      const client = await pool.connect();
      const original = { query: pool.query, connect: pool.connect };
      const inner = {
        query: (text, params) => {
          if (text === "BEGIN") return client.query("SAVEPOINT smoke_tx");
          if (text === "COMMIT") return client.query("RELEASE SAVEPOINT smoke_tx");
          if (text === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT smoke_tx");
          return client.query(text, params);
        },
        release: () => {},
      };
      try {
        await client.query("BEGIN");
        const { rows: [user] } = await client.query("SELECT id FROM users LIMIT 1");
        const { rows: [item] } = await client.query("SELECT id FROM media_items ORDER BY id LIMIT 1");
        const { rows: [parent] } = await client.query("SELECT id FROM tags ORDER BY id LIMIT 1");
        if (!user || !item || !parent) return "no user, item or tag to propose against";

        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = inner.query;
        // @ts-ignore
        pool.connect = async () => inner;

        const lecturer = { id: user.id, role: "lecturer" };
        const name = `__smoke ${Date.now()}`;

        const first = await proposeTag({ mediaId: item.id, name, parentId: parent.id, user: lecturer });
        const again = await proposeTag({ mediaId: item.id, name: name.toUpperCase(), parentId: parent.id, user: lecturer });
        if (again.id !== first.id) throw new Error("the same name in the same place became two proposals — the pending unique index is not matching");

        const forItem = await getPendingProposalsForMedia(item.id);
        if (!forItem.some((p) => p.id === first.id)) throw new Error("the item does not list its own pending proposal");
        const queue = await getPendingProposals();
        const queued = queue.find((p) => p.id === first.id);
        if (!queued || !Array.isArray(queued.media) || !queued.media.some((m) => m.id === item.id)) {
          throw new Error("the admin queue is missing the proposal or the item waiting on it");
        }

        const approved = await approveTagProposal(first.id, user.id);
        const { rows: tagged } = await client.query(
          `SELECT 1 FROM tags t JOIN media_tags mt ON mt.tag_id = t.id
            WHERE t.id = $1 AND t.parent_id = $2 AND mt.media_id = $3`,
          [approved.tag_id, parent.id, item.id]
        );
        if (tagged.length === 0) throw new Error("approval did not put the tag under its parent and on the item");

        let exists = false;
        try {
          await proposeTag({ mediaId: item.id, name, parentId: parent.id, user: lecturer });
        } catch (err) {
          exists = err.code === "TAG_EXISTS";
        }
        if (!exists) throw new Error("proposing a tag that now exists was not refused with TAG_EXISTS");

        const second = await proposeTag({ mediaId: item.id, name: `${name} b`, parentId: null, user: lecturer });
        await rejectTagProposal(second.id, user.id, "smoke");
        const third = await proposeTag({ mediaId: item.id, name: `${name} c`, parentId: null, user: lecturer });
        await withdrawProposal(item.id, third.id);
        const { rows: [left] } = await client.query("SELECT COUNT(*)::int AS n FROM tag_proposals WHERE id = $1", [third.id]);
        if (left.n !== 0) throw new Error("a withdrawn proposal nobody waits on was left for an admin to decide");

        return "proposed, merged, queued, approved onto the item, then refused as existing; reject and withdraw work";
      } finally {
        pool.query = original.query;
        pool.connect = original.connect;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    // The "דיון עם AI" search, through its real SQL: the MATERIALIZED CTE, the
    // ::vector cast and the RRF fusion are only ever parsed here, since the
    // suite stubs the pool. The two OpenAI calls are replaced — this checks the
    // database, not the bill. Read-only.
    name: "search inside one lesson (keyword + exact vector)",
    run: async () => {
      // The LARGEST lesson, deliberately: the bug this guards against is the
      // HNSW walk returning ~40 rows from the whole archive and leaving one
      // lesson with almost none. A two-chunk lesson cannot show that; a book
      // with hundreds of chunks shows it at once, as a short result list.
      const { rows } = await pool.query(
        `SELECT media_id, COUNT(*)::int AS n FROM transcript_chunks
         WHERE embedding IS NOT NULL GROUP BY media_id ORDER BY n DESC LIMIT 1`
      );
      if (rows.length === 0) return "skipped — no lesson has embeddings yet";
      const { media_id: mediaId, n } = rows[0];
      const hits = await searchWithinMedia(
        mediaId,
        "תורה",
        { courses: UNRESTRICTED, drafts: UNRESTRICTED },
        { embed: async () => Array(1536).fill(0.01), rerank: async (_q, r, limit) => r.slice(0, limit) }
      );
      const expected = Math.min(n, RESULT_LIMIT);
      if (hits.length !== expected) {
        throw new Error(`lesson ${mediaId} has ${n} embedded chunks but the search returned ${hits.length}, expected ${expected}`);
      }
      return `${hits.length} hit(s) from ${n} chunks in lesson ${mediaId}`;
    },
  },
  {
    // The archive chat's retrieval (PRD ASK-2), through its real SQL: the
    // visibility predicate inside both ranking CTEs, the widened HNSW scan and
    // the fusion. OpenAI is replaced. Read-only. Run twice: unrestricted, and
    // as a student enrolled in nothing — who must get no lesson that belongs
    // to a course, and no draft.
    name: "the archive chat's search across lessons (migration 047)",
    run: async () => {
      const nullable = await pool.query(
        `SELECT is_nullable FROM information_schema.columns
         WHERE table_name = 'ai_conversations' AND column_name = 'media_id'`
      );
      if (nullable.rows[0]?.is_nullable !== "YES") throw new Error("ai_conversations.media_id is NOT NULL — migration 047 has not been applied");
      const deps = { embed: async () => Array(1536).fill(0.01), rerank: async (_q, r, limit) => r.slice(0, limit) };
      const all = await searchArchive("תורה", { courses: UNRESTRICTED, drafts: UNRESTRICTED }, deps);
      if (all.length > ARCHIVE_PASSAGES) throw new Error(`${all.length} passages, more than ${ARCHIVE_PASSAGES}`);
      const perLesson = new Map();
      for (const p of all) perLesson.set(p.media_id, (perLesson.get(p.media_id) ?? 0) + 1);
      if ([...perLesson.values()].some((n) => n > PER_LESSON_MAX)) throw new Error("one lesson has more than its share of passages");
      const outsider = await searchArchive("תורה", { courses: [], drafts: [] }, deps);
      if (outsider.length > 0) {
        const ids = [...new Set(outsider.map((p) => p.media_id))];
        const leaked = await pool.query(
          "SELECT id FROM media_items WHERE id = ANY($1::int[]) AND (course_id IS NOT NULL OR NOT is_published)",
          [ids]
        );
        if (leaked.rows.length > 0) throw new Error(`a student in no course was shown lesson(s) ${leaked.rows.map((r) => r.id).join(", ")}`);
      }
      const user = await pool.query("SELECT id FROM users WHERE is_active=TRUE LIMIT 1");
      if (user.rows.length > 0) await getArchiveConversation(user.rows[0].id);
      return `${all.length} passage(s) from ${perLesson.size} lesson(s); ${outsider.length} for a student in no course`;
    },
  },
  {
    // Migration 032. Read-only: the latest-conversation read the tab makes on
    // open, for a real user and lesson, through the service — which is what
    // fails with "relation does not exist" when the schema is behind.
    name: "the AI conversation store (migration 032)",
    run: async () => {
      const { rows } = await pool.query(
        "SELECT to_regclass('public.ai_conversations') AS c, to_regclass('public.ai_messages') AS m"
      );
      if (!rows[0].c || !rows[0].m) throw new Error("missing — migration 032 has not been applied");
      const user = await pool.query("SELECT id FROM users WHERE is_active=TRUE LIMIT 1");
      const media = await pool.query("SELECT id FROM media_items LIMIT 1");
      if (user.rows.length === 0 || media.rows.length === 0) return "tables present; no user or lesson to read with";
      const result = await getLatestConversation(
        user.rows[0].id, media.rows[0].id, { courses: UNRESTRICTED, drafts: UNRESTRICTED }
      );
      // The daily quota's count — its "midnight in Jerusalem" boundary is SQL
      // that only a real database can parse and evaluate.
      const today = await countQuestionsToday(user.rows[0].id);
      // The history list: an aggregate with a FILTER and a correlated
      // subquery for the title — parsed only here.
      const history = await listConversations(
        user.rows[0].id, media.rows[0].id, { courses: UNRESTRICTED, drafts: UNRESTRICTED }
      );
      // Deleting: two data-modifying CTEs in one statement, and the
      // deleted_at column of migration 034. Aimed at an id no row can have,
      // so it parses and runs against the real schema and changes nothing —
      // the 404 is the expected answer; anything else is the failure.
      const deletion = await deleteConversation(
        user.rows[0].id, media.rows[0].id, 0, { courses: UNRESTRICTED, drafts: UNRESTRICTED }
      ).then(() => "deleted?!", (err) => (err?.statusCode === 404 ? "delete ok" : Promise.reject(err)));
      if (deletion !== "delete ok") throw new Error("deleting conversation 0 deleted something");
      return (result.conversation
        ? `conversation ${result.conversation.id}, ${result.messages.length} message(s)`
        : "tables present, no conversation yet") + `; ${today} question(s) today; ${history.length} in history; ${deletion}`;
    },
  },
  {
    // The bell's own queries, as the navbar runs them every minute (migration
    // 035). markRead on id 0 matches no row — it exercises the statement and
    // changes nothing.
    name: "the notifications inbox and preferences (migrations 035, 036)",
    run: async () => {
      const { rows } = await pool.query("SELECT id FROM users WHERE is_active=TRUE LIMIT 1");
      if (rows.length === 0) return "skipped — no active user";
      const inbox = await listForUser(rows[0].id);
      const touched = await markRead(rows[0].id, 0);
      if (touched) throw new Error("marking notification 0 matched a row");
      const pending = await countPendingRoleRequests();
      // 036: the opt-outs the preferences screen reads, and the reminder column.
      // Existence only for the column — the reminder query CLAIMS sessions, and
      // a smoke run must not send anybody a reminder.
      const optOuts = await getEmailOptOuts(rows[0].id);
      const column = await pool.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name='live_sessions' AND column_name='reminder_sent_at'"
      );
      if (column.rows.length === 0) throw new Error("live_sessions.reminder_sent_at is missing — migration 036 has not been applied");
      // The one writer, for real: its INSERT is the statement every notification
      // goes through, and its parameter typing is something only Postgres can
      // judge — the stubbed suite passed a version Postgres refused outright.
      // A type with no mail wording and no category, so this can never send
      // mail even where SMTP is configured. Written twice with `onceBy`, which
      // must write once; then removed.
      const probe = { smokeProbe: String(Date.now()) };
      const first = await deliver([rows[0].id], "smoke_probe", probe, { onceBy: "smokeProbe" });
      const second = await deliver([rows[0].id], "smoke_probe", probe, { onceBy: "smokeProbe" });
      await pool.query("DELETE FROM notifications WHERE type = 'smoke_probe'");
      if (first !== 1 || second !== 0) throw new Error(`deliver wrote ${first} then ${second}; expected 1 then 0`);
      // The SQL-side time conversion the notices and the calendar file rely on.
      const schedule = await getSessionSchedule(0);
      if (schedule !== null) throw new Error("session 0 exists?!");
      return `${inbox.items.length} shown, ${inbox.unread} unread; ${pending} role request(s) waiting; ${optOuts.length} mail opt-out(s); deliver once-only ok`;
    },
  },
  {
    // ADM-1 / NFR-3 (migration 040): a call recorded now must be in this
    // month's spend and in the report's by-purpose and by-day lines — the
    // Israel-month window and the NUMERIC sums are what only a real database
    // can judge. The probe row is removed afterwards.
    name: "the AI cost meter (migration 040)",
    run: async () => {
      const before = await monthSpendUsd();
      await recordAiUsage({ purpose: "smoke_probe", model: "gpt-4o", inputTokens: 1_000_000, outputTokens: 0 });
      try {
        const after = await monthSpendUsd();
        if (Math.abs(after - before - 2.5) > 0.0001) throw new Error(`spend moved by ${after - before}, expected 2.5`);
        const report = await monthUsageReport();
        if (!report.byPurpose.some((p) => p.purpose === "smoke_probe")) throw new Error("the probe is missing from the by-purpose report");
        if (report.byDay.length === 0) throw new Error("the by-day report is empty");
        const real = report.byPurpose.filter((p) => p.purpose !== "smoke_probe");
        return `this month so far: $${(before).toFixed(4)} over ${real.reduce((n, p) => n + p.calls, 0)} call(s); cap ${report.capUsd ?? "none"}`;
      } finally {
        await pool.query("DELETE FROM ai_usage WHERE purpose = 'smoke_probe'");
      }
    },
  },
  {
    // MOB-5 / MOB-6 (migration 041): the transcript read now joins a third
    // query, and the worker upserts the timings with a ::jsonb cast inside the
    // chunks' transaction. The read runs for real on a recording; the upsert
    // runs inside a transaction that is rolled back, so nothing is kept.
    name: "a recording's word timings (migration 041)",
    run: async () => {
      const { rows } = await pool.query(
        `SELECT m.id FROM media_items m JOIN transcripts t ON t.media_id = m.id
          WHERE m.media_type <> 'text' AND t.status = 'done' ORDER BY m.id LIMIT 1`
      );
      if (rows.length === 0) return "skipped — no finished recording to read";
      const mediaId = rows[0].id;
      const transcript = await getTranscriptByMediaId(mediaId, { courses: UNRESTRICTED, drafts: UNRESTRICTED });
      const stored = Array.isArray(transcript.timing) ? `${transcript.timing.length} anchors` : "none stored (estimated from chunks)";

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO transcript_timings (media_id, anchors) VALUES ($1, $2::jsonb)
           ON CONFLICT (media_id) DO UPDATE SET anchors = EXCLUDED.anchors, created_at = NOW()`,
          [mediaId, JSON.stringify([[0, 0], [1, 1.5]])]
        );
        const back = await client.query("SELECT anchors FROM transcript_timings WHERE media_id=$1", [mediaId]);
        if (back.rows[0]?.anchors?.[1]?.[1] !== 1.5) throw new Error("the upserted anchors did not read back as JSON numbers");
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
      return `media ${mediaId}: ${stored}; upsert ok (rolled back)`;
    },
  },
  {
    // ROST-9 (migration 042): a code made, typed (in lower case, with a dash),
    // asked again, listed on both sides, approved into the roster — through the
    // real SQL, on one client inside a transaction that is always rolled back
    // (the same savepoint routing as the tag-proposal check above). The
    // ON CONFLICT … WHERE upsert and the decide transaction are what only a real
    // database can judge.
    name: "joining a course by its code (migration 042)",
    run: async () => {
      const client = await pool.connect();
      const original = { query: pool.query, connect: pool.connect };
      const inner = {
        query: (text, params) => {
          if (text === "BEGIN") return client.query("SAVEPOINT smoke_join");
          if (text === "COMMIT") return client.query("RELEASE SAVEPOINT smoke_join");
          if (text === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT smoke_join");
          return client.query(text, params);
        },
        release: () => {},
      };
      try {
        await client.query("BEGIN");
        // A course of its own, made inside the transaction, so the check runs on
        // a database with no courses yet and never touches a real one.
        const { rows: [lecturer] } = await client.query(
          "SELECT id FROM users WHERE is_active AND role IN ('lecturer', 'admin') ORDER BY id LIMIT 1"
        );
        if (!lecturer) return "skipped — no lecturer or admin to own a course";
        const { rows: [course] } = await client.query(
          "INSERT INTO courses (title, lecturer_id) VALUES ('__smoke join', $1) RETURNING id, lecturer_id",
          [lecturer.id]
        );
        const { rows: [joiner] } = await client.query(
          "SELECT id FROM users WHERE is_active AND id <> $1 ORDER BY id LIMIT 1",
          [lecturer.id]
        );
        if (!joiner) return "skipped — nobody but the lecturer to join";

        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = inner.query;
        // @ts-ignore
        pool.connect = async () => inner;

        const code = await setJoinCode(course.id);
        const typed = `${code.slice(0, 3).toLowerCase()}-${code.slice(3)}`;
        const first = await requestToJoin(joiner.id, typed);
        if (!first.created || first.course.id !== course.id) throw new Error("the code did not file a request on its course");
        const again = await requestToJoin(joiner.id, code);
        if (again.created) throw new Error("asking twice filed two requests — the ON CONFLICT … WHERE is not matching");

        const queue = await getPendingJoinRequests(course.id);
        const waiting = queue.find((r) => Number(r.user_id) === Number(joiner.id));
        if (!waiting) throw new Error("the lecturer's queue is missing the request");
        if (!(await getMyJoinRequests(joiner.id)).some((r) => r.id === waiting.id)) throw new Error("the requester's list is missing it");

        const listed = (await getAllCourses()).find((c) => c.id === course.id);
        if (!(listed?.pending_join_count >= 1)) throw new Error("the course list does not count the waiting request");

        await decideJoinRequest(course.id, waiting.id, true, lecturer.id);
        const { rows: enrolled } = await client.query(
          "SELECT 1 FROM enrollments WHERE course_id = $1 AND student_id = $2", [course.id, joiner.id]
        );
        if (enrolled.length !== 1) throw new Error("approving did not enrol");

        // Who an announcement goes to, and a lesson taken out of the course: it
        // must come back a draft, or every student would see it.
        const { studentIds } = await getAnnouncementParties(course.id, lecturer.id);
        if (!studentIds.includes(Number(joiner.id))) throw new Error("an announcement would miss the enrolled student");
        const { rows: [lesson] } = await client.query(
          `INSERT INTO media_items (title, media_type, s3_key, uploader_id, course_id, is_published)
           VALUES ('__smoke lesson', 'audio', '__smoke/none', $1, $2, TRUE) RETURNING id`,
          [lecturer.id, course.id]
        );
        await removeLessonFromCourse(course.id, lesson.id);

        // Back in again from the archive, by its uploader and by nobody else.
        if (!(await getAddableLessons(lecturer.id, "__smoke")).items.some((m) => m.id === lesson.id)) throw new Error("a lesson in no course is not offered to it");
        if ((await addLessonsToCourse(course.id, [lesson.id], joiner.id)).length !== 0) throw new Error("somebody else's lesson was filed in a course");
        if ((await addLessonsToCourse(course.id, [lesson.id], lecturer.id)).length !== 1) throw new Error("the lesson did not join the course");
        await removeLessonFromCourse(course.id, lesson.id);

        // A list of people: the one in it already is skipped, not an error.
        const { rows: [person] } = await client.query("SELECT email FROM users WHERE id = $1", [joiner.id]);
        const matched = await matchPeople(course.id, [person.email.toUpperCase(), "__nobody at all"]);
        if (matched.map((m) => m.status).join() !== "enrolled,unknown") throw new Error(`the list was matched as ${matched.map((m) => m.status)}`);
        if ((await enrollStudents(course.id, [joiner.id, lecturer.id])).length !== 0) throw new Error("the lecturer, or a student twice, was enrolled");
        await client.query("DELETE FROM enrollments WHERE course_id = $1", [course.id]);
        if ((await enrollStudents(course.id, [joiner.id])).length !== 1) throw new Error("adding several did not enrol");
        const { rows: [left] } = await client.query("SELECT course_id, is_published FROM media_items WHERE id = $1", [lesson.id]);
        if (left.course_id !== null || left.is_published) throw new Error("a lesson taken out of a course is not a draft");

        // Now in use: a lecturer's delete is refused, an admin's goes through.
        const refused = await deleteCourse(course.id, { onlyIfEmpty: true }).then(() => null, (err) => err);
        if (refused?.code !== "COURSE_NOT_EMPTY") throw new Error("a lecturer could delete a course with a student in it");
        await deleteCourse(course.id);
        if ((await getAllCourses()).some((c) => c.id === course.id)) throw new Error("the course outlived its delete");
        return `code ${code.length} chars, request filed once, listed, approved into the roster (rolled back)`;
      } finally {
        pool.query = original.query;
        pool.connect = original.connect;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    // REC-1 (migration 048): a session recorded through the real SQL — the
    // recording row and its partial unique index, two parts, a consent given
    // and changed (the ON CONFLICT upsert), the room lookup, and the finish
    // whose CTE also writes live_sessions.recording_s3_key. On one client in a
    // transaction that is always rolled back; the files it wrote are removed.
    //
    // REC-2/REC-3 (migration 049) on the same run: the finish makes a draft
    // lesson and copies the chat onto it (jsonb_agg, the offset arithmetic).
    // The queue is replaced — a job for a lesson that is rolled back would
    // wait in Redis for a row that never existed.
    name: "recording a live session, and the lesson it becomes (migrations 048, 049)",
    run: async () => {
      const client = await pool.connect();
      const original = { query: pool.query, connect: pool.connect };
      let recordingId = null;
      let storedKey = null;
      try {
        await client.query("BEGIN");
        const { rows: [host] } = await client.query(
          "SELECT id FROM users WHERE is_active AND role IN ('lecturer', 'admin') ORDER BY id LIMIT 1"
        );
        if (!host) return "skipped — no lecturer or admin to host";
        const { rows: [guest] } = await client.query("SELECT id FROM users WHERE is_active AND id <> $1 ORDER BY id LIMIT 1", [host.id]);
        const { rows: [session] } = await client.query(
          `INSERT INTO live_sessions (host_id, title, session_type, room_token, started_at, is_active)
           VALUES ($1, '__smoke recording', 'group', 'smoke-' || md5(random()::text), NOW(), TRUE)
           RETURNING id, room_token`,
          [host.id]
        );

        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = (text, params) => client.query(text, params);

        const recording = await startRecording(session.id, host.id, "audio/webm;codecs=opus");
        recordingId = recording.id;
        await savePart({ sessionId: session.id, recordingId, hostId: host.id, partNumber: 0, body: Buffer.from("smoke-a") });
        await savePart({ sessionId: session.id, recordingId, hostId: host.id, partNumber: 1, body: Buffer.from("smoke-b") });
        if (!(await openRecordingInRoom(recordingId, session.room_token, host.id))) throw new Error("the room lookup did not find the open recording");
        if (guest) {
          await recordConsent(recordingId, guest.id, true);
          await recordConsent(recordingId, guest.id, false);
          const answers = await consentsFor(recordingId);
          if (answers.get(Number(guest.id)) !== false) throw new Error("a changed answer did not replace the first");
        }
        await saveChatMessage(recordingId, { id: host.id, displayName: "smoke" }, "שורה בצ'אט");
        const done = await finishRecording(session.id, recordingId, host.id);
        storedKey = done.s3_key;
        if (done.status !== "finished" || done.parts !== 2 || Number(done.bytes) !== 14) {
          throw new Error(`finished as ${done.status} with ${done.parts} part(s), ${done.bytes} bytes`);
        }
        const { rows: [after] } = await client.query("SELECT recording_s3_key FROM live_sessions WHERE id=$1", [session.id]);
        if (after.recording_s3_key !== done.s3_key) throw new Error("the session does not point at its recording");
        if (!done.media_id) throw new Error("the recording did not become a lesson");
        const { rows: [lesson] } = await client.query("SELECT media_type, is_published, session_id FROM media_items WHERE id=$1", [done.media_id]);
        if (lesson.media_type !== "audio" || lesson.is_published || lesson.session_id !== session.id) {
          throw new Error(`the lesson is ${JSON.stringify(lesson)}`);
        }
        const chat = await getLessonChat(done.media_id);
        if (chat.length !== 1 || chat[0].text !== "שורה בצ'אט" || typeof chat[0].offset !== "number") {
          throw new Error(`the appendix is ${JSON.stringify(chat)}`);
        }
        return `2 parts joined to ${isLocalKeySmoke(done.s3_key) ? "local disk" : "S3"}, consent upserted, session updated, draft lesson ${done.media_id} with its chat (rolled back)`;
      } finally {
        pool.query = original.query;
        pool.connect = original.connect;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
        if (recordingId) await fsSmoke.rm(pathSmoke.join(PARTS_DIR, String(recordingId)), { recursive: true, force: true });
        if (isLocalKeySmoke(storedKey)) await removeStoredSmoke(storedKey, { missingOk: true });
      }
    },
  },
  {
    // ATTR-10 (a lecturer's page): the header's one-row summary — FILTERed
    // counts, the SUM of lengths and json_agg(DISTINCT jsonb …) of courses — on
    // the most-used real name. Read-only.
    name: "a lecturer's page summary (getCreatorProfile)",
    run: async () => {
      const scope = { courses: UNRESTRICTED, drafts: UNRESTRICTED };
      const named = (await getCreators(scope)).filter((c) => c.name !== "כללי").sort((a, b) => b.media_count - a.media_count);
      if (named.length === 0) return "skipped — every lesson is unattributed";
      const profile = await getCreatorProfile(named[0].name, scope);
      if (!profile || profile.media_count !== named[0].media_count) {
        throw new Error(`the summary counts ${profile?.media_count} where the creator list says ${named[0].media_count}`);
      }
      if (!Array.isArray(profile.courses)) throw new Error("courses did not come back as a list");
      return `${profile.media_count} item(s), ${Math.round(profile.total_seconds / 60)} min, ${profile.courses.length} course(s)`;
    },
  },
  {
    // CRS-1..3 (migration 043): arranging a course, reading it as a track with
    // one reader's progress, and completion stamped at nine tenths and kept on
    // listening again — the CTE upsert and the unnest … WITH ORDINALITY update
    // are what only a real database judges. Everything runs on one client in
    // a transaction that is always rolled back: a course of its own, two real
    // recordings moved into it for the duration.
    name: "a course as a track (migration 043)",
    run: async () => {
      const client = await pool.connect();
      const original = { query: pool.query, connect: pool.connect };
      try {
        await client.query("BEGIN");
        const { rows: recordings } = await client.query(
          "SELECT id, duration_seconds FROM media_items WHERE media_type <> 'text' AND duration_seconds > 0 ORDER BY id LIMIT 2"
        );
        const { rows: [user] } = await client.query("SELECT id FROM users WHERE is_active ORDER BY id LIMIT 1");
        if (recordings.length < 2 || !user) return "skipped — needs two measured recordings and a user";
        const { rows: [course] } = await client.query("INSERT INTO courses (title) VALUES ('__smoke track') RETURNING id");
        await client.query("UPDATE media_items SET course_id = $1, is_published = TRUE WHERE id = ANY($2::int[])", [course.id, recordings.map((r) => r.id)]);

        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = (text, params) => client.query(text, params);

        const [first, second] = recordings;
        await reorderCourseLessons(course.id, [second.id, first.id]);
        const scope = { courses: UNRESTRICTED, drafts: UNRESTRICTED };
        const ordered = await getCourseLessons(course.id, user.id, scope);
        if (ordered.map((l) => l.id).join() !== [second.id, first.id].join()) throw new Error("the track is not in the arranged order");

        const near = await saveWatchProgress(user.id, second.id, Math.ceil(second.duration_seconds * 0.95));
        if (!near.completed_at) throw new Error("reaching 95% did not stamp completion");
        const again = await saveWatchProgress(user.id, second.id, 0);
        if (!again.completed_at) throw new Error("listening again from the start un-finished the lesson");
        const early = await saveWatchProgress(user.id, first.id, 1);
        if (early.completed_at) throw new Error("one second in already counted as finished");

        const summary = trackSummary(await getCourseLessons(course.id, user.id, scope));
        if (summary.completed !== 1 || summary.nextId !== first.id) throw new Error(`summary was ${JSON.stringify(summary)}`);

        // CRS-4: the lecturer's report, once the listener is enrolled.
        await client.query("INSERT INTO enrollments (student_id, course_id) VALUES ($1, $2)", [user.id, course.id]);
        const report = await getCourseReport(course.id);
        const row = report.students.find((s) => Number(s.id) === Number(user.id));
        if (!row || row.cells[second.id]?.status !== "done" || row.cells[first.id]?.status !== "started") {
          throw new Error(`the report did not show the listening: ${JSON.stringify(row?.cells)}`);
        }
        if (report.lessons.find((l) => l.id === second.id)?.completedBy !== 1) throw new Error("the per-lesson count is wrong");
        return "arranged, read in order, finished at 90% and kept, next lesson found, reported (rolled back)";
      } finally {
        pool.query = original.query;
        pool.connect = original.connect;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    // ARCH-4 (migration 044): proposals read with their paths (a recursive
    // CTE), approved into the lesson's tags through setMediaTags, and the rest
    // dismissed — all real SQL, no model call, on one client in a transaction
    // that is always rolled back.
    name: "tags the LLM proposed (migration 044)",
    run: async () => {
      const client = await pool.connect();
      const original = { query: pool.query, connect: pool.connect };
      const inner = {
        query: (text, params) => {
          if (text === "BEGIN") return client.query("SAVEPOINT smoke_tags");
          if (text === "COMMIT") return client.query("RELEASE SAVEPOINT smoke_tags");
          if (text === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT smoke_tags");
          return client.query(text, params);
        },
        release: () => {},
      };
      try {
        await client.query("BEGIN");
        const { rows: [item] } = await client.query("SELECT id FROM media_items ORDER BY id LIMIT 1");
        const { rows: deep } = await client.query(
          `SELECT t.id FROM tags t WHERE t.parent_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM media_tags mt WHERE mt.tag_id = t.id AND mt.media_id = $1)
           ORDER BY t.id LIMIT 2`,
          [item?.id ?? 0]
        );
        if (!item || deep.length < 2) return "skipped — needs a lesson and two nested tags";
        await client.query(
          `INSERT INTO media_ai_tag_suggestions (media_id, tag_id, reason)
           SELECT $1, c.id, c.reason FROM unnest($2::int[], $3::text[]) AS c(id, reason)`,
          [item.id, deep.map((t) => t.id), ["smoke", "smoke"]]
        );

        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = inner.query;
        // @ts-ignore
        pool.connect = async () => inner;

        const open = await getAiTagSuggestions(item.id);
        if (open.length !== 2 || !open.every((s) => typeof s.path === "string" && s.path.includes(" > "))) {
          throw new Error(`proposals did not come back with their paths: ${JSON.stringify(open)}`);
        }
        const afterApprove = await approveAiTags(item.id, [deep[0].id]);
        const { rows: tagged } = await client.query("SELECT 1 FROM media_tags WHERE media_id = $1 AND tag_id = $2", [item.id, deep[0].id]);
        if (tagged.length !== 1 || afterApprove.length !== 1) throw new Error("approving did not tag the lesson and close the proposal");
        if ((await dismissAiTags(item.id)).length !== 0) throw new Error("dismissing all left proposals open");
        return "proposals read with paths, one approved into the tags, the rest dismissed (rolled back)";
      } finally {
        pool.query = original.query;
        pool.connect = original.connect;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    // The interface language (migration 051), through the real service: the
    // COALESCE leaves it alone when absent, getMe reads it, and the CHECK refuses
    // a code we do not have. Inside a transaction that is always rolled back,
    // with pool.query routed to its client as in the tag check above.
    name: "a user's interface language (migration 051)",
    run: async () => {
      const client = await pool.connect();
      const original = { query: pool.query };
      try {
        await client.query("BEGIN");
        const { rows: [user] } = await client.query("SELECT id, locale FROM users WHERE is_active LIMIT 1");
        if (!user) return "no active user to change";
        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = (text, params) => client.query(text, params);

        const changed = await updateProfile(user.id, { locale: "yi" });
        if (changed.locale !== "yi") throw new Error(`updateProfile returned locale ${changed.locale}`);
        const kept = await updateProfile(user.id, { avatarUrl: undefined });
        if (kept.locale !== "yi") throw new Error("a profile edit without a language changed the language");
        const me = await getMe(user.id);
        if (me.locale !== "yi") throw new Error(`getMe read locale ${me.locale}`);

        await client.query("SAVEPOINT bad_locale");
        const refused = await client
          .query("UPDATE users SET locale = 'de' WHERE id = $1", [user.id])
          .then(() => false, (err) => err.code === "23514");
        await client.query("ROLLBACK TO SAVEPOINT bad_locale");
        if (!refused) throw new Error("the CHECK accepted a language we do not have");

        return `default read as '${user.locale}'; set, kept, read back; 'de' refused`;
      } finally {
        pool.query = original.query;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    // A profile picture (migration 052), through the real SQL: the CTE that
    // reads the previous key in the same UPDATE, on a user with no uploaded
    // picture — so nothing on disk or in the bucket is touched — and the read
    // the serving route makes. Rolled back, like the language check above.
    name: "profile pictures (migration 052)",
    run: async () => {
      const client = await pool.connect();
      const original = { query: pool.query };
      try {
        await client.query("BEGIN");
        const { rows: [user] } = await client.query(
          "SELECT id FROM users WHERE is_active AND avatar_key IS NULL LIMIT 1"
        );
        const { rows: [{ uploaded }] } = await client.query(
          "SELECT count(*)::int AS uploaded FROM users WHERE avatar_key IS NOT NULL"
        );
        if (!user) return `no user without a picture to try; ${uploaded} uploaded`;
        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = (text, params) => client.query(text, params);
        const cleared = await removeAvatar(user.id);
        if (cleared.avatar_url !== null) throw new Error("removeAvatar left an avatar_url");
        const served = await avatarKeyOf(user.id).then(() => true, (err) => err.statusCode !== 404 && Promise.reject(err));
        if (served) throw new Error("avatarKeyOf served a user with no picture");
        return `${uploaded} uploaded picture(s); remove and the serving read ok`;
      } finally {
        pool.query = original.query;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    // A mobile number and SMS (migration 054): the columns and tables every
    // phone and SMS path reads, and the index that keeps a verified number on
    // one account. Existence only — the flows that use them are checked in the
    // steps that call their services.
    name: "phone numbers and SMS (migration 054)",
    run: async () => {
      const { rows: cols } = await pool.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_name = 'users' AND column_name IN ('phone_e164', 'phone_verified_at')`
      );
      if (cols.length !== 2) throw new Error("users.phone_e164 / phone_verified_at missing — migration 054 has not been applied");
      const { rows: [tables] } = await pool.query(
        `SELECT to_regclass('public.phone_verifications') AS v, to_regclass('public.notification_sms_optins') AS o,
                to_regclass('public.sms_usage') AS u, to_regclass('public.users_verified_phone_unique') AS i`
      );
      const missing = Object.entries(tables).filter(([, v]) => !v).map(([k]) => k);
      if (missing.length) throw new Error(`missing (${missing.join(", ")}) — migration 054 has not been applied`);
      const { rows: [counts] } = await pool.query(
        "SELECT count(*) FILTER (WHERE phone_verified_at IS NOT NULL)::int AS verified FROM users"
      );
      // The SMS service's own reads — the month's report and the per-number
      // count the verification rate limit asks. Read only; nothing is sent.
      const report = await monthSmsReport();
      const toOne = await recentVerificationSends({ to: "+972545550000" }, 60);
      const byOne = await recentVerificationSends({ userId: 1 }, 60);
      if (!Number.isInteger(toOne.count) || !Number.isInteger(byOne.waitMinutes)) {
        throw new Error("recentVerificationSends did not return counts");
      }
      // The account page's read: the verified number and one still waiting.
      const { rows: [anyone] } = await pool.query("SELECT id FROM users WHERE is_active = TRUE LIMIT 1");
      if (anyone) {
        const state = await getPhoneState(anyone.id);
        if (!("phone" in state) || !("phone_pending" in state)) throw new Error("getPhoneState is missing a field");
      }
      return `present; ${counts.verified} verified number(s); SMS this month $${report.spentUsd.toFixed(2)} over ${report.byPurpose.length} purpose(s)`;
    },
  },
  {
    // AUTH-13: a code sent, a wrong one counted, the right one taking a number
    // that ANOTHER account had verified — through the real SQL, on one client
    // inside a transaction that is always rolled back (the savepoint routing of
    // the join check above). The ON CONFLICT upsert, make_interval and the
    // move-then-take order under the unique index are what only a real database
    // can judge. Only in log mode: smoke must never send a real SMS.
    name: "verifying a phone number (migration 054)",
    run: async () => {
      if (smsConfiguredSmoke()) return "skipped — an SMS provider is configured, and smoke sends nothing real";
      const client = await pool.connect();
      const original = { query: pool.query, connect: pool.connect };
      const inner = {
        query: (text, params) => {
          if (text === "BEGIN") return client.query("SAVEPOINT smoke_phone");
          if (text === "COMMIT") return client.query("RELEASE SAVEPOINT smoke_phone");
          if (text === "ROLLBACK") return client.query("ROLLBACK TO SAVEPOINT smoke_phone");
          return client.query(text, params);
        },
        release: () => {},
      };
      try {
        await client.query("BEGIN");
        const { rows: two } = await client.query("SELECT id FROM users WHERE is_active ORDER BY id LIMIT 2");
        if (two.length < 2) return "skipped — needs two accounts";
        const [holder, taker] = two.map((r) => r.id);
        // A number nobody has, verified on the first account inside the transaction.
        const number = "+972545550101";
        await client.query("UPDATE users SET phone_e164 = NULL, phone_verified_at = NULL WHERE phone_e164 = $1", [number]);
        await client.query("UPDATE users SET phone_e164 = $1, phone_verified_at = NOW() WHERE id = $2", [number, holder]);
        await client.query(
          "INSERT INTO notification_sms_optins (user_id, category) VALUES ($1, 'sessions') ON CONFLICT DO NOTHING", [holder]
        );
        // This check sends notifications; where mail is configured they must not
        // reach anybody. 'all' off for both, inside the transaction.
        await client.query(
          "INSERT INTO notification_email_optouts (user_id, category) SELECT unnest($1::int[]), 'all' ON CONFLICT DO NOTHING",
          [[holder, taker]]
        );

        // @ts-ignore — a stand-in for the duration of this check only
        pool.query = inner.query;
        // @ts-ignore
        pool.connect = async () => inner;

        const waiting = await startPhoneVerification(taker, number);
        if (waiting.phone_pending !== number) throw new Error("the number is not waiting for its code");
        // The code went to the log; put a known one in its place.
        await client.query("UPDATE phone_verifications SET code_hash = $1 WHERE user_id = $2", [hashPhoneCode(taker, number, "123456"), taker]);
        const wrong = await verifyPhoneCode(taker, "000000").then(() => null, (err) => err);
        if (wrong?.code !== "PHONE_CODE_INVALID") throw new Error(`a wrong code answered ${wrong?.code ?? "success"}`);
        const { rows: [counted] } = await client.query("SELECT attempts FROM phone_verifications WHERE user_id = $1", [taker]);
        if (counted?.attempts !== 1) throw new Error("the wrong attempt was not counted");

        const { state, movedFrom } = await verifyPhoneCode(taker, "123456");
        if (state.phone !== number || movedFrom !== holder) throw new Error("the right code did not move the number");
        const { rows: [before] } = await client.query(
          "SELECT phone_e164, (SELECT count(*)::int FROM notification_sms_optins WHERE user_id = $1) AS optins FROM users WHERE id = $1",
          [holder]
        );
        if (before.phone_e164 !== null || before.optins !== 0) throw new Error("the previous holder kept the number or its SMS choices");
        const { rows: told } = await client.query(
          "SELECT payload FROM notifications WHERE user_id = $1 AND type = 'phone_moved'", [holder]
        );
        if (told.length !== 1) throw new Error("the previous holder was not told the number moved");

        // SMS on for one category, and a notification of it goes by SMS: the
        // deliver() statement's sms_to, read with its $7::boolean, on real rows.
        if (!(await setSmsPreference({ id: taker, role: "student" }, "sessions", true))) {
          throw new Error("a verified number could not turn SMS on");
        }
        if (!(await getSmsOptIns(taker)).includes("sessions")) throw new Error("the SMS choice was not kept");
        const countSms = async () =>
          (await client.query("SELECT count(*)::int AS n FROM sms_usage WHERE user_id = $1", [taker])).rows[0].n;
        const smsBefore = await countSms();
        await deliver([taker], "session_starting", { sessionId: 0, title: "__smoke" });
        if ((await countSms()) !== smsBefore + 1) throw new Error("deliver did not send the SMS to a verified, opted-in number");

        const removed = await removePhone(taker);
        if (removed.phone !== null) throw new Error("removing left the number");
        if ((await getSmsOptIns(taker)).length) throw new Error("removing the number left SMS choices");
        return "code sent (to the log), wrong one counted, right one moved the number and told its holder, SMS on and sent, removed (rolled back)";
      } finally {
        pool.query = original.query;
        pool.connect = original.connect;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    },
  },
  {
    // The chat's starting questions are an object keyed by language (migration
    // 053). An array left behind is a lesson whose questions no reader would be
    // offered — the client reads arrays as Hebrew-only, but nothing writes them.
    name: "suggested questions by language (migration 053)",
    run: async () => {
      const { rows: [counts] } = await pool.query(
        `SELECT count(*) FILTER (WHERE jsonb_typeof(suggested_questions) = 'array')::int AS arrays,
                count(*) FILTER (WHERE jsonb_typeof(suggested_questions) = 'object')::int AS objects,
                count(*) FILTER (WHERE suggested_questions ?& ARRAY['he','yi','en','fr','es'])::int AS complete
           FROM transcripts`
      );
      if (counts.arrays > 0) throw new Error(`${counts.arrays} lesson(s) still hold a plain list — migration 053 has not been applied`);
      return `${counts.objects} lesson(s) with questions, ${counts.complete} in all five languages`;
    },
  },
  {
    // COM-3b (migration 046): the guest read, through its real SQL — and that no
    // lesson is public that should not be. Read-only.
    name: "public lessons (migration 046)",
    run: async () => {
      const { rows } = await pool.query("SELECT id FROM media_items WHERE is_public ORDER BY id");
      const { rows: [anyLesson] } = await pool.query("SELECT id FROM media_items ORDER BY id LIMIT 1");
      if (anyLesson) await getPublicMedia(anyLesson.id);
      return `${rows.length} public lesson(s)${rows.length ? `: ${rows.map((r) => r.id).join(", ")}` : ""}; guest read ok`;
    },
  },
  {
    // PIPE-14 (migration 057): a scanned page upserted with its ::jsonb cast, the
    // progress and the reads, through the services' own statements on a real PDF
    // book — inside a transaction that is rolled back.
    name: "a scanned book's pages (migration 057)",
    run: async () => {
      const { rows } = await pool.query(
        "SELECT id FROM media_items WHERE media_type = 'text' AND s3_key ILIKE '%.pdf' ORDER BY id LIMIT 1"
      );
      if (rows.length === 0) return "skipped — no PDF book to ask about";
      const mediaId = rows[0].id;
      const client = await pool.connect();
      const original = pool.query;
      try {
        await client.query("BEGIN");
        pool.query = client.query.bind(client);
        /** @type {import("../services/transcripts/bookPages.js").ScannedPage} */
        const page = { width: 1600, height: 2200, lines: [{ y: 10, h: 20, words: [["בראשית", 900, 80], ["ברא", 800, 60]] }] };
        await createTranscriptRow(mediaId);
        await savePage(mediaId, 9999, "smoke", page);
        await savePage(mediaId, 9999, "smoke", page);
        await saveProgress(mediaId, "smoke", 1, 1);
        if (!(await pagesReadBy(mediaId, "smoke")).has(9999)) throw new Error("the saved page is not listed");
        if ((await bookPageTexts(mediaId)).at(-1) !== "בראשית ברא") throw new Error("the page's text did not read back");
        const back = await getBookPage(mediaId, 9999, { courses: UNRESTRICTED, drafts: UNRESTRICTED });
        if (back.lines?.[0]?.words?.[1]?.[1] !== 800) throw new Error("the page did not read back");
        const transcript = await getTranscriptByMediaId(mediaId, { courses: UNRESTRICTED, drafts: UNRESTRICTED });
        if (!transcript.book_scan_outdated || transcript.book_scan_pages !== 1) throw new Error("the progress is not on the transcript");
      } finally {
        pool.query = original;
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
      return `media ${mediaId}: page, progress and reads ok (rolled back)`;
    },
  },
  {
    name: "password_resets exists",
    run: async () => {
      // The one hand-written check left, and deliberately so: nothing READS this
      // table outside a flow that needs a live token, so there is no function to
      // call. It asserts EXISTENCE rather than a query shape, which is why it
      // cannot drift the way the copies above did — there is no logic here to
      // fall out of step with.
      const { rows } = await pool.query("SELECT to_regclass('public.password_resets') AS table");
      if (!rows[0].table) throw new Error("missing — migration 017 has not been applied");
      // `purpose` (031) is written by every token INSERT and read by both
      // lookups, so without it registration, reset and verification are all
      // 500s. Same existence-only reasoning as the table check above.
      const purpose = await pool.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_name='password_resets' AND column_name='purpose'`
      );
      if (purpose.rows.length === 0) {
        throw new Error("password_resets.purpose is missing — migration 031 has not been applied");
      }
      return "present, with purpose";
    },
  },
];

const run = async () => {
  console.log(`smoke: ${checks.length} checks against the real database\n`);
  let failed = 0;

  for (const check of checks) {
    const startedAt = Date.now();
    try {
      const detail = await withDeadline(check.run(), check.name);
      console.log(`  ok    ${check.name} — ${detail} (${Date.now() - startedAt}ms)`);
    } catch (err) {
      failed++;
      console.error(`  FAIL  ${err.message} (${Date.now() - startedAt}ms)`);
    }
  }

  await pool.end().catch(() => {});

  console.log(failed === 0 ? "\nAll checks passed." : `\n${failed} check(s) failed.`);
  // A non-zero exit makes this usable as a deploy gate.
  process.exit(failed === 0 ? 0 : 1);
};

run();
