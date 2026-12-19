// @ts-check
// Run the platform's real prompts through one model and save what came back.
//
//   AI_TEXT_MODEL=gpt-4o      npm run ai:benchmark -- text
//   AI_TEXT_MODEL=gpt-6-luna  npm run ai:benchmark -- text
//                             npm run ai:benchmark -- audio     (Groq when its key is set)
//                             npm run ai:benchmark -- compare gpt-4o gpt-6-luna
//
// Choosing a model by its price list says nothing about Torah lessons in Hebrew,
// and the automatic tests replace the AI with a stub, so neither can tell whether
// a cheaper model still finds the passage, cites it, or corrects a transcript
// without shortening it. This runs the functions the app itself runs — same
// prompts, same retrieval, same citation gate — on real lessons.
//
// It writes NOTHING to the lessons. The results go to ai-benchmark/ (ignored by
// git: they hold lesson text). It does spend real money, recorded in ai_usage
// like any other call: about a dollar for gpt-4o, a few cents for a small model.
import "dotenv/config";
import fs from "fs/promises";
import os from "os";
import path from "path";
import ffmpegPath from "ffmpeg-static";
import { spawnSync } from "child_process";
import { pool } from "../db/pool.js";
import { env } from "../lib/env.js";
import { completionParams, textModel, transcriptionTargets } from "../lib/aiModels.js";
import { makeOpenAI, meterOpenAI } from "../lib/openaiClient.js";
import { isLocalKey, localPathOf } from "../lib/storage.js";
import { costOf } from "../services/servicesAiUsage.js";
import { embedQuery } from "../services/servicesEmbeddings.js";
import { getTagTree } from "../services/servicesTags.js";
import { splitAudio } from "../queue/workers/audioClips.js";
import { createTranscriber } from "../queue/workers/transcribeClips.js";
// Straight from their files, not the barrel: that one opens the queues, and a
// script holding a Redis connection never exits.
import { analyzeTranscript } from "../services/transcripts/analysis.js";
import { getTranscriptText } from "../services/transcripts/chunks.js";
import { openai, interactiveOpenai } from "../services/transcripts/gpt.js";
import { correctHebrewText } from "../services/transcripts/hebrew.js";
import { buildQuestionsPrompt, parseQuestions } from "../services/transcripts/questions.js";
import { rerankByRelevance } from "../services/transcripts/search.js";
import { buildTaggingPrompt, candidateTags, parseTagChoices, tagPaths } from "../services/transcripts/tagging.js";
import { searchArchive } from "../services/discussion/archive.js";
import { lessonChunks } from "../services/discussion/context.js";
import { createCitationGate, DEFAULT_DEPS, gatherContext } from "../services/discussion/chat.js";
import { searchWithinMedia } from "../services/discussion/retrieval.js";

const OUT_DIR = "ai-benchmark";
const EVERYTHING = { courses: null, drafts: null };

// ── The cases ───────────────────────────────────────────────────────────────
//
// media null = the whole archive. "עד זומם" is the query a smaller model once
// lost a whole answer to.
const SEARCHES = [
  [53, "עד זומם"], [53, "מנהגי ליל הסדר"], [53, "למה מדליקים נרות חנוכה"], [53, "ספירת העומר ואבלות"],
  [53, "תענית אסתר"], [53, "ארבעת המינים"],
  [null, "עמל בלימוד התורה"], [null, "איסור ריבית"], [null, "שנאת חינם ומחלוקת"], [null, "אברהם אבינו וחסד"],
  [null, "שבירת הלוחות"], [null, "הכנה ליום כיפור"], [null, "שמחה בביכורים"], [null, "כוונה בתפילה"],
];

