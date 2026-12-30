// @ts-check
import { badRequest, ERROR_CODES } from "./AppError.js";
import { MEDIA_TYPES, imageTypeOf } from "./mediaFormats.js";
import { LANGUAGE_CODES, isSupportedLanguage } from "./languages.js";
import { readPhone } from "./phone.js";

// Small hand-rolled guards, deliberately not a validation library: they exist
// to turn client input that Postgres would reject (and surface as a confusing
// 500) into a clear 400. Adopting a schema validator is a separate decision.

// Seconds into a recording: a position, a bookmark, a note timestamp.
// null is rejected explicitly because Number(null) is 0 — without this a
// missing position would silently save as "back to the start".
export const requireSeconds = (value, name) => {
  if (value === null || value === undefined || value === "") {
    throw badRequest(`${name} is required`);
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw badRequest(`${name} must be a non-negative number`);
  }
  return Math.floor(seconds);
};

// Same, but the field may be omitted entirely (stored as NULL).
export const optionalSeconds = (value, name) =>
  value === undefined || value === null ? null : requireSeconds(value, name);

// A calendar date from a query string, as YYYY-MM-DD. Absent or empty means no
// filter (undefined). Anything else — a second copy of the parameter (which
// Express hands over as an array), a free-form string, 2024-02-30 — is a 400
// rather than a Postgres "invalid input syntax for type date" surfacing as 500.
export const optionalDateFilter = (value, name) => {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw badRequest(`${name} must be a date in the form YYYY-MM-DD`);
  }
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw badRequest(`${name} is not a real date`);
  }
  return value;
};

/**
 * The archive's "uploaded from / until" pair, each as optionalDateFilter reads
 * it. A range that ends before it starts is refused, as durationRangeFilter
 * refuses an empty one: the archive would answer with nothing, which reads as
 * the filter being broken. The same day at both ends is one day, and allowed —
 * the client's date fields (UI_UX_FIXES 1.3) allow it too. YYYY-MM-DD strings
 * compare as the dates they are.
 * @param {unknown} afterValue   `uploadedAfter`
 * @param {unknown} beforeValue  `uploadedBefore`
 */
export const uploadDateRangeFilter = (afterValue, beforeValue) => {
  const after = optionalDateFilter(afterValue, "uploadedAfter");
  const before = optionalDateFilter(beforeValue, "uploadedBefore");
  if (after !== undefined && before !== undefined && after > before) {
    throw badRequest("uploadedAfter must not be later than uploadedBefore", ERROR_CODES.INVALID_DATE_RANGE);
  }
  return { after, before };
};

// One text value from a query string. Express turns `?x=a&x=b` into an array,
// which then reached a `= $n` comparison against a text column and failed in
// the driver; that is the caller's mistake and is said as a 400.
export const optionalQueryString = (value, name, maxLength = 300) => {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw badRequest(`${name} must be a single value`);
  if (value.length > maxLength) throw badRequest(`${name} must be at most ${maxLength} characters`);
  return value;
};

// The largest value an INT4 column holds. Every id in this schema is SERIAL,
// which is INT4 — so a number above this is not "an id we do not have", it is a
// value the column cannot store, and Postgres answers "value out of range for
// type integer". That surfaces as a 500, which is the same confusing failure the
// non-numeric case was already guarded against. Exported because the route-param
// guard needs the identical bound: an id can arrive in the path or in the body,
// and guarding only one door leaves the other open.
export const PG_INT_MAX = 2147483647;

// A foreign key coming from the client. Postgres would reject a non-numeric id
// with "invalid input syntax for integer", and one over PG_INT_MAX with an
// out-of-range error.
export const optionalId = (value, name) => {
  if (value === undefined || value === null) return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || id > PG_INT_MAX) {
    throw badRequest(`${name} must be a positive integer`);
  }
  return id;
};

// The largest list of ids a single request may carry. Nothing here is a
// pagination boundary — it is the point past which a request stops being a user
// action and starts being a way to make the server build a very large array
// from a very small body. A notebook of a thousand notes is already far past
// anything a person scrolls through by hand.
export const MAX_ID_LIST = 1000;

