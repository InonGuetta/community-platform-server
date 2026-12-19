// @ts-check
// Cutting a recording into the clips the transcriber is sent.
//
// Outside transcriptionWorker.js because importing that one starts a worker,
// and the benchmark (scripts/aiBenchmark.js) has to cut exactly as it does.
import fs from "fs";
import path from "path";
import ffmpegPath from "ffmpeg-static";
import ffmpeg from "fluent-ffmpeg";
import { logger } from "../../lib/logger.js";
import { parseSegmentStarts, assumedSegmentStarts } from "./segmentOffsets.js";

ffmpeg.setFfmpegPath(/** @type {any} */ (ffmpegPath));

// 64 kbit/s, the bitrate below: how much of a clip file is one second.
const BYTES_PER_SECOND = 8000;

// The cut lands a hair past the minute, so a recording can end with a leftover
// of a few milliseconds — 972 bytes in the run that found this — and both
// providers answer 400 to it, which would fail the whole lesson over nothing.
const MIN_CLIP_BYTES = BYTES_PER_SECOND / 4;

// Mono 16kHz at 64 kbit/s: all that speech recognition uses, and about 0.5MB a
// minute, far under the 25MB either provider accepts.
const speechAudio = (/** @type {any} */ command) =>
  command.noVideo().audioChannels(1).audioFrequency(16000).audioBitrate("64k");

const runFfmpeg = (/** @type {any} */ command) =>
  new Promise((resolve, reject) => {
    command
      .on("end", () => resolve(undefined))
      .on("error", (/** @type {Error} */ err) => reject(new Error(`ffmpeg failed: ${err.message}`)))
      .run();
  });

// Where each produced clip actually STARTS on the original recording.
//
// The offsets used to be computed as `index * clipSeconds`, and that number is
// not true. The segment muxer cuts on a frame boundary, never mid-frame, so
// every piece runs slightly past the requested length — and the excess is one
// directional error that accumulates down the file, the more so the shorter the
// clips are.
//
// So ffmpeg is asked to report the boundaries instead of being second-guessed.
// `-segment_list` with `-segment_list_type csv` makes the same pass that does the
// cutting write one line per piece — filename,start,end, in seconds — which is
// the authoritative answer, costs nothing, and needs no ffprobe binary (the
// bundled ffmpeg-static ships ffmpeg alone).
//
// Falling back to the old arithmetic rather than failing is deliberate: an
// ffmpeg build that writes the list differently must not kill the job. The
// result is then no worse than before.
const readStarts = async (listPath, files, clipSeconds) => {
  try {
    const starts = parseSegmentStarts(await fs.promises.readFile(listPath, "utf8"), files.length);
    if (starts) return starts;
    logger.warn(`[audio] segment list did not describe all ${files.length} clip(s) — falling back to assumed offsets`);
  } catch (err) {
    logger.warn(`[audio] could not read the segment list (${err.message}) — falling back to assumed offsets`);
  }
  return assumedSegmentStarts(files.length, clipSeconds);
};

/**
 * Strip the video, downmix, and split into clips of `clipSeconds`, in one
 * ffmpeg pass. A short file gives a single clip — no special case.
 *
 * The caller owns `dir` and removes it. A failure here removes it itself, since
 * the caller never received it.
 *
 * @param {string} inputPath
 * @param {{ workDir: string, clipSeconds: number }} options
 * @returns {Promise<{ dir: string, clips: { file: string, start: number }[] }>}
 */
export const splitAudio = async (inputPath, { workDir, clipSeconds }) => {
  await fs.promises.mkdir(workDir, { recursive: true });
  const dir = await fs.promises.mkdtemp(path.join(workDir, "transcribe-"));
  try {
    const listPath = path.join(dir, "segments.csv");
    await runFfmpeg(
      speechAudio(ffmpeg(inputPath))
        .outputOptions([
          "-f", "segment",
          "-segment_time", String(clipSeconds),
          "-segment_list", listPath,
          "-segment_list_type", "csv",
        ])
        // Five digits, because the names are sorted as text: with three, the
        // clip after chunk999 sorts before it — 16 hours into a recording when
        // a clip is a minute long.
        .output(path.join(dir, "chunk%05d.mp3"))
    );
    const files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith(".mp3")).sort().map((f) => path.join(dir, f));
    const starts = await readStarts(listPath, files, clipSeconds);
    const sizes = await Promise.all(files.map(async (f) => (await fs.promises.stat(f)).size));
    const clips = files.map((file, i) => ({ file, start: starts[i] })).filter((_, i) => sizes[i] >= MIN_CLIP_BYTES);
    return { dir, clips };
  } catch (err) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
};

/**
 * Cut one stretch out of a clip, into a new file beside it.
 *
 * @param {string} file
 * @param {number} start    seconds into the clip
 * @param {number} seconds  how long
 * @returns {Promise<string>}
 */
export const cutAudio = async (file, start, seconds) => {
  const out = `${file}.${start.toFixed(2)}.part.mp3`;
  await runFfmpeg(speechAudio(ffmpeg(file).seekInput(start).duration(seconds)).output(out));
  return out;
};
