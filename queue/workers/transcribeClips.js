// @ts-check
// Sending clips to whoever transcribes them, and not losing any of the words.
//
// Two things were measured on 2026-12-19 and shape everything here.
//
// ── Groq drops text without saying so ───────────────────────────────────────
//
// In a long clip it returns, about every 75 seconds, a segment of 10–15 seconds
// whose text is empty — over speech, with nothing marking it: a tenth to a fifth
// of the lesson gone, and a transcript that reads perfectly well. Both of its
// models do it. One-minute clips (transcriptionTargets → clipSeconds) avoid
// nearly all of them, and one that is left is cut out and asked for again.
// Silence is not what an empty segment means: for silence it invents "תודה".
//
// ── The SDK cannot retry an upload ──────────────────────────────────────────
//
// openai@4 sends a file as a stream and, on a retry, sends the same stream,
// already read to its end. The request hangs until it times out, every time. So
// the clients used here must be made with no retries of their own, and `ask`
// retries instead, opening the file again (test/transcribeClips.test.js runs it
// against a real local server).
import fs from "fs";
import { logger } from "../../lib/logger.js";
import { cutAudio } from "./audioClips.js";

const ATTEMPTS = 4;

// Groq says how long to wait. A per-minute limit passes while we wait; a daily
// one says many minutes, and the next provider is the better answer.
const LONGEST_WAIT_SECONDS = 60;

// Shorter than this, an empty segment is a breath between sentences.
const LOST_SECONDS = 2;

const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How long to wait before asking the same provider again; null: do not.
const waitBefore = (/** @type {any} */ err, /** @type {number} */ attempt) => {
  if (attempt >= ATTEMPTS) return null;
  // No status: the connection failed, and the request may simply be repeated.
  if (err.status && err.status !== 429 && err.status < 500) return null;
  const asked = Number(err.headers?.["retry-after"]);
  if (asked > LONGEST_WAIT_SECONDS) return null;
  return (asked > 0 ? asked : 2 ** (attempt - 1)) * 1000;
};

/**
 * @param {{ provider: string, model: string, client: any }[]} targets  in order of
 *   preference. One that fails is left for the next, for the rest of this
 *   recording: a spent daily limit does not come back in a minute.
 * @param {{ cut?: typeof cutAudio, wait?: (ms: number) => Promise<unknown> }} [deps]
 */
export const createTranscriber = (targets, { cut = cutAudio, wait = sleep } = {}) => {
  let current = 0;

  const ask = async (/** @type {string} */ file) => {
    for (let attempt = 1; ; attempt++) {
      const { provider, model, client } = targets[current];
      try {
        const answer = await client.audio.transcriptions.create({
          file: fs.createReadStream(file), model, response_format: "verbose_json", language: "he",
        });
        return answer.segments ?? [];
      } catch (err) {
        const ms = waitBefore(err, attempt);
        if (ms !== null) {
          await wait(ms);
          continue;
        }
        const next = targets[current + 1];
        if (!next) throw err;
        logger.warn(
          `[transcribe] ${provider}/${model} failed (${err.status ?? err.code ?? err.name}) — ` +
          `the rest of this recording goes to ${next.provider}/${next.model}`
        );
        current += 1;
        attempt = 0;
      }
    }
  };

  // One more try for a stretch that came back empty. Never a third: whatever
  // is still empty then is left out, and said so in the log.
  const recover = async (/** @type {string} */ file, /** @type {any} */ lost) => {
    const part = await cut(file, lost.start, lost.end - lost.start);
    const found = (await ask(part)).filter((s) => s.text?.trim());
    logger.info(
      `[transcribe] ${(lost.end - lost.start).toFixed(1)}s came back empty; asked again: ` +
      (found.length > 0 ? "recovered" : "still empty")
    );
    return found.map((s) => ({ ...s, start: s.start + lost.start, end: Math.min(s.end + lost.start, lost.end) }));
  };

  /**
   * Transcribe one clip. The segments' times are on the recording's own
   * timeline, not the clip's.
   *
   * @param {{ file: string, start: number }} clip
   */
  const transcribeClip = async ({ file, start }) => {
    const segments = [];
    for (const segment of await ask(file)) {
      if (segment.text?.trim()) segments.push(segment);
      else if (segment.end - segment.start >= LOST_SECONDS) segments.push(...(await recover(file, segment)));
    }
    return segments.map((s) => ({ ...s, start: s.start + start, end: s.end + start }));
  };

  return { transcribeClip, current: () => targets[current] };
};