// `answered` is whether the lesson discusses it: the rest must be declined.
const QUESTIONS = [
  { media: 34, answered: true, q: "מה חומרת האיסור להלוות בריבית?" },
  { media: 15, answered: true, q: "האם העמל בתורה הוא אמצעי או תכלית?" },
  { media: 22, answered: true, q: "מה ההבדל בין אמונה לדת לפי השיעור?" },
  { media: 24, answered: true, q: "ממה נובעת שנאת חינם לפי הרב?" },
  { media: 18, answered: true, q: "למה משה שבר את הלוחות?" },
  { media: 53, answered: true, q: "מה עושים בליל הסדר?" },
  { media: 53, answered: true, q: "מה הטעם לקריאת מגילת רות בשבועות?" },
  { media: 36, answered: true, q: "מה הם ימי השובבים?" },
  { media: 34, answered: false, q: "איך אופים עוגת שוקולד?" },
  { media: 15, answered: false, q: "מי היה ראש הממשלה הראשון של ישראל?" },
  { media: 53, answered: false, q: "מה המרחק מכדור הארץ לירח?" },
  { media: 22, answered: false, q: "כמה עולה כרטיס טיסה לאומן?" },
];

const SUMMARIES = [76, 22, 117, 46];
const TAGGED = [39, 34, 15, 18, 22, 24, 46, 53];
const SUGGESTED = [34, 22, 53];
// [lesson, words]: the two it summarised instead of correcting, and a clean one.
const CORRECTIONS = [[46, 2011], [24, 2500], [22, 2500]];
// [lesson, start second]: clear speech, and the speaker whisper-1 garbles.
const AUDIO = [[34, 300], [76, 600], [46, 120], [36, 600]];
const AUDIO_SECONDS = 300;

// ── Running ─────────────────────────────────────────────────────────────────

const words = (s) => String(s ?? "").trim().split(/\s+/).filter(Boolean).length;

// One case: its result or its error, and how long it took. A failed case is a
// finding, not a reason to lose the rest of the run.
const timed = async (label, run) => {
  const t0 = Date.now();
  try {
    const result = await run();
    console.log(`  ✓ ${label} ${Date.now() - t0}ms`);
    return { ms: Date.now() - t0, ...result };
  } catch (err) {
    console.log(`  ✗ ${label} — ${err.message}`);
    return { ms: Date.now() - t0, error: err.message };
  }
};

const each = async (items, label, run) => {
  const out = [];
  for (const item of items) out.push({ case: item, ...(await timed(label(item), () => run(item))) });
  return out;
};

const lessonOf = async (id) => {
  const { rows } = await pool.query(
    `SELECT m.title, m.creator_name, m.media_type, m.s3_key, t.ai_summary, t.ai_key_points
       FROM media_items m LEFT JOIN transcripts t ON t.media_id = m.id WHERE m.id = $1`,
    [id]
  );
  if (!rows[0]) throw new Error(`lesson ${id} does not exist`);
  return rows[0];
};

const runSearch = async ([media, q]) => {
  let candidates = 0;
  let rerankMs = 0;
  const rerank = async (query, rows, limit) => {
    candidates = rows.length;
    const t0 = Date.now();
    const ranked = await rerankByRelevance(query, rows, limit);
    rerankMs = Date.now() - t0;
    return ranked;
  };
  const deps = { embed: embedQuery, rerank };
  const hits = media === null ? await searchArchive(q, EVERYTHING, deps) : await searchWithinMedia(media, q, EVERYTHING, deps);
  // The search falls back quietly when the rerank fails; here that is the finding.
  if (candidates > 0 && rerankMs === 0) throw new Error("the rerank failed");
  return {
    candidates,
    rerankMs,
    hits: hits.map((h) => ({
      key: `${h.media_id ?? media}:${h.chunk_index}`, score: h.similarity, text: String(h.content).slice(0, 160),
    })),
  };
};

const runQuestion = async ({ media, q, answered }) => {
  const row = await lessonOf(media);
  const context = await gatherContext(/** @type {any} */ ({
    mediaId: media, question: q, scope: EVERYTHING, history: [], chunks: await lessonChunks(media),
    lesson: { title: row.title ?? "", creator: row.creator_name ?? "", isBook: row.media_type === "text" },
    deps: DEFAULT_DEPS,
  }));
  if (!context.messages) return { mode: context.mode, answer: null, ok: !answered };
  const gate = createCitationGate(context.passages.length);
  const t0 = Date.now();
  let firstShownMs = null;
  for await (const piece of DEFAULT_DEPS.answerStream(context.messages)) {
    if (gate.push(piece) && firstShownMs === null) firstShownMs = Date.now() - t0;
  }
  const { answer, cited, grounded, notDiscussed } = gate.finish();
  return {
    mode: context.mode, firstShownMs, answer, cited, grounded, notDiscussed,
    ok: answered ? grounded && !notDiscussed && cited.length > 0 : notDiscussed || !grounded,
    passages: cited.map((n) => ({ n, text: String(context.passages[n - 1].content).slice(0, 400) })),
  };
};