// An ORDERED list of ids — the notebook's drag-to-reorder sends one per drop.
//
// Duplicates are rejected rather than tolerated. Postgres would accept them and
// update the same row twice with two different positions, picking a winner by
// nothing in particular; a list that names a note twice is a client bug and the
// useful answer is to say so, not to store an order that depends on which
// duplicate the planner reached last.
export const requireIdList = (value, name) => {
  if (!Array.isArray(value) || value.length === 0) {
    throw badRequest(`${name} must be a non-empty array of ids`);
  }
  if (value.length > MAX_ID_LIST) {
    throw badRequest(`${name} must hold at most ${MAX_ID_LIST} ids`);
  }
  const ids = value.map((entry) => {
    const id = Number(entry);
    if (!Number.isInteger(id) || id <= 0 || id > PG_INT_MAX) {
      throw badRequest(`${name} must contain positive integers only`);
    }
    return id;
  });
  if (new Set(ids).size !== ids.length) {
    throw badRequest(`${name} must not contain the same id twice`);
  }
  return ids;
};

// How many tags one filter list may name. Not a pagination boundary and not a
// storage limit: past this a request has stopped being something a person did
// with a mouse. The taxonomy is a few hundred nodes, and each id in the list
// becomes a recursive walk of its subtree — so a caller naming all of them turns
// one URL into a few hundred tree walks, and the URL itself outgrows what
// proxies will carry.
//
// It is a cap on ONE list. Choices and exclusions are counted separately,
// because they narrow in opposite directions and a shared budget would let a
// long exclusion list refuse a perfectly ordinary choice.
export const MAX_TAG_FILTER_IDS = 20;

/**
 * A repeatable tag-id query parameter, as the archive filter sends it.
 *
 * `?tagIds=1&tagIds=2` arrives as an array and `?tagIds=1` as a bare string, so
 * both shapes have to mean the same thing; absent means "no filter" and is an
 * empty list rather than a refusal.
 *
 * Anything that is not an id is a 400 rather than a value quietly dropped, and
 * that is the point of the guard. Dropping it returns a page of results the
 * caller believes they narrowed — the same class of failure as a filter that
 * silently does nothing, and much harder to notice than an error.
 */
export const tagIdFilter = (value, name) => {
  if (value === undefined || value === null || value === "") return [];
  const raw = [].concat(value);
  // Checked before parsing, so a very long list of rubbish is refused as a long
  // list rather than as its first bad entry.
  if (raw.length > MAX_TAG_FILTER_IDS) {
    throw badRequest(`${name} must name at most ${MAX_TAG_FILTER_IDS} tags`);
  }
  const ids = raw.map((entry) => {
    const id = Number(entry);
    if (!Number.isInteger(id) || id <= 0 || id > PG_INT_MAX) {
      throw badRequest(`${name} must contain positive integers only`);
    }
    return id;
  });
  // De-duplicated rather than refused: unlike an ordered list, naming the same
  // tag twice is not ambiguous — it asks for the same subtree twice, which is
  // the same question. Refusing it would fail a filter that is merely redundant.
  return [...new Set(ids)];
};

/**
 * The archive's media-type filter: one type or several.
 *
 * `?type=video&type=audio` arrives as an array and `?type=video` as a bare
 * string, and both mean "any of these". Absent means no filter.
 *
 * An unknown type is a 400 for the same reason as a malformed tag id: dropped,
 * it would leave a filter the caller believes they applied; passed through, it
 * reaches an enum column and becomes a 500.
 *
 * @returns {string[]}
 */
export const mediaTypeFilter = (value) => {
  if (value === undefined || value === null || value === "") return [];
  const types = [].concat(value).map(String);
  const unknown = types.find((t) => !MEDIA_TYPES.includes(t));
  if (unknown !== undefined) {
    throw badRequest(`type must be one of ${MEDIA_TYPES.join(", ")}`);
  }
  return [...new Set(types)];
};

/**
 * The archive's sort order: one name from a closed list.
 *
 * The names are the API — the client sends them, and an address carries them —
 * and the ORDER BY each one stands for lives in servicesMedia beside the query
 * it orders. Only a name from this list ever reaches that lookup, so nothing a
 * caller typed is ever spelled into SQL.
 *
 * Absent is the archive's order since the beginning, newest first. An unknown
 * name is a 400 rather than quietly the default: a caller who asked for an
 * order and got another would read the archive as answering what they asked.
 *
 * @returns {string}
 */
export const MEDIA_SORTS = ["newest", "oldest", "title", "creator", "liked"];
export const DEFAULT_MEDIA_SORT = "newest";

