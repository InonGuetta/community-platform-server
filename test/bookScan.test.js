import "./setup.js";
import { stubPoolConnect, stubPoolQuery } from "./setup.js";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { pool } from "../db/pool.js";
import { openai } from "../services/transcripts/gpt.js";
import { textModel } from "../lib/aiModels.js";
import { UNRESTRICTED } from "../lib/permissions.js";
import { llmQueue } from "../queue/llmQueue.js";
import { transcriptionQueue } from "../queue/transcriptionQueue.js";
import { layOut, readPage, scanPage } from "../services/transcripts/bookScan.js";
import { KEPT_LAYER, assertCanScanBook, bookPageTexts, getBookPage, isScanOutdated } from "../services/transcripts/bookPages.js";
import { saveTextChunks } from "../services/transcripts/chunks.js";

// "סריקת הספר" (PRD PIPE-14): one page read by the model and laid over its print,
// and who may ask for it. The page is a drawn one — black words on white — and
// the model is whatever the test says it answers.

after(async () => {
  await Promise.allSettled([transcriptionQueue.close(), llmQueue.close()]);
});

const WIDTH = 1600;
const HEIGHT = 900;
const WORDS = 4;
const LAYER = ["וראה בעינץד כי תעבר", "הידדן הזה וצו יהושע", "וחזקהו ואמצהו כי הוא", "יעבר לפני העם הזה", "והוא ינחיל אותם הארץ", "אשר תראה ונשב בגיא"];
const PRINT = ["וראה בעיניך כי תעבר", "הירדן הזה וצו יהושע", ...LAYER.slice(2)];

// Six lines of four words, each word a row of letter-sized marks.
const drawnPage = ({ blank = false } = {}) => {
  const rgba = new Uint8ClampedArray(WIDTH * HEIGHT * 4).fill(255);
  const mark = (x, y, w, h) => {
    for (let row = y; row < y + h; row += 1) {
      for (let col = x; col < x + w; col += 1) rgba.fill(0, 4 * (row * WIDTH + col), 4 * (row * WIDTH + col) + 3);
    }
  };
  const layer = [];
  if (!blank) {
    LAYER.forEach((text, line) => {
      const y = 100 + line * 60;
      for (let word = 0; word < WORDS; word += 1) {
        for (let letter = 0; letter < 5; letter += 1) mark(1300 - word * 136 + letter * 24, y, 18, 26);
      }
      // `y` is the baseline, as in the PDF.
      layer.push({ text, x: 892, y: y + 24, w: 522, h: 30 });
    });
  }
  const pictures = [];
  return { rgba, width: WIDTH, height: HEIGHT, layer, pictures, numbered: async (lines) => { pictures.push(lines.length); return { image: Buffer.from("png"), mime: "image/png" }; } };
};

// What the reader keeps of a page while the model reads it.
const laid = (options) => layOut(drawnPage(options));
const numbered = (lines) => lines.map((text, i) => `${i + 1}|${text}`).join("\n");
const withModel = async (answers, fn) => {
  const original = openai.chat.completions.create;
  const asked = [];
  openai.chat.completions.create = async (params) => {
    asked.push(params);
    const reply = answers[asked.length - 1];
    if (reply instanceof Error) throw reply;
    return { model: "m", usage: {}, choices: [{ finish_reason: "stop", message: { content: reply } }] };
  };
  const db = stubPoolQuery(pool, () => ({ rows: [] }));
  try {
    return await fn(asked);
  } finally {
    await new Promise((resolve) => setImmediate(resolve));
    db.restore();
    openai.chat.completions.create = original;
  }
};
const textOf = (page) => page.lines.map((l) => l.words.map(([w]) => w).join(" "));

test("a page: the numbered picture and the old text are sent, the answer is laid over the print", async () => {
  await withModel([numbered(PRINT)], async (asked) => {
    const source = drawnPage();
    const page = await scanPage(await layOut(source));
    assert.deepEqual(source.pictures, [6], "every line numbered on the picture");
    assert.equal(asked.length, 1);
    assert.equal(asked[0].model, textModel("book_scan"));
    const [image, hints] = asked[0].messages[1].content;
    assert.match(image.image_url.url, /^data:image\/png;base64,/);
    assert.equal(hints.text, numbered(LAYER));

    assert.deepEqual([page.width, page.height], [WIDTH, HEIGHT]);
    assert.deepEqual(textOf(page), PRINT);
    // The first word is the rightmost, over its own ink.
    const [word, x, w] = page.lines[0].words[0];
    assert.equal(word, "וראה");
    assert.ok(Math.abs(x - 1300) <= 3 && Math.abs(w - 114) <= 6, `${x} ${w}`);
    assert.ok(page.lines[0].words[1][1] < x, "right to left");
  });
});

