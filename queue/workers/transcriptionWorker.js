// @ts-check
import "dotenv/config";
import fs from "fs";
import os from "os";
import path from "path";
import { transcriptionQueue } from "../transcriptionQueue.js";
import {
  saveChunks, queueLlmForMedia, markProcessing, markAnalyzing, markFailed,
} from "../../services/servicesTranscripts.js";
import { embedChunksForMedia } from "../../services/servicesEmbeddings.js";
import { setDurationIfMissing } from "../../services/servicesMedia.js";
import { probeDurationSeconds } from "../../lib/mediaDuration.js";
import { makeOpenAI, meterOpenAI } from "../../lib/openaiClient.js";
import { transcriptionTargets } from "../../lib/aiModels.js";
import { s3Configured, isLocalKey, localPathOf, downloadToTemp } from "../../lib/storage.js";
import { logger } from "../../lib/logger.js";
import { installWorkerLifecycle, installQueueErrorLogging } from "./workerLifecycle.js";
import { isFinalAttempt } from "./jobAttempts.js";
import { captureError } from "../../lib/monitoring.js";
import { splitAudio } from "./audioClips.js";
import { createTranscriber } from "./transcribeClips.js";
import { notifyProcessingOutcome } from "../../services/servicesNotifications.js";

// Everything this worker writes to disk goes under one directory of its own,
// rather than loose in the system temp directory.
//
// The startup sweep below is why. It deletes by NAME — anything that begins
// "transcribe-" or "src-" and is old enough — and the system temp directory is
// shared with every other process on the box. A prefix is not ownership, and a
// sweep that goes wrong there takes somebody else's files with it. Owning a
// directory makes the sweep's boundary a fact rather than a naming convention.
const WORK_DIR = path.join(os.tmpdir(), "community-platform-transcription");

// Who transcribes, in order of preference (lib/aiModels.js). No SDK retries: it
// cannot resend a file, so transcribeClips.js retries instead. Metered as
// "transcription", billed by the minute of audio.
const targets = transcriptionTargets().map((target) => ({
  ...target,
  client: meterOpenAI(makeOpenAI(0, undefined, target), "transcription"),
}));
const { clipSeconds } = targets[0];

// Cleanup that must never itself become the reason a job fails.
const safeUnlink = (p) => fs.promises.unlink(p).catch(() => {});
const safeRmDir = (p) => fs.promises.rm(p, { recursive: true, force: true }).catch(() => {});

// Get a local filesystem path for the source media. Local uploads are already
// on disk; an S3 object is downloaded to a temp file in WORK_DIR first —
// streamed, never buffered, and never left half-written (see downloadToTemp).
// Returns { path, isTemp } so the caller knows whether to delete it afterwards.
// The S3 error is kept as the cause, which the job's failure log prints.
const resolveSourcePath = async (s3Key) => {
  if (isLocalKey(s3Key)) {
    return { path: localPathOf(s3Key), isTemp: false };
  }
  if (!s3Configured()) {
    throw new Error(`S3 not configured but s3_key is remote: ${s3Key}`);
  }
  try {
    return { path: await downloadToTemp(s3Key, { dir: WORK_DIR, prefix: "src-" }), isTemp: true };
  } catch (err) {
    throw new Error(`could not download ${s3Key} from S3: ${err.message}`, { cause: err });
  }
};

