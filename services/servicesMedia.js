// @ts-check
import { pool } from "../db/pool.js";
import { visibleMediaSql, scopeParams } from "../lib/permissions.js";
import { notFound, badRequest, ERROR_CODES } from "../lib/AppError.js";
import { DEFAULT_MEDIA_SORT } from "../lib/validate.js";
import { escapeLike } from "../lib/sqlLike.js";

// ── Attribution ─────────────────────────────────────────────────────────────
//
// What a media item stores when nobody said who taught or wrote it. Every row
// has a value: the column is NOT NULL and 020_creator_name.sql defaults to this,
// so "unattributed" is a real answer rather than a null every caller has to
// think about.
export const DEFAULT_CREATOR = "כללי";

// Matches VARCHAR(120) in 020_creator_name.sql. SQL cannot import this, so the
// migration carries a comment naming this constant — the pair has to change
// together, and a column narrower than the check turns a clear 400 into a driver
// error. Same arrangement as playlists.title and TITLE_MAX in servicesSaves.
const CREATOR_NAME_MAX = 120;

// Normalising lives HERE, not in the controller, so the rule holds for anything
// that writes a media row — a direct API call, a future import script, the
// recording feature. A blank field and an absent one mean the same thing and
// must not produce different rows.
//
// Whitespace-only is treated as blank on purpose: a name of " " would otherwise
// become a distinct "creator" that sorts to the top of every filter list and is
// impossible to type again.
//
// A tool's own name is blank too (UI_UX_FIXES 5.2). Lessons reached the archive
// attributed to "AI" or "ToolLLM": nothing in this repository writes either
// word, so they arrived as `creatorName` from a client — an automated uploader
// filling the field with its own label — and were stored as if a person had
// said the lesson. Neither is anyone's name, so both store what an empty field
// stores. Compared without case or surrounding space; matched whole, so a real
// name that merely contains the letters is untouched.
export const PLACEHOLDER_CREATORS = ["ai", "toolllm"];
const isPlaceholderCreator = (trimmed) => PLACEHOLDER_CREATORS.includes(trimmed.toLowerCase());

const cleanCreatorName = (value) => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || isPlaceholderCreator(trimmed)) return DEFAULT_CREATOR;
  if (trimmed.length > CREATOR_NAME_MAX) {
    throw badRequest(`Creator name must be at most ${CREATOR_NAME_MAX} characters`);
  }
  return trimmed;
};

// The course and the teaching lecturer travel with every media row so the
// archive can label a card without a second request per item. `lecturer_name`
// falls back to the uploader: most existing items have no lecturer_id, and
// showing nothing there reads as missing data rather than "not recorded yet".
// `has_transcript` rides along so an archive card can decide whether to offer
// "download transcript" without a request per card. EXISTS rather than a join:
// the answer is a boolean and joining transcript_chunks would multiply the media
// rows. It asks for actual content — a transcripts row can exist while still
// pending or failed, and offering a download that produces an empty file is
// worse than not offering it.
const MEDIA_COLUMNS = `
  m.*,
  u.display_name AS uploader_name,
  c.title AS course_title,
  COALESCE(l.display_name, u.display_name) AS lecturer_name,
  (
    EXISTS (SELECT 1 FROM transcript_chunks tc WHERE tc.media_id = m.id)
    OR EXISTS (
      SELECT 1 FROM transcripts t
      WHERE t.media_id = m.id AND COALESCE(t.edited_text, '') <> ''
    )
  ) AS has_transcript,
  -- How many people liked this. Until now a like was recorded and then only ever
  -- read back to the person who left it, so the button lit up for them and told
  -- nobody else anything: a lecturer had no way to know a lecture had landed, and
  -- an archive of hundreds gave no signal about which of them anyone valued.
  -- Aliased lk, not l — l is already the lecturer join above, and a subquery
  -- reusing it would silently resolve against the outer scope.
  (SELECT COUNT(*)::int FROM likes lk WHERE lk.media_id = m.id) AS like_count,
  -- The item's tags, as an array of names. A correlated subquery rather than a
  -- join: joining media_tags would multiply the media rows by their tag count
  -- and every aggregate above would then have to be re-thought. COALESCE so an
  -- untagged item arrives as [] and no caller has to branch on null.
  COALESCE(
    (SELECT ARRAY_AGG(t.name ORDER BY t.name)
     FROM media_tags mt JOIN tags t ON t.id = mt.tag_id
     WHERE mt.media_id = m.id),
    ARRAY[]::varchar[]
  ) AS tags,
  -- The same tags as IDS, and both are needed for different jobs. A card shows
  -- names; a form that edits them cannot work from names at all, because five
  -- names in this taxonomy occur in two branches — "שופטים" the parasha and
  -- "שופטים" the book — so re-saving a matched-by-name tag would file the item
  -- under whichever of the two happened to be found first.
  COALESCE(
    (SELECT ARRAY_AGG(mt.tag_id ORDER BY mt.tag_id)
     FROM media_tags mt
     WHERE mt.media_id = m.id),
    ARRAY[]::int[]
  ) AS tag_ids`;