export const mediaSortFilter = (value) => {
  if (value === undefined || value === null || value === "") return DEFAULT_MEDIA_SORT;
  if (typeof value !== "string" || !MEDIA_SORTS.includes(value)) {
    throw badRequest(`sort must be one of ${MEDIA_SORTS.join(", ")}`);
  }
  return value;
};

// One end of the length range below: absent, or a whole number of seconds.
/** @returns {number | null} */
const durationBound = (value, name) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) > PG_INT_MAX) {
    throw badRequest(`${name} must be a whole number of seconds`);
  }
  return Number(value);
};

/**
 * The archive's length filter: a range of whole seconds, either end optional.
 *
 * `minDuration` is inclusive and `maxDuration` exclusive, so the client's
 * buckets — up to 15 minutes, 15 to 30, … — meet without overlapping: a lesson
 * of exactly 900 seconds is in the second bucket and not in both.
 *
 * Strict digits rather than Number(): a query string is text, and Number()
 * would read "1e3" as a thousand, "" as zero and "  5 " as five. Each of those
 * is a filter the caller did not quite ask for, so each is a 400 instead.
 *
 * A range that is empty by construction (min not below max) is refused for the
 * same reason a tag both chosen and excluded is: the archive would answer with
 * nothing, which reads as the filter being broken.
 *
 * @returns {{ min: number | null, max: number | null }}
 */
export const durationRangeFilter = (minValue, maxValue) => {
  const min = durationBound(minValue, "minDuration");
  const max = durationBound(maxValue, "maxDuration");
  if (min !== null && max !== null && min >= max) {
    throw badRequest("minDuration must be less than maxDuration");
  }
  return { min, max };
};

// A short piece of free text a user typed: a bookmark's note, and anything else
// that is prose rather than a value.
//
// Bounded because it is not: `note` is TEXT with no ceiling anywhere, and the
// body parser allows 20mb — so one row could be made to hold a book. And typed,
// because a JSON object reaching pg as a parameter is a driver error surfacing
// as a 500, which is the same confusing failure the guards above exist to turn
// into a 400 that names the problem.
// ── Archive paging (ARCH-1) ─────────────────────────────────────────────────
//
// 24 a page: four rows of the archive's six-across grid on a wide screen, two
// of three on a laptop — enough that one page fills the screen and the next is
// asked for before anybody reaches the bottom. 60 is the most a caller may ask
// for, so a `limit` in the URL cannot turn paging back into "everything".
export const MEDIA_PAGE_SIZE = 24;
export const MAX_MEDIA_PAGE_SIZE = 60;

export const mediaPageSizeFilter = (value) => {
  if (value === undefined || value === "") return MEDIA_PAGE_SIZE;
  const size = Number(value);
  if (!Number.isInteger(size) || size < 1 || size > MAX_MEDIA_PAGE_SIZE) {
    throw badRequest(`limit must be a whole number between 1 and ${MAX_MEDIA_PAGE_SIZE}`);
  }
  return size;
};

// The cursor is OPAQUE to the client: base64url of a small JSON object. Today
// it holds an offset (see servicesMedia.getMediaPage for why); because nobody
// outside this file reads it, it can become a keyset position without a client
// change. "v" is there for exactly that day — a cursor from before it decodes
// to a clear 400 rather than to a wrong page.
const CURSOR_VERSION = 1;

/** @param {number} offset */
export const encodeMediaCursor = (offset) =>
  Buffer.from(JSON.stringify({ v: CURSOR_VERSION, o: offset })).toString("base64url");

/** @returns {number} the offset; 0 when there is no cursor (the first page) */
export const mediaCursorFilter = (value) => {
  if (value === undefined || value === "") return 0;
  if (typeof value !== "string" || value.length > 200) throw badRequest("Invalid cursor");
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (decoded?.v === CURSOR_VERSION && Number.isInteger(decoded.o) && decoded.o >= 0 && decoded.o <= PG_INT_MAX) {
      return decoded.o;
    }
  } catch {
    // Falls through to the same refusal as a well-formed but wrong cursor.
  }
  throw badRequest("Invalid cursor");
};

export const MAX_NOTE_CHARS = 2000;

// Trimmed; nothing but spaces is no note (null).
export const optionalNote = (value, name) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw badRequest(`${name} must be text`);
  if (value.length > MAX_NOTE_CHARS) {
    throw badRequest(`${name} must be at most ${MAX_NOTE_CHARS} characters`);
  }
  return value.trim() || null;
};