transcriptionQueue.process(async (job) => {
  const { mediaId, s3Key } = job.data;
  const t0 = Date.now();
  logger.info(`[WORKER:transcription] ── job picked up jobId=${job.id} mediaId=${mediaId}`);

  await markProcessing(mediaId);
  logger.debug(`[WORKER:transcription] step 1/6 — status='processing' set in DB`);

  let source = null;
  let segmentDir = null;
  try {
    logger.debug(`[WORKER:transcription] step 2/6 — resolving source from ${isLocalKey(s3Key) ? "local FS" : "S3"}`);
    source = await resolveSourcePath(s3Key);
    logger.debug(`[WORKER:transcription] step 2/6 ✓ source ready at ${source.path} (${Date.now() - t0}ms)`);

    // The upload measures a recording's length; this is the second chance, for
    // one whose header could not be read then, or that was uploaded before
    // lengths were measured at all. The file is on disk here already — fetched
    // from S3 if it had to be — so it costs a header read and nothing more.
    // Never allowed to fail the transcription: the length is a convenience.
    try {
      if (await setDurationIfMissing(mediaId, await probeDurationSeconds(source.path))) {
        logger.debug(`[WORKER:transcription] ✓ recorded the length of mediaId=${mediaId}`);
      }
    } catch (durationErr) {
      logger.warn(`[WORKER:transcription] ⚠ could not record the length (non-fatal) mediaId=${mediaId} — ${durationErr.message}`);
    }

    logger.debug(`[WORKER:transcription] step 3/6 — extracting + splitting audio (${clipSeconds}s clips, 16kHz mono mp3)`);
    const tExtract = Date.now();
    const { dir, clips } = await splitAudio(source.path, { workDir: WORK_DIR, clipSeconds });
    segmentDir = dir;
    logger.debug(`[WORKER:transcription] step 3/6 ✓ produced ${clips.length} clip(s) (${Date.now() - tExtract}ms)`);

    if (clips.length === 0) throw new Error("ffmpeg produced no audio segments");

    logger.debug(`[WORKER:transcription] step 4/6 — transcribing ${clips.length} clip(s) with ${targets[0].provider}/${targets[0].model} (language=he)`);
    const tWhisper = Date.now();
    // One per recording, so each starts again from the preferred provider.
    const transcriber = createTranscriber(targets);
    const allSegments = [];
    for (const [i, clip] of clips.entries()) {
      const tSeg = Date.now();
      const segs = await transcriber.transcribeClip(clip);
      allSegments.push(...segs);
      logger.debug(`[WORKER:transcription]   clip ${i + 1}/${clips.length} at ${clip.start}s ✓ ${segs.length} segments from ${transcriber.current().model} (${Date.now() - tSeg}ms)`);
    }
    logger.debug(`[WORKER:transcription] step 4/6 ✓ total ${allSegments.length} segments across ${clips.length} clip(s) (${Date.now() - tWhisper}ms)`);

    if (allSegments.length === 0) throw new Error("Whisper returned no segments");

    logger.debug(`[WORKER:transcription] step 5/6 — saving chunks to DB`);
    const chunkCount = await saveChunks(mediaId, allSegments);
    logger.debug(`[WORKER:transcription] step 5/6 ✓ ${chunkCount} DB chunks saved`);

    // 'analyzing', not 'done': the transcript itself is finished, but the
    // summary and key points are produced by the LLM job queued below. Marking
    // it done here ended the client's polling before that work existed, so the
    // summary panel stayed empty until someone reloaded the page. The LLM
    // worker moves it to 'done'.
    await markAnalyzing(mediaId);
    logger.debug(`[WORKER:transcription] step 6/6 ✓ status='analyzing' set in DB`);

    // Best-effort: embed the freshly-saved chunks for semantic search. This must
    // never fail the job — the transcript is already saved and status is past
    // missed embedding is recoverable later (the LLM headings path and the
    // backfill script both re-embed only the chunks WHERE embedding IS NULL).
    try {
      const embedded = await embedChunksForMedia(mediaId);
      logger.debug(`[WORKER:transcription] ✓ embedded ${embedded} chunk(s) for semantic search`);
    } catch (embedErr) {
      logger.error(`[WORKER:transcription] ⚠ embedding failed (non-fatal) mediaId=${mediaId} — ${embedErr.message}`);
    }

    // Only the id: the text is already in transcript_chunks, and putting a
    // multi-hour transcript in the job body meant Redis held a second copy of
    // every transcript indefinitely. The LLM worker reads it back from there.
    // Under the media item's fixed id, so triggerPipeline can see this step is
    // still running and refuse a re-trigger that would rewrite its chunks.
    const llmJob = await queueLlmForMedia(mediaId);
    logger.info(`[WORKER:transcription] ── DONE mediaId=${mediaId} total=${Date.now() - t0}ms — queued LLM job id=${llmJob.id}`);
  } catch (err) {
    logger.error(`[WORKER:transcription] ✗ FAILED mediaId=${mediaId} ${Date.now() - t0}ms — ${err.message}`);
    if (err.status) logger.error(`[WORKER:transcription]   http status:`, err.status);
    if (err.code) logger.error(`[WORKER:transcription]   err.code:`, err.code);
    if (err.cause) logger.error(`[WORKER:transcription]   cause:`, err.cause?.message || err.cause, "code:", err.cause?.code);
    if (err.response?.data) logger.error(`[WORKER:transcription]   openai response:`, err.response.data);
    // The stack, for the errors the fields above cannot describe. An OpenAI or
    // ffmpeg failure identifies itself in its message; a TypeError raised inside
    // saveChunks does not, and the message alone gives no way to find the line —
    // in a job that took an hour and cost real money to reach.
    if (err.stack) logger.debug(`[WORKER:transcription]   stack:`, err.stack);

    // .catch, not a bare await: the failures that get here are frequently
    // accompanied by an unreachable database (the pool is the thing most likely
    // to be down alongside everything else), and an UPDATE that throws inside a
    // catch block REPLACES the original error. The log would then report a
    // connection timeout for a job that actually died in ffmpeg, and Bull would
    // record the wrong reason, because `throw err` below never runs. This is the
    // shape llmWorker already uses.
    //
    // And only on the final attempt, for llmWorker's reason: TRANSCRIPTION_ATTEMPTS
    // can be raised above 1, and an 'error' written before a retry stops the
    // page polling for a run that may yet succeed.
    if (isFinalAttempt(job)) {
      // No reason stored: error_message is for a problem with the file, which
      // the lecturer can fix, and this one is not.
      await markFailed(mediaId).catch((dbErr) =>
        logger.error(`[WORKER:transcription]   could not set status='error': ${dbErr.message} — the row stays at 'processing'`)
      );
      // Final attempt only, like the row. No reason: what fails here is ffmpeg,
      // Whisper or the network, none of it the lecturer's to fix.
      await notifyProcessingOutcome(mediaId, { ok: false });
      // Reported outside (PRD NFR-1): ffmpeg, Whisper or the network failed
      // for good — never the lecturer's to fix, so always ours.
      captureError(err, { tags: { kind: "job-failed", queue: "transcription" }, extra: { mediaId } });
    }
    throw err;
  } finally {
    // Clean up temp artifacts: the whole segment dir, and the source too if it
    // was downloaded from S3 (local uploads stay where they are).
    if (segmentDir) await safeRmDir(segmentDir);
    if (source?.isTemp) await safeUnlink(source.path);
  }
});

