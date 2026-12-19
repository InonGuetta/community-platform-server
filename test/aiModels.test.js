import "./setup.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { TEXT_MODELS, completionParams, textModel, transcriptionTargets } from "../lib/aiModels.js";
import { makeOpenAI } from "../lib/openaiClient.js";
import { PRICES, costOf } from "../services/servicesAiUsage.js";

const withEnv = (values, fn) => {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const put = (entries) => {
    for (const [k, v] of Object.entries(entries)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  put(values);
  try {
    return fn();
  } finally {
    put(saved);
  }
};

// The live API refuses `max_tokens` from this family, and a call that does not
// say "none" thinks first — billed as output, and refusing `temperature`.
test("a GPT-6 call is sent in the spelling GPT-6 takes", () => {
  withEnv({ AI_TEXT_MODEL: "gpt-6-luna" }, () => {
    assert.deepEqual(completionParams("tagging", { temperature: 0.2, maxTokens: 500 }), {
      model: "gpt-6-luna", temperature: 0.2, max_completion_tokens: 500, reasoning_effort: "none",
    });
  });
});

test("gpt-4o, which does not reason, is not told not to", () => {
  withEnv({ AI_TEXT_MODEL: "gpt-4o" }, () => {
    assert.deepEqual(completionParams("summary"), { model: "gpt-4o" });
  });
});

test("a purpose with no model is an error, not a call to an undefined model", () => {
  assert.throws(() => textModel("sumary"), /names no model/);
});

// A model without a price is recorded at $0, and the monthly cap never fires.
test("every model in use has a price", () => {
  for (const model of Object.values(TEXT_MODELS)) assert.ok(PRICES[model], `${model} has no price`);
  for (const { model } of withEnv({ GROQ_API_KEY: "gsk_test", GROQ_TRANSCRIPTION_MODEL: undefined }, transcriptionTargets)) {
    assert.ok(costOf({ model, audioSeconds: 3600 }) > 0, `${model} has no price`);
  }
  assert.ok(Math.abs(costOf({ model: "whisper-large-v3", audioSeconds: 3600 }) - 0.111) < 1e-9);
  assert.ok(Math.abs(costOf({ model: "whisper-large-v3-turbo", audioSeconds: 3600 }) - 0.04) < 1e-9);
});

test("recordings go to Groq only once its key is set, and with that key", () => {
  const names = (list) => list.map((t) => `${t.provider}/${t.model}`);
  assert.deepEqual(names(withEnv({ GROQ_API_KEY: undefined }, transcriptionTargets)), ["openai/whisper-1"]);

  const targets = withEnv({ GROQ_API_KEY: "gsk_test", GROQ_TRANSCRIPTION_MODEL: undefined }, transcriptionTargets);
  assert.deepEqual(names(targets), ["groq/whisper-large-v3-turbo", "groq/whisper-large-v3", "openai/whisper-1"]);
  const client = makeOpenAI(0, undefined, targets[0]);
  assert.equal(client.baseURL, "https://api.groq.com/openai/v1");
  assert.equal(client.apiKey, "gsk_test");
  assert.match(makeOpenAI(0, undefined, targets[2]).baseURL, /api\.openai\.com/);

  const full = withEnv({ GROQ_API_KEY: "gsk_test", GROQ_TRANSCRIPTION_MODEL: "whisper-large-v3" }, transcriptionTargets);
  assert.deepEqual(names(full), ["groq/whisper-large-v3", "openai/whisper-1"], "a model is not its own replacement");
});

// Past the first minute of a clip Groq returns stretches of speech as empty
// segments: 10-19% of the words, with nothing to show for it.
test("Groq is never sent a clip longer than a minute", () => {
  const targets = withEnv({ GROQ_API_KEY: "gsk_test" }, transcriptionTargets);
  for (const t of targets.filter((x) => x.provider === "groq")) assert.ok(t.clipSeconds <= 60);
});

// Everyone else keeps OpenAI's address and OpenAI's key: the Groq key must not
// travel to OpenAI, nor the other way round.
test("a client with no provider named is OpenAI's", () => {
  withEnv({ GROQ_API_KEY: "gsk_test" }, () => {
    const client = makeOpenAI(1);
    assert.match(client.baseURL, /api\.openai\.com/);
    assert.equal(client.apiKey, process.env.OPENAI_API_KEY);
  });
});

test("no module names a model or a token limit of its own", async () => {
  const dirs = ["services/", "services/transcripts/", "services/discussion/", "queue/workers/"];
  let read = 0;
  for (const dir of dirs) {
    const base = new URL(`../${dir}`, import.meta.url);
    for (const name of (await readdir(base)).filter((f) => f.endsWith(".js"))) {
      const source = await readFile(new URL(name, base), "utf8");
      read++;
      assert.doesNotMatch(source, /\bmodel: "(gpt|whisper)/, `${dir}${name} names a model; use lib/aiModels.js`);
      assert.doesNotMatch(source, /\bmax_tokens:/, `${dir}${name} sends max_tokens, which GPT-6 refuses`);
    }
  }
  assert.ok(read > 20, "the scan found almost no files");
});