// A bookmark at a moment of a recording says what is there (QA 2026-11-29 §4,
// the owner's choice): a moment with no words is a row reading "בזמן 0:19"
// that nobody can tell from the next one. A mark on a page of a book is its
// own answer — the rectangle shows what was meant — so it keeps optionalNote.
export const requireNote = (value, name) => {
  const note = optionalNote(value, name);
  if (!note) throw badRequest(`${name} is required for a bookmark in a recording`);
  return note;
};

// What a lecturer writes to a course's students (PRD CRS-9). It is read in the
// bell and in a mail, so a message and not an essay. Mirrored by the dialog's
// own limit, MAX_ANNOUNCEMENT_CHARS in the client's utilities/constant.js.
export const MAX_ANNOUNCEMENT_CHARS = 1000;

/** @param {unknown} value */
export const requireAnnouncement = (value) => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw badRequest("message is required");
  if (text.length > MAX_ANNOUNCEMENT_CHARS) {
    throw badRequest(`message must be at most ${MAX_ANNOUNCEMENT_CHARS} characters`);
  }
  return text;
};

// A pasted list of people — an address or a full name on each line — checked
// against the membership in one question. A class, not a mailing list.
export const MAX_PEOPLE_LIST = 200;

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string[]}
 */
export const requirePeopleList = (value, name) => {
  if (!Array.isArray(value) || value.length === 0) throw badRequest(`${name} must be a non-empty array`);
  if (value.length > MAX_PEOPLE_LIST) throw badRequest(`${name} must hold at most ${MAX_PEOPLE_LIST} entries`);
  return value.map((entry) => {
    const text = typeof entry === "string" ? entry.trim().replace(/\s+/g, " ") : "";
    if (!text || text.length > 255) throw badRequest(`${name} must contain names or addresses only`);
    return text;
  });
};

// One side of a rectangle on a page, as a fraction between 0 and 1.
//
// Fractions rather than pixels because a pixel is measured at whatever zoom and
// window the reader happened to have; see migration 027. The bounds are checked
// here as well as by the CHECK constraint, so a caller gets a 400 that names the
// field instead of a driver error quoting a constraint.
export const fraction = (value, name) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 1) {
    throw badRequest(`${name} must be a fraction between 0 and 1`);
  }
  return number;
};

/**
 * The rectangle a bookmark was drawn on a page, or null.
 *
 * All four sides or none: three of them describe nothing, and storing a partial
 * rectangle would put a row in the list that cannot be drawn — the same failure
 * migration 022's constraint exists to prevent, one level down.
 */
export const optionalRect = (value, name) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw badRequest(`${name} must be an object with x, y, w and h`);
  }
  const sides = ["x", "y", "w", "h"];
  const missing = sides.filter((side) => value[side] === undefined || value[side] === null);
  if (missing.length > 0) {
    throw badRequest(`${name} needs all of x, y, w and h — missing ${missing.join(", ")}`);
  }

  const rect = Object.fromEntries(sides.map((side) => [side, fraction(value[side], `${name}.${side}`)]));
  // A rectangle with no area cannot be seen, so it is a mark nobody can find.
  if (rect.w === 0 || rect.h === 0) {
    throw badRequest(`${name} must have a width and a height`);
  }
  return rect;
};

export const optionalBoolean = (value, name) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") throw badRequest(`${name} must be a boolean`);
  return value;
};

// A notification preference names ONE channel: { email: true } or { sms: false }
// (migration 054). Both, or neither, is a malformed request.
/** @param {{ email?: unknown, sms?: unknown }} body @returns {{ channel: "email" | "sms", on: boolean }} */
export const requireOneChannel = (body) => {
  const email = optionalBoolean(body?.email, "email");
  const sms = optionalBoolean(body?.sms, "sms");
  if ((email === null) === (sms === null)) throw badRequest("Name exactly one channel: email or sms");
  return email !== null ? { channel: "email", on: email } : { channel: "sms", on: /** @type {boolean} */ (sms) };
};

// A notification category the channel can carry: `isKnown` is the service's
// own test (isEmailCategory, isSmsCategory), passed in so this file stays below
// the services. Returns the category.
/** @param {unknown} value @param {(v: unknown) => boolean} isKnown @param {string} message */
export const requireCategory = (value, isKnown, message) => {
  if (!isKnown(value)) throw badRequest(message);
  return /** @type {string} */ (value);
};

