// @ts-check
// Correcting Yiddish-accented Hebrew in a finished transcript, on demand.
//
// Nothing else in the pipeline depends on this and it depends on nothing else
// here — it reads the transcript, rewrites it and saves it back to edited_text.
import { pool } from "../../db/pool.js";
import { logger } from "../../lib/logger.js";
import { completionText } from "../../lib/openaiClient.js";
import { notFound, badRequest, ERROR_CODES } from "../../lib/AppError.js";
import { completionParams } from "../../lib/aiModels.js";
import { openai as baseOpenai } from "./gpt.js";
import { meterOpenAI } from "../../lib/openaiClient.js";

// Metered as "hebrew_fix" — the line this module's calls appear on in the
// admin's cost screen (PRD ADM-1; lib/openaiClient.js → meterOpenAI).
const openai = meterOpenAI(baseOpenai, "hebrew_fix");

// Yiddish-accented Hebrew confuses Whisper (e.g. "תורה"→"תוירו",
// "בית יוסף"→"בסייסף"). This prompt asks GPT to restore standard Hebrew
// using context, without adding/removing content.
const FIX_HEBREW_PROMPT = `שים לב כי התמלול כאן הוא של עברית אך הדובר הוא דובר עם הגייה של דובר יידיש, ולכן יש מילים שתומללו באופן לא מובן — למשל המילה "תורה" תומללה כ"תוירו", או "בית יוסף" כ"בסייסף", וכדומה.
התפקיד שלך הוא לקבל את הטקסט ולתקן אותו לעברית תקנית — כלומר למה שהכי סביר שזו המילה שנאמרה, בהתחשב בהקשר.
אל תוסיף, תשמיט או תסכם תוכן — רק תקן את האיות והמילים המשובשות. שמור על מבנה הפסקאות. החזר רק את הטקסט המתוקן, בלי הקדמות.`;

// Correct in word-batches so each GPT response stays within output token
// limits (a 3-hour lecture is ~27k words, far past one response). Each batch
// carries enough local context to disambiguate the Yiddish-isms.
const FIX_BATCH_WORDS = 2500;

const askForCorrection = async (text) => {
  const response = await openai.chat.completions.create({
    ...completionParams("hebrew_fix"),
    messages: [
      { role: "system", content: FIX_HEBREW_PROMPT },
      { role: "user", content: text },
    ],
  });
  // "length" is an answer cut off at the token ceiling: usable text, missing its end.
  const cutShort = response?.choices?.[0]?.finish_reason === "length";
  return { corrected: completionText(response, "fixHebrewTranscript"), cutShort };
};

// ── A correction is as long as what it corrects ─────────────────────────────
//
// The model sometimes answers with a SUMMARY of the passage instead of the
// passage corrected, however plainly the prompt forbids it. It happened on two
// real lessons — 2,011 words came back as 224, 3,810 as 1,611 — and the result
// was saved over the transcript's edited text and marked 'done'. Spelling fixes
// barely move the word count (the good ones measured 0.92–1.00 of the source;
// splitting "בסייסף" into "בית יוסף" adds a few), so the count is the test.
const MIN_LENGTH_RATIO = 0.85;
const MAX_LENGTH_RATIO = 1.2;
// Below this a batch is not split again: a refusal at this size is the model's
// answer, not the size's fault.
const MIN_SPLIT_WORDS = 300;

const wordsOf = (text) => text.trim().split(/\s+/).filter(Boolean);

/**
 * @param {string} source
 * @param {string} corrected
 */
export const keepsTheText = (source, corrected) => {
  const ratio = wordsOf(corrected).length / Math.max(1, wordsOf(source).length);
  return ratio >= MIN_LENGTH_RATIO && ratio <= MAX_LENGTH_RATIO;
};

// One batch, corrected — or its halves, when the whole came back shortened: a
// shorter passage is one the model is less tempted to sum up. Throws when even a
// small one does not survive, so the caller saves nothing.
const correctTextBatch = async (text) => {
  const { corrected, cutShort } = await askForCorrection(text);
  if (!cutShort && keepsTheText(text, corrected)) return corrected;

  const words = wordsOf(text);
  // Counts only, never the text — see completionText.
  logger.warn(
    `[BE:svc] fixHebrewTranscript — ${words.length} words came back as ${wordsOf(corrected).length}` +
    `${cutShort ? " (cut off)" : ""}; not used`
  );
  if (words.length < MIN_SPLIT_WORDS * 2) {
    throw new Error("fixHebrewTranscript: the model rewrote the text instead of correcting it");
  }
  const half = Math.ceil(words.length / 2);
  const first = await correctTextBatch(words.slice(0, half).join(" "));
  const second = await correctTextBatch(words.slice(half).join(" "));
  return `${first} ${second}`;
};

/**
 * The whole text corrected, batch by batch. Reads and writes nothing.
 * @param {string} sourceText
 */
export const correctHebrewText = async (sourceText) => {
  const words = wordsOf(sourceText);
  const corrected = [];
  for (let i = 0; i < words.length; i += FIX_BATCH_WORDS) {
    logger.debug(`[BE:svc] fixHebrewTranscript — words ${i}–${Math.min(i + FIX_BATCH_WORDS, words.length)} of ${words.length}`);
    corrected.push(await correctTextBatch(words.slice(i, i + FIX_BATCH_WORDS).join(" ")));
  }
  return corrected.join("\n\n");
};

// Run by the LLM worker (PRD PIPE-5), never inside a request: a long lecture is
// minutes of sequential GPT calls. "Is it already running" is answered by the
// claim in aiActions.js — a row in the database every process sees — not by a
// lock in this process's memory, which a second server could not see.
export const fixHebrewTranscript = async (mediaId) => {
  logger.debug(`[BE:svc] fixHebrewTranscript mediaId=${mediaId}`);
  const existing = await pool.query("SELECT edited_text FROM transcripts WHERE media_id=$1", [mediaId]);
  if (existing.rows.length === 0) throw notFound("Transcript not found", ERROR_CODES.TRANSCRIPT_NOT_FOUND);

  const chunks = await pool.query(
    "SELECT content FROM transcript_chunks WHERE media_id=$1 ORDER BY chunk_index",
    [mediaId]
  );
  const sourceText = existing.rows[0].edited_text || chunks.rows.map((r) => r.content).join("\n\n");
  if (!sourceText.trim()) throw badRequest("No transcript text to correct", ERROR_CODES.NO_TRANSCRIPT_TEXT);

  // Throws before the UPDATE if any part came back as something else.
  const correctedText = await correctHebrewText(sourceText);

  const result = await pool.query(
    "UPDATE transcripts SET edited_text=$1, updated_at=NOW() WHERE media_id=$2 RETURNING *",
    [correctedText, mediaId]
  );
  logger.debug(`[BE:svc] fixHebrewTranscript mediaId=${mediaId} ✓ saved ${correctedText.length} chars`);
  return result.rows[0];
};
