// @ts-check
// "סריקת הספר" (PRD PIPE-14): reads a printed book's pages off their pictures,
// so that highlighting the print in the reader copies the right words, and the
// search, the summary and the chat know the book and not its broken text layer.
//
// One page: a picture of it (lib/pdfPages.js) → where its lines and words are,
// from the ink (lib/pageLayout.js) → the model is sent the picture with the
// lines numbered on it, and what the PDF's old text layer has on each → its
// answer goes back onto the lines and words (lib/pageText.js) → a row in
// book_pages.
//
// The old layer is what makes the cheap model good enough. Measured on three
// books against a checked text, words right: the old layer alone 62–91%, the
// model on the picture alone 36–91%, the two together 89–97% — for about a
// tenth of a cent a page. The numbers on the picture are for the pages whose
// layer is noise (מקראות גדולות): without them the model loses its place there,
// and even so reads only about three words in four of the verses and fewer of
// the rest. gpt-6.1-terra reads 95–97% of such a page, at ten times the price:
// "book_scan" in lib/aiModels.js is the line to change.
import { logger } from "../../lib/logger.js";
import { AppError, badRequest, notFound, ERROR_CODES, storedReason } from "../../lib/AppError.js";
import { completionParams, textModel } from "../../lib/aiModels.js";
import { completionText, EmptyCompletionError, meterOpenAI } from "../../lib/openaiClient.js";
import { readMediaBuffer } from "../../lib/storage.js";
import { textOfPages } from "../../lib/textExtract.js";
import { textQuality } from "../../lib/textQuality.js";
import { findBlots, findLines } from "../../lib/pageLayout.js";
import { doubtfulLines, layerTextOf, parseNumberedLines, placeWords } from "../../lib/pageText.js";
import { openPdf } from "../../lib/pdfPages.js";
import { embedChunksForMedia } from "../servicesEmbeddings.js";
import { getMediaSource } from "../servicesMedia.js";
import { KEPT_LAYER, bookPageTexts, forgetEditedText, pagesReadBy, savePage, saveProgress } from "./bookPages.js";
import { saveTextChunks } from "./chunks.js";
import { openai as baseOpenai } from "./gpt.js";
import { queueLlmForMedia } from "./pipeline.js";
import { markAnalyzing, markFailed } from "./status.js";

const openai = meterOpenAI(baseOpenai, "book_scan");

/** @typedef {import("./bookPages.js").ScannedPage} ScannedPage */

const PROMPT = `התמונה היא עמוד מודפס מספר. ליד כל שורה, מימינה, מודפס המספר שלה באדום. מצורף גם הטקסט המשובש שתוכנת OCR ישנה קראה בשורות; הוא רק עוזר לזהות אותיות, וחסר במקום שלא היה קריא.
לכל מספר, כתוב את מה שמודפס באמת בשורה הזו בתמונה, מילה במילה. התמונה היא הקובעת. ייתכן כתב רש"י.
אל תשלים מהזיכרון, אל תסכם, בלי ניקוד וטעמים. שמור על אותו מספר לאותה שורה ואל תדלג על אף מספר.
החזר שורה לכל מספר, בצורה: מספר|טקסט`;

const askAgain = (/** @type {number[]} */ doubtful) =>
  `בשורות ${doubtful.map((i) => i + 1).join(", ")} נכתב קודם טקסט מהזיכרון, שאיננו מה שמודפס שם. קרא אותן שוב מן התמונה, אות באות.`;

// The densest page of the archive's books is about 1,300 words. A ceiling, so an
// answer that repeats itself without end is cut rather than paid for.
const MAX_ANSWER_TOKENS = 12_000;
// A page is asked for once more when fewer of its lines than this came back, or
// when more than this many answers have nothing to do with what is printed.
const ENOUGH_LINES = 0.8;
const MAX_DOUBTFUL = 0.04;
// Pages being read at once. Waiting for the model is nearly all of a page's time.
const PAGES_AT_ONCE = 6;

/**
 * @param {{ image: Buffer, mime: string }} picture
 * @param {string[]} hints
 * @param {number[]} [doubtful]  the lines whose last answer was not what is printed
 */
