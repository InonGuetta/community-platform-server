// @ts-check
// An operational error whose message is safe to show the client, carrying the
// HTTP status to return. The error handler sends AppError.message as-is but
// hides the message of any other (unexpected) error behind a generic 500, so
// raw DB/internal errors never leak to clients.
//
// `code` is the stable, machine-readable half of that contract. The message is
// English prose meant for a human, and the client already has to translate it to
// Hebrew — which it does by matching the exact English string
// (SERVER_MESSAGE_HE in the client's notificationMiddleware). That coupling
// means rewording a message here silently breaks the translation there, with no
// error anywhere: the user just starts seeing the generic fallback again.
// Branching on the code instead leaves the wording free to change.
//
// `params` are the facts the client's sentence needs ({ max: 20 }, { words: 12 })
// — values, never prose: the message stays English for the logs, and the client
// words the code in the reader's language (errors:codes.<CODE>), interpolating
// these.
export class AppError extends Error {
  /**
   * @param {string} message
   * @param {number} [statusCode]
   * @param {string} [code]
   * @param {Record<string, string|number>} [params]
   */
  constructor(message, statusCode = 400, code, params) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.params = params;
    this.expose = true;
  }
}

// The default code names the class of failure; pass a specific one when the
// caller can say something more precise than "not found" (e.g. EMAIL_TAKEN
// rather than the bare CONFLICT).
export const notFound = (message = "Not found", code = "NOT_FOUND", params = undefined) =>
  new AppError(message, 404, code, params);
export const badRequest = (message = "Bad request", code = "BAD_REQUEST", params = undefined) =>
  new AppError(message, 400, code, params);
export const unauthorized = (message = "Unauthorized", code = "UNAUTHORIZED") =>
  new AppError(message, 401, code);
export const forbidden = (message = "Forbidden", code = "FORBIDDEN") =>
  new AppError(message, 403, code);
export const conflict = (message, code = "CONFLICT") =>
  new AppError(message, 409, code);