const runTags = async (tags, id) => {
  const row = await lessonOf(id);
  const offered = new Set(candidateTags(tags).map((t) => Number(t.id)));
  const paths = tagPaths(tags).filter((p) => offered.has(p.id));
  const completion = await meterOpenAI(openai, "tagging").chat.completions.create({
    ...completionParams("tagging", { temperature: 0.2, maxTokens: 500, response_format: { type: "json_object" } }),
    messages: buildTaggingPrompt({ title: row.title, summary: row.ai_summary, keyPoints: row.ai_key_points ?? [] }, paths),
  });
  const raw = completion.choices?.[0]?.message?.content ?? "";
  const chosen = parseTagChoices(raw, paths.map((p) => p.id), [], tags);
  return { title: row.title, tags: chosen.map((c) => ({ path: paths.find((p) => p.id === c.id)?.path, reason: c.reason })) };
};

const runSuggested = async (id) => {
  const row = await lessonOf(id);
  const completion = await meterOpenAI(openai, "suggested_questions").chat.completions.create({
    ...completionParams("suggested_questions", { temperature: 0.4, maxTokens: 1200, response_format: { type: "json_object" } }),
    messages: buildQuestionsPrompt({ title: row.title, summary: row.ai_summary, keyPoints: row.ai_key_points ?? [] }),
  });
  const questions = parseQuestions(completion.choices?.[0]?.message?.content ?? "");
  return { languages: Object.keys(questions).length, questions };
};

const runCorrection = async ([id, count]) => {
  const source = (await getTranscriptText(id)).trim().split(/\s+/).slice(0, count).join(" ");
  const corrected = await correctHebrewText(source);
  return { ratio: Number((words(corrected) / words(source)).toFixed(2)), source, corrected };
};

