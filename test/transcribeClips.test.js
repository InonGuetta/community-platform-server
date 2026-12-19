import "./setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import ffmpegPath from "ffmpeg-static";
import { makeOpenAI } from "../lib/openaiClient.js";
import { splitAudio, cutAudio } from "../queue/workers/audioClips.js";
import { createTranscriber } from "../queue/workers/transcribeClips.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcribe-test-"));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const clipFile = path.join(dir, "clip.mp3");
fs.writeFileSync(clipFile, Buffer.alloc(50_000, 7));
const clip = { file: clipFile, start: 0 };

const seg = (start, end, text) => ({ start, end, text });
const apiError = (status, headers = {}) => Object.assign(new Error(`HTTP ${status}`), { status, headers });

// A provider that gives these answers in turn, and remembers what it was sent.
const provider = (name, answers) => {
  const asked = [];
  return {
    provider: name, model: `${name}-model`, asked,
    client: { audio: { transcriptions: { create: async ({ file, model }) => {
      asked.push(path.basename(String(file.path)));
      file.destroy();
      assert.equal(model, `${name}-model`);
      const answer = answers[Math.min(asked.length - 1, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return { segments: answer };
    } } } },
  };
};

const waits = () => {
  const list = [];
  return { list, wait: async (ms) => { list.push(ms); } };
};

test("times are on the recording's timeline, not the clip's", async () => {
  const groq = provider("groq", [[seg(0, 4, "אחד"), seg(4, 9.5, "שניים")]]);
  const out = await createTranscriber([groq]).transcribeClip({ file: clipFile, start: 60.024 });
  assert.deepEqual(out.map((s) => [s.start, s.end]), [[60.024, 64.024], [64.024, 69.524]]);
});

test("a stretch that came back empty is cut out, asked for again, and put back in its place", async () => {
  const groq = provider("groq", [
    [seg(0, 20, "לפני"), seg(20, 32, ""), seg(32, 60, "אחרי")],
    [seg(0, 5, "מה ש"), seg(5, 30, "נשמט")],
  ]);
  const cuts = [];
  const cut = async (...args) => { cuts.push(args); return clipFile; };
  const out = await createTranscriber([groq], { cut }).transcribeClip({ file: clipFile, start: 600 });
  assert.deepEqual(cuts, [[clipFile, 20, 12]]);
  assert.deepEqual(out.map((s) => [s.start, s.end, s.text]), [
    [600, 620, "לפני"], [620, 625, "מה ש"], [625, 632, "נשמט"], [632, 660, "אחרי"],
  ]);
});

test("a stretch is asked for again once, not until it answers, and a breath not at all", async () => {
  const groq = provider("groq", [[seg(0, 12, ""), seg(12, 13, " "), seg(13, 20, "דברים")], [seg(0, 12, "")]]);
  const out = await createTranscriber([groq], { cut: async () => clipFile }).transcribeClip(clip);
  assert.equal(groq.asked.length, 2);
  assert.deepEqual(out.map((s) => s.text), ["דברים"]);
});

test("a short limit is waited out; the recording stays with the same provider", async () => {
  const groq = provider("groq", [apiError(429, { "retry-after": "7" }), [seg(0, 5, "טוב")]]);
  const openai = provider("openai", [[seg(0, 5, "לא")]]);
  const { list, wait } = waits();
  const out = await createTranscriber([groq, openai], { wait }).transcribeClip(clip);
  assert.deepEqual([out[0].text, list, openai.asked.length], ["טוב", [7000], 0]);
});

test("a spent daily limit moves the rest of the recording on at once", async () => {
  const groq = provider("groq", [[seg(0, 5, "א")], apiError(429, { "retry-after": "864" })]);
  const openai = provider("openai", [[seg(0, 5, "ב")]]);
  const { list, wait } = waits();
  const transcriber = createTranscriber([groq, openai], { wait });
  const texts = [];
  for (let i = 0; i < 3; i++) texts.push(...(await transcriber.transcribeClip(clip)).map((s) => s.text));
  assert.deepEqual(texts, ["א", "ב", "ב"]);
  assert.deepEqual(list, []);
  assert.equal(groq.asked.length, 2, "Groq is not asked again after it refused");
});

test("a failing server is tried four times, and the last provider's error is the job's", async () => {
  const groq = provider("groq", [apiError(503)]);
  const openai = provider("openai", [apiError(401)]);
  const { list, wait } = waits();
  await assert.rejects(createTranscriber([groq, openai], { wait }).transcribeClip(clip), { status: 401 });
  assert.equal(groq.asked.length, 4);
  assert.equal(openai.asked.length, 1, "a refused key is not retried");
  assert.deepEqual(list, [1000, 2000, 4000]);
});

// The SDK's own retry sends the file's stream a second time, already read to its
// end, and hangs. Only a real server shows it: every stub above would pass.
test("a retry sends the whole file again", async () => {
  const sizes = [];
  const server = http.createServer((req, res) => {
    let bytes = 0;
    req.on("data", (d) => { bytes += d.length; });
    req.on("end", () => {
      sizes.push(bytes);
      const ok = sizes.length > 1;
      res.writeHead(ok ? 200 : 429, { "content-type": "application/json", "retry-after": "5" });
      res.end(JSON.stringify(ok ? { segments: [seg(0, 5, "הגיע")] } : { error: { message: "slow down" } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  try {
    const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
    const client = makeOpenAI(0, 5000, { apiKey: "x", baseURL });
    const { list, wait } = waits();
    const out = await createTranscriber([{ provider: "groq", model: "m", client }], { wait }).transcribeClip(clip);
    assert.equal(out[0].text, "הגיע");
    assert.ok(sizes[1] > 50_000, "the second request carried the file");
    assert.equal(sizes[1], sizes[0]);
    assert.deepEqual(list, [5000], "the header was read off a real response");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the worker and the benchmark make clients that do not retry on their own", () => {
  for (const file of ["queue/workers/transcriptionWorker.js", "scripts/aiBenchmark.js"]) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(source, /makeOpenAI\(0, undefined, target\), "transcription"/, file);
  }
});

// ── The cutting, with the real ffmpeg ───────────────────────────────────────

const tone = (seconds) => {
  const file = path.join(dir, `tone-${seconds}.mp3`);
  const made = spawnSync(ffmpegPath, ["-y", "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=16000", "-t", String(seconds), file]);
  assert.equal(made.status, 0, String(made.stderr).slice(-300));
  return file;
};

test("a recording becomes clips in order, each with where it begins", async () => {
  const { dir: out, clips } = await splitAudio(tone(25), { workDir: dir, clipSeconds: 10 });
  assert.equal(clips.length, 3);
  assert.equal(clips[0].start, 0);
  for (const [i, c] of clips.entries()) {
    assert.ok(Math.abs(c.start - i * 10) < 0.2, `clip ${i} starts at ${c.start}`);
    assert.equal(path.dirname(c.file), out);
  }
  const part = await cutAudio(clips[0].file, 2, 3);
  const size = fs.statSync(part).size;
  assert.ok(size > 2.5 * 8000 && size < 3.5 * 8000, `3 seconds came out as ${size} bytes`);
});

// Exactly on the mark, ffmpeg leaves a last file of a few milliseconds, which
// the providers refuse with a 400.
test("a leftover too short to hold a word is not sent", async () => {
  const { dir: out, clips } = await splitAudio(tone(20), { workDir: dir, clipSeconds: 10 });
  const written = fs.readdirSync(out).filter((f) => f.endsWith(".mp3")).length;
  assert.equal(written, 3, "ffmpeg did leave one; without it this test checks nothing");
  assert.equal(clips.length, 2);
});

test("a file that is not audio fails, and leaves no folder behind", async () => {
  const workDir = path.join(dir, "broken");
  await assert.rejects(splitAudio(clipFile, { workDir, clipSeconds: 10 }), /ffmpeg failed/);
  assert.deepEqual(fs.readdirSync(workDir), []);
});