const MEDIA_JOINS = `
  FROM media_items m
  LEFT JOIN users u ON m.uploader_id = u.id
  LEFT JOIN users l ON m.lecturer_id = l.id
  LEFT JOIN courses c ON m.course_id = c.id`;

// The zone the platform's days are measured in. See the date filter below.
const DISPLAY_TIMEZONE = "Asia/Jerusalem";

// A stored UTC timestamp, as the calendar date a reader here would call it.
const localDateSql = (column) =>
  `(${column} AT TIME ZONE 'UTC' AT TIME ZONE '${DISPLAY_TIMEZONE}')::date`;

// The archive's sort orders, by the names lib/validate.js accepts. Fixed SQL
// keyed by a validated name — the caller's value selects one of these and is
// never itself written into the query.
//
// Every order ends on the same tie-break, newest first and then by id. Without
// one, two lessons with the same title or the same number of likes come back in
// whatever order the planner happens to produce, which can differ between two
// loads of the same page — cards that swap places on a refresh.
//
// LOWER() on the two names: Hebrew has no case, but a title or a lecturer typed
// in English would otherwise sort every capitalised one ahead of every
// lower-case one. `like_count` is the output column MEDIA_COLUMNS computes,
// which ORDER BY may name directly.
const TIE_BREAK = "m.created_at DESC, m.id DESC";

export const MEDIA_ORDER = {
  newest: TIE_BREAK,
  oldest: "m.created_at ASC, m.id ASC",
  title: `LOWER(m.title) ASC, ${TIE_BREAK}`,
  creator: `LOWER(m.creator_name) ASC, ${TIE_BREAK}`,
  liked: `like_count DESC, ${TIE_BREAK}`,
};

// ── The archive's filters, one function each ────────────────────────────────
//
// Each takes the filters the listing was asked for and `param`, which adds one
// value to the statement's parameters and answers its placeholder ("$3"), and
// returns the condition it adds — starting " AND " — or "" when it was not
// asked for. mediaFilterSql applies them in the order of MEDIA_FILTERS, after
// the visibility rule, so a new filter is one function and one entry there.
//
// Placeholders are numbered in the order param() is called, so a filter calls
// it once per value, before it writes the value's placeholder anywhere.
/**
 * @typedef {(filters: Record<string, any>, param: (value: any) => string) => string} MediaFilter
 */

// Any of the chosen types. An empty list is no filter, never "no types".
/** @type {MediaFilter} */
const typesFilter = ({ types }, param) =>
  (types?.length ? ` AND m.media_type = ANY(${param(types)}::media_type[])` : "");

/** @type {MediaFilter} */
const courseFilter = ({ courseId }, param) =>
  (courseId !== undefined ? ` AND m.course_id=${param(courseId)}` : "");

/** @type {MediaFilter} */
const publishedFilter = ({ published }, param) =>
  (published !== undefined ? ` AND m.is_published=${param(published)}` : "");

// The creator is a narrowing filter like the type, not part of the search: it
// is chosen from a list of exact values, so an exact match is what it means.
/** @type {MediaFilter} */
const creatorFilter = ({ creator }, param) =>
  (creator ? ` AND m.creator_name = ${param(creator)}` : "");

// ── Search ────────────────────────────────────────────────────────────
//
// Over the title, the attribution AND the tags. It used to be the title alone,
// which made typing a tag name into the search box return nothing while the
// filter beside it found ten items — two controls answering the same question
// differently, with nothing on screen to explain why.
//
// By NAME here, deliberately, and it is not the ambiguity the tag filter
// avoids: a search is "find me anything that mentions this", so matching both
// שופטים the parasha and שופטים the book is the right answer. The filter is
// where the caller says which one they meant.
/** @type {MediaFilter} */
const searchFilter = ({ search }, param) => {
  if (!search) return "";
  const term = param(`%${escapeLike(search)}%`);
  return ` AND (
      m.title ILIKE ${term}
      OR m.creator_name ILIKE ${term}
      OR EXISTS (
        SELECT 1 FROM media_tags mt
        JOIN tags t ON t.id = mt.tag_id
        WHERE mt.media_id = m.id AND t.name ILIKE ${term}
      )
    )`;
};