const save = async (name, data) => {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${name}.json`);
  await fs.writeFile(file, JSON.stringify(data, null, 2), "utf8");
  console.log(`saved ${file}`);
};

const benchmarkText = async () => {
  const model = textModel("chat");
  // Counted here, not read back from ai_usage, where the running app's own
  // calls would be mixed in. Every text call goes through these two clients.
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  for (const client of [openai, interactiveOpenai]) {
    const create = client.chat.completions.create.bind(client.chat.completions);
    const count = (u) => {
      usage.calls += 1;
      usage.inputTokens += u?.prompt_tokens ?? 0;
      usage.outputTokens += u?.completion_tokens ?? 0;
    };
    client.chat.completions.create = /** @type {any} */ (async (params, options) => {
      const response = /** @type {any} */ (await create(params, options));
      if (!params.stream) {
        count(response.usage);
        return response;
      }
      return (async function* () {
        for await (const chunk of response) {
          if (chunk.usage) count(chunk.usage);
          yield chunk;
        }
      })();
    });
  }
  console.log(`model: ${model}${env.aiTextModel ? " (AI_TEXT_MODEL)" : ""}`);
  const tags = await getTagTree();
  const results = {
    searches: await each(SEARCHES, ([m, q]) => `search ${m ?? "archive"} "${q}"`, runSearch),
    questions: await each(QUESTIONS, (c) => `chat ${c.media} "${c.q}"`, runQuestion),
    summaries: await each(SUMMARIES, (id) => `summary ${id}`, async (id) => analyzeTranscript(await getTranscriptText(id))),
    tagging: await each(TAGGED, (id) => `tags ${id}`, (id) => runTags(tags, id)),
    suggested: await each(SUGGESTED, (id) => `questions ${id}`, runSuggested),
    corrections: await each(CORRECTIONS, ([id]) => `correct ${id}`, runCorrection),
  };
  const costUsd = costOf({ model, ...usage });
  console.log(`${usage.calls} calls, ${usage.inputTokens} in / ${usage.outputTokens} out, $${costUsd.toFixed(4)}`);
  await save(`text-${model}`, { model, at: new Date().toISOString(), usage, costUsd, ...results });
};

const benchmarkAudio = async () => {
  // The preferred one alone: a run that quietly finished on another model would
  // be judged under the wrong name.
  const [target] = transcriptionTargets();
  const client = meterOpenAI(makeOpenAI(0, undefined, target), "transcription");
  console.log(`transcribing with ${target.provider}/${target.model}`);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-benchmark-"));
  try {
    const results = await each(AUDIO, ([id, start]) => `audio ${id} from ${start}s`, async ([id, start]) => {
      const { title, s3_key: key } = await lessonOf(id);
      if (!isLocalKey(key)) throw new Error("the recording is not on this machine");
      const clip = path.join(dir, `${id}.mp3`);
      const cut = spawnSync(/** @type {any} */ (ffmpegPath), [
        "-y", "-ss", String(start), "-t", String(AUDIO_SECONDS), "-i", localPathOf(key), "-vn", clip,
      ]);
      if (cut.status !== 0) throw new Error("ffmpeg could not cut the clip");
      // From here on, what the worker does to a recording.
      const { clips } = await splitAudio(clip, { workDir: dir, clipSeconds: target.clipSeconds });
      const { transcribeClip } = createTranscriber([{ ...target, client }]);
      const segments = [];
      for (const c of clips) segments.push(...(await transcribeClip(c)));
      if (segments.length === 0) throw new Error("no timed segments came back");
      const text = segments.map((s) => s.text.trim()).join(" ");
      return { title, words: words(text), segments: segments.map(({ start: s, end: e, text: t }) => ({ start: s, end: e, text: t })), text };
    });
    const seconds = AUDIO_SECONDS * results.filter((r) => !r.error).length;
    await save(`audio-${target.model}`, {
      model: target.model, at: new Date().toISOString(), costUsd: costOf({ model: target.model, audioSeconds: seconds }), results,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
};

// ── Two runs side by side ───────────────────────────────────────────────────
//
// Agreement with the first model, not correctness: a person still has to read
// the two files. What it does settle is what broke — a failure, an answer that
// was refused, a correction that changed length.
const compare = async (a, b) => {
  const [first, second] = await Promise.all(
    [a, b].map(async (m) => JSON.parse(await fs.readFile(path.join(OUT_DIR, `text-${m}.json`), "utf8")))
  );
  const keys = (r) => new Set((r.hits ?? []).map((h) => h.key));
  const median = (list) => [...list].sort((x, y) => x - y)[Math.floor(list.length / 2)];
  const rows = [first, second].map((run) => ({
    model: run.model,
    "cost $": run.costUsd.toFixed(4),
    failures: ["searches", "questions", "summaries", "tagging", "suggested", "corrections"]
      .reduce((n, k) => n + run[k].filter((r) => r.error).length, 0),
    "chat ok": `${run.questions.filter((r) => r.ok).length}/${run.questions.length}`,
    "rerank ms (median)": median(run.searches.map((r) => r.rerankMs ?? Infinity)),
    "first words ms (median)": median(run.questions.map((r) => r.firstShownMs ?? Infinity)),
    "correction length": run.corrections.map((r) => r.ratio ?? "✗").join(" "),
  }));
  console.table(rows);
  console.log(`Passages ${a} found that ${b} found too:`);
  console.table(first.searches.map((r, i) => {
    const other = keys(second.searches[i]);
    const mine = [...keys(r)];
    return { query: r.case[1], found: mine.length, other: other.size, shared: mine.filter((k) => other.has(k)).length };
  }));
};

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "text") await benchmarkText();
  else if (command === "audio") await benchmarkAudio();
  else if (command === "compare" && args.length === 2) await compare(args[0], args[1]);
  else {
    console.error("Usage: npm run ai:benchmark -- text | audio | compare <model> <model>");
    process.exitCode = 1;
  }
} finally {
  // Usage rows are written without being awaited; let the last one land.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await pool.end();
}