test("a page with nothing printed on it is not paid for", async () => {
  await withModel([], async (asked) => {
    assert.deepEqual(await scanPage(await laid({ blank: true })), { width: WIDTH, height: HEIGHT, lines: [] });
    assert.equal(asked.length, 0);
  });
});

test("an answer with lines missing is asked for again; a line still missing keeps the PDF's words", async () => {
  await withModel([numbered(PRINT.slice(0, 2)), numbered(PRINT.slice(0, 5))], async (asked) => {
    const page = await scanPage(await laid());
    assert.equal(asked.length, 2);
    assert.deepEqual(textOf(page), [...PRINT.slice(0, 5), LAYER[5]]);
  });
});

test("a verse recited from memory never replaces what is printed", async () => {
  const recited = ["אלהי השמים גבורתך מופלאה", ...PRINT.slice(1)];
  await withModel([numbered(recited), numbered(recited)], async () => {
    assert.equal(textOf(await scanPage(await laid()))[0], LAYER[0]);
  });
});

test("ask: false lays the PDF's own text over the print, for nothing", async () => {
  await withModel([], async (asked) => {
    assert.deepEqual(textOf(await scanPage(await laid(), { ask: false })), LAYER);
    assert.equal(asked.length, 0);
  });
});

// A page the model will not read keeps the PDF's own text — but not under the
// model's name, or the scan counts it read and the page keeps the broken text
// for good: BOOK_ALREADY_SCANNED refuses every later press.
const refusedWith = (status) => Object.assign(new Error("refused"), { status });

test("a page the model refuses keeps the PDF's text, marked to be read again", async () => {
  await withModel([refusedWith(400)], async (asked) => {
    const { scanned, readBy, refusal } = await readPage(await laid(), "the-model", () => true);
    assert.equal(asked.length, 1);
    assert.equal(readBy, KEPT_LAYER);
    assert.notEqual(KEPT_LAYER, textModel("book_scan"), "never counted as read by the model");
    assert.equal(refusal, "refused");
    assert.deepEqual(textOf(scanned), LAYER);
  });
});

test("an empty answer is a refusal of that page too", async () => {
  await withModel(["   "], async () => {
    const { readBy, refusal } = await readPage(await laid(), "the-model", () => true);
    assert.equal(readBy, KEPT_LAYER);
    assert.match(refusal, /no usable text/);
  });
});

test("a page the model reads is stored under the model's name", async () => {
  await withModel([numbered(PRINT)], async () => {
    const { readBy, refusal } = await readPage(await laid(), "the-model", () => assert.fail("nothing was refused"));
    assert.equal(readBy, "the-model");
    assert.equal(refusal, undefined);
  });
});

test("too many refusals, or a failure that is not the page's, stops the scan", async () => {
  await withModel([refusedWith(400)], async () => {
    assert.equal((await readPage(await laid(), "the-model", () => false).catch((e) => e)).status, 400);
  });
  let asked = false;
  await withModel([refusedWith(500)], async () => {
    assert.equal((await readPage(await laid(), "the-model", () => { asked = true; return true; }).catch((e) => e)).status, 500);
  });
  assert.equal(asked, false, "a server error is not counted against the pages");
});

// ── Who may ask, and for what ───────────────────────────────────────────────

const withBook = async ({ media = { media_type: "text", s3_key: "local/a.pdf" }, scan } = {}, fn) => {
  const db = stubPoolQuery(pool, (sql) => {
    if (/FROM media_items/.test(sql)) return { rows: media ? [{ id: 7, ...media }] : [] };
    if (/SELECT book_scan_status/.test(sql)) return { rows: scan ? [scan] : [] };
    return { rows: [] };
  });
  try {
    return await fn(db);
  } finally {
    db.restore();
  }
};
const refusal = (fn) => fn().then(() => null, (err) => err.code);