// ── Tags ──────────────────────────────────────────────────────────────
//
// By ID, not by name. The taxonomy in migration 025 legitimately repeats five
// names in different branches — שופטים is both a parasha and a book — so a
// name filter would silently match both and there is no way for the caller to
// say which one it meant.
//
// Choosing a tag also chooses everything BENEATH it: picking "תורה" finds a
// shiur tagged "וירא", which is the whole point of a hierarchy.
//
// ── OR inside a heading, AND between headings ─────────────────────────
//
// Two chosen tags under the SAME top-level heading are alternatives; two under
// different headings are conditions. "בהר or בחוקותי" and "something in תנ"ך
// that is also about מוסר" are both ordinary requests, and this is the only
// arrangement that lets both be asked.
//
// It used to be AND across every chosen tag, and that made the commonest
// request in the archive impossible: choosing two parashot asked for a shiur
// that is simultaneously on both, of which there are almost none. The user saw
// an empty archive and concluded the filter was broken — which is exactly what
// it was.
//
// So the unit of AND is the HEADING (the root of the branch a choice sits in),
// not the choice. Each chosen id is walked UP to the root it belongs to and
// DOWN into its own subtree; an item satisfies a heading if it carries
// anything in any subtree chosen under it, and must satisfy every heading
// named. With one heading chosen this is a plain OR; with one tag it is what
// it always was.
/** @type {MediaFilter} */
const tagsFilter = ({ tagIds }, param) => {
  if (!(Array.isArray(tagIds) && tagIds.length > 0)) return "";
  const ids = param(tagIds);
  // The heading each chosen tag belongs to, and every tag underneath the
  // choice. Written once as a string because the count below has to be
  // measured against the same walk — a second, differently-written copy is how
  // "matched every heading" and "how many headings were named" come to
  // disagree.
  const facets = `
        WITH RECURSIVE up AS (
          SELECT id AS chosen_id, id AS node_id, parent_id FROM tags WHERE id = ANY(${ids}::int[])
          UNION ALL
          SELECT u.chosen_id, t.id, t.parent_id FROM tags t JOIN up u ON t.id = u.parent_id
        ),
        heading AS (SELECT chosen_id, node_id AS facet_id FROM up WHERE parent_id IS NULL),
        down AS (
          SELECT id AS chosen_id, id AS tag_id FROM tags WHERE id = ANY(${ids}::int[])
          UNION ALL
          SELECT d.chosen_id, t.id FROM tags t JOIN down d ON t.parent_id = d.tag_id
        )`;
  return ` AND (
      SELECT COUNT(DISTINCT sub.facet_id)
      FROM media_tags mt
      JOIN (${facets}
        SELECT h.facet_id, d.tag_id FROM down d JOIN heading h ON h.chosen_id = d.chosen_id
      ) sub ON sub.tag_id = mt.tag_id
      WHERE mt.media_id = m.id
    ) = (${facets}
      SELECT COUNT(DISTINCT facet_id) FROM heading
    )`;
};

// ── Tags taken back out ───────────────────────────────────────────────
//
// "Everything in תורה except שמות" — a request the filter above cannot express
// on its own, and the reason it cannot is worth stating so nobody tries the
// shortcut again. Chosen tags combine with AND, so naming the four books to
// keep asks for an item that is in בראשית and in שמות at once, and nothing is:
// the archive comes back empty. Removal has to be its own list.
//
// An exclusion removes the whole SUBTREE, exactly as a choice adds one — the
// hierarchy has to mean the same thing in both directions, or excluding שמות
// would leave every parasha inside it still showing.
//
// NOT EXISTS rather than a count: one excluded tag on the item is enough, and
// there is nothing to tally. It is also independent of the filter above, which
// is what lets "everything except X" be asked with no positive choice at all —
// a legitimate request, and one that would otherwise have no way to be made.
/** @type {MediaFilter} */
const excludedTagsFilter = ({ excludeTagIds }, param) => {
  if (!(Array.isArray(excludeTagIds) && excludeTagIds.length > 0)) return "";
  return ` AND NOT EXISTS (
      SELECT 1
      FROM media_tags mt
      JOIN (
        WITH RECURSIVE excluded_descendants AS (
          SELECT id AS tag_id FROM tags WHERE id = ANY(${param(excludeTagIds)}::int[])
          UNION ALL
          SELECT t.id FROM tags t JOIN excluded_descendants e ON t.parent_id = e.tag_id
        )
        SELECT tag_id FROM excluded_descendants
      ) sub ON sub.tag_id = mt.tag_id
      WHERE mt.media_id = m.id
    )`;
};

