// @ts-check
// The scanned pages of a book (PRD PIPE-14, migration 057): the table, and how
// far a scan of it is. The scan itself is bookScan.js, which loads a PDF engine
// and a canvas; this is what the API process needs, and is light.
import { pool } from "../../db/pool.js";
import { badRequest, conflict, notFound, ERROR_CODES } from "../../lib/AppError.js";
import { textModel } from "../../lib/aiModels.js";
import { extensionOf } from "../../lib/mediaFormats.js";
import { getMediaSource } from "../servicesMedia.js";
import { assertScopeCanSeeMediaId } from "../servicesVisibility.js";
import { createTranscriptRow } from "./status.js";

/**
 * @typedef {{ y: number, h: number, words: [string, number, number][] }} ScannedLine
 *   a printed line: its words as [text, x, width], right to left
 * @typedef {{ width: number, height: number, lines: ScannedLine[] }} ScannedPage
 */

// Who "read" a page the model would not: the PDF's own text was kept there.
// Never a model's name, so pagesReadBy leaves the page out and the next scan
// asks for it again.
export const KEPT_LAYER = "pdf-layer";

export const savePage = (/** @type {number} */ mediaId, /** @type {number} */ number, /** @type {string} */ model, /** @type {ScannedPage} */ page) =>
  pool.query(
    `INSERT INTO book_pages (media_id, page_number, model, width, height, lines)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     ON CONFLICT (media_id, page_number) DO UPDATE
       SET model = EXCLUDED.model, width = EXCLUDED.width, height = EXCLUDED.height,
           lines = EXCLUDED.lines, scanned_at = NOW()`,
    [mediaId, number, model, page.width, page.height, JSON.stringify(page.lines)]
  );

// How far the scan is — and that it is alive: a claim is taken for abandoned
// half an hour after `requested_at` (aiActions.js), and a long book is longer.
export const saveProgress = (/** @type {number} */ mediaId, /** @type {string} */ model, /** @type {number} */ pages, /** @type {number} */ done) =>
  pool.query(
    `UPDATE transcripts
     SET book_scan_model = $2, book_scan_pages = $3, book_scan_done = $4, book_scan_requested_at = NOW()
     WHERE media_id = $1`,
    [mediaId, model, pages, done]
  );

/**
 * The scan has replaced the book's text: an edited copy of the old one — a
 * "תיקון עברית" of the broken layer — is not the book's text any more, and
 * whatever prefers it to the chunks (hebrew.js, the "has a transcript" flag)
 * would go on reading the old words.
 * @param {number} mediaId
 */
export const forgetEditedText = (mediaId) =>
  pool.query("UPDATE transcripts SET edited_text = NULL, updated_at = NOW() WHERE media_id = $1", [mediaId]);

/** The pages this model has already read. @param {number} mediaId @param {string} model */
export const pagesReadBy = async (mediaId, model) => {
  const { rows } = await pool.query(
    "SELECT page_number FROM book_pages WHERE media_id = $1 AND model = $2",
    [mediaId, model]
  );
  return new Set(rows.map((r) => r.page_number));
};

/** Every page's text, in order, a printed line to a line. @param {number} mediaId */
export const bookPageTexts = async (mediaId) => {
  const { rows } = await pool.query(
    "SELECT lines FROM book_pages WHERE media_id = $1 ORDER BY page_number",
    [mediaId]
  );
  return rows.map(({ lines }) =>
    lines.map((/** @type {ScannedLine} */ l) => l.words.map(([text]) => text).join(" ")).join("\n")
  );
};

/**
 * Was the book read by another model than the one that would read it now?
 * Then, and only then, scanning a finished book again is worth its price.
 * @param {{ book_scan_model?: string | null }} transcript
 */
export const isScanOutdated = ({ book_scan_model: model }) => Boolean(model) && model !== textModel("book_scan");

/**
 * Did the last scan end with pages the model would not read, which kept the
 * PDF's own text (KEPT_LAYER)? Then it is not finished: the next press reads
 * those pages, and only those.
 * @param {{ book_scan_pages?: number | null, book_scan_done?: number | null }} transcript
 */
export const hasPagesLeft = ({ book_scan_pages: pages, book_scan_done: done }) => (done ?? 0) < (pages ?? 0);

/**
 * May this be scanned at all? Asked before anything is claimed or queued.
 * @param {number} mediaId
 */
export const assertCanScanBook = async (mediaId) => {
  const media = await getMediaSource(mediaId);
  if (!media) throw notFound("Media not found", ERROR_CODES.MEDIA_NOT_FOUND);
  if (media.media_type !== "text" || extensionOf(media.s3_key) !== "pdf") {
    throw badRequest("Only a PDF book can be scanned", ERROR_CODES.SCAN_PDF_ONLY);
  }
  // Finished, every page, by the model that would read it now: the same again,
  // paid twice.
  const { rows } = await pool.query(
    "SELECT book_scan_status, book_scan_model, book_scan_pages, book_scan_done FROM transcripts WHERE media_id = $1",
    [mediaId]
  );
  const scan = rows[0];
  if (scan?.book_scan_status === "done" && !isScanOutdated(scan) && !hasPagesLeft(scan)) {
    throw conflict("This book has already been scanned", ERROR_CODES.BOOK_ALREADY_SCANNED);
  }
  // A book nobody asked a summary of has no row to hold the scan's state.
  await createTranscriptRow(mediaId);
};

/**
 * One page's words and where they stand, for the reader to lay over the print.
 * `lines: null` when the page has not been scanned: the reader then keeps the
 * PDF's own text, which is an ordinary state and not an error.
 *
 * @param {number} mediaId
 * @param {number} pageNumber
 * @param {{ courses: number[]|null, drafts: number[]|null }} scope
 * @returns {Promise<{ width: number, height: number, lines: ScannedLine[] } | { lines: null }>}
 */
export const getBookPage = async (mediaId, pageNumber, scope) => {
  await assertScopeCanSeeMediaId(mediaId, scope);
  const { rows } = await pool.query(
    "SELECT width, height, lines FROM book_pages WHERE media_id = $1 AND page_number = $2",
    [mediaId, pageNumber]
  );
  return rows[0] ?? { lines: null };
};