test("only a PDF book is scanned", async () => {
  await withBook({ media: null }, async () => assert.equal(await refusal(() => assertCanScanBook(7)), "MEDIA_NOT_FOUND"));
  for (const media of [{ media_type: "text", s3_key: "local/a.docx" }, { media_type: "video", s3_key: "local/a.mp4" }]) {
    await withBook({ media }, async (db) => {
      assert.equal(await refusal(() => assertCanScanBook(7)), "SCAN_PDF_ONLY");
      assert.ok(!db.calls.some((c) => /INSERT/.test(c.text)));
    });
  }
});

test("a finished book is scanned again only for another model", async () => {
  const model = textModel("book_scan");
  await withBook({ scan: { book_scan_status: "done", book_scan_model: model } }, async () =>
    assert.equal(await refusal(() => assertCanScanBook(7)), "BOOK_ALREADY_SCANNED"));
  // Done with every page read — refused, even when the counts are there.
  await withBook({ scan: { book_scan_status: "done", book_scan_model: model, book_scan_pages: 547, book_scan_done: 547 } }, async () =>
    assert.equal(await refusal(() => assertCanScanBook(7)), "BOOK_ALREADY_SCANNED"));
  for (const scan of [
    undefined,
    { book_scan_status: "error", book_scan_model: model },
    { book_scan_status: "done", book_scan_model: "older" },
    // Twenty pages kept the PDF's text: the next press reads those.
    { book_scan_status: "done", book_scan_model: model, book_scan_pages: 547, book_scan_done: 527 },
  ]) {
    await withBook({ scan }, async (db) => {
      assert.equal(await refusal(() => assertCanScanBook(7)), null);
      assert.ok(!db.calls.some((c) => /INSERT/.test(c.text)), "only asks: the row is the precheck's last step");
    });
  }
  assert.equal(isScanOutdated({ book_scan_model: null }), false);
});

// ── Reading it back ─────────────────────────────────────────────────────────

test("a page is read by whoever may see the book; one not scanned is an ordinary answer", async () => {
  const stored = { width: 1600, height: 2200, lines: [{ y: 1, h: 2, words: [["א", 3, 4]] }] };
  const read = async (rows, { visible = true } = {}) => {
    const db = stubPoolQuery(pool, (sql) => {
      if (/FROM book_pages/.test(sql)) return { rows };
      return { rows: visible ? [{ id: 7, is_published: true, course_id: null, uploader_id: 1 }] : [] };
    });
    try {
      return await getBookPage(7, 3, { courses: UNRESTRICTED, drafts: UNRESTRICTED });
    } catch (err) {
      return { code: err.code, asked: db.calls.some((c) => /FROM book_pages/.test(c.text)) };
    } finally {
      db.restore();
    }
  };
  assert.deepEqual(await read([stored]), stored);
  assert.deepEqual(await read([]), { lines: null });
  assert.deepEqual(await read([stored], { visible: false }), { code: "MEDIA_NOT_FOUND", asked: false });
});

// A scan whose pages hold no words — plates, pictures, a leaf nothing could be
// read off — must not replace the book's text with nothing: the DELETE comes
// first in writeChunks, so the check has to come before it.
test("a scan that read no words leaves the book's chunks where they were", async () => {
  const db = stubPoolQuery(pool, () => ({ rows: [] }));
  const tx = stubPoolConnect(pool, () => ({ rows: [] }));
  try {
    for (const text of ["", "  \n\n  \n"]) assert.equal(await refusal(() => saveTextChunks(7, text, [0])), "DOCUMENT_NO_TEXT");
    const sent = [...db.calls, ...tx.calls].map((c) => c.text);
    assert.ok(!sent.some((sql) => /DELETE FROM transcript_chunks/.test(sql)), sent.join(" | "));
  } finally {
    tx.restore();
    db.restore();
  }
});

test("the book's text: a page's lines, in order, a line to a line", async () => {
  const line = (...words) => ({ y: 0, h: 0, words: words.map((w) => [w, 0, 0]) });
  const db = stubPoolQuery(pool, () => ({ rows: [{ lines: [line("א", "ב"), line("ג")] }, { lines: [] }] }));
  try {
    assert.deepEqual(await bookPageTexts(7), ["א ב\nג", ""]);
  } finally {
    db.restore();
  }
});