// The interface language a user picked (migration 051). Absent is null —
// "leave it as it is" — so a form that does not send it changes nothing.
export const optionalLocale = (value) => {
  if (value === undefined || value === null) return null;
  if (!isSupportedLanguage(value)) {
    throw badRequest(`locale must be one of: ${LANGUAGE_CODES.join(", ")}`);
  }
  return value;
};

// A profile picture, as multer hands it over (memory storage): it must be
// there, and its BYTES must be a JPEG, PNG or WebP — the name and the declared
// type are the sender's word (see imageTypeOf). Returns the buffer and the
// extension the bytes say, which is what it is stored and served as.
/** @param {{ buffer?: Buffer } | undefined} file */
export const requireAvatarImage = (file) => {
  if (!file?.buffer?.length) throw badRequest("A picture is required", ERROR_CODES.AVATAR_REQUIRED);
  const ext = imageTypeOf(file.buffer);
  if (!ext) throw badRequest("The picture must be a JPEG, PNG or WebP", ERROR_CODES.AVATAR_NOT_IMAGE);
  return { buffer: file.buffer, ext };
};

// A mobile number as typed (lib/phone.js → readPhone): its E.164 form, or a
// 400 that says whether it is not a number at all or not one an SMS can reach.
/** @param {unknown} value */
export const requirePhone = (value) => {
  const read = readPhone(value);
  if ("e164" in read) return read.e164;
  if (read.problem === "notMobile") throw badRequest("Not a mobile number", ERROR_CODES.PHONE_NOT_MOBILE);
  throw badRequest("Invalid phone number", ERROR_CODES.PHONE_INVALID);
};

// The code typed back from the SMS: six digits, with whatever spaces or dashes
// a phone's autofill or a paste brought along taken out. A code of the wrong
// shape is NOT refused here — it is a wrong code like any other and spends one
// of the attempts (services/servicesPhone.js), so guessing gains nothing from
// sending garbage. Returns "" for anything that is not a string.
/** @param {unknown} value @returns {string} */
export const phoneCodeOf = (value) =>
  typeof value === "string" ? value.replace(/[\s-]/g, "").slice(0, 12) : "";

// ── Email shape ─────────────────────────────────────────────────────────────
//
// Checks that an address is SHAPED like an address. It cannot check that the
// inbox exists — only a message sent to it can, which is what the verification
// mail already does — so this is about catching the typo at the point it is
// made rather than three days later when somebody wonders why no mail arrived.
//
// ── Deliberately not RFC 5322 ───────────────────────────────────────────────
//
// The full grammar permits quoted local parts, comments in parentheses and
// bracketed IP literals. Nobody signs up with those, every regex claiming to
// implement it is wrong somewhere, and accepting them would let through strings
// that real mail servers reject anyway. What is enforced here is the shape every
// address a person actually types has.
//
// The failure mode that matters is the WRONG one to optimise against: rejecting
// a valid address locks somebody out of signing up with no way around it, while
// accepting a subtly invalid one costs a bounced verification mail. So each rule
// below is one that cannot plausibly reject a real address.

// The whole address. 254 is the practical ceiling an SMTP envelope accepts.
const EMAIL_MAX = 254;
// Before the @. 64 is the RFC limit and real servers enforce it.
const LOCAL_MAX = 64;
// Each dot-separated piece of the domain.
const LABEL_MAX = 63;