const readLines = async ({ image, mime }, hints, doubtful = []) => {
  const response = await openai.chat.completions.create({
    ...completionParams("book_scan", { maxTokens: MAX_ANSWER_TOKENS }),
    messages: [
      { role: "system", content: PROMPT },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:${mime};base64,${image.toString("base64")}`, detail: "high" } },
          { type: "text", text: hints.map((hint, i) => `${i + 1}|${hint}`).join("\n") },
          ...(doubtful.length > 0 ? [{ type: /** @type {const} */ ("text"), text: askAgain(doubtful) }] : []),
        ],
      },
    ],
  });
  return parseNumberedLines(completionText(response, "scanPage"), hints.length);
};

// The model will not read this page, and asking again will not change it: the
// request was refused, or the answer came back empty.
const isAboutThePage = (/** @type {any} */ err) =>
  err instanceof EmptyCompletionError || [400, 413, 422].includes(err?.status);
// The rest of the book does not wait on such a page: it keeps the PDF's own
// text. More of them than this is not the pages' fault.
const MAX_REFUSED = 0.05;

/**
 * @typedef {object} LaidPage
 * @property {number} width
 * @property {number} height
 * @property {import("../../lib/pageLayout.js").Line[]} lines
 * @property {string[]} hints  the PDF's own words for each line
 * @property {{ image: Buffer, mime: string } | null} picture  numbered; null with no lines
 */

/**
 * What of a page its reading needs, and nothing more: the page's pixels and its
 * canvas are some 30 MB, and PAGES_AT_ONCE pages wait on the model at a time.
 * @param {import("../../lib/pdfPages.js").PageImage} page
 * @returns {Promise<LaidPage>}
 */
export const layOut = async (page) => {
  const lines = findLines(findBlots(page.rgba, page.width, page.height));
  return {
    width: page.width,
    height: page.height,
    lines,
    hints: layerTextOf(lines, page.layer),
    picture: lines.length > 0 ? await page.numbered(lines) : null,
  };
};

/**
 * One page, read.
 * @param {LaidPage} page
 * @param {{ ask?: boolean }} [options]  ask: false — the PDF's own text, placed
 *   on the print, and nothing sent to the model
 * @returns {Promise<ScannedPage>}
 */
export const scanPage = async ({ width, height, lines, hints, picture }, { ask = true } = {}) => {
  const size = { width, height };
  // A blank leaf, or a picture: nothing to pay for.
  if (!picture) return { ...size, lines: [] };

  /** @type {(string | null)[]} */
  let texts = hints;
  if (ask) {
    const answered = (/** @type {(string | null)[]} */ some) => some.filter(Boolean).length;
    texts = await readLines(picture, hints);
    const doubtful = doubtfulLines(texts, hints);
    if (answered(texts) < ENOUGH_LINES * lines.length || doubtful.length > Math.max(2, MAX_DOUBTFUL * lines.length)) {
      const again = await readLines(picture, hints, doubtful);
      if (answered(again) - doubtfulLines(again, hints).length > answered(texts) - doubtful.length) texts = again;
    }
    // What is still not what is printed there keeps the PDF's own words: garbled,
    // and not a verse from somewhere else.
    for (const i of doubtfulLines(texts, hints)) texts[i] = null;
  }

  return {
    ...size,
    lines: lines.flatMap((line, i) => {
      // A line the model left out keeps what the PDF had there.
      const words = placeWords(texts[i] ?? hints[i], line);
      if (words.length === 0) return [];
      return [{
        y: Math.round(line.y),
        h: Math.round(line.h),
        words: words.map((w) => /** @type {[string, number, number]} */ ([w.text, w.x, w.w])),
      }];
    }),
  };
};

/**
 * One page, read by the model — or, when the model will not read it, the PDF's
 * own text, placed on the print and stored under KEPT_LAYER rather than the
 * model's name (bookPages.js): then the page is not counted as read, and the
 * next scan asks for it again instead of keeping the broken text for good.
 *
 * @param {LaidPage} page
 * @param {string} model
 * @param {() => boolean} mayKeepLayer  asked on a refusal: false once so many
 *   pages were refused that it is not the pages' fault, and the scan stops
 * @returns {Promise<{ scanned: ScannedPage, readBy: string, refusal?: string }>}
 */
export const readPage = async (page, model, mayKeepLayer) => {
  try {
    return { scanned: await scanPage(page), readBy: model };
  } catch (err) {
    if (!isAboutThePage(err) || !mayKeepLayer()) throw err;
    return { scanned: await scanPage(page, { ask: false }), readBy: KEPT_LAYER, refusal: err.message };
  }
};

// ── The book ────────────────────────────────────────────────────────────────

/**
 * Reads every page not yet read by the current model, storing each as it comes.
 * The first failure stops the rest; the pages already stored stay, and the next
 * press goes on from them.
 * @param {number} mediaId
 * @param {string} model
 */
const scanMissingPages = async (mediaId, model) => {
  const media = await getMediaSource(mediaId);
  if (!media) throw notFound("Media not found", ERROR_CODES.MEDIA_NOT_FOUND);

  let pdf;
  try {
    pdf = await openPdf(await readMediaBuffer(media.s3_key));
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw badRequest(`Unreadable file (${err.message})`, ERROR_CODES.DOCUMENT_UNREADABLE);
  }
  try {
    const total = pdf.pageCount;
    const have = await pagesReadBy(mediaId, model);
    const missing = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !have.has(n));
    let done = total - missing.length;
    logger.info(`[BE:svc] scanBook mediaId=${mediaId} — ${missing.length} of ${total} page(s) to read with ${model}`);
    await saveProgress(mediaId, model, total, done);

    /** @type {{ error: unknown } | null} */
    let failed = null;
    let refused = 0;
    const mayKeepLayer = () => ++refused <= Math.max(3, MAX_REFUSED * total);
    const reader = async () => {
      for (let number = missing.shift(); number !== undefined && !failed; number = missing.shift()) {
        try {
          const { scanned, readBy, refusal } = await readPage(await layOut(await pdf.page(number)), model, mayKeepLayer);
          if (refusal) logger.warn(`[BE:svc] scanBook mediaId=${mediaId} page ${number} — kept the PDF's own text: ${refusal}`);
          await savePage(mediaId, number, readBy, scanned);
          done += 1;
          await saveProgress(mediaId, model, total, done);
        } catch (error) {
          failed ??= { error };
        }
      }
    };
    await Promise.all(Array.from({ length: PAGES_AT_ONCE }, reader));
    if (failed) throw /** @type {{ error: unknown }} */ (failed).error;
    // The readers' own reports may have landed out of order. A page that kept
    // the PDF's text is not counted read: a finished scan with fewer pages read
    // than the book has is one the next press goes on with (assertCanScanBook),
    // and the page says so.
    await saveProgress(mediaId, model, total, (await pagesReadBy(mediaId, model)).size);
  } finally {
    await pdf.close();
  }
};