// ── Upload date ───────────────────────────────────────────────────────
//
// Both ends optional and independent, so "everything since March" and
// "everything before March" are both expressible.
//
// Compared as a LOCAL date, not as a UTC one, and that is a correctness fix
// rather than a nicety. created_at is a TIMESTAMP stored in UTC; Israel is two
// or three hours ahead. A shiur uploaded at 00:30 on the 6th is stored as
// 21:30 or 22:30 on the FIFTH, so a plain comparison filed it under the wrong
// day — and only ever for uploads near midnight, which makes the symptom look
// random rather than systematic.
//
// The zone is named rather than taken from the request: this is a Hebrew,
// Israel-facing platform, and a filter that quietly changed meaning with the
// reader's laptop clock would be worse than one that is explicit. It is stated
// in one constant so a second audience is a one-line change.
/** @type {MediaFilter} */
const uploadedAfterFilter = ({ uploadedAfter }, param) =>
  (uploadedAfter ? ` AND ${localDateSql("m.created_at")} >= ${param(uploadedAfter)}::date` : "");

// Inclusive of the chosen day. Comparing the local DATE rather than the
// timestamp is what makes that true without the "+ 1 day" arithmetic the
// previous version needed — and that arithmetic was in UTC too.
/** @type {MediaFilter} */
const uploadedBeforeFilter = ({ uploadedBefore }, param) =>
  (uploadedBefore ? ` AND ${localDateSql("m.created_at")} <= ${param(uploadedBefore)}::date` : "");

// The length of a recording, from duration_seconds (measured at upload — see
// lib/mediaDuration.js — and backfilled for older rows).
//
// Asking for a length at all means asking for something to listen to or
// watch, so a document — which has no length — is left out, and so is a
// recording whose length is not known: placing it in a range it might not
// belong to would be a guess shown as a fact. Min inclusive, max exclusive,
// so neighbouring ranges meet without overlapping.
/** @type {MediaFilter} */
const lengthFilter = ({ minDuration, maxDuration }, param) => {
  const hasMin = Number.isInteger(minDuration);
  const hasMax = Number.isInteger(maxDuration);
  if (!hasMin && !hasMax) return "";
  return " AND m.media_type <> 'text' AND m.duration_seconds IS NOT NULL"
    + (hasMin ? ` AND m.duration_seconds >= ${param(minDuration)}` : "")
    + (hasMax ? ` AND m.duration_seconds < ${param(maxDuration)}` : "");
};

// The order the conditions are written in, and so the order of their
// placeholders — test/mediaFilterSql.test.js holds the statement to it.
/** @type {MediaFilter[]} */
const MEDIA_FILTERS = [
  typesFilter,
  courseFilter,
  publishedFilter,
  creatorFilter,
  searchFilter,
  tagsFilter,
  excludedTagsFilter,
  uploadedAfterFilter,
  uploadedBeforeFilter,
  lengthFilter,
];

// ── The archive's WHERE clause, built once ──────────────────────────────────
//
// Three readers share it: the whole list (getAllMedia — the smoke checks and
// any caller that genuinely wants everything), one page of it (getMediaPage —
// the archive screen, PRD ARCH-1), and how many rows it matches (countMedia —
// the "N תוצאות" above the grid). One builder rather than three copies, so the
// count can never disagree with the pages it is counting.
//
// Returns the clause (starting at WHERE) and its parameters; callers append
// their own ORDER BY / LIMIT after it.
//
// `scope` is the viewer's { courses, drafts } from viewerScopeFor, and it is its
// own argument rather than one more field among the filters: it is not a filter
// the caller may or may not supply, it is the condition under which any of these
// rows may be returned at all.
/**
 * @param {{ courses?: number[]|null, drafts?: number[]|null } | undefined} scope
 * @param {Record<string, any>} [filters]
 */
const mediaFilterSql = (scope, filters = {}) => {
  // The visibility rule opens the WHERE clause rather than being one more
  // filter in the list, and that is the point. `WHERE 1=1` with the rule as an
  // optional addition put it one forgotten argument away from listing the whole
  // library.
  //
  // An ABSENT scope fails closed — published lessons in no course, nobody's
  // drafts — while null, on either half, is "unrestricted". scopeParams
  // (lib/permissions.js) is where that `=== undefined` distinction is drawn, the
  // same one updateMedia draws with `"courseId" in body`, and optionalSeconds
  // with zero: presence is not the same question as value.
  //
  // Annotated because the elements are of mixed type: without it the array
  // infers from its first element and every push below is an error.
  /** @type {Array<string|number|boolean|number[]|string[]|null>} */
  const params = [...scopeParams(scope)];
  const param = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  const where = MEDIA_FILTERS.reduce(
    (sql, filter) => sql + filter(filters, param),
    `WHERE ${visibleMediaSql("$1", "m", "$2")}`
  );
  return { where, params };
};