installQueueErrorLogging("transcription", transcriptionQueue);

// The per-job `finally` removes the segment directory AND the downloaded
// source, but that only runs if the process survives to reach it. A crash or a
// hard kill leaves both behind, on a disk that now also holds every upload.
// Sweep once at startup; the age cut-off is well past the longest plausible job
// so a concurrently-running worker's files are never touched.
//
// Everything swept lives under WORK_DIR, which this worker owns. It used to scan
// the whole system temp directory and delete anything NAMED "transcribe-*" or
// "src-*", which is a very different promise: those are ordinary prefixes, the
// directory is shared with every other process on the machine, and "src-" in
// particular is a name anything might pick. Nothing had gone wrong, but the sweep
// was one careless prefix away from deleting files it had no claim to.
//
// Both kinds still go, not just the segments: `src-` is the staged copy of the
// original upload and is by far the larger of the two — a whole lecture video
// against a few MB of 64kbps mp3 — so sweeping only `transcribe-` reclaimed the
// smaller half and left the reason the disk filled up sitting there. Inside a
// directory of our own, that is simply "everything old in here".
const STALE_TEMP_AGE_MS = 24 * 60 * 60 * 1000;

const sweepStaleTempDirs = async () => {
  try {
    const entries = await fs.promises.readdir(WORK_DIR);
    const cutoff = Date.now() - STALE_TEMP_AGE_MS;
    let removed = 0;
    for (const entry of entries) {
      const full = path.join(WORK_DIR, entry);
      try {
        const stat = await fs.promises.stat(full);
        if (stat.mtimeMs < cutoff) {
          await fs.promises.rm(full, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // Being read or removed by someone else — skip it.
      }
    }
    if (removed > 0) logger.info(`[WORKER:transcription] swept ${removed} stale temp file(s)/dir(s)`);
  } catch (err) {
    // ENOENT on the first ever run, before any job has created the directory.
    if (err.code === "ENOENT") return;
    logger.warn(`[WORKER:transcription] temp sweep skipped: ${err.message}`);
  }
};

sweepStaleTempDirs();

// No automatic catch-up sweep. The worker used to queue every recording or
// video still at status 'pending' each time it connected to Redis — and an
// upload is created 'pending', so in practice every upload was transcribed (at
// Whisper's price) the next time the worker started, though nobody pressed
// anything. Transcription now starts only when someone asks for it: "הפעל
// תמלול" on the lesson, or the admin's reconcile button (PipelineTrouble),
// which says what it will cost before it runs.

installWorkerLifecycle("transcription", transcriptionQueue);

logger.info("[WORKER:transcription] Transcription worker started, waiting for jobs...");