// Unicode letters are allowed in the local part: a Hebrew-speaking user may
// legitimately have one, and rejecting it would be exactly the lockout this is
// written to avoid. What is excluded is whitespace, the @ itself, and the
// characters that only appear in the quoted form nobody types.
const LOCAL_ALLOWED = /^[^\s@,;:<>()[\]\\"]+$/u;

// A domain label: letters, digits and hyphens, never starting or ending with a
// hyphen. Unicode letters permitted so an internationalised domain is not
// refused outright.
const LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;

// The last label. Letters only and at least two of them — no real top-level
// domain is one character or contains a digit, and "user@localhost" or a bare
// "user@example" is a typo in this context rather than an address to keep.
const TLD = /^\p{L}{2,}$/u;

/**
 * Returns null when the address is usable, or the key of the reason when it is
 * not ("noAt", "noSuffix", …) — the client words it, as auth:emailShape.<key>,
 * in the reader's language (client utilities/emailShape.js runs the same checks
 * before sending; test/emailShape.test.js holds the two key lists together).
 *
 * Returning the reason rather than a boolean is what lets the caller say what is
 * wrong. "invalid address" on a missing dot in the domain is a message that
 * makes somebody retype a correct address several times.
 */
export const emailProblem = (value) => {
  if (typeof value !== "string" || value.trim() === "") return "required";

  const email = value.trim();
  if (email.length > EMAIL_MAX) return "tooLong";
  if (/\s/.test(email)) return "spaces";

  const at = email.split("@");
  if (at.length < 2) return "noAt";
  if (at.length > 2) return "manyAt";

  const [local, domain] = at;

  if (local.length === 0) return "noLocal";
  if (local.length > LOCAL_MAX) return "localTooLong";
  if (!LOCAL_ALLOWED.test(local)) return "localInvalid";
  // A dot at either end, or two in a row, is invalid and is almost always a
  // typing slip rather than an intention.
  if (local.startsWith(".") || local.endsWith(".")) return "localDotEdge";
  if (local.includes("..")) return "localDoubleDot";

  if (domain.length === 0) return "noDomain";
  if (domain.includes("..")) return "domainDoubleDot";
  if (domain.startsWith(".") || domain.endsWith(".")) return "domainDotEdge";

  const labels = domain.split(".");
  // This is the check that catches the most common real mistake by a wide
  // margin: "name@gmail" — the sender simply stopped typing.
  if (labels.length < 2) return "noSuffix";

  for (const label of labels) {
    if (label.length === 0 || label.length > LABEL_MAX) return "domainInvalid";
    if (!LABEL.test(label)) return "domainChars";
  }

  if (!TLD.test(labels[labels.length - 1])) return "suffixInvalid";

  return null;
};

/** The throwing form, for the paths that turn a bad address into a 400. */
export const assertUsableEmail = (value) => {
  const problem = emailProblem(value);
  if (problem) {
    throw badRequest(`Invalid email address (${problem})`, ERROR_CODES.INVALID_EMAIL, { reason: problem });
  }
};

// How an address is stored and looked up: trimmed and lower-cased, so
// "Dana@X.com " at sign-up and "dana@x.com" at sign-in are one account. Every
// path that writes or finds a user by email uses this one rule — sign-up,
// sign-in, Google, password reset, the admin's user form and the seed script.
export const normalizeEmail = (email) => email.trim().toLowerCase();

// ── Titles ──────────────────────────────────────────────────────────────────
//
// A title as typed: trimmed, and no longer than its column. Courses and saved
// lists require one; a live session does not (its list already shows "מפגש ללא
// כותרת"). Each caller keeps its own maximum, because each column has its own.

/** @param {unknown} value */
const trimmedTitle = (value) => (typeof value === "string" ? value.trim() : "");

/** @param {string} title @param {number} max */
const assertTitleLength = (title, max) => {
  if (title.length > max) throw badRequest(`Title must be at most ${max} characters`);
};

/**
 * A title that must be there — "Course title is required" when it is not.
 * @param {unknown} value
 * @param {string} what   the thing it names, as the message says it: "Course", "List"
 * @param {number} max
 */
export const requireTitle = (value, what, max) => {
  const title = trimmedTitle(value);
  if (!title) throw badRequest(`${what} title is required`);
  assertTitleLength(title, max);
  return title;
};

/**
 * A lesson's title on upload: trimmed, and "Title is required" when nothing is
 * left (QA 2026-11-29 §7 — a title was stored with its trailing space).
 * @param {unknown} value
 */
export const requireMediaTitle = (value) => {
  const title = trimmedTitle(value);
  if (!title) throw badRequest("Title is required");
  return title;
};

/**
 * Free text that is stored as typed apart from the spaces around it (a
 * lesson's description): a string comes back trimmed; anything else — absent,
 * null — exactly as it was, so "not sent" and "cleared" keep their meanings.
 * @param {unknown} value
 */
export const trimmedText = (value) => (typeof value === "string" ? value.trim() : value);

/**
 * A title that may be absent: "" when it is, the trimmed text when it is not.
 * @param {unknown} value
 * @param {number} max
 */
export const optionalTitle = (value, max) => {
  const title = trimmedTitle(value);
  assertTitleLength(title, max);
  return title;
};

// ── Whole numbers in a range ────────────────────────────────────────────────

/**
 * null when absent; otherwise a whole number from `min` to `max`, read from a
 * number or a numeric string.
 * @param {unknown} value
 * @param {string} name
 * @param {number} min
 * @param {number} max
 */
export const optionalIntInRange = (value, name, min, max) => {
  if (value === undefined || value === null) return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw badRequest(`${name} must be a whole number between ${min} and ${max}`);
  }
  return number;
};