// Every code this API can return, in one list.
//
// This is the stable half of the error contract described above, and the client
// mirrors it in store/middleware/notificationMiddleware.js to pick the Hebrew it
// shows the user. Two rules keep that mirror honest:
//
//   * A code is never renamed or reused. Rewording a message is free — that is
//     the entire point — but a code is an identifier the other repository holds.
//   * A code is only worth adding when the client would say something SPECIFIC
//     about it. The generic five below are the default for everything else, and
//     the client falls back to a per-action message ("loading the media failed")
//     that already carries the context.
//
// The specific ones exist because the generic ones are too coarse to translate:
// four different NOT_FOUNDs deserve four different sentences, and before this
// the client told them apart by matching the exact English prose — which broke
// silently the first time a message was reworded.
export const ERROR_CODES = {
  // Generic — the default carried by each AppError helper.
  NOT_FOUND: "NOT_FOUND",
  // An /api path no route answers (app.js's catch-all) — not a missing item.
  ROUTE_NOT_FOUND: "ROUTE_NOT_FOUND",
  BAD_REQUEST: "BAD_REQUEST",
  // The archive's "uploaded from" is later than its "until" (QA 2026-11-29 §3).
  INVALID_DATE_RANGE: "INVALID_DATE_RANGE",
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  CONFLICT: "CONFLICT",

  // Produced by the error handler itself rather than by a thrown AppError.
  DB_UNAVAILABLE: "DB_UNAVAILABLE",
  INTERNAL: "INTERNAL_ERROR",

  // Authentication.
  INVALID_TOKEN: "INVALID_TOKEN",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  EMAIL_TAKEN: "EMAIL_TAKEN",
  LAST_ACTIVE_ADMIN: "LAST_ACTIVE_ADMIN",

  // Account recovery. All three earn a code because the user can act on each,
  // and the actions differ: ask for a new link, choose a longer password, or
  // sign in with Google instead.
  INVALID_RESET_TOKEN: "INVALID_RESET_TOKEN",
  WEAK_PASSWORD: "WEAK_PASSWORD",
  NO_PASSWORD_SET: "NO_PASSWORD_SET",

  // A standing order, which the form can ask for and the platform cannot yet
  // take. Specific because the user CAN act on it — give once instead — and a
  // generic "donation failed" would send them away thinking it was broken.
  RECURRING_UNAVAILABLE: "RECURRING_UNAVAILABLE",
  // The Stripe keys are missing or still placeholders (PRD PAY-1): the donor is
  // told payments are not set up, rather than meeting an error from Stripe.
  PAYMENTS_NOT_CONFIGURED: "PAYMENTS_NOT_CONFIGURED",

  // Resources the client names individually.
  MEDIA_NOT_FOUND: "MEDIA_NOT_FOUND",
  SESSION_NOT_FOUND: "SESSION_NOT_FOUND",
  SESSION_FORBIDDEN: "SESSION_FORBIDDEN",
  // Scheduled but not yet opened by its host. Specific because the user can act
  // on it — wait, or come back — which is a different instruction from "gone".
  SESSION_NOT_STARTED: "SESSION_NOT_STARTED",
  // Recording a session (PRD REC-1). The host's browser acts on each: a
  // recording that is gone cannot take parts, and one already finished needs
  // a new one started rather than the same part sent again.
  RECORDING_NOT_FOUND: "RECORDING_NOT_FOUND",
  RECORDING_CLOSED: "RECORDING_CLOSED",
  BOOKMARK_NOT_FOUND: "BOOKMARK_NOT_FOUND",
  // A passage marked in a book that the book no longer contains — almost always
  // because it was re-extracted between the page loading and the marker being
  // dragged. Specific because the user can act on it, and the action is not the
  // obvious one: reload and mark again, rather than retry the same request.
  BOOKMARK_ANCHOR_INVALID: "BOOKMARK_ANCHOR_INVALID",
  NOTE_NOT_FOUND: "NOTE_NOT_FOUND",
  COURSE_NOT_FOUND: "COURSE_NOT_FOUND",
  TRANSCRIPT_NOT_FOUND: "TRANSCRIPT_NOT_FOUND",

  // A saved-lessons list whose name the user already used. Specific rather than
  // the bare CONFLICT because the client has something precise to say about it:
  // the name is the only thing wrong, and a generic "creating the list failed"
  // leaves the user retrying the same name.
  PLAYLIST_TITLE_TAKEN: "PLAYLIST_TITLE_TAKEN",

  // Proposing a new tag (migration 029). Each is something the user can act on:
  // pick the existing tag instead, choose the parent again, or reload the queue
  // because another admin has already decided.
  TAG_EXISTS: "TAG_EXISTS",
  TAG_PARENT_NOT_FOUND: "TAG_PARENT_NOT_FOUND",
  TAG_PROPOSAL_DECIDED: "TAG_PROPOSAL_DECIDED",
  TAG_PROPOSAL_NOT_FOUND: "TAG_PROPOSAL_NOT_FOUND",
  // Tagging limits and input (services/servicesTags.js), each with the number
  // or names its sentence needs in `params`.
  TAG_NAME_REQUIRED: "TAG_NAME_REQUIRED",
  TAG_TOO_LONG: "TAG_TOO_LONG",
  TAG_LIMIT: "TAG_LIMIT",
  TAG_LIMIT_WITH_PENDING: "TAG_LIMIT_WITH_PENDING",
  TAG_NOT_APPROVED: "TAG_NOT_APPROVED",
  TAG_PARENT_INVALID: "TAG_PARENT_INVALID",

  // A mobile number and its SMS (lib/phone.js, services/servicesPhone.js,
  // migration 054). Each says what to do next: retype the number, use a mobile
  // one, retype the code (params.attemptsLeft), ask for a new code, wait
  // (params.minutes), verify the number first, or try again later.
  PHONE_INVALID: "PHONE_INVALID",
  PHONE_NOT_MOBILE: "PHONE_NOT_MOBILE",
  PHONE_CODE_INVALID: "PHONE_CODE_INVALID",
  PHONE_CODE_EXPIRED: "PHONE_CODE_EXPIRED",
  PHONE_CODE_LIMIT: "PHONE_CODE_LIMIT",
  PHONE_SEND_LIMIT: "PHONE_SEND_LIMIT",
  PHONE_NOT_VERIFIED: "PHONE_NOT_VERIFIED",
  SMS_FAILED: "SMS_FAILED",
  SMS_BUDGET_EXCEEDED: "SMS_BUDGET_EXCEEDED",

  // A profile picture (services/servicesAvatars.js): none was sent, its bytes
  // are not a JPEG, PNG or WebP, or it is over the size limit (params.maxMb).
  AVATAR_REQUIRED: "AVATAR_REQUIRED",
  AVATAR_NOT_IMAGE: "AVATAR_NOT_IMAGE",
  AVATAR_TOO_LARGE: "AVATAR_TOO_LARGE",

  // An address that is not one (lib/validate.js → emailProblem). `params.reason`
  // is which check failed; the client words it as auth:emailShape.<reason>.
  INVALID_EMAIL: "INVALID_EMAIL",

  // The transcript pipeline, where the reason is usually something the user can
  // act on — which is exactly when a precise message earns its keep.
  NO_TRANSCRIPT_TEXT: "NO_TRANSCRIPT_TEXT",
  NO_TRANSCRIPT_CONTENT: "NO_TRANSCRIPT_CONTENT",
  NO_KEY_POINTS: "NO_KEY_POINTS",
  UNSUPPORTED_TEXT_FORMAT: "UNSUPPORTED_TEXT_FORMAT",
  // A file that cannot be DISPLAYED, which is a different limit from the one
  // above and needs a different sentence. .doc can be summarised by nobody and
  // shown by nobody, but the two refusals reach the user on different screens —
  // and "cannot be summarised" beside a blank reader explains nothing.
  UNVIEWABLE_TEXT_FORMAT: "UNVIEWABLE_TEXT_FORMAT",
  // A file of a format we CAN show, that this particular copy of cannot be read
  // — corrupt, truncated, password-protected, or simply not what its extension
  // claims. Distinct from the code above because the advice is opposite: there
  // is nothing to re-save, the file itself is the problem.
  DOCUMENT_UNREADABLE: "DOCUMENT_UNREADABLE",
  // Why a book could not be summarised (lib/textExtract.js, the LLM worker).
  // Stored in transcripts.error_message and in the failure notification as
  // storedReason() — a code, not a sentence — so each reader sees it in their
  // own language.
  OLD_DOC_FORMAT: "OLD_DOC_FORMAT",
  DOCUMENT_SCANNED: "DOCUMENT_SCANNED",
  DOCUMENT_TOO_SHORT: "DOCUMENT_TOO_SHORT",
  DOCUMENT_NO_TEXT: "DOCUMENT_NO_TEXT",
  // "סריקת הספר" (PIPE-14): only a PDF has pages to scan, and a book already read
  // by the model in use would be the same again, paid for twice.
  SCAN_PDF_ONLY: "SCAN_PDF_ONLY",
  BOOK_ALREADY_SCANNED: "BOOK_ALREADY_SCANNED",
  ALREADY_QUEUED: "ALREADY_QUEUED",
  ALREADY_RUNNING: "ALREADY_RUNNING",
  // The monthly OpenAI cap (PRD NFR-3, services/servicesAiUsage.js). Its own code because the
  // advice is its own: nothing about this lesson is wrong, and retrying will not
  // help until next month or until an admin raises the cap.
  AI_BUDGET_EXCEEDED: "AI_BUDGET_EXCEEDED",

  // The "דיון עם AI" chat. Both are something the user can act on, and the two
  // actions differ: wait for the lesson to finish processing, or simply ask
  // again — a generic failure would leave them guessing which.
  AI_NOT_READY: "AI_NOT_READY",
  AI_ANSWER_FAILED: "AI_ANSWER_FAILED",
  // The daily question quota (PRD ASK-5). Its own code because the action is
  // its own: wait until tomorrow — retrying now cannot work.
  AI_DAILY_LIMIT: "AI_DAILY_LIMIT",

  // Joining a course by its code (PRD ROST-9, services/servicesCourseJoin.js).
  // Each says what to do next, and the four next steps all differ: check the
  // code with the lecturer, open the course you are already in, open the course
  // you teach, or reload the queue another tab has already worked through.
  JOIN_CODE_NOT_FOUND: "JOIN_CODE_NOT_FOUND",
  ALREADY_ENROLLED: "ALREADY_ENROLLED",
  COURSE_IS_YOURS: "COURSE_IS_YOURS",
  JOIN_REQUEST_DECIDED: "JOIN_REQUEST_DECIDED",
  // A lecturer deleting a course that has students or lessons (ROST-15): theirs
  // to close, an admin's to delete.
  COURSE_NOT_EMPTY: "COURSE_NOT_EMPTY",
};

// A permanent failure's reason, in the form it is STORED — in
// transcripts.error_message and in a processing notification's payload — and
// read back by the client (utilities/processingReason.js) and the mailer: the
// code and its params as JSON, never a sentence, because the row is read later
// by people in different languages. Null when the error carries no code.
/** @param {any} err */
export const storedReason = (err) =>
  err?.code ? JSON.stringify({ code: err.code, ...(err.params && { params: err.params }) }) : null;

// The other direction. Rows written before codes were stored hold a Hebrew
// sentence; that comes back as { text }.
/** @param {string|null|undefined} stored */
export const parseStoredReason = (stored) => {
  if (!stored) return null;
  try {
    const parsed = JSON.parse(stored);
    if (parsed && typeof parsed.code === "string") return { code: parsed.code, params: parsed.params ?? {} };
  } catch {
    // Not JSON: an older row's sentence.
  }
  return { text: stored };
};