const orderFor = (filters) => MEDIA_ORDER[filters.sort] ?? MEDIA_ORDER[DEFAULT_MEDIA_SORT];

/**
 * @param {{ courses?: number[]|null, drafts?: number[]|null }} scope  from viewerScopeFor
 * @param {Record<string, any>} [filters]
 */
export const getAllMedia = async (scope, filters = {}) => {
  const { where, params } = mediaFilterSql(scope, filters);
  const result = await pool.query(
    `SELECT ${MEDIA_COLUMNS} ${MEDIA_JOINS} ${where} ORDER BY ${orderFor(filters)}`,
    params
  );
  return result.rows;
};

// ── One page (ARCH-1) ───────────────────────────────────────────────────────
//
// The archive used to load the whole visible library in one request, every row
// running MEDIA_COLUMNS' correlated subqueries — fine at forty items, a
// multi-second first paint at a few thousand.
//
// OFFSET rather than keyset, deliberately. Keyset paging needs a WHERE on the
// sort key, and two of the five orders sort by something that is not a column:
// LOWER(title) is expressible, like_count is a subquery in the SELECT list that
// a WHERE cannot see. Offset handles all five identically, and every order ends
// on the same unique tie-break (TIE_BREAK), so a page boundary is stable.
// What it gives up: an upload while somebody is scrolling shifts later rows by
// one, so the next page can repeat a card — the client drops a repeated id —
// and a deletion can skip one. The cursor the API hands out is opaque
// (lib/validate.js → encodeMediaCursor), so moving to keyset later changes
// nothing a client can see.
//
// LIMIT one more than asked: the extra row is how "is there a next page" is
// answered without a second query.
/**
 * @param {{ courses?: number[]|null, drafts?: number[]|null }} scope  from viewerScopeFor
 * @param {Record<string, any>} filters
 * @param {{ limit: number, offset: number }} page
 * @returns {Promise<{ items: any[], hasMore: boolean }>}
 */
