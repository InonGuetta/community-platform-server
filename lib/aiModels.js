// @ts-check
// Which model does what — the one place a model is named.
//
// Every text call asks for its parameters here, by the same `purpose` it is
// metered under, so one task can move to another model without the rest:
//
//   openai.chat.completions.create({
//     ...completionParams("tagging", { temperature: 0.2, maxTokens: 500 }),
//     messages,
//   });
//
// It is a function and not a constant because the models do not take the same
// parameters. Checked against the live API on 2026-12-19: gpt-6-luna answers
// 400 to `max_tokens` (it wants `max_completion_tokens`, which gpt-4o takes
// too), and it thinks before answering unless told not to — thinking that is
// billed as output, slows a search someone is waiting on, and rules out
// `temperature`. Changing only the model's name would have broken the chat, the
// tags and the suggested questions.
//
// Why these models: gpt-4o and gpt-4o-mini stop answering on 14 January 2027
// and whisper-1 on 26 February 2027 (docs/ai-provider-brief.md in the root
// repository). scripts/aiBenchmark.js is how a replacement is judged — run it
// before changing a line here, and add the model to PRICES in
// services/servicesAiUsage.js, or its calls are recorded at $0.
import { env } from "./env.js";

const DEFAULT_TEXT_MODEL = "gpt-6-luna";

/** @type {Record<string, string>} */
export const TEXT_MODELS = Object.freeze({
  summary: DEFAULT_TEXT_MODEL,
  hebrew_fix: DEFAULT_TEXT_MODEL,
  // Reading a book's pages from their pictures. gpt-6.1-terra reads them better
  // (96–99% of the words against 89–97%), at about ten times the price; after a
  // change here a new press of "סריקת הספר" reads the book again.
  book_scan: DEFAULT_TEXT_MODEL,
  headings: DEFAULT_TEXT_MODEL,
  tagging: DEFAULT_TEXT_MODEL,
  suggested_questions: DEFAULT_TEXT_MODEL,
  // The reranker: every new search, 40 whole passages. Most of the bill.
  search: DEFAULT_TEXT_MODEL,
  chat: DEFAULT_TEXT_MODEL,
  // Turning a follow-up into a question that stands alone.
  chat_rewrite: DEFAULT_TEXT_MODEL,
});

/** @param {string} purpose  a key of TEXT_MODELS */
export const textModel = (purpose) => {
  const model = TEXT_MODELS[purpose];
  if (!model) throw new Error(`lib/aiModels.js names no model for "${purpose}"`);
  // AI_TEXT_MODEL puts every text call on one model: how the benchmark runs the
  // same prompts through each candidate.
  return env.aiTextModel || model;
};

// The GPT-5 and GPT-6 families reason by default; "none" turns it off.
const REASONS_BY_DEFAULT = /^gpt-([5-9]|\d{2,})/;

/**
 * The model for a purpose, and its options in the spelling that model takes.
 * @param {string} purpose
 * @param {{ maxTokens?: number, temperature?: number, response_format?: object }} [options]
 */
export const completionParams = (purpose, { maxTokens, ...options } = {}) => {
  const model = textModel(purpose);
  return {
    model,
    ...options,
    ...(maxTokens ? { max_completion_tokens: maxTokens } : {}),
    ...(REASONS_BY_DEFAULT.test(model) ? { reasoning_effort: "none" } : {}),
  };
};

/**
 * Who transcribes, in order of preference: each takes over when the one before
 * it fails or is out of quota (queue/workers/transcribeClips.js).
 *
 * Groq when its key is set — the same Whisper family behind the same API shape,
 * at a fraction of the price. Its limits are counted per model (100 clips a day
 * each on the free plan), hence both of its models before OpenAI's whisper-1,
 * which is there until it is switched off on 26 February 2027.
 *
 * `clipSeconds` is how long a clip each is sent. Groq silently drops text past
 * the first minute of a clip; whisper-1 does not.
 *
 * Whatever replaces any of them must return `segments` with start and end
 * times: the chunks, the captions, the scrolling transcript and every "jump to
 * 12:34" are built from them. OpenAI's own replacement, gpt-transcribe,
 * documents none.
 *
 * @returns {{ provider: "groq"|"openai", model: string, clipSeconds: number, apiKey?: string, baseURL?: string }[]}
 */
export const transcriptionTargets = () => {
  const groq = { apiKey: env.groqApiKey, baseURL: "https://api.groq.com/openai/v1", clipSeconds: 60 };
  const groqModels = env.groqApiKey ? new Set([env.groqTranscriptionModel, "whisper-large-v3"]) : [];
  return [
    ...[...groqModels].map((model) => ({ provider: /** @type {const} */ ("groq"), model, ...groq })),
    { provider: "openai", model: "whisper-1", clipSeconds: 600 },
  ];
};