/**
 * The whole book: its pages, and then its text — which replaces what was
 * extracted from the PDF — in the chunks the search and the chat read, and a new
 * summary from it. Run by the LLM worker (aiActions.js).
 * @param {number} mediaId
 */
export const scanBook = async (mediaId) => {
  await scanMissingPages(mediaId, textModel("book_scan"));

  const read = await bookPageTexts(mediaId);
  const { text, pageOffsets } = textOfPages(read);
  // Refuses a scan that read no words (DOCUMENT_NO_TEXT), keeping the old chunks.
  const chunkCount = await saveTextChunks(mediaId, text, pageOffsets);
  await forgetEditedText(mediaId);

  // 'analyzing' promises a summary on its way, so the job that writes it is
  // queued straight after — and if it cannot be, the row says so rather than
  // waiting at 'analyzing' with no job behind it, which this job (one attempt)
  // would never come back to correct. Marked before the add, not after: the
  // summary job may run beside this one and reach 'done' first.
  await markAnalyzing(mediaId, { textQuality: textQuality(text) });
  try {
    await queueLlmForMedia(mediaId);
  } catch (err) {
    await markFailed(mediaId, { errorMessage: storedReason(err) });
    throw err;
  }
  // Best-effort, as everywhere: without it the book is still found by its
  // words, and backfill:embeddings completes it. After the queueing, so that
  // minutes of it on a long book are not minutes in which a stopped worker
  // strands the row.
  try {
    await embedChunksForMedia(mediaId);
  } catch (err) {
    logger.error(`[BE:svc] scanBook mediaId=${mediaId} — embedding failed (non-fatal): ${err.message}`);
  }
  logger.info(`[BE:svc] scanBook mediaId=${mediaId} ✓ ${read.length} page(s), ${chunkCount} chunk(s)`);
};