export const getMediaPage = async (scope, filters, { limit, offset }) => {
  const { where, params } = mediaFilterSql(scope, filters);
  params.push(limit + 1, offset);
  const result = await pool.query(
    `SELECT ${MEDIA_COLUMNS} ${MEDIA_JOINS} ${where}
     ORDER BY ${orderFor(filters)}
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return { items: result.rows.slice(0, limit), hasMore: result.rows.length > limit };
};

// How many rows the filter matches, for "N תוצאות". Cheap on purpose: the same
// WHERE over media_items alone — none of MEDIA_COLUMNS' per-row subqueries and
// none of its joins, which add nothing to a count — and asked only for the
// first page, since scrolling does not change the answer.
/**
 * @param {{ courses?: number[]|null, drafts?: number[]|null }} scope  from viewerScopeFor
 * @param {Record<string, any>} filters
 */
export const countMedia = async (scope, filters) => {
  const { where, params } = mediaFilterSql(scope, filters);
  const result = await pool.query(`SELECT COUNT(*)::int AS count FROM media_items m ${where}`, params);
  return result.rows[0]?.count ?? 0;
};

// "Carry on where you left off" — the watch history, newest first.
//
// Built on MEDIA_COLUMNS and MEDIA_JOINS rather than its own column list, because
// what it returns is rendered by the same cards as the archive: a second list
// here would drift, and the symptom would be a shelf whose cards quietly lost
// their course label or their download button.
//
// The visibility rule applies to it like everything else, and here it earns its
// keep twice over: a lecture watched before the student was unenrolled — or
// before it was unpublished — drops off the shelf instead of sitting there as a
// card that 404s when clicked.
//
// A position of zero is excluded rather than shown: there is nothing to carry on
// from, and the row exists only because the player reported a position once.
export const getContinueWatching = async (userId, scope, limit = 12) => {
  const result = await pool.query(
    `SELECT ${MEDIA_COLUMNS},
            wp.last_position_seconds,
            wp.last_watched_at
     ${MEDIA_JOINS}
     JOIN watch_progress wp ON wp.media_id = m.id
     WHERE wp.user_id = $1
       AND wp.last_position_seconds > 0
       AND ${visibleMediaSql("$2", "m", "$3")}
     ORDER BY wp.last_watched_at DESC
     LIMIT $4`,
    [userId, scope.courses, scope.drafts, limit]
  );
  return result.rows;
};

// Everything the reader was in, newest first (migration 055) — every kind of
// lesson, a book as much as a recording. A lesson's time is the later of its
// last opening (media_views) and its last played second (watch_progress), so
// one played in the bottom player without its page ever being opened is here
// too. Unlike getContinueWatching, a position of zero is no reason to leave a
// lesson out: having been in it is the whole entry. last_position_seconds
// rides along (null for a book), so a recording at the top can be resumed.
// The visibility rule, as everywhere: a lesson the reader may no longer see
// drops out rather than being a card that 404s.
export const getHistory = async (userId, scope, limit = 48) => {
  const result = await pool.query(
    `WITH seen AS (
       SELECT media_id, MAX(at) AS last_seen_at
         FROM (
           SELECT media_id, last_viewed_at AS at FROM media_views WHERE user_id = $1
           UNION ALL
           SELECT media_id, last_watched_at FROM watch_progress WHERE user_id = $1
         ) visits
        GROUP BY media_id
     )
     SELECT ${MEDIA_COLUMNS},
            s.last_seen_at,
            wp.last_position_seconds
     ${MEDIA_JOINS}
     JOIN seen s ON s.media_id = m.id
     LEFT JOIN watch_progress wp ON wp.media_id = m.id AND wp.user_id = $1
     WHERE ${visibleMediaSql("$2", "m", "$3")}
     ORDER BY s.last_seen_at DESC, m.id DESC
     LIMIT $4`,
    [userId, scope.courses, scope.drafts, limit]
  );
  return result.rows;
};

// The reader opened this lesson's page: its visit moves to now. The caller has
// already asked the visibility guard, so this never records a hidden lesson.
export const recordView = async (userId, mediaId) => {
  await pool.query(
    `INSERT INTO media_views (user_id, media_id, last_viewed_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (user_id, media_id) DO UPDATE SET last_viewed_at = NOW()`,
    [userId, mediaId]
  );
};

// A lesson as a guest may see it (PRD COM-3b, migration 046): only while it is
// both public and published, and only what a guest page shows — the summary
// and key points with it, never the transcript or anything about readers.
// s3_key rides along for the stream and is stripped before anything is sent.
// Null for every other lesson, so the caller answers a hidden lesson exactly
// like a missing one.
export const getPublicMedia = async (id) => {
  const { rows } = await pool.query(
    `SELECT m.id, m.title, m.description, m.media_type, m.duration_seconds, m.creator_name,
            m.thumbnail_url, m.created_at, m.s3_key, c.title AS course_title,
            t.ai_summary, t.ai_key_points
       FROM media_items m
       LEFT JOIN courses c ON c.id = m.course_id
       LEFT JOIN transcripts t ON t.media_id = m.id
      WHERE m.id = $1 AND m.is_public AND m.is_published`,
    [id]
  );
  return rows[0] ?? null;
};

export const getMediaById = async (id) => {
  const result = await pool.query(
    `SELECT ${MEDIA_COLUMNS} ${MEDIA_JOINS} WHERE m.id=$1`,
    [id]
  );
  if (result.rows.length === 0) throw notFound("Media not found", ERROR_CODES.MEDIA_NOT_FOUND);
  return result.rows[0];
};

// What kind of lesson it is and where its file is — all the LLM worker needs to
// prepare its text, without getMediaById's joined card. null when the row is
// gone (deleted while its job waited).
export const getMediaSource = async (id) => {
  const result = await pool.query("SELECT media_type, s3_key FROM media_items WHERE id=$1", [id]);
  return result.rows[0] ?? null;
};

export const createMedia = async (data) => {
  const { uploaderId, title, description, mediaType, s3Key, durationSeconds, thumbnailUrl, courseId, lecturerId, creatorName } = data;
  const result = await pool.query(
    `INSERT INTO media_items (uploader_id, title, description, media_type, s3_key, duration_seconds, thumbnail_url, course_id, lecturer_id, creator_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    // Passed explicitly rather than letting the column default fire: the default
    // only applies when the column is OMITTED from the INSERT, and this INSERT
    // names every column. cleanCreatorName is what turns an absent or blank
    // value into DEFAULT_CREATOR here.
    [uploaderId, title, description, mediaType, s3Key, durationSeconds, thumbnailUrl, courseId ?? null, lecturerId ?? null, cleanCreatorName(creatorName)]
  );
  return result.rows[0];
};

// course_id and lecturer_id use CASE rather than COALESCE, unlike every field
// above them. COALESCE cannot express "set this to NULL": it reads a null
// parameter as "leave it alone", which is right for a title and wrong for an
// association — removing a lesson from a course would be impossible. The
// accompanying booleans say whether the caller mentioned the field at all, which
// is the distinction COALESCE throws away.
export const updateMedia = async (id, data) => {
  const {
    title, description, isPublished, thumbnailUrl, durationSeconds,
    courseId, lecturerId, setCourse = false, setLecturer = false, creatorName, isPublic,
  } = data;
  // COALESCE, like title above it, and NOT the CASE treatment the two
  // associations get. The distinction those need — "set this to NULL" versus
  // "leave it alone" — does not exist here: the column is NOT NULL, so there is
  // no null to set. Clearing the field means DEFAULT_CREATOR, which
  // cleanCreatorName already produces from an empty string, so an editor who
  // deletes the text gets "כללי" rather than an error.
  const nextCreator = creatorName === undefined ? null : cleanCreatorName(creatorName);
  const result = await pool.query(
    `UPDATE media_items SET
      title = COALESCE($1, title),
      description = COALESCE($2, description),
      is_published = COALESCE($3, is_published),
      thumbnail_url = COALESCE($4, thumbnail_url),
      duration_seconds = COALESCE($5, duration_seconds),
      course_id = CASE WHEN $6::boolean THEN $7::int ELSE course_id END,
      lecturer_id = CASE WHEN $8::boolean THEN $9::int ELSE lecturer_id END,
      creator_name = COALESCE($11, creator_name),
      is_public = COALESCE($12, is_public)
    WHERE id=$10 RETURNING *`,
    [title, description, isPublished, thumbnailUrl, durationSeconds,
      setCourse, courseId ?? null, setLecturer, lecturerId ?? null, id, nextCreator, isPublic ?? null]
  );
  if (result.rows.length === 0) throw notFound("Media not found", ERROR_CODES.MEDIA_NOT_FOUND);
  return getMediaById(id);
};

// A recording's length, written once and only where it is still missing.
//
// The upload measures it (see createMedia in the controller); this is for the
// two places that come later — the transcription worker, which has the file
// open anyway, and the backfill script for rows uploaded before lengths were
// measured. "Only where missing" is what makes both of them safe to run any
// number of times: neither can overwrite a length the upload already wrote.
//
// Returns whether a row was changed.
export const setDurationIfMissing = async (id, durationSeconds) => {
  if (!Number.isInteger(durationSeconds) || durationSeconds <= 0) return false;
  const result = await pool.query(
    `UPDATE media_items SET duration_seconds = $2
     WHERE id = $1 AND duration_seconds IS NULL AND media_type <> 'text'
     RETURNING id`,
    [id, durationSeconds]
  );
  return result.rows.length > 0;
};

// The rows stored before cleanCreatorName refused the placeholders, for
// scripts/fix-leaked-creators.js: first what would change, then the change.
// Both select by the same predicate, so a dry run lists exactly what the real
// run updates.
const PLACEHOLDER_CREATOR_SQL = "LOWER(BTRIM(creator_name)) = ANY($1::text[])";

export const findPlaceholderCreators = async () => {
  const { rows } = await pool.query(
    `SELECT id, title, creator_name, media_type, uploader_id, created_at
       FROM media_items
      WHERE ${PLACEHOLDER_CREATOR_SQL}
      ORDER BY id`,
    [PLACEHOLDER_CREATORS]
  );
  return rows;
};

// To DEFAULT_CREATOR, not NULL: the column is NOT NULL by design (020) and
// "כללי" is the stored "nobody was named", which every screen already words as
// "no lecturer". Returns the ids changed.
export const clearPlaceholderCreators = async () => {
  const { rows } = await pool.query(
    `UPDATE media_items SET creator_name = $2
      WHERE ${PLACEHOLDER_CREATOR_SQL}
      RETURNING id`,
    [PLACEHOLDER_CREATORS, DEFAULT_CREATOR]
  );
  return rows.map((r) => r.id);
};

export const deleteMedia = async (id) => {
  const result = await pool.query("DELETE FROM media_items WHERE id=$1 RETURNING id", [id]);
  if (result.rows.length === 0) throw notFound("Media not found", ERROR_CODES.MEDIA_NOT_FOUND);
  return { deleted: true, id };
};

// completed_at (migration 043, PRD CRS-2): stamped the first time the position
// reaches nine tenths of the lesson's length (COMPLETE_SHARE in
// servicesCourseTrack.js — the same number is written here as SQL), and never
// cleared — listening again from the start must not un-finish a lesson. A
// lesson with no measured length cannot be judged and is never stamped.
export const saveWatchProgress = async (userId, mediaId, positionSeconds) => {
  const result = await pool.query(
    `WITH reached AS (
       SELECT CASE WHEN m.duration_seconds > 0 AND $3::int >= m.duration_seconds * 0.9 THEN NOW() END AS at
         FROM media_items m WHERE m.id = $2
     )
     INSERT INTO watch_progress (user_id, media_id, last_position_seconds, last_watched_at, completed_at)
     VALUES ($1, $2, $3, NOW(), (SELECT at FROM reached))
     ON CONFLICT (user_id, media_id)
     DO UPDATE SET last_position_seconds = $3, last_watched_at = NOW(),
                   completed_at = COALESCE(watch_progress.completed_at, (SELECT at FROM reached))
     RETURNING *`,
    [userId, mediaId, positionSeconds]
  );
  return result.rows[0];
};

export const getWatchProgress = async (userId, mediaId) => {
  const result = await pool.query(
    "SELECT * FROM watch_progress WHERE user_id=$1 AND media_id=$2",
    [userId, mediaId]
  );
  return result.rows[0] || null;
};

/**
 * Every distinct creator in the library, with how many items each has.
 *
 * Its own query rather than being derived from the listing, and that is the
 * whole reason it exists: the archive now filters SERVER-side, so the rows it
 * holds are the filtered ones. Deriving the dropdown from them meant that
 * choosing "הרב כהן" left a dropdown containing only "הרב כהן" — no way back and
 * no way across without clearing the filter first.
 *
 * Scoped by the same visibility rule as the listing. A student must not learn
 * from a filter menu that a lecturer they cannot see exists.
 */
// One lecturer's page (PRD ATTR-10): what the archive holds under this name,
// in one row — how many of each kind, how many hours of recordings, when the
// latest arrived, and the courses they appear in. Counted over what THIS caller
// may see, through the same predicate as the listing below it on the page, so
// the header can never promise lessons the grid will not show.
//
// Null when the caller can see nothing under the name — the controller answers
// that with a 404, the same as a name that was never used.
export const getCreatorProfile = async (name, scope) => {
  const { rows } = await pool.query(
    `SELECT m.creator_name AS name,
            COUNT(*)::int AS media_count,
            COUNT(*) FILTER (WHERE m.media_type = 'video')::int AS video_count,
            COUNT(*) FILTER (WHERE m.media_type = 'audio')::int AS audio_count,
            COUNT(*) FILTER (WHERE m.media_type = 'text')::int AS text_count,
            COALESCE(SUM(m.duration_seconds) FILTER (WHERE m.media_type <> 'text'), 0)::int AS total_seconds,
            MAX(m.created_at) AS latest_at,
            COALESCE(
              json_agg(DISTINCT jsonb_build_object('id', c.id, 'title', c.title)) FILTER (WHERE c.id IS NOT NULL),
              '[]'
            ) AS courses
     ${MEDIA_JOINS}
     WHERE ${visibleMediaSql("$1", "m", "$2")} AND m.creator_name = $3
     GROUP BY m.creator_name`,
    [scope.courses, scope.drafts, name]
  );
  return rows[0] ?? null;
};

export const getCreators = async (scope) => {
  const { rows } = await pool.query(
    `SELECT m.creator_name AS name, COUNT(*)::int AS media_count
     ${MEDIA_JOINS}
     WHERE ${visibleMediaSql("$1", "m", "$2")}
     GROUP BY m.creator_name
     ORDER BY m.creator_name`,
    [scope.courses, scope.drafts]
  );
  return rows;
};

// The first day the archive's date filter can usefully start on: the local
// date (as the filter compares it — localDateSql) of the oldest lesson the
// viewer may see, or null when they may see none. As text, "YYYY-MM-DD":
// node-pg would turn a DATE into a JS Date at the server's midnight, and a
// zone away that is the day before.
/**
 * @param {{ courses?: number[]|null, drafts?: number[]|null }} scope
 * @returns {Promise<string|null>}
 */
export const getEarliestMediaDate = async (scope) => {
  const { rows } = await pool.query(
    `SELECT to_char(MIN(${localDateSql("m.created_at")}), 'YYYY-MM-DD') AS earliest
     ${MEDIA_JOINS}
     WHERE ${visibleMediaSql("$1", "m", "$2")}`,
    [scope.courses, scope.drafts]
  );
  return rows[0]?.earliest ?? null;
};