// ── Live sessions ───────────────────────────────────────────────────────────

// Mirrors the session_type enum from migration 003. Without this check an
// unknown value reaches Postgres as "invalid input value for enum" and surfaces
// as a 500 instead of a 400.
export const SESSION_TYPES = new Set(["1on1", "group", "webinar"]);

/** @param {unknown} value */
export const sessionTypeFilter = (value) => {
  if (typeof value !== "string" || !SESSION_TYPES.has(value)) throw badRequest(`Invalid session type: "${value}"`);
  return value;
};

// How many people a session holds — the same bounds as the create dialog in the
// client (SessionsPage.jsx: MIN_PARTICIPANTS, MAX_PARTICIPANTS; UI_UX_FIXES 1.3
// and 5.1). A session of one is not a meeting, and a one-on-one is exactly two.
export const SESSION_MIN_PARTICIPANTS = 2;
export const SESSION_MAX_PARTICIPANTS = 500;

/**
 * A session's capacity, read for its type: null when absent (no limit) for a
 * group or a webinar; exactly 2 for a one-on-one, which is also what an absent
 * value means there — the type already says how many.
 * @param {unknown} value
 * @param {string} sessionType  already checked by sessionTypeFilter
 */
export const sessionCapacity = (value, sessionType) => {
  if (sessionType === "1on1") {
    if (value === undefined || value === null) return SESSION_MIN_PARTICIPANTS;
    if (Number(value) !== SESSION_MIN_PARTICIPANTS) {
      throw badRequest(`A one-on-one session holds exactly ${SESSION_MIN_PARTICIPANTS} participants`);
    }
    return SESSION_MIN_PARTICIPANTS;
  }
  return optionalIntInRange(value, "maxParticipants", SESSION_MIN_PARTICIPANTS, SESSION_MAX_PARTICIPANTS);
};

// A session must be scheduled far enough ahead to be a plan rather than a
// mistyped date, and not so far that it is a placeholder nobody will remember.
export const MIN_SESSION_LEAD_MS = 60 * 1000;
export const MAX_SESSION_LEAD_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * When a session is scheduled for, as an ISO string — or null when absent
 * (or ""), which means "start it now".
 * @param {unknown} value
 * @param {number} [now]
 */
export const optionalSessionStart = (value, now = Date.now()) => {
  if (value === undefined || value === null || value === "") return null;
  const when = new Date(/** @type {any} */ (value));
  if (Number.isNaN(when.getTime())) throw badRequest("scheduledAt must be a valid date");
  const lead = when.getTime() - now;
  if (lead < MIN_SESSION_LEAD_MS) throw badRequest("A scheduled session must be at least a minute away");
  if (lead > MAX_SESSION_LEAD_MS) throw badRequest("A session cannot be scheduled more than a year ahead");
  return when.toISOString();
};

// ── Donations ───────────────────────────────────────────────────────────────

// The donate form's bounds (DonateForm.jsx: MIN_AMOUNT, MAX_AMOUNT; UI_UX_FIXES
// 1.3 and 5.1), in the currency's minor unit: ₪10 — the smallest gift worth
// Stripe's fixed fee — to ₪100,000, so a slipped key cannot become a charge
// nobody meant. The ceiling is still far below Stripe's own per-charge limit.
export const MIN_DONATION_CENTS = 1000;
export const MAX_DONATION_CENTS = 10_000_000;

/**
 * A donation's amount in cents: a whole number within the bounds above.
 * @param {unknown} value
 */
export const donationAmountCents = (value) => {
  if (!Number.isInteger(value) || /** @type {number} */ (value) < MIN_DONATION_CENTS || /** @type {number} */ (value) > MAX_DONATION_CENTS) {
    throw badRequest(`amountCents must be a whole number between ${MIN_DONATION_CENTS} and ${MAX_DONATION_CENTS}`);
  }
  return /** @type {number} */ (value);
};
